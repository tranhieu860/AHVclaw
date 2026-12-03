#!/usr/bin/env bash
# AHV CLI installer — dựng một checkout riêng rồi kích hoạt CLI.
# Cài lần đầu để lại checkout thật tại ~/.ahv/src.
#
# Usage:
#   curl -fsSL https://ahvclaw.com/install.sh | bash
#
# Env overrides:
#   AHV_HOME=$HOME/.ahv     — thư mục cài (source, wrapper, env)
#   AHV_BIN=~/.local/bin    — nơi symlink `ahv`
#   AHV_REPO_URL=https://github.com/tranhieu860/AHVclaw.git
#   AHV_BRANCH=master
#   AHV_EXPECT_SHA=<commit> — kiểm đúng commit trước khi dựng và kích hoạt
#
# Yêu cầu: bash, git, flock và đủ đĩa cho một cây dựng độc lập.

set -euo pipefail

AHV_HOME="${AHV_HOME:-$HOME/.ahv}"
AHV_BIN="${AHV_BIN:-$HOME/.local/bin}"
AHV_REPO_URL="${AHV_REPO_URL:-https://github.com/tranhieu860/AHVclaw.git}"
AHV_BRANCH="${AHV_BRANCH:-master}"

mode=install
if [ "${1:-}" = --update ]; then
  mode=update
  AHV_HOME="$(dirname "${2:?source path}")"
