#!/usr/bin/env bash
# Real Git checkouts and ordinary command failures in an isolated HOME.
set -euo pipefail
prod="${AHV_TEST_PROD:-$(cd "$(dirname "$0")/.." && pwd)}"
scratch="$(mktemp -d)"
trap 'rm -rf -- "$scratch"' EXIT
export HOME="$scratch/home" DSH_HOME="$scratch/dsh"
export AHV_HOME="$HOME/.ahv" AHV_BIN="$HOME/bin" AHV_BRANCH=release
export AHV_REPO_URL="file://$scratch/origin" GIT_CONFIG_NOSYSTEM=1
export GIT_AUTHOR_NAME=Fixture GIT_AUTHOR_EMAIL=fixture@example.invalid
export GIT_COMMITTER_NAME="$GIT_AUTHOR_NAME" GIT_COMMITTER_EMAIL="$GIT_AUTHOR_EMAIL"
export REAL_MV="$(command -v mv)" REAL_FLOCK="$(command -v flock)" EVENTS="$scratch/events" SYNC="$scratch/sync"
export COREPACK_HOME="$scratch/corepack"
mkdir -p "$AHV_HOME/bin" "$AHV_BIN" "$scratch/bin" "$SYNC"
ln -s /bin/false "$scratch/bin/curl"
cat > "$scratch/bin/corepack" <<'SH'
#!/usr/bin/env bash
exec pnpm "${@:2}"
SH
cat > "$scratch/bin/flock" <<'SH'
#!/usr/bin/env bash
if [ "${EXPECT_WAIT:-0}" = 1 ] && [ "$*" = '-x 8' ]; then touch "$SYNC/waiting"; fi
exec "$REAL_FLOCK" "$@"
SH
cat > "$scratch/bin/pnpm" <<'SH'
#!/usr/bin/env bash
set -eu
case "$1" in
  --version) echo 11.28.5 ;;
  install)
    printf 'deps %s %s\n' "$(git rev-parse --short HEAD)" "$PWD" >> "$EVENTS"
    if [ "${FAIL_STEP:-}" = deps ]; then echo 'EIO: reading dependencies' >&2; exit 42; fi
    ;;
  run)
    printf 'build %s %s\n' "$(git rev-parse --short HEAD)" "$PWD" >> "$EVENTS"
    if [ "${FAIL_STEP:-}" = build ]; then echo 'EIO: writing build output' >&2; exit 43; fi
    if [ "${FAIL_STEP:-}" = readiness ]; then exit 0; fi
    if [ "${PAUSE_BUILD:-0}" = 1 ]; then
      touch "$SYNC/build"
      for ((i = 0; i < 400; i++)); do
        [ ! -e "$SYNC/continue" ] || break
        sleep .05
      done
      test -e "$SYNC/continue"
    fi
    mkdir -p apps/cli/lib
    cp apps/cli/src/bin.ts apps/cli/lib/bin.js
    ;;
esac
SH
cat > "$scratch/bin/mv" <<'SH'
#!/usr/bin/env bash
set -eu
if [ "${FAIL_STEP:-}" = persistent-src ] && [ "${*: -1}" = "$AHV_HOME/src" ]; then
  echo 'EIO: all renames to the source path' >&2
  exit 46
fi
if [ "${FAIL_STEP:-}" = publish ] && [ "${*: -1}" = "$AHV_HOME/src" ]; then
  source="${@: -2:1}"
  if [[ "$source" == */release.*/src ]] ||
    { [ -L "$source" ] && [[ "$(readlink "$source")" == */release.*/src ]]; }; then
    echo 'EIO: publishing source pointer' >&2
    exit 44
  fi
fi
case "${FAIL_STEP:-}:${*: -1}" in
  wrapper:"$AHV_HOME/bin/ahv"|adapter:"$AHV_HOME/bin/ahv-bot.mjs")
    if [ -L "${@: -2:1}" ]; then
      echo "EIO: publishing $FAIL_STEP" >&2
      exit 45
    fi
    ;;
esac
exec "$REAL_MV" "$@"
SH
chmod +x "$scratch/bin/"{corepack,pnpm,mv,flock}
export PATH="$scratch/bin:$PATH"

