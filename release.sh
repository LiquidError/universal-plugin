#!/bin/bash
#
# release.sh — build a UniversalPlugin.app that other people can download and open:
# Release configuration, universal (arm64 + x86_64), signed with a Developer ID
# Application certificate, notarized by Apple, stapled, zipped into dist/.
#
# No Xcode UI anywhere: xcodegen → xcodebuild → codesign checks → notarytool → stapler.
#
# Usage
#   ./release.sh                 sign with the Developer ID identity in the keychain, notarize
#   ./release.sh --ad-hoc        dry run: same build, ad-hoc signed, no notarization (won't open
#                                on other Macs; checks that the Release/universal build is sound)
#   ./release.sh --skip-notarize sign for real but stop before notarytool (to inspect the app)
#
# Environment (all optional when the keychain holds exactly one Developer ID identity)
#   SIGN_IDENTITY   "Developer ID Application: Ink & Switch (TEAMID)" — the certificate's name
#   TEAM_ID         the ten-character team ID (defaults to the one in SIGN_IDENTITY's parenthesis)
#   NOTARY_PROFILE  keychain profile name saved by `notarytool store-credentials` (default below)
#
# One-time setup — needs the team's Account Holder, who alone can issue Developer ID certificates
#   1. Make a certificate request on this Mac (the private key stays here):
#        openssl req -new -newkey rsa:2048 -nodes -keyout devid.key -out devid.csr \
#          -subj "/emailAddress=you@inkandswitch.com/CN=Your Name/C=US"
#      Send devid.csr to the Account Holder; they upload it at
#      developer.apple.com → Certificates → + → "Developer ID Application" and send back a .cer.
#   2. Install it:  security import devid.key -k ~/Library/Keychains/login.keychain-db
#                   security import developerID_application.cer -k ~/Library/Keychains/login.keychain-db
#      Check:       security find-identity -v -p codesigning     (one "Developer ID Application" line)
#   3. Notarization credentials (your Apple ID must be a member of the team; the password is an
#      app-specific password made at account.apple.com → Sign-In and Security):
#        xcrun notarytool store-credentials "universal-plugin" --apple-id you@inkandswitch.com --team-id TEAMID
#
set -euo pipefail
cd "$(dirname "$0")"

AD_HOC=0
SKIP_NOTARIZE=0
for arg in "$@"; do
  case "$arg" in
    --ad-hoc) AD_HOC=1 ;;
    --skip-notarize) SKIP_NOTARIZE=1 ;;
    -h|--help) sed -n '2,/^set -e/p' "$0" | sed '$d' | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown argument: $arg (try --help)"; exit 2 ;;
  esac
done

NOTARY_PROFILE="${NOTARY_PROFILE:-universal-plugin}"
APP_NAME="UniversalPlugin"
APP="build/Release/$APP_NAME.app"
APPEX="$APP/Contents/PlugIns/${APP_NAME}Extension.appex"

command -v xcodegen >/dev/null 2>&1 || { echo "xcodegen not found: brew install xcodegen"; exit 1; }

# ---------------------------------------------------------------- identity
if [ "$AD_HOC" = 1 ]; then
  SIGN_IDENTITY="-"
  TEAM_ID=""
  SIGN_FLAGS=""
  INJECT_BASE=YES
else
  if [ -z "${SIGN_IDENTITY:-}" ]; then
    IDS=$(security find-identity -v -p codesigning | sed -n 's/.*"\(Developer ID Application: .*\)"$/\1/p')
    COUNT=$(printf '%s\n' "$IDS" | grep -c . || true)
    if [ "$COUNT" = 0 ]; then
      echo "No 'Developer ID Application' identity in the keychain."
      echo "Follow the one-time setup at the top of this script, or run with --ad-hoc for a dry run."
      exit 1
    elif [ "$COUNT" != 1 ]; then
      echo "Several Developer ID identities; pick one with SIGN_IDENTITY=\"…\":"
      printf '  %s\n' "$IDS"
      exit 1
    fi
    SIGN_IDENTITY="$IDS"
  fi
  if [ -z "${TEAM_ID:-}" ]; then
    TEAM_ID=$(printf '%s' "$SIGN_IDENTITY" | sed -n 's/.*(\([A-Z0-9]\{10\}\))$/\1/p')
    [ -n "$TEAM_ID" ] || { echo "Can't read a team ID from \"$SIGN_IDENTITY\"; set TEAM_ID=…"; exit 1; }
  fi
  SIGN_FLAGS="--timestamp"     # notarization requires a secure timestamp on every signature
  INJECT_BASE=NO               # or Xcode adds get-task-allow, which notarization rejects
  echo "==> Signing as: $SIGN_IDENTITY (team $TEAM_ID)"
fi