fi
case "$AHV_BIN" in /*) ;; *) AHV_BIN="$PWD/$AHV_BIN" ;; esac

if [ -t 1 ] && [ -z "${NO_COLOR:-}" ]; then
  C1=$'\033[38;5;123m'; C2=$'\033[38;5;147m'
  DIM=$'\033[2m'; BOLD=$'\033[1m'; ERR=$'\033[31m'; OK=$'\033[32m'; RESET=$'\033[0m'
else
  C1=""; C2=""; DIM=""; BOLD=""; ERR=""; OK=""; RESET=""
fi

log()  { printf '%s[ahv-install]%s %s\n' "$C1" "$RESET" "$*"; }
warn() { printf '%s[ahv-install]%s %s\n' "$C2" "$RESET" "$*" >&2; }
fail() { printf '%s[ahv-install] ERROR:%s %s\n' "$ERR" "$RESET" "$*" >&2; exit 1; }

# A package wrapper passes the generation's tree, which can live in versions/.
if [ "$mode" = update ] && [ "${AHV_CLI_TREE:-}" = "$2" ]; then
  fail "Source đang do updater gói quản lý tại $2. Hãy nâng hoặc lùi bản qua updater."
fi

cat <<EOF

${C1}   █████╗ ██╗  ██╗██╗   ██╗${RESET}
${C1}  ██╔══██╗██║  ██║██║   ██║${RESET}
${C1}  ███████║███████║██║   ██║${RESET}   ${BOLD}AHV CLI Installer${RESET}
${C2}  ██╔══██║██╔══██║╚██╗ ██╔╝${RESET}   ${DIM}https://ahvclaw.com${RESET}
${C2}  ██║  ██║██║  ██║ ╚████╔╝ ${RESET}
${C2}  ╚═╝  ╚═╝╚═╝  ╚═╝  ╚═══╝  ${RESET}

EOF

log "Kiểm tra prerequisites..."

command -v git >/dev/null 2>&1 || fail "Cần \`git\`. Cài: apt install git / brew install git"

# Reinstall and update decide which commit to build under the same lock.
# This lock is independent of the shared Node store lock.
command -v flock >/dev/null 2>&1 || fail "Cần flock để cài CLI và cấp Node riêng an toàn"
mkdir -p "$AHV_HOME"
AHV_HOME="$(cd "$AHV_HOME" && pwd -P)"
SRC="$AHV_HOME/src"
WRAPPER_DIR="$AHV_HOME/bin"
exec 8>>"$AHV_HOME/.install.lock"
flock -x 8 || fail "Không lấy được khóa cài CLI tại $AHV_HOME/.install.lock"

CURRENT="$AHV_HOME/.current"
PENDING="$AHV_HOME/.install-pending"
package_lock_fd=""

path_exists() { [ -e "$1" ] || [ -L "$1" ]; }

resolve_package_paths() {
  PACKAGE_HOME="$(readlink -m -- "$HOME/.ahv")" &&
    PACKAGE_BIN="$(readlink -m -- "$HOME/.local/bin")"
}

# Take the tree lock first, then the package's lock if the public name is
# shared. A directory alias or a hard-linked lock can already be locked on 8.
lock_package_launcher() {
  if [ "$AHV_HOME" = "$PACKAGE_HOME" ] || [ -n "$package_lock_fd" ]; then return 0; fi
  mkdir -p -- "$PACKAGE_HOME" || return 1
  if [ "$AHV_HOME/.install.lock" -ef "$PACKAGE_HOME/.install.lock" ]; then return 0; fi
  exec {package_lock_fd}>>"$PACKAGE_HOME/.install.lock" || return 1
  flock -x "$package_lock_fd"
}

# A package generation owns the public dispatcher even when it retains the
# older src checkout and standalone selector for readers.
check_standalone_source() {
  local home="${1:-$AHV_HOME}" source advice="Hãy nâng hoặc lùi bản qua updater."
  if [ "$home" != "$AHV_HOME" ]; then
    advice="Chọn AHV_BIN riêng cho bản standalone."
  fi
  if path_exists "$home/.cli-publication"; then
    fail "Updater gói đang có giao dịch tại $home. Hãy hoàn tất qua updater."
  fi
  if path_exists "$home/.package-current"; then
    fail "Bản đang chạy do updater gói quản lý tại $home/.package-current. $advice"
  fi
  if [ -L "$home/src" ]; then
    source="$(readlink -m -- "$home/src")" || fail "Không xác định được cây source tại $home/src"
    case "$source/" in
      "$home/versions/"*) fail "Source đang do updater gói quản lý tại $source. $advice" ;;
    esac
  fi
  if grep -Fxq 'export AHV_CLI_TREE="$FORK"' "$home/bin/ahv" 2>/dev/null; then
    fail "Wrapper đang do updater gói quản lý tại $home/bin/ahv. $advice"
  fi
}
check_standalone_source

restore_entry() {
  local stage="$1" key="$2" path="$3"
  # A pending file is consumed only by a successful rename into place.
  if path_exists "$stage/$key"; then return 0; fi
  if path_exists "$stage/old-$key"; then
    rm -f -- "$stage/restore-$key" &&
      cp -a -- "$stage/old-$key" "$stage/restore-$key" &&
      mv -fT -- "$stage/restore-$key" "$path"
  else
    rm -f -- "$path"
  fi
}

restore_external_launcher() {
  local stage="$1" dir="${1%/*}" launcher="${1%/*}/ahv"
  resolve_package_paths || return 1
  if [ "$dir" = "$PACKAGE_BIN" ] && [ "$AHV_HOME" != "$PACKAGE_HOME" ]; then
    lock_package_launcher || return 1
    # Another transaction may be able to restore this link. Let it finish
    # before deciding whether the interrupted standalone install still owns it.
    if path_exists "$PACKAGE_HOME/.cli-publication" || path_exists "$PACKAGE_HOME/.install-pending"; then
      warn "Còn giao dịch tại $PACKAGE_HOME. Hãy hoàn tất trước khi thử lại."
      return 1
    fi
    if path_exists "$PACKAGE_HOME/.package-current" ||
      [ ! -L "$launcher" ] || [ "$(readlink -- "$launcher")" != "$WRAPPER_DIR/ahv" ]; then
      return 0
    fi
  fi
  restore_entry "$stage" link "$launcher"
}

recover_publish() {
  local journal release bin external="" activated=0
  journal="$(readlink -- "$PENDING")" || return 1
  release="$(readlink -- "$journal/release")" || return 1
  bin="$(readlink -- "$journal/bin")" || return 1
  if [ -L "$journal/external" ]; then
    external="$(readlink -- "$journal/external")" || return 1
  fi
  if [ -f "$journal/version" ]; then
    if [ "$SRC/AHV_VERSION" -ef "$journal/version" ]; then activated=1; fi
  elif [ "$(readlink -- "$CURRENT" 2>/dev/null || true)" = "$release" ]; then
    activated=1
  fi
  if [ "$activated" = 0 ]; then
    if [ -n "$external" ]; then
      restore_external_launcher "$external" || return 1
    fi
    restore_entry "$bin" bot "$WRAPPER_DIR/ahv-bot.mjs" || return 1
    restore_entry "$bin" wrapper "$WRAPPER_DIR/ahv" || return 1
  fi
  # The journal must outlive the last possible restore. Once unlinked, only
  # scratch remains and another installer can safely use the live entry points.
  rm -- "$PENDING" || return 1
  if [ "$activated" = 0 ]; then rm -rf -- "$release"; fi
  rm -rf -- "$journal" "$bin" "${external:+"$external"}"
}

if path_exists "$PENDING"; then
  log "Phục hồi lượt cài dở tại $AHV_HOME..."
  recover_publish || fail "Không phục hồi được. Giữ bản sao tại $PENDING."
  if [ -n "$package_lock_fd" ]; then
    exec {package_lock_fd}>&-
    package_lock_fd=""
  fi
  check_standalone_source
fi

ACTIVE="$SRC"
if path_exists "$CURRENT"; then
  ACTIVE="$(readlink -e -- "$CURRENT/src")" || fail "Không tìm thấy source đã kích hoạt tại $CURRENT/src"
fi

mkdir -p "$AHV_HOME/.releases"
release_stage="$(mktemp -d "$AHV_HOME/.releases/release.XXXXXXXX")"
source_stage="$release_stage/src"
publish_stage="" bin_stage="" link_stage=""
existing_checkout=0

cleanup() {
  local status="$?"
  trap - EXIT
  trap '' INT TERM
  if path_exists "$PENDING"; then
    if ! recover_publish; then
      warn "Không phục hồi được đường gọi. Giữ bản sao tại $PENDING."
      exit 1
    fi
  else
    rm -rf -- "$release_stage" "${publish_stage:+"$publish_stage"}" "${bin_stage:+"$bin_stage"}" "${link_stage:+"$link_stage"}"
  fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

if [ -d "$ACTIVE/.git" ]; then
  existing_checkout=1
  log "Đã có source tại $ACTIVE — chuẩn bị bản đích trong cây riêng..."
  if ! GIT_OPTIONAL_LOCKS=0 git -C "$ACTIVE" diff --quiet -- . ':(exclude)pnpm-lock.yaml' ||
    ! GIT_OPTIONAL_LOCKS=0 git -C "$ACTIVE" diff --cached --quiet; then
    GIT_OPTIONAL_LOCKS=0 git -C "$ACTIVE" status --short >&2
    fail "Source có thay đổi chưa commit tại $ACTIVE. Chạy 'git -C $ACTIVE stash' rồi cài lại."
  fi
  mkdir "$source_stage"
  cp -a "$ACTIVE/.git" "$source_stage/.git"
  cd "$source_stage"
  [ "$(git rev-parse --show-toplevel)" = "$source_stage" ] || fail "Git checkout dùng core.worktree bên ngoài cây dựng."
  if [ "$mode" = update ]; then
    branch="$(git symbolic-ref --quiet --short HEAD)" || fail "ahv update cần checkout một nhánh có upstream."
    remote="$(git config --get "branch.$branch.remote")" || fail "Nhánh $branch chưa có upstream."
    if [ "$(git rev-parse --is-shallow-repository)" = true ]; then
      git fetch "$remote" --tags --force --depth=500
    else
      git fetch "$remote" --tags --force
    fi
    target="$(git rev-parse --verify '@{upstream}^{commit}')"
    base=HEAD
  else
    depth=()
    if [ "$(git rev-parse --is-shallow-repository)" = true ]; then depth=(--depth=500); fi
    remote_branch="refs/heads/$AHV_BRANCH"
    remote_status=0
    git ls-remote --exit-code origin "$remote_branch" > /dev/null || remote_status=$?
    case "$remote_status" in
      0)
        tracking="refs/remotes/origin/$AHV_BRANCH"
        git fetch origin --tags --force "${depth[@]}" "$remote_branch:$tracking"
        target="$(git rev-parse --verify "$tracking^{commit}")"
        base=HEAD
        ;;
      2)
        tracking=""
        git fetch origin --tags --force "${depth[@]}"
        target="$(git rev-parse --verify "refs/tags/$AHV_BRANCH^{commit}")"
        # An explicit tag can select a different history (release builders can
        # retry a tag at a new commit). The previous checkout is retained.
        base=""
        ;;
      *) fail "Không kiểm được ref $AHV_BRANCH trên origin" ;;
    esac
  fi
  if [ -n "$base" ] && ! git merge-base --is-ancestor "$base" "$target"; then
    fail "Nhánh hiện tại không thể fast-forward tới bản đã kiểm."
  fi
else
  [ "$mode" = install ] || fail "ahv update cần Git checkout tại $ACTIVE. Hãy cài lại CLI."
  if [ -e "$ACTIVE" ] || [ -L "$ACTIVE" ]; then fail "Source không phải Git checkout: $ACTIVE"; fi
  for prior in "$AHV_HOME"/.releases/legacy.*/src; do
    if [ -d "$prior/.git" ]; then
      fail "Còn checkout từ lần chuyển bố cục cũ tại $prior. Kiểm SHA và phục hồi src trước khi cài lại."
    fi
  done
  log "Clone $AHV_REPO_URL → $ACTIVE (khoảng 100MB)..."
  git clone --branch "$AHV_BRANCH" --depth 1 "$AHV_REPO_URL" "$source_stage"
  cd "$source_stage"
  target="$(git rev-parse HEAD)"
