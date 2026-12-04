#!/bin/zsh
# Builds Tools/uphost into build/uphost/UPHost.app, runs it against the *registered* plug-in
# (./build.sh first) in every hide mode, and reports from the unified log. A window appears
# for ~12 s per mode. Usage: Tools/uphost/uphost.sh [aumu|aumf|aufx] [mode ...]
set -e
cd "$(dirname "$0")/../.."
type=${1:-aumu}; shift || true
modes=("$@"); [ $# -eq 0 ] && modes=(hideview removeview orderout restore)
app=build/uphost/UPHost.app
mkdir -p $app/Contents/MacOS
cat > $app/Contents/Info.plist <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>com.inkandswitch.UPHost</string>
<key>CFBundleName</key><string>UPHost</string>
<key>CFBundleExecutable</key><string>UPHost</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>NSPrincipalClass</key><string>NSApplication</string>
<key>NSHighResolutionCapable</key><true/>
</dict></plist>
PLIST
clang -fobjc-arc -Wall -framework Cocoa -framework AVFoundation -framework CoreAudioKit -framework AudioToolbox \
      -o $app/Contents/MacOS/UPHost Tools/uphost/main.m
codesign -s - -f $app >/dev/null 2>&1
fail=0
for mode in $modes; do
  start=$(date '+%Y-%m-%d %H:%M:%S')
  $app/Contents/MacOS/UPHost $type $mode 2>/dev/null || { echo "$mode: host exited with $?"; fail=1; continue; }
  end=$(date '+%Y-%m-%d %H:%M:%S')
  log=$(/usr/bin/log show --start "$start" --end "$end" \
        --predicate '(process == "UPHost" OR process == "UniversalPluginExtension") AND (eventMessage CONTAINS "orderedDrawerAndWindowKeyLoopGroupingViews" OR eventMessage CONTAINS "catastrophic" OR eventMessage CONTAINS "viewIsBecomingVisible" OR eventMessage CONTAINS "uphost: showing again" OR eventMessage CONTAINS "restored state: pushing")' 2>/dev/null)
  if [ "$mode" = hold ]; then echo "hold: done (nothing to check: the view just stayed up)"; continue; fi
  if [ "$mode" = restore ]; then
    pushed=$(echo "$log" | grep -c 'restored state: pushing' || true)
    if [ "$pushed" -ge 1 ]; then echo "restore: ok (the page was told about the restored code)"; else echo "restore: FAIL (the page was not told)"; fail=1; fi
    continue
  fi
  asserted=$(echo "$log" | grep -c 'orderedDrawer\|catastrophic' || true)
  # visible again = a viewIsBecomingVisible after "showing again"
  back=$(echo "$log" | sed -n '/showing again/,$p' | grep -c viewIsBecomingVisible || true)
  if [ "$asserted" -eq 0 ] && [ "$back" -ge 1 ]; then echo "$mode: ok (bridge intact, view visible again)";
  else echo "$mode: FAIL (bridge errors: $asserted, visible again: $back)"; fail=1; fi
done
exit $fail
