import { Context } from '@deepseek-ai/cordis'
import { SESSION_FORMAT_VERSION, SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { generationLogPath } from '../src/format.ts'

const id = SessionId('successor-023a3')
const header = {
  type: 'session', version: SESSION_FORMAT_VERSION, id, createdAt: 1000,
  isSeeded: false, delegationDepth: 0, cwd: '/work',
}

const successorRows = [
  { type: 'workspace-root/change', seq: 0, time: 1, data: { cwd: '/work/sub' } },
  { type: 'team/mode', seq: 1, time: 2, data: { enabled: true } },
  {
    type: 'action-cards/decision', seq: 2, time: 3,
    data: { cardId: 'card-1', action: 'example', phase: 'dismissed' },
  },
  {
    type: 'subagent/catalog', seq: 3, time: 4,
    data: { version: 3, childId: 'local', childCreatedAt: 4, mode: 'continuable', name: 'local', label: 'Local child' },
  },
  {
    type: 'subagent/catalog', seq: 4, time: 5,
    data: { version: 3, childId: 'external', childCreatedAt: 5, mode: 'external', name: 'external' },
  },
]

describe('dsh 0.2.3-alpha.3 successor admission', () => {
  it.each([
    { caption: 'top-level session', fields: {} },
    { caption: 'side conversation', fields: { origin: 'side', parentSession: 'source' } },
  ])('opens and appends to $caption without rewriting successor records', async ({ fields }) => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-successor-023a3-'))
    const ctx = new Context()
    try {
      await ctx.plugin(JsonlSessionPersistence, { root, compression: 'none' })
      const bytes = Buffer.from([{
        ...header,
        ...fields,
      }, ...successorRows].map(row => JSON.stringify(row)).join('\n') + '\n')
      const path = generationLogPath(root, '/work', id, SESSION_FORMAT_VERSION, 'none')
      await mkdir(dirname(path), { recursive: true })
      await writeFile(path, bytes)

      const writer = await ctx.sessionPersistence.open(id, 'write')
      try {
        expect((await writer.read()).events).toEqual(successorRows)
        await writer.append([{
          type: 'turn/start', seq: SessionSeq(successorRows.length), time: 6, data: { turn: 1 },
        }])
      } finally {
        await writer.close()
      }
      expect((await readFile(path)).subarray(0, bytes.length)).toEqual(bytes)
    } finally {
      try {
        await ctx.fiber.dispose()
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    }
  })
})