fi

if [ -n "${AHV_EXPECT_SHA:-}" ] && [ "$target" != "$AHV_EXPECT_SHA" ]; then
  fail "Commit $target không khớp AHV_EXPECT_SHA=$AHV_EXPECT_SHA. Giữ bản đang chạy."
fi

cli_manifest="$(git show "$target:apps/cli/package.json")"
root_manifest="$(git show "$target:package.json")"
check_node() {
  local runtime="$1" expected="$2" npm_path
  npm_path="$(command -v npm || true)"
  "$runtime" -e '
    const [expected, npm, pin, version, ...manifests] = process.argv.slice(1)
    if (expected && process.versions.node !== expected) {
      console.error(`Node riêng cần v${expected}, nhận ${process.version}.`)
      process.exit(3)
    }
    // Keep npm-semver support for older CLI manifests. Bootstrap the published
    // stable Node ranges when neither npm nor the workspace deps are available.
    let semver
    try { semver = require("semver") } catch { /* clean checkout */ }
    if (!semver && npm) {
      try {
        const { createRequire } = require("node:module")
        semver = createRequire(require("node:fs").realpathSync(npm))("semver")
      } catch { /* standalone npm or absent package */ }
    }
    const parse = text => {
      const match = /^v?(0|[1-9]\d*)(?:\.(0|[1-9]\d*))?(?:\.(0|[1-9]\d*))?$/.exec(text)
      if (!match) throw new Error(`engines.node không hợp lệ hoặc không hỗ trợ khi bootstrap: ${text}`)
      return match.slice(1).filter(part => part !== undefined).map(Number)
    }
    const compare = (left, right) => {
      for (let i = 0; i < 3; i++) {
        const difference = (left[i] ?? 0) - (right[i] ?? 0)
        if (difference) return difference
      }
      return 0
    }
    const tuple = parse(process.versions.node.split("-")[0])
    const lowerThanNext = (version, part) => {
      const next = version.slice(0, part + 1)
      next[part] = (next[part] ?? 0) + 1
      return compare(tuple, next) < 0
    }
    const satisfies = (range) => {
      if (typeof range !== "string" || !range.trim()) throw new Error("engines.node không hợp lệ.")
      return range.split("||").map(group => group.trim()
        .replace(/(<=|>=|[<>~=^])\s+/g, "$1")
        .replace(/(\S+)\s+-\s+(\S+)/g, ">=$1 <=$2")
        .split(/\s+/).map(term => {
          const [, op, text] = /^(<=|>=|[<>~=^])?(.*)$/.exec(term)
          if (/^[xX*]$/.test(text)) return op !== ">" && op !== "<"
          const version = parse(text.replace(/(?:\.[xX*])+$/, ""))
          const partial = version.length < 3
          const cmp = compare(tuple, version)
          const within = partial && lowerThanNext(version, version.length - 1)
          switch (op) {
            case ">=": return cmp >= 0
            case ">": return cmp > 0 && !within
            case "<=": return cmp <= 0 || within
            case "<": return cmp < 0
            case "~": return cmp >= 0 && lowerThanNext(version, Math.min(1, version.length - 1))
            case "^": {
              const first = version.findIndex(part => part !== 0)
              return cmp >= 0 && lowerThanNext(version, first < 0 ? version.length - 1 : first)
            }
            default: return cmp === 0 || (cmp > 0 && within)
          }
        }).every(Boolean)).some(Boolean) && !process.versions.node.includes("-")
    }
    try {
      if (pin && JSON.parse(pin).version !== version) throw new Error("node-pin.json không hợp lệ.")
      const ranges = new Set(manifests.map(text => JSON.parse(text).engines?.node))
      ranges.delete(undefined)
      for (const range of ranges) {
        if (typeof range !== "string" || !range.trim() || (semver && !semver.validRange(range))) {
          throw new Error("engines.node không hợp lệ.")
        }
        if (!(semver ? semver.satisfies(process.versions.node, range) : satisfies(range))) {
          console.error(`Node.js ${process.version} không thỏa engines.node ${range}.`)
          process.exit(3)
        }
      }
    } catch (error) {
      console.error(error.message)
      process.exit(4)
    }
  ' "$expected" "$npm_path" "$node_pin" "$version" "$cli_manifest" "$root_manifest"
}

