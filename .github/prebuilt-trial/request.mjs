import assert from 'node:assert/strict'

export function assertFixtureRequest(request, accounts) {
  assert.ok(['content', 'catalog', 'load'].includes(request.kind), 'unexpected fixture request')
  assert.ok(['https://daily-cloudcode-pa.googleapis.com', 'https://cloudcode-pa.googleapis.com'].includes(request.origin),
    'fixture request origin')
  assert.ok(accounts.includes(request.account), 'fixture request account')
  assert.equal(request.method, 'POST', 'fixture request method')
  assert.equal(request.type, 'application/json', 'fixture request content type')
  assert.equal(request.ua, 'antigravity/1.104.0 dsh-plugin-subscriptions', 'fixture request UA')
  if (request.kind === 'load') {
    assert.equal(request.project, undefined, 'loadCodeAssist must omit project')
    assert.deepEqual(request.metadata, {
      ideType: 'ANTIGRAVITY', platform: 'PLATFORM_UNSPECIFIED', pluginType: 'GEMINI',
    }, 'loadCodeAssist metadata')
  } else {
    assert.equal(request.project, 'fixture-' + request.account, request.kind + ' project')
  }
  if (request.kind === 'content') {
    assert.equal(request.query, '?alt=sse', 'content query')
    assert.equal(request.accept, 'text/event-stream', 'content accept')
    assert.equal(request.agent, 'antigravity', 'content userAgent')
    assert.equal(request.requestType, 'agent', 'content requestType')
  } else {
    assert.equal(request.query, '', request.kind + ' query')
  }
}
