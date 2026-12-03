// The bot's discovery commands expose resumable conversations. Explicit
// lookup can still inspect children.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { zstdCompressSync } from 'node:zlib'

const home = mkdtempSync(join(tmpdir(), 'ahv-session-origins-'))
const bot = process.env.AHV_TEST_BOT ?? fileURLToPath(new URL('../ahv-bot.mjs', import.meta.url))
const run = (...args) => JSON.parse(execFileSync(process.execPath, [bot, 'sessions', ...args, '--json'], {
  env: { ...process.env, HOME: home, DSH_HOME: join(home, '.dsh') },
}))

try {
  for (const [id, origin, age, compress] of [
    ['legacy', undefined, 1, false],
    ['root', undefined, 2, false],
    ['side', 'side', 3, true],
    ['worker', 'subagent', 4, false],
  ]) {
    const dir = join(home, '.dsh', 'sessions', 'project', id)
    mkdirSync(dir, { recursive: true })
    const log = join(dir, compress ? 'session.v4.jsonl.zstd' : 'session.v4.jsonl')
    const data = Buffer.from(JSON.stringify({ type: 'session/header', id, origin }) + '\n')
    writeFileSync(log, compress ? zstdCompressSync(data) : data)
    utimesSync(log, age, age)
  }
  assert.deepEqual(run('list').sessions.map(session => session.session_id), ['root', 'legacy'])
  assert.equal(run('latest').session.session_id, 'root')
  assert.equal(run('show', 'side').session_id, 'side')
  for (const id of ['root', 'legacy']) {
    rmSync(join(home, '.dsh', 'sessions', 'project', id), { recursive: true })
  }
  assert.equal(run('latest').session, null)
  console.log('PASS: list/latest discover only non-child sessions; show can inspect a child')
} finally {
  rmSync(home, { recursive: true })
}
