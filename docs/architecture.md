# Architecture

Agent Bridge 1.4.2 connects all 19 MCP tools through the local host.
For a walkthrough of a call, including deadlines, input delivery and the
evidence in each result, see [How it works](how-it-works.md).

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
| 1 | `bodies.js`, `desktop.js`, `dialogs.js`, `downloads.js`, `network.js` | Desktop requests, dialog state, downloads, request history and bodies |
| 2 | `tabs.js` | Tab and window selection |
| 3 | `pages.js` | Frame access, snapshots and screenshots |
| 4 | `actions.js`, `settle.js`, `wait.js` | Page interaction, its observed outcomes, when a page is done and waits for a text, a change or a file |
| 5 | `api.js` | Browser APIs |
| 6 | `background.js` | Add-on lifecycle, connection and dispatch |

`scripts/check-cycles.mjs` checks static imports and re-exports across
`extension/`, `host/` and `mcp/`, rejects `.cjs` files and dynamic `import()`
calls, and skips ESM graph parsing for classic scripts under
`extension/receiver/`. ESLint also forbids dynamic `import()` in runtime code.
Extension modules cannot import Node, host or MCP code. The shared protocol
imports nothing and uses no environment globals. All seven layers are active.

## Page reads

Layer 6 resolves a read or action's tab before entering its queue. Layer 3 checks the
ref's tab against any explicit id. Layer 2 supplies the current tab, reports
where the user is and tracks the background reload of a discarded tab.

Layer 1 probes the browser through AT-SPI. A definite match raises
`DIALOG_OPEN` and possible matches appear in the read. Each injection or receiver message
has a five-second deadline. A timeout reports the last probe result or
uncertainty if the probe has stalled. Tab navigation and closure share this
hook.

Layer 3 lists frames and injects four ordered classic scripts into each exact
document id in the isolated world. Subsequent reads address that frame and
document. No page resource or module loader is needed.

1. `receiver/outline.js` installs a frozen, non-enumerable namespace for
   DOM and ARIA traversal, shadow roots, slots, viewport and box geometry.
2. `receiver/actions.js` supplies preflight checks, action steps and state reads.
3. `receiver/watch.js` observes mutations in the document and shadow roots,
   from when a page is first read until a minute has passed without a call for
   it, and counts the timers and frames the page asks for. A bounded walk can
   leave the outcome unknown.
4. `receiver/entry.js` owns the receiver id and up to 10,000 weak element
   references. It binds both operation factories to the same registry and
   dispatches messages from the background.

`receiver/first.js` is the manifest's one content script. It runs in every page
and frame before the page's scripts and makes an observer that is told of a
change before all others. `watch.js` has it watch while it does so itself,
which tells what uBlock Origin and Bitwarden ask for from what the page does.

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

## Actions and browser data

Layer 1 checks dialogs before and after actions. A definite or possible
match prevents dispatch. An interruption returns the dialog and progress
so far. Unavailable inspection produces a `dialogCheck` note.

Layer 4 rechecks the current document and receiver before sending steps. Clicks
and Enter submissions watch browser events, DOM changes and the page's timers
until those have calmed down, for about 150 ms if nothing follows. A double
click checks for navigation or new tabs after 50 ms. A scroll is one receiver
operation, which finds the area, scrolls it and answers once the page has heard
of it. Uploads use `ask` and `answer` messages on the originating port. Each
read returns up to 512 KiB in base64 with file metadata. A disconnect, timeout,
cancellation or changed file stops the transfer. Evaluation uses
`userScripts.execute` in the target document's MAIN world with a 30-second
wait.

With `snapshot` in an action's arguments, layer 6 adds the page to its result.
`settle.js` waits until the page is done, going by page loads, layer 1's
requests and what the page itself reports, and layer 3 reads it. `open_tab`
and `handle_dialog` bypass the tab's queue, so for them this part takes a turn
in it. MCP emits the JSON result followed by the outline as a second text
block.

`wait.js` has layer 3 read the page until a text shows, or until the page isn't
as last shown. The receivers report the next DOM change after each read, so it
reads again only then, or once a second for what changes without one. The call
takes its turn in the tab's queue without holding it.

`downloads.js` keeps when each of the last 1,000 downloads began and whether it
has ended. Results name those that began since their call, and a wait goes by
those since the last call that acted on the tab.

`network_requests` and `browser_api` bypass the page queues and dialog checks.
While enabled, passive `webRequest` listeners retain up to 500 rows and about 4
MiB per tab, keeping the newest row whole. What an action's page waits for is
kept apart from the rows for a minute, out of reach of those limits and of
clearing. A session marker reveals capture loss on background restart. Closing
or discarding a tab drops its history. Switching off clears it all. Browser API
calls resolve paths under `browser` or `navigator`, preserve the method receiver
and describe non-JSON values with `$type`.

`bodies.js` keeps what requests hold for the tabs that a call with
`bodies: true` named, until 15 minutes after the last one. Both of its
listeners are filtered by tab. The one for responses is blocking, and filtered
by type as well. It leaves out what Firefox may answer itself by signing in. A
response filter writes each piece on to the page before it keeps up to 1 MiB,
about 16 MiB per tab, apart from the rows' 4 MiB. When a row leaves the
history, `network.js` has its bodies dropped.

## Desktop operations

