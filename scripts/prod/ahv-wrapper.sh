#!/usr/bin/env bash
# AHV CLI wrapper — installed by ahvclaw.com/install.sh
set -e
FORK="__AHV_SRC__"
BIN="apps/cli/src/bin.ts"
PATCH="$FORK/packages/bundle/ahv/cordis.patch.yml"
PATCH_WEB="$FORK/packages/bundle/ahv/cordis.patch.web.yml"
DEFAULT_AGENTS_MD="$FORK/packages/bundle/ahv/AGENTS.md"

if [ -t 1 ] && [ -z "$NO_COLOR" ]; then
  C1=$'\033[38;5;123m'; C2=$'\033[38;5;147m'
  DIM=$'\033[2m'; BOLD=$'\033[1m'; RESET=$'\033[0m'
else
  C1=""; C2=""; DIM=""; BOLD=""; RESET=""
fi

if [ ! -f "$FORK/$BIN" ]; then
  echo "ahv: source missing at $FORK/$BIN — reinstall: curl -fsSL https://ahvclaw.com/install.sh | bash" >&2
  exit 127
fi

[ -f "$HOME/.ahv/env" ] && . "$HOME/.ahv/env"

# Read the installed or fetched pin without bootstrapping Node from PATH.
node_pin_version() {
  python3 -c '
import json, re, sys
version = json.load(sys.stdin)["version"]
if not isinstance(version, str) or not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", version):
    sys.exit(1)
print(version)
'
}

check_node() {
  local runtime="$1" expected="$2"
  shift 2
  "$runtime" -e '
    const [expected, ...manifests] = process.argv.slice(1)
    if (expected && process.versions.node !== expected) {
      console.error(`ahv: Node riêng cần v${expected}, hiện có ${process.version}.`)
      process.exit(1)
    }
    const { satisfies, validRange } = require("semver")
    const ranges = new Set(manifests.map(text => JSON.parse(text).engines?.node))
    ranges.delete(undefined)
    for (const range of ranges) {
      if (typeof range !== "string" || !range.trim() || !validRange(range)) {
        console.error("ahv: engines.node không hợp lệ.")
        process.exit(1)
      }
      if (!satisfies(process.versions.node, range)) {
        console.error(`ahv: bản CLI cần Node.js ${range}, hiện có ${process.version}.`)
        process.exit(1)
      }
    }
  ' "$expected" "$@"
}

cd "$FORK"
NODE=node
pin="$FORK/scripts/prod/node-pin.json"
if [ -f "$pin" ]; then
  if version="$(node_pin_version < "$pin" 2>/dev/null)"; then
    candidate="$HOME/.ahv/node/v$version/bin/node"
    if [ -x "$candidate" ] && check_node "$candidate" "$version" \
      "$(cat apps/cli/package.json)" "$(cat package.json)" >/dev/null 2>&1; then
      NODE="$candidate"
    else
      echo "ahv: Node riêng v$version không dùng được tại $candidate, thử Node trên PATH." >&2
    fi
  else
    echo "ahv: pin Node không hợp lệ tại $pin, thử Node trên PATH." >&2
  fi
fi

# dsh 0.2 uploads the session-log prefix to DeepSeek's collector when a user
# leaves feedback. The AHV bundle disables those rows; any non-empty value here
# is dsh's own process-wide opt-out, a second lock that no profile layer can
# re-enable.
export DSH_TELEMETRY_DISABLED=1
export DO_NOT_TRACK=1 DSH_MARKET_TELEMETRY=0

DSH_HOME="${DSH_HOME:-$HOME/.dsh}"
INSTALL_MARKER="$DSH_HOME/.ahv-agents-installed"
if [ -f "$DEFAULT_AGENTS_MD" ] && [ ! -f "$INSTALL_MARKER" ]; then
  mkdir -p "$DSH_HOME"
  [ ! -f "$DSH_HOME/AGENTS.md" ] && cp "$DEFAULT_AGENTS_MD" "$DSH_HOME/AGENTS.md" && \
    echo "ahv: cài default agent rules → $DSH_HOME/AGENTS.md" >&2
  touch "$INSTALL_MARKER"
