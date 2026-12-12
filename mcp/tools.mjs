export const INSTRUCTIONS = `These are the user's real Zen tabs. Use list_tabs to find tab and window ids.
Open tabs in the background unless asked to show them. Check loaded, the final URL and the user's current tab before continuing.`

const schema = (properties, required = []) => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
})
const tabId = { type: 'integer', description: 'Tab id from list_tabs or open_tab' }
const windowId = { type: 'integer', description: 'Window id from list_tabs' }
const url = { type: 'string', description: 'Full address including the scheme' }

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
]
