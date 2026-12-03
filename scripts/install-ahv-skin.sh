#!/bin/bash
# Make the AHV brand (logo + "AHV Harness") active in the web UI.
#
# Four things have to be true, and an update can undo any of them, so this
# script asserts all four and is safe to re-run:
#   1. @linxin666/dsh-client-ui-skin-center is a dependency of the web profile,
#      at the version the install closure pins
#   2. the skin assets live inside that package as skins/ahv/  (pnpm regenerates
#      the store on install and drops them)
#   3. $DSH_HOME/skin-center-active.json defaults to "ahv"
#   4. the profile's patch layer loads the plugin — installing the package alone
#      does not register it, the loader only boots what a patch row inserts
#
# Run after every `pnpm install`; scripts/prod/install.sh calls it.

set -e

FORK="${FORK:-$(cd "$(dirname "$0")/.." && pwd)}"
DSH_HOME="${DSH_HOME:-$HOME/.dsh}"
PROFILE="${PROFILE:-$DSH_HOME/profiles/web}"
SKIN_SRC="$FORK/packages/bundle/ahv/skin-assets"
PKG="@linxin666/dsh-client-ui-skin-center"

if [ ! -d "$SKIN_SRC" ]; then
  echo "[ahv-skin] skin assets not found at $SKIN_SRC"
  exit 1
fi

# 1. The plugin package, at exactly the version this install's own closure
# carries (the one @linxin666/dsh-web-ui-all depends on, which the AHV skin is
# tested against). The workspace may override that version for the installed
# core. A profile holding a different release is moved to the pinned version.
WANT=$(node -e '
  const { createRequire } = require("module")
  try {
    const bundle = createRequire(process.argv[1] + "/package.json")
    const webUi = createRequire(bundle.resolve("@linxin666/dsh-web-ui-all/package.json"))
    console.log(webUi(process.argv[2] + "/package.json").version)
  } catch { console.log("") }
' "$FORK/packages/bundle/ahv" "$PKG" 2>/dev/null || true)
if [ -z "$WANT" ]; then
  echo "[ahv-skin] không thấy $PKG trong cây cài — không đổi profile web"
elif [ -d "$PROFILE" ]; then
  HAVE=$(node -e '
    try { console.log(require(process.argv[1] + "/package.json").version) } catch { console.log("") }
  ' "$PROFILE/node_modules/$PKG" 2>/dev/null || true)
  if [ "$HAVE" != "$WANT" ]; then
    echo "[ahv-skin] cài $PKG@$WANT vào profile web${HAVE:+ (đang $HAVE)}..."
    # The profile loads core peers from the installation. Do not fetch a
    # second DeepSeek Harness into this profile to satisfy the npm peer.
    (cd "$PROFILE" && PNPM_CONFIG_AUTO_INSTALL_PEERS=false PNPM_CONFIG_MINIMUM_RELEASE_AGE=0 pnpm add --save-exact "$PKG@$WANT") \
      || echo "[ahv-skin] pnpm add fail — skin sẽ không nạp được"
  fi
fi
# 2. Skin assets, into every copy of the package that resolution can reach.
# Plain globs, not `ls`: a glob that matches nothing expands to itself and is
# filtered out by the -d test, whereas `ls` exits non-zero and set -e kills the
# assignment mid-script.
targets=()
for d in "$FORK"/node_modules/.pnpm/@linxin666+dsh-client-ui-skin-center@*/node_modules/"$PKG" \
         "$PROFILE"/node_modules/.pnpm/@linxin666+dsh-client-ui-skin-center@*/node_modules/"$PKG" \
         "$PROFILE/node_modules/$PKG"; do
  [ -d "$d" ] && targets+=("$d")
done

installed=0
for t in "${targets[@]}"; do
  [ -d "$t" ] || continue
  mkdir -p "$t/skins/ahv"
  cp -r "$SKIN_SRC"/* "$t/skins/ahv/"
  echo "[ahv-skin] assets → $t/skins/ahv/"
  installed=$((installed + 1))
done

if [ $installed -eq 0 ]; then
  echo "[ahv-skin] no skin-center package found; is pnpm install done?"
  exit 1
fi

# Skin Center's browser catalog includes only the built-in skins listed by
# the package manifest. Keep the AHV files in the built-in trust scope.
node - "$WANT" "${targets[@]}" <<'JS'
const { chmodSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } = require('node:fs')
const { dirname, join } = require('node:path')
const [version, ...targets] = process.argv.slice(2)
for (const manifest of new Set(targets.map(target => realpathSync(join(target, 'package.json'))))) {
  const data = JSON.parse(readFileSync(manifest, 'utf8'))
  if (data.version !== version || !Array.isArray(data.files) || data.files.includes('skins/ahv')) continue
  data.files.push('skins/ahv')
  const stage = mkdtempSync(join(dirname(manifest), '.ahv-skin-'))
  try {
    const pending = join(stage, 'package.json')
    writeFileSync(pending, JSON.stringify(data, null, 2) + '\n')
    chmodSync(pending, statSync(manifest).mode & 0o7777)
    // Replacing the inode avoids editing a pnpm store hard link elsewhere.
    renameSync(pending, manifest)
  } finally { rmSync(stage, { recursive: true, force: true }) }
}
JS

# 3. Seed the selection before the patch becomes visible to a running Host.
# Keep a deliberate choice from the user.
ACTIVE="$DSH_HOME/skin-center-active.json"
if [ ! -s "$ACTIVE" ] || ! grep -q '"active"[[:space:]]*:[[:space:]]*"' "$ACTIVE" 2>/dev/null; then
  mkdir -p "$DSH_HOME"
  printf '{\n  "active": "ahv"\n}\n' > "$ACTIVE"
  echo "[ahv-skin] chọn skin ahv → $ACTIVE"
fi

# 4. The patch row. The profile's own layer is the documented place for user
# inserts, and `[]` is the empty placeholder shipped with a fresh profile.
PATCH="$PROFILE/cordis.patch.yml"
if [ -d "$PROFILE" ]; then
  node - "$PATCH" <<'JS'
const { existsSync, readFileSync, writeFileSync } = require('node:fs')
const path = process.argv[2]
const text = existsSync(path) ? readFileSync(path, 'utf8') : ''
if (text.includes('web-ui-skin-center')) {
  console.log('[ahv-skin] patch row đã có')
} else {
  // A document cannot contain both the empty-list placeholder and patch rows.
  const lines = text.trimEnd().split(/\r?\n/).filter(line => line.trim() !== '[]')
  lines.push('', '# AHV brand: load the skin center so the "ahv" skin (logo + "AHV Harness")',
    '# applies. Which skin is active lives in $DSH_HOME/skin-center-active.json.',
    '- insert:', '    - id: web-ui-skin-center', "      name: '@linxin666/dsh-client-ui-skin-center'")
  writeFileSync(path, lines.join('\n').replace(/^\n+/, '') + '\n')
  console.log('[ahv-skin] patch row → ' + path)
}
JS
fi
