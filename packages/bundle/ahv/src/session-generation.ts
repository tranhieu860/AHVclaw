/** Read-only detection of JSONL generations that require reconciliation before resume. */

import { readdir, stat } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'

/**
 * Detect a V0 log at least as recent as the selected migrated log.
 * Equal modification times can occur when restoring backups with different histories.
 * @param path - the artifact selected by JSONL persistence.
 * @returns whether resume must stop for reconciliation before opening a writer.
 */
export async function hasSessionGenerationConflict(path: string): Promise<boolean> {
  if (!/^session\.v[1-9]\d*\.jsonl(?:\.zstd)?$/.test(basename(path))) return false

  const dir = dirname(path)
  const migrated = await stat(path)
  for (const name of await readdir(dir)) {
    if (!/^session(?:\.v0)?\.jsonl(?:\.zstd)?$/.test(name)) continue
    const legacy = await stat(join(dir, name))
    if (legacy.isFile() && legacy.mtimeMs >= migrated.mtimeMs) return true
  }
  return false
}
