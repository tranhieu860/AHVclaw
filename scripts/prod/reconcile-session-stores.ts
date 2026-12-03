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
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-subagent'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { SessionInspection, SessionPersistence } from '@deepseek-ai/dsh-session-persistence'
import * as Jsonl from '@deepseek-ai/dsh-session-persistence-jsonl'
import * as Sqlite from '@deepseek-ai/dsh-session-persistence-sqlite'
import { parseGenerationLogFilename } from '../../packages/session/session-persistence-jsonl/src/format.ts'
import { scanZstdFrames } from '../../packages/session/session-persistence-jsonl/src/zstd.ts'

const segmentDirectory = '.segments'
const databaseName = 'sessions.sqlite'
const publishName = 'reconciliation.json'
const statusName = 'reconciliation.status.json'

class ReconciliationBlocked extends Error {
  constructor(readonly code: string, message: string, readonly artifacts: readonly string[] = []) { super(message) }
}

interface ForkSource {
  readonly parent: SessionId
  readonly cut: number
}

interface CompatibilityIssue {
  readonly code: 'stable-side-origin' | 'stable-headless-preset' | 'stable-node24-multiple-frames'
  readonly id: SessionId
  readonly detail?: string
}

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

/** Structured references in the log. Tool output and model-authored text are history. */
function retargetEvent(event: SessionEvent, mappings: ReadonlyMap<SessionId, SessionId>): SessionEvent {
  if (event.type === 'subagent/catalog' && event.data.mode !== 'external') {
    const childId = mappings.get(event.data.childId)
    if (childId !== undefined) return { ...event, data: { ...event.data, childId } }
  }
  if (event.type === 'user/message') {
    const data = retargetMessage(event.data, mappings)
    if (data !== event.data) return { ...event, data }
  }
  if (event.type === 'agent/inbox/spliced') {
    const inserted = event.data.inserted.map(message => retargetMessage(message, mappings))
    if (inserted.some((message, index) => message !== event.data.inserted[index])) {
      return { ...event, data: { ...event.data, inserted } }
    }
  }
  return event
}

function retargetMessage(message: UserMessage, mappings: ReadonlyMap<SessionId, SessionId>): UserMessage {
  const { source } = message
  if (source.kind === 'agent-message' || source.kind === 'subagent-settled') {
    const senderSessionId = mappings.get(source.senderSessionId)
    if (senderSessionId !== undefined) return { ...message, source: { ...source, senderSessionId } }
  }
  return message
}

function sqliteReferences(snapshot: SessionInspection): ReadonlySet<SessionId> {
  const references = new Set<SessionId>()
  const meta = snapshot.meta
  if (meta.parentSession !== undefined) references.add(meta.parentSession)
  for (const event of snapshot.events) {
    if (event.type === 'subagent/catalog' && event.data.mode !== 'external') references.add(event.data.childId)
    const messages = event.type === 'user/message' ? [event.data]
      : event.type === 'agent/inbox/spliced' ? event.data.inserted : []
    for (const { source } of messages) {
      if (source.kind === 'agent-message' || source.kind === 'subagent-settled') references.add(source.senderSessionId)
    }
  }
  return references
}

function snapshotForSqlite(
  original: SessionInspection, destination: SessionId, mappings: ReadonlyMap<SessionId, SessionId>,
): SessionInspection {
  const parent = original.meta.parentSession
  const mappedParent = parent === undefined ? undefined : mappings.get(parent)
  return {
    ...original,
    meta: { ...original.meta, id: destination, ...(mappedParent === undefined ? {} : { parentSession: mappedParent }) },
    events: original.events.map(event => retargetEvent(event, mappings)),
  }
}

/** Record the real SQLite shared segment cut when the stored segment still has an owning Session. */
function sqliteForkSources(db: DatabaseSync): Map<SessionId, ForkSource> {
  const rows = db.prepare(`
    SELECT child.session_id AS child, parent.session_id AS parent, segment.base_seq AS cut
    FROM sessions AS child
    JOIN segments AS segment ON segment.segment_id = child.head_segment_id
    JOIN sessions AS parent ON parent.head_segment_id = segment.parent_id
    WHERE child.inherited_count > 0
  `).all()
  return new Map(rows.map(row => {
    assert(typeof row.child === 'string' && typeof row.parent === 'string' && typeof row.cut === 'number')
    return [SessionId(row.child), { parent: SessionId(row.parent), cut: row.cut }]
  }))
}

