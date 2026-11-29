import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'

const [mode, root, pinJson] = process.argv.slice(2)
const readJson = async path => JSON.parse(await fs.readFile(path, 'utf8'))
const digest = async path => createHash('sha256').update(await fs.readFile(path)).digest('hex')
const fromPackage = path => createRequire(join(root, path, 'package.json'))

if (mode === 'pins') {
  const lock = '6fe740dd33d656c957ae7398bb18170b2ccfca530189ad3c03030f76b9d78adc'
  assert.equal(await digest(join(root, 'pnpm-lock.yaml')), lock)
  assert.equal(await digest(join(root, 'node_modules/.pnpm/lock.yaml')), lock)
  assert.equal(await digest(join(root, 'patches/dsh-plugin-subscriptions.patch')), '3a7931c939b38197bfc1251136c2b0b39b52b24c02eec0d552f900acb065975e')
  assert.equal((await readJson(join(root, 'package.json'))).packageManager, 'pnpm@11.28.5')

  const bundle = 'packages/bundle/ahv'
  const pins = JSON.parse(pinJson)
  for (const [name, version] of Object.entries(pins)) {
    const dir = await fs.realpath(join(root, bundle, 'node_modules', name))
    assert.ok(dir.startsWith(root + '/'), dir)
    assert.equal((await readJson(join(dir, 'package.json'))).version, version, name)
  }
  const plugin = await fs.realpath(fromPackage(bundle).resolve('dsh-plugin-subscriptions'))
  assert.ok(plugin.startsWith(root + '/'), plugin)
  assert.equal(await digest(plugin), '92baf21cbcf69dd8c5d1347eaec822d8f60e734c5f381870e40add7133f7b760')

  const { readClientBuildRecord } = await import(pathToFileURL(join(root, 'scripts/client-build-environment.ts')))
  const { version } = await readJson(join(root, 'apps/cli/package.json'))
  const record = readClientBuildRecord(root, {
    DSH_CLIENT_COMMIT_HASH: process.env.SOURCE_SHA.slice(0, 7),
    DSH_CLIENT_VERSION: version,
  })
  console.log(JSON.stringify({ pins, record }, null, 2))
} else if (mode === 'native') {
  const { tryLockExclusive } = await import(pathToFileURL(join(root, 'native/system/packages/entry/src/flock.ts')))
  const scratch = await fs.mkdtemp(join(tmpdir(), 'prebuilt-native-'))
  const lock = join(scratch, 'flock')
  const first = await fs.open(lock, 'w')
  const second = await fs.open(lock, 'r')
  try {
    await tryLockExclusive(first.fd)
    await assert.rejects(() => tryLockExclusive(second.fd), { code: 'EAGAIN' })
  } finally {
    await first.close()
    await second.close()
  }
  const third = await fs.open(lock, 'r')
  try {
    await tryLockExclusive(third.fd)
  } finally {
    await third.close()
    await fs.rm(scratch, { recursive: true, force: true })
  }

  const require = fromPackage('packages/subprocess/subprocess-local')
  const terminal = require('node-pty').spawn('/bin/bash', ['-c', 'printf ahv-prebuilt-pty'], {
    name: 'xterm', cols: 80, rows: 24, cwd: '/tmp',
    env: { PATH: '/bin:/usr/bin', TERM: 'xterm' },
  })
  const output = []
  terminal.onData(chunk => output.push(chunk))
  const { exitCode } = await new Promise(resolve => terminal.onExit(resolve))
  assert.equal(exitCode, 0)
  assert.match(output.join(''), /ahv-prebuilt-pty/)
  console.log('flock acquisition, contention and release, and node-pty output verified')
} else {
  throw new Error('expected pins or native')
}