node_pin=""
version=""
node_root="$HOME/.ahv/node"
if git cat-file -e "$target:scripts/prod/node-pin.json" 2>/dev/null; then
  node_pin="$(git show "$target:scripts/prod/node-pin.json")"
  # Pin manifests use a literal version string. This also locates the
  # executable when PATH's Node and Python are both unavailable.
  version="$(printf '%s' "$node_pin" | tr '\n\r' '  ' | sed -nE 's/.*"version"[[:space:]]*:[[:space:]]*"([0-9]+\.[0-9]+\.[0-9]+)".*/\1/p')"
  [ -n "$version" ] || fail "node-pin.json không hợp lệ ở bản đã chọn"
  node_dest="$node_root/v$version"
fi

matches_pin() {
  local runtime="$1" actual
  [ -x "$runtime" ] || return 1
  actual="$("$runtime" -p '(() => {
    try {
      const pin = JSON.parse(process.argv[1])
      return pin.version === process.versions.node ? process.versions.node : null
    } catch { process.exit(1) }
  })()' "$node_pin" 2>/dev/null)" || return 1
  [ "$actual" = "$version" ]
}

ensure_private_pnpm() (
  local runtime_bin="$1"
  export PATH="$runtime_bin:$PATH"
  if [ ! -x "$runtime_bin/pnpm" ] && [ -x "$runtime_bin/corepack" ]; then
    "$runtime_bin/corepack" enable --install-directory "$runtime_bin" pnpm \
      || fail "Không tạo được pnpm shim cho Node riêng"
  fi
)

provision_node() (
  local platform filename sha node_stage=""
  case "$(uname -s):$(uname -m)" in
    Linux:x86_64) platform=linux-x64 ;;
    Linux:aarch64|Linux:arm64) platform=linux-arm64 ;;
    *) fail "Không có Node riêng cho nền tảng $(uname -sm)" ;;
  esac
  filename="node-v$version-$platform.tar.xz"
  command -v flock >/dev/null 2>&1 || fail "Cần flock để cấp Node riêng v$version an toàn"
  if [ -L "$HOME/.ahv" ] || [ -L "$node_root" ] || [ -L "$node_root/.lock" ]; then
    fail "Đường dẫn kho hoặc khóa Node riêng là symlink: $node_root"
  fi
  mkdir -p "$node_root"
  exec 9>>"$node_root/.lock"
  flock -x 9 || fail "Không lấy được khóa Node riêng tại $node_root/.lock"
  # Another installer may have published this version while we waited.
  if [ ! -L "$node_dest" ] && [ ! -L "$node_dest/bin" ] &&
    [ -x "$node_dest/bin/node" ] && check_node "$node_dest/bin/node" "$version"; then
    ensure_private_pnpm "$node_dest/bin"
    exit 0
  fi
  if [ -e "$node_dest" ] || [ -L "$node_dest" ]; then
    fail "Node riêng hiện có không dùng được tại $node_dest. Chuyển thư mục này ra khỏi kho Node rồi chạy lại."
  fi

  if [ -n "$system_node" ] && "$system_node" -e '' 2>/dev/null; then
    sha="$("$system_node" -e '
      const [platform, file, version] = process.argv.slice(1)
      const pin = JSON.parse(require("fs").readFileSync(0, "utf8"))
      const entry = pin.files && pin.files[platform]
      if (pin.version !== version || !entry || entry.file !== file ||
          typeof entry.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(entry.sha256)) process.exit(1)
      console.log(entry.sha256)
    ' "$platform" "$filename" "$version" <<< "$node_pin")" || fail "Pin tải Node riêng không hợp lệ cho $platform"
  else
    command -v python3 >/dev/null 2>&1 || fail "Cần Node hoặc Python 3 để đọc pin khi cấp Node riêng lần đầu."
    sha="$(python3 -c '
