#!/usr/bin/env bash
set -euo pipefail
umask 077
here=$(cd "$(dirname "$0")" && pwd -P)
verify="$here/verify.py"
mode=${1:?validate, toolchain, build, build-in-container, verify-install-in-container, pack-in-container, prepare, or smoke}
python3 "$verify" validate "${TAG:?}" "${SOURCE_SHA:?}" "${SOURCE_TREE:?}"
if [[ $mode == validate ]]; then exit 0; fi

case "${PLATFORM:?}" in
  linux-x64) arch=X64 machine=x86_64 node_arch=x64 glibc=2.28 base=quay.io/pypa/manylinux_2_28_x86_64 ;;
  linux-arm64) arch=ARM64 machine=aarch64 node_arch=arm64 glibc=2.39 base=ubuntu:24.04 ;;
  *) exit 64 ;;
esac
case "$mode" in
  build-in-container|verify-install-in-container|pack-in-container) work=/trial; out=/out ;;
  *) work="${RUNNER_TEMP:?}/prebuilt-$PLATFORM-trial"; out="$work/out"; packed="$work/packed" ;;
esac
checkout=/checkout/source
src="$work/install/src"
export GIT_OPTIONAL_LOCKS=0 GIT_NO_REPLACE_OBJECTS=1
node_version=v${NODE_VERSION:?}
image="ahv-prebuilt-trial:$PLATFORM"

uid=$(id -u) gid=$(id -g)
container=(
  --rm --pull=never --cap-drop=ALL --security-opt=no-new-privileges
  --user "$uid:$gid" --workdir /tmp
  --mount "type=bind,src=$here,dst=/checks,readonly,bind-recursive=disabled"
)

readonly_root=(--read-only --tmpfs /tmp:rw,exec,nosuid,nodev,mode=1777)

# Only worker state is writable or shared across offline containers. The
# runner owns probe logs, exit statuses and the TSV outside all mounts.
offline() {
  docker run "${container[@]}" --network none "${readonly_root[@]}" \
    --mount "type=bind,src=$packed,dst=/out,readonly,bind-recursive=disabled" \
    --mount "type=bind,src=$work/tracked.json,dst=/tracked.json,readonly,bind-recursive=disabled" \
    --mount "type=bind,src=$scratch,dst=/verify,bind-recursive=disabled" \
    --entrypoint /usr/bin/env "$image" -i \
    PATH=/opt/node/bin:/opt/python/cp312-cp312/bin:/usr/sbin:/usr/bin:/sbin:/bin LANG=C.UTF-8 SHELL=/bin/bash \
    HOME=/verify/home DSH_HOME=/verify/home/.dsh TMPDIR=/tmp DSH_TELEMETRY_DISABLED=1 NO_COLOR=1 \
    AHV_HOME='/verify/cli home' AHV_BIN='/verify/linked bin' SRC='/verify/cli home/src' \
    TAG="$TAG" SOURCE_SHA="$SOURCE_SHA" AHV_SMOKE_NODE="$node_version" \
    PLATFORM="$PLATFORM" GLIBC="$glibc" NODE_ARCH="$node_arch" MACHINE="$machine" \
    /bin/bash -c 'umask 077; exec "$@"' bash "$@"
}

worker_dirs() {
  mkdir "$scratch/home" "$scratch/cli home"
}

remove_worker() {
  # Extraction preserves modes. Make worker directories traversable before removal.
  find -P "$scratch" -type d ! -perm -u=rwx -exec chmod u+rwx -- {} \;
  rm -rf -- "$scratch"
}

preflight() (
  scratch=$(mktemp -d "$work/.scratch.XXXXXXXX")
  trap 'rm -rf -- "$scratch"' EXIT
  worker_dirs
  offline python3 /checks/isolation.py "$uid" "$gid"
)