function checkLinks(
  snapshot: SessionInspection, headers: ReadonlyMap<SessionId, SessionInspection['meta']>,
): void {
  for (const event of snapshot.events.slice(snapshot.inheritedEventCount)) {
    if (event.type !== 'subagent/catalog' || event.data.mode === 'external') continue
    const child = headers.get(event.data.childId)
    if (child?.origin !== 'subagent' || child.parentSession !== snapshot.meta.id) {
      throw new ReconciliationBlocked('catalog-link',
        `Catalog "${snapshot.meta.id}" seq ${event.seq} cannot open "${event.data.childId}" under this parent`)
    }
  }
  const parent = snapshot.meta.parentSession
  if (parent !== undefined && !headers.has(parent)) {
    throw new ReconciliationBlocked('parent-link', `Session "${snapshot.meta.id}" references an unavailable parent "${parent}"`)
  }
}

async function writeManifest(output: string, name: string, data: unknown): Promise<void> {
  const temporary = join(output, name + '.tmp')
  const pending = await open(temporary, 'wx', 0o600)
  try {
    await pending.writeFile(JSON.stringify(data, null, 2) + '\n')
    await pending.sync()
  } finally { await pending.close() }
  await rename(temporary, join(output, name))
  await syncDirectory(output)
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
  try {
    await stage(source, output, inventory)
  } catch (error: unknown) {
    const status = { status: 'blocked', source, code: error instanceof ReconciliationBlocked ? error.code : 'reconciliation-failed',
      detail: error instanceof Error ? error.message : String(error),
      ...(error instanceof ReconciliationBlocked ? { artifacts: error.artifacts } : {}) }
    await writeManifest(output, statusName, status)
    process.stderr.write(JSON.stringify(status) + '\n')
    process.exitCode = 1
  }
}

