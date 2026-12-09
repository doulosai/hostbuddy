#!/usr/bin/env bash
# Compile and run the issue-router prompt-injection tests.
# The tests fail while the vulnerability is present.
set -euo pipefail
cd "$(dirname "$0")/.."
OUT="${TMPDIR:-/tmp}/hostbuddy-prompt-injection-tests"
rm -rf "$OUT"
npx tsc --pretty false --module commonjs --target ES2022 --moduleResolution node --esModuleInterop --skipLibCheck --outDir "$OUT" --rootDir . tests/issue-router-prompt-injection.test.ts
ln -s "$(pwd)/node_modules" "$OUT/node_modules"
node --test "$OUT/tests/issue-router-prompt-injection.test.js"
