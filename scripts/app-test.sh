#!/bin/bash
# Shell app tests (Swift Testing). With Command Line Tools, swiftbuild does not always pass the Testing macro
# plugin to the compiler (`TestingMacros ... not found`), so its path is set explicitly.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
BIN="$(dirname "$(xcrun --find swift)")"
PLUGINS="$BIN/../lib/swift/host/plugins/testing"
EXTRA=()
# Some Command Line Tools releases (Swift 6.3) also leave out the Testing framework's search and runtime paths:
# the build fails with "no such module 'Testing'", the run with "Library not loaded: @rpath/lib_TestingInterop.dylib".
DEV="$BIN/../../Library/Developer"
if [[ -d "$DEV/Frameworks/Testing.framework" ]]; then
  EXTRA+=(-Xswiftc -F -Xswiftc "$DEV/Frameworks" -Xlinker -F -Xlinker "$DEV/Frameworks"
          -Xlinker -rpath -Xlinker "$DEV/Frameworks" -Xlinker -rpath -Xlinker "$DEV/usr/lib")
fi
# Parallel is safe: every test case has its own language (the .hubLang trait, a task-local L10n.$scope —
# app/README.md "Test language"), so suites no longer switch a process-wide language under each other.
exec swift test --package-path "$ROOT/app" -Xswiftc -plugin-path -Xswiftc "$PLUGINS" ${EXTRA[@]+"${EXTRA[@]}"} "$@"
