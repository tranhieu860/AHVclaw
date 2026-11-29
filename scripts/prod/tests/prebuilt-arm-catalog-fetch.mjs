// Runs inside the archive smoke's network namespace and answers fixture requests.
import { appendFileSync, readFileSync } from 'node:fs'
import { Socket } from 'node:net'

const { catalogs, trace } = JSON.parse(readFileSync(process.env.AHV_SMOKE_CONTROL, 'utf8'))
const record = entry => appendFileSync(trace, JSON.stringify(entry) + '\n')
const origins = ['https://daily-cloudcode-pa.googleapis.com', 'https://cloudcode-pa.googleapis.com']
const paths = new Map([
  ['/v1internal:fetchAvailableModels', 'catalog'],
  ['/v1internal:loadCodeAssist', 'load'],
  ['/v1internal:streamGenerateContent', 'content'],
])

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
  const account = headers.get('authorization')?.match(/^Bearer fixture-(.+)$/)?.[1]
  const kind = paths.get(url.pathname)
  if (!origins.includes(url.origin) || !kind || !Object.hasOwn(catalogs, account)) {
    record({ kind: 'unexpected', origin: url.origin, path: url.pathname })
    throw new Error('unexpected fixture request')
  }
  let body
  try {
    body = JSON.parse(init.body)
  } catch (error) {
    record({ kind: 'unexpected', path: url.pathname, reason: 'invalid request body' })
    throw error
  }
  const request = {
    kind, account, method: init.method, project: body?.project, ua: headers.get('user-agent'),
    type: headers.get('content-type'),
  }
  if (kind === 'catalog') {
    const value = catalogs[account]
    record(request)
    return typeof value === 'number'
      ? Response.json({}, { status: value })
      : Response.json(value)
  }
  if (kind === 'load') {
    record({ ...request, metadata: body?.metadata })
    return Response.json({})
  }
  const title = body?.request?.systemInstruction?.parts?.some(
    part => part.text?.includes('Create a concise title for an AI coding-assistant session'),
  )
  record({
    ...request, title: Boolean(title), model: body?.model,
    query: url.search, accept: headers.get('accept'), agent: body?.userAgent, requestType: body?.requestType,
  })
  const candidate = { content: { parts: [{ text: 'offline fixture answer' }] }, finishReason: 'STOP' }
  return new Response('data: ' + JSON.stringify({ response: { candidates: [candidate] } }) + '\n\n', {
    headers: { 'content-type': 'text/event-stream' },
  })
}
