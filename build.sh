#!/bin/bash
#
# build.sh — generate the Xcode project, build, register, validate.
#
set -euo pipefail
cd "$(dirname "$0")"

if ! command -v xcodegen >/dev/null 2>&1; then
  echo "xcodegen not found. Install with:  brew install xcodegen"
  echo "(Or create an Xcode project manually — see README.md.)"
  exit 1
fi

echo "==> Generating Xcode project"
xcodegen generate

echo "==> Building (Debug)"
xcodebuild -project UniversalPlugin.xcodeproj \
           -target UniversalPlugin \
           -configuration Debug \
           SYMROOT="$(pwd)/build" \
           build

APP="build/Debug/UniversalPlugin.app"
echo "==> Launching container app once to register the Audio Unit"
open "$APP"
sleep 3

echo "==> Registered components (pluginkit):"
pluginkit -mv | grep -i universalplugin || true

echo "==> Validating with auval (instrument)"
auval -v aumu Unpi InSw || { echo "aumu validation failed — see README troubleshooting"; exit 1; }

echo "==> Validating with auval (music effect)"
auval -v aumf Unpi InSw || { echo "aumf validation failed — see README troubleshooting"; exit 1; }

echo "==> Validating with auval (audio effect)"
auval -v aufx Unpi InSw || { echo "aufx validation failed — see README troubleshooting"; exit 1; }

echo
echo "Done. In Logic Pro:"
echo "  Instrument slot -> AU Instruments -> Ink & Switch -> Universal Plug-In        (synths)"
echo "  Instrument slot -> AU MIDI-controlled Effects -> Ink & Switch -> Universal Plug-In  (MIDI + sidechain audio)"
echo "  Audio FX slot   -> Ink & Switch -> Universal Plug-In                          (effects)"
echo "If Logic was open during install, restart it (it caches the AU scan)."
echo "In Ableton Live: browser -> Plug-Ins -> Audio Units -> Ink & Switch (Settings -> Plug-Ins: Audio Units on; Rescan)."
