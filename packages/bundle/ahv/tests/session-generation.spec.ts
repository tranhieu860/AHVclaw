import { mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { hasSessionGenerationConflict } from '../src/session-generation.ts'

it.each(['', '.zstd'])('detects a newer V0 log while preserving both generations (%j)', async suffix => {
  const dir = await mkdtemp(join(tmpdir(), 'ahv-session-generation-'))
  const v0 = join(dir, 'session.jsonl' + suffix)
  const v4 = join(dir, 'session.v4.jsonl' + suffix)
  try {
    await writeFile(v4, 'migrated')
    await utimes(v4, 10, 10)
    expect(await hasSessionGenerationConflict(dir)).toBe(false)

    await writeFile(v0, 'legacy')
    await utimes(v0, 10, 10)
    expect(await hasSessionGenerationConflict(dir)).toBe(false)

    await utimes(v0, 20, 20)
    const snapshot = async () => ({
      files: (await readdir(dir)).sort(),
      legacy: [await readFile(v0), (await stat(v0)).mtimeMs],
      migrated: [await readFile(v4), (await stat(v4)).mtimeMs],
    })
    const before = await snapshot()
    expect(await hasSessionGenerationConflict(dir)).toBe(true)
    expect(await snapshot()).toEqual(before)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
