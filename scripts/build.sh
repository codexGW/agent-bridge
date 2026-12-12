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

# Package only regular, explicitly allowed extension assets; reject symlinks anywhere under extension/.
python3 - "$PWD/extension" "$tmp/addon.xpi" <<'PY'
import os
import re
import sys
import zipfile

ext_dir, out_zip = sys.argv[1], sys.argv[2]
skip_dirs = {".local", "node_modules", "__pycache__", "test", "tests", ".git"}
allowed_file = re.compile(r"^(manifest\.json|[a-zA-Z0-9_-]+\.js|receiver/[a-zA-Z0-9_-]+\.js|icons/[a-zA-Z0-9_-]+\.(svg|png))$")
test_name = re.compile(r"(^|/)test[._-]|\.(test|spec)\.")

packed = []
for cur, dirs, files in os.walk(ext_dir, followlinks=False):
    rel_cur = os.path.relpath(cur, ext_dir)
    if rel_cur == ".":
        rel_cur = ""
    kept_dirs = []
    for d in sorted(dirs):
        full = os.path.join(cur, d)
        rel = os.path.join(rel_cur, d) if rel_cur else d
        if os.path.islink(full):
            sys.exit(f"Symlink not allowed in extension/: {rel}")
        if d in skip_dirs or d.startswith("."):
            continue
        kept_dirs.append(d)
    dirs[:] = kept_dirs
    for f in sorted(files):
        full = os.path.join(cur, f)
        rel = (os.path.join(rel_cur, f) if rel_cur else f).replace(os.sep, "/")
        if os.path.islink(full):
            sys.exit(f"Symlink not allowed in extension/: {rel}")
        if not os.path.isfile(full):
            sys.exit(f"Non-regular file not allowed in extension/: {rel}")
        if f.startswith(".") or test_name.search(rel):
            continue
        if allowed_file.match(rel):
            packed.append((full, rel))

if not any(rel == "manifest.json" for _, rel in packed):
    sys.exit("Missing manifest.json at XPI root")

with zipfile.ZipFile(out_zip, "w", compression=zipfile.ZIP_DEFLATED) as xpi:
    for full, rel in packed:
        info = zipfile.ZipInfo(rel, date_time=(1980, 1, 1, 0, 0, 0))
        info.compress_type = zipfile.ZIP_DEFLATED
        info.external_attr = 0o644 << 16
        with open(full, "rb") as fh:
            xpi.writestr(info, fh.read())

with zipfile.ZipFile(out_zip) as xpi:
    if xpi.testzip() is not None:
        sys.exit("Built XPI failed integrity test")
    names = xpi.namelist()
    if "manifest.json" not in names:
        sys.exit("Missing manifest.json at XPI root")
    for name in names:
        if not allowed_file.match(name) or test_name.search(name):
            sys.exit(f"Unexpected file in XPI: {name}")
PY
mv "$tmp/addon.xpi" "$out"
echo "Built $out"