finalize() (
  stage=$(mktemp -d "$work/.handoff.XXXXXXXX")
  trap 'rm -rf -- "$stage"' EXIT
  python3 "$verify" assemble "$packed" "$evidence/results.tsv" "$stage" "$PLATFORM" \
    "${GITHUB_SHA:?}" "${GITHUB_RUN_ID:?}" "${GITHUB_RUN_ATTEMPT:?}"
  # Stage and destination are siblings. Never replace an existing handoff.
  mv -nT -- "$stage" "$out"
  if [[ -e "$stage" ]]; then
    echo 'Linux trial upload directory already exists' >&2
    return 1
  fi
  trap - EXIT
)

private_git() {
  local repo=$1 path
  [[ "$(realpath -e "$repo/.git/objects/info")" == "$repo/.git/objects/info" ]] || return 1
  for path in commondir objects/info/alternates objects/info/http-alternates; do
    [[ ! -e "$repo/.git/$path" && ! -L "$repo/.git/$path" ]] || return 1
  done
}

verify_install() {
  export GIT_ALLOW_PROTOCOL= GIT_NO_LAZY_FETCH=1
  [[ "$(realpath -e "$src")" == "$src" ]]
  private_git "$src"
  python3 "$verify" source "$src" clone
  python3 "$verify" verify-tree "$src" /tracked.json
  python3 "$verify" packager "$checkout"
  cmp "$checkout/pnpm-lock.yaml" "$src/node_modules/.pnpm/lock.yaml"
  git -C "$src" rev-parse --verify "refs/tags/$TAG^{tag}" >/dev/null
  if [[ "$(git -C "$src" rev-parse "refs/tags/$TAG^{commit}")" != "$SOURCE_SHA" ]]; then
    echo 'installer clone tag mismatch' >&2
    return 1
  fi
}

pack() {
  AHV_BUILD_GLIBC="$glibc" AHV_PREBUILT_REQUIRE_GLIBC="$glibc" \
    bash "$checkout/scripts/prod/build-prebuilt.sh" "$TAG" "$out" "$src"
  mv -- "$out/$TAG.json" "$out/$TAG-$PLATFORM.json"
  rm -- "$out/manifest.json"
  python3 "$verify" package "$out" "$PLATFORM" --packed
}

