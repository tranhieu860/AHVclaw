#!/usr/bin/env bash
# Run the shipped adapter through the wrapper, using an offline doctor probe.
set -euo pipefail
prod="${AHV_TEST_PROD:-$(cd "$(dirname "$0")/.." && pwd)}"
scratch="$(mktemp -d)"
trap 'rm -rf -- "$scratch"' EXIT
export HOME="$scratch/home" DSH_HOME="$scratch/dsh"
export AHV_API_KEY=fixture-only
unset AHV_FORK
src="$HOME/.ahv/src"
bin="$HOME/.ahv/bin"
tools="$scratch/tools"
node="$(command -v node)"
version="$("$node" -p 'process.versions.node')"
runtime="$HOME/.ahv/node/v$version/bin"
mkdir -p "$src/apps/cli/"{lib,src,node_modules/@ahvclaw} "$src/node_modules" "$src/scripts/prod" \
  "$src/packages/bundle/ahv/lib" "$bin" "$tools" "$runtime"
printf '{"version":"0.2.3","engines":{"node":"=%s"}}\n' "$version" > "$src/apps/cli/package.json"
printf '{}\n' > "$src/package.json"
printf '{"version":"%s"}\n' "$version" > "$src/scripts/prod/node-pin.json"
touch "$src/apps/cli/src/bin.ts" "$src/apps/cli/lib/bin.js" "$src/packages/bundle/ahv/lib/bot-runner.js"
ln -s "$src/packages/bundle/ahv" "$src/apps/cli/node_modules/@ahvclaw/dsh-bundle-ahv"
ln -s "$(cd "$prod/../.." && "$node" -p 'require("node:path").dirname(require.resolve("semver/package.json"))')" "$src/node_modules/semver"
sed "s|__AHV_SRC__|$src|g" "$prod/ahv-wrapper.sh" > "$bin/ahv"
cp "$prod/ahv-bot.mjs" "$bin/"
# Keep the fixture binary separate so doctor can distinguish the execPaths.
cp "$node" "$runtime/node"
for tool in bash sh dirname readlink tr sed; do ln -s "$(command -v "$tool")" "$tools/$tool"; done
ln -s "$node" "$tools/node"
cat > "$tools/pnpm" <<'SH'
#!/bin/sh
echo 11.28.5
SH
chmod +x "$tools/pnpm"
cat > "$scratch/route.mjs" <<'JS'
import assert from 'node:assert/strict'
globalThis.fetch = async (url) => {
  assert.equal(url, 'https://auto.ahvchat.com/v1/models')
  return new Response('{"data":[]}')
}
JS

check() {
  local private="$1" ok="$2" exec_path="$3"
  PATH="$tools" NODE_OPTIONS="--import=$scratch/route.mjs" bash "$bin/ahv" doctor --json > "$scratch/doctor.json"
  "$node" - "$scratch/doctor.json" "$private" "$ok" "$exec_path" <<'JS'
const assert = require('node:assert/strict')
const { realpathSync, readFileSync } = require('node:fs')
const [file, private, ok, execPath] = process.argv.slice(2)
const doctor = JSON.parse(readFileSync(file, 'utf8'))
const row = doctor.checks.find(check => check.name === 'node')
assert.equal(row.private, private === 'true')
assert.equal(row.ok, ok === 'true')
assert.equal(row.severity, ok === 'true' ? 'ok' : 'error')
assert.equal(row.execPath, realpathSync(execPath))
assert.equal(doctor.ok, ok === 'true')
console.log('PASS:', JSON.stringify({ ...row, doctor: doctor.ok }))
JS
}
check true true "$runtime/node"
mv "$runtime/node" "$scratch/private-node"
check false true "$node"
printf '{"version":"0.2.3","engines":{"node":">=999"}}\n' > "$src/apps/cli/package.json"
check false false "$node"
if [ -n "${AHV_TEST_OLDER_NODE:-}" ]; then
  printf '{"version":"0.2.3","engines":{"node":"^24.22.3 || >=26.13.1"}}\n' > "$src/apps/cli/package.json"
  ln -sfn "$AHV_TEST_OLDER_NODE" "$tools/node"
  check false false "$AHV_TEST_OLDER_NODE"
fi
