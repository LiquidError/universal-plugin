#!/bin/bash
# test.sh — headless tests (no host needed). `./test.sh --au` also runs auval
# against the registered components (requires a prior ./build.sh).
set -uo pipefail
cd "$(dirname "$0")"

tests/run.sh || exit 1

# The tests ran the repo's default library; say so if the installed one (where a Debug build
# edits it) has moved on. A note, not a failure.
if [ -d "$HOME/Music/Universal Plug-In/library-versions/default" ] && ! Tools/default-library.sh status >/dev/null 2>&1; then
  echo "note: the installed default library differs from the repo's (tests used the repo's):"
  Tools/default-library.sh status | sed 's/^/  /' || true
  echo "  Tools/default-library.sh pull copies the changes in."
fi

if [ "${1:-}" = "--au" ]; then
  echo "==> auval"
  auval -v aumu Unpi InSw || exit 1
  auval -v aumf Unpi InSw || exit 1
  auval -v aufx Unpi InSw || exit 1
fi
