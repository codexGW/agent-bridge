# Agent Bridge

Agent Bridge connects an MCP client to your signed-in Zen browser on Linux
with X11. The goal is to let an agent work in existing tabs, read pages and
use Firefox extension APIs through a local connection.

**Milestone 0 · 1.0.0** builds an unsigned add-on skeleton and checks the
repository. The host relay, MCP server and browser tools are still planned.
Installing this build will not give an agent browser access.

## Build

Use Node.js 20.18 or newer for the runtime. For development use Node.js 24
(or 22.13+ on the 22 line for ESLint), npm, Git, Python 3 and `zip`.
The runtime has no npm dependencies.

```sh
npm ci
npm run build
npm run doctor
```

The package is `dist/agent-bridge-1.0.0.xpi`. Doctor checks the local setup
without starting Zen. Browser tests will also need Zen and OpenSSL. Desktop
tests will need `xdotool`, Python GI with AT-SPI 2.0, Xvfb, Metacity,
`dbus-run-session`, `xprop`, `xev` and `xmodmap`.

## Install and configure MCP

For Milestone 0, try registration in a disposable home. Registering in your
normal home would replace any existing Agent Bridge registration.

```sh
demo=$(mktemp -d)
HOME="$demo" scripts/install.sh
HOME="$demo" scripts/install.sh --uninstall
```

Once the relay and server ship, keep the checkout at a stable path. Run
`scripts/install.sh` there to register `host/host.mjs` with Zen, then open
the built XPI in a Zen profile that permits unsigned add-ons. Make sure Zen
can find `node` on its PATH. Configure your MCP client to start the following
stdio server from the checkout, substituting its absolute path for `$PWD`
in clients that do not expand shell variables.

```sh
node "$PWD/mcp/server.mjs"
```

Use `agent-bridge` as the server name. Run `scripts/install.sh --uninstall`
to remove the native host registration. Remove the add-on and MCP client
entry separately.

## Planned tools

| Task | Tools |
| --- | --- |
| Find, open, navigate and close tabs | `list_tabs`, `open_tab`, `navigate`, `close_tab` |
| Read an outline with element references or capture pixels | `snapshot`, `screenshot` |
| Interact with page controls and file inputs | `click`, `type`, `select_option`, `set_checked`, `upload_file` |
| Send a real key or respond to a dialog | `press_key`, `handle_dialog` |
| Run page JavaScript, inspect requests or call extension APIs | `evaluate`, `network_requests`, `browser_api` |

## Limits

The unsigned build targets Zen only. Firefox restricts extension access to
privileged pages. Synthetic events cannot perform every action that requires
a real user gesture. Real input needs X11 and dialog handling needs AT-SPI.
The planned tools act with your browser permissions and can expose signed-in
pages, cookies, request headers and local files to the agent.

## Development

`npm test` runs static checks and unit tests without launching a browser.
Use `npm run check` or `npm run test:unit` for just one tier. The browser
and desktop commands exit nonzero until Milestones 1 and 4 respectively.

See the [architecture](docs/architecture.md), [verification guide](docs/verification.md)
and [contributor rules](AGENTS.md). Released under the [MIT license](LICENSE).
