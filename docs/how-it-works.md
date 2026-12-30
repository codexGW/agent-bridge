# How Agent Bridge works

Agent Bridge 1.4.2 connects an MCP client to a running Zen session on Linux
with X11. The extension owns browser state. A Node.js native host handles
local files and desktop operations. Each client starts its own Node.js MCP
server. Both Node processes use only built-in modules at runtime.

```text
MCP client
    ↕ stdio JSON-RPC
mcp/server.mjs
    ↕ Unix domain socket
host/host.mjs  ┬─ host/desktop/helper.py --role atspi
    ↕          └─ host/desktop/helper.py --role x11
    ↕ native messaging
extension/background.js
    ↕ WebExtension APIs and document messages
Zen tabs and isolated page receivers
```

## Connection and protocol

The toolbar switch persists in local extension storage and defaults to on.
When enabled, the background starts request capture and calls
`runtime.connectNative('agent_bridge')`. Zen launches the executable
registered by `scripts/install.sh`. The native host runs from that checkout,
so moving it requires registration again.

The two ends of the native port exchange UTF-8 JSON with a four-byte
little-endian byte count before each message. The host reserves stdout
for these frames. The socket and helper pipes use newline-delimited JSON.

1. The extension sends `hello` with its package version and protocol.
2. The host checks the integer from `extension/protocol.js`, currently
   `PROTOCOL_VERSION = 1`. On agreement it returns `ready` with its own
   version and protocol. The extension checks the reply within five seconds.
3. The host checks the same protocol on every socket request. It can buffer
   an early request for up to three seconds while waiting for `hello`.
   Incompatibility produces `VERSION_MISMATCH`. A native mismatch also
   ends the connection. MCP's negotiated protocol date is independent.

Both Node processes use `AGENT_BRIDGE_SOCKET` if set, otherwise
`$XDG_RUNTIME_DIR/agent-bridge.sock`, with `/run/user/<uid>` as the
fallback runtime directory. The host checks an existing socket for a live
listener. A second browser trying to use the same endpoint gets an error.

On a connection failure the enabled icon stays blue and shows a red `!`.
Its tooltip gives the reason. Reconnect attempts start one second apart
and back off to 20 seconds. A successful handshake resets the delay.
Switching off cancels retries, disconnects the port and clears capture.
The gray slashed icon marks this state.

## Following a tool call

`mcp/tools.mjs` defines the 19 schemas. The server handles initialization,
ping and tool discovery locally. It validates a call and opens a fresh
socket so cancellation can close that call's connection independently.
If a socket closes after its call was passed on and before the reply, the
host sends the extension a `cancel` message with that call's id.

A request carries `id`, `protocol`, `method`, `params` and an absolute
`deadline`. The MCP server gives the command 55 seconds to reach its turn
and waits up to 60 seconds for a reply. The host assigns a unique id for
the native port and remembers the socket and original id for the return
trip. Two clients can use the same id without sharing a reply.

