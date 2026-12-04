#!/bin/bash
# Tools/default-library.sh — keep the repo's default library and the installed one in step.
#
# The plug-in installs the bundle's default library (Extension/Resources/default-library/) as
# ~/Music/Universal Plug-In/library-versions/default/<fingerprint>/. A Debug build leaves that
# folder writable and links its examples, so you develop the default inside the plug-in: Save
# in the library tab writes library.js, Save on a linked example writes the example, an
# outside edit reloads — no rebuild. This script moves those edits into the repo and back,
# using the most recently installed default (the newest build's):
#
#   Tools/default-library.sh [status]   what differs (default)
#   Tools/default-library.sh diff       the differences, as a unified diff (folder → repo)
#   Tools/default-library.sh pull       copy new/changed files from the folder into the repo
#   Tools/default-library.sh push       copy the repo's files into the folder (overwrites them)
#
# Neither direction deletes: a file on one side only is reported, for you to remove.
# origin.txt is the plug-in's note about the install, not part of the library. After a pull,
# the next build installs the result as a new version (its fingerprint changed).
set -euo pipefail
cd "$(dirname "$0")/.."

REPO="Extension/Resources/default-library"
VERSIONS="${UP_FOLDER:-$HOME/Music/Universal Plug-In}/library-versions/default"
cmd="${1:-status}"

[ -d "$VERSIONS" ] || { echo "no installed default: $VERSIONS (open the plug-in once)"; exit 1; }
FOLDER="$VERSIONS/$(ls -t "$VERSIONS" | grep -E '^[0-9a-f]{12}$' | head -1)"
[ -d "$FOLDER" ] || { echo "no installed default in $VERSIONS"; exit 1; }

names() { (cd "$1" && find . -type f ! -name '.*' ! -path './origin.txt' | sed 's|^\./||') || true; }
all=$( { names "$REPO"; names "$FOLDER"; } | sort -u )

differs=0
while IFS= read -r n; do
  [ -n "$n" ] || continue
  r="$REPO/$n"; f="$FOLDER/$n"
  if [ ! -f "$f" ]; then
    case "$cmd" in
      push) mkdir -p "$(dirname "$f")"; cp "$r" "$f"; echo "pushed  $n (new)";;
      *) echo "repo only    $n"; differs=1;;
    esac
  elif [ ! -f "$r" ]; then
    case "$cmd" in
      pull) mkdir -p "$(dirname "$r")"; cp "$f" "$r"; echo "pulled  $n (new — git add it)";;
      *) echo "folder only  $n"; differs=1;;
    esac
  elif ! cmp -s "$r" "$f"; then
    differs=1
    case "$cmd" in
      pull) cp "$f" "$r"; echo "pulled  $n";;
      push) chmod u+w "$f"; cp "$r" "$f"; echo "pushed  $n";;
      diff) diff -u --label "repo/$n" --label "folder/$n" "$r" "$f" || true;;
      status) echo "differs      $n";;
      *) echo "usage: Tools/default-library.sh [status|diff|pull|push]"; exit 2;;
    esac
  fi
done <<< "$all"

if [ "$cmd" = status ] || [ "$cmd" = diff ]; then
  [ $differs = 0 ] && echo "default library: the repo and $FOLDER match"
  exit $differs
fi
