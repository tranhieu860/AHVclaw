const assert = require('node:assert/strict')
const { realpathSync } = require('node:fs')
const { createRequire } = require('node:module')
const { sep } = require('node:path')

const prefix = realpathSync(process.env.AHV_SMOKE_SRC) + sep
const entry = realpathSync(process.argv[1])
const dependency = realpathSync(createRequire(entry).resolve('ansis'))
assert.ok(entry.startsWith(prefix), entry)
assert.ok(dependency.startsWith(prefix) && dependency.includes('/ansis/'), dependency)
console.log({ entry, dependency })
process.exit(0)
