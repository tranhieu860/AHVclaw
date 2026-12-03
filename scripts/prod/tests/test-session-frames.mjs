import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { constants, zstdCompressSync } from 'node:zlib'

const adapter = fileURLToPath(new URL('../ahv-bot.mjs', import.meta.url))
const line = row => JSON.stringify(row) + '\n'
const header = line({ type: 'session', id: 'frames', version: 4, createdAt: 1 })
const events = Array.from({ length: 3 }, (_, index) => {
  const turn = index + 1
  const seq = index * 3
  return [
    { type: 'turn/start', seq, data: { turn } },
    { type: 'assistant/message', seq: seq + 1, data: { message: 'test' } },
    { type: 'turn/end', seq: seq + 2, data: { turn } },
  ]
})
const batches = events.map(rows => rows.map(line).join(''))
const frame = bytes => zstdCompressSync(bytes, { params: { [constants.ZSTD_c_checksumFlag]: 1 } })
const multi = Buffer.concat([frame(header), ...batches.map(frame)])

function fixture(t, name, bytes) {
  const home = mkdtempSync(join(tmpdir(), 'ahv-session-frames-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const dir = join(home, '.dsh', 'sessions', '_no-cwd', 'frames')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, name), bytes)
  return (status, ...args) => {
    const child = spawnSync(process.execPath, [adapter, 'sessions', ...args, '--json'], {
      env: { ...process.env, HOME: home, DSH_HOME: join(home, '.dsh') },
      encoding: 'utf8',
    })
    assert.equal(child.status, status, child.stderr)
    return JSON.parse(child.stdout)
  }
}

for (const [encoding, name, bytes] of [
  ['plain JSONL', 'session.v4.jsonl', header + batches.join('')],
  ['one Zstandard frame', 'session.v4.jsonl.zstd', frame(header + batches.join(''))],
  ['multiple Zstandard frames', 'session.v4.jsonl.zstd', multi],
]) {
  test(`sessions show counts each row once in ${encoding}`, t => {
    const show = fixture(t, name, bytes)(0, 'show', 'frames')
    assert.equal(show.turns, 3)
    assert.equal(show.assistant_messages, 3)
    assert.equal(show.events, 10)
    assert.deepEqual(show.tail_events.slice(1), events.flat().map(({ seq, type }) => ({ seq, type })))
  })
}

const badChecksum = Buffer.from(multi)
badChecksum[badChecksum.length - 1] ^= 0xff
for (const [kind, bytes, diagnostic] of [
  ['invalid magic', Buffer.concat([multi, Buffer.from('not a frame')]), /invalid frame magic/],
  ['truncated frame', multi.subarray(0, -1), /incomplete frame/],
  ['corrupt checksum', badChecksum, /frame at byte \d+ failed validation/],
]) {
  test(`sessions list reports ${kind}`, t => {
    const result = fixture(t, 'session.v4.jsonl.zstd', bytes)(0, 'list')
    assert.match(result.sessions[0].error, diagnostic)
  })
}

for (const [name, bytes, diagnostic] of [
  ['session.v4.jsonl', header + '{bad JSON}\n', /corrupt JSONL session log at row 2/],
  ['session.v4.jsonl.zstd', badChecksum, /frame at byte \d+ failed validation/],
]) {
  test(`sessions show distinguishes damaged ${name} from an absent ID`, t => {
    const run = fixture(t, name, bytes)
    assert.match(run(1, 'show', 'frames').message, diagnostic)
    assert.match(run(1, 'show', 'absent').message, /session not found: absent/)
    assert.match(run(0, 'list').sessions[0].error, diagnostic)
  })
}
