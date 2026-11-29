import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { assertFixtureRequest } from './request.mjs'

const [mode, root, bin] = process.argv.slice(2)
const src = realpathSync(root)
const helper = join(src, 'scripts/prod/tests/helpers/antigravity-standard-catalog.mjs')
assert.equal(realpathSync(helper), helper, 'catalog helper must originate in the archive prefix')
assert.equal(createHash('sha256').update(readFileSync(helper)).digest('hex'),
  '85006a4203f05bb23932ac610287c89ab178fddb6749369dc5427e63f0ea1f37', 'catalog helper SHA256')
const { standardCatalog: catalog } = await import(pathToFileURL(helper).href)

const allowed = ['fixture-default', 'fixture-grouped', 'fixture-unlisted']
const excluded = ['tab_fixture-completion', 'chat_fixture-inline', 'fixture-image', 'fixture-audio']
const modelId = 'fixture-default'
assert.deepEqual(Object.keys(catalog.models).sort(), [...allowed, ...excluded].sort())
assert.equal(catalog.defaultAgentModelId, modelId)
const installed = resolve(src, '../bin/ahv')
assert.ok(lstatSync(bin).isSymbolicLink(), 'launcher must be an installed symlink')
assert.equal(realpathSync(bin), installed, 'launcher must resolve to the archive wrapper')
const installedBot = join(dirname(installed), 'ahv-bot.mjs')
assert.equal(realpathSync(installedBot), installedBot, 'bot adapter must originate in the archive prefix')
assert.deepEqual(readFileSync(installedBot), readFileSync(join(src, 'scripts/prod/ahv-bot.mjs')))
const wrapper = readFileSync(join(src, 'scripts/prod/ahv-wrapper.sh'), 'utf8').replace('__AHV_SRC__', src)
assert.equal(readFileSync(installed, 'utf8'), wrapper, 'installed wrapper bytes')
const good = 'antigravity/' + modelId
const bad = 'antigravity/' + excluded[0]
const offline = fileURLToPath(new URL('./fetch.mjs', import.meta.url))

