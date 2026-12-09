// Real ahv-bot CLI/spawn/output path; the profile launcher is replaced offline.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { standardCatalog as standard } from './helpers/antigravity-standard-catalog.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '../../..')
const plugin = process.env.AHV_MODELS_TEST_PLUGIN
assert.ok(plugin, 'set AHV_MODELS_TEST_PLUGIN to the patched 0.9.12 fixture')
// A hang that ignores abort ends at the 5 s spawn timeout; anything below this proves the deadline ended it.
const HANG_BOUND_MS = 4000
const bot = process.env.AHV_MODELS_TEST_BOT ?? join(root, 'scripts/prod/ahv-bot.mjs')

function command(t, { fresh = false, behavior, waitMs = 200, merge = false, provider = 'claude',
  cache, accountCache, fixture, defaultModel, spawnFailure = false } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'ahv-1280-cli-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const dshHome = join(home, '.dsh'), fork = join(home, 'fork')
  const store = join(dshHome, 'plugins/subscriptions')
  const bundle = join(fork, 'packages/bundle/ahv')
  for (const path of [store, join(fork, 'node_modules/tsx'), join(fork, 'apps/cli/src'), bundle]) mkdirSync(path, { recursive: true })
  writeFileSync(join(bundle, 'cordis.patch.yml'), readFileSync(join(root, 'packages/bundle/ahv/cordis.patch.yml')))
  const primary = 'one@fixture.test', secondary = 'two@fixture.test'
  const auth = JSON.stringify({ [provider]: { default: primary, accounts: Object.fromEntries(
    (accountCache ? [primary, secondary] : [primary]).map(key => [key, {
      accessToken: 'fake-' + key, refreshToken: 'fake-refresh', expiresAt: Date.now() + 86_400_000,
      ...(provider === 'antigravity' ? { account: key, projectId: 'fake-project-' + key } : { emailAddress: key }),
    }]),
  ) } })
  writeFileSync(join(store, 'auth.json'), auth, { mode: 0o600 })
  const seededAt = Date.now() - (fresh ? 600_000 : 7_200_000)
  const snapshot = (entry, account) => ({ at: seededAt, ...entry,
    ...(entry.antigravityChatCatalogVersion === 1 ? { antigravityChatScope: {
      route: '', key: createHash('sha256').update(JSON.stringify([account, 'fake-project-' + account, ''])).digest('hex'),
    } } : {}),
  })
  const before = JSON.stringify({
    [provider]: snapshot(cache ?? { models: [{ id: 'claude-old', name: 'Old Claude' }] }, primary),
    ...(accountCache ? { accounts: { [provider]: { [secondary]: snapshot(accountCache, secondary) } } } : {}),
  }, null, 3) + '\n'
  writeFileSync(join(store, 'models.json'), before)
  writeFileSync(join(fork, 'node_modules/tsx/package.json'), JSON.stringify({ type: 'module', exports: { './esm': './index.mjs' } }))
  writeFileSync(join(fork, 'node_modules/tsx/index.mjs'), `import ${JSON.stringify(pathToFileURL(join(here, 'helpers/subscriptions-register.mjs')).href)}\n`)
  writeFileSync(join(fork, 'apps/cli/src/bin.ts'), spawnFailure ? 'process.exitCode = 1\n' : `
    process.env.AHV_MODELS_TEST_WORKER = '1'
    process.env.AHV_MODELS_TEST_CASE = JSON.stringify({ ...JSON.parse(process.env.AHV_MODELS_TEST_CASE), legacy: process.env.AHV_MODELS_LIST_ONESHOT !== '1' })
    await import(${JSON.stringify(pathToFileURL(join(here, 'test-models-refresh.mjs')).href)})
  `)
  const diagnosticFile = join(home, 'diagnostic.json')
  const start = performance.now()
  // merge reproduces bot.py run_ahv_json_command: stderr folded into stdout, then one json.loads.
  const argv = [bot, 'models', 'list', '--json']
  const [file, args] = merge ? ['sh', ['-c', 'exec "$0" "$@" 2>&1', process.execPath, ...argv]] : [process.execPath, argv]
  const result = spawnSync(file, args, {
    env: { PATH: process.env.PATH, HOME: home, DSH_HOME: dshHome, AHV_FORK: fork,
      AHV_MODELS_TEST_PLUGIN: plugin, AHV_MODELS_TEST_CASE: JSON.stringify({ behavior, provider, ...fixture }),
      AHV_MODELS_TEST_DIAGNOSTIC_FILE: diagnosticFile,
      ...(defaultModel === undefined ? {} : { AHV_MODEL: defaultModel }),
      ...(waitMs === null ? {} : { AHV_MODELS_REFRESH_WAIT_MS: String(waitMs) }) },
    encoding: 'utf8', timeout: waitMs === null ? 60_000 : 5000,
  })
  const elapsedMs = performance.now() - start
  assert.equal(result.status, 0, `${result.error ?? ''} ${result.stderr}`)
  const payload = JSON.parse(result.stdout)
  assert.equal(result.stdout, JSON.stringify(payload) + '\n')
  assert.equal(result.stderr, '', 'exit 0 must leave stderr empty: older bots merge it into the JSON')
  if (!spawnFailure) assert.equal(payload.source, 'harness', JSON.stringify(payload))
  assert.equal(readFileSync(join(store, 'auth.json'), 'utf8'), auth)
  return { payload, before, after: readFileSync(join(store, 'models.json'), 'utf8'), seededAt, elapsedMs, stderr: result.stderr, diagnosticFile }
}