case "$mode" in
  toolchain)
    test "${RUNNER_ARCH:?}" = "$arch"
    test "$(uname -sm)" = "Linux $machine"
    docker build --build-arg BASE="$base" --build-arg NODE_VERSION="$NODE_VERSION" -t "$image" - < "$here/Dockerfile"
    ;;
  build)
    df -Pk "$RUNNER_TEMP"
    test "$uid" != 0
    source=$(realpath -e "${GITHUB_WORKSPACE:?}/source")
    work="$(realpath -e "$RUNNER_TEMP")/prebuilt-$PLATFORM-trial"
    packed="$work/packed"
    case "$work/" in "$source/"*|"$here/"*) exit 1 ;; esac
    case "$source/" in "$work/"*) exit 1 ;; esac
    case "$here/" in "$work/"*) exit 1 ;; esac
    mkdir "$work"
    mkdir "$packed" "$work/installer"
    python3 "$verify" source "$source" checkout
    python3 "$verify" packager "$source"
    python3 "$verify" record-tree "$source" "$work/tracked.json"
    sha256sum "$work/tracked.json" > "$work/tracked.sha256"
    cat "$work/tracked.sha256"

    # Exercise the same offline container before the connected installer runs.
    preflight
    build_inputs=(
      --mount "type=bind,src=$source,dst=$checkout,readonly,bind-recursive=disabled"
      --mount "type=bind,src=$work/tracked.json,dst=/tracked.json,readonly"
      --env TAG --env PLATFORM --env SOURCE_SHA --env SOURCE_TREE --env NODE_VERSION
      --env RUNNER_ARCH --env DSH_TELEMETRY_DISABLED=1
    )
    installer_mount="type=bind,src=$work/installer,dst=/trial,bind-recursive=disabled"
    docker run "${container[@]}" "${readonly_root[@]}" "${build_inputs[@]}" \
      --mount "$installer_mount" \
      --entrypoint /bin/bash "$image" /checks/trial.sh build-in-container
    # Validate installer-controlled Git metadata before exposing the output directory.
    docker run "${container[@]}" "${readonly_root[@]}" "${build_inputs[@]}" --network none \
      --mount "$installer_mount,readonly" \
      --entrypoint /bin/bash "$image" /checks/trial.sh verify-install-in-container
    docker run "${container[@]}" "${readonly_root[@]}" "${build_inputs[@]}" --network none \
      --mount "$installer_mount" \
      --mount "type=bind,src=$packed,dst=/out,bind-recursive=disabled" \
      --entrypoint /bin/bash "$image" /checks/trial.sh pack-in-container
    sha256sum -c "$work/tracked.sha256"
    python3 "$verify" source "$source" checkout
    python3 "$verify" verify-tree "$source" "$work/tracked.json"
    python3 "$verify" package "$packed" "$PLATFORM" --packed
    ;;
  build-in-container)
    python3 "$verify" build-scope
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

    mkdir "$work/build-home" "$work/tmp"
    export HOME="$work/build-home" DSH_HOME="$work/build-home/.dsh"
    export COREPACK_HOME="$work/corepack" TMPDIR="$work/tmp"
    installer_repo="$work/installer-source"
    git clone --no-local --no-tags --depth 1 "file://$checkout" "$installer_repo"
    private_git "$installer_repo"
    python3 "$verify" source "$installer_repo" checkout
    git -C "$installer_repo" -c user.name='GitHub Actions' -c user.email='actions@github.com' \
      tag --annotate --no-sign "$TAG" "$SOURCE_SHA" -m 'Linux prebuilt trial'
    git -C "$installer_repo" -c core.abbrev=10 describe --tags --always --dirty > "$work/checkout-stamp"
    git -C "$installer_repo" -c core.abbrev=10 rev-parse --short HEAD >> "$work/checkout-stamp"
    printf '%s\n' "$TAG" "${SOURCE_SHA:0:10}" | cmp - "$work/checkout-stamp"
    cd "$installer_repo"
    test "$(pnpm --version)" = 11.28.5
    AHV_HOME="$work/install" AHV_BIN="$work/install/bin-link" \
      AHV_REPO_URL="file://$installer_repo" AHV_BRANCH="$TAG" AHV_CLI_VERSION="$TAG" NO_COLOR=1 \
      GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.abbrev GIT_CONFIG_VALUE_0=10 \
      PNPM_CONFIG_FROZEN_LOCKFILE=true PNPM_CONFIG_MINIMUM_RELEASE_AGE=0 PNPM_CONFIG_PACKAGE_IMPORT_METHOD=copy \
      bash "$checkout/scripts/prod/install.sh"
    ;;
  verify-install-in-container)
    verify_install
    ;;
  pack-in-container)
    pack
    ;;
  smoke|prepare)
    test "$uid" != 0
    work="$(realpath -e "$RUNNER_TEMP")/prebuilt-$PLATFORM-trial"
    out="$work/out"
    packed="$work/packed"
    [[ -d "$work" && ! -L "$work" ]]
    [[ -d "$packed" && ! -L "$packed" ]]
    [[ -f "$work/tracked.json" && ! -L "$work/tracked.json" ]]
    if [[ $mode == smoke && ( -e "$out" || -L "$out" ) ]]; then
      echo 'Linux trial upload directory already exists' >&2
      exit 1
    fi
    python3 "$verify" package "$packed" "$PLATFORM" --packed
    scratch=$(mktemp -d "$work/.scratch.XXXXXXXX")
    trap 'rc=$?; remove_worker || echo "Linux trial scratch cleanup failed" >&2; exit "$rc"' EXIT
    worker_dirs
    evidence=$(mktemp -d "$work/.smoke.XXXXXXXX")
    source "$here/smoke.sh"
    remove_worker
    trap - EXIT
    if [[ $mode == smoke ]]; then finalize; fi
    ;;
  *) exit 64 ;;
esac
