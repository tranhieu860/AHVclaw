// Doctor must notice when the running plugin code is not the installed code.
//
// The profile's module farm resolves `@ahvclaw/dsh-bundle-ahv` for every run.
// When that link pointed into another user's home, an installed upgrade had no
// effect and the only symptom was that a fix "did not work" — hours to find by
// hand, five seconds to see if something checks it.
import { mkdtempSync, mkdirSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'

const { checkProfileBundleLink, checkInstallBundleLink, checkNodeEngine } = await import(new URL('../ahv-bot.mjs', import.meta.url).href)

let passed = 0, failed = 0
function check(name, fn) {
  try { fn(); console.log(`  PASS  ${name}`); passed++ }
  catch (e) { console.log(`  FAIL  ${name}\n        ${e.message}`); failed++ }
}

function scaffold() {
  const root = mkdtempSync(join(tmpdir(), 'profchk-'))
  const fork = join(root, 'src')
  mkdirSync(join(fork, 'packages/bundle/ahv'), { recursive: true })
  mkdirSync(join(root, 'dsh/profiles/node_modules/@ahvclaw'), { recursive: true })
  return { root, fork, farm: join(root, 'dsh/profiles/node_modules') }
}

check('a farm linked to this install passes', () => {
  const { root, fork, farm } = scaffold()
  symlinkSync(join(fork, 'packages/bundle/ahv'), join(farm, '@ahvclaw/dsh-bundle-ahv'))
  const result = checkProfileBundleLink(fork, join(root, 'dsh'))
  assert.equal(result.severity, 'ok', JSON.stringify(result))
})

check('a farm pointing at a different tree is an error', () => {
  const { root, fork, farm } = scaffold()
  const other = mkdtempSync(join(tmpdir(), 'other-'))
  mkdirSync(join(other, 'packages/bundle/ahv'), { recursive: true })
  symlinkSync(join(other, 'packages/bundle/ahv'), join(farm, '@ahvclaw/dsh-bundle-ahv'))
  const result = checkProfileBundleLink(fork, join(root, 'dsh'))
  assert.equal(result.severity, 'error', JSON.stringify(result))
  assert.match(String(result.note ?? result.error ?? ''), /install/i)
})

check('a farm that does not exist yet is not an error', () => {
  // dsh scaffolds it on first run; a fresh install has none.
  const { root, fork } = scaffold()
  const result = checkProfileBundleLink(fork, join(root, 'nowhere'))
  assert.notEqual(result.severity, 'error', JSON.stringify(result))
})

check('a farm without the bundle linked is only a warning', () => {
  const { root, fork } = scaffold()
  const result = checkProfileBundleLink(fork, join(root, 'dsh'))
  assert.equal(result.severity, 'warn', JSON.stringify(result))
})

check('the check reports where the link actually goes', () => {
  const { root, fork, farm } = scaffold()
  const other = mkdtempSync(join(tmpdir(), 'other2-'))
  mkdirSync(join(other, 'packages/bundle/ahv'), { recursive: true })
  symlinkSync(join(other, 'packages/bundle/ahv'), join(farm, '@ahvclaw/dsh-bundle-ahv'))
  const result = checkProfileBundleLink(fork, join(root, 'dsh'))
  assert.ok(String(result.value).includes(other), JSON.stringify(result))
})

check('install: the bundle linked into apps/cli from this tree passes', () => {
  const { fork } = scaffold()
  mkdirSync(join(fork, 'apps/cli/node_modules/@ahvclaw'), { recursive: true })
  symlinkSync(join(fork, 'packages/bundle/ahv'), join(fork, 'apps/cli/node_modules/@ahvclaw/dsh-bundle-ahv'))
  assert.equal(checkInstallBundleLink(fork).severity, 'ok')
})

check('install: apps/cli without the bundle is an error (the runner cannot mount)', () => {
  const { fork } = scaffold()
  assert.equal(checkInstallBundleLink(fork).severity, 'error')
})

check('install: a bundle resolved from another tree is an error', () => {
  const { fork } = scaffold()
  const other = mkdtempSync(join(tmpdir(), 'other3-'))
  mkdirSync(join(other, 'packages/bundle/ahv'), { recursive: true })
  mkdirSync(join(fork, 'apps/cli/node_modules/@ahvclaw'), { recursive: true })
  symlinkSync(join(other, 'packages/bundle/ahv'), join(fork, 'apps/cli/node_modules/@ahvclaw/dsh-bundle-ahv'))
  const result = checkInstallBundleLink(fork)
  assert.equal(result.severity, 'error', JSON.stringify(result))
})

const source = fileURLToPath(new URL('../../../', import.meta.url))
for (const [version, supported] of [
  ['22.23.3', false], ['24.0.0', false], ['24.22.3', true], ['25.0.0', false],
  ['26.13.0', false], ['26.13.1', true],
]) check(`doctor: evaluates Node ${version} against the installed core`, () => {
  const result = checkNodeEngine(source, version)
  assert.equal(result.required, '^24.22.3 || >=26.13.1')
  assert.equal(result.ok, supported)
  assert.equal(result.severity, supported ? 'ok' : 'error')
})

console.log(`\n  ${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
