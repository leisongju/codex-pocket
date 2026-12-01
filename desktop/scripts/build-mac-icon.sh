#!/bin/sh
set -eu

desktop_dir=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
source_png="$desktop_dir/../ios/CodexPocket/Resources/Assets.xcassets/AppIcon.appiconset/AppIcon.png"
output="$desktop_dir/electron/icon.icns"
temp_dir=$(mktemp -d "${TMPDIR:-/tmp}/codex-pocket-icon.XXXXXX")
trap 'rm -rf "$temp_dir"' EXIT

iconset="$temp_dir/CodexPocket.iconset"
mkdir "$iconset"
for size in 16 32 128 256 512; do
  retina=$((size * 2))
  sips -z "$size" "$size" "$source_png" --out "$iconset/icon_${size}x${size}.png" >/dev/null
  sips -z "$retina" "$retina" "$source_png" --out "$iconset/icon_${size}x${size}@2x.png" >/dev/null
done

iconutil -c icns "$iconset" -o "$temp_dir/icon.icns"
mkdir -p "$(dirname "$output")"
mv "$temp_dir/icon.icns" "$output"
printf '%s\n' "$output"
