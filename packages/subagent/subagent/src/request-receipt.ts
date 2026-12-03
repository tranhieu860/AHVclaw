/** Recover a caller's answer from the same Session after its delegated work settles. @module */

import { interruptedToolOutcome, requestReceipt, type SessionRequestReceipt } from '@deepseek-ai/dsh-agent'
import type { ToolCallId, UserMessage } from '@deepseek-ai/dsh-llm'
import type { SessionEvent, SessionId, SessionLogOffset } from '@deepseek-ai/dsh-session'
import type {} from './catalog.ts'
import type {} from './continuation-messages.ts'

/** Find the requested recipient in a recorded native send_message call. */
function recipientOf(args: string): string | undefined {
  try {
    const value: unknown = JSON.parse(args)
    if (typeof value === 'object' && value !== null && 'agent' in value && typeof value.agent === 'string') {
      return value.agent
    }
  } catch (_invalidArguments: unknown) {
    // Invalid calls supply no recipient evidence.
  }
}

/**
 * Follow parent turns that consume a notice or relay from a child started
 * or messaged during the request. Each settlement closes that child's
 * association after the receiving turn has durably handled the notice.
 * @param events - ordered Session history.
 * @param inheritedEventCount - first event owned by this Session.
 * @param requestId - caller's request identity.
 * @returns the original prompt and its latest settled response turn.
 */
export function delegatedRequestReceipt(
  events: readonly SessionEvent[], inheritedEventCount: SessionLogOffset, requestId: string,
): DelegatedRequestReceipt | undefined {
  const receipt = requestReceipt(events, inheritedEventCount, requestId)
  if (receipt === undefined) return undefined
  if (receipt.attempt === undefined) return { ...receipt, waitingFor: new Map() }
  const first = receipt.earlierAttempts?.[0] ?? receipt.attempt
  const rest = receipt.earlierAttempts === undefined ? [] : [...receipt.earlierAttempts.slice(1), receipt.attempt]
  return { ...receipt, ...followDelegatedAttempt(events, inheritedEventCount, first, rest) }
}

/** Settled response and child work that still owes it a notice. */
export interface DelegatedRequestReceipt extends SessionRequestReceipt {
  readonly waitingFor: ReadonlyMap<SessionId, number>
}

/** Follow child notices for one attempt, including across unrelated parent turns. */
export function followDelegatedAttempt(
  events: readonly SessionEvent[], inheritedEventCount: SessionLogOffset, initial: readonly SessionEvent[],
  retries: readonly (readonly SessionEvent[])[] = [],
): Pick<DelegatedRequestReceipt, 'attempt' | 'waitingFor'> {
  const children = new Map<string, SessionId>()
  const waiting = new Map<SessionId, number>()
  const sends = new Map<ToolCallId, { target: SessionId; step: number }>()
  let attempt = initial
  let start: number | undefined
  let continued = false
  const queues: Record<'next-turn' | 'next-step', UserMessage[]> = { 'next-turn': [], 'next-step': [] }

  const claimed = (event: SessionEvent): UserMessage[] => {
    if (event.type === 'user/message') return [event.data]
    if (event.type !== 'agent/inbox/spliced') return []
    const { target, start, removedCount, inserted, outcome } = event.data
    const removed = queues[target].splice(start, removedCount ?? 0, ...inserted)
    return outcome === 'canceled' ? [] : removed
  }

  const linkChild = (event: SessionEvent, linked: Map<SessionId, number>): void => {
    if (event.type === 'subagent/catalog') {
      const { childId } = event.data
      children.set(childId, childId)
      if ('name' in event.data) children.set(event.data.name, childId)
      linked.set(childId, event.seq)
    } else if (event.type === 'tool/call' && event.data.name === 'send_message') {
      const target = children.get(recipientOf(event.data.arguments) ?? '')
      if (target !== undefined) sends.set(event.data.callId, { target, step: event.data.step })
    } else if (event.type === 'tool/result' && !event.data.message.isError) {
      const send = sends.get(event.data.message.source.callId)
      const replayed = event.sourceEventSeqs?.some(seq => events[seq]?.type === 'tool/result') === true
      if (!replayed && send?.step === event.data.step) linked.set(send.target, event.seq)
    }
  }
  const initialStart = attempt[0]?.seq ?? 0
  for (let offset = 0; offset < initialStart; offset++) {
    const event = events[offset]
    if (event === undefined) break
    claimed(event)
    if (event.type !== 'subagent/catalog' || offset < inheritedEventCount) continue
    const { childId } = event.data
    children.set(childId, childId)
    if ('name' in event.data) children.set(event.data.name, childId)
  }

  for (const event of attempt) {
    linkChild(event, waiting)
    for (const { source } of claimed(event)) {
      if (source.kind === 'subagent-settled') waiting.delete(source.senderSessionId)
    }
  }

  const nextChildren = new Map<SessionId, number>()
  const settled = new Set<SessionId>()
  const end = attempt.at(-1)?.seq ?? -1
  const retried = new Set<number | undefined>(retries.map(events => events[0]?.seq))
  const lastRetry = retries.at(-1)?.at(-1)?.seq ?? end
  for (let offset = end + 1; (waiting.size > 0 || offset <= lastRetry) && offset < events.length; offset++) {
    const event = events[offset]
    if (event === undefined) break
    if (event.type === 'turn/start') {
      start = offset
      continued = retried.has(event.seq)
      nextChildren.clear()
      sends.clear()
      settled.clear()
    }
    for (const { source } of claimed(event)) {
      if (start !== undefined && (source.kind === 'subagent-settled' || source.kind === 'agent-message')
        && waiting.has(source.senderSessionId)) {
        continued = true
        if (source.kind === 'subagent-settled') settled.add(source.senderSessionId)
      }
    }
    if (event.type !== 'turn/end') {
      linkChild(event, nextChildren)
      continue
    }
    if (continued && start !== undefined) {
      const continuation = events.slice(start, offset + 1)
      for (const [child, seq] of nextChildren) waiting.set(child, seq)
      if (event.data.reason.kind !== 'interrupted') {
        attempt = continuation
        for (const child of settled) waiting.delete(child)
      } else if (interruptedToolOutcome(continuation) !== undefined) {
        return { attempt: continuation, waitingFor: new Map() }
      } else if (retried.has(start)) {
        attempt = continuation
      }
    }
    start = undefined
  }
  return { attempt, waitingFor: waiting }
}
