# Agent Bridge

Agent Bridge connects an MCP client to your signed-in Zen browser on Linux
with X11. **Version 1.4.2** provides 19 tools for working with tabs, reading
and interacting with pages, inspecting requests and calling Firefox APIs.
The add-on talks to a local native host. There are no runtime npm dependencies.

## Build

**Runtime and packaging:** requires **Node.js 20.18+** and **Python 3**.
Because both the runtime and XPI packaging have zero npm dependencies, build
directly without running `npm ci`:

```sh
npm run build
```

The unsigned package is `dist/agent-bridge-1.4.2.xpi`.

**Development and automated checks:** requires **Node.js 24** (or **22.13+**
for ESLint v10), npm, Git and Python 3:

```sh
npm ci
npm test
npm run doctor
```

`npm run doctor` inspects the environment without starting Zen. It checks both
runtime requirements and test-only prerequisites (Node.js 22+ plus `openssl`,
`Xvfb`, `metacity`, `dbus-run-session`, `xprop`, `xev` and `xmodmap`), so a
runtime-only machine without test packages will report `FAIL` on those
test-only entries even when the bridge itself can run.

## Install and configure MCP

Keep this checkout at a stable path. Run `scripts/install.sh` to register
`host/host.mjs` with Zen. This replaces any existing Agent Bridge registration
for your account. Make sure Zen can find `node` on its PATH.

To install the unsigned add-on in Zen:

1. Open `about:config` and set `xpinstall.signatures.required` to `false`.
2. Open `about:addons`, click the gear icon, choose **Install Add-on From
   File…** and select `dist/agent-bridge-1.4.2.xpi`.

Configure your MCP client to start this stdio server as `agent-bridge`.
Substitute the absolute path to the checkout for `$PWD` in clients that do
not expand shell variables.

```sh
node "$PWD/mcp/server.mjs"
```

Copy the [agent instructions](docs/agent-instructions.md) into your client's
standing instructions to tell it when to use your signed-in browser.

The toolbar button toggles the bridge. Blue means enabled, a gray slash
means off and a red **!** signals a connection problem. Hover for the reason.
If Zen disconnects the native host after changing add-on permissions in
`about:addons`, toggle the toolbar button off and on to reconnect. Check the
registration and Node.js path with `npm run doctor`. For a protocol mismatch,
install the add-on and host from the same checkout, then restart Zen and the
MCP server. After a lost reply, check the affected tabs before retrying. A
command already sent may have taken effect.

Use `scripts/install.sh --uninstall` to remove the registration. Remove the
add-on and MCP client entry separately.

## Tools

| Tool | Behavior |
| --- | --- |
| `list_tabs` | Shows the current tab first, then recently used tabs. Filter by `query` or `windowId`. The default limit is 50 and the maximum is 1000. |
| `open_tab` | Opens a full URL in the background. Set `active` to select it. Choose a `windowId` or set `agentsWindow` to reuse a separate window created minimized. |
| `navigate` | Loads a full URL in the given `tabId`, or a link's address as its snapshot shows it. |
| `close_tab` | Closes the given `tabId` and reports whether it is gone and which tab is current. |
| `snapshot` | Reads text, roles, names, states and element refs, including frames. Set `interactive` for headings and what can be acted on, `ref` for one subtree or `diff` to compare with the previous read. Links on the tab's own site have addresses such as `/path` or `#part`. `urls: false` leaves addresses out. |
| `wait` | Waits until one of the texts in `text` shows on the page, or with `gone: true` until none does. Without `text`, until the page or the `ref` isn't as its last snapshot showed it. With `download: true`, until a file has been saved. Gives up after `seconds` (20 by default, 45 at most). |
| `screenshot` | Returns an image and a note. Capture the visible area, set `fullPage` or give one element's `ref`. Choose JPEG (default) or PNG. |
| `scroll` | Scrolls the page `to` a side (`up`, `down`, `left`, `right`) by most of a screenful or all the way (`top`, `bottom`). With a `ref`, the area around that element scrolls, and without `to` the element comes into view. `more` gives the pixels left on each side. |
| `click` | Clicks with the left, middle or right button. Set `at: [x, y]` for a point of the element, as on a canvas or a map. Use `real: true` for trusted X11 events. Set `modifiers`, `count: 2` for a left double click or `force` to target a covered element directly. |
| `hover` | Puts the pointer over an element, or with `at` over a point of it, and leaves it there. The page's scripts open their menus and tips for it. What the page's styles show for the pointer needs `real: true`. |
| `type` | Replaces text in a field or editor. Set `clear: false` to insert at the caret or `submit: true` to send Enter. Use `real: true` for a code editor or another that ignores synthetic input. With a `tabId` instead of a `ref`, those real keys go where the page has the keyboard focus. |
| `select_option` | Chooses a native option by value or label. Pass `options` for multiple selections. |
| `set_checked` | Sets a checkbox, radio or switch with at most one click and checks its state. |
| `upload_file` | Sets files from absolute paths on the host. Target a file input, its label or a button with one nearby input. |
| `press_key` | Sends a real key or chord such as `Enter`, `Control+A` or `Shift+Tab` to a `tabId`. |
| `handle_dialog` | Answers a dialog with `tabId` and `accept`. Supply `dialogId` to choose a candidate and `promptText` to replace a prompt's text. |
| `evaluate` | Runs JavaScript in the page or a ref's frame. Give a `tabId` or `ref`. Waits up to 30 seconds and returns up to 50,000 JSON characters. |
| `network_requests` | Lists requests by tab, including `-1` for traffic without a tab. Filter with `urlPattern` or `failedOnly`. Add `headers`, or `bodies` for what requests sent and what came back. |
| `browser_api` | Calls a Firefox extension method with JSON `args`. Give a namespace such as `tabs` to list members, or an empty method to list namespaces. |

