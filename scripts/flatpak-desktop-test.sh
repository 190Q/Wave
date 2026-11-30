#!/bin/sh
set -eu

exports="${XDG_DATA_HOME:-$HOME/.local/share}/flatpak/exports/share"
desktop="$exports/applications/com.wave.app.desktop"

flatpak list --user --app --columns=application,name | grep -Fx "$(printf 'com.wave.app\tWave')" >/dev/null
test -f "$desktop"
grep -Fx 'Name=Wave' "$desktop" >/dev/null
grep -Fx 'Icon=com.wave.app' "$desktop" >/dev/null
grep -Fx 'X-Purism-FormFactor=Workstation;Mobile;' "$desktop" >/dev/null
grep -F -- '--command=com.wave.app' "$desktop" >/dev/null
test -f "$exports/icons/hicolor/scalable/apps/com.wave.app.svg"
test -f "$exports/icons/hicolor/128x128/apps/com.wave.app.png"