test('CLI stale snapshot: spawn opts into bounded refresh and prints the new model', t => {
  const r = command(t)
  assert.ok(r.payload.models.some(m => m.id === 'claude-fable-5-2'))
  assert.ok(JSON.parse(r.after).claude.at > r.seededAt)
})

for (const behavior of ['hang', 'network', '401', 'abort']) {
  test(`CLI ${behavior}: old catalog, identical bytes, one JSON, exit 0`, t => {
    const r = command(t, { behavior })
    assert.ok(r.payload.models.some(m => m.id === 'claude-old'))
    assert.equal(r.after, r.before)
    assert.ok(r.elapsedMs < HANG_BOUND_MS, `unbounded wait: ${r.elapsedMs}`)
    if (behavior === 'hang') t.diagnostic(`real CLI with offline launcher, 200 ms budget: ${r.elapsedMs.toFixed(1)} ms`)
  })
}

test('CLI 401: the rejected-token notice is a JSON warning that survives stderr→stdout merging', t => {
  const r = command(t, { behavior: '401', merge: true })
  assert.ok(r.payload.models.some(m => m.id === 'claude-old'))
  assert.equal(r.payload.warnings.length, 1, JSON.stringify(r.payload.warnings))
  assert.match(r.payload.warnings[0], /subscriptions: claude: token bị từ chối/)
  assert.doesNotMatch(r.payload.warnings.join('\n'), /fake-|\/tmp\/|\/home\//)
})

test('CLI without a provider problem: no warnings field', t => {
  const r = command(t, { behavior: 'network' })
  assert.equal(r.payload.warnings, undefined)
})

test('CLI fresh snapshot timing with the offline launcher', t => {
  const r = command(t, { fresh: true, behavior: 'hang' })
  assert.equal(r.after, r.before)
  assert.ok(r.elapsedMs < HANG_BOUND_MS, `unbounded wait: ${r.elapsedMs}`)
  t.diagnostic(`real CLI with offline launcher, fresh snapshot: ${r.elapsedMs.toFixed(1)} ms`)
})

test('CLI default deadline is 8000 ms when the setting is absent', t => {
  const r = command(t, { behavior: 'hang', waitMs: null })
  assert.equal(r.after, r.before)
  // The deadline starts before the first fetch, so the abort comes at most 8000 ms (plus timer lateness) after it, whatever the
  // load; the whole command can never finish before the deadline. Process start-up delay therefore counts only on the lower side.
  const { abortAfterMs } = JSON.parse(readFileSync(r.diagnosticFile, 'utf8'))
  assert.equal(abortAfterMs.length, 1, `abort times ${abortAfterMs}`)
  assert.ok(abortAfterMs[0] < 8_600, `deadline longer than 8000 ms: abort ${abortAfterMs[0]} ms after the first fetch`)
  assert.ok(r.elapsedMs >= 8_000, `deadline shorter than 8000 ms: command took ${r.elapsedMs}`)
  t.diagnostic(`real CLI with offline launcher, default budget: abort ${abortAfterMs[0].toFixed(1)} ms after the first fetch, whole command ${r.elapsedMs.toFixed(1)} ms`)
})

test('CLI models show survives a spawn error of the dsh child (exit 0, one JSON line, empty stderr)', t => {
  const home = mkdtempSync(join(tmpdir(), 'ahv-1209-show-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const fork = join(home, 'fork')
  mkdirSync(join(fork, 'packages/bundle/ahv'), { recursive: true })
  mkdirSync(join(home, '.ahv'), { recursive: true })
  writeFileSync(join(fork, 'packages/bundle/ahv/cordis.patch.yml'), readFileSync(join(root, 'packages/bundle/ahv/cordis.patch.yml')))
  const result = spawnSync(process.execPath, ['--import', pathToFileURL(join(here, 'helpers/spawn-error-preload.mjs')).href, bot, 'models', 'show', 'AHV-Holding', '--json'], {
    env: { PATH: process.env.PATH, HOME: home, AHV_FORK: fork }, encoding: 'utf8', timeout: 10_000,
  })
  assert.equal(result.status, 0, `${result.error ?? ''} ${result.stderr}`)
  assert.equal(result.stderr, '')
  assert.equal(result.stdout.trim().split('\n').length, 1)
  assert.equal(JSON.parse(result.stdout).id, 'AHV-Holding')
})

const standardChatIds = ['fixture-default', 'fixture-grouped', 'fixture-unlisted']
const legacyCache = { models: Object.entries(standard.models).map(([id, entry]) => ({ id, name: entry.displayName ?? id })) }
const filteredCache = {
  antigravityChatCatalogVersion: 1,
  models: legacyCache.models.filter(m => standardChatIds.includes(m.id)),
}
const antigravityIds = result => result.payload.models.filter(m => m.provider === 'antigravity').map(m => m.id)
const diagnostic = result => JSON.parse(readFileSync(result.diagnosticFile, 'utf8'))

test('#1636 CLI Antigravity snapshot replaces both recent legacy snapshots in one fetch per account', t => {
  const id = standard.defaultAgentModelId
  const r = command(t, {
    provider: 'antigravity', fresh: true, cache: legacyCache, accountCache: legacyCache,
    fixture: { antigravityCatalog: standard, probeModel: id }, defaultModel: 'antigravity/' + id,
  })
  assert.deepEqual(antigravityIds(r), standardChatIds)
  assert.equal(r.payload.default, 'antigravity/' + id)
  const auth = 'Bearer fake-one@fixture.test'
  const saved = JSON.parse(r.after)
  for (const entry of [saved.antigravity, saved.accounts.antigravity['two@fixture.test']]) {
    assert.ok(entry.at > r.seededAt)
    assert.equal(entry.antigravityChatCatalogVersion, 1)
    assert.deepEqual(entry.models.map(m => m.id), standardChatIds)
  }
  const d = diagnostic(r)
  assert.equal(d.catalogCalls.length, 2)
  assert.equal(d.contentResult.resolvedModel, id)
  assert.ok(d.contentResult.chunks.some(chunk => chunk.type === 'text-delta' && chunk.text === 'fixture answer'))
  assert.equal(d.contentCalls.length, 1)
  assert.equal(d.contentCalls[0].body.model, id)
  assert.equal(d.contentCalls[0].body.requestType, 'agent')
  assert.equal(d.contentCalls[0].body.userAgent, 'antigravity')
  assert.equal(d.contentCalls[0].body.project, 'fake-project-one@fixture.test')
  assert.equal(d.contentCalls[0].method, 'POST')
  assert.deepEqual(d.contentCalls[0].headers, {
    accept: 'text/event-stream', authorization: auth, 'content-type': 'application/json',
    'user-agent': 'antigravity/1.104.0 dsh-plugin-subscriptions',
  })
})

test('#1636 CLI Antigravity admits new text models outside Recommended and excludes specialist rows', t => {
  const reasoningModel = { model: 'MODEL_FIXTURE_AGENT', apiProvider: 'API_PROVIDER_GOOGLE_GEMINI', supportsThinking: true }
  const text = { outputModalities: ['TEXT'], supportsImages: true, supportsVideo: true }
  const payload = {
    defaultAgentModelId: 'agent-default',
    agentModelSorts: [{ displayName: 'Recommended', groups: [{ modelIds: [
      'tab_completion', 'chat_inline', 'internal', 'art-only', 'speech-only', 'voice-capture', 'no-text', 'models/recommended',
    ] }] }],
    commandModelIds: ['command-only', 'new-multimodal'],
    imageGenerationModelIds: ['models/art-only'],
    audioTranscriptionModelIds: ['voice-capture'],
    models: {
      'tab_completion': text, 'chat_inline': text, internal: { ...text, isInternal: true },
      'art-only': text, 'speech-only': { outputModalities: ['AUDIO'] },
      'voice-capture': text, 'no-text': { ...reasoningModel, outputModalities: ['IMAGE'], supportsImages: true },
      'models/recommended': {}, 'agent-default': {},
      'new-multimodal': { ...text, outputModalities: ['IMAGE', 'text'] },
      'new-ungrouped': reasoningModel,
      'command-only': {}, unknown: { displayName: 'Looks like chat', quotaInfo: { remainingFraction: 1 } },
      'input-only': { supportsImages: true, supportsVideo: true, supportedMimeTypes: { 'text/plain': true } },
      malformed: null,
    },
  }
  const r = command(t, { provider: 'antigravity', fixture: { antigravityCatalog: payload } })
  assert.deepEqual(antigravityIds(r), ['models/recommended', 'agent-default', 'new-multimodal', 'new-ungrouped'])
  assert.equal(diagnostic(r).catalogCalls.length, 1)
  assert.deepEqual(diagnostic(r).contentCalls, [])
})

test('#1636 CLI Antigravity retains 15 of 51 rows and preserves names and request IDs', t => {
  const named = 'models/fixture-named'
  const unlisted = 'fixture-unlisted'
  const textRows = Array.from({ length: 13 }, (_, index) => ['fixture-text-' + index, { outputModalities: ['TEXT'] }])
  const excluded = ['tab_fixture-completion', 'chat_fixture-inline', 'fixture-image']
  const catalog = {
    models: Object.fromEntries([
      [named, { displayName: 'Fixture Display Name' }],
      [unlisted, { model: 'MODEL_FIXTURE_ALIAS', apiProvider: 'API_PROVIDER_FIXTURE', supportsThinking: true }],
      ...textRows,
      ...excluded.map(id => [id, { outputModalities: ['TEXT'] }]),
      ...Array.from({ length: 33 }, (_, index) => ['fixture-audio-' + index, { outputModalities: ['AUDIO'] }]),
    ]),
    agentModelSorts: [{ groups: [{ modelIds: ['fixture-named'] }] }],
    imageGenerationModelIds: ['models/fixture-image'],
  }
  assert.equal(Object.keys(catalog.models).length, 51)
  const legacy = { models: Object.keys(catalog.models).map(id => ({ id, name: id })) }
  const r = command(t, {
    provider: 'antigravity', fresh: true, cache: legacy,
    fixture: { antigravityCatalog: catalog, probeModel: named },
  })
  const rows = r.payload.models.filter(row => row.provider === 'antigravity')
  assert.equal(rows.length, 15)
  assert.deepEqual(rows.map(row => row.id), [named, unlisted, ...textRows.map(([id]) => id)])
  for (const id of [...excluded, 'fixture-named', 'MODEL_FIXTURE_ALIAS']) {
    assert.ok(!rows.some(row => row.id === id), id)
  }
  assert.equal(rows[0].name, 'Fixture Display Name')
  assert.equal(rows[1].name, 'Fixture Unlisted')
  const saved = JSON.parse(r.after).antigravity
  assert.equal(saved.antigravityChatCatalogVersion, 1)
  assert.deepEqual(saved.models.map(({ id, name }) => ({ id, name })),
    rows.map(({ id, name }) => ({ id, name })))
  const d = diagnostic(r)
  assert.equal(d.catalogCalls.length, 1)
  assert.equal(d.contentCalls.length, 1)
  assert.equal(d.contentCalls[0].body.model, named)
})

test('#1636 CLI Antigravity serves a recent filtered cache without HTTP', t => {
  const r = command(t, { provider: 'antigravity', fresh: true, cache: filteredCache, behavior: 'hang' })
  assert.deepEqual(antigravityIds(r), standardChatIds)
  assert.deepEqual(diagnostic(r).httpCalls, [])
  assert.equal(r.after, r.before)
})

test('#1636 CLI Antigravity hides unverified cache when refresh fails, including the spawn fallback', t => {
  const onlinePath = command(t, { provider: 'antigravity', fresh: true, cache: legacyCache, behavior: 'network' })
  assert.deepEqual(antigravityIds(onlinePath), [])
  assert.equal(onlinePath.after, onlinePath.before)
  assert.equal(diagnostic(onlinePath).catalogCalls.length, 1)
  const fallback = command(t, { provider: 'antigravity', cache: legacyCache, spawnFailure: true })
  assert.equal(fallback.payload.source, 'static-fallback')
  assert.deepEqual(antigravityIds(fallback), [])
  assert.equal(fallback.payload.default, null)
  assert.equal(fallback.after, fallback.before)
  const router = command(t, { provider: 'antigravity', cache: legacyCache, spawnFailure: true, defaultModel: 'AHV-Holding' })
  assert.equal(router.payload.default, 'AHV-Holding')
})

test('#1636 CLI Antigravity leaves availability unknown if neither child can load the profile', t => {
  const r = command(t, { provider: 'antigravity', cache: filteredCache, spawnFailure: true })
  assert.equal(r.payload.source, 'static-fallback')
  assert.deepEqual(antigravityIds(r), [])
  assert.equal(r.after, r.before)
})

test('#1636 CLI Antigravity persists a successful empty chat catalog over a stale filtered cache', t => {
  const r = command(t, { provider: 'antigravity', cache: filteredCache,
    fixture: { antigravityCatalog: { models: { 'only-art': { outputModalities: ['IMAGE'] } } } },
  })
  assert.deepEqual(antigravityIds(r), [])
  const entry = JSON.parse(r.after).antigravity
  assert.ok(entry.at > r.seededAt)
  assert.equal(entry.antigravityChatCatalogVersion, 1)
  assert.deepEqual(entry.models, [])
  const rerun = command(t, { provider: 'antigravity', fresh: true,
    cache: { models: entry.models, antigravityChatCatalogVersion: entry.antigravityChatCatalogVersion },
  })
  assert.deepEqual(antigravityIds(rerun), [])
  assert.deepEqual(diagnostic(rerun).httpCalls, [])
})

test('#1636 CLI Antigravity keeps the prior catalog when the specialist response misses the deadline', t => {
  const r = command(t, { provider: 'antigravity', cache: filteredCache,
    fixture: { antigravityDelayMs: 600, antigravityCatalog: { models: { art: { outputModalities: ['IMAGE'] } } } },
  })
  assert.deepEqual(antigravityIds(r), standardChatIds)
  assert.equal(r.after, r.before)
  assert.equal(r.payload.antigravity_catalog_complete, false)
  assert.equal(diagnostic(r).catalogCalls.length, 1)
  assert.equal(diagnostic(r).abortAfterMs.length, 1)
})

for (const [status, code] of [[400, 'HTTP_400'], [404, 'HTTP_404'], [429, 'RATE_LIMIT'], [502, 'SERVER']]) {
  test('#1636 CLI Antigravity distinguishes HTTP ' + status + ' and retains the filtered catalog', t => {
    const id = standard.defaultAgentModelId
    const r = command(t, { provider: 'antigravity', cache: filteredCache, behavior: String(status),
      fixture: { probeModel: id, contentStatus: status },
    })
    assert.deepEqual(antigravityIds(r), standardChatIds)
    assert.equal(r.after, r.before)
    const d = diagnostic(r)
    assert.equal(d.catalogCalls.length, 1)
    assert.deepEqual(d.contentResult, { resolvedModel: id, code, status })
  })
}

test('#1636 r2 CLI preserves a filtered snapshot when every catalog row is malformed', t => {
  const result = command(t, { provider: 'antigravity', cache: filteredCache,
    fixture: { antigravityCatalog: { models: { broken: null, array: [], scalar: 1 } } },
  })
  assert.deepEqual(antigravityIds(result), standardChatIds)
  assert.equal(result.after, result.before)
})
