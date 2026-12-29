import { ERRORS } from './protocol.js'
import { createDownloads } from './downloads.js'

const windowTypes = ['normal', 'popup']
const agentsKey = 'agentsWindow'
const priorWindowKey = 'windowBeforeMinimize'
const LOAD_TIMEOUT_MS = 20_000
const invalid = (message) => Object.assign(Error(message), { code: ERRORS.INVALID_REQUEST })

// Why an address may give no page, and no download that is known of.
export const NOTHING =
  'the server may have sent nothing to show, or Firefox may be asking what to do with a file'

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
    // Even after it has been shown, the agents' window counts only when
    // the user has no other browser window with a selected tab.
    const candidates = open.filter((w) => w.tabs?.some((t) => t.active))
    let fallback = null
    for (const id of new Set([...focusOrder, ...candidates.map((w) => w.id)])) {
      const win = candidates.find((w) => w.id === id)
      if (!win) continue
      const tab = win.tabs.find((t) => t.active)
      if (!(await isAgentsWindow(id, api))) return tab
      fallback = tab
    }
    return fallback
  }
  return { ready, currentTab, currentTabId: async () => (await currentTab())?.id ?? null }
}

// on: the address of the tab it is for, whose snapshots show links from there (/path,
// #part).
export function parseAddress(url, on) {
  try {
    return on && /^(#|\/(?!\/))/.test(url) ? new URL(url, on) : new URL(url)
  } catch {
    throw invalid(`"${url}" isn't a full address. Include the scheme, such as https://example.com/.`)
  }
}

// What Firefox's error page says went wrong, by its address. null for another page.
export function errorPage(url) {
  if (!/^about:(\w*error|blocked)\?/.test(url)) return null
  const q = new URL(url).searchParams
  const said = [q.get('e'), q.get('d')].map((s) => s?.trim()).filter(Boolean)
  return said.join(': ') || url
}

export function createTabCommands(browser, { waitForDialog = (_id, task) => task } = {}) {
  const { currentTabId, currentTab } = createFocusTracker(browser)
  const downloads = createDownloads(browser)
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

  // Each tab's top document as its commit gave it (address, id and when), when that
  // was parsed, and Firefox's error if it is an error page, which only this records.
  const documents = new Map()
  // When each tab last began to leave for another page, for which address, and whether a load
  // has ended in it since.
  const leaving = new Map()
  // The document an event is about, unless another has come since.
  const latest = (d) => {
    const doc = d.frameId === 0 && documents.get(d.tabId)
    return doc?.id === d.documentId ? doc : null
  }
  browser.webNavigation.onBeforeNavigate.addListener(
    (d) => d.frameId === 0 && leaving.set(d.tabId, { at: d.timeStamp, url: d.url, over: false }),
  )
  browser.webNavigation.onCommitted.addListener(
    (d) => d.frameId === 0 && documents.set(d.tabId, { url: d.url, id: d.documentId, since: d.timeStamp }),
  )
  browser.webNavigation.onDOMContentLoaded.addListener((d) => {
    const doc = latest(d)
    if (doc) Object.assign(doc, { parsed: d.timeStamp, error: errorPage(d.url) })
  })
  // A document completes with the address it committed with (whatever its
  // script did to the address since); a download completes with the
  // document's id but its own address.
  const isLatest = (d) => latest(d)?.url === d.url
  const ended = (d) => d.frameId === 0 && leaving.has(d.tabId) && (leaving.get(d.tabId).over = true)
  browser.webNavigation.onErrorOccurred.addListener(ended)
  browser.webNavigation.onCompleted.addListener((d) => {
    ended(d)
    // One from the back/forward cache isn't parsed again.
    if (isLatest(d)) documents.get(d.tabId).parsed ??= d.timeStamp
  })
  browser.tabs.onRemoved.addListener((id) => (documents.delete(id), leaving.delete(id)))
  // When the tab last began to leave for another page (some error pages come without
  // that), and when that page was parsed, if it has been.
  const pageOf = (tabId) => {
    const doc = documents.get(tabId)
    const left = leaving.get(tabId)?.at ?? -Infinity
    return doc?.since >= left ? { left: doc.since, parsed: doc.parsed } : { left }
  }
  // What came of it if a tab left since then. navigated: it shows another page, or is on its way
  // to one. noPage: the address that gave none, as for a download, so it stays where it was.
  // A load may also end as Firefox moves it to another process: the tab goes on loading then.
  async function went(tabId, since) {
    const { at, url, over } = leaving.get(tabId) ?? {}
    if (documents.get(tabId)?.since >= since) return { navigated: true }
    if (!(at >= since)) return { navigated: false }
    const stays = over && (await browser.tabs.get(tabId)).status !== 'loading'
    return stays ? { navigated: false, noPage: url } : { navigated: true }
  }
  // Whether a tab's page may get frames. In a minimized window it gets none, or hardly any.
  // Elsewhere one that isn't selected does once it is warmed up, as here, for some seconds.
  async function drawn(tabId) {
    const { active, windowId } = await browser.tabs.get(tabId)
    const { state } = await browser.windows.get(windowId)
    if (!active) browser.tabs.warmup(tabId).catch(() => {})
    return state !== 'minimized'
  }
  const errorOf = (tabId) => documents.get(tabId)?.error
  const shown = (tabId) => (errorOf(tabId) ? { loaded: false, error: errorOf(tabId) } : { loaded: true })

  // How long a tab must be quiet before it is looked at, after a load stops (Firefox
  // restarts one it moves to another process within milliseconds) or its page was
  // parsed (a script may send the tab on at once).
  const SETTLE_MS = 250

  // Runs start() (which creates or updates a tab and returns it), waits for the
  // tab's top frame to settle and describes the document it ends on, whoever
  // put it there. When a document finishes (loads, or is an error page), has been
  // parsed or a load stops, the tab is looked at: if it is still loading a document
  // that hasn't been parsed, the call waits on; if not, the result is that document,
  // or no new page if none came. Pictures and frames can take long, so those still
  // coming are only told. gate: the address navigate's own navigation starts with;
  // events before it are from an earlier navigation. A new tab has none, so open_tab
  // passes no gate. soon: the caller itself waits for a parsed page to settle. stays:
  // the document that is there is the one meant.
  function load(gate, start, { soon = false, stays = false } = {}) {
    return new Promise((resolve, reject) => {
      const began = Date.now()
      let tabId = null
      let over = false
      let open = !gate || stays // this call's navigation has begun
      let doc = stays // a document came in since then
      let done = false // the latest document has loaded, or is an error page
      let parsed = false // ...or has at least been parsed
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
        if (loading && !parsed) return wait()
        if (done || parsed) return finish({ ...shown(tabId), ...(loading && { loading }) })
        finish({ ...shown(tabId), loaded: false }, { noPage: true })
      }
      const wait = (ms = SETTLE_MS) => {
        clearTimeout(quiet)
        quiet = setTimeout(check, ms)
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
          done = parsed = newer = false
        }),
        onDOMContentLoaded: top((d) => {
          if (!doc || !latest(d)) return
          if (errorOf(tabId)) return finished()
          takeOver()
          parsed = true
          if (!newer) wait(soon ? 0 : SETTLE_MS)
        }),
        onCompleted: top((d) => (doc && isLatest(d) ? finished() : stopped())),
        onErrorOccurred: top(stopped),
        // A #fragment change on the document the tab shows, which may still be
        // loading: if it isn't parsed yet, that ends the call.
        onReferenceFragmentUpdated: top(() => {
          if (doc) return
          doc = true
          parsed = !!pageOf(tabId).parsed
          finished()
        }),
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
      async function finish(outcome, { noPage = false } = {}) {
        if (over) return
        cleanup()
        try {
          const files = await downloads.named(downloads.since(began))
          const why = files.downloads ? ', but began a download' : `: ${NOTHING}`
          const note = noPage && { note: `Firefox showed no new page for this address${why}.` }
          resolve(await describe(await browser.tabs.get(tabId), { ...outcome, ...note, ...files }))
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
    pageOf,
    went,
    downloads,
    drawn,
    shown,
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

    async open_tab({ url, active = false, windowId, agentsWindow = false, snapshot }, wanted = () => {}) {
      parseAddress(url)
      const soon = !!snapshot
      if (!agentsWindow) {
        const start = () => {
          wanted()
          return browser.tabs.create({ url, active, ...(windowId !== undefined && { windowId }) })
        }
        return load(null, start, { soon })
      }
      if (windowId !== undefined) throw invalid('agentsWindow and windowId cannot be used together')
      let made
      const start = () => {
        const opening = creating.then(async () => {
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
        creating = opening.catch(() => {})
        return opening
      }
      const result = await load(null, start, { soon })
      const where = `Opened in the agents' window (w${result.windowId})`
      return {
        ...result,
        agentsWindow: made
          ? where + ', created minimized. Creation can briefly take keyboard focus.'
          : where + ', which was already open.',
      }
    },

    async navigate({ tabId, url, snapshot }, wanted = () => {}) {
      const tab = await browser.tabs.get(tabId)
      const target = parseAddress(url, tab.url)
      const now = URL.parse(tab.url)
      // A repeat fragment scrolls without emitting a navigation event.
      const sameSpot =
        now &&
        target.href.includes('#') &&
        target.hash === now.hash &&
        target.href.split('#')[0] === now.href.split('#')[0]
      const update = () => {
        wanted()
        return browser.tabs.update(tabId, { url: target.href })
      }
      const loading = tab.status === 'loading'
      if (sameSpot && !tab.discarded && (!loading || pageOf(tabId).parsed)) {
        await waitForDialog(tabId, update())
        let after = await browser.tabs.get(tabId)
        // A bare # can appear in the address just after the update resolves.
        for (let i = 0; i < 40 && after.url !== target.href; i++) {
          await new Promise((resolve) => setTimeout(resolve, 25))
          after = await browser.tabs.get(tabId)
        }
        return describe(after, { ...shown(tabId), ...(after.status === 'loading' && { loading: true }) })
      }
      const stays = sameSpot && loading
      return waitForDialog(tabId, load(target.href, update, { soon: !!snapshot, stays }))
    },

    async close_tab({ tabId }) {
      await waitForDialog(tabId, browser.tabs.remove(tabId))
      const gone = !(await browser.tabs.get(tabId).catch(() => null))
      const current = await currentTabId()
      return { tabId, gone, user: current === null ? "isn't on a browser tab now" : `is on tab ${current} now` }
    },
  }
}
