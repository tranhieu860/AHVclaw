#!/usr/bin/env bash
# Exercise the installed wrapper, the update boundary, and the installer in a disposable HOME.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
prod="${AHV_TEST_PROD:-$here/..}"
scratch="$(mktemp -d)"
trap 'rm -rf "$scratch"' EXIT
export HOME="$scratch/home" DSH_HOME="$scratch/dsh"
export AHV_HOME="$scratch/install"
unset AHV_BIN AHV_BRANCH AHV_REPO_URL
export GIT_CONFIG_NOSYSTEM=1 GIT_AUTHOR_NAME=Fixture GIT_AUTHOR_EMAIL=fixture@example.invalid
export GIT_COMMITTER_NAME="$GIT_AUTHOR_NAME" GIT_COMMITTER_EMAIL="$GIT_AUTHOR_EMAIL"
export REAL_NODE="$(command -v node)" CALLS="$scratch/calls"
version="$("$REAL_NODE" -p 'process.versions.node')"
runtime="$HOME/.ahv/node/v$version/bin"
origin="$scratch/origin"
src="$AHV_HOME/src"
wrapper="$AHV_HOME/bin/ahv"
mkdir -p "$HOME" "$scratch/bin" "$AHV_HOME/bin" "$origin/apps/cli/src" "$origin/scripts/prod"
git -C "$origin" init -q -b release
printf '{"version":"0.2.3","engines":{"node":"=%s"}}\n' "$version" > "$origin/apps/cli/package.json"
printf '{"packageManager":"pnpm@11.28.5"}\n' > "$origin/package.json"
printf 'console.log("fixture CLI")\n' > "$origin/apps/cli/src/bin.ts"
printf 'AHV_VERSION\n/apps/cli/lib/\n/apps/cli/node_modules/\n/packages/bundle/ahv/lib/\n' > "$origin/.gitignore"
cp "$prod/"{ahv-wrapper.sh,install.sh} "$origin/scripts/prod/"
cat > "$origin/scripts/prod/ahv-bot.mjs" <<'JS'
import { spawnSync } from 'node:child_process'
console.log(process.env.PATH)
console.log(spawnSync('sh', ['-c', 'command -v node'], { encoding: 'utf8' }).stdout.trim())
JS
echo "{\"version\":\"$version\"}" > "$origin/scripts/prod/node-pin.json"
mkdir -p "$origin/packages/bundle/ahv"
printf '{"type":"module","exports":{"./bot-runner":"./lib/bot-runner.js"}}\n' > "$origin/packages/bundle/ahv/package.json"
git -C "$origin" add .
git -C "$origin" commit -qm installed
git clone -q "$origin" "$src"
before="$(git -C "$src" rev-parse HEAD)"

printf 'ahv-test\n1234567\n' > "$src/AHV_VERSION"
sed "s|__AHV_SRC__|$src|g" "$prod/ahv-wrapper.sh" > "$wrapper"
cp "$origin/scripts/prod/ahv-bot.mjs" "$AHV_HOME/bin/"
cat > "$scratch/bin/node" <<'SH'
#!/usr/bin/env bash
printf 'system %s\n' "$1" >> "$CALLS"
[ "${SYSTEM_NODE_UNAVAILABLE:-0}" != 1 ] || exit 1
exec "$REAL_NODE" "$@"
SH
chmod +x "$scratch/bin/node"
export PATH="$scratch/bin:$PATH"

bash "$wrapper" doctor > "$scratch/fallback" 2> "$scratch/fallback.err"
test ! -s "$scratch/fallback.err" || { cat "$scratch/fallback.err"; exit 1; }
grep -Fxq "$PATH" "$scratch/fallback"
grep -Fx "$scratch/bin/node" "$scratch/fallback"
grep -Fx "system $AHV_HOME/bin/ahv-bot.mjs" "$CALLS"
echo 'PASS: falls back to PATH Node when the pin is absent from HOME'

mkdir -p "$runtime"
cat > "$runtime/node" <<'SH'
#!/usr/bin/env bash
printf 'private %s\n' "$1" >> "$CALLS"
exec "$REAL_NODE" "$@"
SH
chmod +x "$runtime/node"
: > "$CALLS"
bash "$wrapper" doctor > "$scratch/private"
grep -Fx "private $AHV_HOME/bin/ahv-bot.mjs" "$CALLS"
cmp "$scratch/fallback" "$scratch/private"
echo 'PASS: private Node starts the adapter and the child shell keeps PATH'

