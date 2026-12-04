import type { MessageId, UserMessage } from '@deepseek-ai/dsh-llm'
import { TOOL_OUTCOME_UNKNOWN } from '@deepseek-ai/dsh-session'
import type { SessionEvent, SessionLogOffset } from '@deepseek-ai/dsh-session'
import type {} from './runtime-types.ts'

/** Request identity shared by Web, headless and the bot adapter. */
export function requestIdOf(message: UserMessage): string | undefined {
  const { source } = message
  if ('rpcId' in source && typeof source.rpcId === 'string') return source.rpcId
}

/**
 * Identify human input in a live message or persisted receipt.
 * The Web controller declares the retry source in its own project, but logs
 * also carry that source when read by callers without the controller.
 */
export function isRequestInputSource(source: { readonly kind: string }): boolean {
  return source.kind === 'user' || source.kind === 'retry'
}

export interface SessionRequestReceipt {
  readonly message: UserMessage
  /** Last settled attempt, including its answer, on this specific Session. */
  readonly attempt: readonly SessionEvent[] | undefined
  /** Earlier attempts that recovered the same input before the latest one. */
  readonly earlierAttempts?: readonly (readonly SessionEvent[])[]
  /** Where the original message is parked, if it is still queued. */
  readonly pending: 'next-turn' | 'next-step' | undefined
  /** The original message belongs to an open turn. */
  readonly active: boolean
}

/**
 * Find the original input and its last settled attempt. An interruption may
 * have requeued the same message, so a later claim can own a turn even when
 * there is no second user/message. Seeded input belongs to the source Session.
 */
export function requestReceipt(
  events: readonly SessionEvent[], inheritedEventCount: SessionLogOffset, requestId: string,
): SessionRequestReceipt | undefined {
  return receiptForInput(events, inheritedEventCount, input => requestIdOf(input) === requestId)
}

/**
 * Find the recorded receipt for an exact admitted inbox message.
 * @param events - ordered Session history.
 * @param inheritedEventCount - first event owned by the Session.
 * @param messageId - stable identity of the admitted input.
 * @returns the input and its recorded attempts, if available.
 */
export function messageReceipt(
  events: readonly SessionEvent[], inheritedEventCount: SessionLogOffset, messageId: MessageId,
): SessionRequestReceipt | undefined {
  return receiptForInput(events, inheritedEventCount, input => input.id === messageId)
}

function receiptForInput(
  events: readonly SessionEvent[], inheritedEventCount: SessionLogOffset, match: (input: UserMessage) => boolean,
): SessionRequestReceipt | undefined {
  const queues: Record<'next-turn' | 'next-step', UserMessage[]> = { 'next-turn': [], 'next-step': [] }
  const inherited = new Set<MessageId>()
  let message: UserMessage | undefined
  const identify = (input: UserMessage, own: boolean): void => {
    if (!own) inherited.add(input.id)
    else if (!inherited.has(input.id) && match(input)) message ??= input
  }
  let attempt: readonly SessionEvent[] | undefined
  const earlierAttempts: Array<readonly SessionEvent[]> = []
  let start: number | undefined
  let claimed = false
  for (const event of events) {
    const own = event.seq >= inheritedEventCount
    switch (event.type) {
      case 'turn/start':
        start = event.seq
        claimed = false
        break
      case 'agent/inbox/spliced': {
        const { target, start: index, removedCount, inserted, outcome } = event.data
        const removed = queues[target].splice(index, removedCount ?? 0, ...inserted)
        for (const input of inserted) identify(input, own)
        if (!own) break
        if (message !== undefined && outcome !== 'canceled' && removed.some(input => input.id === message?.id)) {
          claimed = true
        }
        break
      }
      case 'user/message':
        identify(event.data, own)
        if (own) claimed ||= event.data.id === message?.id
        break
      case 'turn/end':
        if (own && claimed && start !== undefined) {
          if (attempt !== undefined) earlierAttempts.push(attempt)
          attempt = events.slice(start, event.seq + 1)
        }
        claimed = false
        start = undefined
        break
    }
  }
  if (message === undefined) return undefined
  const id = message.id
  const pending = (['next-turn', 'next-step'] as const).find(target => queues[target].some(input => input.id === id))
  return { message, attempt, ...earlierAttempts.length === 0 ? {} : { earlierAttempts }, pending, active: start !== undefined && claimed }
}

/**
 * Find an interrupted turn whose recorded tool call lacks a confirmed outcome.
 * @param events - an attempt or a Session log.
 * @param inheritedEventCount - first event owned by the Session.
 * @returns the turn's terminal, if the caller must surface uncertainty before proceeding.
 */
export function interruptedToolOutcome(
  events: readonly SessionEvent[], inheritedEventCount = 0,
): SessionEvent<'turn/end'> | undefined {
  const end = events.findLastIndex(event => event.type === 'turn/end')
  const terminal = events[end]
  if (terminal?.type !== 'turn/end' || terminal.seq < inheritedEventCount
    || terminal.data.reason.kind !== 'interrupted') return undefined
  for (let index = end - 1; index >= 0; index--) {
    const event = events[index]
    if (event === undefined || event.seq < inheritedEventCount || event.type === 'turn/start') break
    if (event.type === 'tool/result' && event.data.error?.code === TOOL_OUTCOME_UNKNOWN) return terminal
  }
}
