/** Recover a caller's answer from the same Session after its delegated work settles. @module */

import { requestIdOf, requestReceipt, type SessionRequestReceipt } from '@deepseek-ai/dsh-agent'
import type { ToolCallId } from '@deepseek-ai/dsh-llm'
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
 * association. A later user message closes the request's continuation window.
 * @param events - ordered Session history.
 * @param inheritedEventCount - first event owned by this Session.
 * @param requestId - caller's request identity.
 * @returns the original prompt and its latest settled response turn.
 */
export function delegatedRequestReceipt(
  events: readonly SessionEvent[], inheritedEventCount: SessionLogOffset, requestId: string,
): SessionRequestReceipt | undefined {
  const receipt = requestReceipt(events, inheritedEventCount, requestId)
  if (receipt?.attempt === undefined) return receipt
  const children = new Map<string, SessionId>()
  const waiting = new Set<SessionId>()
  const sends = new Map<ToolCallId, SessionId>()
  let attempt = receipt.attempt
  let start: number | undefined
  let continued = false

  const linkChild = (event: SessionEvent, linked: Set<SessionId>): void => {
    if (event.type === 'subagent/catalog') {
      const { childId } = event.data
      children.set(childId, childId)
      if ('name' in event.data) children.set(event.data.name, childId)
      linked.add(childId)
    } else if (event.type === 'tool/call' && event.data.name === 'send_message') {
      const target = children.get(recipientOf(event.data.arguments) ?? '')
      if (target !== undefined) sends.set(event.data.callId, target)
    } else if (event.type === 'tool/result' && !event.data.message.isError) {
      const target = sends.get(event.data.message.source.callId)
      if (target !== undefined) linked.add(target)
    }
  }
  const settlementOf = (event: SessionEvent): SessionId | undefined => {
    if (event.type === 'user/message' && event.data.source.kind === 'subagent-settled') {
      return event.data.source.senderSessionId
    }
  }

  const initialStart = attempt[0]?.seq ?? 0
  for (let offset = inheritedEventCount; offset < initialStart; offset++) {
    const event = events[offset]
    if (event?.type !== 'subagent/catalog') continue
    const { childId } = event.data
    children.set(childId, childId)
    if ('name' in event.data) children.set(event.data.name, childId)
  }
  for (const event of attempt) {
    linkChild(event, waiting)
    const settled = settlementOf(event)
    if (settled !== undefined) waiting.delete(settled)
  }

  const nextChildren = new Set<SessionId>()
  const end = attempt.at(-1)?.seq ?? -1
  for (let offset = end + 1; (waiting.size > 0 || continued) && offset < events.length; offset++) {
    const event = events[offset]
    if (event === undefined) break
    if (event.type === 'turn/start') {
      start = offset
      continued = false
      nextChildren.clear()
      sends.clear()
    } else if (event.type === 'user/message') {
      const { source } = event.data
      if ((source.kind === 'user' || requestIdOf(event.data) !== undefined) && event.data.id !== receipt.message.id) break
      if ((source.kind === 'subagent-settled' || source.kind === 'agent-message') && waiting.has(source.senderSessionId)) {
        continued = true
        if (source.kind === 'subagent-settled') waiting.delete(source.senderSessionId)
      }
    } else if (event.type === 'turn/end' && continued && start !== undefined) {
      attempt = events.slice(start, offset + 1)
      for (const child of nextChildren) waiting.add(child)
      continued = false
    } else {
      linkChild(event, nextChildren)
    }
  }
  return { ...receipt, attempt }
}
