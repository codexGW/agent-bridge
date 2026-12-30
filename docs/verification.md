# Verification

## 1. Launch

From a separate worktree run `npm ci` and `npm run build`. For both
Zen suites, set `ZEN_BIN` to the Zen executable.
A launcher tied to the original HOME may fail in isolation.

If testing remotely, set `AGENT_BRIDGE_TEST_HOST` outside the repository and
connect with `ssh "$AGENT_BRIDGE_TEST_HOST"`. Use a separate checkout there
and run the same commands on that machine.

## 2. Doctor

Run `npm run doctor` on the test machine. Missing prerequisites or an invalid
registration produce a nonzero exit. Read warnings even on exit zero.
An absent registration or socket is expected before launch. A listener can
belong to another checkout. Its presence does not prove a working handshake.

## 3. Drive

Run `npm run check` and `npm run test:unit`. These exercise the repository
checks, the package build, temporary registration, helper arguments, framing,
the host and MCP processes, focus recovery and tab commands with mock events.
They also check ref allocation and eviction, dialog probes, ordered receiver
scripts, exact frame targeting, diffs, screenshot blocks and pre-send failures.
The action tests cover gesture validation, editor text checks, dialog outcomes,
chunked file reads, request retention and API serialization. The transport
tests check all 19 tool names, array arguments and `--no-activate`. A stalled
helper fixture checks process isolation. Fake Xlib, clocks and event targets
exercise keycode recovery, modifier order, Unicode typing, window targeting,
X error handler restoration, trusted-event filtering and cleanup. Check modifier
discrepancies and combined click and cleanup errors. Regression tests cover
lost dialog answers, interrupted prompt typing, corrupt X11 journals and
document or tab removal while reserving refs. The cancellation tests cancel
calls at every simulated wait and check that they take no further step.
The same simulation, whose page runs the real `watch.js`, checks when a page
counts as done, how long that takes, that the result covers all of that time,
when an action's page is left out and that one read for a cancelled call, or
too late, does not count as the last one shown.
Stage new files first so the tracked-file hygiene check includes them.
To also guard against private host or machine names locally without committing
them, point `AGENT_BRIDGE_HYGIENE_TERMS` at a private line-separated wordlist
(or place a `hygiene-terms` file in the gitignored local folder).

Run `ZEN_BIN=/path/to/zen npm run test:browser` on the isolated test machine.
The harness builds the XPI and registers the host under a throwaway HOME.
It starts headless Zen with a private profile, XDG directories and socket.
Only that process exposes a WebDriver BiDi endpoint to the harness.

Compare MCP replies with browser windows, tab state and loopback requests.
The suite checks load outcomes (including the 20-second timeout), popups,
multiple windows, add-on reload, protocol mismatch and queued commands,
including one cancelled before its turn and one cancelled between two steps.
It turns the bridge off, restarts Zen and checks recovery after a socket conflict.

The reading suite serves loopback fixtures under distinct hostnames. Only the
temporary profile maps `busy.test` to loopback and grants local file access for
the permission test. Check outlines against marked elements, including closed
shadows, slots, strict CSP, nested frames and fields in `<math>` or `<svg>`.
Interactive snapshots must list exactly the marked elements, whatever their
role, and the bodies of the two editable frames. A row, a calendar day and a
list item must take a click by ref, and those bodies must take text. Verify
diff resets, stale refs, cache restoration, a page that leaves in the middle of
a click, for good or for a moment, discarded tabs, timeout wording and restart
numbering. The suite decodes PNG pixels and checks JPEG dimensions, clipping,
scaled frames, zoom and privileged page restrictions. Local unit tests do not
establish these Zen results.