origin="$scratch/origin"
mkdir -p "$origin/apps/cli/src" "$origin/scripts/prod"
git -C "$origin" init -q -b release
printf '{"packageManager":"pnpm@11.28.5","engines":{"node":">=22"}}\n' > "$origin/package.json"
printf '{"version":"0.2.3","engines":{"node":">=22"}}\n' > "$origin/apps/cli/package.json"
printf 'console.log("fixture CLI")\n' > "$origin/apps/cli/src/bin.ts"
printf 'AHV_VERSION\n/apps/cli/lib/\n' > "$origin/.gitignore"
cp "$prod/"{ahv-wrapper.sh,install.sh} "$origin/scripts/prod/"
printf '#!/bin/sh\n' > "$origin/scripts/prod/ahv-bot.mjs"
release() {
  printf 'console.log("%s:" + process.cwd())\n' "$1" > "$origin/scripts/prod/ahv-bot.mjs"
  printf '%s\n' "$1" > "$origin/release"
  git -C "$origin" add .
  git -C "$origin" commit -qm "$1"
  git -C "$origin" tag "$1"
}
release v1
one="$(git -C "$origin" rev-parse HEAD)"
git clone -q "$origin" "$AHV_HOME/src"
src="$AHV_HOME/src"
cli="$AHV_BIN/ahv"
# Older on-disk layout. Its wrapper and adapter are regular files in bin/.
sed "s|__AHV_SRC__|$src|g" "$prod/ahv-wrapper.sh" > "$AHV_HOME/bin/ahv"
cp "$origin/scripts/prod/ahv-bot.mjs" "$AHV_HOME/bin/"
chmod +x "$AHV_HOME/bin/ahv"
ln -s "$AHV_HOME/bin/ahv" "$cli"
printf 'v1\n%s\n' "${one:0:9}" > "$src/AHV_VERSION"
mkdir -p "$src/apps/cli/lib"
cp "$src/apps/cli/src/bin.ts" "$src/apps/cli/lib/bin.js"

snapshot() {
  git -C "$src" rev-parse HEAD
  sha256sum "$AHV_HOME/bin/ahv" "$AHV_HOME/bin/ahv-bot.mjs" "$src/AHV_VERSION" "$src/apps/cli/lib/bin.js"
  "$cli" --version
  "$cli" doctor
}
invoke() {
  if [ "$1" = update ]; then "$cli" update; else bash "$prod/install.sh"; fi
}
reject() {
  local mode="$1" phase="$2"
  if FAIL_STEP="$phase" invoke "$mode" > "$scratch/failure" 2>&1; then
    cat "$scratch/failure"
    echo "FAIL: $mode accepted $phase failure" >&2
    exit 1
  fi
  case "$phase" in
    deps) grep -F 'EIO: reading dependencies' "$scratch/failure" ;;
    build) grep -F 'EIO: writing build output' "$scratch/failure" ;;
    readiness) grep -F 'apps/cli/lib/bin.js' "$scratch/failure" ;;
    publish) grep -F 'EIO: publishing source pointer' "$scratch/failure" ;;
    persistent-src) grep -F 'EIO: all renames to the source path' "$scratch/failure" ;;
    wrapper|adapter) grep -F "EIO: publishing $phase" "$scratch/failure" ;;
  esac
}
expect_release() {
  test "$(git -C "$src" rev-parse HEAD)" = "$(git -C "$origin" rev-parse "$1")"
  test "$(sed -n 1p "$src/AHV_VERSION")" = "$1"
  "$cli" --version | grep -F "ahv $1 (commit"
  "$cli" doctor | grep -Fx "$1:$(cd "$src" && pwd -P)"
}

snapshot > "$scratch/v1"
release v2
for mode in update reinstall; do
  for phase in deps build readiness wrapper adapter publish; do
    reject "$mode" "$phase"
    snapshot > "$scratch/after"
    cmp "$scratch/v1" "$scratch/after"
    test ! -L "$src"
    test ! -L "$AHV_HOME/bin/ahv"
    test ! -L "$AHV_HOME/bin/ahv-bot.mjs"
    echo "PASS: legacy $mode $phase failure preserves the callable v1 checkout"
  done
