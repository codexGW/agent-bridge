export const INSTRUCTIONS = `These are the user's real Zen tabs. Use list_tabs to find tab and window ids.
Open tabs in the background unless asked to show them. Check loaded, the final URL and the user's current tab before continuing.
Use snapshot for text and element refs, including frames. Use interactive or ref to narrow it, diff to compare, and screenshot for pixels. A ref carries its tab. Take a new snapshot after STALE_REF.
Input is synthetic by default. Real clicks may select a tab. press_key, real typing and typing into a prompt may also raise its window. Check verified and observed, and look at the page before relying on an effect or repeating an action. An action, open_tab and navigate included, can return the page in the same reply: pass snapshot: "diff" for what changed, or "interactive" or "full". If a dialog blocks the page, use handle_dialog. For uncertain matches, choose a listed id explicitly.
For what takes longer than an action waits for, use wait, which answers as soon as it is there, not repeated snapshots.
Use evaluate for page JavaScript, network_requests for recent traffic, and browser_api for Firefox APIs.`

const schema = (properties, required = []) => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
})
const tabId = { type: 'integer', description: 'Tab id from list_tabs or open_tab' }
const windowId = { type: 'integer', description: 'Window id from list_tabs' }
const url = { type: 'string', description: 'Full address including the scheme' }

const ref = { type: 'string', description: "The element's ref, from a snapshot (it carries its tab)" }

const at = {
  type: 'array',
  items: { type: 'number' },
  minItems: 2,
  maxItems: 2,
  description:
    'A point of the element, as on a canvas or a map: [x, y] in CSS pixels from its top left corner, as in a screenshot of it unless its note says otherwise (default: its centre, or where a click gets to it)',
}

const snapshot = {
  type: 'string',
  enum: ['diff', 'interactive', 'full'],
  description:
    'Also return the page afterwards: what changed since its last snapshot (diff), what can be acted on (interactive) or all of it (full)',
}

const optionalTab = {
  type: 'integer',
  description:
    "Tab id, from list_tabs or open_tab (default: the ref's tab with ref, else the user's current tab)",
}

