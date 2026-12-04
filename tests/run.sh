#!/bin/bash
#
# tests/run.sh — build uprender and run every tests/dsp/*.js headlessly.
#
# Each test file starts with a directive line:
#   // @uprender: --blocks 100 --expect-rms 0:0.10:0.11
# and optionally
#   // @expect-exit: 1          (default 0)
#
set -uo pipefail
cd "$(dirname "$0")/.."

mkdir -p build tests/out/media
echo "==> Building uprender"
clang -std=gnu11 -O1 -Wall -Wextra -Wno-unused-parameter \
      -IExtension/Sources \
      -framework JavaScriptCore -framework CoreFoundation \
      Extension/Sources/JSEngine.c Extension/Sources/UPFingerprint.c Tools/uprender/main.c -o build/uprender || exit 1
# Without the allow-jit entitlement JavaScriptCore runs the interpreter (~8× slower than the
# plug-in, which has it). Ad-hoc signing with the entitlement is enough locally.
codesign -s - -f --entitlements tests/uprender.entitlements build/uprender 2>/dev/null \
  || echo "warning: could not sign uprender; tests run on the interpreter"

pass=0; fail=0
for t in tests/dsp/*.js; do
  args=$(grep -m1 '@uprender:' "$t" | sed 's/.*@uprender:[[:space:]]*//')
  want=$(grep -m1 '@expect-exit:' "$t" | sed 's/.*@expect-exit:[[:space:]]*//')
  want=${want:-0}
  out=$(eval build/uprender "$t" $args 2>&1)
  got=$?
  if [ "$got" = "$want" ]; then
    pass=$((pass+1)); echo "PASS  $t"
  else
    fail=$((fail+1)); echo "FAIL  $t  (exit $got, wanted $want)"
    echo "$out" | sed 's/^/      /'
  fi
done

# Every bundled example compiles; every one that sounds on its own (not the delay, the sampler or
# the MIDI monitor, which need input) makes sound when a note is played.
for t in Extension/Resources/default-library/examples/*.js; do
  case "$(basename "$t")" in
    05-*|10-*|11-*) args="--blocks 50" ;;
    *) args="--midi 0:903C64 --blocks 200 --expect-rms 0:0.01:1" ;;
  esac
  out=$(eval build/uprender "$t" $args 2>&1)
  if [ $? = 0 ]; then
    pass=$((pass+1)); echo "PASS  $t"
  else
    fail=$((fail+1)); echo "FAIL  $t"
    echo "$out" | sed 's/^/      /'
  fi
done

# A new library's starters use only what is built in: they run with no library at all.
for k in sound synth effect; do
  t="Extension/Resources/empty-library/new-$k.js"
  case $k in
    sound) args="--blocks 50 --expect-rms 0:0.05:1" ;;
    synth) args="--midi 0:903C64 --blocks 200 --expect-rms 0:0.01:1" ;;
    effect) args="--input sine --blocks 50 --expect-rms 0:0.1:1" ;;
  esac
  out=$(eval build/uprender "$t" --library none $args 2>&1)
  if [ $? = 0 ]; then pass=$((pass+1)); echo "PASS  $t"; else fail=$((fail+1)); echo "FAIL  $t"; echo "$out" | sed 's/^/      /'; fi
done

# Library folders (UPLibraries, Objective-C): resolution rules, the @library line, copies.
scratch=$(mktemp -d)
if clang -fobjc-arc -Wall -IExtension/Sources -framework Foundation Extension/Sources/UPLibraries.m \
     Extension/Sources/UPFingerprint.c tests/native/libraries.m -o build/libraries-test && \
   out=$(build/libraries-test "$scratch" 2>&1); then
  pass=$((pass+1)); echo "PASS  tests/native/libraries.m"
else
  fail=$((fail+1)); echo "FAIL  tests/native/libraries.m"; echo "$out" | sed 's/^/      /'
fi
rm -rf "$scratch"

echo "==> uprender: $pass passed, $fail failed"

if command -v node >/dev/null 2>&1; then
  echo "==> JS runtime tests (node --test)"
  if ! node --test 'tests/js/*.test.js'; then fail=$((fail+1)); fi
else
  echo "==> node not found; skipping tests/js"
fi

[ "$fail" = 0 ]
