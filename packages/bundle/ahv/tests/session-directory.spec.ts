import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { apply, Config, internals } from '../src/bot-runner.ts'

const dirs: string[] = []
function directory(): string {
  const path = mkdtempSync(join(tmpdir(), 'ahv-session-dir-'))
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
  async function run(root: string | undefined, resume: boolean, projected = root, startup = directory()) {
    const turnSession = session(root)
    const effects: string[] = []
    let prompted = false
    let stdout = ''
    const turnAgent = {
      session: turnSession,
      status: 'idle',
      model: { select: () => { effects.push('select') } },
      whenIdle: () => Promise.resolve(),
      followup: () => { prompted = true },
    }
    const before = { stdout: internals.stdout, stderr: internals.stderr }
    let code: number
    try {
      code = await new Promise<number>((resolve) => {
        const scope = { on: () => () => {} }
        const workingDirectory = {
          get: () => projected ?? startup,
          resolve: async () => {
            effects.push('preflight')
            return cwd()
          },
          ensure: async () => {
            effects.push('ensure')
            return cwd()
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
          sessionPersistence: {
            open: async (_id: string, access: string) => {
              effects.push(access)
              return { header: turnSession.header, read: async () => ({ events: [] }), close: async () => {} }
            },
          },
          agentDefaultModel: { currentSelection: () => ({ provider: 'ahv-router', model: 'AHV-Holding' }) },
          sessions: { prepare: () => turnSession, flush: () => Promise.resolve() },
        }
        const ctx = { get: (name: string) => services[name], on: () => () => {} } as never
        internals.stdout = { write: (chunk: string) => { stdout += chunk; return true } }
        internals.stderr = { write: () => true }
        apply(ctx, Config({ prompt: 'hi', cwd: startup, ...resume ? { resumeSessionId: 'bot-session-1', model: 'ahv-router/AHV-Holding-DEV' } : {}, output: 'jsonl', noColor: true, noBanner: true, systemSuffix: '' }))
      })
    } finally { Object.assign(internals, before) }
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

  it('runs a resumed Session whose header directory exists', async () => {
    const { prompted } = await run(directory(), true)
    expect(prompted).toBe(true)
  })

  it('resumes the projected workspace when the origin vanished and reports it in session_meta', async () => {
    const active = directory()
    const { rows, prompted, effects } = await run(join(directory(), 'gone'), true, active)
    expect(prompted).toBe(true)
    expect(rows[0]).toMatchObject({ type: 'session_meta', cwd: active })
    expect(effects).toEqual(['read', 'preflight', 'resume', 'ensure', 'select'])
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
})
