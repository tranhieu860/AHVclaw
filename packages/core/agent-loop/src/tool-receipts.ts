/** Tool call evidence scoped to one turn and its interrupted input claims. */
import type { MessageId, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { SessionEvent, UserMessage } from '@deepseek-ai/dsh-session'
import { recoverableInput } from './inbox.ts'
import type { SettledToolCall } from '@deepseek-ai/dsh-tools'

export class ToolReceipts {
  private readonly queues: Record<'next-turn' | 'next-step', UserMessage[]> = { 'next-turn': [], 'next-step': [] }
  private readonly interrupted = new Map<MessageId, Map<ToolCallId, SettledToolCall>>()
  private readonly inputs = new Set<MessageId>()
  private readonly calls = new Map<ToolCallId, SessionEvent<'tool/call'>>()
  private settled = new Map<ToolCallId, SettledToolCall>()
  private open = false

  constructor(seed: readonly SessionEvent[], inheritedEventCount: number) {
    for (const event of seed) this.observe(event, event.seq >= inheritedEventCount)
  }

  get results(): ReadonlyMap<ToolCallId, SettledToolCall> {
    return this.settled
  }

  observe(event: SessionEvent, own = true): void {
    switch (event.type) {
      case 'turn/start':
        this.open = own
        this.inputs.clear()
        this.calls.clear()
        this.settled = new Map()
        break
      case 'agent/inbox/spliced': {
        const { target, start, removedCount, inserted, outcome } = event.data
        const removed = this.queues[target].splice(start, removedCount ?? 0, ...inserted)
        for (const input of removed) {
          if (outcome === 'canceled') {
            if (!inserted.some(item => item.id === input.id)) this.interrupted.delete(input.id)
          } else this.claim(input)
        }
        break
      }
      case 'user/message':
        this.claim(event.data)
        break
      case 'tool/call':
        if (this.open) this.calls.set(event.data.callId, event)
        break
      case 'tool/result': {
        if (!this.open || event.surfaceOp !== 'append') break
        const { message, turn, step } = event.data
        const call = this.calls.get(message.source.callId)
        if (call === undefined || call.data.turn !== turn || call.data.step !== step) break
        if (!this.settled.has(call.data.callId)) this.settled.set(call.data.callId, { call: call.data, result: event })
        this.calls.delete(call.data.callId)
        break
      }
      case 'turn/end':
        if (this.open) {
          for (const id of this.inputs) {
            if (event.data.reason.kind === 'interrupted' && this.settled.size > 0) this.interrupted.set(id, this.settled)
            else this.interrupted.delete(id)
          }
        }
        this.open = false
        break
    }
  }

  private claim(input: UserMessage): void {
    const { id } = input
    if (!recoverableInput(input)) return
    if (!this.open || this.inputs.has(id)) return
    this.inputs.add(id)
    for (const [callId, receipt] of this.interrupted.get(id) ?? []) {
      if (!this.settled.has(callId)) this.settled.set(callId, receipt)
    }
  }
}
