import { ERRORS } from './protocol.js'

const windowTypes = ['normal', 'popup']
const agentsKey = 'agentsWindow'
const priorWindowKey = 'windowBeforeMinimize'
const LOAD_TIMEOUT_MS = 20_000
const invalid = (message) => Object.assign(Error(message), { code: ERRORS.INVALID_REQUEST })

export async function isAgentsWindow(windowId, api = browser) {
  return (await api.sessions.getWindowValue(windowId, agentsKey).catch(() => undefined)) === true
}

export async function findAgentsWindow(api = browser) {
  for (const win of await api.windows.getAll({ windowTypes: ['normal'] })) {
    if (await isAgentsWindow(win.id, api)) return win
  }
  return null
}

// Most recent first. Subscribe synchronously so focus changes during storage
// reads take precedence over both the saved order and the startup snapshot.
export function createFocusTracker(api = browser) {
  const { windows, storage } = api
  let focusOrder = []
  let restoring = true
  const changes = []
  function apply(id, focused) {
    focusOrder = focusOrder.filter((other) => other !== id)
    if (focused) focusOrder.unshift(id)
  }
  function change(id, focused) {
    if (id === windows.WINDOW_ID_NONE) return
    if (restoring) {
      changes.push([id, focused])
      return
    }
    apply(id, focused)
    storage.session.set({ focusOrder }).catch(console.error)
  }
  windows.onFocusChanged.addListener((id) => change(id, true))
  windows.onRemoved.addListener((id) => change(id, false))

  const ready = (async () => {
    const saved = await storage.session.get('focusOrder').catch(() => ({}))
    const open = await windows.getAll({ windowTypes })
    const ids = open.map((w) => w.id)
    const focused = open.find((w) => w.focused)
    // A full add-on reload can clear session storage while leaving the
    // minimized window last focused. Its window marker outlives that reload.
    let prior
    if (!saved.focusOrder && focused?.state === 'minimized') {
      prior = await api.sessions.getWindowValue(focused.id, priorWindowKey).catch(() => undefined)
    }
    focusOrder = [...new Set([focused?.id, prior, ...(saved.focusOrder ?? []), ...ids])].filter((id) =>
      ids.includes(id),
    )
    for (const [id, focused] of changes.splice(0)) apply(id, focused)
    restoring = false
    await storage.session.set({ focusOrder }).catch(console.error)
  })()

  async function currentTab() {
    await ready
    const open = await windows.getAll({ windowTypes, populate: true })
    // Firefox may report a newly created minimized window as last focused.
    // Its selected tab counts only if the user has no other browser window.
    const candidates = open.filter((w) => w.tabs?.some((t) => t.active))
    let fallback = null
    for (const id of new Set([...focusOrder, ...candidates.map((w) => w.id)])) {
      const win = candidates.find((w) => w.id === id)
      if (!win) continue
      const tab = win.tabs.find((t) => t.active)
      if (win.state !== 'minimized' || !(await isAgentsWindow(id, api))) return tab
      fallback = tab
    }
    return fallback
  }
  return { ready, currentTab, currentTabId: async () => (await currentTab())?.id ?? null }
}

export function parseAddress(url) {
  try {
    return new URL(url)
  } catch {
    throw invalid(`"${url}" isn't a full address. Include the scheme, such as https://example.com/.`)
  }
}

export function errorPage(url) {
  if (!/^about:(\w*error|blocked)\?/.test(url)) return null
  const q = new URL(url).searchParams
  return {
    failed: q.get('u'),
    error:
      [q.get('e'), q.get('d')]
        .map((s) => s?.trim())
        .filter(Boolean)
        .join(': ') || url,
  }
}

