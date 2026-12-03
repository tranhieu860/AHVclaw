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
# Yêu cầu: bash, git, Node.js theo engines.node của tag, ~3GB disk.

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

if ! command -v node >/dev/null 2>&1; then
  fail "Cần Node.js. Với lõi hiện tại, cài Node 24 mới nhất qua nvm:
    curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.1/install.sh | bash
    exec \$SHELL -l && nvm install 24"
fi

mkdir -p "$AHV_HOME"

if [ -d "$SRC/.git" ]; then
  log "Đã có source tại $SRC — pull latest..."
  cd "$SRC"
  # `pnpm install` rewrites pnpm-lock.yaml, so a previous install leaves the
  # tree dirty and every later install would skip its own upgrade. Restore just
  # that file; anything else dirty is a real local edit.
  git checkout -- pnpm-lock.yaml 2>/dev/null || true
  if ! git diff --quiet || ! git diff --cached --quiet; then
    git status --short >&2
    fail "Source có thay đổi chưa commit tại $SRC. Chạy 'git -C $SRC stash' rồi cài lại. Dừng ở đây thay vì cài đè bản cũ và báo thành công."
  fi
  # --force: a tag that was rolled back and re-cut (the release pipeline does
  # exactly that when a smoke test fails) would otherwise be refused forever
  # with "would clobber existing tag", wedging every later install on this
  # clone. The wrapper's `ahv update` already fetches this way.
  git fetch origin --tags --force
  git checkout "$AHV_BRANCH"
  # A tag is not a branch: pulling one fails, and there is nothing to pull.
  if git show-ref --verify --quiet "refs/heads/$AHV_BRANCH"; then
    git pull --ff-only origin "$AHV_BRANCH"
  fi
else
  log "Clone $AHV_REPO_URL → $SRC (khoảng 100MB)..."
  git clone --branch "$AHV_BRANCH" --depth 1 "$AHV_REPO_URL" "$SRC"
  cd "$SRC"
fi

# A cold install has no workspace dependencies yet. Node's npm installation
# carries semver, so the check can run before starting the selected pnpm.
node -e '
  const { createRequire } = require("node:module")
  const { realpathSync } = require("node:fs")
  let semver
  try {
    semver = require("semver")
  } catch (error) {
    if (error.code !== "MODULE_NOT_FOUND") throw error
    const npm = process.argv[1]
    if (!npm) throw new Error("Cần npm đi kèm Node.js để kiểm engines.node khi cài sạch.")
    semver = createRequire(realpathSync(npm))("semver")
  }
  const manifests = [require("./apps/cli/package.json"), require("./package.json")]
  const ranges = new Set(manifests.map(manifest => manifest.engines?.node))
  ranges.delete(undefined)
  for (const range of ranges) {
    if (typeof range !== "string" || !range.trim() || !semver.validRange(range)) {
      throw new Error("engines.node không hợp lệ ở bản đã chọn.")
    }
    if (!semver.satisfies(process.versions.node, range)) {
      throw new Error(`Node.js ${process.version} không thỏa engines.node ${range}.`)
    }
  }
' "$(command -v npm || true)" || fail "Kiểm tra Node của bản đã chọn thất bại. Nâng cấp: nvm install 24 && nvm use 24"

PACKAGE_MANAGER="$(node -p 'require("./package.json").packageManager || ""')"
case "$PACKAGE_MANAGER" in
  pnpm@?*) ;;
  *) fail "packageManager của bản đã chọn phải khai pnpm@<version>" ;;
esac
PNPM=(pnpm)
if command -v corepack >/dev/null 2>&1; then
  PNPM=(corepack pnpm)
  if ! command -v pnpm >/dev/null 2>&1; then
    corepack enable pnpm 2>/dev/null || fail "corepack enable fail — cài $PACKAGE_MANAGER: npm i -g $PACKAGE_MANAGER"
  fi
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
