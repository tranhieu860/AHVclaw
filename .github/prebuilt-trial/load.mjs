import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { assertFixtureRequest } from './request.mjs'

const [src] = process.argv.slice(2)
const home = mkdtempSync(join(process.env.HOME, 'load-'))
try {
  process.env.DSH_HOME = join(home, '.dsh')
  const store = join(process.env.DSH_HOME, 'plugins/subscriptions')
  mkdirSync(store, { recursive: true })
  const auth = join(store, 'auth.json')
  const authBytes = JSON.stringify({ antigravity: { default: 'one', accounts: { one: {
    account: 'one', projectId: 'fixture-one', accessToken: 'fixture-one', refreshToken: 'fixture-refresh',
    expiresAt: Date.now() + 86_400_000,
  } } } })
  writeFileSync(auth, authBytes, { mode: 0o600 })
  const trace = join(home, 'trace.jsonl')
  const control = join(home, 'control.json')
  writeFileSync(trace, '')
  writeFileSync(control, JSON.stringify({ trace, catalogs: { one: { models: {} } } }))
  process.env.AHV_SMOKE_CONTROL = control
  await import('./fetch.mjs')

  // Use the installed plugin's usage RPC to exercise its real loadCodeAssist builder.
  const require = createRequire(join(src, 'packages/bundle/ahv/package.json'))
  const { apply } = await import(pathToFileURL(require.resolve('dsh-plugin-subscriptions')).href)
  const routes = new Map()
  const services = new Map()
  const ctx = {
    effect(fn, label) {
      if (label !== 'dsh-plugin-subscriptions: hourly model catalog refresh') fn()
    },
    get: key => services.get(key),
    provide: (key, value) => services.set(key, value),
    logger: { warn() {}, info() {}, debug() {}, error() {} },
    llm: { registerAdapter: () => ({ replace() {}, dispose() {} }) },
    inject(deps, cb) {
      if (!deps.includes('connection')) return
      cb({
        effect: fn => fn(),
        get: () => ({ fetch: { register: route => { routes.set(route.path, route); return () => {} } } }),
      })
    },
  }
  apply(ctx, { providers: ['antigravity'], pool: { enabled: false } })
  const method = 'subscriptions-auth.usage'
  const path = '/api/' + method
  const route = routes.get(path)
  assert.ok(route, 'missing subscriptions usage RPC')
  const response = await route.fetch(new Request('http://127.0.0.1' + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      type: 'client-request', rpcId: 'fixture', method, payload: { provider: 'antigravity', account: 'one', force: true },
    }),
  }))
  const { result } = await response.json()
  assert.equal(result?.ok, true, JSON.stringify(result))
  const calls = readFileSync(trace, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(calls.map(row => row.kind).sort(), ['catalog', 'load'])
  for (const row of calls) assertFixtureRequest(row, ['one'])
  assert.equal(readFileSync(auth, 'utf8'), authBytes, 'fixture auth changed')
  const load = calls.find(row => row.kind === 'load')
  assert.throws(() => assertFixtureRequest({ ...load, project: 'fixture-one' }, ['one']), /omit project/)
  assert.throws(() => assertFixtureRequest({ ...load, metadata: undefined }, ['one']), /metadata/)
  console.log('loadCodeAssist usage RPC and negative request controls passed')
} finally {
  rmSync(home, { recursive: true, force: true })
}