done
legacy_retry="${1:-update}"
if [ "$legacy_retry" = reinstall ]; then
  reject reinstall persistent-src
  test -d "$src/.git"
  sed -n '1,6p' "$scratch/v1" > "$scratch/expected-legacy"
  snapshot | sed -n '1,6p' > "$scratch/restored-legacy"
  cmp "$scratch/expected-legacy" "$scratch/restored-legacy"
  "$cli" doctor | grep -F 'v1:'
  echo 'PASS: the old CLI remains callable when subsequent renames to src also fail'
fi
invoke "$legacy_retry"
expect_release v2
echo "PASS: legacy $legacy_retry retry activates one ready release"

snapshot > "$scratch/v2"
release v3
for phase in deps build readiness publish; do
  reject reinstall "$phase"
  snapshot > "$scratch/after"
  cmp "$scratch/v2" "$scratch/after"
  echo "PASS: managed reinstall $phase failure preserves the callable v2 checkout"
done
invoke reinstall
expect_release v3
echo 'PASS: reinstall retry activates the complete v3 release'

snapshot > "$scratch/v3"
release v4
for phase in deps build readiness publish; do
  reject update "$phase"
  snapshot > "$scratch/after"
  cmp "$scratch/v3" "$scratch/after"
  echo "PASS: managed update $phase failure preserves the callable v3 checkout"
done
PAUSE_BUILD=1 invoke update > "$scratch/concurrent-update" 2>&1 &
first=$!
for ((i = 0; i < 200; i++)); do
  [ ! -e "$SYNC/build" ] || break
  kill -0 "$first"
  sleep .05
done
test -e "$SYNC/build"
snapshot > "$scratch/during"
cmp "$scratch/v3" "$scratch/during"
release v5
first_events="$(wc -l < "$EVENTS")"
EXPECT_WAIT=1 invoke reinstall > "$scratch/concurrent-install" 2>&1 &
second=$!
for ((i = 0; i < 200; i++)); do
  [ ! -e "$SYNC/waiting" ] || break
  kill -0 "$second"
  sleep .05
done
test -e "$SYNC/waiting"
kill -0 "$second"
if "$REAL_FLOCK" -xn "$AHV_HOME/.install.lock" true; then
  echo 'FAIL: updater released the install lock before activation' >&2
  exit 1
fi
test "$(wc -l < "$EVENTS")" = "$first_events"
touch "$SYNC/continue"
wait "$first" || { cat "$scratch/concurrent-update"; exit 1; }
wait "$second" || { cat "$scratch/concurrent-install"; exit 1; }
expect_release v5
echo 'PASS: concurrent update and reinstall serialize and activate the newer target'

export AHV_HOME="$HOME/fresh install" AHV_BIN="$HOME/fresh bin"
src="$AHV_HOME/src"
cli="$AHV_BIN/ahv"
for phase in deps build readiness publish; do
  reject reinstall "$phase"
  test ! -e "$src"
  test ! -e "$cli"
  test ! -L "$cli"
  test -z "$(find "$AHV_HOME/.releases" -mindepth 1 -maxdepth 1 -print -quit)"
  echo "PASS: fresh $phase failure leaves no installed CLI"
done
invoke reinstall
expect_release v5
echo 'PASS: fresh install retry publishes a complete release'

# The bot source-build consumer takes a movable Git directory, and renders
# the shipped wrapper and adapter itself after moving that checkout.
test ! -L "$src"
test -d "$src/.git"
test ! -L "$src/.git"
mkdir "$scratch/bot-candidate"
mv -T -- "$src" "$scratch/bot-candidate"
test "$(git -C "$scratch/bot-candidate" rev-parse HEAD)" = "$(git -C "$origin" rev-parse v5)"
test -f "$scratch/bot-candidate/scripts/prod/ahv-wrapper.sh"
test -s "$scratch/bot-candidate/AHV_VERSION"
echo 'PASS: fresh source layout can be moved by the bot source builder'
