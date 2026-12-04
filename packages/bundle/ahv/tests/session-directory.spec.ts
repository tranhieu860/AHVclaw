import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import SessionStore, { type Session, SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import type { SessionPersistence } from '@deepseek-ai/dsh-session-persistence'
import * as JsonlPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import WorkingDirectory from '@deepseek-ai/dsh-working-directory'
import { afterEach, describe, expect, it } from 'vitest'
import { apply, Config, internals } from '../src/bot-runner.ts'

const dirs: string[] = []
function directory(): string {
  const path = realpathSync(mkdtempSync(join(tmpdir(), 'ahv-session-dir-')))
  dirs.push(path)
  return path
}
afterEach(() => { for (const path of dirs.splice(0)) rmSync(path, { recursive: true, force: true }) })

function session(cwd: string | undefined) {
  return { header: { id: 'bot-session-1', ...cwd === undefined ? {} : { cwd } }, seq: 0 }
}

/** `is_missing_session_error` of ahv-bot/bot.py (gói bot v0.0.452). */
function botSeesMissingSession(code: string, message: string): boolean {
  const text = message.toLowerCase()
  return code === 'internal_error' && text.includes('session') && text.includes('not found')
}

describe('bot-runner resume', () => {
  /** Run one invocation over a Session rooted at `root`; return its exit code, rows, and whether a prompt was sent. */
  async function run(root: string | undefined, resume: boolean, projected = root, startup = directory(),
    stored?: { ctx: Context; session: Session; persistence?: SessionPersistence }, statError?: Error) {
    const turnSession = stored?.session ?? session(root)
    const effects: string[] = []
    let prompted = false
    let stdout = ''
    const turnAgent = {
      ctx: stored?.ctx,
      session: turnSession,
      status: 'idle',
      model: { select: () => { effects.push('select') } },
      whenIdle: () => Promise.resolve(),
      followup: () => { effects.push('prompt'); prompted = true },
    }
    const before = { stdout: internals.stdout, stderr: internals.stderr }
    const signals = (['SIGTERM', 'SIGINT'] as const).map(signal => [signal, process.listeners(signal)] as const)
    let code: number
    try {
      code = await new Promise<number>((resolve) => {
        const scope = { on: () => () => {} }
        const workingDirectory = {
          get: (session: Session) => stored?.ctx.workingDirectory.get(session) ?? projected ?? startup,
          resolve: async (session: Session) => {
            effects.push('preflight')
            return stored === undefined ? cwd() : stored.ctx.workingDirectory.resolve(session)
          },
          ensure: async () => {
            effects.push('ensure')
            return stored === undefined ? cwd() : stored.ctx.workingDirectory.ensure(turnAgent as never)
          },
        }
        const cwd = () => {
          const active = projected ?? startup
          if (existsSync(active)) return active
          if (root !== undefined && existsSync(root)) return root
          throw Object.assign(new Error('missing directory'), { code: 'WORKING_DIRECTORY_UNAVAILABLE' })
        }
        const services: Record<string, unknown> = {
          appExit: resolve,
          agents: {
            create: () => Promise.resolve({ agent: turnAgent }),
            resume: async ({ setup }: { setup: (ctx: unknown, agent: unknown) => Promise<void> }) => {
              effects.push('resume')
              await setup(scope, turnAgent)
              return { agent: turnAgent }
            },
          },
          workingDirectory,
          sessionPersistence: stored?.persistence ?? {
            stat: () => statError === undefined ? Promise.resolve(undefined) : Promise.reject(statError),
            open: async (_id: string, access: string) => {
              effects.push(access)
              if (stored !== undefined) return stored.ctx.sessionPersistence.open(stored.session.id, 'read')
              return { header: turnSession.header, read: async () => ({ events: [] }), close: async () => {} }
            },
          },
          agentDefaultModel: { currentSelection: () => ({ provider: 'ahv-router', model: 'AHV-Holding' }) },
          sessions: {
            prepare: stored?.ctx.sessions.prepare.bind(stored.ctx.sessions) ?? (() => turnSession),
            flush: () => Promise.resolve(),
          },
        }
        const ctx = { get: (name: string) => services[name], on: () => () => {} } as never
        internals.stdout = { write: (chunk: string) => { stdout += chunk; return true } }
        internals.stderr = { write: () => true }
        apply(ctx, Config({ prompt: 'hi', cwd: startup, ...resume ? { resumeSessionId: 'bot-session-1', model: 'ahv-router/AHV-Holding-DEV' } : statError === undefined ? {} : { sessionId: 'bot-session-1', requestId: 'request-1', requestReceiptV2: true }, output: 'jsonl', noColor: true, noBanner: true, systemSuffix: '' }))
      })
    } finally {
      Object.assign(internals, before)
      for (const [signal, existing] of signals) {
        for (const listener of process.listeners(signal)) {
          if (!existing.includes(listener)) process.off(signal, listener)
        }
      }
    }
    const rows = stdout.split('\n').filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown>)
    return { code, rows, prompted, effects }
  }

  it('fails a resumed Session whose header directory vanished with the bot missing-session error', async () => {
    const gone = join(directory(), 'gone')
    const { code, rows, prompted, effects } = await run(gone, true)
    expect(effects).toEqual(['read', 'preflight'])
    expect(prompted).toBe(false)
    expect(code).toBe(1)
    expect(rows).toHaveLength(1)
    const [row] = rows
    expect(row).toMatchObject({ type: 'error', code: 'internal_error', terminal: true, reason: 'session_dir_missing' })
    expect(row!.message).toContain(gone)
    expect(botSeesMissingSession(row!.code as string, row!.message as string)).toBe(true)
  })

  it('reports the original error when reserved-session stat fails before resume', async () => {
    const startup = directory()
    const original = Object.assign(new Error('reserved session stat failed'), { code: 'WORKING_DIRECTORY_UNAVAILABLE' })
    const { rows, code, effects, prompted } = await run(startup, false, startup, startup, undefined, original)
    expect(rows).toEqual([expect.objectContaining({ type: 'error', message: expect.stringContaining(original.message) })])
    expect(code).toBe(1)
    expect(effects).toEqual([])
    expect(prompted).toBe(false)
  })

  it('runs a resumed Session whose header directory exists', async () => {
    const { prompted } = await run(directory(), true)
    expect(prompted).toBe(true)
  })

  it('resumes the projected workspace when the origin vanished and reports it in session_meta', async () => {
    const active = directory()
    const { rows, prompted, effects } = await run(join(directory(), 'gone'), true, active)
    expect(prompted).toBe(true)
    expect(rows[0]).toMatchObject({ type: 'session_meta', cwd: active })
    // Resume checks the persisted tool outcome before sending the next prompt.
    expect(effects).toEqual(['read', 'preflight', 'resume', 'ensure', 'select', 'read', 'prompt'])
  })

  it('reports the original directory when recovery switches back to it', async () => {
    const original = directory()
    const { rows, prompted } = await run(original, true, join(original, 'gone'))
    expect(prompted).toBe(true)
    expect(rows[0]).toMatchObject({ type: 'session_meta', cwd: original })
  })

  it('reports the configured bot cwd for a restored Session with no origin', async () => {
    const startup = directory()
    const { rows, prompted } = await run(undefined, true, undefined, startup)
    expect(prompted).toBe(true)
    expect(rows[0]).toMatchObject({ type: 'session_meta', cwd: startup })
  })

  it('does not check a fresh Session', async () => {
    const { prompted } = await run(join(directory(), 'gone'), false)
    expect(prompted).toBe(true)
  })

  it.each([
    { preset: 'standard', owned: true },
    { preset: 'standard', owned: false },
    { preset: 'unsupported', owned: false },
  ])('reports writer contention before rejecting preset $preset (writer active = $owned)', async ({ preset, owned }) => {
    const root = directory()
    const host = new Context()
    const cli = new Context()
    try {
      await host.plugin(SessionStore)
      await host.plugin(JsonlPersistence, { root, compression: 'none' })
      await cli.plugin(JsonlPersistence, { root, compression: 'none' })
      const session = host.sessions.prepare(SessionId('bot-session-1'), { meta: { cwd: root, agentPreset: preset } })
      const writer = await host.sessionPersistence.create(session.header)
      try {
        await writer.flush()
        if (!owned) await writer.close()
        const file = readdirSync(root, { recursive: true, encoding: 'utf8' }).find(name => name.endsWith('.jsonl'))
        expect(file).toBeDefined()
        const path = join(root, file!)
        const before = readFileSync(path)
        const { rows, code, effects, prompted } = await run(root, true, root, root, {
          ctx: host, session, persistence: cli.sessionPersistence,
        })
        const message = owned
          ? 'Internal: session "bot-session-1" is already owned by an active write handle'
          : `Internal: session "bot-session-1" runs under agent preset "${preset}", which the bot runner does not compose`
        expect(rows).toEqual([expect.objectContaining({ type: 'error', code: 'internal_error', terminal: true, retry_after_sec: 0, message })])
        expect(code).toBe(1)
        expect(effects).toEqual([])
        expect(prompted).toBe(false)
        expect(readFileSync(path)).toEqual(before)
      } finally { await writer.close() }
    } finally {
      await cli.fiber.dispose()
      await host.fiber.dispose()
    }
  })

  it.each([true, false])('reads the persisted workspace change when the original vanished (workspace exists = %s)', async (exists) => {
    const original = join(directory(), 'vanished-original')
    const active = exists ? directory() : join(directory(), 'vanished-workspace')
    const root = directory()
    const ctx = new Context()
    try {
      await ctx.plugin(SessionStore)
      await ctx.plugin(JsonlPersistence, { root, compression: 'none' })
      await ctx.plugin(LocalFileSystem, { cwd: root })
      await ctx.plugin(SessionProjectionRegistry)
      await ctx.plugin(SystemPrompt)
      await ctx.plugin(WorkingDirectory, {})
      const session = ctx.sessions.prepare(SessionId('bot-session-1'), {
        meta: { cwd: original },
        seed: [
          { type: 'workspace-root/change', seq: SessionSeq(0), time: 1, data: { cwd: active } },
          { type: 'turn/start', seq: SessionSeq(1), time: 2, data: { turn: 1 } },
        ],
      })
      const writer = await ctx.sessionPersistence.create(session.header)
      try { await writer.append(session.snapshotEvents()) } finally { await writer.close() }
      const file = readdirSync(root, { recursive: true, encoding: 'utf8' }).find(name => name.endsWith('.jsonl'))
      expect(file).toBeDefined()
      const path = join(root, file!)
      const before = readFileSync(path)

      const { rows, code, effects, prompted } = await run(original, true, undefined, root, { ctx, session })
      if (exists) {
        expect(rows[0], JSON.stringify(rows)).toMatchObject({ type: 'session_meta', cwd: active })
        expect(effects).toEqual(['read', 'preflight', 'resume', 'ensure', 'select', 'read', 'prompt'])
        expect(prompted).toBe(true)
      } else {
        expect(rows).toEqual([expect.objectContaining({ type: 'error', reason: 'session_dir_missing', message: expect.stringContaining(active) })])
        expect(code).toBe(1)
        expect(effects).toEqual(['read', 'preflight'])
        expect(prompted).toBe(false)
        expect(readFileSync(path)).toEqual(before)
      }
    } finally { await ctx.fiber.dispose() }
  })
})
