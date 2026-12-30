# Working on Agent Bridge

## Priorities

1. Give agents as much access as Firefox allows.
2. Keep the implementation simple. Add no security gates unless requested.
3. Report what happened and what was observed. Never weaken a result or a test
   to make it pass. Say when an action may have taken effect.

Scope is unsigned Zen on Linux with X11.

## Checkout and release

Zen runs the host and agents run the MCP server from the registered checkout.
Keep it live. Develop in a separate worktree on a branch from `main`.
Open a pull request and merge with a merge commit.
Change `package.json`, `extension/manifest.json` and `CHANGELOG.md` together
on every version bump. Review `README.md` and `docs/` before every push or
pull request so documentation stays accurate. Keep personal paths and hostnames
out of Git.

## Repository map

- `extension/` holds the add-on. Its flat modules import downward or within
  a layer. Keep every layer acyclic. `protocol.js` imports nothing.
- `extension/receiver/` holds four ordered classic scripts for pages, and
  `first.js`, which runs in every page from its start.
- `host/` owns native messaging and desktop helpers. `mcp/` owns stdio MCP.
  Neither belongs in the extension. Keep the whole import graph acyclic.
- `scripts/` builds, registers and checks the bridge. `test/` separates
  unit, browser and desktop suites. See [architecture](docs/architecture.md)
  for the layer map and [verification](docs/verification.md) for the test plan.

## Browser isolation

Never change a user's profile files or browser settings. Never hook pages to
observe them or use remote debugging, WebDriver, BiDi or Marionette in a real
profile. Only the harness drives a browser it started. Use a throwaway profile,
HOME, runtime directory and socket. Isolate desktop tests on their own display.
Stop only harness-owned PIDs or process groups. Never kill browsers by name.

## Commands

- `npm ci` installs development tools. `npm run doctor` reads the environment.
- `npm test` runs `npm run check` and `npm run test:unit`.
- `npm run build` packages the unsigned XPI under `dist/`.
- `scripts/install.sh` registers this checkout. `--uninstall` removes the entry.
  Test registration only with a disposable HOME.
- `npm run test:browser` runs the isolated headless Zen suite (`ZEN_BIN` set
  to Zen's executable). `npm run test:desktop` runs headed Zen on a private
  Xvfb display with Metacity and a separate D-Bus session. Run both suites on
  the dedicated test machine. Local checks launch neither Zen nor Xvfb.
