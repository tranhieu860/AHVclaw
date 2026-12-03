import { mkdtemp, mkdir, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { SESSION_FORMAT_VERSION, SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import { SessionGenerationConflictError } from '@deepseek-ai/dsh-session-persistence'
import { expect, it } from 'vitest'
import * as Jsonl from '../src/index.ts'
import { generationLogPath } from '../src/format.ts'
import { compressZstdFrame } from '../src/zstd.ts'

const id = SessionId('generations')
const turnStart = { type: 'turn/start' as const, seq: SessionSeq(0), time: 2, data: { turn: 1 } }
const turnEnd = { type: 'turn/end' as const, seq: SessionSeq(1), time: 3, data: { turn: 1, reason: { kind: 'completed' as const } } }

it.each(['none', 'zstd'] as const)('checks retained history before write open (%s)', async compression => {
  const root = await mkdtemp(join(tmpdir(), 'ahv-session-generations-'))
  const ctx = new Context()
  const current = generationLogPath(root, undefined, id, SESSION_FORMAT_VERSION, compression)
  const legacy = generationLogPath(root, undefined, id, 0, compression)
  const dir = dirname(current)
  const header = { type: 'session', id, createdAt: 1, delegationDepth: 0 }
  async function seed(path: string, version: number, events: readonly object[]) {
    const head = JSON.stringify({ ...header, version, ...version === 0 ? {} : { isSeeded: false } }) + '\n'
    const body = events.map(event => JSON.stringify(event) + '\n').join('')
    const data = compression === 'none' ? head + body
      : Buffer.concat([await compressZstdFrame(head), await compressZstdFrame(body)])
    await writeFile(path, data)
  }

  try {
    await mkdir(dir, { recursive: true })
    await seed(current, SESSION_FORMAT_VERSION, [turnStart, {
      ...turnEnd, data: { turn: 1, reason: { kind: 'stopped' } },
    }])
    await seed(legacy, 0, [turnStart, turnEnd])
    await utimes(current, 20, 20)
    await utimes(legacy, 10, 10)
    await ctx.plugin(Jsonl, { root, compression, requireCompatibleGenerations: true })

    const snapshot = async () => Promise.all((await readdir(dir)).sort().map(async name => {
      const path = join(dir, name)
      return [name, await readFile(path), (await stat(path, { bigint: true })).mtimeNs]
    }))
    const before = await snapshot()
    await expect(ctx.sessionPersistence.checkWriteCompatibility?.(id)).rejects.toBeInstanceOf(SessionGenerationConflictError)
    expect(await snapshot()).toEqual(before)
    await expect(ctx.sessionPersistence.open(id, 'write')).rejects.toBeInstanceOf(SessionGenerationConflictError)
    expect(await snapshot()).toEqual(before)

    await seed(current, SESSION_FORMAT_VERSION, [turnStart, turnEnd])
    await seed(legacy, 0, [turnStart])
    await utimes(legacy, 30, 30)
    await utimes(current, 20, 20)
    const legacyBefore = await readFile(legacy)
    const compatible = await snapshot()
    await ctx.sessionPersistence.checkWriteCompatibility?.(id)
    expect(await snapshot()).toEqual(compatible)
    const writer = await ctx.sessionPersistence.open(id, 'write')
    const nextTurn = { ...turnStart, seq: SessionSeq(2), time: 4, data: { turn: 2 } }
    try { await writer.append([nextTurn]) } finally { await writer.close() }
    const reader = await ctx.sessionPersistence.open(id, 'read')
    try {
      expect((await reader.read()).events).toEqual([turnStart, turnEnd, nextTurn])
    } finally { await reader.close() }
    expect(await readFile(legacy)).toEqual(legacyBefore)
  } finally {
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})
