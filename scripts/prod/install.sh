#!/usr/bin/env bash
# AHV CLI installer — clone + build fork tại ~/.ahv/src và link `ahv`
# vào PATH. Re-runnable: nếu đã cài sẽ tự pull latest.
#
# Usage:
#   curl -fsSL https://ahvclaw.com/install.sh | bash
#
# Env overrides:
#   AHV_HOME=$HOME/.ahv     — thư mục cài (source, wrapper, env)
#   AHV_BIN=~/.local/bin    — nơi symlink `ahv`
#   AHV_REPO_URL=https://github.com/tranhieu860/AHVclaw.git
#   AHV_BRANCH=master
#
# Yêu cầu: bash, git, ~3GB disk. Cần flock nếu phải cấp Node riêng.

set -euo pipefail

AHV_HOME="${AHV_HOME:-$HOME/.ahv}"
AHV_BIN="${AHV_BIN:-$HOME/.local/bin}"
AHV_REPO_URL="${AHV_REPO_URL:-https://github.com/tranhieu860/AHVclaw.git}"
AHV_BRANCH="${AHV_BRANCH:-master}"

SRC="$AHV_HOME/src"

if [ -t 1 ] && [ -z "${NO_COLOR:-}" ]; then
  C1=$'\033[38;5;123m'; C2=$'\033[38;5;147m'
  DIM=$'\033[2m'; BOLD=$'\033[1m'; ERR=$'\033[31m'; OK=$'\033[32m'; RESET=$'\033[0m'
else
  C1=""; C2=""; DIM=""; BOLD=""; ERR=""; OK=""; RESET=""
fi

log()  { printf '%s[ahv-install]%s %s\n' "$C1" "$RESET" "$*"; }
warn() { printf '%s[ahv-install]%s %s\n' "$C2" "$RESET" "$*" >&2; }
fail() { printf '%s[ahv-install] ERROR:%s %s\n' "$ERR" "$RESET" "$*" >&2; exit 1; }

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

mkdir -p "$AHV_HOME"
source_stage=""
cleanup() {
  if [ -n "$source_stage" ]; then rm -rf -- "$source_stage"; fi
}
trap cleanup EXIT

if [ -d "$SRC/.git" ]; then
  log "Đã có source tại $SRC — kiểm tra bản đích..."
  cd "$SRC"
  # Fetching a re-cut tag must not change the active checkout.
  git fetch origin --tags --force
  target="$(git rev-parse --verify "refs/remotes/origin/$AHV_BRANCH^{commit}" 2>/dev/null \
    || git rev-parse --verify "$AHV_BRANCH^{commit}")"
  if git show-ref --verify --quiet "refs/heads/$AHV_BRANCH" \
    && ! git merge-base --is-ancestor "refs/heads/$AHV_BRANCH" "$target"; then
    fail "Nhánh $AHV_BRANCH không thể fast-forward tới bản đã kiểm."
  fi
else
  log "Clone $AHV_REPO_URL → $SRC (khoảng 100MB)..."
  source_stage="$(mktemp -d "$AHV_HOME/.src.XXXXXXXX")"
  git clone --no-checkout --branch "$AHV_BRANCH" --depth 1 "$AHV_REPO_URL" "$source_stage"
  cd "$source_stage"
  target="$(git rev-parse HEAD)"
fi

cli_manifest="$(git show "$target:apps/cli/package.json")"
root_manifest="$(git show "$target:package.json")"
check_node() {
  local runtime="$1" expected="$2" npm_path
  npm_path="$(command -v npm || true)"
  if [ -x "${runtime%/*}/npm" ]; then npm_path="${runtime%/*}/npm"; fi
  # The selected Node's npm carries semver even before workspace install.
  "$runtime" -e '
    const [expected, npm, ...manifests] = process.argv.slice(1)
    if (expected && process.versions.node !== expected) {
      throw new Error(`Node riêng cần v${expected}, nhận ${process.version}.`)
    }
    const { createRequire } = require("node:module")
    const { realpathSync } = require("node:fs")
    let semver
    try {
      semver = require("semver")
    } catch (error) {
      if (error.code !== "MODULE_NOT_FOUND") throw error
      if (!npm) throw new Error("Cần npm đi kèm Node.js để kiểm engines.node.")
      semver = createRequire(realpathSync(npm))("semver")
    }
    const ranges = new Set(manifests.map(text => JSON.parse(text).engines?.node))
    ranges.delete(undefined)
    for (const range of ranges) {
      if (typeof range !== "string" || !range.trim() || !semver.validRange(range)) {
        throw new Error("engines.node không hợp lệ ở bản đã chọn.")
      }
      if (!semver.satisfies(process.versions.node, range)) {
        throw new Error(`Node.js ${process.version} không thỏa engines.node ${range}.`)
      }
    }
  ' "$expected" "$npm_path" "$cli_manifest" "$root_manifest"
}

