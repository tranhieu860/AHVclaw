/** Stage a JSONL session root from a stopped AHV Session store. @module */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { cp, lstat, mkdir, open, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { SessionInspection, SessionPersistence } from '@deepseek-ai/dsh-session-persistence'
import * as Jsonl from '@deepseek-ai/dsh-session-persistence-jsonl'
import * as Sqlite from '@deepseek-ai/dsh-session-persistence-sqlite'
import { parseGenerationLogFilename } from '../../packages/session/session-persistence-jsonl/src/format.ts'

const segmentDirectory = '.segments'
const databaseName = 'sessions.sqlite'
const publishName = 'reconciliation.json'

type Source = 'jsonl' | 'sqlite'
interface Facts {
  readonly events: number
  readonly cut: number
  readonly sha256: string
}
interface Destination {
  readonly id: SessionId
  readonly from: Source
  readonly facts: Facts
}
interface Plan {
  readonly id: SessionId
  readonly jsonl?: Facts
  readonly sqlite?: Facts
  readonly commonEvents: number
  readonly sameMetadata: boolean
  readonly destinations: readonly Destination[]
}

function digest(value: unknown): string {
  const clean = JSON.stringify(value, (_key, item: unknown) => {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) return item
    const keys = Object.keys(item).sort()
    return Object.fromEntries(keys.map(key => [key, Reflect.get(item, key)]))
  })
  return createHash('sha256').update(clean).digest('hex')
}

function facts(snapshot: SessionInspection): Facts {
  return { events: snapshot.events.length, cut: snapshot.inheritedEventCount, sha256: digest(snapshot) }
}

async function inspect(store: SessionPersistence, id: SessionId): Promise<SessionInspection> {
  await using reader = await store.open(id, 'read')
  const { events } = await reader.read()
  return {
    meta: { ...reader.header, delegationDepth: reader.header.delegationDepth ?? 0 },
    inheritedEventCount: reader.inheritedEventCount, events,
  }
}

async function fileDigest(path: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return hash.digest('hex')
}

async function files(root: string, dir = root): Promise<Map<string, string>> {
  const result = new Map<string, string>()
  for (const entry of (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) {
      for (const [file, hash] of await files(root, path)) result.set(file, hash)
    } else {
      assert(entry.isFile(), `Unsupported Session artifact: ${path}`)
      result.set(relative(root, path), await fileDigest(path))
    }
  }
  return result
}

async function copySource(source: string, target: string, sqliteRoot: string, inventory: Map<string, string>): Promise<void> {
  await mkdir(target, { mode: 0o700 })
  for (const entry of await readdir(source)) {
    if (entry !== segmentDirectory) await cp(join(source, entry), join(target, entry), { recursive: true, errorOnExist: true, force: false })
  }
  const sqlite = join(source, segmentDirectory)
  if (await lstat(sqlite).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
  }) === undefined) {
    assert.deepEqual(await files(target), inventory, 'JSONL copy differs from the stopped source')
    return
  }
  assert(await realpath(sqlite) === sqlite, `Invalid SQLite source: ${sqlite}`)
  const sqliteCopy = join(sqliteRoot, segmentDirectory)
  await mkdir(sqliteRoot, { mode: 0o700 })
  await cp(sqlite, sqliteCopy, { recursive: true, errorOnExist: true, force: false })
  const jsonlInventory = new Map([...inventory].filter(([name]) => !name.startsWith(segmentDirectory + sep)))
  const sqliteInventory = new Map([...inventory].filter(([name]) => name.startsWith(segmentDirectory + sep)))
  assert.deepEqual(await files(target), jsonlInventory, 'JSONL copy differs from the stopped source')
  assert.deepEqual(await files(sqliteRoot), sqliteInventory, 'SQLite copy differs from the stopped source')
  for (const name of await readdir(sqliteCopy)) {
    if ([databaseName, databaseName + '-shm', databaseName + '-wal', databaseName + '-journal',
      databaseName + '.cold', databaseName + '.session-locks'].includes(name)) continue
    assert.match(name, /^[a-f0-9]{64}\.json$/, `Unreviewed SQLite artifact: ${name}`)
    const path = join(sqliteCopy, name)
    const route = JSON.parse(await readFile(path, 'utf8'))
    assert.equal(typeof route.id, 'string', `Malformed SQLite route: ${name}`)
    assert.equal(name, createHash('sha256').update(route.id).digest('hex') + '.json')
    assert.equal(route.database, join(sqlite, databaseName), `SQLite route belongs to another path: ${name}`)
    await writeFile(path, JSON.stringify({ ...route, database: join(sqliteCopy, databaseName) }) + '\n')
  }
}

