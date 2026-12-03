/**
 * Schedules one assistant step's tool calls. Exclusive calls form barriers;
 * parallel calls use a bounded rolling pool and are reclassified before start.
 * Dispatch may overlap, while policy, results, and result context remain
 * model-ordered. Abort or an internal scheduler failure stops replenishment
 * and drains started calls.
 *
 * Abort records synthetic error results for skipped calls so replay stays
 * valid. A terminal scheduler failure rejects after draining; the owning step
 * records conservative recovery results before closing.
 * @module dsh-tools/batch
 */

import { isDeepStrictEqual } from 'node:util'
import { ToolBatchExecutionError } from './registry.ts'
import { TOOL_ABORTED_BEFORE_DISPATCH } from './contracts.ts'
import type { ToolBatchInput, ToolBatchResult, ToolCallResult, SettledToolCall } from './registry.ts'
import { createToolResultMessage, type ToolCallBlock, type ToolCallId } from '@deepseek-ai/dsh-llm'
import { SessionSeq, type SessionEventMap, type UserMessage } from '@deepseek-ai/dsh-session'
import type { ToolExecutionInput, ToolExecutionMode, ToolExecutionResult, ToolRunContext } from './contracts.ts'
import type { ScheduledToolDispatch, ToolExecutionPipeline } from './pipeline.ts'
import { assertNever } from '@deepseek-ai/dsh-util-values'

/** Concurrency-safe calls of one batch that run at once when the batch sets no `maxParallelToolCalls`. */
export const DEFAULT_MAX_PARALLEL_TOOL_CALLS = 10

/** One tool call after argument parsing, ready to schedule. */
interface PlannedCall {
  block: ToolCallBlock
  exec: ToolExecutionInput
}

/** Settled dispatch awaiting model-order finalization. */
type Slot = (ScheduledToolDispatch & { exec: ToolRunContext })
  | { kind: 'recorded'; result: ToolExecutionResult; source: SessionSeq }

/** One scheduler group outcome, including a drained cancellation. */
interface GroupOutcome {
  consumed: number
  aborted: boolean
  /** Whether any committed result carried {@link ToolExecutionResult.concludesTurn}. */
  concluded: boolean
}

/**
 * Execute raw calls with ordered policy and results around overlapping tool bodies.
 * Abort drains started calls and synthesizes results for skipped calls. Internal
 * failures drain before rejecting with the already committed results and context.
 * Concurrency-safe calls run at most `input.maxParallelToolCalls` at once, or
 * {@link DEFAULT_MAX_PARALLEL_TOOL_CALLS} without an override.
 * @param input - raw calls, optional concurrency override, and optional Session owner.
 * @param pipeline - invocation stages that resolve each call's definition.
 * @returns model-ordered outcomes after every started body has settled.
 * @throws RangeError when the explicit concurrency override is not a positive integer.
 */
export async function executeToolBatch(input: ToolBatchInput, pipeline: ToolExecutionPipeline): Promise<ToolBatchResult> {
  const { calls: toolCalls, signal, agent, toolStep, maxParallelToolCalls } = input
  if (maxParallelToolCalls !== undefined && (!Number.isInteger(maxParallelToolCalls) || maxParallelToolCalls < 1)) {
    throw new RangeError('maxParallelToolCalls must be a positive integer')
  }
  const settlement = new BatchSettlement(input)
  try {
    // Inputs are distinct because tools/execute wrappers may replace `exec.signal`.
    const planned: PlannedCall[] = toolCalls.map(block => ({
      block,
      exec: {
        callId: block.id,
        name: block.name,
        arguments: parseArguments(block.arguments),
        ...agent === undefined ? {} : { agent },
        ...toolStep === undefined ? {} : { toolStep },
        signal,
      },
    }))

    let next = 0
    let concluded = false
    while (next < planned.length) {
      // Commit before classifying again so registry changes affect unstarted calls.
      // oxlint-disable-next-line typescript/no-non-null-assertion -- bounded by the loop condition
      const first = planned[next]!
      const mode = settlement.has(first.block.id) ? 'exclusive' : pipeline.executionMode(first.exec).kind
      const group = mode === 'parallel' ? planned.slice(next) : [first]
      const outcome = await runGroup(
        pipeline, settlement, maxParallelToolCalls ?? DEFAULT_MAX_PARALLEL_TOOL_CALLS, group, mode, signal,
      )
      next += outcome.consumed
      concluded ||= outcome.concluded
      if (outcome.aborted) {
        for (const call of planned.slice(next)) settlement.skip(call.block)
        return settlement.result(concluded)
      }
    }
    return settlement.result(concluded)
  } catch (error: unknown) {
    throw new ToolBatchExecutionError(error, settlement.result())
  }
}

