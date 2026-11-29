#!/usr/bin/env bash
set -euo pipefail
umask 077
here=$(cd "$(dirname "$0")" && pwd -P)
verify="$here/verify.py"
mode=${1:?validate, toolchain, build, build-in-container, pack, prepare, or smoke}
python3 "$verify" validate "${TAG:?}" "${SOURCE_SHA:?}" "${SOURCE_TREE:?}"
if [[ $mode == validate ]]; then exit 0; fi

case "${PLATFORM:?}" in
  linux-x64) arch=X64 machine=x86_64 node_arch=x64 glibc=2.28 base=quay.io/pypa/manylinux_2_28_x86_64 ;;
  linux-arm64) arch=ARM64 machine=aarch64 node_arch=arm64 glibc=2.39 base=ubuntu:24.04 ;;
  *) exit 64 ;;
esac
work="${RUNNER_TEMP:?}/prebuilt-$PLATFORM-trial"
if [[ $mode == build-in-container ]]; then work=/trial; fi
out="$work/out"
src="$work/install/src"
node_version=v${NODE_VERSION:?}
image="ahv-prebuilt-trial:$PLATFORM"

container=(
  --rm --pull=never --cap-drop=ALL --security-opt=no-new-privileges
  --user "$(id -u):$(id -g)" --workdir /tmp
  --mount "type=bind,src=$here,dst=/checks,readonly"
)

offline() {
  docker run "${container[@]}" --network none --read-only --tmpfs /tmp:rw,exec,nosuid,nodev,mode=1777 \
    --mount "type=bind,src=$out,dst=/out,readonly" \
    --mount "type=bind,src=$work/tracked.json,dst=/tracked.json,readonly" \
    --mount "type=bind,src=$work/smoke,dst=/verify" \
    --entrypoint /usr/bin/env "$image" -i \
    PATH=/opt/node/bin:/opt/python/cp312-cp312/bin:/usr/sbin:/usr/bin:/sbin:/bin LANG=C.UTF-8 SHELL=/bin/bash \
    TAG="$TAG" SOURCE_SHA="$SOURCE_SHA" AHV_SMOKE_NODE="$node_version" \
    PLATFORM="$PLATFORM" GLIBC="$glibc" NODE_ARCH="$node_arch" MACHINE="$machine" \
    /bin/bash /checks/smoke.sh "$1"
}

pack() {
  python3 "$verify" source "$src" clone
  python3 "$verify" verify-tree "$src" "$work/tracked.json"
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
  toolchain)
    test "${RUNNER_ARCH:?}" = "$arch"
    test "$(uname -sm)" = "Linux $machine"
    docker build --build-arg BASE="$base" --build-arg NODE_VERSION="$NODE_VERSION" -t "$image" - < "$here/Dockerfile"
    ;;
  build)
    df -Pk "$RUNNER_TEMP"
    mkdir "$work"
    mkdir "$out" "$work/build-home" "$work/smoke"
    # Exercise the same offline container before the connected installer runs.
    touch "$work/tracked.json"
    offline isolation
    docker run "${container[@]}" \
      --mount "type=bind,src=${GITHUB_WORKSPACE:?}/source,dst=/checkout/source" \
      --mount "type=bind,src=$work,dst=/trial" \
      --env TAG --env PLATFORM --env SOURCE_SHA --env SOURCE_TREE --env NODE_VERSION \
      --env RUNNER_ARCH --env RUNNER_TEMP=/trial --env DSH_TELEMETRY_DISABLED=1 \
      --entrypoint /bin/bash "$image" /checks/trial.sh build-in-container
    ;;
  build-in-container)
    checkout=/checkout/source
    python3 "$verify" source "$checkout" checkout
    python3 "$verify" packager "$checkout"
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
    python3 --version
    gcc -dumpfullversion

    python3 "$verify" record-tree "$checkout" "$work/tracked.json"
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
    [[ -d "$out" && ! -L "$out" ]]
    [[ -d "$work/smoke" && ! -L "$work/smoke" ]]
    [[ -f "$work/tracked.json" && ! -L "$work/tracked.json" ]]
    python3 "$verify" package "$out" "$PLATFORM"
    offline "$mode"
    if [[ $mode == prepare ]]; then exit 0; fi
    [[ -f "$work/smoke/results.tsv" && ! -L "$work/smoke/results.tsv" ]]
    cp -- "$work/smoke/results.tsv" "$out/results.tsv"
    python3 "$verify" receipt "$out" "$PLATFORM" "${GITHUB_SHA:?}" "${GITHUB_RUN_ID:?}" "${GITHUB_RUN_ATTEMPT:?}" \
      > "$work/verified.json"
    mv -- "$work/verified.json" "$out/verified.json"
    python3 "$verify" download "$out" "$PLATFORM" "$GITHUB_SHA" "$GITHUB_RUN_ID" "$GITHUB_RUN_ATTEMPT"
    ;;
  *) exit 64 ;;
esac
