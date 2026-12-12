# Agent Bridge

Agent Bridge connects an MCP client to your signed-in Zen browser on Linux
with X11. **Milestone 3 · 1.0.0** provides 14 tools for tabs, page reads and
actions, request history and Firefox APIs through a local native host. The runtime has no npm dependencies.

## Build

Use Node.js 20.18 or newer for the runtime. For development use Node.js 24
(or 22.13+ on the 22 line for ESLint), npm, Git and Python 3.

```sh
npm ci
npm run build
npm run doctor
```

The unsigned package is `dist/agent-bridge-1.0.0.xpi`. Doctor checks the
environment without starting Zen. It also checks OpenSSL and the prerequisites
for later desktop tests, including Python GI with AT-SPI, Xvfb and Metacity.

## Install and configure MCP

Keep this checkout at a stable path. Run `scripts/install.sh` to register
`host/host.mjs` with Zen. This replaces any existing Agent Bridge registration
for your account. Open the built XPI in a Zen profile that permits unsigned
add-ons. Make sure Zen can find `node` on its PATH.

Configure your MCP client to start this stdio server as `agent-bridge`.
Substitute the absolute path to the checkout for `$PWD` in clients that do
not expand shell variables.

```sh
node "$PWD/mcp/server.mjs"
```

The toolbar button turns the bridge off and on. A red **!** indicates a
connection problem. Hover for details. If a call loses its connection, check
the affected tabs before retrying. A command already sent may have taken effect.
Use `scripts/install.sh --uninstall` to remove the registration. Remove the
add-on and MCP client entry separately.

## Tools

| Tool | Behavior |
| --- | --- |
| `list_tabs` | Shows the current tab first, then recently used tabs. Filter by `query` or `windowId`. The default limit is 50 and the maximum is 1000. |
| `open_tab` | Opens a full URL in the background. Set `active` to select it. Choose a `windowId` or set `agentsWindow` to reuse a separate window created minimized. |
| `navigate` | Loads a full URL in the given `tabId`. |
| `close_tab` | Closes the given `tabId` and reports whether it is gone and which tab is current. |
| `snapshot` | Reads text, roles, names, states and element refs, including frames. Set `interactive` for controls and headings, `ref` for one subtree or `diff` to compare with the previous read. |
| `screenshot` | Returns an image and a note. Capture the visible area, set `fullPage` or give one element's `ref`. Choose JPEG (default) or PNG. |
| `click` | Sends a synthetic left, middle or right click. Set `modifiers`, `count: 2` for a left double click or `force` to target a covered element directly. |
| `type` | Replaces text in a field or editor. Set `clear: false` to insert at the caret or `submit: true` to send Enter. |
| `select_option` | Chooses a native option by value or label. Pass `options` for multiple selections. |
| `set_checked` | Sets a checkbox, radio or switch with at most one click and checks its state. |
| `upload_file` | Sets files from absolute paths on the host. Target a file input, its label or a button with one nearby input. |
| `evaluate` | Runs JavaScript in the page or a ref's frame. Give a `tabId` or `ref`. Waits up to 30 seconds and returns up to 50,000 JSON characters. |
| `network_requests` | Lists requests by tab, including `-1` for traffic without a tab. Filter with `urlPattern` or `failedOnly`. |
| `browser_api` | Calls a Firefox extension method with JSON `args`. Give a namespace such as `tabs` to list members, or an empty method to list namespaces. |

Snapshot and screenshot default to the current tab. Supply `tabId` for another tab or use a
ref such as `e12`, which carries its tab. Reading an unloaded tab reloads it in
the background. Take another snapshot after `STALE_REF`.

Snapshots show up to about 30,000 characters by default. Set `maxChars` from
1,000 to 200,000. A truncated display still supports diffs. An incomplete read
or a truncated diff clears the comparison for that tab.

Screenshots use CSS pixels and scale down to fit `maxWidth` (default 1,280)
and 8,000 pixels per side. Firefox may restrict a privileged page to a small
blurred image. Desktop dialog inspection is pending, so reads warn when a
dialog could have gone unseen.

Page actions use refs and can run in background tabs. Some pages ignore
synthetic events. Check `verified` for state changes and inspect `observed`
after clicks or submission. A click alone cannot confirm its effect. Take a
fresh snapshot before retrying. The `dialogCheck` note explains when dialog
inspection was unavailable. Real input and dialog handling await Milestone 4.

For `evaluate`, enable the optional user scripts permission under
`about:addons` → Agent Bridge → Permissions. `browser_api` can change browser
state using the add-on's permissions. It also supports `navigator.clipboard`.
While enabled, the bridge keeps up to 500 recent requests per tab in memory
(about 4 MiB). Headers can include cookies and tokens. Set `headers: true`
to display them or `clear: true` to drop finished requests after listing.
Turning off the bridge clears the capture.

Open and navigate wait up to 20 seconds. Check `loaded`, the final URL and any
error or note. A download can succeed without a new page. By default Zen syncs
tabs across normal windows, so `agentsWindow: true` can show synced unloaded
copies in `list_tabs` unless `zen.window-sync.enabled` is turned off in
`about:config`. The server accepts `--no-activate` for compatibility with
desktop input. Explicit `active: true` still selects a tab. Firefox limits
access to privileged pages.

## Development

`npm test` runs static checks and unit tests without launching a browser.
Use `npm run check` or `npm run test:unit` for just one tier. For headless
integration tests, set `ZEN_BIN` to the actual Zen executable and run
`npm run test:browser`. Desktop tests are planned for Milestone 4.

See the [architecture](docs/architecture.md), [verification guide](docs/verification.md)
and [contributor rules](AGENTS.md). Released under the [MIT license](LICENSE).
