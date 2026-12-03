#!/usr/bin/env bash
# The installer must read the selected release before choosing Node and pnpm.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
installer="${AHV_TEST_INSTALLER:-$here/../install.sh}"
scratch="$(mktemp -d)"
trap 'rm -rf "$scratch"' EXIT
export HOME="$scratch/home" GIT_CONFIG_NOSYSTEM=1
export GIT_AUTHOR_NAME=Fixture GIT_AUTHOR_EMAIL=fixture@example.invalid
export GIT_COMMITTER_NAME="$GIT_AUTHOR_NAME" GIT_COMMITTER_EMAIL="$GIT_AUTHOR_EMAIL"
mkdir -p "$HOME" "$scratch/bin" "$scratch/remote/apps/cli"
git -C "$scratch/remote" init -q -b release
node_version="$(node -p 'process.versions.node')"
cat > "$scratch/remote/package.json" <<EOF_MANIFEST
{"engines":{"node":">=22"},"packageManager":"pnpm@11.28.5"}
EOF_MANIFEST
printf '{"engines":{"node":">=999.0.0"}}\n' > "$scratch/remote/apps/cli/package.json"
git -C "$scratch/remote" add .
git -C "$scratch/remote" commit -qm rejected
git -C "$scratch/remote" tag rejected

cat > "$scratch/bin/corepack" <<'COREPACK'
#!/usr/bin/env bash
printf 'corepack %s\n' "$*" >> "$CALLS"
if [ "$*" = 'pnpm --version' ]; then
  node -p "require('./package.json').packageManager.split('@')[1]"
elif [ "$*" = 'pnpm run build' ]; then
  exit 7
fi
COREPACK
cat > "$scratch/bin/pnpm" <<'PNPM'
#!/usr/bin/env bash
printf 'direct pnpm %s\n' "$*" >> "$CALLS"
if [ "$*" = '-v' ]; then echo 10.11.0; else exit 7; fi
PNPM
chmod +x "$scratch/bin/corepack" "$scratch/bin/pnpm"
export PATH="$scratch/bin:$PATH" CALLS="$scratch/calls"
export AHV_REPO_URL="file://$scratch/remote"

run_install() {
  local ref="$1"
  AHV_HOME="$scratch/$ref" AHV_BRANCH="$ref" bash "$installer" > "$scratch/$ref.log" 2>&1
}

if run_install rejected; then echo 'FAIL: unsupported install accepted' >&2; exit 1; fi
cat "$scratch/rejected.log"
grep -F '>=999.0.0' "$scratch/rejected.log"
grep -F 'thiếu node-pin.json' "$scratch/rejected.log"
test ! -e "$CALLS"
echo 'PASS: selected manifest rejects Node before pnpm starts'

printf '{"engines":{"node":"=%s"}}\n' "$node_version" > "$scratch/remote/apps/cli/package.json"
git -C "$scratch/remote" commit -qam supported
if run_install release; then echo 'FAIL: build boundary should stop the fixture' >&2; exit 1; fi
cat "$scratch/release.log"
grep -Fx 'corepack pnpm --version' "$CALLS"
grep -Fx 'corepack pnpm install --prefer-offline' "$CALLS"
grep -Fx 'corepack pnpm run build' "$CALLS"
grep -F 'pnpm 11.28.5' "$scratch/release.log"
echo 'PASS: supported release selects its packageManager and reaches build'
