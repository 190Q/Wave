#!/bin/sh
set -eu

root="$(CDPATH= cd -- "$(dirname "$0")/.." && pwd -P)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
mkdir -p "$work/bin" "$work/home"
export HOME="$work/home"
export PATH="$work/bin:/usr/bin:/bin"
export MOCK_LOG="$work/log" MOCK_JSON="$work/release.json"
unset WAVE_PREFIX XDG_DATA_HOME
sed "s|/etc/os-release|$work/os-release|g" "$root/install.sh" > "$work/install.sh"

cat > "$work/bin/uname" <<'MOCK'
#!/bin/sh
printf '%s\n' x86_64
MOCK
cat > "$work/bin/ldd" <<'MOCK'
#!/bin/sh
printf '%s\n' glibc
MOCK
cat > "$work/bin/curl" <<'MOCK'
#!/bin/sh
case "$*" in
  *api.github.com*) cat "$MOCK_JSON"; exit ;;
esac
while [ "$#" -gt 0 ]; do
  case "$1" in
    https://*) printf 'download %s\n' "$1" >> "$MOCK_LOG" ;;
    -o) printf 'package\n' > "$2"; shift ;;
  esac
  shift
done
MOCK
cat > "$work/bin/sudo" <<'MOCK'
#!/bin/sh
exec "$@"
MOCK
cat > "$work/bin/dpkg-query" <<'MOCK'
#!/bin/sh
[ -n "${MOCK_DEB_STATUS:-}" ] || exit 1
printf '%s' "$MOCK_DEB_STATUS"
MOCK
cat > "$work/bin/dpkg" <<'MOCK'
#!/bin/sh
if [ "$1" = -s ]; then
  [ "${MOCK_DEB_INSTALLED:-0}" = 1 ]
else
  printf 'dpkg %s\n' "$*" >> "$MOCK_LOG"
fi
MOCK
cat > "$work/bin/rpm" <<'MOCK'
#!/bin/sh
if [ "$1" = -q ]; then
  [ "${MOCK_RPM_INSTALLED:-0}" = 1 ]
else
  printf 'rpm %s\n' "$*" >> "$MOCK_LOG"
fi
MOCK
for tool in apt-get dnf; do
  cat > "$work/bin/$tool" <<'MOCK'
#!/bin/sh
printf '%s %s\n' "$(basename "$0")" "$*" >> "$MOCK_LOG"
MOCK
done
chmod +x "$work/bin/"*

cat > "$MOCK_JSON" <<'JSON'
{"browser_download_url": "https://example.test/Wave_1.2.3_amd64.deb"}
{"browser_download_url": "https://example.test/Wave-1.2.3-1.x86_64.rpm"}
{"browser_download_url": "https://example.test/Wave_1.2.3_amd64.AppImage"}
JSON

printf 'ID=fedora\n' > "$work/os-release"
: > "$MOCK_LOG"
MOCK_DEB_STATUS=config-files sh "$work/install.sh" --version 1.2.3
grep -Fq 'download https://example.test/Wave-1.2.3-1.x86_64.rpm' "$MOCK_LOG"
grep -Eq '^dnf install -y .*/wave\.rpm$' "$MOCK_LOG"
! grep -Eq '^(dpkg|apt-get) ' "$MOCK_LOG"

printf 'ID=ubuntu\nID_LIKE=debian\n' > "$work/os-release"
: > "$MOCK_LOG"
sh "$work/install.sh" --version 1.2.3
grep -Fq 'download https://example.test/Wave_1.2.3_amd64.deb' "$MOCK_LOG"
grep -Eq '^apt-get install -y .*/wave\.deb$' "$MOCK_LOG"
! grep -Eq '^(rpm|dnf) ' "$MOCK_LOG"

printf 'ID=nobara\nID_LIKE="fedora"\n' > "$work/os-release"
: > "$MOCK_LOG"
if MOCK_DEB_STATUS=unpacked sh "$work/install.sh" --version 1.2.3 > "$work/conflict.log" 2>&1; then
  printf 'A registered Debian package was silently overwritten\n' >&2
  exit 1
fi
grep -Fq 'sudo dpkg --remove wave' "$work/conflict.log"
[ ! -s "$MOCK_LOG" ]

if MOCK_DEB_STATUS=unpacked MOCK_RPM_INSTALLED=1 sh "$work/install.sh" --version 1.2.3 > "$work/conflict.log" 2>&1; then
  printf 'Conflicting Debian and RPM packages were silently accepted\n' >&2
  exit 1
fi
grep -Fq 'then reinstall the RPM' "$work/conflict.log"
[ ! -s "$MOCK_LOG" ]

MOCK_DEB_INSTALLED=1 MOCK_RPM_INSTALLED=1 sh "$work/install.sh" --uninstall
grep -Fxq 'dnf remove -y wave' "$MOCK_LOG"
! grep -Eq '^(dpkg|apt-get) ' "$MOCK_LOG"

printf 'ID=fedora\n' > "$work/os-release"
cat > "$MOCK_JSON" <<'JSON'
{"browser_download_url": "https://example.test/Wave_1.2.3_amd64.deb"}
{"browser_download_url": "https://example.test/Wave_1.2.3_amd64.AppImage"}
JSON
: > "$MOCK_LOG"
sh "$work/install.sh" --version 1.2.3
grep -Fq 'download https://example.test/Wave_1.2.3_amd64.AppImage' "$MOCK_LOG"
[ -x "$HOME/.local/bin/wave" ]
! grep -Eq '^(dpkg|apt-get|rpm|dnf) ' "$MOCK_LOG"

printf 'Linux package selection passed\n'
