#!/usr/bin/env bash
# Release the AHV CLI from this checkout: commit what the registry sync
# changed, tag the next v0.2.x, build that tag in an isolated builder as the
# bot user, smoke-test the build, package it for the release channel, and only
# then push commit + tag to GitHub. GitHub stays the source of truth: nothing
# is published before the tag is proven, and a failed smoke leaves the
# repository exactly as it was.
#
# Usage: scripts/prod/release-cli.sh [-m "commit message"] [--dry-run]
# Env:   AHV_RELEASE_DIR  channel dir      (default /srv/ahvclaw.com/releases/ahv-cli)
#        AHV_BUILD_USER   builder account  (default: the user running this script —
#                         building as another account needs sudo and cross-user
#                         git access, both of which bit us; the archive does not
#                         care who built it)
#        AHV_BUILD_HOME   builder AHV_HOME (default ~/.ahv-build of that user)
set -euo pipefail

FORK="$(cd "$(dirname "$0")/../.." && pwd)"
RELEASE_DIR="${AHV_RELEASE_DIR:-/srv/ahvclaw.com/releases/ahv-cli}"
BUILD_USER="${AHV_BUILD_USER:-$(id -un)}"
BUILD_HOME="${AHV_BUILD_HOME:-$(getent passwd "$BUILD_USER" | cut -d: -f6)/.ahv-build}"
run_as() {
  if [ "$BUILD_USER" = "$(id -un)" ]; then "$@"; else sudo -u "$BUILD_USER" -H "$@"; fi
}
MESSAGE="plugins: sync from registry"
DRY_RUN=0
while [ $# -gt 0 ]; do
  case "$1" in
    -m) MESSAGE="$2"; shift 2 ;;
    --dry-run) DRY_RUN=1; shift ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done

log() { printf '%s release-cli: %s\n' "$(date -Is)" "$*"; }
fail() { log "FAIL: $*"; exit 1; }

cd "$FORK"
git rev-parse --is-inside-work-tree >/dev/null 2>&1 || fail "$FORK is not a git checkout"
[ "$(git rev-parse --abbrev-ref HEAD)" = "master" ] || fail "not on master"

# Only the files the registry sync owns may be dirty; anything else is a
# human's work in progress and must not be swept into an automatic release.
dirty="$(git status --porcelain)"
allowed='^.. (packages/bundle/ahv/package\.json|packages/bundle/ahv/cordis\.patch\.yml|pnpm-lock\.yaml)$'
if [ -n "$dirty" ] && printf '%s\n' "$dirty" | grep -vE "$allowed" | grep -q .; then
  printf '%s\n' "$dirty" >&2
  fail "checkout has changes outside the registry-managed files; refusing"
fi
# A clean checkout still has something to release when hand-written commits
# sit above the last tag — that is how a fix authored by a person (rather than
# swept up by the registry sync) reaches the channel. Nothing to commit in
# that case; the tag alone names the work.
COMMIT_DIRTY=1
if [ -z "$dirty" ]; then
  COMMIT_DIRTY=0
fi

git fetch -q origin --tags
last="$(git tag -l 'v0.2.*' --sort=-v:refname | head -1)"
[ -n "$last" ] || fail "no v0.2.* tag found"
next="v0.2.$(( ${last##*.} + 1 ))"
git tag -l "$next" | grep -q . && fail "tag $next already exists"
if [ "$COMMIT_DIRTY" -eq 0 ] && [ -z "$(git rev-list "$last"..HEAD)" ]; then
  log "nothing to release: no registry changes and HEAD is ahead of $last by nothing"
  exit 0
fi
if [ "$COMMIT_DIRTY" -eq 1 ]; then
  log "changes: $(printf '%s' "$dirty" | tr '\n' ';')"
else
  log "changes: $(git rev-list --count "$last"..HEAD) commit(s) already on master since $last"
fi
log "next tag: $next (after $last)"
if [ "$DRY_RUN" -eq 1 ]; then log "dry run, stopping before commit"; exit 0; fi

if [ "$COMMIT_DIRTY" -eq 1 ]; then
  git add packages/bundle/ahv/package.json packages/bundle/ahv/cordis.patch.yml pnpm-lock.yaml 2>/dev/null || true
  git -c user.name="AHV release bot" -c user.email="release@ahvclaw.com" commit -q -m "$MESSAGE" -m "Automated by ahv-admin registry sync." || fail "commit failed"
