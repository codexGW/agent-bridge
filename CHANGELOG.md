# Changelog

## 1.0.0

Agent Bridge connects MCP clients to an existing Zen session on Linux with
X11. The unsigned add-on and local native host provide 16 tools with no
runtime npm dependencies.

- Find, open, navigate and close tabs across windows. Keep agent work in a
  separate minimized window and check the final URL and load outcome.
- Read frame-aware snapshots, compare changes and target elements by ref.
  Capture a viewport, full page or single element as JPEG or PNG.
- Click, type, select options, set checkboxes and attach local files. Results
  distinguish requested input, verified field state and observed page changes.
- Send real X11 clicks, gestures and keys to a specific window. Use
  `--no-activate` to prevent implicit tab selection or window activation.
- Inspect and answer dialogs through AT-SPI. Choose by `dialogId` when
  several tabs fit and check whether the dialog closed after a press.
- Run page JavaScript with optional permission, inspect recent network
  requests and call Firefox extension APIs.
- Toggle the bridge from the toolbar. Turning it off disconnects the host
  and clears request history. A red `!` flags connection problems.
