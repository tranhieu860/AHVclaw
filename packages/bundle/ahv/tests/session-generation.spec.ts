import { mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { hasSessionGenerationConflict } from '../src/session-generation.ts'

it.each(['', '.zstd'])('requires reconciliation for a V0 log at or after the migrated log (%j)', async suffix => {
  const dir = await mkdtemp(join(tmpdir(), 'ahv-session-generation-'))
  const v0 = join(dir, 'session.jsonl' + suffix)
  const v4 = join(dir, 'session.v4.jsonl' + suffix)
  try {
    await writeFile(v4, 'migrated')
    await utimes(v4, 10, 10)
    expect(await hasSessionGenerationConflict(v4)).toBe(false)

    await writeFile(v0, 'legacy')
    await utimes(v0, 9, 9)
    expect(await hasSessionGenerationConflict(v4)).toBe(false)
    expect(await hasSessionGenerationConflict(v0)).toBe(false)

    const v3 = join(dir, 'session.v3.jsonl' + suffix)
    await writeFile(v3, 'intermediate generation')
    await utimes(v3, 30, 30)

    const snapshot = async () => ({
      files: (await readdir(dir)).sort(),
      legacy: [await readFile(v0), (await stat(v0)).mtimeMs],
      migrated: [await readFile(v4), (await stat(v4)).mtimeMs],
    })
    for (const time of [10, 20]) {
      await utimes(v0, time, time)
      const before = await snapshot()
      expect(await hasSessionGenerationConflict(v4)).toBe(true)
      expect(await snapshot()).toEqual(before)
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
