export const INSTRUCTIONS = `These are the user's real Zen tabs. Use list_tabs to find tab and window ids.
Open tabs in the background unless asked to show them. Check loaded, the final URL and the user's current tab before continuing.
Use snapshot for text and element refs, including frames. Use interactive or ref to narrow it, diff to compare, and screenshot for pixels. A ref carries its tab. Take a new snapshot after STALE_REF.`

const schema = (properties, required = []) => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
})
const tabId = { type: 'integer', description: 'Tab id from list_tabs or open_tab' }
const windowId = { type: 'integer', description: 'Window id from list_tabs' }
const url = { type: 'string', description: 'Full address including the scheme' }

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
    description: 'Open a new tab and wait up to 20 seconds for a page. Returns the tab id and load outcome.',
    inputSchema: schema(
      {
        url,
        active: { type: 'boolean', default: false, description: 'Select the tab in its window' },
        windowId,
        agentsWindow: {
          type: 'boolean',
          description: "Use the agents' window, created minimized if needed. Omit windowId.",
        },
      },
      ['url'],
    ),
  },
  {
    name: 'navigate',
    description: 'Load an address in a tab and wait up to 20 seconds for the page.',
    inputSchema: schema({ tabId, url }, ['tabId', 'url']),
  },
  {
    name: 'close_tab',
    description: 'Close a tab and report whether it is gone and which tab is current.',
    inputSchema: schema({ tabId }, ['tabId']),
  },
  {
    name: 'snapshot',
    description:
      "Read a page as a text outline, frames included: one line per element with its role, name, ref, value, link address and states, and the page's text.",
    inputSchema: schema({
      tabId: optionalTab,
      interactive: { type: 'boolean', description: 'Only what can be acted on, and headings' },
      ref: {
        type: 'string',
        description: 'Show only the part of the page inside this element (a ref from an earlier snapshot)',
      },
      diff: {
        type: 'boolean',
        description:
          'Show only the lines added (+) and gone (-) since the last snapshot of this tab with the same options',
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
]