import json, re, sys
json_pin = json.load(sys.stdin)
entry = json_pin["files"][sys.argv[1]]
sha = entry["sha256"]
if json_pin["version"] != sys.argv[3] or entry["file"] != sys.argv[2] or not isinstance(sha, str) or not re.fullmatch(r"[a-f0-9]{64}", sha):
    sys.exit(1)
print(sha)
' "$platform" "$filename" "$version" <<< "$node_pin")" || fail "Pin tải Node riêng không hợp lệ cho $platform"

  fi

  # Cleanup runs before the subshell closes the locked descriptor, including
  # after curl times out. A final retry is bounded by --max-time.
  trap 'if [ -n "$node_stage" ]; then rm -rf -- "$node_stage"; fi' EXIT
  node_stage="$(mktemp -d "$node_root/.node.XXXXXXXX")"
  log "Tải Node riêng v$version..."
  curl -q -fsS --proto '=https' --connect-timeout 15 --max-time 30 --retry 2 --retry-max-time 60 \
    -o "$node_stage/$filename" "https://nodejs.org/dist/v$version/$filename" \
    || fail "Tải Node riêng v$version thất bại"
  (cd "$node_stage" && printf '%s  %s\n' "$sha" "$filename" | sha256sum --check --status) \
    || fail "SHA-256 của Node riêng v$version không khớp node-pin.json"
  mkdir "$node_stage/runtime"
  TAR_OPTIONS= tar -xJf "$node_stage/$filename" -C "$node_stage/runtime" --strip-components=1 \
    || fail "Không giải nén được Node riêng v$version"
  check_node "$node_stage/runtime/bin/node" "$version" || fail "Node riêng tải về không dùng được"
  ensure_private_pnpm "$node_stage/runtime/bin"

  mv -T -- "$node_stage/runtime" "$node_dest" || fail "Không đặt được Node riêng tại $node_dest"
)

system_node="$(command -v node || true)"
build_node="$system_node"
if [ "$mode" = update ] && [ -n "$version" ] && matches_pin "$node_dest/bin/node"; then
  build_node="$node_dest/bin/node"
  export PATH="$node_dest/bin:$PATH"
else
  engine_status=1
  if [ -n "$system_node" ]; then
    engine_status=0
    check_node "$system_node" "" || engine_status=$?
  fi
  if [ "$engine_status" = 4 ]; then fail "Không kiểm được engines.node của bản đã chọn"; fi
  if [ "$engine_status" != 0 ]; then
    if [ "$mode" = update ]; then
      if [ -n "$version" ]; then
        fail "ahv update cần Node riêng v$version tại $node_dest/bin/node hoặc Node trên PATH đạt engines.node. Giữ bản đang chạy."
      fi
      fail "ahv update cần Node trên PATH đạt engines.node. Giữ bản đang chạy."
    fi
    [ -n "$node_pin" ] || fail "Node trên PATH không đáp ứng bản đã chọn và bản này thiếu node-pin.json"
    provision_node
    build_node="$node_dest/bin/node"
    export PATH="$node_dest/bin:$PATH"
  fi
fi

if [ "$existing_checkout" = 1 ]; then
  git restore --source=HEAD --staged --worktree -- .
  if [ "$mode" = install ]; then
    if [ -n "$tracking" ]; then
      if git show-ref --verify --quiet "refs/heads/$AHV_BRANCH" &&
        ! git merge-base --is-ancestor "refs/heads/$AHV_BRANCH" "$target"; then
        fail "Nhánh $AHV_BRANCH có commit cục bộ chưa có trong bản đích."
      fi
      git checkout -B "$AHV_BRANCH" "$target"
      git config "branch.$AHV_BRANCH.remote" origin
      git config "branch.$AHV_BRANCH.merge" "refs/heads/$AHV_BRANCH"
      if ! git config --get-all remote.origin.fetch | grep -Fxq         "+refs/heads/$AHV_BRANCH:refs/remotes/origin/$AHV_BRANCH" &&
        ! git config --get-all remote.origin.fetch | grep -Fxq '+refs/heads/*:refs/remotes/origin/*'; then
        git config --add remote.origin.fetch "+refs/heads/$AHV_BRANCH:refs/remotes/origin/$AHV_BRANCH"
      fi
    else
      git checkout --detach "$target"
    fi
  else
    git merge --ff-only "$target"
  fi
  # Preserve checkout-local files Git would leave alone in an in-place update.
  git -C "$ACTIVE" ls-files --others --exclude-standard -z > "$release_stage/untracked"
  # dsh reads the checkout's .env at launch even though Git ignores it.
  if path_exists "$ACTIVE/.env" && git -C "$ACTIVE" check-ignore -q -- .env; then
    printf '.env\0' >> "$release_stage/untracked"
  fi
  while IFS= read -r -d '' path; do
    if [ -e "$path" ] || [ -L "$path" ]; then fail "Bản đích ghi đè tệp cục bộ: $path"; fi
    parent="$(dirname "$path")"
    case "$(readlink -m -- "$parent")/" in
      "$source_stage/"*) ;;
      *) fail "Tệp cục bộ nằm ngoài cây dựng: $path" ;;
    esac
    mkdir -p -- "$parent"
    if [ "$path" = .env ] && [ -L "$ACTIVE/$path" ]; then
      ln -s -- "$(readlink -m -- "$ACTIVE/$path")" "$path"
    else
      cp -a -- "$ACTIVE/$path" "$path"
    fi
  done < "$release_stage/untracked"
  rm -f -- "$release_stage/untracked"
