#!/usr/bin/env bash
# AHV CLI wrapper — installed by ahvclaw.com/install.sh
set -e
FORK="__AHV_SRC__"
INSTALL_SOURCE=""
INSTALL_BIN=""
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

# Locate the pinned executable even if PATH has no working Node or Python.
# Only the candidate's JSON check decides whether to use it.
pinned_node() {
  local pin="$1" version candidate actual
  version="$(tr '\n\r' '  ' < "$pin" | sed -nE 's/.*"version"[[:space:]]*:[[:space:]]*"([0-9]+\.[0-9]+\.[0-9]+)".*/\1/p')"
  [ -n "$version" ] || return 1
  candidate="$HOME/.ahv/node/v$version/bin/node"
  [ -x "$candidate" ] || return 1
  actual="$("$candidate" -p '(() => {
    try {
      const pin = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"))
      return pin.version === process.versions.node ? process.versions.node : null
    } catch { process.exit(1) }
  })()' "$pin" 2>/dev/null)" || return 1
  [ "$actual" = "$version" ] || return 1
  printf '%s\n' "$candidate"
}

cd "$FORK"
NODE=node
pin="$FORK/scripts/prod/node-pin.json"
if [ -f "$pin" ]; then
  NODE="$(pinned_node "$pin")" || NODE=node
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
  version=$("$NODE" -p 'require(process.argv[1]).version' "$FORK/apps/cli/package.json" 2>/dev/null || echo "?")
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

if [ -n "$INSTALL_BIN" ]; then
  AHV_BOT="$INSTALL_BIN/ahv-bot.mjs"
elif [ -n "$INSTALL_SOURCE" ]; then
  AHV_BOT="$FORK/../bin/ahv-bot.mjs"
else
  AHV_BOT="$(cd "$(dirname "$(readlink -f "$0")")" && pwd)/ahv-bot.mjs"
fi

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
    exec bash "$FORK/scripts/prod/install.sh" --update "${INSTALL_SOURCE:-$FORK}"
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
    DSH_VER=$("$NODE" -p 'require(process.argv[1]).version' "$FORK/apps/cli/package.json" 2>/dev/null || echo unknown)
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
