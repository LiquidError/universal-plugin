#!/bin/bash
# Tools/icon/make.sh — App/AppIcon.icns from Tools/icon/icon.svg (AppKit renders the SVG;
# nothing to install). Run it after editing the SVG and commit both.
set -euo pipefail
cd "$(dirname "$0")"
T=$(mktemp -d)
swiftc -O render.swift -o "$T/render"
mkdir "$T/AppIcon.iconset"
for n in 16 32 128 256 512; do
  "$T/render" icon.svg "$T/AppIcon.iconset/icon_${n}x${n}.png" $n
  "$T/render" icon.svg "$T/AppIcon.iconset/icon_${n}x${n}@2x.png" $((n * 2))
done
iconutil -c icns "$T/AppIcon.iconset" -o ../../App/AppIcon.icns
rm -rf "$T"
echo "wrote App/AppIcon.icns"
