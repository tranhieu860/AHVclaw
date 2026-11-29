# Sourced by trial.sh on the trusted runner.
prefix='/verify/cli home'
src="$prefix/src"
archive="/out/ahv-cli-$TAG-$PLATFORM.tar.zst"
short_sha="${SOURCE_SHA:0:10}"

capture() {
  local label=$1 rc=0 stdout="$evidence/$1.stdout" stderr="$evidence/$1.stderr"
  shift
  "$@" > "$stdout" 2> "$stderr" || rc=$?
  printf '%s\n' "$rc" > "$evidence/$label.exit"
  # Keep the original streams private. Escape workflow command markers in the console copy.
  LC_ALL=C sed 's/::/%3A%3A/g; s/##\[/%23%23[/g; s/\r/%0D/g' "$stdout" "$stderr"
  python3 "$verify" probe-result "$label" "$rc" "$stdout" | tee -a "$evidence/results.tsv"
  return "$rc"
}

probe() {
  local label=$1 seconds=$2
  shift 2
  capture "$label" offline timeout --kill-after=10s "$seconds" "$@"
}

if [[ $mode == smoke ]]; then
  probe ABI 30 bash -ec '
    test "$(uname -sm)" = "Linux $MACHINE"
    test "$(getconf GNU_LIBC_VERSION)" = "glibc $GLIBC"
    node -e "const a = require(\"node:assert/strict\"); a.equal(process.arch,process.env.NODE_ARCH); a.equal(process.versions.modules,\"127\"); a.equal(process.version,process.env.AHV_SMOKE_NODE); a.equal(process.report.getReport().header.glibcVersionRuntime,process.env.GLIBC)"
  '
  probe isolated 30 python3 /checks/isolation.py "$uid" "$gid"
else
  test "$mode" = prepare
  offline python3 /checks/isolation.py "$uid" "$gid"
fi
probe tar-shims 300 bash -o pipefail -c 'zstd -dc -- "$1" | python3 /checks/verify.py tar-shims' bash "$archive"
probe extract 300 bash -eoc pipefail '
  zstd -dc -- "$1" | tar --no-same-owner --same-permissions -xf - -C "$AHV_HOME"
  test ! -e "$SRC/.git"
' bash "$archive"
probe stamp 30 python3 /checks/verify.py stamp "$src"
probe catalog-fixture-input 30 python3 /checks/verify.py helper "$src"
probe tracked-tree 300 python3 /checks/verify.py verify-tree "$src" /tracked.json

# Run the launcher portion of the packaged installer against a clean prefix
# with spaces, as the prebuilt install does after extracting the archive.
probe launcher-install 30 bash -ec '
  sed -n '"'"'/^mkdir -p "\$AHV_BIN"/,/^log "OK Symlink/p'"'"' "$SRC/scripts/prod/install.sh" > /tmp/launcher-fragment.sh
  log() { printf "%s\n" "$*"; }
  fail() { printf "%s\n" "$*" >&2; exit 1; }
  export -f log fail
  bash -eu /tmp/launcher-fragment.sh
  test -L "$AHV_BIN/ahv"
  test "$(readlink -f "$AHV_BIN/ahv")" = "$AHV_HOME/bin/ahv"
'
probe launcher 30 '/verify/linked bin/ahv' --version
probe wrapper 30 "$prefix/bin/ahv" --version
capture version timeout --kill-after=10s 30 bash -ec '
  for label in launcher wrapper; do
    grep -hFx -- "$1" "$2/$label.stdout" "$2/$label.stderr"
  done
' bash "ahv $TAG (commit $short_sha, dsh 0.2.1-rc.3)" "$evidence"

# The shipped relocation case expects mode 751 after default GNU tar extraction.
probe relocation 150 bash -ec '
  umask 022
  # manylinux GNU tar lacks --zstd, so adapt the pinned test extraction here.
  tar() {
    if [[ ${1-} == --zstd && ${2-} == -xf ]]; then
      local archive=$3
      shift 3
      (
        set -o pipefail
        zstd -dc -- "$archive" | command tar -xf - "$@"
      )
    else
      command tar "$@"
    fi
  }
  export -f tar
  bash "$1"
  echo "relocation shim mode 0751 and relative paths verified"
' bash "$src/scripts/prod/tests/test-build-prebuilt-relocation.sh"
if [[ $mode == prepare ]]; then return 0; fi
pins=$(python3 "$verify" pins)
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
probe native-elf 30 bash -ec '
  header=$(readelf -h "$1")
  printf "%s\n" "$header"
  grep -E "Machine:[[:space:]]+$2$" <<< "$header"
' bash "$src/native/system/packages/$PLATFORM/bin/glibc/system.node" "$elf"
probe native 60 node /checks/installed.mjs native "$src"
probe keep-session 300 bash -eoc pipefail '
  printf "%s  %s\n" 25544d6b895bff7575c5605c9ec6e3f00676ca168fffeac89fd105fb8c6bceee "$1" | sha256sum -c -
  exec node "$1" "$2"
' bash "$src/scripts/prod/tests/test-subscriptions-keep-session.mjs" "$src"
probe no-telemetry 150 bash "$src/scripts/prod/tests/test-no-telemetry.sh" "$src" --strict
probe playwright 150 bash "$src/scripts/prod/tests/test-browser-playwright.sh" "$src" --strict
# The archived suite uses its legacy mock. The usage RPC below owns the
# loadCodeAssist request assertions independently of that mock.
probe selection-suite 900 node --test "$src/scripts/prod/tests/test-antigravity-model-selection-cli.mjs"
probe load-code-assist 120 node /checks/load.mjs "$src"
probe catalog-list-show-run 600 node /checks/catalog.mjs catalog "$src" '/verify/linked bin/ahv'
probe open-resume 600 node /checks/catalog.mjs resume "$src" '/verify/linked bin/ahv'