The extension resolves the target tab before queueing reads and actions.
Commands for one tab run in order. A failed command releases the next one. The
connection, deadline and any cancellation are checked when the turn arrives. A
cancelled call, or one whose connection ends, is also stopped right before its
next step: a click, a key, a script, text or part of a file. The wait for its
page [to be done](#when-a-page-is-done) ends too. Calls for different tabs can
overlap. `handle_dialog` bypasses this queue so it can unblock a page. A `wait`
begins in its turn but holds up nothing, as the next call may bring about what
it waits for. `network_requests` and `browser_api` also run directly.

The extension can send an `ask` back to the host while a tool is running.
These operations have separate ids and return as `answer` on the same port.
They time out after ten seconds at most. Upload reads also respect the
remaining command deadline and stop once the call is cancelled.
Disconnecting rejects outstanding asks.

The server returns text or formatted JSON as MCP text content. A screenshot
has an image block followed by a text note. An action asked for its page has
a second text block with the outline. A connection failure before
sending leaves the browser untouched. Once sent, a call can be cancelled,
time out or lose its connection. When the extension learns of that, the call
takes no further step. Steps already taken stay in effect, and one in progress
runs on, such as a page load, a script or bringing a tab forward. A value or
file already set still gets its `input` and `change` events, so the page knows
of it. Inspect the page before repeating the call.

## Extension modules

The flat ES modules in `extension/` form seven layers. Imports may go down
or stay within a layer as long as the graph remains acyclic.

| Layer | Modules | Responsibility |
| --- | --- | --- |
| 0 | `protocol.js`, `refs.js` | Shared constants, ref allocation and lookup |
| 1 | `bodies.js`, `desktop.js`, `dialogs.js`, `downloads.js`, `network.js` | Host requests, input turns, focus, dialog checks, downloads, request history and bodies |
| 2 | `tabs.js` | Window selection, tab lifecycle and load outcomes |
| 3 | `pages.js` | Document access, page reads and geometry |
| 4 | `actions.js`, `settle.js`, `wait.js` | Action steps, desktop gestures, what they set off and what is waited for |
| 5 | `api.js` | Firefox API calls |
| 6 | `background.js` | Toolbar, native connection, queues and dispatch |

The shared protocol imports nothing. The host and MCP server import its
constants directly. `scripts/check-cycles.mjs` checks the runtime graph,
including same-layer imports, and rejects upward edges and dynamic imports.

## Which tab receives a call?

The focus tracker keeps normal and popup windows in recent focus order.
It saves this order in session storage and accounts for changes during
startup. Losing desktop focus to another application preserves the last
browser selection. `list_tabs` puts the current tab first among matches,
then sorts by recent access. Its `query` searches titles and URLs.

`open_tab` defaults to a background tab. With `agentsWindow: true` it
finds a normal window marked through the sessions API or creates one
minimized. Creation can briefly take focus. Even after it has been shown,
this window supplies the default tab only if no other eligible window has
a selected tab. Use the returned `tabId` to keep working there.

Open and navigate wait up to 20 seconds for a page. They answer once it has
loaded, or a quarter of a second after its document has been parsed, in case a
script sends the tab on at once. `loading: true` then says that the rest, such
as pictures, is still on its way. Check `loaded`, the final URL and any
reported error. A [download](#downloads) leaves the page in place. Reading a
discarded tab reloads it in the background. A ref supplies its own tab and must
agree with any explicit `tabId`.

## Reading an exact document

Frames can navigate between listing and injection. `pages.js` enumerates
the frame tree and targets a particular `documentId` in
`scripting.executeScript`. It supplies four classic scripts in order from
`extension/receiver/`, in the extension's isolated world.

1. `outline.js` provides the DOM and ARIA walk, shadow and slot handling,
   viewport measurements and box geometry.
2. `actions.js` provides checks, individual action steps and state reads.
3. `watch.js` provides mutation observation, from when a page is first read
   until a minute has passed without a call for it, and the trusted pointer
   event recorder used during real clicks.
4. `entry.js` creates or reuses a receiver, gives the operations a common
   element registry and dispatches messages from the background.

Another script, `first.js`, runs in every page and frame before the page's own.
It makes one mutation observer, which watches nothing until `watch.js` does.
That tells [what uBlock Origin and Bitwarden ask for](#when-a-page-is-done).

One ordered file list gives the entry script its dependencies before it
runs. No asynchronous `import()` needs to finish before the first message.
The packaged scripts need no page-visible URLs or
`web_accessible_resources` declaration. The page receives no ref attributes.

Messages target both the frame and the document. Injection and receiver calls
each have a five-second deadline with dialog checks. A call also ends a tenth
of a second after its page has said that it leaves. Firefox reports no failure
for one that it puts into the back/forward cache before it could answer. Reads
recheck the document ids before returning. A frame id alone could point at a
new document by then.

## Ref lifetime and the back/forward cache

A receiver assigns local ids to elements with a weak map and keeps weak
references for lookup. At 10,000 entries it releases disconnected elements
and older entries outside the current read. It reports released ids or,
on overflow, the ids it still holds. Released ids are never reassigned.

A public ref such as `e12` maps to the tab, frame, document, receiver and
local id. Repeated reads of the same live element reuse the binding.
Before issuing numbers, `refs.js` advances `refHighWater` by 4,096 in
local extension storage. Concurrent requests share a reservation.
Forgetting a document or tab invalidates its waiting requests, so a late
write cannot recreate a binding after closure.

Only the counter persists. A background restart skips any unused numbers
in the last block. Old refs become unknown. A corrupt or exhausted counter
stops allocation. Clearing the extension's data resets the counter.

A persisted `pagehide` suspends a document in the back/forward cache
(BFCache). Its refs fail with `STALE_REF` while away and can work again
when that document returns. At most 30 suspended documents per tab are
retained. Eviction, ordinary page exit and tab closure forget bindings.

## Outlines and images

Snapshots place child documents beneath their frame elements. The walk allows
up to 30 documents, 100,000 nodes and three seconds of walker time. Each
document also has limits of one second, 16 MiB of outline data and one million
work units. Inaccessible frames and gaps are reported. What a `<video>` or
`<audio>` holds for browsers that can't play it is left out. Like other hidden
text it can still name an element that points to it.

With `interactive: true` the walk lists headings and what can be acted on. That
covers interactive roles and, whatever their role, `a[href]`, `area[href]`,
`audio`, `button`, `canvas`, `input`, `select`, `summary`, `textarea` and
`video` elements, editable content, elements with an `onclick` attribute and,
unless disabled, elements with a `tabindex` of 0 or more. Rows and cells count
with a negative `tabindex` too, since a grid gives that to all but one. A
page's body counts only if it is editable. What a row holds usually shares one
line. The extension cannot see listeners that a page adds by script, so an
element with nothing else to mark it is left out. So is a control inside
another one, such as a button in a link, unless that is a custom list box,
combo box or tree item. The full outline does show those controls.

A link's address is shown from where it leaves the tab's own, which the
header gives: `/path` on the same site and `#part` on the same page. Any
other is shown in full. Names and passwords are left out and long addresses
are cut. `navigate` takes these short forms too. Many links on a page can
have the same name and lead to different places, so addresses are only left
out on request, with `urls: false`.

The last complete outline per tab is the basis for `diff: true`. The documents,
`interactive` and `urls` settings and subtree ref must match. Comparison counts
duplicate lines and distinguishes reordering from an unchanged outline. The
display limit applies after comparison. A shortened full display retains its
baseline. A partial read or cut diff clears it. Once an action has returned
[a list of changes](#the-page-after-an-action), `diff: true` without `ref` goes
on from that list. It then covers text too, whatever `interactive` is.

Screenshots cover a viewport, full page or one ref. Element captures map
boxes through clipping ancestors and scaled frames and account for tab
zoom. The output scales to fit `maxWidth` and 8,000 pixels per side.
Browser chrome, native menus and desktop dialogs lie outside this image.

## What an action establishes

Page actions check the element and its document before sending steps. Synthetic
input works in background tabs. A page may ignore untrusted events. `force`
directs synthetic clicks to an element even if covered. It cannot be combined
with `real`.

- `done` describes the steps taken, including interruptions. Of a click whose
  page left before it told of that, it says that it was asked for, not made.
- `verified` reports a state readback where available. For example,
  `upload_file` checks names and sizes on the file input. Server receipt is a
  separate question. With `snapshot` the state is read again once the page is
  done, as the page may have changed it by then or put another element in its
  place. If the page has gone on to another one by then, the first reading
  counts, and `note` says so. With `submit` it is the one from right before
  Enter, since that often empties the field. If the page takes the element away
  as soon as it is set, `verified` is false, `note` says why and no Enter
  follows. A click returns `verified: false` even when the expected click event
  arrived.
- `observed` records evidence such as navigation, an address change, tab
  closure, child tabs, downloads and DOM changes. The watch starts before the
  step and ends [once that has calmed down](#when-a-page-is-done), about half a
  second after the step at most. In a background tab, whose timers are held,
  that can take up to three. With `snapshot` it goes on until the page is done.
  With `submit` it tells what Enter set off, and the page itself shows what the
  typing did before that. `watchedMs` says how long it took. If the document
  disappears or shadow coverage is incomplete, `domChanged` can be unknown.
- `dialogCheck` explains a gap in dialog inspection. A successful action
  with this warning can still leave a dialog open.
- `mayHaveReached` gives the id of another selected tab that could have
  received input during a switch. Check both tabs before retrying.

### Where a click goes

A click goes to the centre of the element's box. If something else is there, or
a control of its own such as the button in a card, it goes to the middle of the
first part of the element where neither is so. That can be a line of a link
that wraps, the text of a card or a picture that floats out of its link. A
label passes a click on to its checkbox or field, unless it hits a link or
control in the label. So a checkbox that its label covers, or stands in for, is
clicked there. `done` tells the place. An element without one is refused.

As the pointer comes to it, the page may move the element or bring up a control
in it, as in a card, a link or the label of a checkbox. The click is then aimed
anew, a few times at most, but never at that control. If nothing else of the
element is left, or a point asked for moves away each time, the click is
refused. So is one on something in a frame that the page around it covers, from
the start or by then. If the first click of a double click has that happen, the
second isn't sent. `force` clicks in all of these cases. If the element has
left the page by then, nothing is pressed, and the error says so.

With `at: [x, y]` the click goes to that point, in CSS pixels from the top left
corner of the element's box. That is how to click on a canvas or a map. A
`screenshot` of the `ref` has the same measures. If it is scaled or shows only
a part, its note says where its points are in the element. What is around the
element scrolls until the point is in view. A point that is outside of the
element or covered is refused.

What the pointer gets to already isn't scrolled. An open menu can close as the
page moves under the pointer. After a scroll the click waits until the page has
heard of it, for 50 ms at most. What the page asks for then isn't taken for
what the click sets off.

The areas of an image map are listed as links, but have no box to click in. A
click by `ref` needs `force`. A real click on their image with `at` gets to the
area there.

### What the pointer is over

`hover` puts the pointer where a click would go and leaves it there. By default
it is the page's scripts that are told, by the events a mouse gives as it
moves. What the pointer leaves gets `pointerout` and `pointerleave`, and what
it comes to gets `pointerover`, `pointerenter` and `pointermove`. The same
follow as mouse events. A click sends these before its press too, so a menu
that opened for the pointer stays open for a click in it, and closes after one
elsewhere. The page's styles (`:hover`) don't follow such events. `note` says
so if nothing changed.

With `real: true` X11 motion events go to the window, and the browser takes
them for the mouse's, styles included. This selects the tab in its window. A
menu that only the styles show changes nothing in the DOM. So `domChanged` is
false, and a snapshot shows the menu. A synthetic click can then follow in it.

### When a page is done

A page changes its DOM, asks its server, waits for a timer or an animation
frame, or gives way to another page, each in its own time. `settle.js` counts
it as done after a calm 150 ms, with no change seen, no answer awaited and
nothing due that the page has asked for. That goes for the document acted in
and the tab's top one, and for a key also for each frame with the keyboard
focus.

The answers are those to requests for data, a script, a style sheet or a
frame made since the action. One that has begun can be a stream that never
ends, so it counts as answered three seconds after its request.

What may be due are timers and frames. Firefox numbers a page's timers and
frames one by one, so asking for one tells how many others were asked for.
Nothing in the page is changed or hooked for that. The one that Firefox itself
asks for between the release and the click of a real left click is left out.
How long a timer takes can't be told that way, so one may be due for half a
second of the page's own time, and a frame for up to a second more. That covers
the usual delay before a search or a save. Half a second after the action, or
after the server's last answer, the page is done even if it goes on changing or
asking for timers, as one with an animation does. What a longer timer brings
shows up in a later snapshot.

What uBlock Origin and Bitwarden ask for is left out too, while they are on.
Both look through a page as it changes, and nearly every click would wait half
a second for that, or a whole one in a background tab. They ask for timers and
frames in fixed patterns: some as the mutation observers are told of a change,
and uBlock Origin some more a millisecond later. Firefox tells observers in the
order they were made. `first.js` makes one before all others and `watch.js` one
after them, so that what the observers in between ask for can be counted.
Bitwarden also asks for a timer as something scrolls, and for a second one if
the page is somewhere else than as it last looked. Those are counted where the
bridge itself scrolls it, from right before that until the page has heard of
it. If the page may have been in the same place as Bitwarden last looked, only
one is left out. Only what fits the patterns is left out, at something that the
two look at. What the page asks for itself there is waited for. So is what
other add-ons ask for, and what these two do in other ways: uBlock Origin as a
page adds a hundred things or more one by one, and Bitwarden at a click in a
page with a form that it could fill in, for each field of one as that comes
into view, and as a popover or a dialog opens that it has come across.

Bitwarden does this only while someone is signed in. On https pages and at
`localhost` it puts functions of its own in place of the browser's for passkeys
then, and is taken to be at work where the name of one says so. On other pages,
or if passkeys are turned off in its settings, all that it asks for counts as
the page's. It goes on watching the root element that a page had at first. Once
that has another one, the half second asked for as something comes there counts
as the page's too.

Some things follow from that. Sometimes only the part a millisecond later tells
whose the first was: when that is a lone timer, until uBlock Origin was seen at
work in the page, and for a moment after the page is first read, or read again
after a minute without a call. Until then it counts as the page's, which can
take a second or two in a background tab. And what an observer or a listener of
the page's own asks for can't always be told apart, if it is no more than the
two would have asked for there. What that does may be missing from the reply. A
page that was open before Agent Bridge was installed or updated has no such
first observer until it is loaded again, so there it all counts as the page's.

Firefox runs a background tab's timers once a second and its frames less and
less often, so half a second of such a page's time can take one and a half.
Each time that the next timer due is cancelled there, all of them wait for
another second, so the one that is asked for only to count is far off. The
extension warms the tab up first, as Firefox does for one under the mouse
pointer, which brings frames back to one a second. Firefox does that for three
tabs at most: with more of them in use at once, a scroll there can take a
second longer. In a minimized window that has no effect, so no frame is awaited
there and a page that draws in frames can lag behind.

An effect that takes a page two steps, such as a frame after another, takes two
seconds in a background tab. So a page there gets another half second, once for
each action, if the first ends between two steps: what it last asked for hasn't
come, and it either changed as it asked or asked within 1.5 seconds of the
action, once its server had answered. If it is still on its way after that, the
header says that it wasn't done. A first step that shows nothing and has no
such answer to work on can't be told from any other timer, so what follows it
is missing from the reply. A busy page that gets to only one timer a time could
take much longer, so after three seconds it is read as it is. A few pages, such
as YouTube, also wait for the browser to be idle, which takes a background tab
10 seconds or more. Select the tab for those, or take a snapshot later.

A new page counts from when its document has been parsed. Its own requests are
waited for, but not its timers, which almost every page has, nor its pictures
and what its frames ask for. Half a second after its last answer it is shown
even if it goes on changing, and three seconds after it was parsed in any case.
So one that shows its first content only from a timer can come back empty,
above all from a background tab, where that timer is held.

Some pages never stop asking their server for more, such as those full of ads.
An answer that comes more than five seconds after the action gets them no
further half second, unless it is the first. After ten the page is read even
while it waits for one, or earlier if the call would otherwise run out of time.
The header says if the page wasn't done, so that more may show up, or if some
of it, such as pictures, was still loading. Firefox doesn't tell extensions
about messages on a WebSocket or from a web worker, so what comes that way
isn't waited for.

A snapshot of a page that is still coming in waits the same way. A frame in it
is waited for until it has been parsed or is three seconds old, and is then
shown as far as it has come. A screenshot waits until all of the page has
loaded, for up to 10 seconds.

### The page after an action

Every action except `close_tab` takes a `snapshot` argument and then returns
the page with its result, once that is done. The result, too, covers all of
that time: a server that takes a checkbox back after two seconds makes it
`verified: false`. A load or request from before the action isn't waited for.
All of this happens in the action's turn of the tab's queue. `handle_dialog`
and `open_tab` bypass that queue, so they take a turn for it.

`diff` compares the whole page, its text included, with the page at the last
snapshot without `ref`. An interactive snapshot leaves that text out, so the
extension reads all of the page for one too and makes the outline from that.
In a `diff` after one, only what such an outline would list has a ref, and
frames inside controls are left out. Every new line is listed, and those gone
up to 2,000 characters, with a count of the rest. The page itself is shown,
the way the last snapshot showed it, if it is new, if it was not read in full
or a cut diff came last, or if its header and the new lines together take more
than 30,000 characters. A full outline has the same line for an article or a
table row whether or not it can be clicked, so a `diff` after one doesn't tell
if that has changed.

The outline's header says where the tab and the user are by then, so the
result leaves out `url`, `title`, `loading`, `user` and `dialogCheck`. It
shows the tab that was acted on, not one the action opened. With a dialog in
the way, a tab that has closed, a page closed to extensions, no time left or
an add-on older than 1.1.0, the result comes as usual with the reason in
`snapshotSkipped`. For a dialog it says which one it is and how to answer it.

### Waiting for a text or a change

`wait` reads the page, frames included, and answers at once if what it waits
for is there. If not, every document reports its next DOM change, in shadow
trees too, and the page is read again. On a page of ordinary size the answer
comes about 10 ms after the change. What changes without the DOM, such as the
value of a field, is found within a second or so, as the page is also read that
often. Reading takes at most a sixth of the page's time, so with 15,000
elements an answer takes about 0.2 seconds, and up to a second on a page that
changes all the time.

`text` is looked for in all that a full snapshot shows, in any case, even where
that cuts a text short or where the text goes on in the next element. `found`
gives the lines that have it, a long one as its start and what is around the
text. With `gone`, a page that is still loading and shows nothing yet doesn't
count, and if that is so to the end, `verified` is false. Without `text` the
page, or the element of `ref`, is compared with its last snapshot, so a change
made before the call counts too. A new ref for the same element or a moved
focus is no change.

A wait goes on when the tab gets a new page. It ends early if the tab closes, a
dialog opens or, without `text`, the element leaves the page. Once the time is
up, `verified: false` and `done` say that nothing came. With `snapshot` the
page is returned as after an action.

### Scrolling

`scroll` goes by what a mouse wheel could scroll: an area whose style allows it
and that holds more than it shows. A box that only cuts its content off is
none. With a `ref` it is the first such area around the element, the element
included, in the element's own frame. Without one it is the page. If that can't
be scrolled, as in many web apps, it is the area around what is in the middle
of the page, also in a frame or shadow tree there. `up`, `down`, `left` and
`right` go by 90% of what the area shows and `top` and `bottom` all the way, in
one step, whatever smooth scrolling the page asks for. With a `ref` and no `to`
the element comes into view, and `verified` says whether the pointer gets to it
there. Something over it, or over its frame, can prevent that.

A page hears of a scroll with its next frame and may then load more. The result
comes once the page has heard of it and is done, as after a click, so after
about 0.16 seconds if nothing follows. `more` is read then too: a feed that has
grown has more below. A tab that isn't selected is warmed up first, as it gets
no frames otherwise. In a minimized window no tab does. There the add-on sends
the page a `scroll` event itself and `note` says so. That does for some pages,
but one that watches for its end to come into view loads nothing.

### Downloads

Firefox tells the add-on of every download, but not which tab began it. So
`observed.downloads` lists all that began since the step, and `open_tab`,
`navigate` and `evaluate` list those that began since the call. `type`,
`select_option` and `upload_file` list any only if they watch the page, as with
`snapshot` or `submit`. Each has its `id`, the full path in `file`, its `state`
(`in_progress`, `complete` or `interrupted`), the `bytes` so far, an `error` if
it failed and its address. One that the user or another agent begins at the
same moment is listed too.

An action waits for a download to end, for half a second at most as for
anything else, so a small file is usually there with the answer, about 0.17
seconds after the click. For others `wait` with `download: true` answers once
every download since the last action on the tab has ended, in whichever tab it
began, or if there is none yet, the next one. It goes by when each began, so it
makes no difference if one has ended by the time of the call. `verified` says
whether all are complete.

A tab leaves its page only once an answer has something to show. For a download
or an empty answer it stays, and `navigated` is `false`. If no download is
known of, `noPage` gives the address: the server may have sent nothing, or
Firefox may be asking what to do with a file. Extensions can't see that
question.

### Uploads and scripts

For uploads the host reads absolute paths in chunks of up to 512 KiB and
returns base64 data and metadata. A detected file change stops the read.
`evaluate` uses the optional `userScripts` permission to run in the MAIN world
of the chosen document. It waits up to 30 seconds and returns plain JSON, with
a marked string prefix for values over 50,000 JSON characters. Without
`snapshot` it answers 50 ms after the value is there, so a tab that the code
opens later isn't in `newTabs`.

## Desktop helpers

The host starts two independent Python processes on demand, each with
`python3 -I`, the helper script, a role and `--parent PID`.
`--role atspi` loads accessibility support. `--role x11` loads the input
code. A missing GI binding leaves X11 available. Each process reads only
its own operations and requests a Linux parent-death signal.

AT-SPI uses library timeouts of two and five seconds when supported.
A host request that reaches six seconds fails pending requests for that
role with `HELPER_TIMEOUT`. The host sends SIGTERM to that helper and
escalates to SIGKILL after 300 ms if necessary. Unexpected exit yields
`HELPER_STOPPED`. The next request waits for exit before starting a
replacement. A blocked accessibility call cannot stall X11 cleanup.

## Targeting input on X11

Real clicks, hovers, keys and typing share a turn queue. The extension marks
the window title temporarily with a random prefix. The host uses `xdotool` with
the browser PID and mark to find the X window, once for each action. The
extension tracks tab switches, including a switch away and back during input.

The helper sends both pointer and keyboard events with `XSendEvent` and
a zero event mask. This targets the window owner even with XInput2-only
event selection, as on Zen 1.26b / Firefox 162. Event timestamps come
from the X server. The physical pointer stays where the user left it.

Keys need the selected tab and keyboard focus. The host checks desktop
focus around delivery. The extension checks browser focus and can use
up to eight F6 presses to reach the page. An open browser menu can take
the key, including Escape. With `--no-activate`, desktop input that needs
implicit tab selection or window activation is refused. Explicit
`open_tab` with `active: true` still selects a tab.

The X11 helper searches keyboard level 0 first and level 1 second, adding Shift
for level 1. Symbols found only in higher columns may need AltGr or another
group. It binds missing symbols to spare keycodes and resolves the sequence
before typing. Modifier events surround each key and carry the state
immediately before each transition. The browser reads the whole map again for
every keycode that changes, which takes about 20 ms. So two symbols share a
keycode, and those bound for one text stay there for the next.

Before changing the map it journals each keycode and its first keysym per
display. The host schedules unbinding after two seconds of inactivity. Orderly
exit also releases bindings. On restart the helper reclaims matching entries
and leaves repurposed keys alone. XKB can expand an uppercase binding to a
lowercase and uppercase pair, so cleanup checks both levels. A malformed
journal produces a stderr diagnostic and is discarded without guessing which
bindings to clear.

### Typing a text

`type` with `real: true` puts the focus on the element, presses Control+A to
select what it holds and sends a key for each character. With `clear: false`,
or where there is no text field, it leaves out Control+A. Without a `ref` the
keys go to what has the focus in the page, such as an editor that a real click
was sent to. If that is no field but brings one up for the first key, as a cell
of a sheet does, the rest goes there, and after a line break to the next one. A
text can have line breaks, which go as Shift+Enter, but no Tab or other control
characters. Those are for `press_key`.

Code editors need this. Monaco and CodeMirror keep the text themselves and take
input only at their own caret, so without `real: true` new text may end up
beside the old. They also indent and close brackets in what is typed.

Up to 500 characters go at once, or fewer if they need more spare keycodes than
there are. The rest follows once the page has had their keys and if the focus
is still there. So a text that moves the focus, or a tab switch by the user,
can lead no more than one such part astray, and the result says so. It does too
if the field holds the whole text or has the focus again, as one can that fills
in a name itself and hands on the focus for some keys. Firefox itself counts
the keys a page gets (`performance.eventCounts`), and listeners of the add-on's
own see of each whether it went to that field. Nothing in the page is hooked
for that. If the page keeps some of the keys from them, those count as gone
astray if the focus was elsewhere meanwhile.

`verified` says that the field held exactly the text after all of its keys. If
not, `value` is what it held. In an editor there may be more empty lines than
were typed, but not fewer. They are counted as they show: its `innerText` has
two line breaks after a paragraph, and one for the `<br>` that keeps an empty
last line open. A line break that was next to the caret before doesn't count as
typed. What a page draws itself can't be read back. Then `verified` is false,
and a `screenshot` shows the text. `observed` is left out if the text is there
as sent and neither `submit` nor `snapshot` is asked for, since that takes
another 150 ms.

## Real clicks and gestures

A real click selects its tab without asking to raise the window. A window
created minimized may need to be shown once. The extension maps the point
through the frame chain to screen pixels and arms a recorder on the element. It
waits up to 1.5 seconds for trusted hover at that point. If hover fails, no
press follows. A page may answer the hover by moving the element or showing
something over it, such as a button. It hears of all of the movement with its
next frame, which is waited for, but no longer than 50 ms. Then the point is
checked once more right before the press, in the element's document and in each
page around its frame, and aimed at anew within the same 1.5 seconds. In the
element's document that is where the browser says the pointer came, as a scaled
frame can put it a few pixels off. If it stays covered, nothing is pressed. The
browser can move the page meanwhile. Zen, for example, puts its developer
toolbar over a local site as its tab is first shown. So a page just brought
forward gets two frames to learn where it is, and one that has moved or changed
its size since is aimed at anew. Cleanup restores hover to the physical pointer
or sends a leave event. Recorder listeners expire on disarm, page exit or after
15 seconds. A real `hover` goes the same way up to the press and is cleaned up
only if it fails.

Button presses and releases carry modifier flags. Hover carries none and
no modifier key is pressed. The result lists `received` events and notes
discrepancies in observed flags. A right click tracks the page's handling
of `contextmenu` and browser menu events separately. The bridge leaves
an open menu for the user or `press_key` to close.

The desktop counts two presses within about half a second at one spot as a
double click, whoever sent them. So a real click where the last one was waits
until half a second has passed since.

A real double click requests two left press/release pairs. At least 50 ms
after the first, the extension checks for tab switches, new tabs, navigation,
address changes and closure. It skips the second pair at 200 ms or later.
The second targets the same point, even if a different element occupies it.
Two pairs sent and a `dblclick` received are separate observations.

If a completed first click opens and selects a child tab, the observed
child belongs in `observed.newTabs`. With the terminal event recorded on
the original target, this switch alone does not trigger `mayHaveReached`.
A stopped second pair and an uncertain send are reported separately.

## Finding and answering dialogs

The AT-SPI helper locates the browser by PID, remembers it and reads dialog
text, button labels, field state and the containing panel. Its first request
can enable session accessibility. The extension compares panel visibility
with tab selection, excludes discarded tabs and compares known window
titles after removing its own marks. It checks the exact page URL when
available.

In windows with 30+ tabs, Firefox can omit `DocURL` on background panels.
Every otherwise matching tab stays eligible. A match is certain only for
one unshared dialog in a known window. A changing tab set prompts up to
two retries. Even a single candidate can be ambiguous.

A definite match blocks page reads. Possible matches warn on reads and
stop page actions before dispatch. Navigation and close watch for
leave-page warnings. If a page call stalls, candidates at the deadline
produce `DIALOG_OPEN`. Unavailable inspection pauses automatic checks
for a minute. `handle_dialog` always requests a fresh list.

For ambiguity, pass a listed `id` as `dialogId`. Without it the command
returns `WHICH_DIALOG` and presses nothing. An accepted prompt with
`promptText` gets Control+A followed by replacement text or Backspace.
The helper checks exact readback before pressing the button.

`dialogClosed` records whether the dialog disappeared within 1.5 seconds
after the press. A helper timeout or exit during the answer can occur
during this check. The button may already have been pressed. Inspect the
page and any follow-up dialog before deciding what to do next.

## Network history and browser APIs

Passive `webRequest` listeners retain up to 500 rows and about 4 MiB per tab,
keeping the newest row whole. Redirect hops have separate rows. A request that
Firefox sends again to sign in keeps its row, which says so. Tab `-1` holds
traffic without a tab. Headers can include cookies and tokens. WebSocket
messages are absent. Clearing drops finished rows for that tab, including rows
outside the filter. Closing or discarding a tab removes its history. A session
marker reveals capture loss after a background restart.

`browser_api` resolves a path under `browser` or `navigator`, lists
namespace members or calls a method on its owning object with JSON
arguments. It describes non-JSON values with `$type` where possible.
A single request cannot subscribe to an event stream.

### Request and response bodies

The first call of `network_requests` with `bodies: true` starts to keep the
bodies of its tab, so it shows none yet. That goes on until 15 minutes after
the last such call. A call with `bodies: false`, closing or discarding the tab
and turning off the bridge end it at once. In each case what was kept is
forgotten.

What a request sends comes with the event that announces it: the fields of a
form, with the names of its files, or the bytes that a script sent. Firefox
gives neither the fields of a form over 1 MiB nor what a file holds, and the
result says so. Bytes are read in the charset that the request's `Content-Type`
names, or as UTF-8, and so is what comes back.

For what comes back, Firefox lets an add-on put a filter in the response's way.
`bodies.js` hands every piece on to the page as it arrives, unchanged, and
keeps a copy. The listeners that do this name the tab and the kinds of
requests: documents, frames, fetches and XHR. Everything else in the tab and
all other tabs go past the add-on. A response in that tab takes about 0.2 ms
longer, and the events of a stream still arrive one by one.

After 1 MiB of a response the browser goes on without the add-on, and about 16
MiB are kept for a tab, the newest. A body goes with its row, if that is
cleared or pushed out by newer ones. Responses that aren't text by their type
are left alone, and so are downloads. `maxChars` says how much of each is
shown, 2,000 characters by default.

An empty body may be one that the page wasn't given. Firefox ends a response
with nothing, and without a failure, if its CORS headers don't let the page
have it or if it isn't packed as its `Content-Encoding` says. So the line of an
empty body names both.

The body of a 401 or 407 that asks for a sign-in which Firefox knows (Basic,
Digest, NTLM or Negotiate) isn't kept either, and its line says so. Firefox may
sign in by itself, and what comes back then passes through a filter that was
put on the first response, whatever its type. Those that ask for something
else, such as a token, are shown.

A page's requests that a service worker answers have no body here. The requests
that the worker makes for them are under tab `-1`, which takes `bodies: true`
as well.

While bodies are kept, a script isn't told when its response breaks off, such
as when the server goes away. Firefox tells the filter only that the response
has ended, and gives the script what came as if it were whole. The row shows
the failure, and the body's line says that the page isn't told. Nor is a script
told of a compressed response that isn't packed as it says or was damaged on
the way. It gets what Firefox could unpack, which may be nothing or end in
wrong text, and the row and the body's line don't show it.

All this goes for the first MiB of a response. After that the filter is gone
and the script is told, and pages and frames always are. It goes for a service
worker too while the bodies of tab `-1` are kept. To see how a page deals with
such failures, call with `bodies: false` first.

Firefox puts up no prompt for the two permissions this needs,
`webRequestBlocking` and `webRequestFilterResponse`. If the add-on's process
crashes while a response passes through, Firefox breaks that response off, and
the page sees a failed request. Turning off the bridge or reloading the add-on
in the middle of one does no harm.

See the [architecture map](architecture.md), [verification guide](verification.md)
and [manual release check](release-check.md) for code boundaries and tests.
