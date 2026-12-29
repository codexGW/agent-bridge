# Instructions for your agents

Copy the block below into your `AGENTS.md`, `CLAUDE.md` or system prompt.
It assumes you named the MCP server `agent-bridge`. Adapt the first paragraph
if you use more than one browser.

```markdown
## My browser

When I say "my browser", "this tab", "my tabs", "Zen" or refer to a site
I'm signed into, use Zen through the agent-bridge MCP server. You're acting
as me in my existing session. Use the app's built-in preview browser for
pages you build or preview yourself.

- For "this page", start with `snapshot` without a `tabId`. To find another
  tab, use `list_tabs` with a title or URL fragment in `query`. Keep its
  `tabId` for later calls because I may switch tabs.
- Open new tabs in the background. For a separate work window, use
  `open_tab` with `agentsWindow: true`. Use the returned tab id and check
  `loaded` and the final URL. Close your own temporary tabs when done.
  Leave mine in place unless I ask you to change them.
- Use refs from a fresh snapshot. Pass `snapshot: "diff"` with an action to
  get what changed on the page in the same reply. Check that, `verified` and
  `observed` before relying on the result or repeating an action. If what
  you expect isn't there yet, use `wait` with a `text` that will show, or
  with `gone: true` for one that will go. On `STALE_REF`, take a new
  snapshot and use the new ref.
- A result lists the files it downloaded in `downloads`, with their paths.
  If one is still `in_progress`, or is yet to come, use `wait` with
  `download: true`.
- A snapshot has the whole page. Use `scroll` for what loads only as it
  comes into view, such as more of a feed (`to: "bottom"` with
  `snapshot: "diff"`), or before a screenshot.
- To click a spot on a canvas, map or picture, take a `screenshot` of its
  `ref` and pass the spot to `click` as `at: [x, y]`. If the picture is
  scaled or cut, its note says how to count.
- For a menu or tip that shows under the pointer, use `hover` with
  `snapshot: "diff"`, then `click` what shows. If nothing does, try
  `real: true`.
- If `type` has no effect or goes wrong, as in code editors and in what is
  drawn on a canvas, use `real: true`. Where there is no field to type in,
  `click` the place with `real: true`, then `type` with `tabId` instead of
  `ref`. An editor may indent what is typed or close brackets in it. To put
  in code as it is, paste it: `browser_api` with
  `navigator.clipboard.writeText`, then `press_key` with `Control+V`. That
  replaces what is on my clipboard.
- To see what a page sends to its server and gets back, call
  `network_requests` with `bodies: true`, let the page do it again, such as
  with a reload, and call once more.
- A real click can switch tabs. A new minimized agents' window may need
  me to show it once for real clicks. Real keys, real typing and typing
  into a prompt can bring the window forward.
- For a blocking `dialog`, check the message and button labels, then call
  `handle_dialog` with `tabId` and `accept`. For an accepted prompt, supply
  `promptText` to replace the text. If you see `dialogs` or `WHICH_DIALOG`,
  pass the intended candidate's `id` as `dialogId`. Ask me if you can't
  tell which one belongs to the task. Check `dialogClosed` and read again.
- If Agent Bridge isn't running, check whether Zen is open. If it's closed,
  start Zen and try again. If Zen is open, ask me to check the bridge's
  toolbar button. A gray slash means I need to turn it on. For a red `!`,
  ask me to hover and read the connection error. Follow the tooltip's
  recovery advice and check `list_tabs` when the badge clears. After a
  lost reply or uncertain dialog answer, check the page before retrying.
```

The server already supplies tool descriptions and argument names. Add your
own preferences for actions that need permission, such as sending a message
or placing an order. The bridge uses your signed-in session and provides no
separate confirmation step.

For installation and connection help, see the [README](../README.md).