export function createTabCommands(browser, { waitForDialog = (_id, task) => task } = {}) {
  const { currentTabId, currentTab } = createFocusTracker(browser)
  // Serialize discovery and creation only. Page loads may proceed in parallel.
  let creating = Promise.resolve()

  // Whether the user is on a tab now: they may switch tabs while an agent works.
  async function userOn(tabId) {
    const current = await currentTabId()
    if (current === tabId) return 'is on this tab now'
    return current === null ? "isn't on a browser tab now" : `is on tab ${current} now, not this one`
  }

  async function describe(tab, outcome) {
    return {
      tabId: tab.id,
      windowId: tab.windowId,
      url: tab.url,
      title: tab.title,
      ...outcome,
      ...(tab.incognito ? { private: true } : {}),
      user: await userOn(tab.id),
    }
  }

  // Each tab's top document as its commit gave it (address and id), and
  // Firefox's error if it is an error page, which only this records. An earlier
  // error page's late event counts only if its failed address is this one's.
  const documents = new Map()
  browser.webNavigation.onCommitted.addListener(
    (d) => d.frameId === 0 && documents.set(d.tabId, { url: d.url, id: d.documentId }),
  )
  browser.webNavigation.onDOMContentLoaded.addListener((d) => {
    const page = d.frameId === 0 && errorPage(d.url)
    const doc = page && documents.get(d.tabId)
    if (doc && doc.url === page.failed) doc.error = page.error
  })
  browser.tabs.onRemoved.addListener((id) => documents.delete(id))
  const errorOf = (tabId) => documents.get(tabId)?.error
  // A document completes with the address it committed with (whatever its
  // script did to the address since); a download completes with the
  // document's id but its own address.
  const isLatest = (d) => documents.get(d.tabId)?.id === d.documentId && documents.get(d.tabId)?.url === d.url
  const shown = (tabId) => (errorOf(tabId) ? { loaded: false, error: errorOf(tabId) } : { loaded: true })

  const NO_PAGE = {
    loaded: false,
    note: 'Firefox showed no new page for this address: it may have started a download, or the server sent nothing to show.',
  }
  // How long a tab must be quiet after a load stops before it is looked at:
  // Firefox restarts a load it moves to another process within milliseconds.
  const SETTLE_MS = 500

  // Runs start() (which creates or updates a tab and returns it), waits for the
  // tab's top frame to settle and describes the document it ends on, whoever
  // put it there. When a document finishes (loads, or is an error page) or a
  // load stops, the tab is looked at: still loading, the call waits on; if not,
  // the result is that document, or no new page if none finished. gate: the
  // address navigate's own navigation starts with; events before it are from
  // an earlier navigation. A new tab has none, so open_tab passes no gate.
  function load(gate, start) {
    return new Promise((resolve, reject) => {
      let tabId = null
      let over = false
      let open = !gate // this call's navigation has begun
      let doc = false // a document came in since then
      let done = false // the latest document has loaded, or is an error page
      let newer = false // a navigation began since the latest document came in
      let seen = 0 // events that take over, so check() knows if one came meanwhile
      let quiet = null // timer for wait()
      const early = [] // events from before the tab's id is known
      const removed = new Set()
      const top = (handle) => (d) => {
        if (tabId === null) early.push([handle, d])
        else if (!over && d.tabId === tabId && d.frameId === 0 && (open || (open = d.url === gate))) handle(d)
      }
      // An event that takes over while the tab is looked at decides what follows.
      // Each leaves something pending that ends the call: a navigation that will
      // commit or stop, a document that will finish, a check or a wait.
      const takeOver = () => {
        seen++
        clearTimeout(quiet)
      }
      const check = async () => {
        const at = seen
        const loading = (await browser.tabs.get(tabId).catch(() => null))?.status === 'loading'
        if (over || at !== seen) return
        if (loading) return wait()
        finish(done ? shown(tabId) : { ...NO_PAGE, ...(errorOf(tabId) ? { error: errorOf(tabId) } : {}) })
      }
      const wait = () => {
        clearTimeout(quiet)
        quiet = setTimeout(check, SETTLE_MS)
      }
      // A document finished. If a newer navigation has begun, which the tab's
      // status doesn't show until it commits, the call follows that instead.
      const finished = () => {
        takeOver()
        done = true
        if (!newer) check()
      }
      const stopped = () => {
        takeOver()
        newer = false
        wait()
      }
      const events = {
        onBeforeNavigate: top(() => {
          takeOver()
          newer = true
        }),
        onCommitted: top(() => {
          takeOver()
          doc = true
          done = newer = false
        }),
        onDOMContentLoaded: top(() => doc && errorOf(tabId) && finished()),
        onCompleted: top((d) => (doc && isLatest(d) ? finished() : stopped())),
        onErrorOccurred: top(stopped),
        // A #fragment change on the document the tab shows, which may still be
        // loading: its completion, or the check, ends the call.
        onReferenceFragmentUpdated: top(() => !doc && ((doc = true), finished())),
      }
      const onRemoved = (id) => {
        if (tabId === null) return removed.add(id)
        if (id !== tabId || over) return
        cleanup()
        reject(new Error(`tab ${id} was closed while it loaded`))
      }
      const timer = setTimeout(async () => {
        if (tabId === null) {
          cleanup()
          reject(
            Object.assign(Error('No tab returned within 20 seconds. The command may have taken effect.'), {
              code: ERRORS.TIMEOUT,
            }),
          )
          return
        }
        const loading = (await browser.tabs.get(tabId).catch(() => null))?.status === 'loading'
        finish(
          loading
            ? { loaded: false, note: `still loading after ${LOAD_TIMEOUT_MS / 1000} s` }
            : done
              ? shown(tabId)
              : { loaded: false, note: 'No page completion observed within 20 s' },
        )
      }, LOAD_TIMEOUT_MS)
      function cleanup() {
        over = true
        clearTimeout(timer)
        clearTimeout(quiet)
        for (const [name, fn] of Object.entries(events)) browser.webNavigation[name].removeListener(fn)
        browser.tabs.onRemoved.removeListener(onRemoved)
      }
      async function finish(outcome) {
        if (over) return
        cleanup()
        try {
          resolve(await describe(await browser.tabs.get(tabId), outcome))
        } catch (e) {
          reject(e)
        }
      }
      for (const [name, fn] of Object.entries(events)) browser.webNavigation[name].addListener(fn)
      browser.tabs.onRemoved.addListener(onRemoved)
      Promise.resolve()
        .then(start)
        .then(
          (tab) => {
            tabId = tab.id
            if (removed.has(tabId)) return onRemoved(tabId)
            for (const [handle, d] of early.splice(0)) top(handle)(d)
          },
          (e) => {
            cleanup()
            reject(e)
          },
        )
    })
  }

  const TABS_LIMIT = 50 // the tabs list_tabs shows unless limit says otherwise
  const MAX_TABS = 1000 // the largest limit
  const line = (t, current) => {
    const marks = [
      t.id === current && 'current',
      t.incognito && 'private',
      t.discarded && 'discarded',
      t.status === 'loading' && 'loading',
    ].filter(Boolean)
    return `${t.id} w${t.windowId} ${t.url} ${JSON.stringify(t.title ?? '')}${marks.length ? ` [${marks.join(', ')}]` : ''}`
  }

  return {
    currentTabId,
    userOn,
    load,
    // The current tab first, then the most recently used: at most limit of
    // them (of those matching query, with one).
    async list_tabs({ query, limit, windowId }) {
      const [current, tabs, agents] = await Promise.all([
        currentTabId(),
        browser.tabs.query(windowId === undefined ? {} : { windowId }),
        findAgentsWindow(browser),
      ])
      const q = typeof query === 'string' && query ? query.toLowerCase() : null
      const max = Number.isInteger(limit) && limit >= 1 ? Math.min(limit, MAX_TABS) : TABS_LIMIT
      const matched = (
        q
          ? tabs.filter(
              (t) => (t.url ?? '').toLowerCase().includes(q) || (t.title ?? '').toLowerCase().includes(q),
            )
          : tabs
      ).sort((a, b) => (b.id === current) - (a.id === current) || (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0))
      const shown = matched.slice(0, max)
      const left =
        shown.length < matched.length
          ? ` Showing ${shown.length}: ${matched.length - shown.length} more are left out; pass ${q ? 'a narrower query' : 'query'} or a larger limit (up to ${MAX_TABS}) to find them.`
          : ''
      return [
        current === null
          ? 'No current tab: no normal or popup window has a selected tab the add-on can see.'
          : `Current tab: ${current} (the selected tab of the window the user used last).`,
        ...(agents
          ? [
              `The agents' window is w${agents.id}${agents.state === 'minimized' ? ', minimized' : `, not minimized (${agents.state})`}.`,
            ]
          : []),
        (q
          ? `${matched.length} of ${tabs.length} tabs match ${JSON.stringify(query)}.`
          : `${tabs.length} tab${tabs.length === 1 ? '' : 's'}.`) + left,
        'Each line: tab id, window id, address, title, then marks; the current tab first, then the most recently used.',
        ...shown.map((t) => line(t, current)),
      ].join('\n')
    },

    async open_tab({ url, active = false, windowId, agentsWindow = false }, wanted = () => {}) {
      parseAddress(url)
      if (!agentsWindow) {
        return load(null, () => {
          wanted()
          return browser.tabs.create({ url, active, ...(windowId !== undefined && { windowId }) })
        })
      }
      if (windowId !== undefined) throw invalid('agentsWindow and windowId cannot be used together')
      let made
      const result = await load(null, () => {
        const start = creating.then(async () => {
          const win = await findAgentsWindow(browser)
          wanted()
          made = !win
          if (win) return browser.tabs.create({ url, active, windowId: win.id })
          const prior = await currentTab()
          wanted()
          const fresh = await browser.windows.create({ url, type: 'normal', state: 'minimized' })
          await browser.sessions.setWindowValue(fresh.id, agentsKey, true)
          if (prior) await browser.sessions.setWindowValue(fresh.id, priorWindowKey, prior.windowId)
          // Zen can sync other tabs into the new window.
          return fresh.tabs.find((tab) => tab.active) ?? fresh.tabs[0]
        })
        creating = start.catch(() => {})
        return start
      })
      const where = `Opened in the agents' window (w${result.windowId})`
      return {
        ...result,
        agentsWindow: made
          ? where + ', created minimized. Creation can briefly take keyboard focus.'
          : where + ', which was already open.',
      }
    },

    async navigate({ tabId, url }, wanted = () => {}) {
      const target = parseAddress(url)
      const tab = await browser.tabs.get(tabId)
      const now = URL.parse(tab.url)
      // A repeat fragment scrolls without emitting a navigation event.
      const sameSpot =
        now &&
        target.href.includes('#') &&
        target.hash === now.hash &&
        target.href.split('#')[0] === now.href.split('#')[0]
      const update = () => {
        wanted()
        return browser.tabs.update(tabId, { url })
      }
      if (sameSpot && tab.status === 'complete' && !tab.discarded) {
        await waitForDialog(tabId, update())
        let after = await browser.tabs.get(tabId)
        // A bare # can appear in the address just after the update resolves.
        for (let i = 0; i < 10 && after.url !== target.href; i++) {
          await new Promise((resolve) => setTimeout(resolve, 100))
          after = await browser.tabs.get(tabId)
        }
        return describe(after, shown(tabId))
      }
      return waitForDialog(tabId, load(target.href, update))
    },

    async close_tab({ tabId }) {
      await waitForDialog(tabId, browser.tabs.remove(tabId))
      const gone = !(await browser.tabs.get(tabId).catch(() => null))
      const current = await currentTabId()
      return { tabId, gone, user: current === null ? "isn't on a browser tab now" : `is on tab ${current} now` }
    },
  }
}
