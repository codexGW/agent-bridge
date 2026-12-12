# Architecture

Milestone 2 connects the MCP server, relay, tab commands and page readers. The desktop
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
imports nothing and uses no environment globals. Layers 4 and 5
and the desktop module in layer 1 are planned.

## Page reads

Layer 6 resolves a read's tab before entering its queue. Layer 3 checks the
ref's tab against any explicit id. Layer 2 supplies the current tab, reports
where the user is and tracks the background reload of a discarded tab.

Layer 1 accepts a dialog probe. A definite match raises `DIALOG_OPEN` and
possible matches appear in the read. The default probe reports unavailable
until desktop inspection is connected. Each injection or receiver message
has a five-second deadline. A timeout reports the last probe result or
uncertainty if the probe has stalled. Tab navigation and closure share this
hook.

Layer 3 lists frames and injects two ordered classic scripts into each exact
document id in the isolated world. Subsequent reads address that frame and
document. No page resource or module loader is needed.

1. `receiver/outline.js` installs a frozen, non-enumerable namespace for
   DOM and ARIA traversal, shadow roots, slots, viewport and box geometry.
2. `receiver/entry.js` owns the receiver id and up to 10,000 weak element
   references. It dispatches snapshot, viewport and rectangle requests from
   the background. Future action and watch scripts can register operations
   through factories injected between the two scripts.

Layer 0 associates each public ref with the tab, frame, document, receiver
and local id. It reserves blocks of 4,096 numbers in local extension storage
before use. Restarting skips the unused numbers. Back/forward caching suspends
refs for up to 30 documents per tab. Releases, eviction and tab closure
remove obsolete bindings.

Snapshots place child documents under their frame elements. The walk allows
30 documents, 100,000 nodes and three seconds of walker time in total, with
one second, 16 MiB of outline and one million work units per document.
Incomplete reads clear the diff baseline. Complete outlines are compared
before trimming whole lines for display. Screenshots map element boxes through
clipping ancestors and scaled frames, then compensate for tab zoom. Both
reads recheck document ids before returning. MCP emits an image block followed
by a text note for captures.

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
