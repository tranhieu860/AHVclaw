#!/usr/bin/env bash
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
src="$work/build tree/src"
archive="$work/archives"
prefix="$work/install prefix"
shim=apps/cli/node_modules/.bin/cordis

mkdir -p "$src/scripts/prod" "$src/$(dirname "$shim")" \
  "$src/vendor/cordis" "$src/node_modules/.pnpm/node_modules/ansis" \
  "$work/caller path/caller-only" "$prefix"
printf 'v9.9.9\nfixture-commit\n' > "$src/AHV_VERSION"
touch "$src/scripts/prod/ahv-wrapper.sh"
printf 'module.exports = __filename\n' > "$src/node_modules/.pnpm/node_modules/ansis/index.js"
printf 'module.exports = __filename\n' > "$work/caller path/caller-only/index.js"
printf 'console.log(require("ansis")); if (process.argv[2]) console.log(require(process.argv[2]))\n' > "$src/vendor/cordis/bin.cjs"
# The pnpm shell shim sets the relocated basedir before exporting its hoisted paths.
cat > "$src/$shim" <<'SHIM'
#!/bin/sh
basedir_abs=$(CDPATH= cd -P -- "$(dirname -- "$0")" && pwd -P) || exit $?
basedir="$basedir_abs"
if [ -z "$NODE_PATH" ]; then
  export NODE_PATH="__HOISTED__"
else
  export NODE_PATH="__HOISTED__:$NODE_PATH"
fi
exec node "$basedir/../../../../vendor/cordis/bin.cjs" "$@"
# cmd-shim-target=__TARGET__
SHIM
sed -i -e "s|__HOISTED__|$src/node_modules/.pnpm/node_modules|g" \
  -e "s|__TARGET__|$src/vendor/cordis/bin.cjs|" "$src/$shim"
chmod 751 "$src/$shim"
ln -s cordis "$src/$(dirname "$shim")/cordis-alias"

bash "$here/../build-prebuilt.sh" v9.9.9 "$archive" "$src"
tar --zstd -xf "$archive"/*.tar.zst --strip-components=1 -C "$prefix"
mv "$work/build tree" "$work/hidden"
test ! -e "$src"
test "$(stat -c %a "$prefix/$shim")" = 751
test "$(readlink "$prefix/$(dirname "$shim")/cordis-alias")" = cordis
expected="$prefix/node_modules/.pnpm/node_modules/ansis/index.js"
test "$(env -u NODE_PATH "$prefix/$shim")" = "$expected"
test "$(NODE_PATH="$work/caller path" "$prefix/$shim" caller-only)" = \
  "$(printf '%s\n' "$expected" "$work/caller path/caller-only/index.js")"
if grep -F -- "$src/" "$prefix/$shim"; then exit 1; fi
grep -Fxq '# cmd-shim-target=../../../../vendor/cordis/bin.cjs' "$prefix/$shim"
cmp "$prefix/AHV_VERSION" "$work/hidden/src/AHV_VERSION"
