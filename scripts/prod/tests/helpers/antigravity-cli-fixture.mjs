import assert from 'node:assert/strict'
import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import './block-outbound.mjs'

const control = process.env.AHV_ANTIGRAVITY_TEST_CONTROL
assert.ok(control, 'offline CLI fixture requires a control file')
const { catalogs, content, trace, failListing, clock, catalogGate, contentGate, route, projects } = JSON.parse(readFileSync(control, 'utf8'))

if (clock !== undefined) Date.now = () => clock

if (failListing && process.argv.some(arg => arg.endsWith('/cordis.patch.list-models.yml'))) {
  process.exit(97)
}

async function waitForGate(gate, signal) {
  while (gate && !existsSync(gate)) {
    signal?.throwIfAborted()
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

globalThis.fetch = async (input, init) => {
  const url = new URL(input)
  assert.ok((route ? [route] : ['daily-cloudcode-pa.googleapis.com', 'cloudcode-pa.googleapis.com']).includes(url.hostname), `unexpected HTTP host: ${url.hostname}`)
  const headers = new Headers(init?.headers)
  const account = headers.get('authorization')?.match(/^Bearer fixture-(one|two)$/)?.[1]
  assert.ok(account, 'fixture requires the seeded credential')
  assert.equal(headers.get('user-agent'), 'antigravity/1.104.0 dsh-plugin-subscriptions')
  assert.equal(headers.get('content-type'), 'application/json')
  assert.equal(init.method, 'POST')
  const body = JSON.parse(init.body)
  assert.equal(body.project, projects?.[account] ?? `fixture-project-${account}`)
  const model = body.model
  appendFileSync(trace, JSON.stringify({ path: url.pathname, host: url.hostname, account, model }) + '\n')
  switch (url.pathname) {
    case '/v1internal:fetchAvailableModels': {
      await waitForGate(catalogGate, init.signal)
      const catalog = catalogs[account]
      assert.ok(catalog, `catalog missing in fixture for ${account}`)
      return typeof catalog === 'number' ? new Response('', { status: catalog }) : Response.json(catalog)
    }
    case '/v1internal:streamGenerateContent': {
      await waitForGate(contentGate, init.signal)
      assert.equal(url.search, '?alt=sse')
      assert.equal(headers.get('accept'), 'text/event-stream')
      assert.equal(body.requestType, 'agent')
      assert.equal(body.userAgent, 'antigravity')
      const failure = content?.[account]?.[model]
      if (failure?.network) throw new TypeError('fixture network failure')
      if (failure) {
        const message = url.hostname.startsWith('daily-') ? failure.firstMessage ?? failure.message : failure.message
        return Response.json({ error: { message } }, { status: failure.status, headers: { 'retry-after': '0' } })
      }
      const data = { response: { candidates: [{ content: { parts: [{ text: 'fixture answer' }] }, finishReason: 'STOP' }] } }
      return new Response(`data: ${JSON.stringify(data)}\n\n`, { headers: { 'content-type': 'text/event-stream' } })
    }
    case '/v1internal:loadCodeAssist':
      return Response.json({})
    default:
      throw new Error(`unexpected HTTP path: ${url.pathname}`)
  }
}
