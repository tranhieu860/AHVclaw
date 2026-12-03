import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import yaml from 'js-yaml'
import { resolveCompactSpec, resolveConfig, resolveTargetPolicy } from '../../../compaction/compaction-basic/src/config.ts'
import type { BasicCompactionConfig } from '../../../compaction/compaction-basic/src/types.ts'

/**
 * Both AHV patches send the AHV route straight to AHV AI with the machine's own
 * AHV_API_KEY. The router on #1 ignored the caller's key and spent its own, so
 * one revoked key stopped the whole fleet (#976). ahv-qwen38 lived only behind
 * that router; a default still naming it must run on AHV-Holding.
 */
const LOADER_SCHEMA = yaml.DEFAULT_SCHEMA.extend([
  new yaml.Type('tag:yaml.org,2002:js', { kind: 'scalar', construct: (text: string) => ({ js: text }) }),
])

interface Row { id?: string; name?: string; config?: Record<string, unknown>; insert?: Row[] }
interface Provider {
  apiKeyEnv?: string
  baseURL?: string
  compat?: { supportsMidConvoSystemMessages?: boolean }
  models?: { id: string; contextWindow: number; maxTokens: number }[]
}

const PATCHES = ['../cordis.patch.yml', '../cordis.patch.web.yml']

function rows(path: string): Row[] {
  return yaml.load(readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8'), { schema: LOADER_SCHEMA }) as Row[]
}

/** Evaluate a `!!js` default-model expression against the given environment. */
function evaluate(expression: { js: string }, env: Record<string, string>): unknown {
  return new Function('process', `return (${expression.js})`)({ env })
}

describe.each(PATCHES)('%s', (path) => {
  const patch = rows(path)
  const provider = (patch.find(row => row.id === 'llm-pi-ai')?.config?.providers as Record<string, Provider> | undefined)?.['ahv-router'] ?? {}
  const model = patch.find(row => row.id === 'agent-default-model')?.config?.model as { js: string }

  it('calls AHV AI directly with the machine key', () => {
    expect(provider.baseURL).toBe('https://auto.ahvchat.com/v1')
    expect(provider.apiKeyEnv).toBe('AHV_API_KEY')
  })

  it('keeps system instructions in the system role on a resumed turn', () => {
    expect(provider.compat?.supportsMidConvoSystemMessages).toBe(true)
  })

  it('lists the AHV models without the retired ahv-qwen38', () => {
    expect(provider.models?.map(m => m.id)).toEqual(['AHV-Holding', 'AHV-Holding-TroLy', 'AHV-Holding-DEV', 'Grok-SuperHeavy'])
  })

  it('mounts the listener that moves restored retired-model requests', () => {
    const inserted = patch.flatMap(row => row.insert ?? [])
    expect(inserted).toContainEqual({ id: 'ahv-retired-models', name: '@ahvclaw/dsh-bundle-ahv/retired-models' })
  })

  it('defaults to AHV-Holding and moves a retired choice there', () => {
    expect(evaluate(model, {})).toBe('AHV-Holding')
    expect(evaluate(model, { AHV_DEFAULT_MODEL: '' })).toBe('AHV-Holding')
    expect(evaluate(model, { AHV_DEFAULT_MODEL: 'ahv-qwen38' })).toBe('AHV-Holding')
    expect(evaluate(model, { AHV_DEFAULT_MODEL: 'grok-4.7' })).toBe('grok-4.7')
  })
})

describe('AHV model-switch compaction budget', () => {
  const headless = rows('../cordis.patch.yml')
  const providers = headless.find(row => row.id === 'llm-pi-ai')?.config?.providers as Record<string, Provider>
  const routerModels = providers['ahv-router']?.models
  if (!routerModels?.length) throw new Error('The AHV router test needs its model catalog')
  const policies = [
    { name: 'headless', config: headless.find(row => row.id === 'compaction-basic')?.config as BasicCompactionConfig | undefined },
    ...['standard', 'ptc', 'minimal', 'cordis'].map((name) => {
      const preset = rows(`../../web-app/presets/${name}.patch.yml`)[0]?.insert?.[0]
      const plugins = preset?.config?.plugins as Row[] | undefined
      const compaction = plugins?.find(row => row.id === 'compaction')?.config
      const engine = Array.isArray(compaction) ? compaction.find(row => row.id === 'compaction-basic') : undefined
      return { name, config: engine?.config as BasicCompactionConfig | undefined }
    }),
  ]

  it.each(policies)('admits every AHV model in the $name composition after a model switch', ({ config }) => {
    const policy = resolveConfig(config)
    for (const { id, contextWindow, maxTokens } of routerModels) {
      const target = resolveTargetPolicy(policy, { provider: 'ahv-router', model: id })
      expect(() => resolveCompactSpec(target, contextWindow, maxTokens)).not.toThrow()
    }
  })
})
