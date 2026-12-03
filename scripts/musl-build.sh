#!/bin/sh
# Builds the aarch64 musl package, inside Alpine.
#
# The release workflow runs this in Alpine on an arm64 runner. Runtime and
# download tools are installed from Alpine packages by the phone installer.
#
# The tarball is written by scripts/release.mjs, which the workflow then hands
# to `release.mjs upload-musl`.
set -eu

apk add --no-cache \
  build-base curl nodejs npm pkgconf dbus-dev \
  gtk+3.0-dev gstreamer-dev gst-plugins-base-dev \
  libayatana-appindicator-dev librsvg-dev \
  openssl-dev webkit2gtk-4.1-dev xdotool-dev

# rustup rather than Alpine's rust, which trails the version the app needs. On
# Alpine the host rustup installs is the musl one, which is the target here.
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs \
  | sh -s -- -y --profile minimal --no-modify-path
export PATH="$HOME/.cargo/bin:$PATH"
export CARGO_TARGET_AARCH64_UNKNOWN_LINUX_MUSL_RUSTFLAGS="-C target-feature=-crt-static"

npm ci
if [ "${WAVE_MUSL_TEST_ONLY:-0}" != 1 ]; then
  node scripts/release.mjs musl
fi
if [ "${WAVE_MUSL_BUILD_ONLY:-0}" != 1 ]; then
  if [ "${WAVE_MUSL_TEST_ONLY:-0}" = 1 ]; then
    npm run build
  fi
  TAURI_CONFIG="$(cat src-tauri/tauri.phone.conf.json)" \
    cargo test --manifest-path src-tauri/Cargo.toml --release --target aarch64-unknown-linux-musl --lib
fi
if [ "${WAVE_MUSL_TEST_ONLY:-0}" != 1 ]; then
  ldd "${CARGO_TARGET_DIR:-src-tauri/target}/aarch64-unknown-linux-musl/release/wave"
fi
