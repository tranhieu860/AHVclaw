// Built-tree regression through the ordinary installed AHV wrapper and profiles.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, test } from 'node:test'
import { promisify } from 'node:util'
import { pathToFileURL } from 'node:url'
import { standardCatalog as standard } from './helpers/antigravity-standard-catalog.mjs'

const exec = promisify(execFile)
const root = resolve(import.meta.dirname, '../../..')
const target = standard.defaultAgentModelId
const other = 'fixture-grouped'
const old = 'tab_fixture-completion'
const qualified = id => 'antigravity/' + id
const chat = (...ids) => ({ models: Object.fromEntries(ids.map(id => [id, { outputModalities: ['TEXT'] }])) })

function cli(t, { saved, envDefault, two = false, noRetry = false } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'ahv-1636-cli-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const dshHome = join(home, '.dsh')
  const store = join(dshHome, 'plugins/subscriptions')
  mkdirSync(store, { recursive: true })
  writeFileSync(join(dshHome, '.ahv-agents-installed'), '')
  if (noRetry) {
    // Inspect cache effects after a single terminal attempt instead of waiting for retry backoff.
    const profile = join(dshHome, 'profiles/headless')
    mkdirSync(profile, { recursive: true })
    writeFileSync(join(profile, 'cordis.patch.yml'), '- id: llm-retry\n  disabled: true\n')
  }
  const authPath = join(store, 'auth.json')
  const sessions = { antigravity: { default: 'one', accounts: Object.fromEntries(
    (two ? ['one', 'two'] : ['one']).map(account => [account, {
      accessToken: 'fixture-' + account, refreshToken: 'fixture-refresh', expiresAt: Date.now() + 86_400_000,
      account, projectId: 'fixture-project-' + account,
    }]),
  ) } }
  let auth
  function saveAccounts() {
    auth = JSON.stringify(sessions)
    writeFileSync(authPath, auth, { mode: 0o600 })
  }
  saveAccounts()
  if (saved) writeFileSync(join(dshHome, 'settings.yaml.imported'), `agent-default-model:\n  provider: antigravity\n  model: ${saved}\n`)
  const wrapper = join(home, 'ahv')
  writeFileSync(wrapper, readFileSync(join(root, 'scripts/prod/ahv-wrapper.sh'), 'utf8').replace('__AHV_SRC__', root), { mode: 0o700 })
  symlinkSync(join(root, 'scripts/prod/ahv-bot.mjs'), join(home, 'ahv-bot.mjs'))
  const prompt = join(home, 'prompt.txt')
  writeFileSync(prompt, 'Reply with fixture answer')
  const trace = join(home, 'trace.jsonl')
  const control = join(home, 'control.json')
  const cache = join(store, 'models.json')
  const list = ['models', 'list', '--json']
  const show = id => ['models', 'show', id, '--json']
  const run = id => ['run', '--cwd', home, '--prompt-file', prompt, '--output', 'jsonl', '--no-banner', ...(id ? ['--model', qualified(id)] : [])]
  async function call(args, catalogs = { one: standard, two: standard }, content, failListing = false) {
    writeFileSync(trace, '')
    writeFileSync(control, JSON.stringify({ trace, catalogs, content, failListing }))
    const result = await exec(wrapper, args, { timeout: 90_000, env: {
      HOME: home, DSH_HOME: dshHome, AHV_FORK: root, PATH: process.env.PATH,
      AHV_API_KEY: 'offline-placeholder', AHV_ANTIGRAVITY_TEST_CONTROL: control,
      NODE_OPTIONS: '--import=' + pathToFileURL(join(import.meta.dirname, 'helpers/antigravity-cli-fixture.mjs')).href,
      ...(envDefault ? { AHV_MODEL: qualified(envDefault) } : {}),
    } }).catch(error => {
      if (typeof error.code !== 'number') throw error
      return error
    })
    const rows = result.stdout.trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
    const calls = readFileSync(trace, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
    assert.equal(readFileSync(authPath, 'utf8'), auth)
    return { code: result.code ?? 0, rows, calls, stderr: result.stderr }
  }
  return { call, cache, rejections: join(store, 'antigravity-chat-rejections'), list, show, run,
    accounts: sessions.antigravity, saveAccounts }
}

function modelIds(result) {
  assert.equal(result.code, 0, result.stderr)
  return result.rows[0].models.filter(row => row.provider === 'antigravity').map(row => row.id)
}
const contentCalls = result => result.calls.filter(row => row.path === '/v1internal:streamGenerateContent')
function assertAnswer(result, id, account) {
  assert.equal(result.code, 0, JSON.stringify(result))
  assert.equal(result.rows.find(row => row.type === 'session_meta')?.model, id)
  assert.equal(result.rows.find(row => row.type === 'assistant_final')?.text, 'fixture answer')
  const calls = contentCalls(result)
  assert.ok(calls.length > 0 && calls.every(row => row.account === account && row.model === id))
}
function assertRetryable(result) {
  assert.equal(result.code, 2, JSON.stringify(result))
  assert.equal(result.rows[0]?.code, 'model_unavailable')
  assert.equal(result.rows[0]?.terminal, false)
  assert.equal(result.rows.some(row => row.type === 'session_meta'), false)
  assert.deepEqual(contentCalls(result), [])
}

describe('AHV Antigravity offline CLI', { concurrency: 4 }, () => {
  for (const source of ['saved', 'envDefault']) {
    test(`#1636 r2 removed default from ${source} can be replaced explicitly`, async t => {
      const c = cli(t, { [source]: old })
      const list = await c.call(c.list)
      const show = await c.call(c.show(qualified(old)))
      const run = await c.call(c.run())
      assert.deepEqual(modelIds(list).sort(), [target, other, 'fixture-unlisted'].sort())
      assert.equal(list.rows[0].default, null)
      assert.deepEqual(list.rows[0].default_selection, { id: qualified(old), status: 'unavailable' })
      assert.equal(show.code, 1)
      assert.match(show.rows[0].message, /choose.*--model/i)
      assert.equal(run.code, 1, JSON.stringify(run))
      assert.match(run.rows[0].message, /choose.*--model/i)
      assert.equal(run.rows.some(row => row.type === 'session_meta'), false)
      assert.deepEqual(contentCalls(run), [])
      assert.equal((await c.call(c.show(qualified(target)))).rows[0].id, target)
      assertAnswer(await c.call(c.run(target)), target, 'one')
    })
  }

  test('#1636 r2 preserves a valid saved default when refresh fails', async t => {
    const c = cli(t, { saved: target })
    assert.ok(modelIds(await c.call(c.list)).includes(target))
    const saved = JSON.parse(readFileSync(c.cache, 'utf8'))
    saved.antigravity.at = 1
    writeFileSync(c.cache, JSON.stringify(saved))
    const list = await c.call(c.list, { one: 502 })
    assert.ok(modelIds(list).includes(target))
    assert.equal(list.rows[0].default, qualified(target))
    assertAnswer(await c.call(c.run(), { one: 502 }), target, 'one')
    const fallback = await c.call(c.list, { one: 502 }, undefined, true)
    assert.equal(fallback.rows[0].source, 'cache-fallback')
    assert.equal(fallback.rows[0].default, qualified(target))
    const wrongScope = JSON.parse(readFileSync(c.cache, 'utf8'))
    wrongScope.antigravity.antigravityChatScope.key = 'different-scope'
    writeFileSync(c.cache, JSON.stringify(wrongScope))
    const stale = await c.call(c.list, { one: 502 }, undefined, true)
    assert.deepEqual(modelIds(stale), [])
    assert.deepEqual(stale.rows[0].default_selection, { id: qualified(target), status: 'unknown' })
    const restored = await c.call(c.list)
    assert.ok(modelIds(restored).includes(target))
    assert.equal(restored.calls.filter(row => row.path === '/v1internal:fetchAvailableModels').length, 1)
  })

  test('#1636 r2 malformed catalog preserves bytes while filtered and mixed catalogs replace it', async t => {
    const c = cli(t)
    assert.deepEqual(modelIds(await c.call(c.list, { one: chat('prior-valid') })), ['prior-valid'])
    const expire = () => {
      const cache = JSON.parse(readFileSync(c.cache, 'utf8'))
      cache.antigravity.at = 1
      writeFileSync(c.cache, JSON.stringify(cache))
    }
    expire()
    const prior = readFileSync(c.cache, 'utf8')
    assert.deepEqual(modelIds(await c.call(c.list, { one: { models: { broken: null, array: [], scalar: 'bad', thinking: { supportsThinking: 'true', model: 'MODEL_FIXTURE', apiProvider: 'API_PROVIDER_FIXTURE' } } } })), ['prior-valid'])
    assert.equal(readFileSync(c.cache, 'utf8'), prior)
    const brokenText = { models: { image: { outputModalities: ['IMAGE'] },
      'broken-limit': { outputModalities: ['TEXT'], inputTokenLimit: { bad: 1 } } } }
    assert.deepEqual(modelIds(await c.call(c.list, { one: brokenText })), ['prior-valid'])
    assert.equal(readFileSync(c.cache, 'utf8'), prior)
    assert.deepEqual(modelIds(await c.call(c.list, { one: { models: { unknown: {} } } })), ['prior-valid'])
    assert.equal(readFileSync(c.cache, 'utf8'), prior)
    assert.deepEqual(modelIds(await c.call(c.list, { one: { models: { image: { outputModalities: ['IMAGE'] } } } })), [])
    assert.ok(JSON.parse(readFileSync(c.cache, 'utf8')).antigravity.at > 1)
    expire()
    const mixed = { models: { broken: null, 'new-text': { displayName: 'New display name', outputModalities: ['TEXT'] } } }
    const result = await c.call(c.list, { one: mixed })
    assert.deepEqual(modelIds(result), ['new-text'])
    assert.equal(result.rows[0].models.find(row => row.id === 'new-text').name, 'New display name')
  })

  test('#1636 r3 legacy versioned cache needs discovery after the account changes', async t => {
    const c = cli(t, { two: true, saved: target })
    assert.deepEqual(modelIds(await c.call(c.list, { one: chat(target), two: 502 })), [target])
    const oldCache = JSON.parse(readFileSync(c.cache, 'utf8'))
    delete oldCache.antigravity.antigravityChatScope
    writeFileSync(c.cache, JSON.stringify(oldCache))
    delete c.accounts.accounts.one
    c.accounts.default = 'two'
    c.saveAccounts()
    const down = { two: 502 }
    const fallback = await c.call(c.list, down, undefined, true)
    assert.deepEqual(modelIds(fallback), [])
    assert.deepEqual(fallback.rows[0].default_selection, { id: qualified(target), status: 'unknown' })
    assertRetryable(await c.call(c.run(), down))
    assert.deepEqual(modelIds(await c.call(c.list, { two: chat(other) })), [other])
    assert.equal((await c.call(c.show(qualified(other)), { two: chat(other) })).code, 0)
    assertAnswer(await c.call(c.run(other), { two: chat(other) }), other, 'two')
  })

  test('#1636 r3 fallback validates both accounts and ignores a malformed snapshot', async t => {
    const c = cli(t, { two: true, saved: other })
    const catalogs = { one: chat(target), two: chat(other) }
    assert.deepEqual(modelIds(await c.call(c.list, catalogs)).sort(), [target, other].sort())
    const fallback = await c.call(c.list, catalogs, undefined, true)
    assert.deepEqual(modelIds(fallback).sort(), [target, other].sort())
    assert.equal(fallback.rows[0].default, qualified(other))
    assert.deepEqual(fallback.calls, [])
    const cache = JSON.parse(readFileSync(c.cache, 'utf8'))
    delete cache.antigravity.at
    cache.antigravity.models[0].name = { invalid: true }
    writeFileSync(c.cache, JSON.stringify(cache))
    const down = { one: 502, two: 502 }
    assert.deepEqual(modelIds(await c.call(c.list, down, undefined, true)), [other])
    assert.deepEqual(modelIds(await c.call(c.list, down)), [other])
    assert.equal((await c.call(c.show(qualified(target)), down, undefined, true)).code, 2)
    assert.equal((await c.call(c.show(qualified(other)), down, undefined, true)).code, 0)
    assertAnswer(await c.call(c.run(), down), other, 'two')
  })

  test('#1636 r2 one failed account leaves absence unknown and preserves confirmed choices', async t => {
    const c = cli(t, { two: true, saved: target })
    const partial = { one: 502, two: chat(other) }
    const list = await c.call(c.list, partial)
    const show = await c.call(c.show(qualified(target)), partial)
    const run = await c.call(c.run(target), partial)
    assert.deepEqual(modelIds(list), [other])
    assertRetryable(run)
    assert.deepEqual(list.rows[0].default_selection, { id: qualified(target), status: 'unknown' })
    assert.equal(show.code, 2)
    assert.equal(show.rows[0].terminal, false)
    assertRetryable(await c.call(c.run(), partial))
    assertAnswer(await c.call(c.run(other), partial), other, 'two')
    assertAnswer(await c.call(c.run(), { ...partial, one: standard }), target, 'one')
    const absent = await c.call(c.run('definitively-absent'), { ...partial, one: standard })
    assert.equal(absent.code, 1)
    assert.deepEqual(contentCalls(absent), [])
  })

  for (const status of [400, 404]) {
    test(`#1636 r2 exact HTTP ${status} removes only the affected account/model and recovers`, async t => {
      const c = cli(t, { two: true })
      const catalogs = { one: standard, two: chat(other, target) }
      const id = qualified(target)
      assert.ok(modelIds(await c.call(c.list, catalogs)).includes(target))
      const message = status === 400 ? `Model '${target}' is not supported on this route.` : `Model '${target}' not found.`
      const denied = await c.call(c.run(target), catalogs, { one: { [target]: { status, message } } })
      assert.equal(denied.code, 2)
      const attempts = contentCalls(denied)
      assert.ok(attempts.length > 0 && attempts.every(row => row.account === 'one' && row.model === target))
      assert.equal(new Set(attempts.map(row => row.host)).size, status === 404 ? 2 : 1)
      const unaffected = await c.call(c.list, catalogs)
      assert.ok(modelIds(unaffected).includes(target))
      const snap = JSON.parse(readFileSync(c.cache, 'utf8'))
      snap.accounts.antigravity.two.at = 1
      writeFileSync(c.cache, JSON.stringify(snap))
      catalogs.two = chat(other)
      const list = await c.call(c.list, catalogs)
      assert.ok(!modelIds(list).includes(target))
      assert.ok(modelIds(list).includes(other))
      assert.deepEqual(contentCalls(list), [])
      assert.equal((await c.call(c.show(id), catalogs)).code, 1)
      const fallback = await c.call(c.list, catalogs, undefined, true)
      assert.equal(fallback.rows[0].source, 'cache-fallback')
      assert.ok(!modelIds(fallback).includes(target))
      assert.ok(modelIds(fallback).includes(other))
      assertAnswer(await c.call(c.run(other), catalogs), other, 'one')
      snap.antigravity.at = 1
      writeFileSync(c.cache, JSON.stringify(snap))
      const files = readdirSync(c.rejections)
      assert.equal(files.length, 1)
      const path = join(c.rejections, files[0])
      const recorded = JSON.parse(readFileSync(path, 'utf8'))
      assert.deepEqual(Object.keys(recorded), [target])
      writeFileSync(path, JSON.stringify({ [target]: Date.now() - 7_200_000 }))
      assert.ok(modelIds(await c.call(c.list, catalogs)).includes(target))
      assertAnswer(await c.call(c.run(target), catalogs), target, 'one')
    })
  }

  test('#1636 verifies an implausible rejection against the scoped chat catalog', async t => {
    const c = cli(t, { saved: target, noRetry: true })
    const catalogs = { one: chat(target, other) }
    assert.deepEqual(modelIds(await c.call(c.list, catalogs)).sort(), [target, other].sort())
    const denied = await c.call(c.run(target), catalogs, {
      one: { [target]: { status: 400, message: `Model '${target}' is not supported.` } },
    })
    assert.equal(denied.code, 2)
    const [file] = readdirSync(c.rejections)
    const rejection = join(c.rejections, file)
    const recorded = readFileSync(rejection, 'utf8')
    assert.deepEqual(modelIds(await c.call(c.list, catalogs)), [other])

    const stale = JSON.parse(readFileSync(c.cache, 'utf8'))
    stale.antigravity.at = Date.now() - 3_600_001
    writeFileSync(c.cache, JSON.stringify(stale))
    writeFileSync(rejection, JSON.stringify({ [target]: Date.now() + 86_400_000 }))
    const down = { one: 502 }
    const fallback = await c.call(c.list, down)
    const list = await c.call(c.list, catalogs)
    const show = await c.call(c.show(qualified(target)), catalogs)
    const run = await c.call(c.run(), catalogs)
    assert.deepEqual(modelIds(fallback), [other])
    assert.deepEqual(fallback.rows[0].default_selection, { id: qualified(target), status: 'unknown' })
    assert.deepEqual(modelIds(list).sort(), [target, other].sort())
    assert.equal(list.rows[0].default, qualified(target))
    assert.deepEqual(list.calls.map(row => row.path), ['/v1internal:fetchAvailableModels'])
    assert.equal(show.code, 0)
    assert.equal(show.rows[0].id, target)
    assertAnswer(run, target, 'one')

    writeFileSync(rejection, recorded)
    assert.deepEqual(modelIds(await c.call(c.list, catalogs)), [other])
  })

  test('#1636 r2 payload, mismatched model, permissions, quota, transport and generic endpoint failures retain the model', async t => {
    const c = cli(t, { noRetry: true })
    assert.ok(modelIds(await c.call(c.list)).includes(target))
    for (const failure of [
      { status: 400, message: 'contents[0] is invalid' },
      { status: 400, message: `Model '${other}' is not supported on this route.` },
      { status: 401, message: 'Session rejected' },
      { status: 403, message: `Model '${target}' not found.` },
      { status: 404, message: 'Endpoint not found' },
      { status: 404, firstMessage: 'Endpoint not found', message: `Model '${target}' not found.` },
      { status: 429, message: 'Quota exceeded' },
      { status: 502, message: `Model '${target}' not found.` },
      { network: true },
    ]) {
      const run = await c.call(c.run(target), undefined, { one: { [target]: failure } })
      assert.ok(run.code === 1 || run.code === 2, JSON.stringify(run))
      assert.ok(contentCalls(run).length > 0, JSON.stringify({ failure, run }))
    }
    assert.ok(modelIds(await c.call(c.list)).includes(target))
  })
})
