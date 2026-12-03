#!/usr/bin/env bash
# Exercise the installed wrapper, the update boundary, and the installer in a disposable HOME.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
prod="${AHV_TEST_PROD:-$here/..}"
scratch="$(mktemp -d)"
trap 'rm -rf "$scratch"' EXIT
export HOME="$scratch/home" DSH_HOME="$scratch/dsh"
unset AHV_HOME AHV_BIN AHV_BRANCH AHV_REPO_URL
export GIT_CONFIG_NOSYSTEM=1 GIT_AUTHOR_NAME=Fixture GIT_AUTHOR_EMAIL=fixture@example.invalid
export GIT_COMMITTER_NAME="$GIT_AUTHOR_NAME" GIT_COMMITTER_EMAIL="$GIT_AUTHOR_EMAIL"
export REAL_NODE="$(command -v node)" CALLS="$scratch/calls"
version="$("$REAL_NODE" -p 'process.versions.node')"
runtime="$HOME/.ahv/node/v$version/bin"
origin="$scratch/origin"
src="$scratch/src"
mkdir -p "$HOME" "$scratch/bin" "$origin/apps/cli/src" "$origin/scripts/prod"
git -C "$origin" init -q -b release
printf '{"version":"0.2.3","engines":{"node":"=%s"}}\n' "$version" > "$origin/apps/cli/package.json"
printf '{"packageManager":"pnpm@11.28.5"}\n' > "$origin/package.json"
touch "$origin/apps/cli/src/bin.ts"
echo "{\"version\":\"$version\"}" > "$origin/scripts/prod/node-pin.json"
git -C "$origin" add .
git -C "$origin" commit -qm installed
git clone -q "$origin" "$src"
before="$(git -C "$src" rev-parse HEAD)"

printf 'ahv-test\n1234567\n' > "$src/AHV_VERSION"
mkdir -p "$src/node_modules" "$src/scripts/prod"
semver="$("$REAL_NODE" -p 'require("node:path").dirname(require("node:module").createRequire(require("node:fs").realpathSync(process.argv[1])).resolve("semver/package.json"))' "$(command -v npm)")"
ln -s "$semver" "$src/node_modules/semver"
sed "s|__AHV_SRC__|$src|g" "$prod/ahv-wrapper.sh" > "$scratch/bin/ahv"
cat > "$scratch/bin/ahv-bot.mjs" <<'JS'
import { spawnSync } from 'node:child_process'
console.log(process.env.PATH)
console.log(spawnSync('sh', ['-c', 'command -v node'], { encoding: 'utf8' }).stdout.trim())
JS
cat > "$scratch/bin/node" <<'SH'
#!/usr/bin/env bash
printf 'system %s\n' "$1" >> "$CALLS"
exec "$REAL_NODE" "$@"
SH
chmod +x "$scratch/bin/node"
export PATH="$scratch/bin:$PATH"

bash "$scratch/bin/ahv" doctor > "$scratch/fallback"
grep -Fxq "$PATH" "$scratch/fallback"
grep -Fx "$scratch/bin/node" "$scratch/fallback"
grep -Fx "system $scratch/bin/ahv-bot.mjs" "$CALLS"
echo 'PASS: falls back to PATH Node when the pin is absent from HOME'

mkdir -p "$runtime"
cat > "$runtime/node" <<'SH'
#!/usr/bin/env bash
printf 'private %s\n' "$1" >> "$CALLS"
exec "$REAL_NODE" "$@"
SH
chmod +x "$runtime/node"
: > "$CALLS"
bash "$scratch/bin/ahv" doctor > "$scratch/private"
grep -Fx "private $scratch/bin/ahv-bot.mjs" "$CALLS"
cmp "$scratch/fallback" "$scratch/private"
echo 'PASS: private Node starts the adapter and the child shell keeps PATH'

: > "$CALLS"
printf '{"version":"0.2.3","engines":{"node":">=999"}}\n' > "$src/apps/cli/package.json"
bash "$scratch/bin/ahv" doctor > "$scratch/incompatible"
grep -Fx "system $scratch/bin/ahv-bot.mjs" "$CALLS"
git -C "$src" checkout -- apps/cli/package.json
echo 'PASS: private Node outside engines falls back to PATH'

# Use a different pin to prove that update checks the target rather than the
# runtime of the currently installed checkout, even with working system Node.
printf '{"version":"99.99.99"}\n' > "$origin/scripts/prod/node-pin.json"
git -C "$origin" add .
git -C "$origin" commit -qm 'target pin'
if bash "$scratch/bin/ahv" update > "$scratch/update.log" 2>&1; then
  echo 'FAIL: accepted missing target pin' >&2
  exit 1
fi
grep -F 'v99.99.99' "$scratch/update.log"
test "$(git -C "$src" rev-parse HEAD)" = "$before"
echo 'PASS: update leaves HEAD untouched when candidate private Node is missing'

