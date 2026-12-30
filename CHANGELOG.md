# Changelog

## 1.4.2

- Don't wait for what Bitwarden does as a page changes, or as `scroll` moves
  it. While someone was signed in to it, most clicks and scrolls took up to
  half a second longer, and up to a second in a background tab. What it does at
  a click in a page with a sign-in form, as a field of one comes into view, or
  as a popover or a dialog opens is still waited for. Load a page again that
  was open before the update.
- Get back from the first click in a page in a background tab up to a second
  sooner, with uBlock Origin in the browser. What it waits for is known by then
  now, unless the click only changes a text.
- Don't wait for what a page does as it is scrolled to get to what is clicked.
- Answer a click at once when its page gives way to another in the middle of
  it, as one that goes on at the press. That took five seconds until now, and
  could end in an error.
- Say of such a click that it was asked for, not that it was made. Its page left
  before it told of that, and may not have got it.
- Keep the refs of a page that comes back at once after it left, or that only
  sends itself the event of one that leaves.
- Say that a tab was unloaded, and had to be loaded first, also when the page
  comes back in the same reply.

## 1.4.1

- Get the page back up to half a second sooner from a click that asks the
  server. The half second that the page has to show the answer begins with that
  now, not once the click's own is over.
- Don't wait for what uBlock Origin does as the page changes. With it in the
  browser, a click that adds something to the page took up to half a second
  longer, and up to 2.4 seconds in a background tab. One that adds a hundred
  things or more one by one still does. A small script runs in every page for
  this now. Load a page again that was open before the update.
- Get what a page in a background tab shows from a timer up to half a second
  sooner. The bridge's own looks at the page put its timers off.
- Get what a click in a background tab shows only in a second step, such as an
  animation frame after another. Firefox runs one a second there, so the reply
  often came too soon for it. A page that is between two steps gets a second
  more now. If it still is after that, the header says that it wasn't done.
- Read a busy page in a background tab after three seconds, not ten, if it
  doesn't get to its timers. The header then says that it wasn't done.

## 1.4.0

- See what requests send and get back with `bodies: true` on
  `network_requests`: form fields, what scripts send, and the text of
  documents, frames, fetches and XHR, up to 1 MiB of each. `maxChars` sets how
  much of each is shown. Bodies are kept from the first such call on, for its
  tab alone, until 15 minutes after the last one or until `bodies: false`.
  Meanwhile that tab's responses pass through the add-on, which takes about 0.2
  ms for each, and a script isn't told if its response breaks off or is damaged
  in its first MiB. The result shows the first of these. Other tabs go on as
  before.
- The add-on has two more permissions for this, `webRequestBlocking` and
  `webRequestFilterResponse`. Firefox doesn't ask about them when it updates.
- A request that Firefox signs in for is one row in `network_requests`, which
  says so. It used to stay in flight there for good, next to a second row with
  the answer.
- Get replies in which a text was cut in the middle of an emoji, such as a long
  name in a snapshot. A client that reads JSON strictly refused all of such a
  reply.

## 1.3.0

- Wait for something with the new `wait` tool: until one of several texts shows
  on the page or none does any more, until an element is gone, or until the
  page isn't as last shown. It answers about 10 ms after the change on most
  pages, and other calls for the tab go ahead meanwhile.
- Scroll with the new `scroll` tool: a page or an area of it by most of a
  screenful or to its end, or an element into view. With `snapshot: "diff"`
  what a feed loads there comes in the same reply, from background tabs too.
- Click a point of an element with `at: [x, y]`, as on a canvas or a map. If a
  `screenshot` of the element is scaled or cut, its note says where its points
  are. Snapshots list canvases, every `<video>` and the areas of image maps
  with refs, also with `interactive`.
- Click a link that wraps or holds only floating content, and a checkbox that
  its label covers or stands in for. These were refused. A click on a card or a
  table row now goes beside the button or link in its middle, not on it.
- Open menus and tips that show under the pointer with the new `hover` tool. It
  tells the page's scripts, in background tabs too. With `real: true` the
  page's styles follow as well.
- Type into code editors such as Monaco and CodeMirror, and into what a page
  draws itself, with `real: true` on `type`. It sends real keys, checks what
  the field holds and takes about 0.05 seconds for a short text. With a `tabId`
  instead of a `ref` they go where the page has the keyboard focus.
