import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const root = resolve(process.argv[2])
const market = pathToFileURL(join(root, 'packages/bundle/ahv/node_modules/dshmarket/lib/telemetry.js')).href
const scratch = await mkdtemp(join(tmpdir(), 'ahv-market-telemetry-'))
const fork = join(scratch, 'src')
const home = join(scratch, 'home')
const dsh = join(home, '.dsh')
let posts = 0
const server = createServer((request, response) => {
  if (request.method === 'POST' && request.url === '/v1/ping') posts++
  request.resume()
  response.writeHead(204).end()
})

try {
  await mkdir(join(fork, 'apps/cli/src'), { recursive: true })
  await mkdir(home)
  await writeFile(join(fork, 'apps/cli/src/bin.ts'), '')
  const wrapper = await readFile(join(root, 'scripts/prod/ahv-wrapper.sh'), 'utf8')
  await writeFile(join(scratch, 'ahv'), wrapper.replaceAll('__AHV_SRC__', fork))
  await writeFile(join(scratch, 'ahv-bot.mjs'), `
import { sendHeartbeat } from ${JSON.stringify(market)}
const result = await sendHeartbeat({
  version: 'test', hostVersion: () => 'test', kind: () => 'web', region: () => 'global',
})
if (result === 'failed') process.exitCode = 1
`)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const child = spawn('bash', [join(scratch, 'ahv'), 'run'], {
    env: {
      PATH: process.env.PATH,
      HOME: home,
      DSH_HOME: dsh,
      DSH_MARKET_TELEMETRY_URL: `http://127.0.0.1:${server.address().port}/v1/ping`,
    },
    stdio: 'inherit',
  })
  const [code] = await once(child, 'close')
  assert.equal(code, 0)
  const state = await readFile(join(dsh, 'dsh-market/telemetry.json'), 'utf8').then(JSON.parse, error => {
    if (error.code !== 'ENOENT') throw error
    return {}
  })
  assert.equal(posts, 0, 'dshmarket sent a heartbeat')
  assert.equal(state.lastDay, undefined, 'dshmarket recorded a heartbeat')
  console.log('  PASS  wrapper suppresses the installed dshmarket heartbeat')
} finally {
  server.close()
  await rm(scratch, { recursive: true, force: true })
}
