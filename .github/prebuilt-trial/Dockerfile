ARG BASE=ubuntu:24.04
FROM ${BASE}

ARG NODE_VERSION
RUN set -eu; \
    case "$(uname -m)" in \
      x86_64) \
        dnf install -y -q git zstd xz binutils; \
        dnf clean all; \
        arch=x64 ;; \
      aarch64) \
        apt-get update -qq; \
        apt-get install -y -qq --no-install-recommends \
          ca-certificates curl git zstd xz-utils build-essential python3 pkg-config binutils; \
        rm -rf /var/lib/apt/lists/*; \
        arch=arm64 ;; \
      *) exit 64 ;; \
    esac; \
    archive="node-v$NODE_VERSION-linux-$arch.tar.xz"; \
    url="https://nodejs.org/dist/v$NODE_VERSION"; \
    scratch=$(mktemp -d); \
    cd "$scratch"; \
    curl -fsSLO "$url/$archive"; \
    curl -fsSLO "$url/SHASUMS256.txt"; \
    grep -F "  $archive" SHASUMS256.txt | sha256sum -c -; \
    mkdir /opt/node; \
    tar -xJf "$archive" -C /opt/node --strip-components=1; \
    rm -rf "$scratch"

ENV PATH=/opt/node/bin:/opt/python/cp312-cp312/bin:${PATH}
ENV SHELL=/bin/bash
# The Ubuntu base can ship a default user home. Smoke requires an empty /home.
RUN corepack enable && rm -rf /home && mkdir -m 0755 /home