# Now point the target at the real fixture runtime and prove Corepack
# sees its bin directory while the calling shell still sees system Node.
cp "$src/scripts/prod/node-pin.json" "$origin/scripts/prod/node-pin.json"
git -C "$origin" commit -qam 'use the installed runtime'
cat > "$runtime/corepack" <<'SH'
#!/usr/bin/env bash
test "$(command -v node)" = "$EXPECTED_NODE" || exit 1
printf 'private corepack %s\n' "$*" >> "$CALLS"
SH
chmod +x "$runtime/corepack"
: > "$CALLS"
EXPECTED_NODE="$runtime/node" bash "$scratch/bin/ahv" update
test "$(git -C "$src" rev-parse HEAD)" = "$(git -C "$origin" rev-parse HEAD)"
grep -Fx 'private corepack pnpm install --prefer-offline' "$CALLS"
grep -Fx 'private corepack pnpm run build' "$CALLS"
test "$(command -v node)" = "$scratch/bin/node"
echo 'PASS: update uses private Corepack and scopes PATH to pnpm'

# Use a valid local archive and pin served by a curl fixture. Both passes run
# the production hash/extract code and stop at the pnpm boundary.
case "$(uname -m)" in
  x86_64) arch=linux-x64 ;;
  aarch64|arm64) arch=linux-arm64 ;;
  *) exit 1 ;;
esac
filename="node-v$version-$arch.tar.xz"
mkdir -p "$scratch/archive/node-v$version-$arch/bin"
cp "$runtime/node" "$scratch/archive/node-v$version-$arch/bin/node"
export NODE_ARCHIVE="$scratch/$filename"
tar -cJf "$NODE_ARCHIVE" -C "$scratch/archive" "node-v$version-$arch"
sha="$(sha256sum "$NODE_ARCHIVE" | cut -d' ' -f1)"
mv "$HOME/.ahv" "$scratch/runtime-backup"
cat > "$scratch/bin/curl" <<'SH'
#!/usr/bin/env bash
set -eu
while [ "$#" -gt 0 ]; do
  case "$1" in
    -o|--output) dest="$2"; shift ;;
    https://nodejs.org/dist/*) url="$1" ;;
  esac
  shift
done
printf 'download %s\n' "$url" >> "$CALLS"
cp "$NODE_ARCHIVE" "$dest"
SH
cat > "$scratch/bin/node" <<'SH'
#!/usr/bin/env bash
# Simulate a system without a runnable Node; a private copy can run JS checks.
exit 1
SH
cat > "$scratch/bin/corepack" <<'SH'
#!/usr/bin/env bash
printf 'corepack %s\n' "$*" >> "$CALLS"
test "$(command -v node)" = "$EXPECTED_NODE" || exit 1
if [ "$*" = 'pnpm --version' ]; then echo 11.28.5; else exit 42; fi
SH
chmod +x "$scratch/bin/"{node,curl,corepack}
export EXPECTED_NODE="$runtime/node" AHV_REPO_URL="file://$origin" AHV_BRANCH=release
set_checksum() {
  printf '{"version":"%s","files":{"%s":{"file":"%s","sha256":"%s"}}}\n' \
    "$version" "$arch" "$filename" "$1" > "$origin/scripts/prod/node-pin.json"
  git -C "$origin" commit -qam 'installer pin'
}
set_checksum "$(printf '%064d' 0)"
: > "$CALLS"
if bash "$prod/install.sh" > "$scratch/bad-sha.log" 2>&1; then exit 1; fi
grep -F 'SHA-256' "$scratch/bad-sha.log"
grep -Fx "download https://nodejs.org/dist/v$version/$filename" "$CALLS"
! grep -q '^corepack ' "$CALLS"
test ! -e "$HOME/.ahv/node"
test ! -e "$HOME/.ahv/src"
test -z "$(find "$HOME/.ahv" -name '.node.*' -o -name '.src.*')"
echo 'PASS: invalid SHA leaves no runtime or source tree'

set_checksum "$sha"
: > "$CALLS"
if bash "$prod/install.sh" > "$scratch/good-sha.log" 2>&1; then exit 1; fi
grep -Fx "download https://nodejs.org/dist/v$version/$filename" "$CALLS"
test -x "$runtime/node"
grep -Fx 'corepack pnpm run build' "$CALLS"
grep -F 'build fail' "$scratch/good-sha.log"
echo 'PASS: pinned runtime is installed and first on PATH for build'

# The release manifest and the unpacked source must carry the same pin.
mkdir -p "$src/node_modules" "$scratch/prebuilt"
cp "$prod/node-pin.json" "$src/scripts/prod/node-pin.json"
cp "$prod/ahv-wrapper.sh" "$src/scripts/prod/ahv-wrapper.sh"
printf 'v0.2.999\n' > "$src/AHV_VERSION"
bash "$prod/build-prebuilt.sh" v0.2.999 "$scratch/prebuilt" "$src"
zstd -dc "$scratch/prebuilt/ahv-cli-v0.2.999-$arch.tar.zst" | tar -xOf - src/scripts/prod/node-pin.json > "$scratch/packed-pin"
cmp "$prod/node-pin.json" "$scratch/packed-pin"
python3 - "$scratch/packed-pin" "$scratch/prebuilt/manifest.json" <<'PY_PIN'
import json
import sys
with open(sys.argv[1]) as packed, open(sys.argv[2]) as manifest:
    assert json.load(packed) == json.load(manifest)["node_pin"]
PY_PIN
echo 'PASS: prebuilt archive and manifest contain the exact pin'
