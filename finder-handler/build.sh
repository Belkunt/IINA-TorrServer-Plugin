#!/bin/bash
# Сборка приложения-обработчика TorrServer.app
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/.." ROOT="$(cd "$HERE/../../.." && pwd)"ROOT="$(cd "$HERE/../../.." && pwd)" pwd)"
BUILD_DIR="$ROOT/.build"
OUT="${1:-$BUILD_DIR/TorrServer.app}"

mkdir -p "$BUILD_DIR"
rm -rf "$OUT"
mkdir -p "$OUT/Contents/MacOS" "$OUT/Contents/Resources"

echo "== swiftc main.swift"
swiftc -O -o "$OUT/Contents/MacOS/TorrServer" "$HERE/main.swift"

cp "$HERE/Info.plist" "$OUT/Contents/Info.plist"
printf 'APPL????' > "$OUT/Contents/PkgInfo"

echo "== иконка"
ICONSET="$BUILD_DIR/AppIcon.iconset"
rm -rf "$ICONSET"
if swift "$HERE/make_icon.swift" "$ICONSET" && iconutil -c icns "$ICONSET" -o "$OUT/Contents/Resources/AppIcon.icns"; then
  echo "иконка: ok"
else
  echo "иконка: пропущена (не критично)"
fi

echo "== ad-hoc подпись"
codesign --force --deep --sign - "$OUT" >/dev/null

echo "Собрано: $OUT"
