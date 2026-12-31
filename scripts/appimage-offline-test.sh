#!/bin/sh
set -eu

image="$1"
deno="${2:-}"
work="$(mktemp -d)"
pid=""
stop_app() {
  if [ -n "$pid" ]; then
    /bin/kill -TERM -- "-$pid" 2>/dev/null || true
    wait "$pid" 2>/dev/null || true
    pid=""
  fi
}
cleanup() {
  stop_app
  rm -rf "$work"
}
trap cleanup EXIT

export HOME="$work/home"
export XDG_CONFIG_HOME="$HOME/.config"
export XDG_DATA_HOME="$HOME/.local/share"
export XDG_CACHE_HOME="$HOME/.cache"
export XDG_RUNTIME_DIR="$work/runtime"
export TMPDIR="$work"
export APPIMAGE_EXTRACT_AND_RUN=1
export GDK_BACKEND=x11
export LIBGL_ALWAYS_SOFTWARE=1
mkdir -p "$HOME" "$XDG_RUNTIME_DIR"
chmod 700 "$XDG_RUNTIME_DIR"

setsid "$image" > "$work/app.log" 2>&1 &
pid=$!
window=""
for attempt in $(seq 1 90); do
  if ! kill -0 "$pid" 2>/dev/null; then
    break
  fi
  window="$(xdotool search --onlyvisible --name '^Wave$' 2>/dev/null | sed -n '1p')"
  if [ -n "$window" ] && grep -Fq 'wave: frontend ready (' "$work/app.log"; then
    break
  fi
  sleep 1
done

if [ -z "$window" ] || ! grep -Fq 'wave: frontend ready (' "$work/app.log"; then
  cat "$work/app.log" >&2
  printf 'Wave did not open its window offline: %s\n' "$image" >&2
  exit 1
fi

sleep 12
if ! kill -0 "$pid" 2>/dev/null || ! xdotool search --onlyvisible --name '^Wave$' >/dev/null 2>&1; then
  cat "$work/app.log" >&2
  printf 'Wave did not remain open offline: %s\n' "$image" >&2
  exit 1
fi
printf 'Wave opened and remained running offline: %s\n' "$image"
stop_app

cat > "$work/yt-dlp" <<'MOCK'
#!/bin/sh
for arg in "$@"; do
  case "$arg" in
    --flat-playlist)
      printf '%s\n' '{"id":"abcdefghijk","title":"Test song","artist":"Test artist","duration":1}'
      exit 0
      ;;
    youtubepot-bgutilhttp:base_url=*)
      printf '%s\n' "$arg" > "$WAVE_PROVIDER_MARKER"
      exit 1
      ;;
  esac
done
exit 1
MOCK
cat > "$work/deno" <<'MOCK'
#!/bin/sh
deno="${WAVE_TEST_DENO:-$APPDIR/usr/lib/Wave/tools/deno}"
"$deno" eval 'import { createRequire } from "node:module"; const canvas = createRequire(import.meta.url)("canvas").createCanvas(1, 1); canvas.getContext("2d").fillRect(0, 0, 1, 1); if (!canvas.toBuffer().length) throw new Error("empty canvas");' > "$WAVE_PROVIDER_CANVAS_LOG" 2>&1 || exit 1
exec "$deno" "$@"
MOCK
chmod +x "$work/yt-dlp" "$work/deno"
config="$XDG_DATA_HOME/com.wave.app/library/config"
mkdir -p "$config"
printf 'YTDLP_PATH=%s\nDENO_PATH=%s\n' "$work/yt-dlp" "$work/deno" > "$config/.env"
export WAVE_TEST_DENO="$deno"
export WAVE_PROVIDER_MARKER="$work/provider-url"
export WAVE_PROVIDER_CANVAS_LOG="$work/canvas.log"
timeout 90 "$image" import 'https://www.youtube.com/watch?v=abcdefghijk' > "$work/import.log" 2>&1 || true
if [ ! -s "$WAVE_PROVIDER_MARKER" ]; then
  cat "$work/import.log" >&2
  [ ! -f "$WAVE_PROVIDER_CANVAS_LOG" ] || cat "$WAVE_PROVIDER_CANVAS_LOG" >&2
  printf 'Wave could not start its bundled provider: %s\n' "$image" >&2
  exit 1
fi
printf 'Wave started its bundled provider offline: %s\n' "$image"
