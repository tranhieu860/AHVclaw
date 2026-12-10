/**
 * ahv-bot runner: the JSONL streamer that Telegram bot integrations consume.
 * Subscribes to the core `session/event` bus, translates each `SessionEvent`
 * into the bot's public JSONL taxonomy on `stdout`, and drives one prompt
 * against a caller-identified session (create-by-id, resume-by-id, or fresh).
 *
 * Exit contract mirrors the bot spec:
 *   0  = completed, `assistant_final` + `turn_end/completed` emitted
 *   1  = terminal user-action (missing_credential, quota_limit, permission_denied)
 *   2  = recoverable/transient (rate_limit, network_transient, model_unavailable)
 *   124 = SIGTERM/SIGINT (bot-side cancel)
 *
 * @module @ahvclaw/dsh-bundle-ahv/bot-runner
 */

import { randomUUID } from 'node:crypto'
import { statSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { installModelSelection } from '@deepseek-ai/dsh-agent'
import type { ModelSelectionRef } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import { AHV_ROUTE, retiredReplacement } from './retired-models.ts'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/cordis-plugin-loader'
import type {} from '@deepseek-ai/dsh-cmdline'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-subagent'
import { SessionGenerationConflictError } from '@deepseek-ai/dsh-session-persistence'
import type {} from '@deepseek-ai/dsh-working-directory'
import type {} from 'dsh-plugin-subscriptions'

/** Stable Cordis plugin name. */
export const name = 'bot-runner'

/** Core services required before the bot turn can start. */
// `llm` is required so a bare `--model` id can be placed on its owning
// provider without the caller having to know which one that is.
export const inject = ['agentDefaultModel', 'agents', 'sessions', 'botStartup', 'llm', 'systemPrompt']

/** Runner config: everything the bot-startup provider resolved. */
export interface Config {
  readonly prompt: string
  readonly cwd: string
  readonly sessionId?: string | null
  readonly resumeSessionId?: string | null
  readonly model?: string | null
  readonly output: 'jsonl' | 'text'
  readonly noColor: boolean
  readonly noBanner: boolean
  /** Caller instructions from `ahv run --system-file`, appended to the system prompt verbatim; `''` adds nothing. */
  readonly systemSuffix: string
}

export const Config: z<Config> = z.object({
  prompt: z.string().required(),
  cwd: z.string().required(),
  sessionId: z.string(),
  resumeSessionId: z.string(),
  model: z.string(),
  output: z.union([z.const('jsonl' as const), z.const('text' as const)]).default('jsonl'),
  noColor: z.boolean().default(true),
  noBanner: z.boolean().default(true),
  systemSuffix: z.string().default(''),
})

/** Bot public JSONL event taxonomy. */
type BotEvent =
  | { type: 'session_meta'; session_id: string; cwd: string; model: string; resumed: boolean }
  | { type: 'assistant_delta'; text: string }
  | { type: 'tool_status'; name: string; status: 'running' | 'ok' | 'error'; summary: string }
  | { type: 'assistant_final'; text: string }
  | { type: 'turn_end'; reason: 'completed' | 'stopped' | 'error'; usage: { input_tokens: number; output_tokens: number } }
  | { type: 'error'; code: BotErrorCode; terminal: boolean; retry_after_sec: number; message: string; reason?: 'session_dir_missing' | 'bridge_workspace_unavailable' }

/** Machine-parseable error codes bot dispatchers rely on. */
type BotErrorCode =
  | 'missing_credential'
  | 'not_logged_in'
  | 'quota_limit'
  | 'rate_limit'
  | 'network_transient'
  | 'model_unavailable'
  | 'context_too_large'
  | 'permission_denied'
  | 'tool_error'
  | 'internal_error'

interface BotIo {
  stdout: { write(chunk: string): unknown }
  stderr: { write(chunk: string): unknown }
  exit(code: number): void
}

export const internals: { stdout: BotIo['stdout']; stderr: BotIo['stderr'] } = {
  stdout: process.stdout,
  stderr: process.stderr,
}

/** Emit one JSONL event to stdout with a trailing newline. */
function emit(io: BotIo, event: BotEvent): void {
  io.stdout.write(JSON.stringify(event) + '\n')
}

class AntigravitySelectionError extends Error {
  constructor(model: string, readonly complete: boolean) {
    super(complete
      ? `Antigravity model "${model}" is unavailable. See ahv models list and choose a model with --model.`
      : `Antigravity model catalog is incomplete for "${model}". Try again.`)
  }
}

/**
 * Map a raw error to a bot taxonomy code. The order matters — check for
 * credential/network failures BEFORE generic 5xx, since router-side errors
 * often surface as fetch failures that the bot classifies as recoverable.
 */
function classifyError(error: unknown): { code: BotErrorCode; terminal: boolean; retryAfterSec: number; message: string } {
  if (error instanceof SessionGenerationConflictError) {
    return {
      code: 'internal_error', terminal: true, retryAfterSec: 0,
      message: 'Các thế hệ log phiên có thể chứa lịch sử khác nhau. Giữ nguyên các tệp, sao lưu và soát lịch sử trước khi nối phiên.',
    }
  }
  if (error instanceof AntigravitySelectionError) {
    return { code: 'model_unavailable', terminal: error.complete, retryAfterSec: error.complete ? 0 : 15, message: error.message }
  }
  const raw = error instanceof Error ? error.message : String(error)
  const lower = raw.toLowerCase()
  // Every branch keeps the underlying text. Replacing it with a fixed phrase
  // makes a production failure undiagnosable: the operator, and anyone reading
  // the JSONL later, sees only the category and not what actually failed.
  // Bounded so one huge provider error cannot flood a chat message.
  const detail = raw.length > 400 ? `${raw.slice(0, 400)}…` : raw

  if (lower.includes('missing credential') || lower.includes('apikeyenv') || lower.includes('ahv_api_key')) {
    return { code: 'missing_credential', terminal: true, retryAfterSec: 0, message: `Missing AHV_API_KEY: ${detail}` }
  }
  if (lower.includes('unauthorized') || lower.includes('401') || lower.includes('invalid api key')) {
    return { code: 'not_logged_in', terminal: true, retryAfterSec: 0, message: `Auth rejected: ${detail}` }
  }
  if (lower.includes('quota') || lower.includes('402') || lower.includes('billing')) {
    return { code: 'quota_limit', terminal: true, retryAfterSec: 0, message: `Quota exhausted: ${detail}` }
  }
  if (lower.includes('rate limit') || lower.includes('429') || lower.includes('too many requests')) {
    return { code: 'rate_limit', terminal: false, retryAfterSec: 30, message: `Rate limited: ${detail}` }
  }
  if (lower.includes('econnrefused') || lower.includes('etimedout') || lower.includes('enotfound') || lower.includes('fetch failed')) {
    return { code: 'network_transient', terminal: false, retryAfterSec: 5, message: `Network fault: ${detail}` }
  }
  if (lower.includes('model_not_found') || lower.includes('model unavailable') || lower.includes('503') || lower.includes('502')) {
    return { code: 'model_unavailable', terminal: false, retryAfterSec: 15, message: `Model unavailable: ${detail}` }
  }
  if (lower.includes('context_length_exceeded') || lower.includes('token limit') || lower.includes('too long')) {
    return { code: 'context_too_large', terminal: true, retryAfterSec: 0, message: `Context exceeded: ${detail}` }
  }
  if (lower.includes('eacces') || lower.includes('permission denied') || lower.includes('403')) {
    return { code: 'permission_denied', terminal: true, retryAfterSec: 0, message: `Permission denied: ${detail}` }
  }
  return { code: 'internal_error', terminal: true, retryAfterSec: 0, message: `Internal: ${detail}` }
}

/** Per-run facts the translation needs across events. */
interface TranslateState {
  /** Tool name per call id: `tool/result` carries only the call id since dsh 0.2. */
  readonly toolNames: Map<string, string>
  /** Token usage summed over this run's committed assistant messages. */
  inputTokens: number
  outputTokens: number
}

/**
 * Convert a core SessionEvent → optional bot JSONL event (returns null for events with no external analog).
 * Streaming text deltas are not session events in dsh 0.2; they come from the
 * `agent/assistant-stream` feed (see {@link run}).
 */
function translate(event: SessionEvent, state: TranslateState): BotEvent | null {
  if (event.type === 'assistant/message') {
    state.inputTokens += event.data.usage?.inputTokens ?? 0
    state.outputTokens += event.data.usage?.outputTokens ?? 0
    const text = assistantText(event)
    if (text === '') return null
    return { type: 'assistant_final', text }
  }
  if (event.type === 'tool/call') {
    state.toolNames.set(event.data.callId, event.data.name)
    return { type: 'tool_status', name: event.data.name, status: 'running', summary: '' }
  }
  if (event.type === 'tool/result') {
    const name = state.toolNames.get(event.data.message.toolCallId) ?? 'unknown'
    const failed = event.data.message.isError === true || event.data.error !== undefined
    return { type: 'tool_status', name, status: failed ? 'error' : 'ok', summary: '' }
  }
  if (event.type === 'turn/end') {
    const kind = event.data.reason.kind
    return {
      type: 'turn_end',
      reason: kind === 'completed' ? 'completed' : (kind === 'error' ? 'error' : 'stopped'),
      usage: { input_tokens: state.inputTokens, output_tokens: state.outputTokens },
    }
  }
  return null
}

/** The text blocks of one committed assistant message, joined. */
function assistantText(event: SessionEvent<'assistant/message'>): string {
  return event.data.message.content
    .filter((block): block is { type: 'text'; text: string } => block.type === 'text')
    .map(block => block.text)
    .join('')
}

/** Report a runner failure through the bot JSONL taxonomy and pick the exit code. */
function fail(io: BotIo, error: unknown, output: 'jsonl' | 'text'): void {
  const c = classifyError(error)
  if (output === 'jsonl') {
    emit(io, { type: 'error', code: c.code, terminal: c.terminal, retry_after_sec: c.retryAfterSec, message: c.message })
  } else {
    io.stderr.write(`ahv-bot: ${c.code}: ${c.message}\n`)
  }
  io.exit(c.terminal ? 1 : 2)
}

/**
 * Map a `--model` value naming a retired model, bare or as `ahv-router/<id>`,
 * to its replacement on the AHV route; anything else is returned unchanged.
 * The registry no longer lists the retired id, so it has to be mapped before
 * {@link resolveModelSelection} would reject it.
 * @param requested - the `--model` value.
 * @returns the value to resolve.
 */
export function replaceRetiredModel(requested: string): string {
  const bare = requested.startsWith(`${AHV_ROUTE}/`) ? requested.slice(AHV_ROUTE.length + 1) : requested
  const replacement = retiredReplacement(AHV_ROUTE, bare)
  return replacement === undefined ? requested : `${AHV_ROUTE}/${replacement}`
}

/**
 * Resolve a requested model to a provider/model pair.
 *
 * A request the registry can disprove is rejected rather than quietly served by
 * something else. Answering a request for `claude/...` from the router looks
 * like success while the Claude subscription is not wired up at all, so the
 * operator sees a working reply and never learns the account is unused.
 *
 * Absence has to be proven, not assumed. Providers drop out of the catalog
 * intermittently, so a provider that is mounted but cannot list right now, or a
 * registry that is missing entirely, leaves the request permitted; only a
 * registry that answered in full and did not contain the request is treated as
 * a genuine mistake. Antigravity uses its per-account catalog status to report
 * an unknown selection as retryable before opening a session.
 *
 * @param ctx - plugin context carrying the llm registry.
 * @param requested - the `--model` value.
 * @param fallback - the configured default, used as the provider for a bare id
 *   that the registry cannot place.
 * @returns the provider and model to run.
 * @throws when the registry positively shows the request cannot be served.
 */
export async function resolveModelSelection(
  ctx: Context,
  requested: string,
  fallback: { provider: string; model: string },
): Promise<{ provider: string; model: string }> {
  const llm = ctx.get('llm')
  const slash = requested.indexOf('/')
  if (llm === undefined) {
    return slash > 0
      ? { provider: requested.slice(0, slash), model: requested.slice(slash + 1) }
      : { provider: fallback.provider, model: requested }
  }

  const providers = llm.listProviders()
  const known = providers.map(provider => provider.id)
  const inspectAntigravity = ctx.get('subscriptionsAntigravityCatalog')

  if (slash > 0) {
    const provider = requested.slice(0, slash)
    const model = requested.slice(slash + 1)
    if (!known.includes(provider)) {
      throw new Error(
        `Unknown provider "${provider}". Available: ${known.join(', ') || '(none)'}`,
      )
    }
    if (provider === 'antigravity' && inspectAntigravity !== undefined) {
      const catalog = await inspectAntigravity().catch(() => { throw new AntigravitySelectionError(model, false) })
      if (!catalog.models.some(row => row.id === model)) throw new AntigravitySelectionError(model, catalog.complete)
      return { provider, model }
    }
    let models: readonly unknown[]
    try {
      models = await llm.listModels(provider)
    } catch {
      // Mounted but not answering: absence is unproven, so let it through.
      return { provider, model }
    }
    const ids = models.map(raw => (raw as { id?: string }).id)
    if (!ids.includes(model)) {
      throw new Error(
        `Provider "${provider}" does not offer model "${model}". Available: ${ids.filter(Boolean).join(', ') || '(none)'}`,
      )
    }
    return { provider, model }
  }

  let everyProviderAnswered = true
  let antigravityIncomplete = false
  for (const provider of providers) {
    if (provider.id === 'antigravity' && inspectAntigravity !== undefined) {
      const catalog = await inspectAntigravity().catch(() => undefined)
      if (catalog?.models.some(row => row.id === requested)) return { provider: provider.id, model: requested }
      antigravityIncomplete = catalog?.complete !== true
      everyProviderAnswered &&= !antigravityIncomplete
      continue
    }
    let models: readonly unknown[] = []
    try {
      models = await llm.listModels(provider.id)
    } catch {
      // A provider that cannot list right now simply cannot match, and its
      // silence must not be read as proof the model does not exist.
      everyProviderAnswered = false
      continue
    }
    for (const raw of models) {
      if ((raw as { id?: string }).id === requested) {
        return { provider: provider.id, model: requested }
      }
    }
  }
  if (antigravityIncomplete && fallback.provider === 'antigravity') throw new AntigravitySelectionError(requested, false)
  if (everyProviderAnswered && providers.length > 0) {
    throw new Error(
      `Unknown model "${requested}". Available providers: ${known.join(', ')}`,
    )
  }
  return { provider: fallback.provider, model: requested }
}

/**
 * Drive one prompt to quiescence and emit the JSONL stream.
 * @param ctx - plugin context carrying agents, default model, sessions, session bus.
 * @param config - resolved bot config (prompt + session identity).
 * @param io - process-facing effects.
 */
async function run(ctx: Context, config: Config, io: BotIo): Promise<void> {
  await ctx.get('loader')?.await()
  const agents = ctx.get('agents')
  const defaultModel = ctx.get('agentDefaultModel')
  const sessions = ctx.get('sessions')
  if (agents === undefined || defaultModel === undefined || sessions === undefined) return

  const selection = defaultModel.currentSelection()
  // `--model` overrides the default for this turn. A bare id is resolved
  // against the mounted providers so the caller does not have to know which
  // provider owns it; `provider/model` pins both without a lookup.
  const requested = config.model != null && config.model !== ''
    ? replaceRetiredModel(config.model)
    : selection.provider === 'antigravity' ? `antigravity/${selection.model}` : undefined
  const chosen = requested === undefined
    ? { provider: selection.provider, model: selection.model }
    : await resolveModelSelection(ctx, requested, selection)
  const resumeId = config.resumeSessionId != null && config.resumeSessionId !== '' ? config.resumeSessionId : undefined
  const explicitId = config.sessionId != null && config.sessionId !== '' ? config.sessionId : undefined
  const targetId = resumeId ?? explicitId ?? `bot-session-${randomUUID()}`
  const resumed = resumeId !== undefined

  // Subscribe to session events BEFORE creating the agent so we catch every append.
  // Track final turn outcome + saw-assistant-final flag so we can decide the
  // exit code + emit a bot `error` event when the turn ends with reason=error
  // (session/persistence load fail, model tool loop trapped, etc). Without this
  // adapter would silently exit 0 with turn_end reason=error and no
  // assistant_final — bot would classify as "completed with empty answer".
  const emitLock = { session: undefined as Session | undefined }
  const turnState = {
    lastTurnEndReason: null as { kind: string; error?: { code?: string; message?: string } } | null,
    sawAssistantFinal: false,
    lastAssistantText: '',
  }
  const translateState: TranslateState = { toolNames: new Map(), inputTokens: 0, outputTokens: 0 }
  const dispose = ctx.on('session/event', (session: Session, event: SessionEvent) => {
    if (emitLock.session === undefined || session.header.id !== emitLock.session.header.id) return
    if (event.type === 'turn/end') {
      turnState.lastTurnEndReason = event.data.reason as { kind: string; error?: { code?: string; message?: string } }
    }
    if (event.type === 'assistant/message') {
      const text = assistantText(event)
      if (text !== '') {
        turnState.sawAssistantFinal = true
        turnState.lastAssistantText = text
      }
    }
    const translated = translate(event, translateState)
    if (translated === null) return
    if (config.output === 'jsonl') emit(io, translated)
  })
  // Streaming text arrives on the live Assistant frame feed, not the durable
  // log. The bot only uses these rows as a "writing the answer" signal.
  let disposeStream: (() => void) | undefined
  let disposeErrors: (() => void) | undefined
  let disposeTerminals: (() => void) | undefined

  try {
    const persistence = ctx.get('sessionPersistence')
    let missingRoot: string | undefined
    if (resumed && persistence !== undefined) {
      // The bridge's sandbox is rooted at the immutable header directory.
      // Inspect a dead root before resume can open a writer or repair a turn.
      const reader = await persistence.open(SessionId(targetId), 'read')
      const root = reader.header.cwd
      const rootMissing = root !== undefined && !isDirectory(root)
      let events: readonly SessionEvent[] = []
      try {
        if (rootMissing) ({ events } = await reader.read())
      } finally { await reader.close() }
      if (rootMissing) {
        await persistence.checkWriteCompatibility?.(SessionId(targetId))
        const lastChange = events.findLast(event =>
          event.type === 'workspace-root/change' || event.type === 'working-directory/change')
        if (lastChange && isAbsolute(lastChange.data.cwd) && isDirectory(lastChange.data.cwd)) {
          // Old callers classify a missing session by scanning the message.
          // Keep the paths and session ID out of the diagnostic.
          const message = 'Sandbox của cầu cần thư mục gốc. Workspace mới vẫn còn. Hãy khôi phục thư mục gốc hoặc dùng lõi AHV để nối lại phiên.'
          if (config.output === 'jsonl') {
            emit(io, { type: 'error', code: 'internal_error', reason: 'bridge_workspace_unavailable', terminal: true, retry_after_sec: 0, message })
          } else {
            io.stderr.write(`ahv-bot: ${message}\n`)
          }
          io.exit(1)
          return
        }
        missingRoot = root
      }
    }

    if (missingRoot !== undefined) {
      reportMissingSessionDirectory(io, targetId, missingRoot, config.output)
      return
    }

    // The selection routes every request of this Agent (installModelSelection
    // overrides the request config), so it must carry the chosen model; the
    // default's reasoning effort applies only when the default was chosen.
    const sameAsDefault = chosen.provider === selection.provider && chosen.model === selection.model
    const setup = (agentCtx: Context) => {
      const selected: ModelSelectionRef = { current: sameAsDefault ? selection : chosen, assembled: undefined }
      installModelSelection(agentCtx, selected)
    }
    const { agent } = resumed
      ? await agents.resume({
        resumeSessionId: SessionId(targetId),
        agentOptions: { provider: chosen.provider, model: chosen.model },
        setup,
      })
      : await agents.create({
        sessionId: SessionId(targetId),
        meta: { cwd: config.cwd },
        agentOptions: { provider: chosen.provider, model: chosen.model },
        setup,
      })

    emitLock.session = agent.session
    const missingDirectory = resumed ? missingSessionDirectory(agent.session) : undefined
    if (missingDirectory !== undefined) {
      reportMissingSessionDirectory(io, agent.session.header.id, missingDirectory, config.output)
      return
    }
    disposeStream = ctx.on('agent/assistant-stream', ({ agent: subject, frame }) => {
      if (subject !== agent || frame.type !== 'chunk' || config.output !== 'jsonl') return
      if (frame.chunk.type === 'text-delta' && frame.chunk.text !== '') {
        emit(io, { type: 'assistant_delta', text: frame.chunk.text })
      }
    })
    if (config.output === 'jsonl') {
      emit(io, {
        type: 'session_meta',
        session_id: agent.session.header.id,
        cwd: agent.session.header.cwd ?? config.cwd,
        model: chosen.model,
        resumed,
      })
    }
    // A live Agent failure fails the run unless a later turn/end records a
    // terminal for it (the same rule as the upstream headless runner).
    let failure: { error: unknown; atSeq: number } | undefined
    disposeErrors = ctx.on('agent/error', ({ agent: subject, error }) => {
      if (subject === agent) failure = { error, atSeq: agent.session.seq }
    })
    disposeTerminals = ctx.on('session/event', (session, event) => {
      if (session === agent.session && event.type === 'turn/end'
        && failure !== undefined && event.seq >= failure.atSeq) failure = undefined
    })
    await agent.whenIdle()
    agent.followup(createUserMessage({
      content: [{ type: 'text', text: config.prompt }],
      source: { kind: 'user' },
    }))
    // A delegated subagent answers through a later completion notice that
    // starts another parent turn, so idle is final only once no child runs.
    const subagents = ctx.get('subagents')
    while (true) {
      await agent.whenIdle()
      const idleSeq = agent.session.seq
      // Child settlement can wake the parent before the child wait observes it.
      if (!await subagents?.waitForChildren(agent)
        && agent.status === 'idle' && agent.session.seq === idleSeq) break
    }
    await sessions.flush(agent.session)
    if (failure !== undefined) throw failure.error

    // Text mode: also print the last assistant text for backwards compat.
    if (config.output === 'text') io.stdout.write(turnState.lastAssistantText + '\n')

    // Exit code contract: turn_end reason=completed + có assistant_final →
    // exit 0. Bất kỳ trạng thái nào khác (turn/end reason=error, agent-loop
    // dừng vì tool crash, resume corrupted session, ...) emit bot error
    // event + non-zero exit để bot phân loại terminal vs recoverable.
    if (turnState.lastTurnEndReason?.kind === 'error') {
      const err = turnState.lastTurnEndReason.error
      if (config.output === 'jsonl') {
        emit(io, {
          type: 'error',
          code: 'tool_error',   // agent-loop reason=error covers tool + provider mid-turn failures
          terminal: false,      // safe default: bot retry với backoff
          retry_after_sec: 5,
          message: `Turn failed: ${err?.message ?? err?.code ?? JSON.stringify(turnState.lastTurnEndReason).slice(0, 300)}`,
        })
      } else {
        io.stderr.write(`ahv-bot: tool_error: ${err?.message ?? err?.code ?? 'unknown'}\n`)
      }
      io.exit(2)
      return
    }
    if (!turnState.sawAssistantFinal && config.output === 'jsonl') {
      // Turn kết thúc completed nhưng model không trả text (rare — tool-only
      // turn hoặc empty reply). Bot cần phân biệt vs "success + có câu trả
      // lời", nên emit error stopped để bot handle.
      emit(io, {
        type: 'error',
        code: 'internal_error',
        terminal: true,
        retry_after_sec: 0,
        message: 'turn completed nhưng không có assistant_final message',
      })
      io.exit(1)
      return
    }
    io.exit(0)
  } finally {
    disposeStream?.()
    disposeErrors?.()
    disposeTerminals?.()
    dispose()
  }
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch {
    // Missing or unreadable: the caller treats both as "cannot run here".
    return false
  }
}

/**
 * Find the project directory a resumed Session can no longer run in.
 * dsh 0.2.1 confines tools to the Session header `cwd`, and its
 * working-directory service restores a vanished directory only to that header
 * `cwd`; once the header directory is gone, every tool fails inside the sandbox
 * (`bwrap: Can't find source path`), and moving the Session elsewhere keeps the
 * write permission on the missing path.
 * @param session - the resumed Session.
 * @returns the missing header directory, or undefined when the Session has none or it exists.
 */
export function missingSessionDirectory(session: Session): string | undefined {
  const root = session.header.cwd
  return root === undefined || isDirectory(root) ? undefined : root
}

/**
 * Fail a resume whose Session project directory is gone, without starting a turn.
 * The row is the bot's "session not found" error: `code: internal_error`,
 * `terminal: true`, and a message containing "session" and "not found", so the
 * bot forgets the id and opens a fresh Session in its project directory;
 * `reason: session_dir_missing` names the cause. The Session log is left as is.
 * @param io - process-facing effects.
 * @param sessionId - the resumed Session id.
 * @param directory - the missing header directory.
 * @param output - the requested output mode.
 */
function reportMissingSessionDirectory(io: BotIo, sessionId: string, directory: string, output: 'jsonl' | 'text'): void {
  const message = `Session "${sessionId}" not found at its project directory ${JSON.stringify(directory)}; start a new session`
  if (output === 'jsonl') {
    emit(io, { type: 'error', code: 'internal_error', terminal: true, retry_after_sec: 0, message, reason: 'session_dir_missing' })
  } else {
    io.stderr.write(`ahv-bot: internal_error: ${message}\n`)
  }
  io.exit(1)
}

/**
 * Mount the bot runner.
 * @param ctx - plugin context with the launcher's appExit + core services.
 * @param config - validated bot config resolved from botStartup.
 */
export function apply(ctx: Context, config: Config): void {
  const exit = ctx.get('appExit')
  if (exit === undefined) {
    throw new Error('bot-runner: the launcher must provide ctx.appExit before the tree mounts')
  }
  const io: BotIo = { stdout: internals.stdout, stderr: internals.stderr, exit }

  // The caller's file is data, not a template: the core persona suffix would
  // substitute `{{model}}` and throw on any other `{{…}}` group at every step.
  if (config.systemSuffix !== '') {
    ctx.systemPrompt.section({
      name: 'ahv:system-file',
      order: ctx.systemPrompt.getSectionOrder('DEPLOYMENT_PERSONA_SUFFIX'),
      interpolate: false,
      text: config.systemSuffix,
    })
  }

  const abortHandler = () => io.exit(124)
  process.once('SIGTERM', abortHandler)
  process.once('SIGINT', abortHandler)

  void run(ctx, config, io).catch((error: unknown) => { fail(io, error, config.output) })
}
