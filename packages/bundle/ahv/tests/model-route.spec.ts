import { describe, expect, it } from 'vitest'
import { apply, Config, internals } from '../src/bot-runner.ts'

const DEFAULT = { provider: 'ahv-router', model: 'AHV-Holding', reasoningEffort: 'high' }

interface Selection {
  provider: string
  model: string
  reasoningEffort?: string
}

/** Observe the route supplied to a fresh or restored Agent before its first turn. */
async function requestSelection(model: string | undefined, resumed = false): Promise<Selection | undefined> {
  const agentCtx = { on: () => () => {} }
  let next: Selection | undefined = resumed ? { provider: 'previous', model: 'old' } : undefined
  let requested: Selection | undefined
  const agent = {
    session: { header: { id: 'bot-session-1', cwd: '/tmp' }, seq: 0 },
    status: 'idle',
    whenIdle: () => Promise.resolve(),
    followup: () => { requested = next },
    model: { select: (selection: Selection) => { next = selection } },
  }
  const open = async (options: { agentOptions: Selection; setup: (ctx: typeof agentCtx, value: typeof agent) => Promise<void> }) => {
    if (!resumed) next = options.agentOptions
    await options.setup(agentCtx, agent)
    return { agent }
  }
  const saved = { stdout: internals.stdout, stderr: internals.stderr }
  internals.stdout = { write: () => true }
  internals.stderr = { write: () => true }
  try {
    await new Promise<number>((resolve) => {
      const services: Record<string, unknown> = {
        appExit: resolve,
        agents: { create: open, resume: open },
        agentDefaultModel: { currentSelection: () => DEFAULT },
        workingDirectory: { get: () => '/tmp', resolve: async () => '/tmp', ensure: async () => '/tmp' },
        sessionPersistence: {
          open: async () => ({
            header: agent.session.header,
            read: async () => ({ events: [] }),
            close: async () => {},
          }),
        },
        sessions: { flush: () => Promise.resolve(), prepare: () => agent.session },
        llm: {
          listProviders: () => [{ id: 'ahv-router' }, { id: 'claude' }],
          listModels: (id: string) => Promise.resolve(id === 'claude' ? [{ id: 'claude-haiku-5-5' }] : [{ id: 'AHV-Holding' }]),
        },
      }
      const ctx = { get: (name: string) => services[name], on: () => () => {} } as never
      apply(ctx, Config({
        prompt: 'hi',
        cwd: '/tmp',
        ...model === undefined ? {} : { model },
        ...resumed ? { resumeSessionId: 'bot-session-1' } : {},
        output: 'jsonl',
        noColor: true,
        noBanner: true,
        systemSuffix: '',
      }))
    })
  } finally {
    Object.assign(internals, saved)
  }
  return requested
}

describe('bot-runner model routing', () => {
  it.each([false, true])('selects the --model route (resumed: %s)', async (resumed) => {
    expect(await requestSelection('claude-haiku-5-5', resumed)).toEqual({ provider: 'claude', model: 'claude-haiku-5-5' })
  })

  it('keeps the default route and its effort without --model', async () => {
    expect(await requestSelection(undefined)).toEqual(DEFAULT)
  })

  it('runs a saved choice of the retired ahv-qwen38 on AHV-Holding (#976)', async () => {
    expect(await requestSelection('ahv-qwen38')).toEqual(DEFAULT)
    expect(await requestSelection('ahv-router/ahv-qwen38')).toEqual(DEFAULT)
  })
})