fi

PACKAGE_MANAGER="$("$build_node" -p 'require("./package.json").packageManager || ""')"
case "$PACKAGE_MANAGER" in
  pnpm@?*) ;;
  *) fail "packageManager của bản đã chọn phải khai pnpm@<version>" ;;
esac
PNPM=(pnpm)
if command -v corepack >/dev/null 2>&1; then
  PNPM=(corepack pnpm)
fi
PNPM_VERSION="$("${PNPM[@]}" --version)" || fail "Cần $PACKAGE_MANAGER. Cài: npm i -g $PACKAGE_MANAGER"
wanted_pnpm="${PACKAGE_MANAGER#pnpm@}"
if [ "$PNPM_VERSION" != "${wanted_pnpm%%+*}" ]; then
  fail "pnpm $PNPM_VERSION không khớp $PACKAGE_MANAGER. Cài: npm i -g $PACKAGE_MANAGER"
fi
log "OK Node $(node -v), pnpm $PNPM_VERSION, git $(git --version | awk '{print $3}')"

log "Cài dependencies (mất 3-8 phút, tốn ~2GB disk)..."
PNPM_CONFIG_ENGINE_STRICT=true PNPM_CONFIG_MINIMUM_RELEASE_AGE=0 "${PNPM[@]}" install --prefer-offline \
  || fail "pnpm install thất bại — giữ bản đang chạy"

# Node picks its old-space heap from total RAM, and on a small host the share it
# picks is under what `pnpm run build` (tsc -b + tsdown across the monorepo)
# needs: a 3.6 GB box aborted with "JavaScript heap out of memory" three nights
# running while 7.7 GB and 128 GB boxes built fine — and it aborted *after*
# tsc emitted the .d.ts files, so apps/cli/lib held types but no bin.js and the
# CLI looked installed while being unrunnable. Raise the ceiling explicitly on
# small hosts; they have swap to absorb the peak, and a heap that swaps beats a
# build that dies with SIGABRT. Big hosts keep Node's own default, and an
# operator-set NODE_OPTIONS always wins.
AHV_BUILD_HEAP_FLOOR_MB="${AHV_BUILD_HEAP_FLOOR_MB:-6144}"
AHV_BUILD_HEAP_MIN_MB="${AHV_BUILD_HEAP_MIN_MB:-2048}"
AHV_MEMINFO="${AHV_MEMINFO:-/proc/meminfo}"

total_ram_mb() {
  if [ -r "$AHV_MEMINFO" ]; then
    awk '/^MemTotal:/ { printf "%d", $2 / 1024; exit }' "$AHV_MEMINFO"
  elif command -v sysctl >/dev/null 2>&1; then
    sysctl -n hw.memsize 2>/dev/null | awk 'NF { printf "%d", $1 / 1048576 }'
  fi
}

apply_build_heap_limit() {
  case "${NODE_OPTIONS:-}" in
    *--max-old-space-size*)
      log "NODE_OPTIONS đã đặt sẵn heap — giữ nguyên: $NODE_OPTIONS"
      return 0
      ;;
  esac
  ram_mb="$(total_ram_mb 2>/dev/null || true)"
  case "$ram_mb" in
    ''|*[!0-9]*) return 0 ;;
  esac
  [ "$ram_mb" -gt 0 ] || return 0
  [ "$ram_mb" -lt "$AHV_BUILD_HEAP_FLOOR_MB" ] || return 0
  heap_mb=$(( ram_mb * 70 / 100 ))
  [ "$heap_mb" -ge "$AHV_BUILD_HEAP_MIN_MB" ] || heap_mb="$AHV_BUILD_HEAP_MIN_MB"
  export NODE_OPTIONS="${NODE_OPTIONS:+$NODE_OPTIONS }--max-old-space-size=$heap_mb"
  log "RAM ${ram_mb}MB (< ${AHV_BUILD_HEAP_FLOOR_MB}MB) → --max-old-space-size=${heap_mb} để build không hết heap"
}

apply_build_heap_limit

