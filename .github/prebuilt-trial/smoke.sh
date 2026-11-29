#!/usr/bin/env bash
set -euo pipefail
umask 077
export HOME=/verify/home DSH_HOME=/verify/home/.dsh DSH_TELEMETRY_DISABLED=1 NO_COLOR=1
prefix='/verify/cli home'
src="$prefix/src"
archive="/out/ahv-cli-${TAG:?}-${PLATFORM:?}.tar.zst"
short_sha="${SOURCE_SHA:0:10}"
mkdir "$HOME" "$prefix" /verify/probes

probe() {
  local label=$1 seconds=$2 rc=0
  shift 2
  timeout --kill-after=10s "$seconds" "$@" > "/verify/probes/$label.log" 2>&1 || rc=$?
  cat "/verify/probes/$label.log"
  python3 /checks/verify.py probe-result "$label" "$rc" "/verify/probes/$label.log" \
    | tee -a /verify/results.tsv
  return "$rc"
}

if [[ ${1:-} != prepare ]]; then
  probe ABI 30 bash -ec '
    test "$(uname -sm)" = "Linux $MACHINE"
    test "$(getconf GNU_LIBC_VERSION)" = "glibc $GLIBC"
    node -e "const a = require(\"node:assert/strict\"); a.equal(process.arch,process.env.NODE_ARCH); a.equal(process.versions.modules,\"127\"); a.equal(process.version,process.env.AHV_SMOKE_NODE); a.equal(process.report.getReport().header.glibcVersionRuntime,process.env.GLIBC)"
  '
  probe isolated 30 bash -ec '
    test "$(ip -o link show | wc -l)" = 1
    ip -o link show lo
    test -z "$(ip route show)"
    test -z "$(ls -A /home)"
    test -z "${SSH_AUTH_SOCK:-}${AHV_API_KEY:-}${NODE_PATH:-}${GITHUB_WORKSPACE:-}"
  '
fi
probe tar-shims 300 bash -o pipefail -c 'zstd -dc -- "$1" | python3 /checks/verify.py tar-shims' bash "$archive"
probe extract 300 bash -o pipefail -c 'zstd -dc -- "$1" | tar --no-same-owner --same-permissions -xf - -C "$2"' bash "$archive" "$prefix"
test ! -e "$src/.git"
probe stamp 30 python3 /checks/verify.py stamp "$src"
probe catalog-fixture-input 30 python3 /checks/verify.py helper "$src"
probe tracked-tree 300 python3 /checks/verify.py verify-tree "$src" /verify/tracked.json

# Run the launcher portion of the packaged installer against a clean prefix
# with spaces, as the prebuilt install does after extracting the archive.
export SRC="$src" AHV_HOME="$prefix" AHV_BIN='/verify/linked bin'
sed -n '/^mkdir -p "\$AHV_BIN"/,/^log "OK Symlink/p' "$src/scripts/prod/install.sh" > /verify/launcher-fragment.sh
log() { printf '%s\n' "$*"; }
fail() { printf '%s\n' "$*" >&2; exit 1; }
export -f log fail
probe launcher-install 30 bash -ec '
  bash -eu /verify/launcher-fragment.sh
  test -L "$AHV_BIN/ahv"
  test "$(readlink -f "$AHV_BIN/ahv")" = "$AHV_HOME/bin/ahv"
'
for launcher in launcher wrapper; do
  bin="$AHV_BIN/ahv"
  if [[ $launcher = wrapper ]]; then bin="$AHV_HOME/bin/ahv"; fi
  probe "$launcher" 30 "$bin" --version
done
probe version 30 bash -ec '
  expected="ahv $1 (commit $2, dsh $3)"
  for log in /verify/probes/{launcher,wrapper}.log; do grep -Fx -- "$expected" "$log"; done
' bash "$TAG" "$short_sha" 0.2.1-rc.3

# The shipped relocation case expects mode 751 after default GNU tar extraction.
probe relocation 150 bash -ec '
  umask 022
  bash "$1"
  echo "relocation shim mode 0751 and relative paths verified"
' bash "$src/scripts/prod/tests/test-build-prebuilt-relocation.sh"
if [[ ${1:-} == prepare ]]; then exit 0; fi
pins=$(python3 /checks/verify.py pins)
probe lock-pins-client 120 node /checks/installed.mjs pins "$src" "$pins"
probe shim-inodes 150 python3 /checks/verify.py shims "$src"
probe shim-root 30 "$src/node_modules/.bin/tsx" --version
probe shim-nested 30 env NODE_OPTIONS=--require=/checks/shim.cjs "AHV_SMOKE_SRC=$src" \
  "$src/apps/cli/node_modules/.bin/cordis"
probe shim-bin 120 "$src/node_modules/.bin/tsx" "$src/apps/cli/src/bin.ts" --version
case "$PLATFORM" in
  linux-x64) elf='Advanced Micro Devices X86-64' ;;
  linux-arm64) elf=AArch64 ;;
  *) exit 64 ;;
esac
probe native-elf 30 bash -eoc pipefail 'readelf -h "$1" | tee /dev/stderr | grep -E "Machine:[[:space:]]+$2$"' \
  bash "$src/native/system/packages/$PLATFORM/bin/glibc/system.node" "$elf"
probe native 60 node /checks/installed.mjs native "$src"
probe keep-session 300 bash -eoc pipefail '
  printf "%s  %s\n" 25544d6b895bff7575c5605c9ec6e3f00676ca168fffeac89fd105fb8c6bceee "$1" | sha256sum -c -
  node "$1" "$2" | tee /verify/keep-session.log
  grep -Fxq "83 passed, 0 failed" /verify/keep-session.log
' bash "$src/scripts/prod/tests/test-subscriptions-keep-session.mjs" "$src"
probe no-telemetry 150 bash "$src/scripts/prod/tests/test-no-telemetry.sh" "$src" --strict
probe playwright 150 bash "$src/scripts/prod/tests/test-browser-playwright.sh" "$src" --strict
# The archived suite uses its legacy mock. The usage RPC below owns the
# loadCodeAssist request assertions independently of that mock.
probe selection-suite 900 node --test "$src/scripts/prod/tests/test-antigravity-model-selection-cli.mjs"
probe load-code-assist 120 node /checks/load.mjs "$src"
probe catalog-list-show-run 600 node /checks/catalog.mjs catalog "$src" "$AHV_BIN/ahv"
probe open-resume 600 node /checks/catalog.mjs resume "$src" "$AHV_BIN/ahv"
