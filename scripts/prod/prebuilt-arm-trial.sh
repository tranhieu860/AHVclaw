#!/usr/bin/env bash
set -euo pipefail
umask 077
here=$(cd "$(dirname "$0")" && pwd -P)
verify="$here/prebuilt-arm-verify.py"
python3 "$verify" validate "${TAG:?}" "${SOURCE_SHA:?}" "${SOURCE_TREE:?}"
mode=${1:?validate, source, build, or smoke}
if [[ $mode = validate ]]; then
  exit 0
fi

source_checkout="${GITHUB_WORKSPACE:?}/source"
python3 "$verify" source "$source_checkout" "$SOURCE_SHA" "$SOURCE_TREE"
if [[ $mode = source ]]; then
  exit 0
fi

work="${RUNNER_TEMP:?}/prebuilt-arm-trial"
out="$work/out"
node_version=$(node --version)
case "$mode" in
  build)
    # shellcheck disable=SC1091
    . /etc/os-release
    test "$ID/$VERSION_ID" = ubuntu/24.04
    test "${RUNNER_ARCH:?}" = ARM64
    test "$(uname -sm)" = 'Linux aarch64'
    test "$(getconf GNU_LIBC_VERSION)" = 'glibc 2.39'
    test "$node_version" = "v${NODE_VERSION:?}"
    node -e 'const a = require("node:assert/strict"); a.equal(process.arch, "arm64"); a.equal(process.versions.modules, "127"); a.equal(process.report.getReport().header.glibcVersionRuntime, "2.39")'
    grep -Eq '^CPU implementer[[:space:]]*:' /proc/cpuinfo
    bwrap --unshare-user --unshare-net --ro-bind / / --die-with-parent -- /usr/bin/true

    mkdir "$work"
    mkdir "$out" "$work/build-home" "$work/smoke"
    python3 "$verify" record-tree "$source_checkout" "$work/smoke/tracked.json"
    printf 'OS=%s runner_arch=%s node=%s libc=%s\n' "$PRETTY_NAME" "$RUNNER_ARCH" "$node_version" "$(getconf GNU_LIBC_VERSION)"
    python3 --version
    gcc -dumpfullversion
    df -h "$work"

    # The installer clones a named version. This tag is confined to the local
    # checkout on this runner and has no remote counterpart.
    git -C "$source_checkout" -c user.name='GitHub Actions' -c user.email='actions@github.com' \
      tag --annotate --no-sign "$TAG" "$SOURCE_SHA" -m 'ARM prebuilt trial'
    export HOME="$work/build-home" DSH_HOME="$work/build-home/.dsh"
    export COREPACK_HOME="$work/corepack"
    (cd "$source_checkout" && test "$(pnpm --version)" = 11.28.5)
    export AHV_HOME="$work/install" AHV_BIN="$work/install/bin-link"
    AHV_REPO_URL="file://$source_checkout" AHV_BRANCH="$TAG" AHV_CLI_VERSION="$TAG" NO_COLOR=1 \
      GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.abbrev GIT_CONFIG_VALUE_0=10 \
      PNPM_CONFIG_FROZEN_LOCKFILE=true PNPM_CONFIG_MINIMUM_RELEASE_AGE=0 PNPM_CONFIG_PACKAGE_IMPORT_METHOD=copy \
      bash "$source_checkout/scripts/prod/install.sh"
    src="$AHV_HOME/src"
    test "$(git -C "$src" rev-parse HEAD^{commit})" = "$SOURCE_SHA"
    test "$(git -C "$src" rev-parse HEAD^{tree})" = "$SOURCE_TREE"
    printf '%s\n' "$TAG" "${SOURCE_SHA:0:10}" | cmp - "$src/AHV_VERSION"
    cmp "$source_checkout/pnpm-lock.yaml" "$src/node_modules/.pnpm/lock.yaml"

    AHV_PREBUILT_REQUIRE_GLIBC=2.39 bash "$source_checkout/scripts/prod/build-prebuilt.sh" "$TAG" "$out" "$src"
    mv -- "$out/$TAG.json" "$out/$TAG-linux-arm64.json"
    rm -- "$out/manifest.json"
    python3 "$verify" package "$out" "$node_version"
    ;;
  smoke)
    # Use the half of the checkout that contains the reviewed CI checks.
    # The source checkout, install tree, package store and network are absent.
    node_bin=$(realpath "$(command -v node)")
    bwrap --die-with-parent --unshare-user --unshare-pid --unshare-uts --unshare-ipc --unshare-net \
      --clearenv --tmpfs / --ro-bind /usr /usr --symlink usr/bin /bin --symlink usr/sbin /sbin --symlink usr/lib /lib \
      --ro-bind /etc/passwd /etc/passwd --ro-bind /etc/group /etc/group --proc /proc --dev /dev \
      --dir /tmp --dir /home --bind "$work/smoke" /verify --ro-bind "$out" /out \
      --ro-bind "$here" /checks --ro-bind "$node_bin" /runtime/bin/node \
      --setenv PATH /runtime/bin:/usr/sbin:/usr/bin:/bin --setenv LANG C.UTF-8 \
      --setenv TAG "$TAG" --setenv SOURCE_SHA "$SOURCE_SHA" --setenv AHV_SMOKE_NODE "$node_version" \
      --chdir /tmp /bin/bash /checks/tests/prebuilt-arm-smoke.sh
    cp -- "$work/smoke/results.tsv" "$out/results.tsv"
    python3 "$verify" receipt "$out" "$node_version" "${GITHUB_SHA:?}" "${GITHUB_RUN_ID:?}" "${GITHUB_RUN_ATTEMPT:?}" \
      > "$work/arm-verified.json"
    mv -- "$work/arm-verified.json" "$out/arm-verified.json"
    ;;
  *) exit 64 ;;
esac
