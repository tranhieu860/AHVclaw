#!/usr/bin/env bash
# Real Git fast-forward from an installation on an older engine. The pnpm
# double marks the install/build boundary without building a fake workspace.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
wrapper="${AHV_UPDATE_WRAPPER:-$here/../ahv-wrapper.sh}"
scratch="$(mktemp -d)"
trap 'rm -rf "$scratch"' EXIT
export HOME="$scratch/home" DSH_HOME="$scratch/dsh"
export GIT_CONFIG_NOSYSTEM=1 GIT_AUTHOR_NAME=Fixture GIT_AUTHOR_EMAIL=fixture@example.invalid
export GIT_COMMITTER_NAME="$GIT_AUTHOR_NAME" GIT_COMMITTER_EMAIL="$GIT_AUTHOR_EMAIL"
mkdir -p "$HOME" "$scratch/bin" "$scratch/origin/apps/cli/src" "$scratch/origin/scripts/prod" "$scratch/origin/packages/bundle/ahv"
git -C "$scratch/origin" init -q -b release
printf '{"engines":{"node":">=22"},"packageManager":"pnpm@11.28.5"}\n' > "$scratch/origin/package.json"
printf '{}\n' > "$scratch/origin/apps/cli/package.json"
printf 'console.log("fixture CLI")\n' > "$scratch/origin/apps/cli/src/bin.ts"
printf 'console.log("fixture adapter")\n' > "$scratch/origin/scripts/prod/ahv-bot.mjs"
cp "$here/../install.sh" "$scratch/origin/scripts/prod/"
cp "$wrapper" "$scratch/origin/scripts/prod/ahv-wrapper.sh"
printf '{"type":"module","exports":{"./bot-runner":"./lib/bot-runner.js"}}\n' > "$scratch/origin/packages/bundle/ahv/package.json"
printf '/lib/\n/apps/cli/lib/\n/apps/cli/node_modules/\n/packages/bundle/ahv/lib/\n' > "$scratch/origin/.gitignore"
git -C "$scratch/origin" add .
git -C "$scratch/origin" commit -qm installed
git clone -q "$scratch/origin" "$scratch/src"
before="$(git -C "$scratch/src" rev-parse HEAD)"

# Use the running Node for both cases and vary the target range. A separate
# release smoke uses Node 22.23.3 against the real alpha.3 manifest.
node_version="$(node -p 'process.versions.node')"
mkdir -p "$scratch/src/lib"
printf 'installed artifacts\n' > "$scratch/src/lib/sentinel"
sed "s|__AHV_SRC__|$scratch/src|g" "$wrapper" > "$scratch/bin/ahv"
cat > "$scratch/bin/pnpm" <<'PNPM'
#!/usr/bin/env bash
case "$1" in
  --version) echo 11.28.5 ;;
  *) printf '%s\n' "$1" >> "$PNPM_CALLS" ;;
esac
if [ "$1" = run ]; then
  mkdir -p apps/cli/lib apps/cli/node_modules/@ahvclaw packages/bundle/ahv/lib
  cp apps/cli/src/bin.ts apps/cli/lib/bin.js
  ln -s ../../../../packages/bundle/ahv apps/cli/node_modules/@ahvclaw/dsh-bundle-ahv
  printf 'export function apply() {}\n' > packages/bundle/ahv/lib/bot-runner.js
fi
PNPM
cat > "$scratch/bin/corepack" <<'SH'
#!/usr/bin/env bash
exec pnpm "${@:2}"
SH
chmod +x "$scratch/bin/"{pnpm,corepack}
export PATH="$scratch/bin:$PATH" PNPM_CALLS="$scratch/pnpm-calls"

set_engine() {
  printf '{"engines":{"node":"%s"}}\n' "$1" > "$scratch/origin/apps/cli/package.json"
  git -C "$scratch/origin" commit -qam "$1"
}

set_engine '>=999.0.0'
if bash "$scratch/bin/ahv" update > "$scratch/rejected" 2>&1; then
  cat "$scratch/rejected"
  echo 'FAIL: unsupported Node reached update' >&2
  exit 1
fi
cat "$scratch/rejected"
grep -F '>=999.0.0' "$scratch/rejected"
test "$(git -C "$scratch/src" rev-parse HEAD)" = "$before"
test "$(cat "$scratch/src/apps/cli/package.json")" = '{}'
test "$(cat "$scratch/src/lib/sentinel")" = 'installed artifacts'
test ! -e "$PNPM_CALLS"
echo 'PASS: unsupported Node leaves source and lib untouched'

set_engine "=$node_version"
bash "$scratch/bin/ahv" update
test "$(git -C "$scratch/.current/src" rev-parse HEAD)" = "$(git -C "$scratch/origin" rev-parse HEAD)"
test "$(git -C "$scratch/src" rev-parse HEAD)" = "$before"
test "$(cat "$PNPM_CALLS")" = "$(printf 'install\nrun')"
echo 'PASS: supported Node fast-forwards and reaches install/build'
