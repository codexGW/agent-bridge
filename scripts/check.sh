#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
npx eslint .
node scripts/check-cycles.mjs
node scripts/check-version.mjs
node scripts/check-hygiene.mjs
python3 -m py_compile host/desktop/*.py