function commonPrefix(left: readonly SessionEvent[], right: readonly SessionEvent[]): number {
  let index = 0
  while (index < left.length && index < right.length && isDeepStrictEqual(left[index], right[index])) index++
  return index
}

function plan(
  id: SessionId, jsonl: SessionInspection | undefined, sqlite: SessionInspection | undefined,
): Plan {
  assert(jsonl !== undefined || sqlite !== undefined)
  const json = jsonl === undefined ? undefined : facts(jsonl)
  const sql = sqlite === undefined ? undefined : facts(sqlite)
  const commonEvents = jsonl !== undefined && sqlite !== undefined ? commonPrefix(jsonl.events, sqlite.events) : 0
  const sameMetadata = jsonl !== undefined && sqlite !== undefined && isDeepStrictEqual(jsonl.meta, sqlite.meta)
    && jsonl.inheritedEventCount === sqlite.inheritedEventCount
  const comparable = json !== undefined && sql !== undefined && sameMetadata && commonEvents === Math.min(json.events, sql.events)
  let destinations: Destination[]
  if (json === undefined || (comparable && sql !== undefined && sql.events > json.events)) {
    assert(sql)
    destinations = [{ id, from: 'sqlite', facts: sql }]
  } else {
    destinations = [{ id, from: 'jsonl', facts: json }]
    if (sql !== undefined && !comparable) {
      destinations.push({ id: SessionId(`session-reconciled-${sql.sha256}`), from: 'sqlite', facts: sql })
    }
  }
  return {
    id, commonEvents, sameMetadata, destinations,
    ...(json === undefined ? {} : { jsonl: json }),
    ...(sql === undefined ? {} : { sqlite: sql }),
  }
}

async function write(store: SessionPersistence, snapshot: SessionInspection, prior: Facts | undefined): Promise<void> {
  await using writer = prior === undefined
    ? await store.create(snapshot.meta, { inheritedEventCount: snapshot.inheritedEventCount })
    : await store.open(snapshot.meta.id, 'write')
  for (let seq = prior?.events ?? 0; seq < snapshot.events.length; seq += 512) {
    await writer.append(snapshot.events.slice(seq, seq + 512))
  }
  await writer.flush()
}

async function syncDirectory(path: string): Promise<void> {
  if (process.platform === 'win32') return
  await using directory = await open(path, 'r')
  await directory.sync()
}

async function syncTree(path: string): Promise<void> {
  for (const entry of await readdir(path, { withFileTypes: true })) {
    const child = join(path, entry.name)
    if (entry.isDirectory()) await syncTree(child)
    else {
      await using file = await open(child, process.platform === 'win32' ? 'r+' : 'r')
      await file.sync()
    }
  }
  await syncDirectory(path)
}

