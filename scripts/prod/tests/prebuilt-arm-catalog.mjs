import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const [mode, src, bin] = process.argv.slice(2)
const catalogBytes = readFileSync(join(src, 'scripts/prod/tests/fixtures/antigravity/catalog-standard.json'))
assert.equal(createHash('sha256').update(catalogBytes).digest('hex'),
  '3d573f9b0b21c87035e2e075ee47e780076e4b10ed0f75068b88603834d430b3')
const catalog = JSON.parse(catalogBytes)
const excluded = ['tab_flash_lite_preview', 'tab_jump_flash_lite_preview', 'gemini-3.1-flash-image']
assert.equal(Object.keys(catalog.models).length, 18)
assert.ok(excluded.every(id => Object.hasOwn(catalog.models, id)))
const allowed = Object.keys(catalog.models).filter(id => !excluded.includes(id)).sort()
const modelId = catalog.defaultAgentModelId
assert.ok(allowed.includes(modelId))
const good = 'antigravity/' + modelId
const bad = 'antigravity/' + excluded[0]
const offline = fileURLToPath(new URL('./prebuilt-arm-catalog-fetch.mjs', import.meta.url))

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
      const rows = proc.stdout.split('\n').filter(line => line.startsWith('{')).map(line => JSON.parse(line))
      const calls = readFileSync(trace, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
      for (const request of calls) {
        assert.ok(['content', 'catalog'].includes(request.kind), JSON.stringify(request))
        assert.ok(accounts.includes(request.account))
        assert.equal(request.project, 'fixture-' + request.account)
        assert.equal(request.method, 'POST')
        assert.equal(request.type, 'application/json')
        assert.equal(request.ua, 'antigravity/1.104.0 dsh-plugin-subscriptions')
      }
      return { rows, calls }
    }

    const run = (id, flags = [], status = 0, catalogs) => call([
      'run', '--cwd', home, '--prompt-file', prompt, '--output', 'jsonl', '--no-banner',
      '--model', id, ...flags,
    ], status, catalogs)
    check(call, run, store)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}

function verifyAnswer({ rows, calls }) {
  assert.ok(rows.some(row => row.type === 'assistant_final' && row.text === 'offline fixture answer'))
  const turns = calls.filter(call => call.kind === 'content' && !call.title)
  assert.ok(turns.length > 0)
  for (const turn of turns) {
    assert.equal(turn.account, 'one')
    assert.equal(turn.model, modelId)
    assert.equal(turn.query, '?alt=sse')
    assert.equal(turn.accept, 'text/event-stream')
    assert.equal(turn.agent, 'antigravity')
    assert.equal(turn.requestType, 'agent')
  }
}

function verifyRejected({ rows, calls }) {
  assert.ok(rows.some(row => row.type === 'error'))
  assert.ok(rows.every(row => row.type !== 'session_meta'))
  assert.ok(calls.every(call => call.kind !== 'content'))
}

if (mode === 'catalog') {
  exercise(['one'], (call, run) => {
    const { rows: [list], calls } = call(['models', 'list', '--json'], 0)
    assert.ok(calls.some(call => call.kind === 'catalog'))
    assert.equal(list.source, 'harness')
    assert.equal(list.antigravity_catalog_complete, true)
    assert.equal(list.default, good)
    assert.deepEqual(list.models.filter(model => model.provider === 'antigravity').map(model => model.id).sort(), allowed)
    assert.equal(call(['models', 'show', good, '--json'], 0).rows[0].id, modelId)
    verifyAnswer(run(good))
    assert.ok(call(['models', 'show', bad, '--json'], 1).calls.every(call => call.kind !== 'content'))
    verifyRejected(run(bad, [], 1))
  })
  console.log('5/5 fixture operations passed')
} else if (mode === 'resume') {
  exercise(['one'], (_call, run) => {
    const id = 'archive-smoke-session'
    for (const [flag, resumed] of [['--session-id', false], ['--resume', true]]) {
      const result = run(good, [flag, id])
      verifyAnswer(result)
      const meta = result.rows.find(row => row.type === 'session_meta')
      assert.equal(meta?.session_id, id)
      assert.equal(meta.resumed, resumed)
      verifyRejected(run(bad, [flag, resumed ? id : 'archive-smoke-missing'], 1))
    }
  })
  exercise(['one', 'two'], (_call, run, store) => {
    const id = 'archive-smoke-partial'
    verifyAnswer(run(good, ['--session-id', id]))
    const partial = { one: 502, two: { models: { 'fixture-other': { outputModalities: ['TEXT'] } } } }
    for (const [flag, session] of [['--session-id', 'archive-smoke-new'], ['--resume', id]]) {
      rmSync(join(store, 'models.json'), { force: true })
      verifyRejected(run('antigravity/fixture-unknown', [flag, session], 2, partial))
    }
  })
  console.log('fixture session open/resume and partial-catalog rejection passed')
} else {
  throw new Error('expected catalog or resume')
}
