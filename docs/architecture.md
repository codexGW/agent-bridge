# Architecture

Milestone 1 connects the MCP server, relay and tab commands. The desktop
helper shown below is reserved for a later milestone.

```text
Agent ↔ mcp/server.mjs ↔ host/host.mjs ↔ extension/background.js
      stdio            Unix socket     native messaging
                              ↕
                     host/desktop/helper.py
                     --role atspi | --role x11
```

Each agent starts a stdio MCP server. Zen starts the native host when the
extension connects. Both Node processes use `AGENT_BRIDGE_SOCKET` or
`$XDG_RUNTIME_DIR/agent-bridge.sock`. The host relays calls and replies.
Only the extension uses WebExtension APIs.

## Import layers

Each row may import from earlier rows or its own row if no cycle results.
The numbers describe dependency order. `background.js` is the entry point.

| Layer | Flat modules under `extension/` | Responsibility |
| --- | --- | --- |
| 0 | `protocol.js`, `refs.js` | Wire constants and element references |
| 1 | `desktop.js`, `dialogs.js` | Desktop requests and dialog state |
| 2 | `tabs.js` | Tab and window selection |
| 3 | `pages.js` | Frame access, snapshots and screenshots |
| 4 | `actions.js` | Page interaction and observed outcomes |
| 5 | `network.js`, `api.js` | Request history and browser APIs |
| 6 | `background.js` | Add-on lifecycle, connection and dispatch |

`scripts/check-cycles.mjs` checks static imports and re-exports across
`extension/`, `host/` and `mcp/`, rejects `.cjs` files and dynamic `import()`
calls, and skips ESM graph parsing for classic scripts under
`extension/receiver/`. ESLint also forbids dynamic `import()` in runtime code.
Extension modules cannot import Node, host or MCP code. The shared protocol
imports nothing and uses no environment globals. Only layers 0, 2 and 6 have files
in this milestone.

## Page receiver

Inject four classic scripts in order into the extension's isolated world.
They share a scope and have no module imports.

1. `extension/receiver/outline.js` reads page structure and assigns references.
2. `extension/receiver/actions.js` performs requested interactions.
3. `extension/receiver/watch.js` observes outcomes during a requested action.
4. `extension/receiver/entry.js` routes messages to the preceding handlers.

## Key decisions

- **One protocol number.** The native port exchanges `hello` and `ready`
  with `PROTOCOL_VERSION` (initially `1`). The host checks the same integer
  on every socket request before dispatch. A mismatch returns
  `ERRORS.VERSION_MISMATCH` with both values. Package versions can change
  independently of wire compatibility.
- **One helper, separate roles.** The host starts `helper.py --role atspi`
  for accessibility or `helper.py --role x11` for desktop input. Each process
  can receive `--parent PID`. This keeps the two event loops independent.
  The current helper only parses arguments.
- **Report evidence.** Distinguish sending input from observing its result.
  A lost connection after dispatch can leave the outcome unknown.
