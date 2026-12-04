/** Durable correlation between a parent's receipt and one child inbox admission. @module */

import type { MessageId, UserMessage } from '@deepseek-ai/dsh-llm'
import type { TOOL_OUTCOME_UNKNOWN } from '@deepseek-ai/dsh-session'
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session'

/** Why delegated work cannot supply a confirmed response. */
export type DelegatedRequestProblem = 'interrupted' | typeof TOOL_OUTCOME_UNKNOWN

/** An exact child input, or a historical association that predates input identity. */
export interface DelegatedInput {
  readonly seq: number
  readonly messageId?: MessageId
}

type RequestWork =
  | { childId: SessionId; messageId: MessageId; kind: 'admitted' }
  | { childId: SessionId; messageId?: MessageId; kind: DelegatedRequestProblem }

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    /** A keyed caller's child admission or a terminal recovery failure. */
    'subagent/request-work': RequestWork
  }
}

/**
 * Follow both surface inputs and claims of previously logged inputs across reopen.
 * @param inbox - initial queues when observing only a live suffix.
 * @returns a fold that yields the messages claimed by each event.
 */
export function trackClaims(inbox?: Readonly<Record<'next-turn' | 'next-step', readonly UserMessage[]>>) {
  const queues = { 'next-turn': [...inbox?.['next-turn'] ?? []], 'next-step': [...inbox?.['next-step'] ?? []] }
  return (event: SessionEvent): readonly UserMessage[] => {
    if (event.type === 'user/message') return [event.data]
    if (event.type !== 'agent/inbox/spliced') return []
    const { target, start, removedCount, inserted, outcome } = event.data
    const removed = queues[target].splice(start, removedCount ?? 0, ...inserted)
    return outcome === 'canceled' ? [] : removed
  }
}

/**
 * Match a child's relay or settlement to the parent-owned admission.
 * @param source - a message's recorded producer.
 * @param childId - expected sender.
 * @param work - expected child input.
 * @returns whether the notice belongs to the expected input.
 */
export function answersDelivery(source: UserMessage['source'], childId: SessionId, work: DelegatedInput): boolean {
  return (source.kind === 'subagent-settled' || source.kind === 'agent-message')
    && source.senderSessionId === childId && source.replyTo === work.messageId
}
