#!/usr/bin/env bash
# The Toolchain step of prebuilt.yml must survive a download that fails once, must
# not need EPEL, and must never pass without its tools.
#
# 24/12: one EPEL outage ("Failed to download metadata for repo 'epel'") lost the
# x64 archive of v0.2.130. The step runs here as GitHub runs it in a container
# (`sh -e`, bash in POSIX mode), with fake dnf, curl and sleep and temporary paths.
set -uo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
fails=0
node=node-v22.22.2-linux-x64.tar.xz
mkdir -p "$T/bin" "$T/srv" "$T/n/bin" "$T/base"
echo node > "$T/n/bin/node"; tar -cJf "$T/srv/$node" -C "$T" n
(cd "$T/srv" && sha256sum "$node" > SHASUMS256.txt)
awk '/name: Toolchain/{on=1} on && /^        run: \|/{body=1; next} body && /^      - /{exit} body{print substr($0, 11)}' \
  "$HERE/../../../.github/workflows/prebuilt.yml" > "$T/step.yml.sh"
grep -q 'dnf install' "$T/step.yml.sh" || { echo "  FAIL  Toolchain step not found in prebuilt.yml"; exit 1; }

# FAULT is "<which> <how many times>"; which: epel (that repo is down), dnf, half (dnf
# says yes but installs only git), node or sums (that URL answers 503), odd (an HTML page).
cat > "$T/bin/fault" <<'EOF'
#!/bin/bash
[ "${FAULT% *}" = "$1" ] || exit 1
n=$(( $(cat "$RUN/count" 2>/dev/null || echo 0) + 1 )); echo "$n" > "$RUN/count"; [ "$n" -le "${FAULT#* }" ]
EOF
cat > "$T/bin/dnf" <<'EOF'
#!/bin/bash
case " $* " in *" --disablerepo=epel"*) ;; *)
  if fault epel; then echo "Error: Failed to download metadata for repo 'epel': Cannot download repomd.xml: All mirrors were tried" >&2; exit 1; fi ;;
esac
put() { for tool in "$@"; do printf '#!/bin/sh\nexit 0\n' > "$RUN/tools/$tool"; chmod +x "$RUN/tools/$tool"; done; }
put git  # a transaction cut short leaves git, which the rest of the step uses, without the others
if fault dnf; then echo "Error: Failed to download metadata for repo 'appstream'" >&2; exit 1; fi
fault half && exit 0
put zstd xz
EOF
cat > "$T/bin/curl" <<'EOF'
#!/bin/bash
out=/dev/stdout; save=""
while [ $# -gt 0 ]; do case "$1" in -o) out="$2"; shift ;; --connect-timeout|--max-time) shift ;; -fsSLO) save=1 ;; -*) ;; *) url="$1" ;; esac; shift; done
name="${url##*/}"; [ -z "$save" ] || out="$name"
what=node; [ "$name" != SHASUMS256.txt ] || what=sums
if fault "$what"; then echo "curl: (22) The requested URL returned error: 503" >&2; exit 22; fi
if fault odd; then echo '<html>busy</html>' > "$out"; exit 0; fi
cat "$SRV/$name" > "$out"
EOF
printf '#!/bin/sh\nexit 0\n' | tee "$T/bin/sleep" > "$T/bin/getconf"
chmod +x "$T"/bin/*
# Only these: the host's own git, zstd and xz must not stand in for a missing one.
for tool in bash cat chmod grep mkdir rm sha256sum timeout; do ln -s "$(command -v "$tool")" "$T/base/$tool"; done
printf '#!/bin/sh\nexec env PATH="%s" tar "$@"\n' "$PATH" > "$T/base/tar"; chmod +x "$T/base/tar"
ln -s "$(command -v env)" "$T/base/env"

toolchain() { # name, fault, want-rc(0|1)
  local rc have=0 run
  run="$(mktemp -d "$T/run.XXXXXX")"; mkdir "$run/work" "$run/tools"
  sed "s#cd /tmp#cd $run/work#; s#/opt/node#$run/node#g" "$T/step.yml.sh" > "$run/step.sh"
  env -i PATH="$T/bin:$run/tools:$T/base" HOME="$run/work" RUN="$run" SRV="$T/srv" FAULT="$2" NODE_VERSION=22.22.2 \
    GITHUB_PATH="$run/path" "$BASH" --posix -e "$run/step.sh" > "$run/log" 2>&1; rc=$?; [ "$rc" = 0 ] || rc=1
  [ -f "$run/node/bin/node" ] && [ -x "$run/tools/git" ] && [ -x "$run/tools/zstd" ] && [ -x "$run/tools/xz" ] && have=1
  if [ "$rc" = "$3" ] && [ "$have" = "$((1 - rc))" ]; then printf '  PASS  %s\n' "$1"
  else printf '  FAIL  %s (rc=%s tools=%s)\n' "$1" "$rc" "$have"; tail -4 "$run/log"; fails=$((fails + 1)); fi
}
toolchain "everything answers" "none 0" 0
toolchain "EPEL stays down: not needed" "epel 99" 0
toolchain "an AlmaLinux repo fails once" "dnf 1" 0
toolchain "an AlmaLinux repo fails three times" "dnf 3" 0
toolchain "an AlmaLinux repo stays down: the step fails" "dnf 99" 1
toolchain "dnf says yes but installs only git: the step fails" "half 99" 1
toolchain "nodejs.org answers 503 once" "node 1" 0
toolchain "SHASUMS256.txt answers 503 once" "sums 1" 0
toolchain "an HTML page instead of the file, once" "odd 1" 0
toolchain "an HTML page every time: the step fails" "odd 99" 1

[ "$fails" -eq 0 ] && echo "all passed" || { echo "$fails failed"; exit 1; }