async function stage(source: string, output: string, inventory: Map<string, string>): Promise<void> {
  const plaintext = [...inventory.keys()].filter(path => !path.startsWith(segmentDirectory + sep)
    && parseGenerationLogFilename(basename(path), 'none') !== undefined)
  if (plaintext.length > 0) throw new ReconciliationBlocked('jsonl-encoding',
    'The AHV target requires Zstandard JSONL. Plaintext or mixed encodings require separate recovery.', plaintext)
  const staged = join(output, 'sessions')
  const sqliteRoot = join(output, '.sqlite-copy')
  await copySource(source, staged, sqliteRoot, inventory)

  const ctx = new Context()
  const sqlCtx = new Context()
  const verified = new Map<SessionId, Facts>()
  const mappings = new Map<SessionId, SessionId>()
  const references = new Map<SessionId, ReadonlySet<SessionId>>()
  const forkSources = new Map<SessionId, ForkSource>()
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
      for (const [id, fork] of sqliteForkSources(db)) forkSources.set(id, fork)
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
      if (alternate !== undefined) mappings.set(id, alternate)
      if (sql !== undefined) references.set(id, sqliteReferences(sql))
      plans.push(row)
    }

    // Equal or prefix histories may still belong to separate graphs. Split a
    // shared destination if preserving its SQLite references needs a rewrite.
    let changed: boolean
    do {
      changed = false
      for (const [index, row] of plans.entries()) {
        if (row.jsonl === undefined || row.sqlite === undefined || mappings.has(row.id)) continue
        const refs = references.get(row.id)
        const storageParent = forkSources.get(row.id)?.parent
        if (!(refs !== undefined && [...refs].some(id => mappings.has(id)))
          && !(storageParent !== undefined && mappings.has(storageParent))) continue
        const alternate = SessionId(`session-reconciled-${row.sqlite.sha256}`)
        mappings.set(row.id, alternate)
        plans[index] = {
          ...row,
          destinations: [{ id: row.id, from: 'jsonl', facts: row.jsonl }, { id: alternate, from: 'sqlite', facts: row.sqlite }],
        }
        changed = true
      }
    } while (changed)
    for (const alternate of mappings.values()) {
      assert(!allIds.has(alternate), `Reconciled ID already occupied: ${alternate}`)
      allIds.add(alternate)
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
        const snapshot = snapshotForSqlite(original, destination.id, mappings)
        const prior = destination.id === row.id ? row.jsonl : undefined
        await write(jsonl, snapshot, prior)
        verified.set(destination.id, facts(snapshot))
      }
    }
  } finally {
    try { await ctx.fiber.dispose() } finally { await sqlCtx.fiber.dispose() }
  }

  const compatibilityIssues: CompatibilityIssue[] = []
  const forkLineage: Record<string, { readonly parent: SessionId; readonly cut: number }> = Object.create(null)
  const check = new Context()
  try {
    await check.plugin(Jsonl, { root: staged, requireCompatibleGenerations: true })
    const store = check.sessionPersistence
    assert(store.checkWriteCompatibility, 'JSONL generation checks are unavailable')
    const found = await store.list()
    assert.deepEqual(new Set(found.map(row => row.header.id)), new Set(verified.keys()), 'Reopened identity set differs')
    const headers = new Map(found.map(row => [row.header.id, row.header]))
    const locations = new Map(found.map(row => [row.header.id, row.location]))
    for (const row of plans) {
      for (const destination of row.destinations) {
        const { id } = destination
        await store.checkWriteCompatibility(id)
        const snapshot = await inspect(store, id)
        assert.deepEqual(facts(snapshot), verified.get(id), `Reopened Session differs: ${id}`)
        checkLinks(snapshot, headers)
        const fork = destination.from === 'sqlite' ? forkSources.get(row.id) : undefined
        if (fork !== undefined) {
          const parent = mappings.get(fork.parent) ?? fork.parent
          const source = await inspect(store, parent)
          assert.deepEqual(snapshot.events.slice(0, fork.cut), source.events.slice(0, fork.cut),
            `Reopened SQLite fork prefix differs: ${id} from ${parent}`)
          forkLineage[id] = { parent, cut: fork.cut }
        }
        if (snapshot.meta.origin === 'side') compatibilityIssues.push({ code: 'stable-side-origin', id })
        const preset = snapshot.events.findLast(event => event.type === 'agent-preset/selected')?.data.agentPreset
          ?? snapshot.meta.agentPreset
        if (preset !== undefined) compatibilityIssues.push({ code: 'stable-headless-preset', id, detail: preset })
        const path = locations.get(id)
        if (path?.kind === 'jsonl' && scanZstdFrames(await readFile(path.path), 2).frames.length > 1) {
          compatibilityIssues.push({ code: 'stable-node24-multiple-frames', id })
        }
      }
    }
  } finally { await check.fiber.dispose() }
  await syncTree(staged)
  assert.deepEqual(await files(source), inventory, 'Source changed during reconciliation; keep writers stopped and retry')
  await rm(sqliteRoot, { recursive: true, force: true })
  const stable = (node24: boolean) => {
    const issues = compatibilityIssues.filter(issue => node24 || issue.code !== 'stable-node24-multiple-frames')
    return { status: issues.length > 0 ? 'blocked' : 'unverified', issues }
  }
  const presets = compatibilityIssues.filter(issue => issue.code === 'stable-headless-preset')
    .map(({ id, detail }) => ({ id, preset: detail }))
  const compatibility = {
    candidate: {
      status: 'verified-store',
      headless: { status: presets.length > 0 ? 'blocked' : 'unverified', presets },
    },
    stable: { release: 'v0.2.115', node22: stable(false), node24: stable(true) },
  }
  const manifest = { source, sessionsRoot: staged, plans, retainedParentReferences: [], forkLineage,
    verified: Object.fromEntries(verified), compatibility }
  await writeManifest(output, publishName, manifest)
  await syncDirectory(dirname(output))
  process.stdout.write(`${join(output, publishName)}\n`)
}

if (import.meta.main) {
  const [source, output, ...rest] = process.argv.slice(2)
  if (source === undefined || output === undefined || rest.length !== 0) {
    throw new Error('Usage: pnpm exec tsx scripts/prod/reconcile-session-stores.ts STOPPED_SESSIONS_ROOT NEW_OUTPUT_DIRECTORY')
  }
  try {
    await reconcile(source, output)
  } catch (error: unknown) {
    process.stderr.write(JSON.stringify({ status: 'blocked', code: 'stage-unavailable',
      detail: error instanceof Error ? error.message : String(error) }) + '\n')
    process.exitCode = 1
  }
}
