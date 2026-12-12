#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
version=$(node -p 'require("./package.json").version')
manifest=$(node -p 'require("./extension/manifest.json").version')
if [ "$version" != "$manifest" ]; then
  echo "Version mismatch (package $version, manifest $manifest)" >&2
  exit 1
fi

mkdir -p dist
out="dist/agent-bridge-$version.xpi"
# Always start with a new archive so removed files cannot survive a rebuild.
tmp=$(mktemp -d "$PWD/dist/build.XXXXXX")
trap 'rm -rf "$tmp"' EXIT
(
  cd extension
  zip -q -r -X "$tmp/addon.xpi" . -x \
    '[.]local/*' '*/[.]local/*' 'node_modules/*' '*/node_modules/*' \
    '__pycache__/*' '*/__pycache__/*' '*.pyc' \
    'test/*' '*/test/*' 'tests/*' '*/tests/*' '*.test.*' '*.spec.*' \
    'test.*' '*/test.*' 'test_*' '*/test_*' 'test-*' '*/test-*'
)
python3 - "$tmp/addon.xpi" <<'PY'
import re
import sys
import zipfile

excluded = re.compile(r"(^|/)(\.local|node_modules|__pycache__|tests?)(/|$)|\.(test|spec)\.|(^|/)test[._-]|\.pyc$")
with zipfile.ZipFile(sys.argv[1]) as xpi:
    if "manifest.json" not in xpi.namelist():
        sys.exit("Missing manifest.json at XPI root")
    for name in xpi.namelist():
        if excluded.search(name):
            sys.exit(f"Unexpected file in XPI: {name}")
PY
mv "$tmp/addon.xpi" "$out"
echo "Built $out"
