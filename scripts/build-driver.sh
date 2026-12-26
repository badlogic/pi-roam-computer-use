#!/bin/sh
# Builds the helper on a Mac with Xcode's command line tools: driver/bin/mac-cu for Apple silicon and Intel, stripped and
# signed ad hoc, and driver/bin/mac-cu.json with the hashes the plugin and its tests check.
#
#   scripts/build-driver.sh
set -eu
cd "$(dirname "$0")/../driver"
minimum=14.0
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
for arch in arm64 x86_64; do
	xcrun swiftc -O -whole-module-optimization -swift-version 5 -target "$arch-apple-macosx$minimum" -o "$work/$arch" ./*.swift
done
mkdir -p bin
xcrun lipo -create "$work/arm64" "$work/x86_64" -output "$work/mac-cu"
xcrun strip -x "$work/mac-cu"
codesign --force --sign - --identifier badlogic.mac-cu "$work/mac-cu"
cp "$work/mac-cu" bin/mac-cu
binary=$(shasum -a 256 bin/mac-cu | cut -d ' ' -f 1)
source=$(LC_ALL=C; for file in *.swift; do printf '%s\n' "$file"; cat "$file"; done | shasum -a 256 | cut -d ' ' -f 1)
cat >bin/mac-cu.json <<JSON
{
	"binary": "$binary",
	"source": "$source",
	"minimumMacos": "$minimum"
}
JSON
cat bin/mac-cu.json
