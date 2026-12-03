import type { UserMessage } from '@deepseek-ai/dsh-llm'
import type { SessionEvent, SessionLogOffset } from '@deepseek-ai/dsh-session'
import type {} from './runtime-types.ts'

/** Request identity shared by Web, headless and the bot adapter. */
export function requestIdOf(message: UserMessage): string | undefined {
  const { source } = message
  if ('rpcId' in source && typeof source.rpcId === 'string') return source.rpcId
}

export interface SessionRequestReceipt {
  readonly message: UserMessage
  /** Last settled attempt, including its answer, on this specific Session. */
  readonly attempt: readonly SessionEvent[] | undefined
}

/**
 * Find the original input and its last settled attempt. An interruption may
 * have requeued the same message, so a later claim can own a turn even when
 * there is no second user/message. Seeded input belongs to the source Session.
 */
export function requestReceipt(
  events: readonly SessionEvent[], inheritedEventCount: SessionLogOffset, requestId: string,
): SessionRequestReceipt | undefined {
  const queues: Record<'next-turn' | 'next-step', UserMessage[]> = { 'next-turn': [], 'next-step': [] }
  let message: UserMessage | undefined
  let attempt: readonly SessionEvent[] | undefined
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
        if (!own) break
        message ??= inserted.find(input => requestIdOf(input) === requestId)
        if (message !== undefined && outcome !== 'canceled' && removed.some(input => input.id === message?.id)) {
          claimed = true
        }
        break
      }
      case 'user/message':
        if (own && requestIdOf(event.data) === requestId) {
          message ??= event.data
          claimed ||= event.data.id === message.id
        }
        break
      case 'turn/end':
        if (own && claimed && start !== undefined) attempt = events.slice(start, event.seq + 1)
        claimed = false
        start = undefined
        break
    }
  }
  return message === undefined ? undefined : { message, attempt }
}
