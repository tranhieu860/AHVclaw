import { Context } from '@deepseek-ai/cordis'
import SessionStore, { buildForkSeed, type Session, type SessionEvent, SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import { generationLogPath } from '../src/format.ts'

async function fixture(compression: 'none' | 'zstd') {
  const root = await mkdtemp(join(tmpdir(), 'dsh-successor-fork-'))
  const ctx = new Context()
  onTestFinished(async () => {
    try { await ctx.fiber.dispose() } finally { await rm(root, { recursive: true, force: true }) }
  })
  await ctx.plugin(SessionStore)
  await ctx.plugin(JsonlSessionPersistence, { root, compression })

  const source = ctx.sessions.create(SessionId('source'))
  const start = source.append('turn/start', { turn: 1 })
  source.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  source.append('session-log-deepseek/delivery-accepted', {
    sessionId: source.id, sessionFormatVersion: 4, throughSeq: start.seq,
  })

  // Alpha.3 makes ordinary forks top-level Sessions, including nested forks.
  function fork(parent: Session, id: string) {
    return ctx.sessions.create(SessionId(id), {
      seed: buildForkSeed(parent.snapshotEvents(), SessionSeq(parent.seq - 1)),
      inheritedEventCount: parent.seq,
      meta: { isSeeded: true },
    })
  }
  async function persist(session: Session) {
    const writer = await ctx.sessionPersistence.create(session.header, { inheritedEventCount: session.inheritedEventCount })
    try { await writer.append(session.snapshotEvents()) } finally { await writer.close() }
    return generationLogPath(root, undefined, session.id, 4, compression)
  }
  return { ctx, fork, persist, source }
}

describe.each(['none', 'zstd'] as const)('alpha.3 fork delivery history (%s)', compression => {
  it.each(['ordinary', 'nested'] as const)('opens and appends to a fork (%s)', async kind => {
    const { ctx, fork, persist, source } = await fixture(compression)
    const ordinary = fork(source, 'ordinary')
    const child = kind === 'ordinary' ? ordinary : fork(ordinary, 'nested')
    const path = await persist(child)
    const before = await readFile(path)
    const inherited = child.snapshotEvents()
    const next: SessionEvent = { type: 'turn/start', seq: SessionSeq(child.seq), time: Date.now(), data: { turn: 2 } }
    const writer = await ctx.sessionPersistence.open(child.id, 'write')
    try {
      expect(writer.header.parentSession).toBeUndefined()
      expect(writer.inheritedEventCount).toBe(child.inheritedEventCount)
      expect((await writer.read()).events).toEqual(inherited)
      await writer.append([next])
    } finally { await writer.close() }
    expect((await readFile(path)).subarray(0, before.length)).toEqual(before)
    const reader = await ctx.sessionPersistence.open(child.id, 'read')
    try { expect((await reader.read()).events).toEqual([...inherited, next]) } finally { await reader.close() }
  })
})

it('rejects a foreign delivery marker written after the inherited prefix', async () => {
  const { ctx, fork, persist } = await fixture('none')
  const source = ctx.sessions.create(SessionId('undelivered'))
  source.append('turn/start', { turn: 1 })
  source.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  const child = fork(source, 'ordinary')
  const marker = child.append('session-log-deepseek/delivery-accepted', {
    sessionId: source.id, sessionFormatVersion: 4, throughSeq: SessionSeq(0),
  })
  expect(marker.seq).toBeGreaterThanOrEqual(child.inheritedEventCount)
  const path = await persist(child)
  const before = await readFile(path)
  await expect(ctx.sessionPersistence.open(child.id, 'write')).rejects.toThrow('wrong Session')
  expect(await readFile(path)).toEqual(before)
})