# ---------------------------------------------------------------- version
VERSION=$(/usr/libexec/PlistBuddy -c 'Print CFBundleShortVersionString' Extension/Info.plist)
BUILD_NO=$(/usr/libexec/PlistBuddy -c 'Print CFBundleVersion' Extension/Info.plist)
APP_VERSION=$(/usr/libexec/PlistBuddy -c 'Print CFBundleShortVersionString' App/Info.plist)
if [ "$VERSION" != "$APP_VERSION" ]; then
  echo "App/Info.plist says $APP_VERSION but Extension/Info.plist says $VERSION — keep them in step."
  exit 1
fi
echo "==> Version $VERSION ($BUILD_NO)"

# ---------------------------------------------------------------- build
echo "==> Generating Xcode project"
xcodegen generate

echo "==> Building (Release, arm64 + x86_64)"
rm -rf "$APP"
xcodebuild -project UniversalPlugin.xcodeproj \
           -target "$APP_NAME" \
           -configuration Release \
           SYMROOT="$(pwd)/build" \
           ARCHS="arm64 x86_64" ONLY_ACTIVE_ARCH=NO \
           CODE_SIGN_STYLE=Manual \
           CODE_SIGN_IDENTITY="$SIGN_IDENTITY" \
           DEVELOPMENT_TEAM="$TEAM_ID" \
           OTHER_CODE_SIGN_FLAGS="$SIGN_FLAGS" \
           CODE_SIGN_INJECT_BASE_ENTITLEMENTS="$INJECT_BASE" \
           build > build/release-build.log 2>&1 \
  || { echo "Build failed; the end of build/release-build.log:"; tail -40 build/release-build.log; exit 1; }
grep -E '^(warning|.*: warning:)' build/release-build.log || true
[ -d "$APPEX" ] || { echo "Build failed: $APPEX missing"; exit 1; }

# ---------------------------------------------------------------- checks
echo "==> Checking the build"
for bin in "$APP/Contents/MacOS/$APP_NAME" "$APPEX/Contents/MacOS/${APP_NAME}Extension"; do
  ARCHS=$(lipo -archs "$bin")
  case "$ARCHS" in
    *arm64*x86_64*|*x86_64*arm64*) echo "    $(basename "$bin"): $ARCHS" ;;
    *) echo "    $(basename "$bin") is not universal: $ARCHS"; exit 1 ;;
  esac
done
# Xcode injects get-task-allow (debugger attach) unless CODE_SIGN_INJECT_BASE_ENTITLEMENTS=NO,
# which the real-identity build sets. Notarization rejects it, so with a real identity this is fatal.
for bundle in "$APP" "$APPEX"; do
  if codesign -d --entitlements :- "$bundle" 2>/dev/null | grep -q get-task-allow; then
    if [ "$AD_HOC" = 1 ]; then
      echo "    $(basename "$bundle") carries get-task-allow (expected for ad-hoc; a Developer ID build won't)"
    else
      echo "    $(basename "$bundle") carries get-task-allow; notarization would reject it."
      exit 1
    fi
  fi
done
codesign --verify --deep --strict --verbose=1 "$APP" && echo "    signature verifies"

# ---------------------------------------------------------------- package
mkdir -p dist
ZIP="dist/$APP_NAME-$VERSION.zip"
zip_app() { rm -f "$ZIP"; ditto -c -k --keepParent "$APP" "$ZIP"; }
zip_app

if [ "$AD_HOC" = 1 ]; then
  echo
  echo "Dry run done: $ZIP (ad-hoc signed — Gatekeeper will refuse it on any other Mac)."
  exit 0
fi
if [ "$SKIP_NOTARIZE" = 1 ]; then
  echo
  echo "Signed but not notarized: $ZIP. Submit it later with"
  echo "  xcrun notarytool submit $ZIP --keychain-profile $NOTARY_PROFILE --wait && xcrun stapler staple $APP"
  exit 0
fi

# ---------------------------------------------------------------- notarize
echo "==> Submitting to Apple's notary service (usually a minute or two)"
RESULT=$(xcrun notarytool submit "$ZIP" --keychain-profile "$NOTARY_PROFILE" --wait --output-format json)
SUBMISSION_ID=$(printf '%s' "$RESULT" | python3 -c 'import json,sys; print(json.load(sys.stdin).get("id",""))')
STATUS=$(printf '%s' "$RESULT" | python3 -c 'import json,sys; print(json.load(sys.stdin).get("status",""))')
echo "    submission $SUBMISSION_ID: $STATUS"
if [ "$STATUS" != "Accepted" ]; then
  echo "==> Notarization log:"
  xcrun notarytool log "$SUBMISSION_ID" --keychain-profile "$NOTARY_PROFILE" || true
  exit 1
fi

echo "==> Stapling the ticket and re-zipping"
xcrun stapler staple "$APP"
xcrun stapler validate "$APP"
zip_app

echo "==> Gatekeeper's verdict"
spctl --assess --type exec --verbose=2 "$APP"

echo
echo "Done: $ZIP"
shasum -a 256 "$ZIP"
echo "Publish the zip. Users unzip, move $APP_NAME.app to /Applications and open it once; the plug-in then shows up in Logic."
