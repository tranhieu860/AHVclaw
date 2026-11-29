// The published plugin, with the same HTTP fixture as the installed CLI suite.
import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = import.meta.dirname
const root = resolve(here, '../../..')
const target = 'fixture-rejected'
const sibling = 'review-other'
const provider = 'antigravity'
const now = 1_800_000_000_000
const hour = 3_600_000
const modelCatalog = (...ids) => ({ models: Object.fromEntries(ids.map(id => [id, { outputModalities: ['TEXT'] }])) })
const both = modelCatalog(target, sibling)
const deny = { one: { [target]: { status: 400, message: `Model '${target}' is not supported.` } } }
const plugin = process.env.AHV_MODELS_TEST_PLUGIN ??
  dirname(createRequire(join(root, 'packages/bundle/ahv/package.json')).resolve('dsh-plugin-subscriptions/package.json'))

if (process.env.AHV_ORDER_WORKER === '1') {
  const services = new Map()
  const disposers = []
  let adapter
  const ctx = {
    get: key => services.get(key),
    provide: (key, value) => services.set(key, value),
    effect(fn) { const dispose = fn(); if (typeof dispose === 'function') disposers.push(dispose) },
    inject() {},
    logger: { warn() {}, info() {}, debug() {}, error() {} },
    llm: { registerAdapter(_ids, value) { adapter = value; return { replace() {} } } },
  }
  const { route, operation } = JSON.parse(process.env.AHV_ORDER_CASE)
  const { apply } = await import(pathToFileURL(join(plugin, 'lib/index.js')))
  apply(ctx, { providers: [provider], pool: { enabled: false }, ...(route ? { antigravity: { baseURL: `https://${route}` } } : {}) })
  async function submit() {
    // Resolve through the linked account adapter before submitting content.
    const model = await adapter.resolveModel(provider, target)
    const chunks = []
    for await (const chunk of adapter.stream({ provider, model: model.id, messages: [
      { role: 'user', content: [{ type: 'text', text: 'fixture prompt' }] },
    ] })) chunks.push(chunk)
    return chunks
  }
  async function outcome(fn) {
    try { return { ok: true, chunks: await fn() } }
    catch (error) { return { ok: false, code: error.code, status: error.failure?.status, message: error.message } }
  }
  const refresh = () => services.get('subscriptionsCatalogRefresh')(AbortSignal.timeout(4000))
  const extra = {}
  if (operation === 'race') {
    const submission = outcome(submit)
    await once(process, 'message')
    const pending = refresh()
    extra.submission = await submission
    process.send({ submission: extra.submission })
    await pending
  } else {
    if (operation === 'refresh') await refresh()
    if (operation === 'submit') extra.submission = await outcome(submit)
  }
  const selection = await services.get('subscriptionsAntigravityCatalog')()
  for (const dispose of disposers.reverse()) dispose()
  process.send({ ...extra, ids: selection.models.map(model => model.id).sort(), complete: selection.complete }, () => process.disconnect())
} else {
  function fixture(t) {
    const home = mkdtempSync(join(tmpdir(), 'ahv-rejection-order-'))
    const dsh = join(home, '.dsh')
    const store = join(dsh, 'plugins/subscriptions')
    mkdirSync(store, { recursive: true })
    const authFile = join(store, 'auth.json')
    const cache = join(store, 'models.json')
    const projects = { one: 'fixture-project-one', two: 'fixture-project-two' }
    function auth(account = 'one', project = `fixture-project-${account}`) {
      projects[account] = project
      writeFileSync(authFile, JSON.stringify({ antigravity: { default: account, accounts: {
        [account]: { accessToken: 'fixture-' + account, refreshToken: 'fixture-refresh', projectId: project,
          account, expiresAt: now + 86_400_000 },
      } } }), { mode: 0o600 })
    }
    auth()
    const key = createHash('sha256').update(JSON.stringify(['one', 'fixture-project-one', ''])).digest('hex')
    const rejection = join(store, 'antigravity-chat-rejections', key + '.json')
    const report = []
    t.after(() => t.diagnostic(JSON.stringify(report)))
    let sequence = 0
    const children = []
    t.after(async () => {
      for (const { child } of children) if (child.exitCode === null && child.signalCode === null) child.kill()
      await Promise.allSettled(children.map(({ done }) => done))
      rmSync(home, { recursive: true, force: true })
    })
    function start(label, { clock = now, operation = 'refresh', catalog = both, content, gate, contentGate, route, account = 'one' } = {}) {
      const authBefore = readFileSync(authFile, 'utf8')
      const trace = join(home, `trace-${++sequence}`)
      const control = trace + '.json'
      writeFileSync(trace, '')
      writeFileSync(control, JSON.stringify({ clock, catalogs: { [account]: catalog }, content, trace, catalogGate: gate, contentGate, route, projects }))
      const child = fork(fileURLToPath(import.meta.url), [], {
        execArgv: ['--import', join(here, 'helpers/subscriptions-register.mjs'), '--import', join(here, 'helpers/antigravity-cli-fixture.mjs')],
        env: { PATH: process.env.PATH, HOME: home, DSH_HOME: dsh, AHV_MODELS_TEST_PLUGIN: plugin,
          AHV_ORDER_WORKER: '1', AHV_ORDER_CASE: JSON.stringify({ route, operation }),
          AHV_MODELS_LIST_ONESHOT: '1', AHV_ANTIGRAVITY_TEST_CONTROL: control },
        stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      })
      let stderr = ''
      let result
      let submitted
      child.stderr.on('data', chunk => { stderr += chunk })
      child.on('message', value => {
        if (value.ids) result = value
        else submitted = value.submission
      })
      const calls = () => readFileSync(trace, 'utf8').trim().split('\n').filter(Boolean).map(row => JSON.parse(row))
      const done = new Promise((resolve, reject) => {
        child.once('error', reject)
        child.once('close', code => {
          const row = { label, pid: child.pid, code, ...result, calls: calls() }
          report.push(row)
          try {
            assert.equal(code, 0, stderr)
            assert.ok(result, stderr)
            assert.equal(readFileSync(authFile, 'utf8'), authBefore)
            resolve(row)
          } catch (error) { reject(error) }
        })
      })
      children.push({ child, done })
      done.catch(() => {}) // A failure while waiting for a fixture gate still belongs to this test.
      return { done, calls, submitted: () => submitted, refresh: () => child.send('refresh') }
    }
    const step = async (label, options) => start(label, options).done
    const get = path => JSON.parse(readFileSync(path, 'utf8'))
    const ageSnapshot = at => {
      const saved = get(cache)
      saved.antigravity.at = at
      writeFileSync(cache, JSON.stringify(saved))
    }
    async function seedRejection(clock = now) {
      const seed = await step('catalog 200 before rejection', { clock: clock - 30_000 })
      assert.deepEqual(seed.ids, [target, sibling])
      const denied = await step('exact model HTTP 400', { clock, operation: 'submit', content: deny })
      assert.equal(denied.submission.status, 400)
      assert.deepEqual(denied.ids, [sibling])
    }
    return { auth, step, start, get, cache, rejection, ageSnapshot, seedRejection, gate: join(home, 'release') }
  }
  const paths = (result, method) => result.calls.filter(call => call.path === '/v1internal:' + method)
  const catalogCalls = result => paths(result, 'fetchAvailableModels')
  const contentCalls = result => paths(result, 'streamGenerateContent')
  async function until(fn) {
    for (let i = 0; i < 300; i++) {
      const value = fn()
      if (value) return value
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    assert.fail('fixture gate was not reached')
  }

  for (const at of [null, 'bad', 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, now + 60_000]) {
    test(`#1636 P2: a pre-400 snapshot cannot verify rejection time ${at}`, async t => {
      const f = fixture(t)
      await f.seedRejection()
      writeFileSync(f.rejection, JSON.stringify({ [target]: at }))
      const before = readFileSync(f.cache, 'utf8')
      const offline = await f.step('cache-only with pre-400 snapshot', { operation: 'cache' })
      const outage = await f.step('catalog outage with pre-400 snapshot', { catalog: 502 })
      assert.deepEqual(offline.ids, [sibling])
      assert.equal(offline.complete, false)
      assert.equal(offline.calls.length, 0)
      assert.deepEqual(outage.ids, [sibling])
      assert.equal(outage.complete, false)
      assert.equal(catalogCalls(outage).length, 1)
      assert.equal(readFileSync(f.cache, 'utf8'), before)
    })
  }

  test('#1636 P2: successful catalog recovery survives clock catch-up', async t => {
    const f = fixture(t)
    await f.seedRejection(now + 60_000)
    f.ageSnapshot(now - hour)
    const confirmed = await f.step('200 after clock rollback', { clock: now })
    assert.deepEqual(confirmed.ids, [target, sibling])
    assert.equal(catalogCalls(confirmed).length, 1)
    assert.equal((await f.step('content 200 before catch-up', { operation: 'submit' })).submission.ok, true)
    const caughtUp = await f.step('cache-only just after catch-up', { clock: now + 60_001, operation: 'cache' })
    f.ageSnapshot(now + 60_001 - hour)
    const refreshed = await f.step('fresh 200 just after catch-up', { clock: now + 60_001 })
    assert.deepEqual(caughtUp.ids, [target, sibling])
    assert.deepEqual(refreshed.ids, [target, sibling])
    assert.equal(catalogCalls(refreshed).length, 1)
    const run = await f.step('content 200 after catch-up', { clock: now + 60_001, operation: 'submit' })
    assert.equal(run.submission.ok, true)
    assert.equal(contentCalls(run).length, 1)
  })

  test('#1636 pending clock anomaly survives catch-up, missing model, HTTP 429 and other scopes', async t => {
    const f = fixture(t)
    await f.seedRejection()
    writeFileSync(f.rejection, JSON.stringify({ [target]: now + 60_000 }))
    const down = await f.step('rollback and catalog 429', { catalog: 429 })
    const pending = f.get(f.rejection)[target]
    assert.deepEqual(down.ids, [sibling])
    assert.equal(down.complete, false)
    assert.equal(catalogCalls(down).length, 1)
    const catchUp = await f.step('no refresh as clock catches up', { clock: now + 60_001, operation: 'cache' })
    assert.deepEqual(catchUp.ids, [sibling])
    assert.equal(catchUp.complete, false)
    const missing = await f.step('200 missing exact model', { clock: now + 60_001, catalog: modelCatalog(sibling) })
    assert.deepEqual(missing.ids, [sibling])
    assert.equal(missing.complete, true)
    assert.deepEqual(f.get(f.rejection)[target], pending)
    f.auth('two')
    assert.deepEqual((await f.step('200 different account', { account: 'two' })).ids, [target, sibling])
    f.auth('one', 'fixture-project-changed')
    assert.deepEqual((await f.step('200 different project')).ids, [target, sibling])
    f.auth()
    assert.deepEqual((await f.step('200 explicitly pinned route', { route: 'fixture-route.test' })).ids, [target, sibling])
    assert.deepEqual(f.get(f.rejection)[target], pending)
    const exact = await f.step('200 matching scope and exact model')
    assert.deepEqual(exact.ids, [target, sibling])
    assert.equal(Object.hasOwn(f.get(f.rejection), target), false)
  })

  test('#1636 confirmed null timestamp requires fresh catalog evidence for the exact scope and model', async t => {
    const f = fixture(t)
    await f.seedRejection()
    f.ageSnapshot(now - hour)
    const beforeTTL = await f.step('matching 200 with a valid rejection timestamp', { clock: now + 1 })
    assert.deepEqual(beforeTTL.ids, [sibling])
    assert.equal(catalogCalls(beforeTTL).length, 1)
    const rows = f.get(f.rejection)
    assert.equal(rows[target].at, now)
    assert.equal(rows[target].confirmed, true)
    rows[target].at = null
    writeFileSync(f.rejection, JSON.stringify(rows))
    const clock = now + hour + 1
    const cached = await f.step('persisted catalog without fresh confirmation', { clock, operation: 'cache' })
    assert.deepEqual(cached.ids, [sibling])
    assert.equal(cached.complete, false)
    assert.deepEqual(cached.calls, [])
    const pending = readFileSync(f.rejection, 'utf8')

    const limited = await f.step('catalog 429', { clock, catalog: 429 })
    assert.deepEqual(limited.ids, [sibling])
    assert.equal(limited.complete, false)
    assert.equal(catalogCalls(limited).length, 1)
    const missing = await f.step('200 missing exact model', { clock, catalog: modelCatalog(sibling) })
    assert.deepEqual(missing.ids, [sibling])
    assert.equal(catalogCalls(missing).length, 1)
    f.auth('two')
    assert.deepEqual((await f.step('200 on different account', { clock, account: 'two' })).ids, [target, sibling])
    f.auth('one', 'fixture-project-changed')
    assert.deepEqual((await f.step('200 on different project', { clock })).ids, [target, sibling])
    f.auth()
    assert.deepEqual((await f.step('200 on different route', { clock, route: 'fixture-route.test' })).ids, [target, sibling])
    assert.equal(readFileSync(f.rejection, 'utf8'), pending)

    const recovered = await f.step('fresh 200 in original scope includes exact model', { clock })
    assert.deepEqual(recovered.ids, [target, sibling])
    assert.equal(recovered.complete, true)
    assert.equal(catalogCalls(recovered).length, 1)
    assert.equal(Object.hasOwn(f.get(f.rejection), target), false)
  })

  for (const newer of [false, true]) {
    test(`#1636 R4 legacy TTL boundary with ${newer ? 'newer' : 'older'} scoped snapshot`, async t => {
      const f = fixture(t)
      await f.seedRejection()
      writeFileSync(f.rejection, JSON.stringify({ [target]: now }))
      f.ageSnapshot(now + (newer ? 1 : -1))
      for (const age of [hour - 1, hour, hour + 1]) {
        const after = await f.step(`cache-only at ${age}ms`, { clock: now + age, operation: 'cache' })
        assert.deepEqual(after.ids, newer && age >= hour ? [target, sibling] : [sibling])
        assert.equal(after.calls.length, 0)
      }
    })
  }

  test('#1636 delayed catalog started before rejection cannot confirm it across two processes', async t => {
    const f = fixture(t)
    await f.step('seed good catalog')
    f.ageSnapshot(now - hour - 1)
    const stale = f.start('A: 200 started before B rejects', { clock: now + 1, gate: f.gate })
    await until(() => stale.calls().length)
    try {
      const denied = await f.step('B: exact HTTP 400 while A is in flight', { operation: 'submit', content: deny })
      assert.equal(denied.submission.status, 400)
      const written = readFileSync(f.rejection, 'utf8')
      writeFileSync(f.gate, '')
      const overlapped = await stale.done
      assert.notEqual(overlapped.pid, denied.pid)
      assert.deepEqual(overlapped.ids, [sibling])
      assert.equal(readFileSync(f.rejection, 'utf8'), written)
      const expired = await f.step('A is still insufficient at TTL with outage', { clock: now + hour, catalog: 502 })
      assert.deepEqual(expired.ids, [sibling])
      const recovered = await f.step('new 200 confirms B at TTL', { clock: now + hour })
      assert.deepEqual(recovered.ids, [target, sibling])
    } finally { writeFileSync(f.gate, '') }
  })

  for (const corrupt of [false, true]) test(`#1636 delayed confirmation cannot erase a newer rejection${corrupt ? ' while repairing a confirmed null timestamp' : ' for the same ID in one process'}`, async t => {
    const f = fixture(t)
    await f.step('seed good catalog')
    f.ageSnapshot(now - hour - 1)
    const contentGate = f.gate + '-content'
    const race = f.start('same process: old 200 overlaps newer 400', { operation: 'race', gate: f.gate, contentGate, content: deny })
    try {
      await until(() => race.calls().some(call => call.path.endsWith('streamGenerateContent')))
      const first = await f.step('first exact 400 while second submission is in flight', { operation: 'submit', content: deny })
      assert.equal(first.submission.status, 400)
      if (corrupt) {
        await f.step('confirm first 400 before corrupting its timestamp')
        const rows = f.get(f.rejection)
        assert.equal(rows[target].confirmed, true)
        rows[target].at = null
        writeFileSync(f.rejection, JSON.stringify(rows))
      }
      const original = readFileSync(f.rejection, 'utf8')
      race.refresh()
      await until(() => race.calls().some(call => call.path.endsWith('fetchAvailableModels')))
      if (corrupt) {
        const pending = f.get(f.rejection)[target]
        assert.equal(pending.at, null)
        assert.equal(pending.confirmed, undefined)
        assert.notEqual(pending.generation, JSON.parse(original)[target].generation)
      }
      writeFileSync(contentGate, '')
      assert.equal((await until(race.submitted)).status, 400)
      const written = readFileSync(f.rejection, 'utf8')
      // Both 400s have the same clock value, so a timestamp cannot identify the write.
      assert.notEqual(written, original)
      writeFileSync(f.gate, '')
      assert.deepEqual((await race.done).ids, [sibling])
      assert.equal(readFileSync(f.rejection, 'utf8'), written)
    } finally {
      writeFileSync(contentGate, '')
      writeFileSync(f.gate, '')
    }
  })
}
