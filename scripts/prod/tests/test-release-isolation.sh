#!/usr/bin/env bash
# The release build must not borrow anything from the live install.
#
# The admin service exports AHV_FORK for the live fork. That leaked into the
# smoke doctor, which compares the profile plugin farm against AHV_FORK, so
# every release failed with "profile dang nap plugin tu <build tree>, khong
# phai ban da install tai <live fork>" — and worse, the builder relinked the
# shared ~/.dsh farm at the build tree, so the live CLI would have loaded
# plugins from ~/.ahv-build.
set -uo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
SCRIPT="$HERE/../release-cli.sh"
fails=0
check() { # name, pattern
  if grep -q -- "$2" "$SCRIPT"; then printf '  PASS  %s\n' "$1"; else printf '  FAIL  %s\n' "$1"; fails=$((fails + 1)); fi
}
check 'build env pins AHV_FORK to the build tree' 'BUILD_ENV+=(AHV_FORK="$BUILD_SOURCE")'
check 'build env pins DSH_HOME to the build tree' 'DSH_HOME="$BUILD_HOME/dsh"'
check 'build uses the pinned env' 'run_as env -u AHV_FORK \\'
for step in '"$smoke" --version' '"$smoke" doctor' 'smoke-run.sh" "$smoke"' '"$smoke" login usage'; do
  line="$(grep -F "$step" "$SCRIPT" | head -1)"
  if printf '%s' "$line" | grep -q 'BUILD_ENV\[@\]'; then
    printf '  PASS  smoke step uses the pinned env: %s\n' "$step"
  else
    printf '  FAIL  smoke step inherits the ambient env: %s\n' "$step"
    fails=$((fails + 1))
  fi
done
# doctor alone let v0.2.50 through; a failed real run must stop the release.
if grep -q 'rollback; fail "smoke: ahv run failed' "$SCRIPT"; then
  printf '  PASS  a failed ahv run rolls the release back\n'
else
  printf '  FAIL  a failed ahv run does not stop the release\n'; fails=$((fails + 1))
fi
for guard in 'test-browser-playwright.sh" "$BUILD_SOURCE" --strict' 'test-no-telemetry.sh" "$BUILD_SOURCE" --strict'; do
  line="$(grep -F "$guard" "$SCRIPT" | head -1)"
  if printf '%s' "$line" | grep -q 'run_as env "${BUILD_ENV\[@\]}"'; then
    printf '  PASS  build guard runs strict in the builder env: %s\n' "${guard%%\"*}"
  else
    printf '  FAIL  build guard missing or not strict/pinned: %s\n' "${guard%%\"*}"; fails=$((fails + 1))
  fi
done
# A rolled-back tag gets re-cut with the same name; a clone that fetched the
# first one refuses the second ("would clobber existing tag") and every later
# build on that clone fails — which is exactly what happened to the builder.
INSTALL="$HERE/../install.sh"
if grep -q 'git fetch origin --tags --force' "$INSTALL"; then
  printf '  PASS  install pull force-fetches tags\n'
else
  printf '  FAIL  install pull refuses a re-cut tag\n'; fails=$((fails + 1))
fi
if grep -n 'git fetch origin --tags$' "$INSTALL" >/dev/null; then
  printf '  FAIL  install still has a non-forced tag fetch\n'; fails=$((fails + 1))
else
  printf '  PASS  no non-forced tag fetch remains\n'
fi

# A failed release must not throw away the pin the console just applied.
if grep -q 'git reset -q --mixed HEAD~1' "$SCRIPT"; then
  printf '  PASS  rollback keeps the registry pin in the working tree\n'
else
  printf '  FAIL  rollback discards the registry pin\n'; fails=$((fails + 1))
fi
if grep -q 'git reset -q --hard HEAD~1' "$SCRIPT"; then
  printf '  FAIL  rollback still hard-resets\n'; fails=$((fails + 1))
else
  printf '  PASS  no hard reset remains\n'
fi

[ "$fails" -eq 0 ] && { echo "test-release-isolation: OK"; exit 0; }
echo "test-release-isolation: $fails failed"; exit 1