log "Build workspace (tsc -b + tsdown, mất 5-10 phút)..."
# pnpm 11 chạy runDepsStatusCheck trước mỗi `pnpm run` → gọi lại pnpm install
# → exit 1 nếu build scripts optional bị skip → block build. Tắt check qua
# PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN env để build proceed.
PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN=false PNPM_CONFIG_MINIMUM_RELEASE_AGE=0 "${PNPM[@]}" run build || fail "build fail — xem log ở trên"

# Bake metadata and check the independent release before touching live paths.
if [ "$(git rev-parse --is-shallow-repository)" = true ] && [ "$mode" = install ]; then
  git fetch origin --tags --force --depth=500 >/dev/null 2>&1 || true
fi
version_tag="$(git describe --tags --always)"
if [ "$mode" = install ] &&
  [ "$(git rev-parse --verify "refs/tags/$AHV_BRANCH^{commit}" 2>/dev/null || true)" = "$target" ]; then
  version_tag="$AHV_BRANCH"
fi
version_sha="$(git rev-parse --short HEAD)"
printf '%s\n%s\n' "$version_tag" "$version_sha" > AHV_VERSION
mkdir "$release_stage/bin"
wrapper="$release_stage/bin/ahv"
adapter="$release_stage/bin/ahv-bot.mjs"
install -m 755 scripts/prod/ahv-bot.mjs "$adapter"
# The first install leaves a movable Git checkout at src for the package
# source builder. Keep that real path for its readers on every later upgrade.
if [ "$existing_checkout" = 0 ]; then
  active_source="$SRC"
else
  active_source="$source_stage"
fi
wrapper_fork="$(printf '%q' "$active_source")"
wrapper_source="$(printf '%q' "$SRC")"
wrapper_bin="$(printf '%q' "$release_stage/bin")"
WRAPPER_FORK="$wrapper_fork" WRAPPER_SOURCE="$wrapper_source" WRAPPER_BIN="$wrapper_bin" awk '
  $0 == "FORK=\"__AHV_SRC__\"" { print "FORK=" ENVIRON["WRAPPER_FORK"]; next }
  $0 == "INSTALL_SOURCE=\"\"" { print "INSTALL_SOURCE=" ENVIRON["WRAPPER_SOURCE"]; next }
  $0 == "INSTALL_BIN=\"\"" { print "INSTALL_BIN=" ENVIRON["WRAPPER_BIN"]; next }
  { print }
' scripts/prod/ahv-wrapper.sh > "$wrapper"
chmod 755 "$wrapper"
if ! grep -Fxq "FORK=$wrapper_fork" "$wrapper"; then
  fail "wrapper trỏ sai source: $source_stage"
