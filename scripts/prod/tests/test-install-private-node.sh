#!/usr/bin/env bash
# Exercise private Node provisioning in a disposable HOME.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
installer="${AHV_TEST_INSTALLER:-$here/../install.sh}"
scratch="$(mktemp -d)"
trap 'rm -rf -- "$scratch"' EXIT
export HOME="$scratch/home" GIT_CONFIG_NOSYSTEM=1
export GIT_AUTHOR_NAME=Fixture GIT_AUTHOR_EMAIL=fixture@example.invalid
export GIT_COMMITTER_NAME="$GIT_AUTHOR_NAME" GIT_COMMITTER_EMAIL="$GIT_AUTHOR_EMAIL"
export AHV_HOME="$scratch/install" AHV_BIN="$scratch/link" AHV_BRANCH=release
export REAL_NODE="$(command -v node)" REAL_FLOCK="$(command -v flock)" CALLS="$scratch/calls"
export REAL_TAR="$(command -v tar)" REAL_MV="$(command -v mv)" REAL_RM="$(command -v rm)"
export LOCK_CHECK="$scratch/lock-check"
version="$("$REAL_NODE" -p 'process.versions.node')"
node_root="$HOME/.ahv/node"
runtime="$node_root/v$version/bin"
origin="$scratch/origin"
mkdir -p "$HOME" "$scratch/bin" "$origin/apps/cli" "$origin/scripts/prod"
git -C "$origin" init -q -b release
printf '{"engines":{"node":"=%s"},"packageManager":"pnpm@11.28.5"}\n' "$version" > "$origin/package.json"
printf '{}\n' > "$origin/apps/cli/package.json"
git -C "$origin" add .
git -C "$origin" commit -qm installed

case "$(uname -m)" in
  x86_64) arch=linux-x64 ;;
  aarch64|arm64) arch=linux-arm64 ;;
  *) exit 1 ;;
esac
filename="node-v$version-$arch.tar.xz"
archive_tree="$scratch/archive/node-v$version-$arch"
mkdir -p "$archive_tree/bin" "$archive_tree/lib/node_modules"
cat > "$archive_tree/bin/node" <<'NODE'
#!/usr/bin/env bash
exec "$REAL_NODE" "$@"
NODE
cat > "$archive_tree/bin/corepack" <<'COREPACK'
#!/usr/bin/env bash
if [ "$1" = enable ]; then
  "$LOCK_CHECK" shim || exit 1
  ln -s corepack "$3/pnpm"
  exit
fi
test "$(command -v node)" = "$EXPECTED_NODE" || exit 1
case "$EXPECTED_NODE" in
  "$HOME/.ahv/node/"*)
    if [ "${CONCURRENT_INSTALL:-0}" != 1 ]; then "$REAL_FLOCK" -xn "$HOME/.ahv/node/.lock" true || exit 1; fi ;;
esac
printf 'corepack %s\n' "$*" >> "$CALLS"
if [ "$*" = 'pnpm --version' ]; then echo 11.28.5; fi
if [ "$*" = 'pnpm run build' ]; then exit 42; fi
COREPACK
chmod +x "$archive_tree/bin/"{node,corepack}
export NODE_ARCHIVE="$scratch/$filename"
tar -cJf "$NODE_ARCHIVE" -C "$scratch/archive" "node-v$version-$arch"
sha="$(sha256sum "$NODE_ARCHIVE" | cut -d' ' -f1)"

cat > "$scratch/bin/curl" <<'CURL'
#!/usr/bin/env bash
set -eu
"$LOCK_CHECK" download
printf 'curl first argument %s\n' "$1" >> "$CALLS"
max_time=0 retry_time=0
while [ "$#" -gt 0 ]; do
  case "$1" in
    -o|--output) dest="$2"; shift ;;
    --max-time) max_time="$2"; shift ;;
    --retry-max-time) retry_time="$2"; shift ;;
    --) break ;;
    --location*|-[!-]*L*|-L*)
      printf 'unexpected curl redirect option %s\n' "$1" >&2
      exit 2 ;;
    https://*) url="$1" ;;
  esac
  shift