async function reconcile(sourceArg: string, outputArg: string): Promise<void> {
  const source = await realpath(sourceArg)
  const requestedOutput = resolve(outputArg)
  const output = join(await realpath(dirname(requestedOutput)), basename(requestedOutput))
  assert(output !== source && !output.startsWith(source + sep), 'Output must be outside the source Session root')
  const inventory = await files(source)
  await mkdir(output, { mode: 0o700 })
  const staged = join(output, 'sessions')
  const sqliteRoot = join(output, '.sqlite-copy')
  await copySource(source, staged, sqliteRoot, inventory)

  const ctx = new Context()
  const sqlCtx = new Context()
  const verified = new Map<SessionId, Facts>()
  const mappings = new Map<SessionId, SessionId>()
  const retainedParentReferences: Array<{ id: SessionId; parent: SessionId; sqliteParent: SessionId }> = []
  const plans: Plan[] = []
  try {
    await ctx.plugin(Jsonl, { root: staged, requireCompatibleGenerations: true })
    const jsonl = ctx.sessionPersistence
    assert(jsonl.checkWriteCompatibility, 'JSONL generation checks are unavailable')
    const entries = await jsonl.list()
    const jsonlIds = new Set(entries.map(row => row.header.id))
    const jsonlDirs = new Set(entries.map(row => {
      assert(row.location?.kind === 'jsonl')
      return dirname(relative(staged, row.location.path))
    }))
    for (const path of inventory.keys()) {
      const file = basename(path)
      if (parseGenerationLogFilename(file, 'zstd') !== undefined || parseGenerationLogFilename(file, 'none') !== undefined) {
        assert(jsonlDirs.has(dirname(path)), `Unlisted JSONL artifact: ${path}`)
      }
    }
    const sqliteIds = new Set<SessionId>()
    const sqliteCopy = join(sqliteRoot, segmentDirectory)
    const databasePath = join(sqliteCopy, databaseName)
    let sqlite: SessionPersistence | undefined
    if (inventory.has(join(segmentDirectory, databaseName))) {
      await sqlCtx.plugin(Sqlite, { root: sqliteRoot, recovery: 'report', coldAfterDays: 0 })
      sqlite = sqlCtx.sessionPersistence
      const sqlEntries = await sqlite.list()
      using db = new DatabaseSync(databasePath, { readOnly: true })
      const rows = db.prepare('SELECT session_id FROM sessions').all()
      for (const row of rows) {
        assert.equal(typeof row.session_id, 'string')
        sqliteIds.add(SessionId(String(row.session_id)))
      }
      assert.deepEqual(new Set(sqlEntries.map(row => row.header.id)), sqliteIds, 'A SQLite identity could not be listed')
    } else {
      assert(![...inventory.keys()].some(path => path.startsWith(segmentDirectory + sep)),
        'SQLite artifacts exist without their database')
    }

    const allIds = new Set([...jsonlIds, ...sqliteIds])
    for (const id of [...allIds].sort()) {
      if (jsonlIds.has(id)) await jsonl.checkWriteCompatibility(id)
      const json = jsonlIds.has(id) ? await inspect(jsonl, id) : undefined
      const sql = sqliteIds.has(id) && sqlite !== undefined ? await inspect(sqlite, id) : undefined
      const row = plan(id, json, sql)
      const alternate = row.destinations[1]?.id
      if (alternate !== undefined) {
        assert(!allIds.has(alternate), `Reconciled ID already occupied: ${alternate}`)
        allIds.add(alternate)
        mappings.set(id, alternate)
      }
      plans.push(row)
    }

    for (const row of plans) {
      for (const destination of row.destinations) {
        if (destination.from === 'jsonl') {
          verified.set(destination.id, destination.facts)
          continue
        }
        assert(sqlite)
        const original = await inspect(sqlite, row.id)
        assert.deepEqual(facts(original), destination.facts, `SQLite read changed: ${row.id}`)
        const parent = original.meta.parentSession
        const mappedParent = parent === undefined ? undefined : mappings.get(parent)
        const keepsJsonlHeader = row.jsonl !== undefined && destination.id === row.id
        if (keepsJsonlHeader && parent !== undefined && mappedParent !== undefined) {
          retainedParentReferences.push({ id: destination.id, parent, sqliteParent: mappedParent })
        }
        // Copied fork prefixes retain their event coordinates. Retarget explicit parent metadata
        // only for a newly materialized SQLite branch whose parent also had a SQLite branch.
        const snapshot: SessionInspection = { ...original, meta: { ...original.meta, id: destination.id,
          ...(mappedParent === undefined || keepsJsonlHeader
            ? {} : { parentSession: mappedParent }),
        } }
        await write(jsonl, snapshot, destination.id === row.id ? row.jsonl : undefined)
        verified.set(destination.id, facts(snapshot))
      }
    }
  } finally {
    try { await ctx.fiber.dispose() } finally { await sqlCtx.fiber.dispose() }
  }

  const check = new Context()
  try {
    await check.plugin(Jsonl, { root: staged, requireCompatibleGenerations: true })
    const store = check.sessionPersistence
    assert(store.checkWriteCompatibility, 'JSONL generation checks are unavailable')
    const found = await store.list()
    assert.deepEqual(new Set(found.map(row => row.header.id)), new Set(verified.keys()), 'Reopened identity set differs')
    for (const [id, expected] of verified) {
      await store.checkWriteCompatibility(id)
      assert.deepEqual(facts(await inspect(store, id)), expected, `Reopened Session differs: ${id}`)
    }
  } finally { await check.fiber.dispose() }
  await syncTree(staged)
  assert.deepEqual(await files(source), inventory, 'Source changed during reconciliation; keep writers stopped and retry')
  await rm(sqliteRoot, { recursive: true, force: true })
  const temporary = join(output, publishName + '.tmp')
  const manifest = { source, sessionsRoot: staged, plans, retainedParentReferences, verified: Object.fromEntries(verified) }
  const pending = await open(temporary, 'wx', 0o600)
  try {
    await pending.writeFile(JSON.stringify(manifest, null, 2) + '\n')
    await pending.sync()
  } finally { await pending.close() }
  await rename(temporary, join(output, publishName))
  await syncDirectory(output)
  await syncDirectory(dirname(output))
  process.stdout.write(`${join(output, publishName)}\n`)
}

if (import.meta.main) {
  const [source, output, ...rest] = process.argv.slice(2)
  if (source === undefined || output === undefined || rest.length !== 0) {
    throw new Error('Usage: pnpm exec tsx scripts/prod/reconcile-session-stores.ts STOPPED_SESSIONS_ROOT NEW_OUTPUT_DIRECTORY')
  }
  await reconcile(source, output)
}
