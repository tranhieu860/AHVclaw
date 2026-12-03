#!/usr/bin/env bash
# The web profile's skin-center must be the version this install's closure pins.
#
# The skin-center pin is resolved through the install's web-ui-all closure
# even when the workspace overrides the aggregate's declared dependency.
set -uo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
SCRIPT="$HERE/../../install-ahv-skin.sh"
pass=0; fail=0
check() { if [ "$2" = pass ]; then echo "  PASS  $1"; pass=$((pass+1)); else echo "  FAIL  $1${3:+ -- $3}"; fail=$((fail+1)); fi; }

SANDBOX="$(mktemp -d)"
trap 'rm -rf "$SANDBOX"' EXIT
PKG="@linxin666/dsh-client-ui-skin-center"

# A minimal install closure: bundle → dsh-web-ui-all → skin-center 0.4.22.
FORK="$SANDBOX/src"
STORE="$FORK/node_modules/.pnpm/@linxin666+dsh-web-ui-all@0.2.9/node_modules"
SKIN_STORE="$FORK/node_modules/.pnpm/@linxin666+dsh-client-ui-skin-center@0.4.22/node_modules"
mkdir -p "$FORK/packages/bundle/ahv/skin-assets" "$FORK/packages/bundle/ahv/node_modules/@linxin666" \
         "$STORE/@linxin666/dsh-web-ui-all" "$SKIN_STORE/$PKG"
echo '{}' > "$FORK/packages/bundle/ahv/skin-assets/skin.json"
echo '{"name":"@ahvclaw/dsh-bundle-ahv"}' > "$FORK/packages/bundle/ahv/package.json"
echo '{"name":"@linxin666/dsh-web-ui-all","version":"0.2.9"}' > "$STORE/@linxin666/dsh-web-ui-all/package.json"
echo "{\"name\":\"$PKG\",\"version\":\"0.4.22\",\"files\":[\"skins/blue-fantasy\"]}" > "$SKIN_STORE/$PKG/package.json"
ln -s "$SKIN_STORE/$PKG" "$STORE/$PKG"
ln "$SKIN_STORE/$PKG/package.json" "$SANDBOX/cache-manifest.json"
ln -s "$STORE/@linxin666/dsh-web-ui-all" "$FORK/packages/bundle/ahv/node_modules/@linxin666/dsh-web-ui-all"

# pnpm stand-in: records its arguments and installs the requested version.
mkdir -p "$SANDBOX/bin"
cat > "$SANDBOX/bin/pnpm" <<'EOF'
#!/usr/bin/env bash
echo "$*" >> "$PNPM_LOG"
test "${PNPM_CONFIG_AUTO_INSTALL_PEERS:-}" = false || exit 1
spec="${!#}"; version="${spec##*@}"
mkdir -p "node_modules/@linxin666/dsh-client-ui-skin-center"
echo "{\"name\":\"@linxin666/dsh-client-ui-skin-center\",\"version\":\"$version\",\"files\":[\"skins/blue-fantasy\"]}" > node_modules/@linxin666/dsh-client-ui-skin-center/package.json
EOF
chmod +x "$SANDBOX/bin/pnpm"

run() { # profile state: none | <version>
  local dsh="$SANDBOX/dsh-$1"; local profile="$dsh/profiles/web"
  mkdir -p "$profile"
  if [ "$1" != none ]; then
    mkdir -p "$profile/node_modules/$PKG"
    echo "{\"name\":\"$PKG\",\"version\":\"$1\"}" > "$profile/node_modules/$PKG/package.json"
  fi
  export PNPM_LOG="$dsh/pnpm.log"; : > "$PNPM_LOG"
  PATH="$SANDBOX/bin:$PATH" FORK="$FORK" DSH_HOME="$dsh" PROFILE="$profile" bash "$SCRIPT" > "$dsh/out.log" 2>&1
  INSTALLED="$(node -p "require('$profile/node_modules/$PKG/package.json').version" 2>/dev/null)"
  CALLS="$(cat "$PNPM_LOG")"
}

run none
[ "$INSTALLED" = 0.4.22 ] && check "a profile without skin-center gets the closure's 0.4.22" pass || check "a profile without skin-center gets the closure's 0.4.22" fail "installed=$INSTALLED calls=$CALLS"
case "$CALLS" in *latest*) check 'never asks pnpm for "latest"' fail "$CALLS" ;; *) check 'never asks pnpm for "latest"' pass ;; esac
skin_log="$SANDBOX/dsh-none/out.log"
selection_line="$(grep -nm1 'chọn skin ahv' "$skin_log" | cut -d: -f1)"
patch_line="$(grep -nm1 'patch row →' "$skin_log" | cut -d: -f1)"
[[ $selection_line -gt 0 && $selection_line -lt $patch_line ]] &&
  check "the AHV skin is selected before the plugin can mount" pass ||
  check "the AHV skin is selected before the plugin can mount" fail
for target in "$STORE/$PKG" "$SANDBOX/dsh-none/profiles/web/node_modules/$PKG"; do
  grep -q '"skins/ahv"' "$target/package.json" && [ -f "$target/skins/ahv/skin.json" ] &&
    check "the built-in catalog can list AHV assets" pass ||
    check "the built-in catalog can list AHV assets" fail
done
! grep -q '"skins/ahv"' "$SANDBOX/cache-manifest.json" &&
  check "the pnpm store hard link stays unchanged" pass ||
  check "the pnpm store hard link stays unchanged" fail

run 0.2.9
[ "$INSTALLED" = 0.4.22 ] && check "a profile holding 0.2.9 is moved to 0.4.22" pass || check "a profile holding 0.2.9 is moved to 0.4.22" fail "installed=$INSTALLED calls=$CALLS"

run 0.4.22
[ -z "$CALLS" ] && check "a profile already on 0.4.22 runs no pnpm" pass || check "a profile already on 0.4.22 runs no pnpm" fail "calls=$CALLS"

echo "$pass passed, $fail failed"
exit $((fail > 0))
