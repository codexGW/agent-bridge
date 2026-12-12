#!/bin/sh
# Inspect the environment without starting Zen, connecting to the bridge or writing files.
set -u
cd "$(dirname "$0")/.." || exit 1
status=0
ok() { echo "OK    $*"; }
warn() { echo "WARN  $*"; }
missing() { echo "FAIL  $*"; status=1; }

if command -v node >/dev/null; then
  version=$(node -v)
  if node -e 'const [major, minor] = process.versions.node.split(".").map(Number); process.exit(major > 20 || major === 20 && minor >= 18 ? 0 : 1)'; then
    ok "Node $version (runtime >=20.18)"
  else
    missing "Node $version (runtime needs >=20.18)"
  fi
  if node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 22 ? 0 : 1)'; then
    ok "Node $version (tests >=22)"
  else
    missing "Tests need Node >=22"
  fi
else
  missing "Node (runtime >=20.18, tests >=22)"
fi

for tool in openssl xdotool Xvfb metacity dbus-run-session xprop xev xmodmap; do
  if command -v "$tool" >/dev/null; then ok "$tool"; else missing "$tool"; fi
done
if command -v python3 >/dev/null; then
  ok "$(python3 -V)"
  if python3 -B -c 'import gi; gi.require_version("Atspi", "2.0"); from gi.repository import Atspi' 2>/dev/null; then
    ok "Python gi and Atspi 2.0"
  else
    missing "Python gi and Atspi 2.0"
  fi
else
  missing "Python 3 and AT-SPI bindings"
fi

zen=$(command -v "${ZEN_BIN:-zen}" 2>/dev/null || :)
if [ -f "$zen" ] && [ -x "$zen" ]; then
  if head -c 128 "$zen" | grep -aqE '^#!.*sh' && grep -aqE '(\$\{?HOME\b|~/)' "$zen"; then
    warn 'Zen is a shell wrapper using $HOME or ~/. Set ZEN_BIN to the binary for isolated tests.'
  else
    ok "Zen executable"
  fi
else
  missing "Zen executable (set ZEN_BIN or add zen to PATH)"
fi

registration="$HOME/.mozilla/native-messaging-hosts/agent_bridge.json"
reg_matches_checkout=0
if [ ! -f "$registration" ]; then
  warn "Native host registration absent"
elif ! command -v node >/dev/null; then
  warn "Cannot inspect registration without Node"
else
  reg_out=$(node --input-type=module - "$registration" <<'JS'
import { accessSync, constants, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
try {
  const reg = JSON.parse(readFileSync(process.argv[2], 'utf8'))
  if (reg.name !== 'agent_bridge' || reg.type !== 'stdio' ||
      !reg.allowed_extensions?.includes('agent-bridge@local')) throw Error()
  accessSync(reg.path, constants.X_OK)
  if (reg.path === resolve('host/host.mjs')) {
    console.log('MATCH')
  } else {
    console.log('OTHER')
  }
} catch {
  console.log('INVALID')
  process.exitCode = 1
}
JS
  ) || status=1
  case "$reg_out" in
    MATCH) reg_matches_checkout=1; ok "Native host registered for this checkout" ;;
    OTHER) warn "Native host registered for a different checkout" ;;
    *) echo "FAIL  Invalid registration or missing executable native host" ;;
  esac
fi

socket=${AGENT_BRIDGE_SOCKET:-${XDG_RUNTIME_DIR:+$XDG_RUNTIME_DIR/agent-bridge.sock}}
if [ -z "$socket" ]; then
  warn "Neither AGENT_BRIDGE_SOCKET nor XDG_RUNTIME_DIR is set"
elif [ ! -S "$socket" ]; then
  warn "Bridge socket absent"
elif [ ! -r /proc/net/unix ]; then
  warn "Bridge socket exists, cannot verify listener"
elif awk -v path="$socket" '
  $4 == "00010000" && $5 == "0001" {
    for (i=0; i<7; i++) sub(/^[^ ]+ +/, "")
    if ($0 == path) found=1
  }
  END {exit !found}
' /proc/net/unix; then
  if [ -n "${AGENT_BRIDGE_SOCKET:-}" ]; then
    ok "Bridge socket listening (AGENT_BRIDGE_SOCKET override)"
  elif [ "$reg_matches_checkout" -eq 1 ]; then
    ok "Bridge socket listening (registered to this checkout)"
  else
    warn "Bridge socket listening, but native host is not registered to this checkout"
  fi
else
  warn "Bridge socket exists without a visible listener"
fi
exit "$status"