The background binds the native port to `desktop.js`. Layer 1 serializes keys,
typing, real clicks and hovers. It rechecks the connection, deadline and
cancellation when each turn arrives. A temporary random title prefix and
browser PID identify the X window. Tab selection events catch switches even
when the original tab is selected again. Layer 3 maps the element through
scaled and clipped frames into screen pixels. Layer 4 checks trusted events at
that point, aims anew if the page has moved or something has come over the
element since and compares modifier flags. The receiver disarms on request, on
pagehide or after 15 seconds. Browser menu events are tracked separately.

The host uses `xdotool` to find the marked window once per action, activate it
when needed and check focus before and after each key or text request.
`host/desktop/x11.py` sends pointer and keyboard events to that window with
`XSendEvent` and `event_mask=0`. This delivers events to the window owner even
when Zen selects input exclusively through XInput2. The helper uses the X
server's clock and keyboard map, pressing and releasing modifiers around each
key and adding Shift for characters in the shifted column.

`dialogs.js` compares the selected panel, non-discarded tabs, window titles
without the bridge's marks, and the exact page URL when available. With 30+
tabs Firefox can omit DocURL on background panels. A missing URL leaves
every otherwise matching tab eligible. Only one unshared dialog in a known
window is certain. A changing tab set triggers up to two retries. Candidates
at a page deadline produce `DIALOG_OPEN` with their ids. A lack of matches
does not establish that the page has no dialog. Navigation and closure also
watch for beforeunload. `handle_dialog` bypasses the tab queue and probes
afresh even during the one-minute backoff after an unavailable result.

## Key decisions

- **Waits end when the page is done.** One module decides that for every call,
  from what the page and the browser report, instead of a fixed pause. The
  limits come from recorded clicks and page loads on real sites. After 150 ms
  without a change hardly anything followed that wasn't announced by a timer,
  a frame or a request, and those are waited for. A click that sets nothing
  off takes about 0.17 seconds instead of 0.6, or of a whole second in a
  background tab.
- **A timer gets half a second.** How long it takes can't be told without
  hooking the page. Replaying 102 clicks recorded on real sites, the page came
  back without its change after 1 to 7 of them at 200 to 400 ms, and after
  none at 450. Half a second also covers the usual delay before a search or a
  save. An agent that misses a change needs another call, which takes longer
  than the wait. The clicks took half a second in the middle, instead of 0.7.
- **Closing a socket cancels its call.** The host sends `cancel` with the id of
  a call it relayed and has not answered. Layer 6 aborts that call's signal, as
  it does for every running call when the connection ends. The lower layers
  check the signal right before each step that changes something. Nobody
  receives the refusal. If the extension hears of it before the reply goes out,
  the diff baseline and the history of requests stay as they were. An extension
  that doesn't know `cancel` ignores the message, so the protocol number is
  unchanged.
- **Bodies are kept only where they were asked for.** A response filter sits in
  the way of the page's traffic. It costs about 0.2 ms per response. A crash of
  the add-on's process breaks off a response that passes through it, and a
  script isn't told when one breaks off by itself or is damaged in its first
  MiB. So no tab gets one until a call asks, and it doesn't stay for good. The
  first call can't show what came before it, and the requests have to be made
  again.
- **Pages are read with the browser's own getters.** In the isolated world each
  property of a page's node is looked up through Firefox's wrapper around it,
  which takes about ten times as long as the getter alone. So `outline.js`
  takes the getters and methods from their prototypes once and calls them on
  every node. One selector tells which elements have any of the attributes that
  names and states come from. The lines go back as one JSON text, since Firefox
  takes about 100 ms to hand over 14,000 objects and 2 ms for the text. A
  snapshot of 20,000 elements takes about 0.14 seconds instead of 0.6.
- **An action's diff covers the whole page.** Its baseline is the last
  snapshot of the page, whatever that showed. An interactive outline leaves
  out text, which is often all that an action changes. So layer 3 reads all of
  the page for one too and makes the outline from that answer, or asks for the
  outline alone if that read is cut short. Reading it all takes about one and
  a half times as long, some 60 instead of 40 ms on a long Wikipedia
  article. Without a baseline the action would have to return the whole page,
  up to about 30,000 characters.
- **Only what an outline lists gets an id.** A page keeps 10,000 of them and
  releases those unused the longest. Ids for everything read behind an
  interactive outline would push out the refs an agent is using.
- **One protocol number.** The native port exchanges `hello` and `ready`
  with `PROTOCOL_VERSION` (initially `1`). The host checks the same integer
  on every socket request before dispatch. A mismatch returns
  `ERRORS.VERSION_MISMATCH` with both values. Package versions can change
  independently of wire compatibility.
- **Independent lazy helpers.** The host starts `helper.py --role atspi`
  for accessibility and `helper.py --role x11` for desktop input, each under
  `python3 -I` with `--parent PID`. Each accepts only its own JSON-lines
  operations. AT-SPI requests use 2 s and 5 s library timeouts when available.
  After 6 s the host terminates just the affected process, escalating from
  SIGTERM to SIGKILL after 300 ms. X11 releases spare keycodes after 2 s of
  inactivity or on orderly exit. A per-display journal in the socket directory
  records the code and symbol before binding. On restart the helper clears
  surviving bindings that still match. A parent death signal handles host crashes.
- **Report evidence.** Distinguish sending input from observing its result.
  A lost connection after dispatch can leave the outcome unknown.
