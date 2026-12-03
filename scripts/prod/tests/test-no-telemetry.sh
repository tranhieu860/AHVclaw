#!/usr/bin/env bash
# AHV disables upstream telemetry and dshmarket's anonymous heartbeat.
#
# dsh 0.2 turned session telemetry on by default (FEEDBACK_ONLY): one thumbs
# up/down in the web uploaded the session-log prefix to DeepSeek's collector.
# Compose the real wrapper and direct profiles and exercise the installed
# market heartbeat with a loopback receiver.
# Usage: test-no-telemetry.sh [tree] [--strict]   (--strict: an uninstalled tree fails)
set -uo pipefail
ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"; STRICT=0
HERE="$(cd "$(dirname "$0")" && pwd)"
for a in "$@"; do case "$a" in --strict) STRICT=1 ;; *) ROOT="$a" ;; esac; done
fail=0
if [ ! -d "$ROOT/node_modules" ]; then
  echo "  $([ $STRICT = 1 ] && echo FAIL || echo SKIP)  tree not installed ($ROOT)"; exit $STRICT
fi
grep -q '^export DSH_TELEMETRY_DISABLED=1$' "$ROOT/scripts/prod/ahv-wrapper.sh" \
  && echo "  PASS  wrapper exports DSH_TELEMETRY_DISABLED" || { echo "  FAIL  wrapper does not export DSH_TELEMETRY_DISABLED"; fail=1; }
grep -q '^export DO_NOT_TRACK=1 DSH_MARKET_TELEMETRY=0$' "$ROOT/scripts/prod/ahv-wrapper.sh" \
  && echo "  PASS  wrapper exports dshmarket opt-outs" || { echo "  FAIL  wrapper does not export dshmarket opt-outs"; fail=1; }
timeout 20 node "$HERE/helpers/check-market-telemetry.mjs" "$ROOT" || fail=1
home="$(mktemp -d)"; trap 'rm -rf "$home"' EXIT
dump_profile() {
  (cd "$ROOT" && env -u DSH_TELEMETRY_DISABLED HOME="$home" DSH_HOME="$home/.dsh" \
    timeout 120 node --import tsx/esm apps/cli/src/bin.ts "$@" --dump-config 2>/dev/null)
}

check_profile() { # label, rows..., -- dsh args
  local label="$1"; shift; local rows=(); while [ "$1" != "--" ]; do rows+=("$1"); shift; done; shift
  local dump state
  dump="$(dump_profile "$@")" || { echo "  FAIL  $label: dump-config failed"; fail=1; return; }
  for row in "${rows[@]}"; do
    state="$(printf '%s\n' "$dump" | python3 -c '
import re,sys
s=sys.stdin.read(); m=re.search(r"- id: "+re.escape(sys.argv[1])+r"\n((?:  .*\n)*)", s)
print("absent" if not m else ("disabled" if "disabled: true" in m.group(1) else "ENABLED"))' "$row")"
    if [ "$state" = disabled ]; then echo "  PASS  $label: $row disabled"; else echo "  FAIL  $label: $row is $state (renamed upstream? re-check what now sends data out)"; fail=1; fi
  done
}

add_voice_bundles() {
  python3 - "$home/.dsh/profiles/$1/package.json" <<'PY_PROFILE'
import json
from pathlib import Path
import sys
path = Path(sys.argv[1])
profile = json.loads(path.read_text())
profile["dsh"]["profile"]["bundles"].extend([
    "@deepseek-ai/dsh-experimental-voice-input-bundle",
    "@deepseek-ai/dsh-read-aloud-bundle",
])
path.write_text(json.dumps(profile, indent=2) + "\n")
PY_PROFILE
}
web_rows=(session-telemetry-otel otel session-log-deepseek deepseek-account deepseek-auth plugin-package-inventory-deepseek
  ui-settings-account ui-account-notifications llm-deepseek llm-deepseek-account web-search-deepseek web-deepseek-api
  desktop-product-telemetry product-analytics)
check_profile web "${web_rows[@]}" -- \
  --profile web --patch packages/bundle/ahv/cordis.patch.web.yml
check_profile ahv-web "${web_rows[@]}" -- --profile ahv-web
for profile in web ahv-web; do
  if ! add_voice_bundles "$profile"; then
    echo "  FAIL  $profile: could not add optional voice bundles"
    fail=1
  fi
done
voice_rows=(speech-to-text-deepseek text-to-speech-deepseek)
check_profile web-with-voice "${voice_rows[@]}" -- \
  --profile web --patch packages/bundle/ahv/cordis.patch.web.yml
check_profile ahv-web-with-voice "${voice_rows[@]}" -- --profile ahv-web
check_profile bot session-telemetry-otel otel session-log-deepseek deepseek-account deepseek-auth plugin-package-inventory-deepseek llm-deepseek llm-deepseek-account web-search-deepseek web-deepseek-api -- \
  --profile headless --patch packages/bundle/ahv/cordis.patch.yml --patch packages/bundle/ahv/cordis.patch.bot.yml
exit $fail