fi
git tag -a "$next" -m "$next: $MESSAGE"
rollback() {
  # Undo the commit and tag, but keep the registry-managed pin bump in the
  # working tree: a hard reset threw it away, so a failed release silently
  # lost the pin — the console then saw "pinned == latest", refused to
  # re-apply it, and the fork stayed behind until npm published something
  # newer. Leaving the files dirty lets the next attempt retry the same bump.
  log "rolling back tag $next (keeping any pin change)"
  git tag -d "$next" >/dev/null 2>&1 || true
  # Only the commit this run created may be undone; hand-written commits that
  # were already on master before the run must survive a failed release.
  if [ "$COMMIT_DIRTY" -eq 1 ]; then
    git reset -q --mixed HEAD~1 || true
  fi
}

# Build the tag as the bot user from THIS checkout (not GitHub: the tag is
# not pushed yet). The builder has its own AHV_HOME so the live CLI under
# ~/.ahv/src is untouched until the channel says otherwise.
log "building $next in $BUILD_HOME as $BUILD_USER"
# Building as another account: git refuses a repository owned by someone
# else unless it is declared safe; run git from / since the builder may not
# even read .git/config here.
if [ "$BUILD_USER" != "$(id -un)" ]; then
  for safe in "$FORK" "$FORK/.git"; do
    if ! run_as git -C / config --global --get-all safe.directory 2>/dev/null | grep -qxF "$safe"; then
      run_as git -C / config --global --add safe.directory "$safe" || { rollback; fail "could not mark $safe safe for $BUILD_USER"; }
    fi
  done
fi
# The builder is a world of its own: its own AHV_HOME, its own dsh home (the
# wrapper links the profile plugin farm from the tree it runs, and a shared
# ~/.dsh would leave the live CLI loading plugins out of the build tree), and
# AHV_FORK pointing at the build tree — the admin service exports AHV_FORK for
# the live fork, and that leaked into the smoke doctor, which then compared the
# builder's farm with the live install and failed every release
# ("profile dang nap plugin tu ...ahv-build..., khong phai ban da install tai").
BUILD_ENV=(
  AHV_HOME="$BUILD_HOME"
  AHV_BIN="$BUILD_HOME/bin-link"
  AHV_FORK="$BUILD_HOME/src"
  DSH_HOME="$BUILD_HOME/dsh"
)
if ! run_as env \
    "${BUILD_ENV[@]}" \
    AHV_REPO_URL="file://$FORK" AHV_BRANCH="$next" AHV_CLI_VERSION="$next" NO_COLOR=1 \
    PNPM_CONFIG_MINIMUM_RELEASE_AGE=0 \
    bash "$FORK/scripts/prod/install.sh" >"/tmp/ahv-release-build-$next.log" 2>&1; then
  tail -30 "/tmp/ahv-release-build-$next.log" >&2
  rollback
  fail "build failed (log: /tmp/ahv-release-build-$next.log)"
fi

# Smoke: the built tree must report the tag, pass doctor, answer a real
# `ahv run`, and answer the quota lookup with a well-formed document.
smoke="$BUILD_HOME/bin/ahv"
version="$(run_as env "${BUILD_ENV[@]}" NO_COLOR=1 "$smoke" --version 2>/dev/null | head -1 || true)"
case "$version" in
  *"ahv $next "*|*"ahv $next") log "smoke version: $version" ;;
  *) rollback; fail "smoke: built CLI reports '$version', not $next" ;;
esac
doctor="$(run_as env "${BUILD_ENV[@]}" NO_COLOR=1 timeout 120 "$smoke" doctor 2>/dev/null || true)"
python3 - "$doctor" <<'PY' || { rollback; fail "smoke: doctor not ok"; }
import json, sys
d = json.loads(sys.argv[1])
assert d.get("ok") is True and int(d.get("error_count", 1)) == 0, d
PY
# A real run, the way the bot calls it: v0.2.50 passed --version and doctor and
# still failed every `ahv run` at plugin load.
if ! runverdict="$(run_as env "${BUILD_ENV[@]}" NO_COLOR=1 bash "$FORK/scripts/prod/smoke-run.sh" "$smoke" 240)"; then
  rollback; fail "smoke: ahv run failed: $runverdict"
fi
log "smoke run: $runverdict"
# The browser plugin loads the hoisted playwright; a lockfile shift once moved it
# off the Chromium every host already has and broke browser_open everywhere.
run_as env "${BUILD_ENV[@]}" bash "$FORK/scripts/prod/tests/test-browser-playwright.sh" "$BUILD_HOME/src" --strict \
  || { rollback; fail "smoke: browser playwright mismatch"; }
# dsh 0.2 would upload session logs to DeepSeek on feedback; the build must ship with it off.
run_as env "${BUILD_ENV[@]}" bash "$FORK/scripts/prod/tests/test-no-telemetry.sh" "$BUILD_HOME/src" --strict \
  || { rollback; fail "smoke: DeepSeek telemetry is not disabled"; }