node_pin=""
if git cat-file -e "$target:scripts/prod/node-pin.json" 2>/dev/null; then
  node_pin="$(git show "$target:scripts/prod/node-pin.json")"
  version="$(python3 -c '
import json, re, sys
version = json.load(sys.stdin)["version"]
if not isinstance(version, str) or not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", version):
    sys.exit(1)
print(version)
' <<< "$node_pin")" || fail "node-pin.json không hợp lệ ở bản đã chọn"
  node_root="$HOME/.ahv/node"
  node_dest="$node_root/v$version"
fi

ensure_private_pnpm() (
  local runtime_bin="$1"
  export PATH="$runtime_bin:$PATH"
  if ! command -v pnpm >/dev/null 2>&1 && [ -x "$runtime_bin/corepack" ]; then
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
  sha="$(python3 -c '
import json, re, sys
entry = json.load(sys.stdin)["files"][sys.argv[1]]
sha = entry["sha256"]
if entry["file"] != sys.argv[2] or not isinstance(sha, str) or not re.fullmatch(r"[a-f0-9]{64}", sha):
    sys.exit(1)
print(sha)
' "$platform" "$filename" <<< "$node_pin")" || fail "Pin tải Node riêng không hợp lệ cho $platform"

  command -v flock >/dev/null 2>&1 || fail "Cần flock để cấp Node riêng v$version an toàn"
  if [ -L "$HOME/.ahv" ] || [ -L "$node_root" ] || [ -L "$node_root/.lock" ]; then
    fail "Đường dẫn kho hoặc khóa Node riêng là symlink: $node_root"
  fi
  mkdir -p "$node_root"
  exec 9>>"$node_root/.lock"
  flock -x 9 || fail "Không lấy được khóa Node riêng tại $node_root/.lock"
  # Another installer may have published this version while we waited.
  if [ ! -L "$node_dest" ] && [ -x "$node_dest/bin/node" ] && check_node "$node_dest/bin/node" "$version"; then
    ensure_private_pnpm "$node_dest/bin"
    exit 0
  fi
  if [ -e "$node_dest" ] || [ -L "$node_dest" ]; then
    fail "Node riêng hiện có không dùng được tại $node_dest. Chuyển thư mục này ra khỏi kho Node rồi chạy lại."
  fi

  # Cleanup runs before the subshell closes the locked descriptor.
  trap 'if [ -n "$node_stage" ]; then rm -rf -- "$node_stage"; fi' EXIT
  node_stage="$(mktemp -d "$node_root/.node.XXXXXXXX")"
  log "Tải Node riêng v$version..."
  curl -q -fsS --proto '=https' --connect-timeout 15 --retry 2 \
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
if [ -z "$system_node" ] || ! check_node "$system_node" ""; then
  [ -n "$node_pin" ] || fail "Node trên PATH không đáp ứng bản đã chọn và bản này thiếu node-pin.json"
  provision_node
  export PATH="$node_dest/bin:$PATH"
fi

if [ -n "$source_stage" ]; then
  git restore --source="$target" --staged --worktree -- .
  python3 -c 'import os,sys; os.rename(sys.argv[1], sys.argv[2])' "$source_stage" "$SRC" \
    || fail "Không đặt được source tại $SRC"
  source_stage=""
  cd "$SRC"
else
  # A previous pnpm install may have updated only the lockfile.
  git checkout -- pnpm-lock.yaml 2>/dev/null || true
  if ! git diff --quiet || ! git diff --cached --quiet; then
    git status --short >&2
    fail "Source có thay đổi chưa commit tại $SRC. Chạy 'git -C $SRC stash' rồi cài lại."
  fi
  git checkout "$AHV_BRANCH"
  if git show-ref --verify --quiet "refs/heads/$AHV_BRANCH"; then
    git merge --ff-only "$target"
  fi
fi

PACKAGE_MANAGER="$(node -p 'require("./package.json").packageManager || ""')"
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
# pnpm 11 exit 1 khi có build script chưa khai trong allowBuilds. Từ #1234 mọi
# gói đã khai (cloudflared/cpu-features/ssh2/opencli = false) nên cài sạch thoát 0;
# vẫn chấp nhận non-zero exit làm lưới an toàn cho cây cũ/gói mới chưa khai —
# bước sau (wrapper, skin) sẽ fail rõ ràng nếu thật sự hỏng.
# Trừ lỗi bản vá (patches/, patchedDependencies): cây dựng tiếp mà thiếu vá thì
# chạy được nhưng mang lỗi cũ — vd plugin đăng nhập xoá phiên Codex chết.
pnpm_log="$(mktemp)"
if PNPM_CONFIG_ENGINE_STRICT=true PNPM_CONFIG_MINIMUM_RELEASE_AGE=0 "${PNPM[@]}" install --prefer-offline 2>&1 | tee "$pnpm_log"; [ "${PIPESTATUS[0]}" -ne 0 ]; then
  if grep -q 'ERR_PNPM_UNSUPPORTED_ENGINE' "$pnpm_log"; then
    rm -f "$pnpm_log"
    fail "Node hoặc pnpm không phù hợp với tag đã chọn — xem phiên bản yêu cầu ở trên"
  fi
  if grep -qE 'ERR_PNPM_(PATCH_FAILED|UNUSED_PATCH|INVALID_PATCH|PATCH_NOT_FOUND)' "$pnpm_log"; then
    rm -f "$pnpm_log"
    fail "pnpm install: bản vá trong patches/ không áp được — không dựng cây thiếu vá"
  fi
  warn "pnpm install returned non-zero (thường do build scripts optional bị skip, an toàn bỏ qua)"
fi
rm -f "$pnpm_log"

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

if [ -x "$SRC/scripts/install-ahv-skin.sh" ]; then
  log "Cài skin AHV..."
  bash "$SRC/scripts/install-ahv-skin.sh" || warn "skin install skipped"
fi

# Bake version file (2 dòng: tag, short SHA). Wrapper --version ưu tiên
# đọc file này để không lệ thuộc git command runtime — bot team chạy CLI
# trong container/systemd/env-restricted vẫn có version chuẩn.
if [ -d "$SRC/.git" ]; then
  # `git clone --depth 1` carries no tags, so `git describe` degrades to a bare
  # SHA and users see a commit hash where a version belongs. Deepening pulls the
  # recent tags into reach. Only when the clone is actually shallow: passing
  # --depth to a full repository would truncate its history instead.
  if [ "$(git -C "$SRC" rev-parse --is-shallow-repository 2>/dev/null)" = true ]; then
    git -C "$SRC" fetch origin --tags --force --depth=500 >/dev/null 2>&1 || true
  else
    git -C "$SRC" fetch origin --tags --force >/dev/null 2>&1 || true
  fi
  printf '%s\n%s\n' \
    "$(git -C "$SRC" describe --tags --always --dirty 2>/dev/null || echo unknown)" \
    "$(git -C "$SRC" rev-parse --short HEAD 2>/dev/null || echo unknown)" > "$SRC/AHV_VERSION"
  log "OK Version bake → $(sed -n 1p "$SRC/AHV_VERSION") ($(sed -n 2p "$SRC/AHV_VERSION"))"
fi

mkdir -p "$AHV_BIN"

WRAPPER="$AHV_HOME/bin/ahv"
mkdir -p "$AHV_HOME/bin"

# Wrapper and bot adapter ship as files in the repo, not as a copy embedded
# here. An inline heredoc drifts silently: the version this installer wrote
# lost the bot subcommands entirely, so a fresh install had no `ahv run`,
# `ahv models`, or `ahv doctor` while the servers we had patched by hand kept
# working. Copying the tracked files means what we test is what users get.
SRC_WRAPPER="$SRC/scripts/prod/ahv-wrapper.sh"
SRC_BOT="$SRC/scripts/prod/ahv-bot.mjs"
[ -f "$SRC_WRAPPER" ] || fail "thiếu $SRC_WRAPPER — repo không đầy đủ"
[ -f "$SRC_BOT" ] || fail "thiếu $SRC_BOT — repo không đầy đủ"

install -m 755 "$SRC_WRAPPER" "$WRAPPER"
sed -i.bak -e "s|__AHV_SRC__|$SRC|g" "$WRAPPER" && rm -f "$WRAPPER.bak"
# `cmd && fail` would abort the whole installer under `set -e` on the common
# path where grep finds nothing.
if grep -q '__AHV_SRC__' "$WRAPPER"; then
  fail "wrapper còn placeholder chưa thay"
fi
# Checking only for leftover placeholders is not enough: a wrapper from an older
# tree hardcodes an absolute path, so substitution finds nothing to replace and
# the guard passes while FORK still points at the machine it was authored on.
WRAPPER_FORK="$(sed -n 's/^FORK="\(.*\)"$/\1/p' "$WRAPPER" | head -1)"
if [ "$WRAPPER_FORK" != "$SRC" ]; then
  fail "wrapper trỏ sai source: '$WRAPPER_FORK' (phải là '$SRC')"
fi
chmod +x "$WRAPPER"

install -m 755 "$SRC_BOT" "$AHV_HOME/bin/ahv-bot.mjs"
log "OK Bot adapter → $AHV_HOME/bin/ahv-bot.mjs"

ln -sfn "$WRAPPER" "$AHV_BIN/ahv"
log "OK Wrapper → $WRAPPER"
log "OK Symlink → $AHV_BIN/ahv"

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
echo "  Update sau này: ${BOLD}ahv update${RESET}"
echo ""
