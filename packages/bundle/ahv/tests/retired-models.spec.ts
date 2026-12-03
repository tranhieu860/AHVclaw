import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { agentEvents, type Agent } from '@deepseek-ai/dsh-agent'
import { ReasoningEffortId, type LlmCallConfig } from '@deepseek-ai/dsh-llm'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import * as RetiredModels from '../src/retired-models.ts'

/**
 * A web conversation restores the model its last request header recorded, so
 * one started on ahv-qwen38 keeps asking AHV AI for it and gets
 * model_not_found (#976). The bundle listener rewrites the resolved route as the final request is prepared.
 */
const SIGNAL = new AbortController().signal
const SEED: LlmCallConfig = { provider: 'from-agent-options', model: 'unused', maxTokens: 64000 }

interface Selected { provider: string; model: string; reasoningEffort?: string }

async function request(selected: Selected): Promise<LlmCallConfig> {
  const ctx = new Context()
  await ctx.plugin(RetiredModels)
  const { reasoningEffort, ...route } = selected
  const resolved = reasoningEffort === undefined ? route : { ...route, reasoningEffort: ReasoningEffortId(reasoningEffort) }
  const agent = { session: Session.create(SessionId('retired-models')) } as Agent
  const config = await agentEvents(ctx, agent).waterfall('agent/request', { turn: 1, step: 0, signal: SIGNAL }, () => Promise.resolve({ ...SEED, ...resolved }))
  await ctx.fiber.dispose()
  return config
}

describe('retired AHV models', () => {
  it('sends a restored ahv-router/ahv-qwen38 conversation to AHV-Holding, keeping the rest of the request', async () => {
    await expect(request({ provider: 'ahv-router', model: 'ahv-qwen38', reasoningEffort: 'high' }))
      .resolves.toEqual({ provider: 'ahv-router', model: 'AHV-Holding', reasoningEffort: 'high', maxTokens: 64000 })
  })

  it('leaves every other route alone', async () => {
    await expect(request({ provider: 'ahv-router', model: 'AHV-Holding-TroLy' }))
      .resolves.toEqual({ provider: 'ahv-router', model: 'AHV-Holding-TroLy', maxTokens: 64000 })
    await expect(request({ provider: 'grok', model: 'ahv-qwen38' }))
      .resolves.toEqual({ provider: 'grok', model: 'ahv-qwen38', maxTokens: 64000 })
  })

  it('knows only the retired ids', () => {
    expect(RetiredModels.retiredReplacement('ahv-router', 'ahv-qwen38')).toBe('AHV-Holding')
    expect(RetiredModels.retiredReplacement('ahv-router', 'toString')).toBeUndefined()
    expect(RetiredModels.retiredReplacement('claude', 'ahv-qwen38')).toBeUndefined()
  })
})
