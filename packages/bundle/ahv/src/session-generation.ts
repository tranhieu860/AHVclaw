/** Read-only detection of divergent rollback logs in a JSONL session directory. */

import { readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'

/**
 * Detect an older format written after the newest migrated log.
 * @param dir - the directory of the artifact located by JSONL persistence.
 * @returns whether resume must stop for reconciliation before opening a writer.
 */
export async function hasSessionGenerationConflict(dir: string): Promise<boolean> {
  let legacyTime = -Infinity
  let migratedTime = -Infinity
  for (const name of await readdir(dir)) {
    const match = /^session(?:\.v(\d+))?\.jsonl(?:\.zstd)?$/.exec(name)
    if (match === null) continue
    const info = await stat(join(dir, name))
    if (!info.isFile()) continue
    if (match[1] === undefined || Number(match[1]) === 0) {
      legacyTime = Math.max(legacyTime, info.mtimeMs)
    } else {
      migratedTime = Math.max(migratedTime, info.mtimeMs)
    }
  }
  return migratedTime !== -Infinity && legacyTime > migratedTime
}
