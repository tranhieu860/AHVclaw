// Runs inside the archive smoke's network namespace and answers fixture requests.
import { appendFileSync, readFileSync } from 'node:fs'
import { Socket } from 'node:net'

const { catalogs, trace } = JSON.parse(readFileSync(process.env.AHV_SMOKE_CONTROL, 'utf8'))
const record = entry => appendFileSync(trace, JSON.stringify(entry) + '\n')

Socket.prototype.connect = function (...args) {
  const target = args.flat(2)[0]
  if (!target?.path?.startsWith('/tmp/tsx-')) {
    record({ kind: 'unexpected', path: target?.path, host: target?.host, port: target?.port })
  }
  throw new Error('archive smoke disables socket connections')
}

globalThis.fetch = async (input, init = {}) => {
  const url = new URL(input.url ?? input)
  const headers = new Headers(init.headers ?? input.headers)
  const account = headers.get('authorization')?.replace(/^Bearer fixture-/, '')
  const body = JSON.parse(typeof init.body === 'string' ? init.body : '{}')
  const request = {
    account, method: init.method, project: body.project, ua: headers.get('user-agent'),
    type: headers.get('content-type'),
  }
  if (url.pathname.endsWith(':fetchAvailableModels') && Object.hasOwn(catalogs, account)) {
    const value = catalogs[account]
    record({ kind: 'catalog', ...request })
    return typeof value === 'number'
      ? Response.json({}, { status: value })
      : Response.json(value)
  }
  if (url.pathname.endsWith(':loadCodeAssist')) return Response.json({})
  if (url.pathname.endsWith('/token')) return Response.json({}, { status: 503 })
  if (url.pathname.endsWith(':streamGenerateContent') && Object.hasOwn(catalogs, account)) {
    const title = body.request?.systemInstruction?.parts?.some(
      part => part.text?.includes('Create a concise title for an AI coding-assistant session'),
    )
    record({
      kind: 'content', ...request, title: Boolean(title), model: body.model,
      query: url.search, accept: headers.get('accept'), agent: body.userAgent, requestType: body.requestType,
    })
    const candidate = { content: { parts: [{ text: 'offline fixture answer' }] }, finishReason: 'STOP' }
    return new Response('data: ' + JSON.stringify({ response: { candidates: [candidate] } }) + '\n\n', {
      headers: { 'content-type': 'text/event-stream' },
    })
  }
  record({ kind: 'unexpected', path: url.pathname, ...request })
  throw new Error('unexpected fixture request')
}