Snapshot and screenshot default to the current tab. The agents' window supplies
that tab only when no other browser window has a selected tab, even after you
show it. Supply `tabId` for another tab or use a ref such as `e12`, which
carries its tab. Reading an unloaded tab reloads it in the background. Take
another snapshot after `STALE_REF`.

Snapshots show up to about 30,000 characters by default. Set `maxChars` from
1,000 to 200,000. A truncated display still supports diffs. An incomplete read
or a truncated diff clears the comparison for that tab.

Screenshots use CSS pixels and scale down to fit `maxWidth` (default 1,280)
and 8,000 pixels per side. Firefox may restrict a privileged page to a small
blurred image. Browser menus and desktop dialogs are outside the capture.

Page actions use refs and can run in background tabs. Some pages ignore
synthetic events. Check `verified` for state changes and inspect `observed`
after clicks or submission. A click alone cannot confirm its effect. Look at
the page before retrying. The `dialogCheck` note explains when dialog
inspection was unavailable.

An action can return the page along with its result, which saves a call. Pass
`snapshot` to `open_tab`, `navigate`, `wait`, `scroll`, `click`, `hover`,
`type`, `select_option`, `set_checked`, `upload_file`, `press_key`,
`handle_dialog` or `evaluate`:

- `diff` returns what changed since the last snapshot of the whole page, its
  text included. The next `diff` goes on from there, whichever tool returns
  it. A page that is new or has too much new to list is shown the way the last
  snapshot was.
- `interactive` returns headings and what can be acted on.
- `full` returns the whole page.