function exercise(accounts, check) {
  const home = mkdtempSync(join(process.env.HOME, 'catalog-'))
  try {
    const dsh = join(home, '.dsh')
    const store = join(dsh, 'plugins/subscriptions')
    const profile = join(dsh, 'profiles/headless')
    mkdirSync(store, { recursive: true })
    mkdirSync(profile, { recursive: true })
    writeFileSync(join(profile, 'cordis.patch.yml'), '- id: llm-retry\n  disabled: true\n')
    writeFileSync(join(dsh, 'settings.yaml.imported'), `agent-default-model:\n  provider: antigravity\n  model: ${modelId}\n`)
    const auth = join(store, 'auth.json')
    const authBytes = JSON.stringify({ antigravity: {
      default: accounts[0],
      accounts: Object.fromEntries(accounts.map(account => [account, {
        account, projectId: 'fixture-' + account, accessToken: 'fixture-' + account,
        refreshToken: 'fixture-refresh', expiresAt: 2000000000000,
      }])),
    } })
    writeFileSync(auth, authBytes, { mode: 0o600 })
    const prompt = join(home, 'prompt')
    writeFileSync(prompt, 'Reply with the fixture answer.')
    const control = join(home, 'control.json')
    const trace = join(home, 'trace.jsonl')
    const fullCatalog = Object.fromEntries(accounts.map(account => [account, catalog]))

    const call = (args, expectedStatus, catalogs = fullCatalog) => {
      writeFileSync(control, JSON.stringify({ catalogs, trace }))
      writeFileSync(trace, '')
      const proc = spawnSync(bin, args, {
        cwd: home, encoding: 'utf8', timeout: 90000,
        env: {
          PATH: process.env.PATH, HOME: home, DSH_HOME: dsh, NO_COLOR: '1', DSH_TELEMETRY_DISABLED: '1',
          AHV_API_KEY: 'fixture-router', NODE_OPTIONS: '--import=' + offline, AHV_SMOKE_CONTROL: control,
        },
      })
      assert.ifError(proc.error)
      assert.equal(proc.status, expectedStatus, proc.stderr + '\n' + proc.stdout)
      assert.equal(readFileSync(auth, 'utf8'), authBytes, 'fixture auth changed')
      const cache = lstatSync(join(store, 'models.json'), { throwIfNoEntry: false })
      if (expectedStatus !== 2) assert.ok(cache, 'missing models.json cache')
      if (cache) {
        assert.ok(cache.isFile(), 'models.json must be a regular file')
        assert.equal(cache.mode & 0o7777, 0o600, 'models.json cache mode')
      }
      const rows = proc.stdout.split('\n').filter(line => line.startsWith('{')).map(line => JSON.parse(line))
      const calls = readFileSync(trace, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
      for (const request of calls) assertFixtureRequest(request, accounts)
      const content = calls.filter(request => request.kind === 'content')
      const event = rows.find(row => row.type === 'error' || row.type === 'session_meta')
      console.log(JSON.stringify({
        command: args.slice(0, args[0] === 'models' ? 3 : 1),
        session: args.includes('--resume') ? 'resume' : args.includes('--session-id') ? 'open' : undefined,
        exit: proc.status, cacheMode: cache ? '0600' : null, content: content.length,
        loads: calls.filter(request => request.kind === 'load').length,
        row: event?.type, model: event?.model, code: event?.code, terminal: event?.terminal,
      }))
      return { rows, calls, content }
    }

    const run = (id, flags = [], status = 0, catalogs) => call([
      'run', '--cwd', home, '--prompt-file', prompt, '--output', 'jsonl', '--no-banner',
      ...(id === undefined ? [] : ['--model', id]), ...flags,
    ], status, catalogs)
    check(call, run, store)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}

function verifyAnswer({ rows, content }, id, resumed) {
  assert.equal(rows.find(row => row.type === 'assistant_final')?.text, 'offline fixture answer')
  const meta = rows.find(row => row.type === 'session_meta')
  assert.equal(meta?.model, modelId, 'session_meta.model')
  if (id !== undefined) {
    assert.equal(meta.session_id, id, 'session_meta.session_id')
    assert.equal(meta.resumed, resumed, 'session_meta.resumed')
  }
  const turns = content.filter(request => !request.title)
  assert.equal(turns.length, 1, 'fixture content turns')
  assert.ok(content.length - turns.length <= 1, 'fixture content title requests')
  for (const request of content) {
    const role = request.title ? 'title' : 'main'
    assert.equal(request.account, 'one', 'fixture content ' + role + ' account')
    assert.equal(request.model, modelId, 'fixture content ' + role + ' model')
  }
}

function verifyRejected({ rows, content }, retryable = false) {
  const error = retryable ? rows[0] : rows.find(row => row.type === 'error')
  assert.equal(error?.type, 'error', retryable ? 'expected first error row' : 'expected error row')
  assert.equal(error.code, 'model_unavailable', 'expected model_unavailable')
  assert.equal(error.terminal, !retryable, retryable ? 'expected retryable error' : 'expected terminal error')
  assert.ok(rows.every(row => row.type !== 'session_meta'), 'rejection emitted session_meta')
  assert.equal(content.length, 0, 'unexpected content requests')
}

if (mode === 'catalog') {
  exercise(['one'], (call, run) => {
    const { rows: [list], calls, content } = call(['models', 'list', '--json'], 0)
    assert.deepEqual(calls.filter(call => call.kind === 'catalog').map(call => call.account), ['one'])
    assert.equal(content.length, 0, 'list sent content requests')
    assert.equal(list.source, 'harness')
    assert.equal(list.antigravity_catalog_complete, true)
    assert.equal(list.default, good)
    assert.deepEqual(list.models.filter(model => model.provider === 'antigravity').map(model => model.id).sort(), allowed)
    const show = call(['models', 'show', good, '--json'], 0)
    assert.equal(show.rows[0].id, modelId)
    assert.equal(show.content.length, 0, 'show sent content requests')
    verifyAnswer(run(undefined))
    for (const id of excluded) {
      const unavailable = 'antigravity/' + id
      verifyRejected(call(['models', 'show', unavailable, '--json'], 1))
      verifyRejected(run(unavailable, [], 1))
    }
  })
  console.log('catalog list/show/run fixture passed')
} else if (mode === 'resume') {
  exercise(['one'], (_call, run) => {
    const id = 'archive-smoke-session'
    for (const [flag, resumed] of [['--session-id', false], ['--resume', true]]) {
      verifyAnswer(run(good, [flag, id]), id, resumed)
      verifyRejected(run(bad, [flag, resumed ? id : 'archive-smoke-missing'], 1))
    }
  })
  exercise(['one', 'two'], (_call, run, store) => {
    const id = 'archive-smoke-partial'
    verifyAnswer(run(good, ['--session-id', id]), id, false)
    const partial = { one: 502, two: { models: { 'fixture-other': { outputModalities: ['TEXT'] } } } }
    for (const [flag, session] of [['--session-id', 'archive-smoke-new'], ['--resume', id]]) {
      rmSync(join(store, 'models.json'), { force: true })
      const result = run('antigravity/fixture-unknown', [flag, session], 2, partial)
      verifyRejected(result, true)
      assert.deepEqual([...new Set(result.calls.filter(row => row.kind === 'catalog').map(row => row.account))].sort(),
        ['one', 'two'], 'partial catalog must attempt both accounts')
    }
  })
  console.log('fixture session open/resume and partial-catalog rejection passed')
} else {
  throw new Error('expected catalog or resume')
}