# No Python, npm or working PATH Node. The runtime validates its own pin.
mkdir "$scratch/minimal"
for tool in bash sh cat git git-upload-pack mkdir mktemp sed tr awk grep chmod ln cp mv rm touch env flock readlink dirname install; do
  ln -s "$(command -v "$tool")" "$scratch/minimal/$tool"
done
ln -s "$scratch/bin/node" "$scratch/minimal/node"
: > "$CALLS"
PATH="$scratch/minimal" SYSTEM_NODE_UNAVAILABLE=1 bash "$wrapper" doctor > "$scratch/no-python"
grep -Fx "private $AHV_HOME/bin/ahv-bot.mjs" "$CALLS"
grep -Fx "$scratch/minimal/node" "$scratch/no-python"
echo 'PASS: wrapper selects the exact pin with no Python or working PATH Node'

: > "$CALLS"
printf '{"version":"0.2.3","engines":{"node":">=999"}}\n' > "$src/apps/cli/package.json"
bash "$wrapper" doctor > "$scratch/incompatible"
grep -Fx "private $AHV_HOME/bin/ahv-bot.mjs" "$CALLS"
git -C "$src" checkout -- apps/cli/package.json
echo 'PASS: wrapper selects the matching private Node independently of engines'

mv "$runtime/node" "$runtime/valid-node"
cat > "$runtime/node" <<'SH'
#!/usr/bin/env bash
echo 0.0.0
SH
chmod +x "$runtime/node"
: > "$CALLS"
bash "$wrapper" doctor > "$scratch/wrong-version" 2> "$scratch/wrong-version.err"
cmp "$scratch/fallback" "$scratch/wrong-version"
test ! -s "$scratch/wrong-version.err"
grep -Fx "system $AHV_HOME/bin/ahv-bot.mjs" "$CALLS"
mv "$runtime/valid-node" "$runtime/node"
echo 'PASS: a runnable Node reporting the wrong version falls back silently'

# The target pin differs from the currently installed one. Prove that a
# working runtime for the old checkout cannot satisfy the new target.
printf '{"version":"99.99.99"}\n' > "$origin/scripts/prod/node-pin.json"
printf '{"engines":{"node":">=999"}}\n' > "$origin/apps/cli/package.json"
git -C "$origin" commit -qam 'target pin and engines'
cat > "$scratch/bin/pnpm" <<'SH'
#!/usr/bin/env bash
test "$(command -v node)" = "$EXPECTED_NODE" || exit 1
printf 'system pnpm %s\n' "$*" >> "$CALLS"
if [ "$1" = --version ]; then echo 11.28.5; fi
if [ "$1" = run ]; then
  mkdir -p apps/cli/lib apps/cli/node_modules/@ahvclaw packages/bundle/ahv/lib
  cp apps/cli/src/bin.ts apps/cli/lib/bin.js
  ln -s ../../../../packages/bundle/ahv apps/cli/node_modules/@ahvclaw/dsh-bundle-ahv
  printf 'export function apply() {}\n' > packages/bundle/ahv/lib/bot-runner.js
fi
SH
cat > "$scratch/bin/curl" <<'SH'
#!/usr/bin/env bash
echo 'unexpected curl' >> "$CALLS"
exit 1
SH
cat > "$scratch/bin/corepack" <<'SH'
#!/usr/bin/env bash
exec pnpm "${@:2}"
SH
chmod +x "$scratch/bin/"{pnpm,curl,corepack}
for tool in pnpm curl corepack; do ln -s "$scratch/bin/$tool" "$scratch/minimal/$tool"; done
export EXPECTED_NODE="$scratch/minimal/node"
: > "$CALLS"
if PATH="$scratch/minimal" bash "$wrapper" update > "$scratch/update.log" 2>&1; then
  echo 'FAIL: accepted missing target pin and unsupported PATH Node' >&2
  exit 1
fi
grep -F 'v99.99.99' "$scratch/update.log"
grep -F '>=999' "$scratch/update.log"
test "$(git -C "$src" rev-parse HEAD)" = "$before"
if grep -Eq 'pnpm|unexpected curl' "$CALLS"; then cat "$CALLS"; exit 1; fi
echo 'PASS: update leaves HEAD untouched when both target runtimes fail'

printf '{"engines":{"node":"=%s"}}\n' "$version" > "$origin/apps/cli/package.json"
git -C "$origin" commit -qam 'compatible PATH engine'
# Remove the current pin's runtime as well. The PATH Node must suffice.
mv "$runtime" "$scratch/private-bin"
: > "$CALLS"
if ! PATH="$scratch/minimal" bash "$wrapper" update > "$scratch/update-path.log" 2>&1; then
  cat "$scratch/update-path.log"
  exit 1