/** Parse model arguments, preserving invalid JSON as text and mapping empty input to `{}`. */
function parseArguments(raw: string): unknown {
  try {
    return raw ? JSON.parse(raw) : {}
  } catch (_error: unknown) {
    // Preserve malformed model input for tool-owned argument diagnostics.
    return raw
  }
}

/**
 * Run one exclusive barrier or parallel pool. Later calls are reclassified
 * before start; an exclusive reclassification waits for the current pool to
 * drain and remains for the caller's next barrier. Results and contexts commit
 * in model order. Abort stops starts, drains and commits started calls, accepts
 * their contexts into the owning batch, records results for skipped calls, and
 * returns an aborted outcome. Scheduler failure drains dispatches and rejects
 * for the owning step to record recovery results.
 */
async function runGroup(
  pipeline: ToolExecutionPipeline,
  settlement: BatchSettlement,
  maxParallelToolCalls: number,
  group: PlannedCall[],
  mode: ToolExecutionMode['kind'],
  signal: AbortSignal,
): Promise<GroupOutcome> {
  const slots: (Slot | undefined)[] = group.map(() => undefined)
  // Started slots retain their `tool/call` seq so the result can cite it.
  const callSeqs: Array<SessionSeq | undefined> = group.map(() => undefined)
  let nextToStart = 0
  let committed = 0
  let started = 0
  let aborted: boolean = signal.aborted
  let concluded = false
  let schedulerFailure: { error: unknown } | undefined
  const throwSchedulerFailure = (): void => {
    if (schedulerFailure !== undefined) throw schedulerFailure.error
  }

  // `committed` advances only across contiguous model-order slots.
  const commitReady = async (): Promise<void> => {
    while (committed < group.length) {
      const slot = slots[committed]
      if (slot === undefined) break
      const call = group[committed]
      const result = slot.kind === 'recorded' ? slot.result : await pipeline.complete(slot.exec, slot)
      // oxlint-disable-next-line typescript/no-non-null-assertion -- bounded index
      settlement.commit(call!.block, result, callSeqs[committed], slot.kind === 'recorded' ? slot.source : undefined)
      concluded ||= result.concludesTurn === true
      committed++
    }
  }

  const inFlight = new Map<number, Promise<number>>()

  const startCall = async (index: number): Promise<void> => {
    // oxlint-disable-next-line typescript/no-non-null-assertion -- bounded index
    const call = group[index]!
    started++
    const recorded = settlement.replay(call)
    if (recorded !== undefined) {
      slots[index] = { kind: 'recorded', ...recorded }
      return
    }
    callSeqs[index] = settlement.start(call.block)
    const prepared = await pipeline.prepare(call.exec)
    throwSchedulerFailure()
    switch (prepared.kind) {
      case 'dispatch': {
        if (callSeqs[index] !== undefined && prepared.exec.agent !== undefined) {
          const { agent } = prepared.exec
          await agent.ctx.sessions.flush(agent.session)
          throwSchedulerFailure()
        }
        const promise = pipeline.dispatch(prepared.exec).then(
          (outcome) => {
            slots[index] = { ...outcome, exec: prepared.exec }
            return index
          },
          (error: unknown) => {
            schedulerFailure ??= { error }
            return index
          },
        )
        inFlight.set(index, promise)
        break
      }
      case 'post-result':
      case 'final-result':
        slots[index] = prepared
        break
      /* v8 ignore next -- closed-union exhaustiveness guard */
      default:
        assertNever(prepared, 'tool-call scheduler prepare result')
    }
  }

  const groupIds = new Set<ToolCallId>()
  const fillPool = async (): Promise<void> => {
    while (!aborted && nextToStart < group.length && inFlight.size < maxParallelToolCalls) {
      // Re-read later modes after ordered commits so registry changes can create a barrier.
      // oxlint-disable-next-line typescript/no-non-null-assertion -- bounded by the loop condition
      const nextCall = group[nextToStart]!
      if (nextToStart > 0 && mode === 'parallel'
        && (groupIds.has(nextCall.block.id) || settlement.has(nextCall.block.id)
          || pipeline.executionMode(nextCall.exec).kind !== 'parallel')) break
      groupIds.add(nextCall.block.id)
      await startCall(nextToStart)
      nextToStart++
      throwSchedulerFailure()
      await commitReady()
      throwSchedulerFailure()
      // Abort may arrive while pre-execute awaits.
      if (signal.aborted) aborted = true
    }
  }

  // Ordered pre-execute may await; only dispatch/body overlaps. A scheduler
  // failure stops new dispatches and reaches the turn boundary after every
  // already-started dispatch settles.
  try {
    await fillPool()
    while (inFlight.size > 0) {
      const settledIndex = await Promise.race(inFlight.values())
      inFlight.delete(settledIndex)
      throwSchedulerFailure()
      await commitReady()
      throwSchedulerFailure()
      // Abort may arrive while a tool or ordered commit awaits.

      if (signal.aborted) aborted = true
      await fillPool()
    }
  } catch (error: unknown) {
    schedulerFailure ??= { error }
    await Promise.allSettled(inFlight.values())
    throw schedulerFailure.error
  }

  if (aborted) {
    // Started calls and accepted context settle first; every remaining model
    // call then receives an ordered synthetic result before the turn aborts.
    for (const call of group.slice(started)) settlement.skip(call.block)
    return { consumed: group.length, aborted: true, concluded }
  }
  /* v8 ignore next -- unreachable: a non-aborted group commits every started call */
  if (committed !== started) throw new Error('tool-call scheduler: uncommitted settled calls')
  return { consumed: started, aborted: false, concluded }
}