done
printf 'download %s\n' "$url" >> "$CALLS"
(( max_time > 0 && retry_time > 0 && max_time + retry_time <= 120 ))
if [ "${CURL_TIMEOUT:-0}" = 1 ]; then exit 28; fi
cp "$NODE_ARCHIVE" "$dest"
CURL
cat > "$LOCK_CHECK" <<'SH'
#!/usr/bin/env bash
set -eu
lock="$HOME/.ahv/node/.lock"
test "/proc/$$/fd/9" -ef "$lock"
status=0
"$REAL_FLOCK" -xn "$lock" true || status=$?
if [ "$status" != 1 ]; then
  printf 'expected shared Node lock to be busy during %s (flock exit %s)\n' "$1" "$status" >&2
  exit 1
fi
printf 'locked %s\n' "$1" >> "$CALLS"
SH
cat > "$scratch/bin/tar" <<'SH'
#!/usr/bin/env bash
if [ "$1" = -xJf ]; then "$LOCK_CHECK" extract || exit 1; fi
exec "$REAL_TAR" "$@"
SH
cat > "$scratch/bin/mv" <<'SH'
#!/usr/bin/env bash
case "${*: -1}" in "$HOME/.ahv/node/"*) "$LOCK_CHECK" publish || exit 1 ;; esac
exec "$REAL_MV" "$@"
SH
cat > "$scratch/bin/rm" <<'SH'
#!/usr/bin/env bash
case "${*: -1}" in "$HOME/.ahv/node/.node."*) "$LOCK_CHECK" cleanup || exit 1 ;; esac
exec "$REAL_RM" "$@"
SH
cat > "$scratch/bin/node" <<'NODE'
#!/usr/bin/env bash
if [ "${COMPATIBLE_PATH_NODE:-0}" = 1 ]; then exec "$REAL_NODE" "$@"; fi
exit 1
NODE
cat > "$scratch/bin/flock" <<'FLOCK'
#!/usr/bin/env bash
if [ "$*" = '-x 9' ]; then echo 'waiting on flock' >> "$CALLS"; fi
exec "$REAL_FLOCK" "$@"
FLOCK
cp "$archive_tree/bin/corepack" "$scratch/bin/corepack"
chmod +x "$LOCK_CHECK" "$scratch/bin/"{node,curl,corepack,flock,tar,mv,rm}
export AHV_REPO_URL="file://$origin"
export PATH="$scratch/bin:$PATH"

set_checksum() {
  printf '{"version":"%s","files":{"%s":{"file":"%s","sha256":"%s"}}}\n' \
    "$version" "$arch" "$filename" "$1" > "$origin/scripts/prod/node-pin.json"
  git -C "$origin" add .
  git -C "$origin" commit -qm 'installer pin'
}

run_install() {
  if bash "$installer" > "$scratch/install.log" 2>&1; then
    cat "$scratch/install.log"
    echo 'FAIL: fixture should stop before completing the build' >&2
    return 1
  fi
}

expect_build() {
  grep -Fx "${1:-corepack pnpm run build}" "$CALLS" || { cat "$scratch/install.log"; return 1; }
  grep -F 'build fail' "$scratch/install.log"
}

expect_no_stage() {
  test -z "$(find "$HOME" "$AHV_HOME" \( -name '.node.*' -o -name '.src.*' \) -print)"
}

case_name="${1:-all}"
if [ "$case_name" = all ] || [ "$case_name" = checksum ]; then
  set_checksum "$(printf '%064d' 0)"
  : > "$CALLS"
  EXPECTED_NODE="$runtime/node" run_install
  grep -F 'SHA-256' "$scratch/install.log" || { cat "$scratch/install.log"; echo 'FAIL: expected SHA-256 rejection'; exit 1; }
  grep -Fx "download https://nodejs.org/dist/v$version/$filename" "$CALLS"
  if grep -q '^corepack ' "$CALLS"; then cat "$CALLS"; exit 1; fi
  test ! -e "$runtime"
  test ! -e "$AHV_HOME/src"
  expect_no_stage
  echo 'PASS: invalid SHA leaves no runtime, staging, or source tree'
fi

