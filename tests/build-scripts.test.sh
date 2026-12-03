#!/bin/sh
set -eu

root="$(CDPATH= cd -- "$(dirname "$0")/.." && pwd -P)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
mkdir -p "$work/bin" "$work/project/scripts" "$work/project/src-tauri" "$work/home"
export HOME="$work/home"
export PATH="$work/bin:$PATH"
export BUILD_TEST_LOG="$work/log"

for script in "$root"/scripts/*.sh "$root/install.sh"; do
  sh -n "$script"
done
sh "$root/tests/linux-installer.test.sh"
python3 - "$root/scripts" <<'PY'
import ast
import pathlib
import sys
for path in pathlib.Path(sys.argv[1]).glob("*.py"):
    ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
PY
python3 "$root/tests/phone-accessible.test.py"

cat > "$work/bin/xprop" <<'MOCK'
#!/bin/sh
set -eu
test "$*" = '-id 123 WM_CLASS'
printf '%s\n' "$WINDOW_PROPERTY"
MOCK
chmod +x "$work/bin/xprop"
export WINDOW_PROPERTY='WM_CLASS(STRING) = "com.wave.app", "Com.wave.app"'
sh "$root/scripts/check-window-class.sh" 123 Com.wave.app
if sh "$root/scripts/check-window-class.sh" 123 com.wave.app > "$work/window.log" 2>&1; then
  printf 'A window instance was accepted as its class\n' >&2
  exit 1
fi
grep -Fq 'does not match com.wave.app' "$work/window.log"
WINDOW_PROPERTY='WM_CLASS:  not found.'; export WINDOW_PROPERTY
if sh "$root/scripts/check-window-class.sh" 123 '' > "$work/window.log" 2>&1; then
  printf 'A missing window class was accepted\n' >&2
  exit 1
fi

cp "$root/scripts/musl-build.sh" "$work/project/scripts/"
printf '{"app":"phone"}\n' > "$work/project/src-tauri/tauri.phone.conf.json"
cat > "$work/bin/apk" <<'MOCK'
#!/bin/sh
printf 'apk %s\n' "$*" >> "$BUILD_TEST_LOG"
MOCK
cat > "$work/bin/curl" <<'MOCK'
#!/bin/sh
printf 'curl %s\n' "$*" >> "$BUILD_TEST_LOG"
printf '%s\n' 'printf "rustup %s\n" "$*" >> "$BUILD_TEST_LOG"'
MOCK
cat > "$work/bin/npm" <<'MOCK'
#!/bin/sh
printf 'npm %s\n' "$*" >> "$BUILD_TEST_LOG"
MOCK
cat > "$work/bin/node" <<'MOCK'
#!/bin/sh
printf 'node %s\n' "$*" >> "$BUILD_TEST_LOG"
MOCK
cat > "$work/bin/cargo" <<'MOCK'
#!/bin/sh
printf 'cargo %s\n' "$*" >> "$BUILD_TEST_LOG"
printf 'rustflags %s\n' "$CARGO_TARGET_AARCH64_UNKNOWN_LINUX_MUSL_RUSTFLAGS" >> "$BUILD_TEST_LOG"
printf 'config %s\n' "$TAURI_CONFIG" >> "$BUILD_TEST_LOG"
exit "${BUILD_TEST_CARGO_STATUS:-0}"
MOCK
cat > "$work/bin/ldd" <<'MOCK'
#!/bin/sh
printf 'ldd %s\n' "$*" >> "$BUILD_TEST_LOG"
MOCK
chmod +x "$work/bin/"*
cd "$work/project"
sh scripts/musl-build.sh
grep -Fq 'apk add --no-cache build-base curl nodejs npm pkgconf' "$BUILD_TEST_LOG"
grep -Fxq 'rustup -y --profile minimal --no-modify-path' "$BUILD_TEST_LOG"
grep -Fxq 'npm ci' "$BUILD_TEST_LOG"
grep -Fxq 'node scripts/release.mjs musl' "$BUILD_TEST_LOG"
grep -Fxq 'cargo test --manifest-path src-tauri/Cargo.toml --release --target aarch64-unknown-linux-musl --lib' "$BUILD_TEST_LOG"
grep -Fxq 'rustflags -C target-feature=-crt-static' "$BUILD_TEST_LOG"
grep -Fxq 'config {"app":"phone"}' "$BUILD_TEST_LOG"
grep -Fxq 'ldd src-tauri/target/aarch64-unknown-linux-musl/release/wave' "$BUILD_TEST_LOG"

: > "$BUILD_TEST_LOG"
WAVE_MUSL_BUILD_ONLY=1 sh scripts/musl-build.sh
grep -Fxq 'node scripts/release.mjs musl' "$BUILD_TEST_LOG"
grep -Fxq 'ldd src-tauri/target/aarch64-unknown-linux-musl/release/wave' "$BUILD_TEST_LOG"
if grep -Eq '^(cargo |npm run build)' "$BUILD_TEST_LOG"; then
  printf 'The build-only mode ran tests or a separate frontend build\n' >&2
  exit 1
fi

: > "$BUILD_TEST_LOG"
WAVE_MUSL_TEST_ONLY=1 sh scripts/musl-build.sh
grep -Fxq 'npm run build' "$BUILD_TEST_LOG"
grep -Fxq 'cargo test --manifest-path src-tauri/Cargo.toml --release --target aarch64-unknown-linux-musl --lib' "$BUILD_TEST_LOG"
grep -Fxq 'config {"app":"phone"}' "$BUILD_TEST_LOG"
if grep -Eq '^(node |ldd )' "$BUILD_TEST_LOG"; then
  printf 'The test-only mode built or checked a musl package\n' >&2
  exit 1
fi

: > "$BUILD_TEST_LOG"
if BUILD_TEST_CARGO_STATUS=17 sh scripts/musl-build.sh; then
  printf 'A failed musl test unexpectedly succeeded\n' >&2
  exit 1
fi
if grep -Fq 'ldd ' "$BUILD_TEST_LOG"; then
  printf 'The musl build continued after the tests failed\n' >&2
  exit 1
fi
if WAVE_MUSL_TEST_ONLY=1 BUILD_TEST_CARGO_STATUS=17 sh scripts/musl-build.sh; then
  printf 'The test-only mode accepted a failed musl test\n' >&2
  exit 1
fi

mkdir "$work/cleanup-bin" "$work/gui-work"
sed -n '1,/^trap cleanup EXIT$/p' "$root/scripts/musl-gui-test.sh" > "$work/gui-cleanup.sh"
printf 'exit "${GUI_TEST_STATUS:-0}"\n' >> "$work/gui-cleanup.sh"
cat > "$work/cleanup-bin/mktemp" <<'MOCK'
#!/bin/sh
printf '%s\n' "$GUI_TEST_WORK"
MOCK
cat > "$work/cleanup-bin/rm" <<'MOCK'
#!/bin/sh
printf 'rm called\n' >> "$BUILD_TEST_LOG"
exit 1
MOCK
chmod +x "$work/cleanup-bin/"*
: > "$BUILD_TEST_LOG"
WAVE_TEST_KEEP_ARTIFACTS=1 GUI_TEST_WORK="$work/gui-work" \
  PATH="$work/cleanup-bin:$PATH" sh "$work/gui-cleanup.sh"
[ ! -s "$BUILD_TEST_LOG" ]
status=0
WAVE_TEST_KEEP_ARTIFACTS=1 GUI_TEST_STATUS=23 GUI_TEST_WORK="$work/gui-work" \
  PATH="$work/cleanup-bin:$PATH" sh "$work/gui-cleanup.sh" || status=$?
[ "$status" -eq 23 ]
mkdir "$work/gui-artifacts"
printf 'frontend log\n' > "$work/gui-work/app.log"
status=0
WAVE_TEST_KEEP_ARTIFACTS=1 WAVE_TEST_ARTIFACT_DIR="$work/gui-artifacts" GUI_TEST_STATUS=23 \
  GUI_TEST_WORK="$work/gui-work" PATH="$work/cleanup-bin:$PATH" \
  sh "$work/gui-cleanup.sh" || status=$?
[ "$status" -eq 23 ]
cmp "$work/gui-work/app.log" "$work/gui-artifacts/app.log"