- Tell the page what the pointer leaves and comes to with every click, as a
  mouse does. A menu that opened for it now closes after a click elsewhere, and
  stays open for a click in it. The page is no longer scrolled for something
  that the pointer gets to already, as that could close the menu.
- Aim a click anew if the page moves the element or brings up a control in it
  as the pointer comes. That control got the click.
- Press nothing if the element leaves the page as the pointer comes. The events
  went to what was no longer there.
- Refuse a click on something in a frame that the page around it covers, even
  if only as the pointer comes. It went through.
- Say `verified: false` if an editor drops line breaks of a text typed into it.
  That passed for exact.
- Name the files that an action downloads, with their full paths and whether
  they are complete. So do `open_tab`, `navigate` and `evaluate`. For a file
  that takes longer, `wait` with `download: true` answers once it is saved.
- Report `navigated: false` for a link that turns out to be a download or has
  nothing to show, instead of `true`. `noPage` then says why the tab stayed.
- Type `promptText` without a pause after every key. If the helper stops while
  it sends keys, the error says that they may have been sent.

## 1.2.0

- Answer as soon as the page is done instead of after a fixed pause. A click
  that sets nothing off takes about 0.17 seconds instead of 0.6, and one whose
  changed page comes with it about 0.2 instead of 0.7. In a background tab
  either took over a second. A timer that the action sets off gets half a
  second, and with `snapshot` the server gets up to 10 to answer. The result
  covers all of that time. A new page is shown once it is there and its first
  requests are answered. Its timers aren't waited for, as almost every page has
  some.
- Read pages three to five times as fast. A snapshot of 5,000 elements takes
  about 0.04 seconds instead of 0.15, one of 20,000 about 0.14 instead of 0.6.
  An action that returns the page gains as much.
- Send a real click or key in about 0.2 seconds instead of 0.65.
- Aim a real click anew if the browser moves the page meanwhile. Zen puts its
  developer toolbar over a local site as its tab is first shown, so about one
  in five real clicks in a background tab opened a moment ago missed.
- Check once more right before a real click's press what is at the point, in
  the pages around an element's frame too. A page can put another button there
  as the pointer comes over the element, and that one got the click.
- Aim a real click right in a frame that CSS `zoom` enlarges or shrinks. It
  went beside the element, so the click was refused.
- Refuse a click on a checkbox or field that is covered by a link or button in
  its own label. The link or button got the click.
- Return from `open_tab` and `navigate` once the page is there. `loading: true`
  says that the rest of it, such as pictures, is still on its way.
- Wait up to 10 seconds for a page that is still coming in before a snapshot
  shows what is there, instead of failing after 5. A frame that never finishes
  is shown as far as it has come, and no longer takes 5 seconds of every
  snapshot.
- Look for open dialogs in about 4 ms instead of 32, before and after every
  action and before every read.
- Show the addresses of links in snapshots from where they leave the tab's own,
  such as `/path` or `#part`, which `navigate` takes too. Pass `urls: false` to
  `snapshot` to leave them out.
- Keep two real clicks on one spot far enough apart that the browser doesn't
  count them as a double click.
- Read pages with a form field inside `<math>` or `<svg>`. One of those made
  the whole snapshot fail.
- Name an element by its own label too if its `aria-labelledby` lists the
  element itself, as in "Delete Plan.pdf".
- List a `<video>` or `<audio>` that has controls in snapshots, whatever role
  the page gives it, and leave out what it holds for browsers that can't play
  it.
- Say in the result when what was set could be read back only right after, as
  its page had gone on to another one by the time it was done.
- Return a result, and the page with it, when the page takes a field or list
  away as soon as it is set. That was reported as an error, although the action
  had taken effect.
- Leave out of `network_requests` what the browser still asks for, such as an
  icon, after it has unloaded the tab.

## 1.1.0

- Get the page back with an action's result, without a second call. Pass
  `snapshot` to `open_tab`, `navigate`, `click`, `type`, `select_option`,
  `set_checked`, `upload_file`, `press_key`, `handle_dialog` or `evaluate`.
  `diff` returns what changed, `interactive` what can be acted on and `full`
  the whole page. It is read once the page has settled, after about 10
  seconds at most.
- List clickable and focusable elements of any role in interactive snapshots,
  such as table rows, calendar days and sortable headers.
- Stop a cancelled call before its next step. Before this it ran to its end,
  so it could still submit a form or close a tab.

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
