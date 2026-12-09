/**
 * ahv-bot list-models: enumerate every LLM provider currently registered in
 * the composed dsh harness — llm-pi-ai (AHV router), dsh-plugin-subscriptions
 * (ChatGPT Codex / Claude Pro / Grok Premium sau khi user OAuth login), và
 * bất cứ LLM plugin nào khác được mount. Bot đọc list này thay vì scrape
 * config file hoặc query mỗi endpoint riêng biệt.
 *
 * Runner mode: mount → await loader → bounded subscription refresh (one-shot)
 * → cho mỗi provider gọi `listModels(id)`
 * → emit 1 JSON object trên stdout → exit 0. Không chạy prompt, không tạo
 * agent — chỉ dump catalog rồi ra.
 *
 * @module @ahvclaw/dsh-bundle-ahv/bot-list-models
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/cordis-plugin-loader'
import type {} from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import type {} from 'dsh-plugin-subscriptions'

/** Stable Cordis plugin name. */
export const name = 'bot-list-models'

/** LLM service is required to enumerate registered adapters. */
export const inject = ['llm']

/** Process-facing effects — kept as an internals seam for future tests. */
export const internals: { stdout: { write(chunk: string): unknown }; stderr: { write(chunk: string): unknown } } = {
  stdout: process.stdout,
  stderr: process.stderr,
}

async function dump(ctx: Context, exit: (code: number) => void): Promise<void> {
  await ctx.get('loader')?.await()
  const llm = ctx.get('llm')
  if (llm === undefined) {
    internals.stderr.write('bot-list-models: ctx.llm not available (no LLM plugin mounted)\n')
    exit(1)
    return
  }

  const cacheOnly = process.env.AHV_MODELS_CACHE_ONLY === '1'
  const refresh = cacheOnly ? undefined : ctx.get('subscriptionsCatalogRefresh')
  if (refresh !== undefined) {
    const configuredWait = Number(process.env.AHV_MODELS_REFRESH_WAIT_MS ?? 8_000)
    const waitMs = Number.isFinite(configuredWait) && configuredWait >= 0 && configuredWait <= 2_147_483_647
      ? configuredWait : 8_000
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        refresh(controller.signal),
        new Promise<void>((resolve) => {
          timer = setTimeout(() => { controller.abort(); resolve() }, waitMs)
        }),
      ])
    } catch (error) {
      internals.stderr.write(`bot-list-models: catalog refresh failed: ${String(error)}\n`)
    } finally {
      clearTimeout(timer)
      controller.abort()
    }
  }

  const providers = llm.listProviders().filter(p => !cacheOnly || p.id === 'antigravity')
  const selection = ctx.get('agentDefaultModel')?.currentSelection()
  let antigravityComplete: boolean | undefined
  const catalog: Array<{
    provider: string
    provider_name: string
    model_id: string
    model_name: string | undefined
    context_window: number | undefined
    max_tokens: number | undefined
  }> = []

  for (const p of providers) {
    let models: readonly unknown[] = []
    try {
      const inspect = p.id === 'antigravity' ? ctx.get('subscriptionsAntigravityCatalog') : undefined
      if (inspect === undefined) {
        if (!cacheOnly) models = await llm.listModels(p.id)
      } else {
        antigravityComplete = false
        const result = await inspect()
        models = result.models
        antigravityComplete = result.complete
      }
    } catch (error) {
      internals.stderr.write(`bot-list-models: listModels(${p.id}) failed: ${String(error)}\n`)
    }
    for (const raw of models) {
      const m = raw as { id?: string; name?: string; contextWindow?: number; maxTokens?: number }
      if (typeof m.id !== 'string') continue
      catalog.push({
        provider: p.id,
        provider_name: p.name,
        model_id: m.id,
        model_name: m.name,
        context_window: m.contextWindow,
        max_tokens: m.maxTokens,
      })
    }
  }

  const payload = {
    provider_count: providers.length,
    model_count: catalog.length,
    providers: providers.map(p => ({ id: p.id, name: p.name })),
    models: catalog,
    ...(cacheOnly ? { antigravity_cache_only: true } : {}),
    antigravity_catalog_complete: antigravityComplete,
    antigravity_default_model: selection?.provider === 'antigravity' ? selection.model : undefined,
  }
  internals.stdout.write(JSON.stringify(payload) + '\n')
  // stdout là process.stdout mặc định — write sync cho pipe khi < 64KB, còn
  // hơn thế bot chạy qua tsx spawn buffer riêng. Delay 10ms an toàn cho
  // flush kernel pipe trước khi exit dispose cả tree.
  setTimeout(() => exit(0), 10)
}

export function apply(ctx: Context): void {
  const exit = ctx.get('appExit')
  if (exit === undefined) {
    throw new Error('bot-list-models: the launcher must provide ctx.appExit before the tree mounts')
  }
  void dump(ctx, exit).catch((error: unknown) => {
    internals.stderr.write(`bot-list-models: ${String(error)}\n`)
    exit(1)
  })
}
