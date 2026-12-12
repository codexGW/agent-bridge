# Changelog

## 1.0.0

- Establish the Manifest V3 skeleton, protocol constants and desktop helper CLI.
- Add XPI packaging, native host registration and read-only environment diagnostics.
- Check import layers, release versions and repository hygiene in CI.
- Exercise the foundation with JavaScript and Python unit tests.
- Connect the toolbar, native messaging host and MCP server with protocol checks.
- List, open, navigate and close tabs, including tabs in popups and a separate
  minimized window. Add isolated transport tests and a headless Zen suite.
- Add frame-aware DOM and ARIA snapshots, persistent ref numbering, subtree
  reads, compact interactive outlines and per-tab diffs.
- Capture visible areas, pages and clipped elements as JPEG or PNG, with a
  note about dimensions, scaling and browser restrictions.
- Report unavailable dialog inspection on reads and timeouts. Distinguish
  connection failures before dispatch from lost replies after dispatch.
- Extend unit tests and the headless suite with reading and image checks.
- Add synthetic clicks and gestures, typing, selection, checking and uploads
  through four ordered receiver scripts. Report observed effects and dialog
  uncertainty. Read upload files in 512 KiB chunks through the native host.
- Run page JavaScript with the optional user scripts permission.
- Add bounded request capture and Firefox API calls, bringing the MCP catalog
  to 14 tools. Extend unit tests and the isolated browser suite for Milestone 3.
- Complete the 16-tool catalog with `press_key`, `handle_dialog` and a real
  X11 mode for `click`. Honor `--no-activate` for desktop input.
- Keep background dialogs as candidates when Firefox omits the panel URL
  in large windows. Report ids and allow explicit selection.
- Isolate AT-SPI and X11 helper timeouts and recover stranded key bindings.
- Add headed Xvfb coverage for desktop input, focus changes, dialogs and
  helper failures, plus local recorder and Xlib regression tests.