fi
test "$(git -C "$AHV_HOME/.current/src" rev-parse HEAD)" = "$(git -C "$origin" rev-parse HEAD)"
grep -Fx 'system pnpm install --prefer-offline' "$CALLS"
grep -Fx 'system pnpm run build' "$CALLS"
if grep -q '^unexpected curl' "$CALLS"; then cat "$CALLS"; exit 1; fi
test ! -e "$runtime"
mv "$scratch/private-bin" "$runtime"
echo 'PASS: update with a pin can build using PATH Node without npm or Python'

# Now point the target at the real fixture runtime and prove Corepack
# sees its bin directory while the calling shell still sees system Node.
printf '{"version":"%s"}\n' "$version" > "$origin/scripts/prod/node-pin.json"
printf '{"engines":{"node":">=999"}}\n' > "$origin/apps/cli/package.json"
cat > "$origin/scripts/install-ahv-skin.sh" <<'SH'
#!/usr/bin/env bash
test "$(command -v node)" = "$EXPECTED_NODE" || exit 1
node -v >> "$CALLS"
echo 'skin used private Node' >> "$CALLS"
SH
chmod +x "$origin/scripts/install-ahv-skin.sh"
git -C "$origin" add .
git -C "$origin" commit -qm 'use the installed runtime'
cat > "$runtime/corepack" <<'SH'
#!/usr/bin/env bash
test "$(command -v node)" = "$EXPECTED_NODE" || exit 1
printf 'private corepack %s\n' "$*" >> "$CALLS"
if [ "$2" = --version ]; then echo 11.28.5; fi
if [ "$2" = run ]; then
  mkdir -p apps/cli/lib apps/cli/node_modules/@ahvclaw packages/bundle/ahv/lib
  cp apps/cli/src/bin.ts apps/cli/lib/bin.js
  ln -s ../../../../packages/bundle/ahv apps/cli/node_modules/@ahvclaw/dsh-bundle-ahv
  printf 'export function apply() {}\n' > packages/bundle/ahv/lib/bot-runner.js
fi
SH
chmod +x "$runtime/corepack"
: > "$CALLS"
PATH="$scratch/minimal" SYSTEM_NODE_UNAVAILABLE=1 EXPECTED_NODE="$runtime/node" bash "$wrapper" update
test "$(git -C "$AHV_HOME/.current/src" rev-parse HEAD)" = "$(git -C "$origin" rev-parse HEAD)"
grep -Fx 'private corepack pnpm install --prefer-offline' "$CALLS"
grep -Fx 'private corepack pnpm run build' "$CALLS"
test "$(command -v node)" = "$scratch/bin/node"
echo 'PASS: target private Node suffices for update without Python'
grep -Fx 'skin used private Node' "$CALLS"
grep -Fx "v$version" "$CALLS"
echo 'PASS: skin child uses the private Node and the calling shell retains its PATH'

case "$(uname -m)" in
  x86_64) arch=linux-x64 ;;
  aarch64|arm64) arch=linux-arm64 ;;
  *) exit 1 ;;
esac
# The release manifest and the unpacked source must carry the same pin.
src="$AHV_HOME/.current/src"
mkdir -p "$src/node_modules" "$scratch/prebuilt"
cp "$prod/node-pin.json" "$src/scripts/prod/node-pin.json"
cp "$prod/ahv-wrapper.sh" "$src/scripts/prod/ahv-wrapper.sh"
printf 'v0.2.999\n' > "$src/AHV_VERSION"
printf 'FIXTURE_LOCAL_SETTING=local\n' > "$src/.env"
bash "$prod/build-prebuilt.sh" v0.2.999 "$scratch/prebuilt" "$src"
zstd -dc "$scratch/prebuilt/ahv-cli-v0.2.999-$arch.tar.zst" | tar -tf - > "$scratch/packed-files"
if grep -Fxq src/.env "$scratch/packed-files"; then echo 'FAIL: prebuilt carries user .env'; exit 1; fi
echo 'PASS: prebuilt excludes the checkout-local .env'

zstd -dc "$scratch/prebuilt/ahv-cli-v0.2.999-$arch.tar.zst" | tar -xOf - src/scripts/prod/node-pin.json > "$scratch/packed-pin"
cmp "$prod/node-pin.json" "$scratch/packed-pin"
python3 - "$scratch/packed-pin" "$scratch/prebuilt/manifest.json" <<'PY_PIN'
import json
import sys
with open(sys.argv[1]) as packed, open(sys.argv[2]) as manifest:
    assert json.load(packed) == json.load(manifest)["node_pin"]
PY_PIN
echo 'PASS: prebuilt archive and manifest contain the exact pin'