# auth.json is each host's master copy of its logins: the plugin this tree ships
# must keep every provider's login through a failed refresh and through store
# writes (patches/dsh-plugin-subscriptions.patch). A pin bump that lost the
# patch stops here.
run_as env "${BUILD_ENV[@]}" node "$FORK/scripts/prod/tests/test-subscriptions-keep-session.mjs" "$BUILD_HOME/src" \
  || { rollback; fail "smoke: plugin subscriptions deletes logins from auth.json (patch missing?)"; }
usage="$(run_as env "${BUILD_ENV[@]}" NO_COLOR=1 timeout 90 "$smoke" login usage --json 2>/dev/null || true)"
python3 - "$usage" <<'PY' || { rollback; fail "smoke: login usage malformed"; }
import json, sys
d = json.loads(sys.argv[1])
assert "providers" in d and "claude" in d["providers"], d
PY
log "smoke passed"

# Package for the channel, then push. Push last: a tag on GitHub is a promise
# that a proven build exists.
log "packaging $next → $RELEASE_DIR"
mkdir -p "$RELEASE_DIR" || { rollback; fail "cannot create $RELEASE_DIR"; }
exec {AHV_CHANNEL_LOCK_FD}<"$RELEASE_DIR"
flock -x "$AHV_CHANNEL_LOCK_FD"
export AHV_CHANNEL_LOCK_FD
# The reference machine's glibc (2.39) is newer than the fleet's oldest hosts
# (2.28): its x64 archive would not run there, and a dsh 0.2 core cannot be
# built from source on them. Publish it only if it happens to run on the
# floor; otherwise the manylinux_2_28 CI build (mirror-prebuilt.sh) is the
# tag's one x64 archive, and the canary tries exactly that before a promote.
AHV_PREBUILT_REQUIRE_GLIBC="${AHV_FLEET_GLIBC_FLOOR:-2.28}" \
  bash "$FORK/scripts/prod/build-prebuilt.sh" "$next" "$RELEASE_DIR" "$BUILD_HOME/src" || { rollback; fail "prebuilt packaging failed"; }
# Only the files we own: the rollout controller runs as root and may own
# channels.json, and one EPERM here used to abort a release that had already
# built and packaged.
find "$RELEASE_DIR" -maxdepth 1 -type f -user "$(id -un)" -exec chmod 644 {} +
# A new tag only WAITS for the canary channel here ("canary_next"): its archives
# come from the CI run the push below starts. mirror-prebuilt.sh moves canary
# once the tag's manifest has every platform; on 24/12 the CI failed and canary
# pointed at v0.2.130 with no archive at all, so every canary host deferred.
# Stable moves only through promote.sh.
python3 - "$RELEASE_DIR/channels.json" "$next" <<'PY' || { rollback; fail "channels.json update failed"; }
import json, os, re, sys
path, tag = sys.argv[1:]
try:
    channels = json.load(open(path, encoding="utf-8"))
except FileNotFoundError:
    channels = {}
# An unreadable file stops the release: starting over from {} would point stable at this tag.
if not isinstance(channels, dict):
    sys.exit("channels.json is not an object")
# Never point canary under the store-safe floor the CMS publishes ("store_floor"; promote.sh).
key = lambda t: tuple(int(p) for p in t[1:].split(".")) if isinstance(t, str) and re.fullmatch(r"v[0-9]+\.[0-9]+\.[0-9]+", t) else None
floor = channels.get("store_floor") if key(channels.get("store_floor")) else "v0.2.56"
if key(tag) is None or key(tag) < key(floor):
    sys.exit(f"refusing canary {tag}: under the store-safe floor {floor}")
waiting = channels.get("canary_next")
if waiting not in (None, tag):
    print(f"WARNING: {waiting} never reached canary (look at its prebuilt CI run); {tag} takes its place")
channels["canary_next"] = tag
# A brand-new channel has no host on it yet, and prune-releases.py needs both pointers.
# A channel that only lost its canary pointer gets stable's tag, whose archives exist.
channels.setdefault("stable", tag)
if key(channels.get("canary")) is None:
    channels["canary"] = channels["stable"]
tmp = path + ".tmp"
json.dump(channels, open(tmp, "w", encoding="utf-8"), indent=2)
open(tmp, "a").write("\n")
os.chmod(tmp, 0o644)
os.replace(tmp, path)
print("channels:", json.dumps(channels))
PY
log "pushing master and $next to origin"
git push --no-verify -q origin master "$next" || fail "push failed (build and channel are done; push by hand)"
python3 "$FORK/scripts/prod/prune-releases.py" "$RELEASE_DIR" \
  || fail "released $next, but download retention failed; retry prune-releases.py"
log "released $next"
printf '%s\n' "$next"
