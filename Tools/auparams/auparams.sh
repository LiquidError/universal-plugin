#!/bin/zsh
# Builds Tools/auparams into build/auparams/AUParams.app and runs it against the *registered*
# plug-in (./build.sh first): an AUv2-API host that treats parameters the way Ableton Live
# does. A window appears for ~14 s. Usage: Tools/auparams/auparams.sh [aumu|aumf|aufx] [deaf]
set -e
cd "$(dirname "$0")/../.."
app=build/auparams/AUParams.app
mkdir -p $app/Contents/MacOS
cat > $app/Contents/Info.plist <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>com.inkandswitch.AUParams</string>
<key>CFBundleName</key><string>AUParams</string>
<key>CFBundleExecutable</key><string>AUParams</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>NSPrincipalClass</key><string>NSApplication</string>
<key>NSHighResolutionCapable</key><true/>
</dict></plist>
PLIST
clang -fobjc-arc -Wall -framework Cocoa -framework AudioToolbox -framework CoreAudioKit \
      -o $app/Contents/MacOS/AUParams Tools/auparams/main.m
codesign -s - -f $app >/dev/null 2>&1
$app/Contents/MacOS/AUParams "$@" 2>/dev/null