set_checksum "$sha"
if [ "$case_name" = all ] || [ "$case_name" = compatible ]; then
  : > "$CALLS"
  mkdir "$scratch/no-npm"
  for tool in bash cat git git-upload-pack python3 uname mkdir mktemp sed tr awk grep chmod ln find; do
    ln -s "$(command -v "$tool")" "$scratch/no-npm/$tool"
  done
  for tool in node curl flock tar mv rm; do
    ln -s "$scratch/bin/$tool" "$scratch/no-npm/$tool"
  done
  cat > "$scratch/no-npm/pnpm" <<'SH'
#!/usr/bin/env bash
test "$(command -v node)" = "$EXPECTED_NODE" || exit 1
printf 'pnpm %s\n' "$*" >> "$CALLS"
if [ "$1" = --version ]; then echo 11.28.5; fi
if [ "$1" = run ]; then exit 42; fi
SH
  chmod +x "$scratch/no-npm/pnpm"
  PATH="$scratch/no-npm" COMPATIBLE_PATH_NODE=1 EXPECTED_NODE="$scratch/no-npm/node" run_install
  if grep -q '^download ' "$CALLS"; then
    cat "$CALLS"
    echo 'FAIL: installer downloaded with compatible PATH Node'
    exit 1
  fi
  expect_build 'pnpm run build'
  test ! -e "$runtime"
  echo 'PASS: clean checkout with compatible PATH Node and no npm builds without downloading'
fi

if [ "$case_name" = all ] || [ "$case_name" = timeout ]; then
  : > "$CALLS"
  CURL_TIMEOUT=1 EXPECTED_NODE="$runtime/node" run_install
  grep -F 'Tải Node riêng v' "$scratch/install.log" | grep -F 'thất bại'
  grep -Fx 'locked download' "$CALLS"
  grep -Fx 'locked cleanup' "$CALLS"
  "$REAL_FLOCK" -xn "$node_root/.lock" true
  expect_no_stage
  test ! -e "$runtime"
  : > "$CALLS"
  EXPECTED_NODE="$runtime/node" run_install
  expect_build
  "$REAL_MV" "$node_root/v$version" "$scratch/timeout-runtime"
  echo 'PASS: curl timeout releases the shared lock, removes the stage, and allows retry'
fi

if [ "$case_name" = all ] || [ "$case_name" = no-flock ]; then
  mkdir "$scratch/no-flock"
  for tool in bash cat git git-upload-pack python3 uname mkdir mktemp rm; do
    ln -s "$(command -v "$tool")" "$scratch/no-flock/$tool"
  done
  ln -s "$scratch/bin/node" "$scratch/no-flock/node"
  ln -s "$scratch/bin/curl" "$scratch/no-flock/curl"
  : > "$CALLS"
  PATH="$scratch/no-flock" EXPECTED_NODE="$runtime/node" run_install
  grep -F 'Cần flock' "$scratch/install.log" || { cat "$scratch/install.log"; exit 1; }
  test ! -s "$CALLS"
  test ! -e "$runtime"
  echo 'PASS: installer stops before Node writes if flock is unavailable'
fi

if [ "$case_name" = all ] || [ "$case_name" = existing ]; then
  mkdir -p "$runtime"
  printf 'unusable runtime\n' > "$runtime/node"
  : > "$CALLS"
  EXPECTED_NODE="$runtime/node" run_install
  grep -F 'Node riêng hiện có không dùng được' "$scratch/install.log" || { cat "$scratch/install.log"; exit 1; }
  grep -Fx 'unusable runtime' "$runtime/node"
  if grep -q '^download ' "$CALLS"; then cat "$CALLS"; exit 1; fi
  expect_no_stage
  mv "$node_root/v$version" "$scratch/unusable-runtime"
  echo 'PASS: installer leaves the unusable target version in place'
fi