/** Collect committed results and optionally append their durable Session events. */
class BatchSettlement {
  private readonly results: ToolCallResult[] = []
  private readonly contexts: UserMessage[] = []

  constructor(private readonly input: ToolBatchInput) {}

  has(id: ToolCallId): boolean {
    return this.input.log?.settledCalls?.has(id) === true
  }

  replay({ block, exec }: PlannedCall): { result: ToolExecutionResult; source: SessionSeq } | undefined {
    const receipt: SettledToolCall | undefined = this.input.log?.settledCalls?.get(block.id)
    if (receipt === undefined) return undefined
    if (receipt.call.name !== block.name || !isDeepStrictEqual(parseArguments(receipt.call.arguments), exec.arguments)) {
      const message = 'Tool call ID was already used with a different tool or arguments.'
      return { source: receipt.result.seq, result: {
        isError: true, content: [{ type: 'text', text: message }],
        error: { message, info: { name: 'ToolCallConflictError', code: 'TOOL_CALL_ID_CONFLICT' } },
      } }
    }
    const { message, error, meta } = receipt.result.data
    const content = [...message.content]
    const presentation = meta === undefined ? {} : { meta }
    const result: ToolExecutionResult = message.isError
      ? { isError: true, content, ...presentation, error: {
        message: content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n'),
        ...error === undefined ? {} : { info: error },
      } }
      : { isError: false, value: null, content, ...presentation }
    return { result, source: receipt.result.seq }
  }

  start(block: ToolCallBlock): SessionSeq | undefined {
    if (this.input.log === undefined) return undefined
    const { agent, log: { turn, step } } = this.input
    // oxlint-disable-next-line typescript/no-non-null-assertion -- ToolBatchInput requires agent whenever log is provided
    return agent!.session.append('tool/call', {
      turn, step, callId: block.id, name: block.name, arguments: block.arguments,
    }).seq
  }

  commit(
    block: ToolCallBlock, result: ToolExecutionResult, callSeq: SessionSeq | undefined, recordedSource?: SessionSeq,
  ): void {
    if (this.input.log !== undefined) {
      const { agent, log: { turn, step } } = this.input
      // oxlint-disable-next-line typescript/no-non-null-assertion -- ToolBatchInput requires agent whenever log is provided
      const { session } = agent!
      const data: SessionEventMap['tool/result'] = {
        turn, step,
        message: createToolResultMessage({ callId: block.id, content: result.content, isError: result.isError }),
        ...result.error?.info ? { error: result.error.info } : {},
        ...result.meta !== undefined ? { meta: result.meta } : {},
      }
      if (recordedSource === undefined) {
        // oxlint-disable-next-line typescript/no-non-null-assertion -- each ordinary result has a matching start
        session.append('tool/result', data, { surfaceOp: 'append', sourceEventSeqs: [callSeq!] })
      } else {
        // Every advertised call still gets a complete V4 lifecycle. This pair
        // is published together and cites the result that settled it, without
        // arming the pre-dispatch flush or invoking the tool pipeline.
        const replaySeq = SessionSeq(session.seq)
        session.append([
          ['tool/call', { turn, step, callId: block.id, name: block.name, arguments: block.arguments }],
          ['tool/result', data, { surfaceOp: 'append', sourceEventSeqs: [replaySeq, recordedSource] }],
        ])
      }
    }
    this.results.push({ callId: block.id, result })
    this.contexts.push(...result.additionalContexts ?? [])
  }

  skip(block: ToolCallBlock): void {
    this.commit(block, {
      content: [{ type: 'text', text: 'Error: tool call aborted before dispatch' }],
      isError: true,
      error: {
        message: 'tool call aborted before dispatch',
        info: { name: 'AbortError', code: TOOL_ABORTED_BEFORE_DISPATCH },
      },
    }, this.start(block))
  }

  result(concluded = this.results.some(({ result }) => result.concludesTurn === true)): ToolBatchResult {
    return { results: this.results, additionalContexts: this.contexts, concluded }
  }
}
