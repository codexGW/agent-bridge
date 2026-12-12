#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
dir="$HOME/.mozilla/native-messaging-hosts"
file="$dir/agent_bridge.json"
if [ "$#" -eq 1 ] && [ "$1" = --uninstall ]; then
  rm -f "$file"
  echo "Removed registration at $file"
  exit 0
elif [ "$#" -ne 0 ]; then
  echo "Usage: scripts/install.sh [--uninstall]" >&2
  exit 2
fi

for entry in host/host.mjs mcp/server.mjs; do
  if [ -f "$entry" ]; then
    chmod +x "$entry"
  else
    echo "Warning: $entry is absent. The bridge cannot run yet." >&2
  fi
done
mkdir -p "$dir"
node --input-type=module - "$file" <<'JS'
import { writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
const registration = {
  name: 'agent_bridge',
  description: 'Agent Bridge native host',
  path: resolve('host/host.mjs'),
  type: 'stdio',
  allowed_extensions: ['agent-bridge@local'],
}
writeFileSync(process.argv[2], JSON.stringify(registration, null, 2) + '\n')
JS
echo "Registered native host in $file"