if [ "$case_name" = all ] || [ "$case_name" = lock ]; then
  mkdir -p "$node_root"
  exec 8>>"$node_root/.lock"
  "$REAL_FLOCK" -x 8
  : > "$CALLS"
  EXPECTED_NODE="$runtime/node" timeout 20 bash "$installer" 8>&- > "$scratch/install.log" 2>&1 &
  contender=$!
  # The fake flock only records arrival, then performs the real flock.
  for ((i = 0; i < 200; i++)); do
    if grep -Eq '^waiting on flock$|^download ' "$CALLS" || ! kill -0 "$contender" 2>/dev/null; then break; fi
    sleep .05
  done
  if ! grep -Fxq 'waiting on flock' "$CALLS" ||
    grep -q '^download ' "$CALLS" || ! kill -0 "$contender" 2>/dev/null ||
    [ "$(find "$node_root" -mindepth 1 -maxdepth 1 -printf '%f\n')" != .lock ]; then
    exec 8>&-
    wait "$contender" || true
    cat "$CALLS" "$scratch/install.log"
    echo 'FAIL: installer did not wait for the shared .lock before staging and download' >&2
    exit 1
  fi
  exec 8>&-
  if wait "$contender"; then exit 1; fi
  expect_build
  test -x "$runtime/node"
  for step in download extract shim publish cleanup; do
    grep -Fx "locked $step" "$CALLS"
  done
  expect_no_stage
  "$REAL_MV" "$node_root/v$version" "$scratch/lock-runtime"
  echo 'PASS: installer waits on the shared .lock before staging and download, and releases it before pnpm'
fi

if [ "$case_name" = all ] || [ "$case_name" = concurrent ]; then
  : > "$CALLS"
  runners=()
  for name in one two; do
    AHV_HOME="$scratch/$name" AHV_BIN="$scratch/$name/link" EXPECTED_NODE="$runtime/node" CONCURRENT_INSTALL=1 \
      timeout 30 bash "$installer" > "$scratch/concurrent-$name.log" 2>&1 &
    runners+=("$!")
  done
  for pid in "${runners[@]}"; do if wait "$pid"; then exit 1; fi; done
  for name in one two; do
    grep -F 'build fail' "$scratch/concurrent-$name.log"
    test -z "$(find "$scratch/$name/.releases" -mindepth 1 -maxdepth 1 -print -quit)"
  done
  test "$(grep -c '^download ' "$CALLS")" = 1
  test "$(grep -c '^locked publish$' "$CALLS")" = 1
  test -x "$runtime/node"
  expect_no_stage
  "$REAL_MV" "$node_root/v$version" "$scratch/concurrent-runtime"
  echo 'PASS: simultaneous installers with separate CLI roots provision one runtime per shared HOME'
fi

if [ "$case_name" = all ] || [ "$case_name" = source ] || [ "$case_name" = retention ]; then
  old="$node_root/v0.0.1"
  mkdir -p "$old/bin"
  printf 'old runtime\n' > "$old/bin/node"
  chmod +x "$old/bin/node"
  touch -t 200001010000 "$old/bin/node" "$old/bin" "$old"
  stat -c '%i %a %Y %n' "$old" "$old/bin" "$old/bin/node" > "$scratch/old.stat"
  : > "$CALLS"
  mirror=https://invalid.example.invalid/dist
  NODE_MIRROR="$mirror" NODEJS_ORG_MIRROR="$mirror" NODE_DIST_BASE="$mirror" AHV_NODE_DIST_BASE="$mirror" \
    AHV_NODE_MIRROR="$mirror" AHV_NODE_URL="$mirror" AHV_NODE_ARCHIVE="$scratch/injected.tar.xz" \
    EXPECTED_NODE="$runtime/node" run_install
  expect_build
  if [ "$case_name" != retention ]; then
    grep -Fx 'curl first argument -q' "$CALLS" || { cat "$CALLS"; exit 1; }
    grep -Fx "download https://nodejs.org/dist/v$version/$filename" "$CALLS" || { cat "$CALLS"; exit 1; }
    echo 'PASS: installer curl ignores caller download overrides and curl configuration'
  fi
  test -x "$runtime/node"
  if [ "$case_name" != source ]; then
    if [ ! -f "$old/bin/node" ]; then echo 'FAIL: old runtime disappeared'; exit 1; fi
    grep -Fx 'old runtime' "$old/bin/node"
    stat -c '%i %a %Y %n' "$old" "$old/bin" "$old/bin/node" > "$scratch/old.after"
    cmp "$scratch/old.stat" "$scratch/old.after"
    echo 'PASS: installing a different runtime preserves an old v* directory'
  fi
  expect_no_stage
fi
