#!/usr/bin/env bash
set -euo pipefail
umask 077
here=$(cd "$(dirname "$0")" && pwd -P)
verify="$here/verify.py"
mode=${1:?validate, build, pack, prepare, or smoke}
python3 "$verify" validate "${TAG:?}" "${SOURCE_SHA:?}" "${SOURCE_TREE:?}"
if [[ $mode == validate ]]; then exit 0; fi

case "${PLATFORM:?}" in
  linux-x64) arch=X64 machine=x86_64 node_arch=x64 glibc=2.28 ;;
  linux-arm64) arch=ARM64 machine=aarch64 node_arch=arm64 glibc=2.39 ;;
  *) exit 64 ;;
esac
checkout="${GITHUB_WORKSPACE:?}/source"
work="${RUNNER_TEMP:?}/prebuilt-$PLATFORM-trial"
out="$work/out"
src="$work/install/src"
node_version=v${NODE_VERSION:?}

pack() {
  python3 "$verify" source "$src" clone
  python3 "$verify" verify-tree "$src" "$work/smoke/tracked.json"
  python3 "$verify" packager "$src"
  if [[ "$(git -C "$src" rev-parse "refs/tags/$TAG^{commit}")" != "$SOURCE_SHA" ]]; then
    echo 'installer clone tag mismatch' >&2
    return 1
  fi
  AHV_BUILD_GLIBC="$glibc" AHV_PREBUILT_REQUIRE_GLIBC="$glibc" \
    bash "$src/scripts/prod/build-prebuilt.sh" "$TAG" "$out" "$src"
  mv -- "$out/$TAG.json" "$out/$TAG-$PLATFORM.json"
  rm -- "$out/manifest.json"
  python3 "$verify" package "$out" "$PLATFORM"
}

case "$mode" in
  build)
    python3 "$verify" source "$checkout" checkout
    python3 "$verify" packager "$checkout"
    df -Pk "$RUNNER_TEMP"
    test "${RUNNER_ARCH:?}" = "$arch"
    test "$(uname -sm)" = "Linux $machine"
    test "$(getconf GNU_LIBC_VERSION)" = "glibc $glibc"
    test "$(node --version)" = "$node_version"
    if [[ $arch == ARM64 ]]; then
      . /etc/os-release
      test "$ID/$VERSION_ID" = ubuntu/24.04
      grep -Eq '^CPU implementer[[:space:]]*:' /proc/cpuinfo
    fi
    node -e 'const a = require("node:assert/strict"); a.equal(process.arch, process.argv[1]); a.equal(process.versions.modules, "127"); a.equal(process.report.getReport().header.glibcVersionRuntime, process.argv[2])' "$node_arch" "$glibc"
    bwrap --unshare-user --unshare-net --ro-bind / / --die-with-parent -- /usr/bin/true
    python3 --version
    gcc -dumpfullversion

    mkdir "$work"
    mkdir "$out" "$work/build-home" "$work/smoke"
    python3 "$verify" record-tree "$checkout" "$work/smoke/tracked.json"
    git -C "$checkout" -c user.name='GitHub Actions' -c user.email='actions@github.com' \
      tag --annotate --no-sign "$TAG" "$SOURCE_SHA" -m 'Linux prebuilt trial'
    git -C "$checkout" -c core.abbrev=10 describe --tags --always --dirty > "$work/checkout-stamp"
    git -C "$checkout" -c core.abbrev=10 rev-parse --short HEAD >> "$work/checkout-stamp"
    printf '%s\n' "$TAG" "${SOURCE_SHA:0:10}" | cmp - "$work/checkout-stamp"
    export HOME="$work/build-home" DSH_HOME="$work/build-home/.dsh"
    export COREPACK_HOME="$work/corepack"
    (cd "$checkout" && test "$(pnpm --version)" = 11.28.5)
    AHV_HOME="$work/install" AHV_BIN="$work/install/bin-link" \
      AHV_REPO_URL="file://$checkout" AHV_BRANCH="$TAG" AHV_CLI_VERSION="$TAG" NO_COLOR=1 \
      GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.abbrev GIT_CONFIG_VALUE_0=10 \
      PNPM_CONFIG_FROZEN_LOCKFILE=true PNPM_CONFIG_MINIMUM_RELEASE_AGE=0 PNPM_CONFIG_PACKAGE_IMPORT_METHOD=copy \
      bash "$checkout/scripts/prod/install.sh"
    cmp "$work/checkout-stamp" "$src/AHV_VERSION"
    cmp "$checkout/pnpm-lock.yaml" "$src/node_modules/.pnpm/lock.yaml"
    pack
    ;;
  pack)
    pack
    ;;
  smoke|prepare)
    python3 "$verify" package "$out" "$PLATFORM"
    node_bin=$(realpath "$(command -v node)")
    python_path=$(dirname "$(command -v python3)")
    lib64=()
    if [[ -L /lib64 ]]; then lib64=(--symlink usr/lib64 /lib64); fi
    bwrap --die-with-parent --unshare-user --unshare-pid --unshare-uts --unshare-ipc --unshare-net \
      --clearenv --tmpfs / --ro-bind /usr /usr \
      --ro-bind-try /opt/python /opt/python --ro-bind-try /opt/_internal /opt/_internal \
      --symlink usr/bin /bin --symlink usr/sbin /sbin --symlink usr/lib /lib "${lib64[@]}" \
      --ro-bind /etc/passwd /etc/passwd --ro-bind /etc/group /etc/group \
      --ro-bind-try /etc/alternatives /etc/alternatives --proc /proc --dev /dev \
      --dir /tmp --dir /home --bind "$work/smoke" /verify --ro-bind "$out" /out \
      --ro-bind "$here" /checks --ro-bind "$node_bin" /runtime/bin/node \
      --setenv PATH "/runtime/bin:$python_path:/usr/sbin:/usr/bin:/bin" --setenv LANG C.UTF-8 \
      --setenv TAG "$TAG" --setenv SOURCE_SHA "$SOURCE_SHA" --setenv AHV_SMOKE_NODE "$node_version" \
      --setenv PLATFORM "$PLATFORM" --setenv GLIBC "$glibc" --setenv NODE_ARCH "$node_arch" \
      --setenv MACHINE "$machine" --chdir /tmp /bin/bash /checks/smoke.sh "$mode"
    if [[ $mode == prepare ]]; then exit 0; fi
    cp -- "$work/smoke/results.tsv" "$out/results.tsv"
    python3 "$verify" receipt "$out" "$PLATFORM" "${GITHUB_SHA:?}" "${GITHUB_RUN_ID:?}" "${GITHUB_RUN_ATTEMPT:?}" \
      > "$work/verified.json"
    mv -- "$work/verified.json" "$out/verified.json"
    python3 "$verify" download "$out" "$PLATFORM" "$GITHUB_SHA" "$GITHUB_RUN_ID" "$GITHUB_RUN_ATTEMPT"
    ;;
  *) exit 64 ;;
esac
