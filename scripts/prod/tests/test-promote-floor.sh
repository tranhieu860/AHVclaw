#!/usr/bin/env bash
# promote.sh never moves stable under the store-safe floor ("sàn an toàn kho").
#
# 30/09: v0.2.49 and v0.2.53–v0.2.55 drop an account from the store when
# refreshing its token fails; v0.2.56 is the first that keeps them all.
# Promoting an older tag is a rollback of stable, so promote.sh refuses a tag
# under channels.json's "store_floor" (the CMS writes it), or under v0.2.56
# when that is unset or unreadable. Runs on temp channel dirs only.
set -uo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
PROMOTE="$HERE/../promote.sh"
fails=0
tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT

setup() { # dir, channels-json
  rm -rf "$1"; mkdir -p "$1"
  for t in v0.2.49 v0.2.54 v0.2.55 v0.2.56 v0.2.57; do
    printf '{"version": "%s", "packages": {}}\n' "$t" > "$1/$t.json"
  done
  [ -n "$2" ] && printf '%s\n' "$2" > "$1/channels.json"
  return 0
}
stable() { python3 -c 'import json,sys; print(json.load(open(sys.argv[1])).get("stable"))' "$1/channels.json" 2>/dev/null; }
expect() { # name, want-rc(0|1), dir, tag, want-stable
  local out rc
  out="$(bash "$PROMOTE" "$4" "$3" 2>&1)"; rc=$?
  if { [ "$2" = 0 ] && [ "$rc" = 0 ]; } || { [ "$2" = 1 ] && [ "$rc" != 0 ]; }; then
    if [ "$(stable "$3")" = "$5" ]; then printf '  PASS  %s\n' "$1"; return; fi
  fi
  printf '  FAIL  %s (rc=%s stable=%s) %s\n' "$1" "$rc" "$(stable "$3")" "$out"; fails=$((fails + 1))
}

d="$tmp/a"
setup "$d" '{"stable": "v0.2.56", "canary": "v0.2.56", "store_floor": "v0.2.56"}'
for t in v0.2.49 v0.2.54 v0.2.55; do expect "refuses $t under the published floor" 1 "$d" "$t" v0.2.56; done
expect "promotes the floor tag itself" 0 "$d" v0.2.56 v0.2.56
expect "promotes above the floor" 0 "$d" v0.2.57 v0.2.57
if grep -q '"store_floor": "v0.2.56"' "$d/channels.json"; then printf '  PASS  keeps store_floor in channels.json\n'; else printf '  FAIL  store_floor lost\n'; fails=$((fails + 1)); fi
# Successful promotes now prune expired releases; recreate this input so the
# next assertion exercises the floor refusal rather than a missing manifest.
printf '{"version":"v0.2.49","packages":{}}\n' > "$d/v0.2.49.json"
out="$(bash "$PROMOTE" v0.2.49 "$d" 2>&1)"
if printf '%s' "$out" | grep -q 'under the store-safe floor v0.2.56' && ! grep -q v0.2.49 "$d/manifest.json" 2>/dev/null; then
  printf '  PASS  says why, and manifest.json is untouched\n'
else printf '  FAIL  reason/manifest: %s\n' "$out"; fails=$((fails + 1)); fi

d="$tmp/b"
setup "$d" '{"stable": "v0.2.56", "canary": "v0.2.56"}'
expect "no store_floor: default v0.2.56 applies" 1 "$d" v0.2.49 v0.2.56
setup "$d" '{"stable": "v0.2.56", "store_floor": "v0.2.4５"}'
expect "junk store_floor: default applies, never no floor" 1 "$d" v0.2.55 v0.2.56
setup "$d" 'not json'
expect "unreadable channels.json: default applies" 1 "$d" v0.2.49 ""
setup "$d" '{"stable": "v0.2.56", "store_floor": "v0.2.49"}'
expect "a floor lowered in the CMS lets promote.sh go down" 0 "$d" v0.2.49 v0.2.49
setup "$d" '{"stable": "v0.2.56", "store_floor": "v0.2.57"}'
expect "a higher published floor wins" 1 "$d" v0.2.56 v0.2.56
setup "$d" '{"stable": "v0.2.56"}'
printf '{"version": "v0.2.4５", "packages": {}}\n' > "$d/v0.2.4５.json"
expect "a non-ASCII tag is refused" 1 "$d" "v0.2.4５" v0.2.56

# release-cli.sh writes canary_next with the same rule: run its channels.json step as is.
step="$tmp/canary-step.py"
sed -n '/^python3 - "$RELEASE_DIR\/channels.json" "$next" <<.PY./,/^PY$/p' "$HERE/../release-cli.sh" | sed '1d;$d' > "$step"
release_step() { # name, want-rc(0|1), channels-json ("" = no file), tag, want "stable canary canary_next store_floor" ("same" = file untouched)
  local rc got want="$5" file
  file="$(mktemp -d "$tmp/step.XXXXXX")/c.json"; [ -z "$3" ] || printf '%s\n' "$3" > "$file"
  python3 "$step" "$file" "$4" > "$tmp/step.log" 2>&1; rc=$?; [ "$rc" = 0 ] || rc=1
  if [ "$want" = same ]; then got="$(cat "$file")"; want="$3"
  else got="$(python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); print(*(d.get(k) for k in ("stable","canary","canary_next","store_floor")))' "$file" 2>&1)"; fi
  if [ -s "$step" ] && [ "$rc" = "$2" ] && [ "$got" = "$want" ]; then printf '  PASS  %s\n' "$1"
  else printf '  FAIL  %s (rc=%s) %s\n' "$1" "$rc" "$got"; fails=$((fails + 1)); fi
}
release_step "release-cli.sh refuses a canary under the floor" 1 '{"stable": "v0.2.56", "canary": "v0.2.56", "store_floor": "v0.2.57"}' v0.2.56 same
release_step "a release only waits for canary, and keeps store_floor" 0 '{"stable": "v0.2.56", "canary": "v0.2.57", "store_floor": "v0.2.56"}' v0.2.58 "v0.2.56 v0.2.57 v0.2.58 v0.2.56"
release_step "a second release replaces the waiting tag" 0 '{"stable": "v0.2.56", "canary": "v0.2.57", "canary_next": "v0.2.58"}' v0.2.59 "v0.2.56 v0.2.57 v0.2.59 None"
if grep -q 'WARNING: v0.2.58 never reached canary' "$tmp/step.log"; then printf '  PASS  and says which tag never got there\n'; else printf '  FAIL  no warning about the replaced tag\n'; fails=$((fails + 1)); fi
release_step "unreadable channels.json stops the release" 1 '{"stable": "v0.2.56",' v0.2.58 same
release_step "channels.json that is not an object stops the release" 1 '[]' v0.2.58 same
release_step "a brand-new channel starts on the released tag" 0 '' v0.2.58 "v0.2.58 v0.2.58 v0.2.58 None"
release_step "a lost canary pointer falls back to stable, not to a tag without archives" 0 '{"stable": "v0.2.56"}' v0.2.58 "v0.2.56 v0.2.56 v0.2.58 None"
release_step "a malformed canary pointer is repaired the same way" 0 '{"stable": "v0.2.56", "canary": null}' v0.2.58 "v0.2.56 v0.2.56 v0.2.58 None"

[ "$fails" -eq 0 ] && echo "all passed" || { echo "$fails failed"; exit 1; }