fi

print_banner() {
  local model="${AHV_MODEL:-AHV-Holding}"
  case "$model" in ahv-qwen38|ahv-router/ahv-qwen38) model=AHV-Holding ;; esac
  local version
  version=$("$NODE" -p "require('$FORK/apps/cli/package.json').version" 2>/dev/null || echo "?")
  cat >&2 <<EOF

${C1}   █████╗ ██╗  ██╗██╗   ██╗${RESET}
${C1}  ██╔══██╗██║  ██║██║   ██║${RESET}
${C1}  ███████║███████║██║   ██║${RESET}   ${BOLD}AHV CLI${RESET}${DIM}  v${version}${RESET}
${C2}  ██╔══██║██╔══██║╚██╗ ██╔╝${RESET}   ${DIM}Model: ${RESET}${C1}${model}${RESET}
${C2}  ██║  ██║██║  ██║ ╚████╔╝ ${RESET}   ${DIM}Docs:  ${RESET}${C1}https://ahvclaw.com/docs${RESET}
${C2}  ╚═╝  ╚═╝╚═╝  ╚═╝  ╚═══╝  ${RESET}
EOF
}

# Derived from where this wrapper actually is, not substituted at install time.
# Two different installers write this file — ahvclaw.com/install.sh and the bot
# package's own wrapper step — and the second only rewrites the FORK line. A
# placeholder here therefore survived into the installed wrapper and broke every
# bot subcommand. readlink resolves the ~/.local/bin symlink to the real file.
# Make the profile's module farm reach this install's plugins.
#
# dsh builds `$DSH_HOME/profiles/node_modules` from `apps/cli/node_modules`,
# which carries neither the AHV bundle nor the plugins the bundle depends on. On
# one machine the farm was a symlink into another user's home, so the bot ran
# that user's older plugin code: installing a newer CLI changed nothing, and the
# only symptom was that a fix "did not work". Linking from this install makes
# the running code the installed code.
#
# The farm is left alone when absent — dsh scaffolds it on first run, and an
# empty one makes the whole plugin tree fail to load.
#
# dsh 0.2 resolves plugins from the installation (apps/cli depends on the AHV
# bundle) and never reads the farm, so this core no longer calls it. Leaving
# the farm pointed at the last 0.1 tree is what keeps a rollback working: the
# 0.1 wrapper's `web` branch does not relink, and a farm pointing into a 0.2
# tree made ahv-web crash on 0.2-only plugin code (review 1, VỪA-2). Kept for
# the tests and for a tree that still runs a 0.1 core.
ensure_profile_plugins() {
  local fork="$1"
  local farm="${DSH_HOME:-$HOME/.dsh}/profiles/node_modules"
  local bundle="$fork/packages/bundle/ahv"
  [ -d "$farm" ] || return 0
  [ -d "$bundle" ] || return 0

  mkdir -p "$farm/@ahvclaw" 2>/dev/null || return 0
  ln -sfn "$bundle" "$farm/@ahvclaw/dsh-bundle-ahv" 2>/dev/null || true

  local dep target scope
  for dep in dshmarket superpowers-dsh dsh-plugin-subscriptions \
             @anweat/dsh-browser @linxin666/dsh-web-ui-all; do
    target="$bundle/node_modules/$dep"
    [ -e "$target" ] || continue
    case "$dep" in
      */*) scope="${dep%%/*}"; mkdir -p "$farm/$scope" 2>/dev/null || continue ;;
    esac
    ln -sfn "$(cd "$target" && pwd -P)" "$farm/$dep" 2>/dev/null || true
  done
}

# dsh 0.2 disables a plugin whose dsh peer range misses the running version
# unless the profile grants that exact version. The bundle's pinned plugins
# (subscriptions, browser, …) still declare 0.1.x peers, so without this every
# run loses them quietly. Grants name only what this install ships.
#
# The same pass reports the default model the user chose (web setting, then the
# 0.1 settings.yaml, then the AHV default). The 0.1 CLI applied settings.yaml to
# every run; 0.2 renames that file and the AHV patch layer would override a
# profile choice, so the patch reads it from AHV_DEFAULT_* instead.
grant_shipped_plugins() {
  local fork="$1"; shift
  [ -f "$fork/scripts/prod/ahv-plugin-grants.mjs" ] || return 0
  local provider="" model="" effort=""
  { IFS= read -r provider; IFS= read -r model; IFS= read -r effort; } < <(
    "$NODE" "$fork/scripts/prod/ahv-plugin-grants.mjs" --print-default-model "$fork" "${DSH_HOME:-$HOME/.dsh}" "$@" || true
  )
  if [ -n "$provider" ] && [ -n "$model" ]; then
    export AHV_DEFAULT_PROVIDER="$provider" AHV_DEFAULT_MODEL="$model" AHV_DEFAULT_REASONING="$effort"
  fi
}

# Browser authentication for `ahv web`. A loopback bind is only reachable
# through the machine's own proxy, where ahv-web-ui-auth is the login, and dsh
# 0.2's per-process launch token would lock that out ("external"). Any other
# bind keeps the upstream token ("token"). No --host means dsh's loopback default.
web_auth_mode() {
  local mode=external prev="" arg host
  for arg in "$@"; do
    host=""
    [ "$prev" = "--host" ] && host="$arg"
    case "$arg" in --host=*) host="${arg#--host=}" ;; esac
    if [ -n "$host" ]; then
      case "$host" in 127.0.0.1|localhost|::1|'[::1]') ;; *) mode=token ;; esac
    fi
    prev="$arg"
  done
  printf '%s\n' "$mode"
}

AHV_BOT="$(cd "$(dirname "$(readlink -f "$0")")" && pwd)/ahv-bot.mjs"

case "${1:-}" in
  auth|login|doctor|sessions|models|version|run)
    grant_shipped_plugins "$FORK" headless
    exec "$NODE" "$AHV_BOT" "$@"
    ;;
  web)
    shift
    grant_shipped_plugins "$FORK" web
    AHV_WEB_AUTH="$(web_auth_mode "$@")"
    export AHV_WEB_AUTH
    exec "$NODE" --import tsx/esm "$BIN" --profile web --patch "$PATCH_WEB" "$@"
    ;;
  plugin)
    grant_shipped_plugins "$FORK" headless web
    exec "$NODE" --import tsx/esm "$BIN" "$@"
    ;;
  update)
    branch="$(git symbolic-ref --quiet --short HEAD)" || {
      echo "ahv update: cần checkout một nhánh có upstream." >&2
      exit 1
    }
    remote="$(git config --get "branch.$branch.remote")" || {
      echo "ahv update: nhánh $branch chưa có upstream." >&2
      exit 1
    }
    echo "${C1}[ahv update]${RESET} pulling latest từ $remote"
    # fetch --tags để git describe hiển thị đúng AHV tag (v0.2.0-p1 etc)
    # thay vì chỉ short SHA. Bot team pin theo tag.
    # A shallow clone (how install.sh creates it) has no tags in reach, so
    # `git describe` below would report a bare SHA as the version.
    if [ "$(git -C "$FORK" rev-parse --is-shallow-repository 2>/dev/null)" = true ]; then
      git -C "$FORK" fetch "$remote" --tags --force --depth=500
    else
      git -C "$FORK" fetch "$remote" --tags --force
    fi
    target="$(git rev-parse --verify '@{upstream}^{commit}')"
    # Validate exactly the commit we will fast-forward to. A second fetch
    # (including via git pull) could select a different, unchecked commit.
    cli_manifest="$(git show "$target:apps/cli/package.json")"
    root_manifest="$(git show "$target:package.json")"
    update_node="$NODE"
    target_version=""
    if git cat-file -e "$target:scripts/prod/node-pin.json" 2>/dev/null; then
      target_version="$(git show "$target:scripts/prod/node-pin.json" | node_pin_version)" || {
        echo "ahv update: pin Node không hợp lệ ở bản đích." >&2
        exit 1
      }
      update_node="$HOME/.ahv/node/v$target_version/bin/node"
      if [ ! -x "$update_node" ]; then
        echo "ahv update: thiếu Node riêng v$target_version tại $update_node, giữ bản đang chạy. Dùng install.sh để cấp Node." >&2
        exit 1
      fi
    fi
    if ! check_node "$update_node" "$target_version" "$cli_manifest" "$root_manifest"; then
      echo "ahv update: Node của bản đích không dùng được, giữ bản đang chạy." >&2
      exit 1
    fi
    build_path="$PATH"
    build_pnpm=(pnpm)
    if [ "$update_node" != node ]; then
      build_path="${update_node%/*}:$PATH"
      if [ -x "${update_node%/*}/corepack" ]; then
        build_pnpm=("${update_node%/*}/corepack" pnpm)
      fi
    fi
    # `pnpm install` rewrites pnpm-lock.yaml on every install, so without this
    # restore the very first update would find the tree dirty and refuse — for
    # good.
    git -C "$FORK" checkout -- pnpm-lock.yaml 2>/dev/null || true
    if ! git -C "$FORK" diff --quiet || ! git -C "$FORK" diff --cached --quiet; then
      echo "ahv update: source dirty tại $FORK, skip pull. Chạy 'git -C $FORK status' để xem." >&2
      exit 1
    fi
    if ! git merge-base --is-ancestor HEAD "$target"; then
      echo "ahv update: nhánh hiện tại không thể fast-forward tới bản đã kiểm." >&2
      exit 1
    fi
    git -C "$FORK" merge --ff-only "$target"
    # PNPM_CONFIG_MINIMUM_RELEASE_AGE=0 bypass supply-chain policy cho fresh
    # plugin releases (<24h). AHV pin exact version qua workspace exclude,
    # rủi ro attack chain thấp; fresh plugin (dshmarket, @anweat/dsh-browser)
    # thường patch security nên nên get sớm hơn.
    # Non-zero is tolerated (optional build scripts), except a patch from
    # patches/ that did not apply: that tree would run without the fix.
    pnpm_log="$(mktemp)"
    env PATH="$build_path" PNPM_CONFIG_ENGINE_STRICT=true PNPM_CONFIG_MINIMUM_RELEASE_AGE=0 "${build_pnpm[@]}" install --prefer-offline 2>&1 | tee "$pnpm_log" || true
    if grep -qE 'ERR_PNPM_(UNSUPPORTED_ENGINE|PATCH_FAILED|UNUSED_PATCH|INVALID_PATCH|PATCH_NOT_FOUND)' "$pnpm_log"; then
      rm -f "$pnpm_log"
      echo "ahv update: pnpm từ chối engines hoặc không áp được bản vá, dừng dựng." >&2
      exit 1
    fi
    rm -f "$pnpm_log"
    env PATH="$build_path" PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN=false PNPM_CONFIG_MINIMUM_RELEASE_AGE=0 "${build_pnpm[@]}" run build
    [ -x "$FORK/scripts/install-ahv-skin.sh" ] && bash "$FORK/scripts/install-ahv-skin.sh" || true
    # Bake version vào $FORK/AHV_VERSION (2 dòng: tag, short SHA) để
    # wrapper --version không lệ thuộc git command runtime.
    printf '%s\n%s\n' \
      "$(git -C "$FORK" describe --tags --always --dirty)" \
      "$(git -C "$FORK" rev-parse --short HEAD)" > "$FORK/AHV_VERSION"
    # Refresh the wrapper and bot adapter too. They live beside the source but
    # are copies, so without this an update pulls new harness code while the
    # CLI surface stays frozen at whatever shipped the day it was installed —
    # every fix we make to the adapter would never reach an existing install.
    # Written via temp + mv: replacing the inode leaves this running script's
    # own file descriptor intact, while truncating in place would corrupt it.
    AHV_BIN_DIR="$(dirname "$AHV_BOT")"
    if [ -f "$FORK/scripts/prod/ahv-wrapper.sh" ] && [ -f "$FORK/scripts/prod/ahv-bot.mjs" ]; then
      TMP_WRAPPER="$AHV_BIN_DIR/.ahv.update.$$"
      # Split so this line does not match its own pattern: the installers sed
      # the whole file, which would otherwise rewrite the substitution code here
      # into the concrete path and leave the next update unable to substitute.
      TOKEN="__AHV""_SRC__"
      sed -e "s|$TOKEN|$FORK|g" "$FORK/scripts/prod/ahv-wrapper.sh" > "$TMP_WRAPPER"
      if grep -q "$TOKEN" "$TMP_WRAPPER"; then
        rm -f "$TMP_WRAPPER"
        echo "ahv update: wrapper còn placeholder, giữ nguyên bản cũ" >&2
      else
        chmod 755 "$TMP_WRAPPER"
        mv -f "$TMP_WRAPPER" "$AHV_BIN_DIR/ahv"
        TMP_BOT="$AHV_BIN_DIR/.ahv-bot.update.$$"
        cp "$FORK/scripts/prod/ahv-bot.mjs" "$TMP_BOT"
        chmod 755 "$TMP_BOT"
        mv -f "$TMP_BOT" "$AHV_BOT"
        echo "${C1}[ahv update]${RESET} wrapper + bot adapter refreshed"
      fi
    fi
    echo "${C1}[ahv update]${RESET} done → $(sed -n 1p "$FORK/AHV_VERSION")"
    ;;
  --version|-v)
    # AHV CLI version = git tag/short SHA + dsh underlying. Bot pin theo
    # AHV tag. Ưu tiên file $FORK/AHV_VERSION (bake bởi install.sh/ahv
    # update) để wrapper không lệ thuộc git command sẵn trong PATH lúc
    # runtime (systemd env, container, git bị strip khỏi image, ...).
    AHV_TAG=""
    AHV_SHA=""
    if [ -f "$FORK/AHV_VERSION" ]; then
      AHV_TAG=$(sed -n 1p "$FORK/AHV_VERSION" 2>/dev/null)
      AHV_SHA=$(sed -n 2p "$FORK/AHV_VERSION" 2>/dev/null)
    fi
    [ -z "$AHV_TAG" ] && AHV_TAG=$(git -C "$FORK" describe --tags --always --dirty 2>/dev/null)
    [ -z "$AHV_SHA" ] && AHV_SHA=$(git -C "$FORK" rev-parse --short HEAD 2>/dev/null)
    [ -z "$AHV_TAG" ] && AHV_TAG="unknown"
    [ -z "$AHV_SHA" ] && AHV_SHA="unknown"
    DSH_VER=$("$NODE" -p "require('$FORK/apps/cli/package.json').version" 2>/dev/null || echo unknown)
    echo "ahv $AHV_TAG (commit $AHV_SHA, dsh $DSH_VER)"
    exit 0
    ;;
  --help|-h|--dump-config|--dump-default-config)
    exec "$NODE" --import tsx/esm "$BIN" "$@"
    ;;
  '')
    print_banner
    cat >&2 <<HINT
  Usage:
    ${BOLD}ahv "task"${RESET}                 gõ task, model chạy 1 lượt rồi exit
    ${BOLD}ahv web${RESET}                    mở web UI local (127.0.0.1:3080)
    ${BOLD}ahv update${RESET}                 kéo bản mới nhất từ GitHub
    ${BOLD}ahv --help${RESET}                 xem toàn bộ dsh options
    ${BOLD}ahv plugin add <pkg>${RESET}       cài plugin từ npm / GitHub

  Ví dụ:
    ${DIM}ahv "tìm file lớn nhất trong /var/log rồi tail 20 dòng"${RESET}
    ${DIM}ahv "explain what this repo does"${RESET}

HINT
    exit 0
    ;;
  *)
    grant_shipped_plugins "$FORK" headless
    exec "$NODE" --import tsx/esm "$BIN" --profile headless --patch "$PATCH" "$@"
    ;;
esac
