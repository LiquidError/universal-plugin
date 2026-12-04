#!/bin/bash
# Tools/migrate/migrate.sh <folder> — build Tools/migrate and run the library-folder migration
# on <folder> (a copy of ~/Music/Universal Plug-In, never the real one: it changes the folder).
set -euo pipefail
cd "$(dirname "$0")/../.."
[ $# = 1 ] || { echo "usage: $0 <copy of ~/Music/Universal Plug-In>"; exit 2; }
case "$(cd "$1" && pwd)" in "$HOME/Music/Universal Plug-In") echo "refusing to run on the real folder; copy it first"; exit 2;; esac
mkdir -p build
clang -fobjc-arc -Wall -IExtension/Sources -framework Foundation \
  Extension/Sources/UPLibraries.m Extension/Sources/UPLibraryMigration.m Extension/Sources/UPFingerprint.c \
  Tools/migrate/main.m -o build/migrate
build/migrate "$1" Extension/Resources/default-library Extension/Resources/empty-library