The page is read
[as soon as it is done](docs/how-it-works.md#when-a-page-is-done), usually
within about half a second, or one or two in a background tab, and after about
10 seconds at most. Its header says if more was still on its way. If the page
can't be shown, such as while a dialog is open or with an add-on older than
1.1.0, `snapshotSkipped` says why and the result is otherwise unchanged.

Use `wait` for what takes longer than that, such as a report that a server has
to put together. It answers
[within moments of the change](docs/how-it-works.md#waiting-for-a-text-or-a-change),
and other calls for the tab go ahead meanwhile.

A result names each file that an action or an opened address downloads, with
its full path and whether it is `complete`. Use `wait` with `download: true`
for one that is still `in_progress`, or that a server has yet to put together.
See [downloads](docs/how-it-works.md#downloads).

A snapshot has the whole page, wherever it is scrolled to. Use `scroll` for
what a page loads only as it comes into view, such as the rest of a feed:
`to: "bottom"` with `snapshot: "diff"` returns what was added. Use it also
before a screenshot of the visible area. Firefox draws nothing in a minimized
window, so there a page [may load nothing](docs/how-it-works.md#scrolling) as
it is scrolled.

For `evaluate`, enable the optional user scripts permission under
`about:addons` → Agent Bridge → Permissions. `browser_api` can change browser
state using the add-on's permissions. It also supports `navigator.clipboard`.
While enabled, the bridge keeps up to 500 recent requests per tab in memory
(about 4 MiB). Headers can include cookies and tokens. Set `headers: true`
to display them or `clear: true` to drop finished requests after listing.
Turning off the bridge clears the capture.

Bodies aren't kept until you ask for them. Call `network_requests` with
`bodies: true` for a tab, make the requests again, such as by reloading the
page, and call it once more. It then shows what forms and scripts sent,
passwords included, and the text that came back. This ends 15 minutes after the
last such call or with `bodies: false`. See
[request and response bodies](docs/how-it-works.md#request-and-response-bodies).

Open and navigate wait up to 20 seconds for a page. `loading: true` means that
the rest of it, such as pictures, was still on its way. Check `loaded`, the
final URL and any error or note. A download leaves `loaded` false and is listed
in `downloads`. By default Zen syncs tabs across normal windows, so
`agentsWindow: true` can show synced unloaded copies in `list_tabs` unless
`zen.window-sync.enabled` is turned off in `about:config`. Firefox limits
access to privileged pages.

## Desktop input and dialogs

Real input needs X11, libX11, Python 3 and `xdotool`. The host uses `xdotool`
to find windows, check focus and activate windows. Its Python helper sends
pointer and keyboard events directly to the target window with `XSendEvent`.

A real click selects the tab in its window and checks that the element received
a hover at the intended point. If the page then shows something else there,
nothing is pressed. The physical pointer stays in place. Show a newly created
minimized window once before using real clicks in it. A real click cannot use
`force`. A right click can leave a browser menu open. Use `press_key` with
`Escape` to close it. A second click goes to whatever occupies the point then.
With Zen Glance enabled, its default Shift+Click shortcut can open a link
preview. Check what opened before switching tabs. A real `hover` goes the same
way without the press. The page counts the pointer as over the element until
the next real click or hover in the window, or until you move the mouse there.

`type` with `real: true` sends real keys, for a code editor such as Monaco or
CodeMirror or a page that draws its text itself. It takes about 0.05 seconds
for a short text and
[checks what the field holds](docs/how-it-works.md#typing-a-text). A line break
goes as Shift+Enter, since Enter alone sends the message in most chats. In a
terminal use `clear: false`, which leaves out Control+A.

An editor does with typed keys what it would for a user, such as indenting a
new line or closing a bracket. To put in code as it is, paste it: pass it to
`navigator.clipboard.writeText` with `browser_api`, then use `press_key` with
`Control+V`. This replaces what is on your clipboard.

Real keys and prompt typing can raise windows. The bridge can press F6 up to
eight times to move keyboard focus into the page. Start the MCP server with
`--no-activate` to refuse input that would need to select a tab or raise a
window. Explicit `open_tab` with `active: true` still selects the tab.

Dialog inspection needs the session accessibility bus and Python GI bindings
(`python3-gi` and `gir1.2-atspi-2.0` on Debian-based systems). The first check
enables accessibility for the session if needed. The bridge can answer alerts,
confirms, single-line prompts, leave-page warnings, print and HTTP sign-in
dialogs. It presses buttons on print and sign-in dialogs without filling in
settings or credentials. Check the button labels before accepting.

When several tabs fit, including when Firefox omits a background tab's URL,
reads warn and page actions stop with a list of candidates. Pass a listed
`id` as `dialogId` only when you can identify the intended dialog. If inspection
fails, automatic checks pause for a minute and results warn about the gap.
`handle_dialog` always checks again.

## Development

`npm test` runs static checks and unit tests without launching a browser.
Use `npm run check` or `npm run test:unit` for just one tier. For headless
integration tests, set `ZEN_BIN` to the actual Zen executable and run
`npm run test:browser`. Run `npm run test:desktop` for the isolated headed suite.

See the [architecture map](docs/architecture.md) and
[how the bridge works](docs/how-it-works.md) for implementation details.
Follow the [verification guide](docs/verification.md) for automated tests
and the [release checklist](docs/release-check.md) for a real desktop session.
Read the [contributor rules](AGENTS.md) before making changes.

Released under the [MIT license](LICENSE).
