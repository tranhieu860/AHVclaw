/** Recover a caller's answer from the same Session after its delegated work settles. @module */

import { interruptedToolOutcome, requestReceipt, type SessionRequestReceipt } from '@deepseek-ai/dsh-agent'
import type { MessageId, ToolCallId } from '@deepseek-ai/dsh-llm'
import { TOOL_OUTCOME_UNKNOWN } from '@deepseek-ai/dsh-session'
import type { SessionEvent, SessionId, SessionLogOffset } from '@deepseek-ai/dsh-session'
import type {} from './catalog.ts'
import type {} from './continuation-messages.ts'
import { answersDelivery, trackClaims } from './request-work.ts'
import type { DelegatedInput, DelegatedRequestProblem } from './request-work.ts'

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
  return { ...receipt, ...followDelegatedAttempt(events, inheritedEventCount, first, rest, receipt.message.id) }
}

/** Settled response and child work that still owes it a notice. */
export interface DelegatedRequestReceipt extends SessionRequestReceipt {
  readonly waitingFor: ReadonlyMap<SessionId, DelegatedInput>
  /** A delegated input could not supply a confirmed response. */
  readonly problem?: DelegatedRequestProblem
}

/** Follow child notices for one attempt, including across unrelated parent turns. */
export function followDelegatedAttempt(
  events: readonly SessionEvent[], inheritedEventCount: SessionLogOffset, initial: readonly SessionEvent[],
  retries: readonly (readonly SessionEvent[])[] = [], inputId?: MessageId,
): Pick<DelegatedRequestReceipt, 'attempt' | 'waitingFor' | 'problem'> {
  const children = new Map<string, SessionId>()
  const waiting = new Map<SessionId, DelegatedInput>()
  const sends = new Map<ToolCallId, { target: SessionId; step: number }>()
  const claimed = trackClaims()
  let attempt = initial
  let start: number | undefined
  let continued = false

  const catalogChild = (event: SessionEvent<'subagent/catalog'>): void => {
    const { childId } = event.data
    children.set(childId, childId)
    if ('name' in event.data) children.set(event.data.name, childId)
  }

  const linkChild = (event: SessionEvent, linked: Map<SessionId, DelegatedInput>): void => {
    if (event.type === 'subagent/request-work' && event.data.kind === 'admitted') {
      linked.set(event.data.childId, { seq: event.seq, messageId: event.data.messageId })
    } else if (event.type === 'subagent/catalog') {
      catalogChild(event)
      if (!linked.has(event.data.childId)) linked.set(event.data.childId, { seq: event.seq })
    } else if (event.type === 'tool/call' && event.data.name === 'send_message') {
      const target = children.get(recipientOf(event.data.arguments) ?? '')
      if (target !== undefined) sends.set(event.data.callId, { target, step: event.data.step })
    } else if (event.type === 'tool/result' && !event.data.message.isError) {
      const send = sends.get(event.data.message.source.callId)
      const replayed = event.sourceEventSeqs?.some(seq => events[seq]?.type === 'tool/result') === true
      if (!replayed && send?.step === event.data.step && linked.get(send.target)?.messageId === undefined) {
        linked.set(send.target, { seq: event.seq })
      }
    }
  }

  const problemAt = (event: SessionEvent): DelegatedRequestProblem | undefined => {
    if (event.type !== 'subagent/request-work' || event.data.kind === 'admitted') return undefined
    const record = event.data
    const input = waiting.get(record.childId)
    if (input !== undefined && input.messageId === record.messageId && event.seq > input.seq) return record.kind
  }

  const initialStart = attempt[0]?.seq ?? 0
  for (let offset = 0; offset < initialStart; offset++) {
    const event = events[offset]
    if (event === undefined) break
    claimed(event)
    if (event.type === 'subagent/catalog' && offset >= inheritedEventCount) catalogChild(event)
  }

  for (const event of attempt) {
    linkChild(event, waiting)
    for (const { id, source } of claimed(event)) {
      if (inputId !== undefined && id !== inputId) {
        if (source.kind === 'user' || source.kind === 'retry') {
          return { attempt: undefined, waitingFor: new Map(), problem: 'interrupted' }
        }
        if (source.kind === 'agent-message' || source.kind === 'subagent-settled') {
          const input = waiting.get(source.senderSessionId)
          if (input === undefined || !answersDelivery(source, source.senderSessionId, input)) {
            return { attempt: undefined, waitingFor: new Map(), problem: 'interrupted' }
          }
        }
      }
      if (source.kind !== 'subagent-settled') continue
      const input = waiting.get(source.senderSessionId)
      if (input !== undefined && answersDelivery(source, source.senderSessionId, input)) waiting.delete(source.senderSessionId)
    }
  }

  const nextChildren = new Map<SessionId, DelegatedInput>()
  const settled = new Set<SessionId>()
  const end = attempt.at(-1)?.seq ?? -1
  const retried = new Set<number | undefined>(retries.map(events => events[0]?.seq))
  const lastRetry = retries.at(-1)?.at(-1)?.seq ?? end
  let foreignInput = false
  const superseded = new Set<SessionId>()
  let lost = false
  for (let offset = end + 1; (waiting.size > 0 || offset <= lastRetry) && offset < events.length; offset++) {
    const event = events[offset]
    if (event === undefined) break
    const problem = problemAt(event)
    if (problem !== undefined) return { attempt, waitingFor: new Map(), problem }
    if (event.type === 'turn/start') {
      start = offset
      continued = retried.has(event.seq)
      foreignInput = false
      nextChildren.clear()
      sends.clear()
      settled.clear()
    }
    for (const { id, source, content } of claimed(event)) {
      if (start === undefined) continue
      if ((source.kind === 'user' || source.kind === 'retry')
          && (inputId !== undefined ? id !== inputId : !retried.has(start))) foreignInput = true
      if (source.kind !== 'subagent-settled' && source.kind !== 'agent-message') continue
      const input = waiting.get(source.senderSessionId)
      if (input === undefined || !answersDelivery(source, source.senderSessionId, input)) {
        if (inputId !== undefined || source.replyTo !== undefined) foreignInput = true
        continue
      }
      continued = true
      if (source.kind === 'subagent-settled') {
        // Historical managers put this diagnostic at the end of their own notice.
        const last = content.at(-1)
        if (source.stopReason === 'error' && last?.type === 'text'
          && last.text === 'TOOL_OUTCOME_UNKNOWN: A prior tool call has no confirmed result.') {
          return { attempt, waitingFor: new Map(), problem: TOOL_OUTCOME_UNKNOWN }
        }
        settled.add(source.senderSessionId)
      }
    }
    if (event.type !== 'turn/end') {
      if (start !== undefined) linkChild(event, nextChildren)
      continue
    }
    if (continued && !foreignInput && start !== undefined) {
      const continuation = events.slice(start, offset + 1)
      if (event.data.reason.kind !== 'interrupted') {
        attempt = continuation
        for (const child of settled) {
          waiting.delete(child)
          superseded.delete(child)
        }
      } else if (interruptedToolOutcome(continuation) !== undefined) {
        return { attempt: continuation, waitingFor: new Map() }
      } else if (retried.has(start)) {
        attempt = continuation
      }
      for (const [child, input] of nextChildren) {
        waiting.set(child, input)
        superseded.delete(child)
      }
    } else {
      if (start !== undefined && retried.has(start) && foreignInput) {
        return { attempt: undefined, waitingFor: new Map(), problem: 'interrupted' }
      }
      for (const child of nextChildren.keys()) {
        const input = waiting.get(child)
        if (input?.messageId !== undefined) superseded.add(child)
        else lost = waiting.delete(child) || lost
      }
      for (const child of settled) lost = waiting.delete(child) || lost
    }
    start = undefined
  }
  if (lost || superseded.size > 0) return { attempt, waitingFor: new Map(), problem: 'interrupted' }
  return { attempt, waitingFor: waiting }
}
