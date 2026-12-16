# syntax=docker/dockerfile:1.7
#
# Builds the Linux desktop app (.deb, .rpm, AppImage) with no toolchain on the host:
#
#   task desktop:docker                      # → dist/desktop/
#   docker build -f desktop/Dockerfile --build-arg KETUI_VERSION="$(go run ./cmd/version)" --output dist/desktop .
#
# The build context is the repository root. Toolchains match the CI job (.github/workflows/
# desktop.yml): Ubuntu 22.04, whose older glibc lets the AppImage and packages run on more
# distributions, Go from go.mod, Node 26 (LTS), pnpm 12, stable Rust.

ARG UBUNTU=22.04

# ---------- toolchains and system libraries (changes rarely: cached) ----------
FROM ubuntu:${UBUNTU} AS toolchain
ARG GO_VERSION=1.25.5
ARG NODE_MAJOR=26
ARG PNPM_VERSION=12.26.0
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends \
      build-essential ca-certificates curl wget file git xdg-utils \
      libwebkit2gtk-4.1-dev libxdo-dev libssl-dev libayatana-appindicator3-dev librsvg2-dev \
    && rm -rf /var/lib/apt/lists/*
# Go
RUN arch=$(dpkg --print-architecture) \
    && curl -fsSL "https://go.dev/dl/go${GO_VERSION}.linux-${arch}.tar.gz" | tar -C /usr/local -xz
# Node and pnpm
RUN curl -fsSL "https://deb.nodesource.com/setup_${NODE_MAJOR}.x" | bash - \
    && apt-get install -y --no-install-recommends nodejs \
    && rm -rf /var/lib/apt/lists/* \
    && npm install -g "pnpm@${PNPM_VERSION}"
# Rust
ENV RUSTUP_HOME=/usr/local/rustup CARGO_HOME=/usr/local/cargo
RUN curl --proto '=https' --tlsv1.2 -fsSL https://sh.rustup.rs | sh -s -- -y --profile minimal --default-toolchain stable
ENV PATH=/usr/local/cargo/bin:/usr/local/go/bin:$PATH \
    # Tauri's AppImage step runs linuxdeploy, itself an AppImage: without FUSE in a container it
    # must extract itself instead of mounting.
    APPIMAGE_EXTRACT_AND_RUN=1

# ---------- build ----------
FROM toolchain AS build
ARG KETUI_VERSION=dev
# Build as a user with an otherwise unused UID. The Tauri CLI opens an inotify watcher, and inotify
# instances are capped per UID across the whole host (fs.inotify.max_user_instances, often 128):
# container root shares the host root's count, which daemons usually exhaust.
ARG UID=10001
RUN useradd --create-home --uid "${UID}" builder \
    && chown -R builder /usr/local/cargo
USER builder
ENV GOPATH=/home/builder/go
# Parents of the cache mounts below, owned by the user (BuildKit would create them as root).
RUN mkdir -p /home/builder/.local/share/pnpm /home/builder/.cache /home/builder/go/pkg
WORKDIR /src
COPY --chown=builder . .
# Caches survive between builds (BuildKit), so a rebuild only recompiles what changed. The bundles
# live in the cached target dir, so they are copied out in the same step.
RUN --mount=type=cache,uid=${UID},target=/home/builder/.local/share/pnpm/store \
    --mount=type=cache,uid=${UID},target=/home/builder/go/pkg/mod \
    --mount=type=cache,uid=${UID},target=/home/builder/.cache/go-build \
    --mount=type=cache,uid=${UID},target=/usr/local/cargo/registry \
    --mount=type=cache,uid=${UID},target=/src/desktop/src-tauri/target \
    set -eux; \
    cd desktop; \
    pnpm install --frozen-lockfile; \
    touch /tmp/build-start; \
    # The version (from git, cmd/version, passed by `task desktop:docker`) also names the packages,
    # as plain X.Y.Z: installers take no pre-release or build part. `dev` keeps tauri.conf.json's.
    v="${KETUI_VERSION#v}"; v="${v%%[-+]*}"; \
    if echo "$v" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$'; then set -- --config "{\"version\":\"$v\"}"; else set --; fi; \
    # Builds web/ and the Go backend (scripts/sidecar.mjs), then the app and its packages.
    KETUI_VERSION="${KETUI_VERSION}" pnpm tauri build "$@"; \
    mkdir -p /home/builder/out; \
    # The target dir is a persistent cache: take only this build's packages, not older ones or
    # linuxdeploy's own AppImages.
    cd src-tauri/target/release/bundle; \
    find deb rpm appimage -maxdepth 1 -newer /tmp/build-start ! -name 'linuxdeploy*' \( -name '*.deb' -o -name '*.rpm' -o -name '*.AppImage' \) -exec cp {} /home/builder/out/ \; ; \
    ls -l /home/builder/out

# ---------- just the packages, for `docker build --output` ----------
FROM scratch AS artifacts
COPY --from=build /home/builder/out/ /
