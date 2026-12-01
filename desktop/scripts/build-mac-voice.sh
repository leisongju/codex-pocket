#!/bin/sh
set -eu

desktop_dir=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
source_file="$desktop_dir/scripts/voice-helper.swift"
info_plist="$desktop_dir/electron/mac-voice-info.plist"
output="$desktop_dir/electron/voice-helper"
temp_dir=$(mktemp -d "${TMPDIR:-/tmp}/codex-pocket-voice.XXXXXX")
trap 'rm -rf "$temp_dir"' EXIT

MACOSX_DEPLOYMENT_TARGET=13.0 xcrun swiftc -O "$source_file" \
  -Xlinker -sectcreate -Xlinker __TEXT -Xlinker __info_plist -Xlinker "$info_plist" \
  -o "$temp_dir/voice-helper"
mv "$temp_dir/voice-helper" "$output"
printf '%s\n' "$output"