fi
bash -n "$wrapper"
"$build_node" --check "$adapter"
test -f "$source_stage/apps/cli/src/bin.ts" || fail "Thiếu apps/cli/src/bin.ts trong bản đã dựng"
"$build_node" --check "$source_stage/apps/cli/lib/bin.js"
"$build_node" "$source_stage/apps/cli/lib/bin.js" --version >/dev/null
runner="$source_stage/packages/bundle/ahv/lib/bot-runner.js"
test -f "$runner" || fail "Thiếu packages/bundle/ahv/lib/bot-runner.js trong bản đã dựng"
"$build_node" --input-type=module - "$runner" "$source_stage/apps/cli/package.json" <<'JS' || fail "Không nạp được bot-runner.js trong bản đã dựng"
import { realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
const [, , expected, cliManifest] = process.argv
const resolved = createRequire(cliManifest).resolve('@ahvclaw/dsh-bundle-ahv/bot-runner')
if (realpathSync(resolved) !== realpathSync(expected)) throw new Error('CLI resolves bot-runner.js outside the staged AHV bundle')
const runner = await import(pathToFileURL(resolved).href)
if (typeof runner.apply !== 'function') throw new Error('bot-runner.js must export apply')
JS
test -s AHV_VERSION

check_standalone_source

# Prepare rollback copies and the next entries before exposing the journal.
# All public-path renames are within their respective parent filesystems.
mkdir -p "$WRAPPER_DIR"
publish_stage="$(mktemp -d "$AHV_HOME/.publish.XXXXXXXX")"
bin_stage="$(mktemp -d "$WRAPPER_DIR/.publish.XXXXXXXX")"
ln -s "$release_stage" "$publish_stage/release"
ln -s "$bin_stage" "$publish_stage/bin"
chmod 755 "$release_stage"
if [ "$existing_checkout" = 0 ]; then
  # The same metadata inode at src identifies the committed first install.
  ln -- "$source_stage/AHV_VERSION" "$publish_stage/version"
  cd "$release_stage"
  mv -T -- "$source_stage" "$release_stage/build"
  ln -s "$SRC" "$source_stage"
  next_source="$release_stage/build"
  publish_path="$SRC"
  entry_bin="$release_stage/bin"
else
  next_source="$publish_stage/next"
  publish_path="$CURRENT"
  entry_bin="$CURRENT/bin"
  ln -s "$release_stage" "$next_source"
fi

prepare_entry() {
  local path="$1" pending="$2" target_path="$3"
  if path_exists "$path"; then cp -a -- "$path" "${pending%/*}/old-${pending##*/}"; fi
  ln -s "$target_path" "$pending"
}
prepare_entry "$WRAPPER_DIR/ahv" "$bin_stage/wrapper" "$entry_bin/ahv"
prepare_entry "$WRAPPER_DIR/ahv-bot.mjs" "$bin_stage/bot" "$entry_bin/ahv-bot.mjs"

if [ "$mode" = install ]; then
  mkdir -p "$AHV_BIN"
  AHV_BIN="$(cd "$AHV_BIN" && pwd -P)"
  resolve_package_paths || fail "Không xác định được đường launcher mặc định tại $HOME/.local/bin"
  if [ "$AHV_BIN" = "$PACKAGE_BIN" ] && [ "$AHV_HOME" != "$PACKAGE_HOME" ]; then
    lock_package_launcher || fail "Không lấy được khóa launcher tại $PACKAGE_HOME/.install.lock"
    check_standalone_source "$PACKAGE_HOME"
    if path_exists "$PACKAGE_HOME/.install-pending"; then
      fail "Còn lượt cài dở tại $PACKAGE_HOME. Hãy phục hồi trước hoặc chọn AHV_BIN riêng."
    fi
  fi
  if [ "$AHV_BIN" != "$(cd "$WRAPPER_DIR" && pwd -P)" ] &&
    { [ ! -L "$AHV_BIN/ahv" ] || [ "$(readlink "$AHV_BIN/ahv")" != "$WRAPPER_DIR/ahv" ]; }; then
    link_stage="$(mktemp -d "$AHV_BIN/.publish.XXXXXXXX")"
    ln -s "$link_stage" "$publish_stage/external"
    prepare_entry "$AHV_BIN/ahv" "$link_stage/link" "$WRAPPER_DIR/ahv"
  fi
fi

ln -s "$publish_stage" "$publish_stage/journal"
mv -T -- "$publish_stage/journal" "$PENDING"

if [ "$existing_checkout" = 1 ] && [ ! -L "$CURRENT" ]; then
  # Start the selector at the previous version before pointing any public bin
  # entry at it. Its adapter still sees the previous tree beside its bin.
  baseline="$(mktemp -d "$AHV_HOME/.releases/baseline.XXXXXXXX")"
  chmod 755 "$baseline"
  ln -s "$(cd "$ACTIVE" && pwd -P)" "$baseline/src"
  mkdir "$baseline/bin"
  for entry in ahv ahv-bot.mjs; do
    if [ -f "$WRAPPER_DIR/$entry" ]; then cp -pL -- "$WRAPPER_DIR/$entry" "$baseline/bin/$entry"; fi
  done
  ln -s "$baseline" "$publish_stage/baseline"
  mv -fT -- "$publish_stage/baseline" "$CURRENT"
fi

install_entry() {
  local path="$1" pending="$2"
  if [ -L "$path" ] && [ "$(readlink "$path")" = "$(readlink "$pending")" ]; then return 0; fi
  mv -fT -- "$pending" "$path" || fail "Không đặt được $path"
}
install_entry "$WRAPPER_DIR/ahv" "$bin_stage/wrapper"
install_entry "$WRAPPER_DIR/ahv-bot.mjs" "$bin_stage/bot"
if [ -n "$link_stage" ]; then install_entry "$AHV_BIN/ahv" "$link_stage/link"; fi
mv -fT -- "$next_source" "$publish_path" || fail "Không kích hoạt được source tại $publish_path"

# Skin can edit the user's web profile. Run it after activation, with the
# selected Node in the child's PATH and the concrete release as its source.
cd "$active_source"
if [ -x "$active_source/scripts/install-ahv-skin.sh" ]; then
  log "Cài skin AHV..."
  FORK="$active_source" bash "$active_source/scripts/install-ahv-skin.sh" || warn "skin install skipped"
fi
log "OK Version → $(sed -n 1p AHV_VERSION) ($(sed -n 2p AHV_VERSION))"
if [ "$mode" = update ]; then exit 0; fi

if ! echo ":$PATH:" | grep -q ":$AHV_BIN:"; then
  warn "$AHV_BIN chưa có trong \$PATH. Thêm dòng này vào ~/.bashrc hoặc ~/.zshrc:"
  echo "    ${BOLD}export PATH=\"$AHV_BIN:\$PATH\"${RESET}"
  echo ""
  warn "Rồi chạy lại shell: exec \$SHELL -l"
fi

ENV_FILE="$AHV_HOME/env"
if [ ! -f "$ENV_FILE" ] || ! grep -q "AHV_API_KEY" "$ENV_FILE" 2>/dev/null; then
  echo ""
  warn "Chưa có AHV_API_KEY."
  echo "  Xin key miễn phí tại: ${C1}${BOLD}https://ahvclaw.com/apply${RESET}"
  echo "  Sau khi có key, chạy:"
  echo "    ${BOLD}echo 'export AHV_API_KEY=sk-...' >> $ENV_FILE${RESET}"
  echo "  (Wrapper tự source $ENV_FILE trước mỗi lần chạy.)"
fi

echo ""
printf '%s✓ Cài đặt xong!%s\n' "$OK" "$RESET"
echo ""
echo "  Test: ${BOLD}ahv --version${RESET}"
echo "  Chat: ${BOLD}ahv \"tìm file lớn nhất trong /tmp\"${RESET}"
echo "  Web:  ${BOLD}ahv web${RESET}"
echo "  Nâng/lùi sau này: dùng installer ngoài với ref và SHA đã xác minh."
echo ""
