# Manual release check for Agent Bridge 1.4.2

Run this after the [automated suites](verification.md). Use a real X11
desktop with Cinnamon and Muffin, a disposable account and Zen profile,
and the release XPI, host and MCP server from the same commit. Keep the
usual Glance shortcut for this run. Record the commit, Zen and Firefox
versions, keyboard layout, display scale and any unexpected focus change.

## Set up

- [ ] Follow the [installation steps](../README.md#install-and-configure-mcp)
  in the test account. Check that the button is blue with no badge and
  the MCP client lists 19 tools. Start without `--no-activate`.
- [ ] From the checkout, serve the test pages on loopback. Keep this
  terminal open. Use the printed URL followed by each filename below.

```sh
node --input-type=module -e '
  import { startSite } from "./test/fixtures/server.mjs"
  console.log((await startSite()).url("/pages/"))
'
```

Keep a record of the test tab ids. On each new page, use `snapshot` to
get fresh refs. Compare the results with the actual page and browser UI.

## Tabs, forms and captures

- [ ] With two normal windows open, select a tab. Call `list_tabs` and
  check the current tab comes first. Use `open_tab` with the full URL for
  `forms.html` and the numeric `windowId` from the other window. Check
  `loaded`, title and URL. The original selection should stay put.
- [ ] Filter `list_tabs` by that `windowId` and `query: "ORDER"`, then by
  `query: "forms.html"`. Confirm the new tab appears in both. Try
  `limit: 1` on an unfiltered list and check the omitted count.
- [ ] Compare `snapshot` without arguments to the current tab. Read the
  form by `tabId`, then with `interactive: true`. Check headings, controls
  and readable labels. Capture it with `screenshot` in the background,
  then try `fullPage: true` and a separate PNG using the Full name ref.
  Compare the image bounds with the dimensions in the note.
- [ ] Use `type` to fill Full name with `Ada`, `select_option` to set Fruit
  with `option: "Banana"`, and `set_checked` with `checked: true` on
  I agree twice. Check `verified`, including the second call leaving it
  checked. Repeat the interactive snapshot with `diff: true` and inspect
  the changed lines. Repeat once more without edits.
- [ ] Open `after.html` with `snapshot: "interactive"` and use the refs from
  that reply. Click Ask twice, type into Search and click Save and leave,
  each with `snapshot: "diff"`. Compare the reply with the page: both answers,
  the text found and then the page it left for. In the snapshot, the Slow page
  link's address starts with `/`. Pass that to `navigate` as it is.
- [ ] Open `after.html` again. Call `wait` with `text: ["second answer"]` and
  click Ask twice while it waits. The click must go ahead at once and the wait
  must end as the second answer appears. Then wait for `text: ["never"]` with
  `seconds: 3` and check that it says so after three seconds.
- [ ] Open `scrolls.html?show=feed` in the background. Call `scroll` with
  `to: "bottom"` and `snapshot: "diff"` twice. Rows 61 to 90 and then 91 to 120
  must come with the replies, and `more` must say that there is more below.
  Repeat in the agents' window while it is minimized: `note` must say that
  nothing was drawn.
- [ ] Open `downloads.html`. Click Attachment, Export and Data and check that
  `observed.downloads` gives each file's path as `complete`, and that the file
  is there. Click Slow export, then call `wait` with `download: true`. Turn on
  "Always ask you where to save files" in Zen's settings, click Attachment and
  check that `noPage` says that Firefox may be asking. Turn it off again.
- [ ] Use `upload_file` on Receipt file with `paths` containing the absolute
  path to the checkout's `LICENSE`. Verify the filename and size. Use a
  default `click` on Place order. Inspect `observed` and read the Received
  page. Check that a ref from the old page gives `STALE_REF`.

## Windows, gestures and keys

- [ ] Open `real-gestures.html` with `agentsWindow: true`, omitting
  `windowId`. Expect a new minimized window. Note any brief focus change.
  Open `keys.html` the same way and check that it reuses the window.
  Confirm the user's current tab remains the default for reads. Account
  for any discarded copies created by Zen window sync.
- [ ] Before showing that window, try `click` with `real: true` on Plain
  button. If hover cannot reach the element, expect a first-show hint
  and no press. Show the window once, minimize it again and repeat.
  Check `received` against the fixture's `window.log` and make sure the
  physical pointer stayed put. Show the window for the following checks.
- [ ] Use `evaluate` with the gestures tab's `tabId` and
  `expression: "window.log.slice(-12)"`. With user scripts disabled,
  expect a permission explanation. Grant the permission in this test
  profile and retry. Compare the `trusted` flags for default and real
  clicks. Also read `document.title` using a ref inside a frame.
- [ ] Real-click each button on `pointer.html`, those in its frame last. As the
  pointer comes over them, the page covers four and moves two, two of these by
  their frame. Covered for good, Half covered and Covers its frame must be
  refused with nothing pressed. The others must be clicked, wherever they are by
  then.
- [ ] On `places.html`, real-click the link that wraps, Covered, Beside and
  Styled. Each must be followed or ticked once, and Terms never. On Shy card,
  Linked card, Menu card and Watched the click must go beside the control that
  comes up. On Bare card and Goes it must be refused. Take a `screenshot` of
  the first canvas by `ref`, click a point of it with `at` and compare that
  with the last entry of `window.got`. Its border is 3 pixels wide.
- [ ] On `hover.html`, call `hover` with `snapshot: "diff"` on Scripted menu
  and click the item that shows. On Styled menu nothing may show until it has
  `real: true`. Then the item must show and stay until you move the mouse over
  the window.
- [ ] Use real middle-click and Control+Click on Gesture link. Compare
  modifier flags, `auxclick` or `click` and `observed.newTabs` with what
  opened. Try Shift+Click. Zen Glance can use Shift+Click by default to
  show a preview. Record whether you got Glance or a new window.
- [ ] Real double-click Stable button with `count: 2` and check
  `window.c.stableDbl` and `dblclick`. Repeat on Gesture blank link.
  If the first press opens a child, check that the second pair stops.
  A child selected after a confirmed first click should appear as a new
  tab without a spurious `mayHaveReached` warning.
- [ ] Real right-click Own menu button, then Plain button. Compare the
  page menu with the browser context menu and check `contextMenu`.
  Call `press_key` with that `tabId` and `key: "Escape"`. Confirm the
  browser menu closes. Browser menus are outside page screenshots.
- [ ] On `keys.html`, type into Notes, switch away and use `press_key`
  with `Control+A` and then `É`. Check selection, window focus, the
  resulting text and `window.keys`. Type into Query and press Enter.
  Confirm the receipt page and query string.
- [ ] On `typing.html`, use `type` with `real: true` on Notes with two lines
  that have letters your keyboard lacks, on Digit 1 with six digits, on Editor,
  and on Chat with two lines and `submit: true`. Compare the fields,
  `window.sent` and `window.keys`. `click` Paper with `real: true` and type
  with the `tabId`. If you use an input method such as IBus, leave it on.
- [ ] Start a second MCP server with `node mcp/server.mjs --no-activate`.
  Target a nonselected tab with a real click and a real key. Expect
  `NOT_IN_FRONT` and no tab switch. Check that a selected tab in an
  unfocused window cannot take keys through this server. Focus it
  yourself and repeat. Use the original server for the remaining steps.

## Dialogs and compact mode

- [ ] Use `navigate` to load `dialogs.html` in a test tab. Check the
  final URL. Click Show alert, Ask confirm and Ask prompt in turn.
  For each, inspect the dialog and use `handle_dialog` with its `tabId`.
  Accept the alert, dismiss the confirm with `accept: false` and accept
  the prompt with `promptText: "Ada"`. Compare `dialogClosed` and the
  text on the page. Check a prompt with an empty replacement too.
- [ ] Real-click Arm leave check, then navigate away. Choose the stay
  button by its reported label and confirm the original page remains.
  Repeat and leave. Check the destination before retrying any navigation.
- [ ] In a window with 30+ loaded tabs, open `dialogs.html` in the
  background. Use a default click on Ask confirm. Look for “Delete it?”
  and an id in `dialog` or `dialogs`. Pass its string `id` as `dialogId`
  with `accept: true`. Verify the result on the intended page without
  switching tabs. Firefox can omit `DocURL` on these background panels.
- [ ] To force an ambiguous match, load two background tabs at that same
  URL in one window. Trigger Ask confirm in just one. Check the candidate
  list and verify `handle_dialog` without an id returns `WHICH_DIALOG`
  and leaves the dialog open. Answer by `dialogId` and check both pages.
- [ ] Repeat the prompt, confirm, Enter and real click with Zen in compact
  mode, toolbar and tab strip hidden. Move the physical pointer away from
  the reveal edges. Check the target, focus and actual result each time.

## Browser data and kill switch

- [ ] Navigate to `network.html` and wait for “Network done”. Check
  `network_requests` for redirects, `urlPattern: "net/json"` for fetches
  and `failedOnly: true` for the 404. Check `headers: true` against
  `X-Agent-Test`. Use `clear: true` and verify finished requests disappear.
- [ ] Call `network_requests` for that tab with `bodies: true`, reload the page
  and call again, then with `limit: 50` as well. The form line of
  `/receipt?posted` must have `posted-body-text`, and the JSON of `net/json`
  and the page's own HTML must be there. Call with `bodies: false`, reload once
  more and check that `bodies: true` shows none.
- [ ] Call `browser_api` with `method: "tabs"`, then `method: "tabs.get"`
  and `args` containing the numeric test tab id. Compare the title, URL
  and window id with `list_tabs`.
- [ ] Reload the network fixture to repopulate the history. Toggle the
  bridge off. Check the gray slashed icon and that `list_tabs` fails
  after disconnection. Restart Zen and confirm the off state persists.
  Turn it on and check reconnection. Repeat off/on without restarting
  and verify earlier requests have gone. If a red `!` appears, record the
  tooltip and resolve the connection problem before continuing.
- [ ] Refresh the tab list after restart. Use `close_tab` on test tabs,
  check `gone` and the current tab, and close test windows. Stop the
  fixture server with Ctrl+C. Record pass, fail or untested for each
  section and keep session logs out of Git.