The action suites compare reported results with page event logs, field values
and multipart receipts. They grant user scripts only in the disposable profile
after verifying the permission error. Every kind of action is also asked for
its page, on a fixture whose controls show their effect at once, from a timer,
in a frame or after the server has answered. One of them takes a checkbox back
and another rewrites a field, which the result must tell. An editor that shows
a text in ways of its own must have the lines counted that it shows. On a page
with more than 10,000 elements this must leave earlier refs working. With two
add-ons that ask for timers and frames as uBlock Origin and Bitwarden do,
clicks and scrolls must take no longer, whether both, one or none of them is at
work in the page: clicks that change a text, add an element, change a shadow
tree or scroll to their button first. What the page asks for itself as it
scrolls must still be waited for, also at a second scroll right after the
first. A checkbox that the page takes back a moment later must be told with and
without those add-ons, in the selected tab and in the background, whatever asks
for the timer: the page itself, a promise, a message, an observer, one that
asks for a frame too as a text or a class changes, one in a shadow tree, a
listener that hears of the mouse button's release or of a popover or a new
dialog that opens, a click that also scrolls a list, a page that has put
another root element in place of its first, one that turned back at once as it
came to its end and is scrolled there again, or an answer that is worked on in
two steps, also if it comes while the page is still at work on the click. A
page that never rests must be watched for half a second and no longer. In a
background tab a timer must come on time, and an effect that takes two frames
must be in the reply. Pages and frames whose end comes late or never must be
read within their limits, and at once on a second look. The wait checks change
a page in the selected tab and in the background: a text across elements, in a
shadow tree, in a frame, in one inside a button and at the end of a long log, a
spinner that goes and a field's value. They measure how long after the change
the answer comes. A click sent during a wait must go ahead. The scroll checks
compare each result with the scroll events and positions that the page saw, in
the selected tab, in the background and in a minimized window. They scroll
areas in shadow trees and frames, from right to left and from the bottom up,
and a feed that loads more at its end. The click position checks compare what
each result says with the element and the point that got the events: links that
wrap or have no box, cards and rows around a control, checkboxes under or
without a box beside their labels, what moves, changes or goes as the pointer
comes, a frame that is covered then or from the start, one that is zoomed, and
points of a canvas. The pointer checks open menus and tips with `hover` and
compare what the page hears with a mouse's events, which the desktop suite
sends for real. The download checks compare each file that a result names with
what is on disk by then: one from a link, a form, a frame, a new tab or a
script, one that takes long, one that breaks off and an answer with nothing to
show. The network suite compares rows with loopback requests, including
redirects, streams, a WebSocket handshake and service worker traffic. It stops
the test browser's extension process by PID to verify restart loss reporting.
The bodies suite compares every response that a page gets, byte for byte, and
what the server got with what the tool shows: compressed, cached and redirected
ones, streams, forms, a sign-in, a download and a service worker's. It turns
bodies off, then the bridge, and reloads the add-on while a response is on its
way, and the page must get the rest. With bodies on and off it compares what a
page is told of responses that break off, lack CORS headers, are wrongly packed
or damaged, or come once a script has signed in. The API suite checks browser
state, downloaded bytes and clipboard text. Run on the isolated test machine;
local unit tests do not establish these Zen results.

Run `ZEN_BIN=/path/to/zen npm run test:desktop` on the same isolated machine.
Provide Xvfb, Metacity, dbus-run-session, AT-SPI with Python GI, libX11,
xdotool, xprop, xev, xmodmap, xmessage, ps and ss. The harness uses a private
display and session bus. Compare returned dialog ids and button labels with the
browser, including a background confirm with 35 extra tabs. The suite checks
the actual answer and closure, prompt readback, beforeunload, print,
authentication, hung helpers, keyboard focus, spare keys and trusted clicks
across frames, zoom levels, minimized windows, tabs opened a moment ago and the
points of an element. Elements that their page moves or covers as the pointer
comes over them must be clicked where they are by then, or not at all. Texts
typed with real keys are compared with the keys that the page saw and with what
its fields, a chat, an editor and what it draws itself hold: short ones, one of
several parts, letters that the keyboard lacks, line breaks that are turned
down, and texts that move the focus, open a dialog or make the page leave. The
tab, the window and the call are taken away in the middle of others. It asks
for the page with a click that opens a dialog, with a key and with a dialog's
answer, also in a minimized window. Expect `DESKTOP PASSED`. The throwaway
profile disables Zen's developer callout and Glance shortcut so the test
controls stay visible and Shift+Click opens a window. The `xdotool` and Python
fixtures share a log and can pause a window command or a key or text request to
test focus changes and ordering.

### Real desktop qualification

Use the [release checklist](release-check.md) in a disposable Zen session on
a real Cinnamon desktop with Muffin under X11. Compare all 19 tools with
visible outcomes, including compact mode, Glance, window focus, first show
of a minimized window, menus and dialog selection in a large tab set.
Record this result separately from Xvfb with Metacity. Each window manager
can handle activation and minimized windows differently.

## 4. Evidence

Record the commit, commands, exit codes, test counts and doctor warnings.
Inspect the archive with `python3 -m zipfile -l dist/agent-bridge-1.4.2.xpi`.
Expect 22 entries in total, including `manifest.json`, two icons and the
background, tabs, protocol, refs, desktop, dialogs, downloads, pages, actions,
settle, wait, network, bodies and API modules. Under `receiver/` expect
`first.js`, `outline.js`, `actions.js`, `watch.js` and `entry.js`. Keep
machine-specific logs outside Git.

## 5. Cleanup

Stop only PIDs or process groups started by the harness. Remove the disposable
profile, registration, socket, runtime directory and HOME after the run.
Set `AGENT_BRIDGE_KEEP=1` to retain browser fixtures for inspection.
The unit suite cleans up its own fixtures. Leave the live registration,
browser processes, settings and profile files untouched.

## Feature Map

| Milestone | Scope | Evidence |
| --- | --- | --- |
| 0 | Foundation | Static checks, unit tests and a clean XPI |
| 1 | Transport and tabs | Browser harness, protocol handshake and tab round trip |
| 2 | Page reading | Frame outlines, references and screenshot fixtures |
| 3 | Actions, network and browser APIs | Page events, receipts, request logs and browser state |
| 4 | Desktop | Isolated X11 input and AT-SPI dialog tests |
| 5 | Integration and release | 21-file XPI, automated suites and [all 19 tools on Cinnamon/Muffin](release-check.md) |