export const TOOLS = [
  {
    name: 'list_tabs',
    description:
      'List tabs, current first and then most recently used. Filter by window or by text in the title or address.',
    inputSchema: schema({
      query: { type: 'string', description: 'Case-insensitive substring' },
      limit: { type: 'integer', minimum: 1, maximum: 1000, default: 50 },
      windowId,
    }),
  },
  {
    name: 'open_tab',
    description:
      'Open a new tab and wait up to 20 seconds for a page. Returns the tab id and load outcome. loading: true: the page is there, but its pictures, say, are still coming.',
    inputSchema: schema(
      {
        url,
        active: { type: 'boolean', default: false, description: 'Select the tab in its window' },
        windowId,
        agentsWindow: {
          type: 'boolean',
          description: "Use the agents' window, created minimized if needed. Omit windowId.",
        },
        snapshot,
      },
      ['url'],
    ),
  },
  {
    name: 'navigate',
    description: 'Load an address in a tab and wait up to 20 seconds for the page.',
    inputSchema: schema(
      {
        tabId,
        url: {
          type: 'string',
          description: "Full address including the scheme, or a link's as the tab's snapshot shows it",
        },
        snapshot,
      },
      ['tabId', 'url'],
    ),
  },
  {
    name: 'close_tab',
    description: 'Close a tab and report whether it is gone and which tab is current.',
    inputSchema: schema({ tabId }, ['tabId']),
  },
  {
    name: 'snapshot',
    description:
      "Read a page as a text outline, frames included: one line per element with its role, name, ref, value, link address (from / on its own site, # on its own page) and states, and the page's text.",
    inputSchema: schema({
      tabId: optionalTab,
      interactive: { type: 'boolean', description: 'Only what can be acted on, and headings' },
      urls: { type: 'boolean', description: 'false leaves out the addresses of links (default true)' },
      ref: {
        type: 'string',
        description: 'Show only the part of the page inside this element (a ref from an earlier snapshot)',
      },
      diff: {
        type: 'boolean',
        description:
          'Show only the lines added (+) and gone (-) since the last snapshot of this tab with the same options, or since the changes an action returned, if those came last',
      },
      maxChars: {
        type: 'integer',
        minimum: 1000,
        maximum: 200000,
        description: 'Cut the outline at this many characters (default 30000)',
      },
    }),
  },
  {
    name: 'wait',
    description:
      "Wait until a text shows on the page, frames included. Without text, until the page, or the element ref, isn't as its last snapshot showed it. With download, until a file has been saved. Answers at once if that is so already.",
    inputSchema: schema({
      tabId: optionalTab,
      text: {
        type: 'array',
        items: { type: 'string' },
        minItems: 1,
        description:
          'Any one of these will do, such as ["Saved", "Error"]: part of what a snapshot shows, in any case',
      },
      gone: {
        type: 'boolean',
        description:
          'Until none of the texts shows any more, or without text, until the element ref is gone or hidden',
      },
      ref: {
        type: 'string',
        description: 'Look only at this element and what it holds (a ref from a snapshot)',
      },
      download: {
        type: 'boolean',
        description:
          'Until every download, of any tab, that began since the last action on this one has ended, or if there is none, the next one. verified: false if one failed',
      },
      seconds: { type: 'integer', minimum: 1, maximum: 45, default: 20, description: 'The longest to wait' },
      snapshot,
    }),
  },
  {
    name: 'screenshot',
    description:
      "Take a picture of a tab, background tabs included, at the page's CSS-pixel size: the visible area, the whole page (fullPage) or one element (ref). An image is at most 8000 pixels on either side; a longer page is scaled down.",
    inputSchema: schema({
      tabId: optionalTab,
      format: { type: 'string', enum: ['jpeg', 'png'], description: 'jpeg (default) or png' },
      maxWidth: {
        type: 'integer',
        minimum: 320,
        maximum: 3840,
        description: 'The widest the image may be, in pixels (default 1280); a wider capture is scaled down',
      },
      fullPage: { type: 'boolean', description: 'The whole page, not only the visible part' },
      ref: { type: 'string', description: 'Only this element (a ref from a snapshot)' },
    }),
  },
  {
    name: 'scroll',
    description:
      'Scroll an element into view, or a page or an area of it by most of a screenful or to its end. A snapshot has the whole page wherever it is scrolled to: this is for what loads only as it comes into view, and for a screenshot. more tells how many pixels it can still go.',
    inputSchema: schema({
      tabId: { type: 'integer', description: 'Tab id, from list_tabs or open_tab (or give ref)' },
      ref: {
        type: 'string',
        description:
          "The element to bring into view, or with to, one in the area to scroll (a ref from a snapshot). Without it the page scrolls, or if that can't, what is in the middle of it",
      },
      to: { type: 'string', enum: ['up', 'down', 'left', 'right', 'top', 'bottom'] },
      snapshot,
    }),
  },
  {
    name: 'click',
    description:
      'Scroll to an element and send pointer and mouse events, synthetic unless real is true. Pages may ignore untrusted events. Check the reported observations.',
    inputSchema: schema(
      {
        ref,
        at,
        real: {
          type: 'boolean',
          default: false,
          description:
            'Send trusted X11 events to the selected tab, selecting it if necessary. Incompatible with force. A real right click may leave a browser menu open.',
        },
        force: {
          type: 'boolean',
          description:
            "Click even if something covers the element or it's hidden, sending the events to the element itself (default false)",
        },
        button: {
          type: 'string',
          enum: ['left', 'middle', 'right'],
          description: "Default left. A synthetic right click can't open the browser's own menu",
        },
        modifiers: {
          type: 'array',
          items: { type: 'string', enum: ['Alt', 'Control', 'Meta', 'Shift'] },
          description: 'Keys held, as flags on the events only',
        },
        count: {
          type: 'integer',
          enum: [1, 2],
          description:
            '2: a double click, left only. It may stop after one click, e.g. if the first replaces the page; the second goes to whatever is at the point by then',
        },
        snapshot,
      },
      ['ref'],
    ),
  },
  {
    name: 'hover',
    description:
      "Put the pointer over an element, as for a menu or a tip that shows on hover, and leave it there. The page's scripts are told, in a background tab too. What the page's styles show (:hover) needs real: true.",
    inputSchema: schema(
      {
        ref,
        at,
        real: {
          type: 'boolean',
          default: false,
          description: 'Send trusted X11 events to the selected tab, selecting it if necessary',
        },
        snapshot,
      },
      ['ref'],
    ),
  },
  {
    name: 'type',
    description:
      'Type text into a text field or textarea, a date, time, colour or range input (in its value format, such as 2026-11-02, 14:30 or #ff0000), or a content-editable area or an editor built on one. Where that has no effect or goes wrong, as in a code editor, real: true types it with real keys.',
    inputSchema: schema(
      {
        ref: { ...ref, description: `${ref.description}. Needed unless real is true` },
        tabId: {
          ...tabId,
          description:
            'With real: true and no ref: the tab to type in, where its page has the keyboard focus, as after a real click. Nothing is cleared',
        },
        text: { type: 'string', description: 'The text to type' },
        clear: {
          type: 'boolean',
          description: 'Replace what the field holds (default true); false inserts at the caret',
        },
        submit: {
          type: 'boolean',
          description:
            "Press Enter afterwards, submitting the field's form as Enter does (default false). Synthetic key events, unless real is true",
        },
        real: {
          type: 'boolean',
          default: false,
          description:
            'Press trusted X11 keys, bringing the tab and its window to the front, for a code editor such as Monaco or CodeMirror, or what a page draws itself. The editor may add its own indents and closing brackets. A line break is typed as Shift+Enter',
        },
        snapshot,
      },
      ['text'],
    ),
  },
  {
    name: 'select_option',
    description:
      'Choose options in a native <select>, by value or label; the ref can be the select or one of its options. For a custom dropdown, click it and then its option.',
    inputSchema: schema(
      {
        ref,
        option: { type: 'string', description: "One option's value or label" },
        options: {
          type: 'array',
          items: { type: 'string' },
          minItems: 1,
          maxItems: 100,
          description:
            "Several options' values or labels, for a multi-select, which then has exactly those selected",
        },
        snapshot,
      },
      ['ref'],
    ),
  },
  {
    name: 'set_checked',
    description:
      "Check or uncheck a checkbox, radio button or switch (native or ARIA), by clicking it once if it isn't so already.",
    inputSchema: schema(
      { ref, checked: { type: 'boolean', description: 'true to check it, false to uncheck it' }, snapshot },
      ['ref', 'checked'],
    ),
  },
  {
    name: 'upload_file',
    description:
      "Put files from this computer on a file input, as if the user had picked them. The ref can be the file input, its label, or a button next to a hidden one (the button isn't clicked).",
    inputSchema: schema(
      {
        ref,
        paths: {
          type: 'array',
          items: { type: 'string' },
          minItems: 1,
          description: 'Absolute paths of the files',
        },
        snapshot,
      },
      ['ref', 'paths'],
    ),
  },
  {
    name: 'press_key',
    description:
      'Send one real X11 key or chord to a tab. May select the tab, raise its window and cycle focus with F6. A browser menu may take the key.',
    inputSchema: schema(
      {
        tabId,
        key: {
          type: 'string',
          description:
            'One character, a key name such as Enter or ArrowDown, or a combination such as Control+A.',
        },
        snapshot,
      },
      ['tabId', 'key'],
    ),
  },
  {
    name: 'handle_dialog',
    description:
      'Answer a page dialog, including beforeunload, print or sign-in. Pass a listed id as dialogId when the tab match is uncertain. Typing into a prompt may raise the window.',
    inputSchema: schema(
      {
        tabId,
        accept: { type: 'boolean', description: 'True presses the default button, false dismisses.' },
        dialogId: { type: 'string', description: 'The id returned with the dialog.' },
        promptText: {
          type: 'string',
          description: 'Replacement for an accepted prompt, one line of up to 500 characters.',
        },
        snapshot,
      },
      ['tabId', 'accept'],
    ),
  },
  {
    name: 'evaluate',
    description:
      "Run JavaScript in a page's own world, as its scripts run, strict content security policies included. The value of its last expression, or of the promise it gives, comes back as JSON, its first 50,000 characters: return plain data, not DOM nodes or functions. Waits up to 30 s for it, and for what else the code sets off only with snapshot. " +
      'Needs a permission only the user can turn on (about:addons > Agent Bridge > Permissions); without it the error says so.',
    inputSchema: schema(
      {
        tabId: { type: 'integer', description: 'Tab id, from list_tabs or open_tab (or give ref)' },
        ref: {
          type: 'string',
          description: 'Run in the frame this element is in, in its tab (a ref from a snapshot)',
        },
        expression: { type: 'string', description: "The code; its last expression's value is returned" },
        snapshot,
      },
      ['expression'],
    ),
  },
  {
    name: 'network_requests',
    description:
      "List the requests a tab made, oldest first, from the browser's own record: method, status, type, timing, address and redirects, one line each. " +
      "Capture runs while the add-on is on. Each tab keeps up to 500 recent requests (about 4 MiB) until closed or unloaded. To see what requests send and get back, call once with bodies: true, make them, and call again. WebSocket messages aren't kept. A request that ended a moment ago may not show yet.",
    inputSchema: schema(
      {
        tabId: {
          type: 'integer',
          description:
            "Tab id, from list_tabs or open_tab; -1 for requests tied to no tab, such as a service worker's",
        },
        urlPattern: {
          type: 'string',
          description: 'Only requests whose address matches this regular expression (ignoring case)',
        },
        failedOnly: { type: 'boolean', description: 'Only requests that failed or got status 400 and up' },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 500,
          description:
            'Show the newest this many matching requests (default 50, or 10 with headers or bodies)',
        },
        clear: {
          type: 'boolean',
          description: "Forget the tab's finished requests after this result (default false)",
        },
        headers: {
          type: 'boolean',
          description:
            'Add every request and response header, values whole, cookies and tokens included (default false)',
        },
        bodies: {
          type: 'boolean',
          description:
            "Add what requests sent and what came back, from the first call with this on: of documents, frames, fetches and XHR, as far as it is text, up to 1 MiB each, passwords included. The tab's responses then pass through the add-on until 15 minutes after the last call with it, and meanwhile scripts aren't told if one breaks off or is damaged in its first MiB. false ends that",
        },
        maxChars: {
          type: 'integer',
          minimum: 1,
          maximum: 1_000_000,
          description: 'With bodies: show up to this many characters of each (default 2000)',
        },
      },
      ['tabId'],
    ),
  },
  {
    name: 'browser_api',
    description:
      'Call a Firefox extension API or list a namespace. For example, tabs.query with args [{}] lists tabs. Returns JSON for method results. Event listeners are unavailable.',
    inputSchema: schema(
      {
        method: {
          type: 'string',
          description:
            'A path under browser, such as cookies.getAll, or navigator.clipboard.readText or writeText; a namespace such as tabs lists what it holds ("" lists every namespace)',
        },
        args: {
          type: 'array',
          items: {},
          description: "The method's arguments, in order, as JSON values (default none)",
        },
        maxChars: {
          type: 'integer',
          minimum: 1000,
          maximum: 1000000,
          description: 'Cut the result at this many characters (default 30000)',
        },
      },
      ['method'],
    ),
  },
]
