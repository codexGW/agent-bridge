import { ERRORS } from './protocol.js'
import { sleep } from './desktop.js'
import { lastAnswer } from './network.js'

// Waiting for what an action sets off. A page changes its DOM, asks its server, waits for
// a timer or a frame, or gives way to another page, each in its own time. So a wait ends
// once all has been calm for a moment: no change seen, and no answer awaited. If the page
// has asked for no timer or frame since the action, nothing more is due then. If it has,
// more may come: the page's own half second and next frame are waited out, unless a
// selected tab shows something new already. In any other tab, Firefox holds timers and
// frames to about one a second, so what is due there takes that long.
const CALM_MS = 150
const HALF_MS = 500 // the longest a result waits to tell what followed, once something has
const LONG_MS = 3_000 // the longest a page is waited for once it has been parsed, or in a watch
export const SETTLE_MS = 10_000 // the longest a page is waited for in all

export function createFollow(browser, pages, { pageOf }, dialogs) {
  // Follows a tab from just before an action on. wantsPage: its page is read after the
  // action, so the action's result needn't wait for a new one.
  return function follow(tabId, { since = Date.now(), wantsPage = false } = {}) {
    let seen // what the browser showed of the action in the tab
    let shown // when it last did
    let listeners = []
    let recs = null // the receivers asked: the action's document's and the tab's top one's
    let started // when the step that is watched began
    let done = null // ...and when it was done
    let before = null // what the page said as that began: a promise
    let first = null // ...and as the action's first step did
    let resting = null // when the page's half second last began
    let held = false // whether the tab's timers and frames are held back
    let loading = since // when the tab was last seen loading

    // How the page is getting on.
    async function pulse(args = {}) {
      recs ??= [await pages.topReceiver(tabId)]
      const all = await Promise.all(recs.map((rec) => pages.ask(rec, 'pulse', args)))
      const sum = (key) => all.reduce((n, s) => n + s[key], 0)
      return {
        changes: sum('changes'),
        asked: sum('asked'),
        quiet: Math.min(...all.map((s) => s.quiet)),
        rested: all.every((s) => s.rested),
        newRoot: all.some((s) => s.newRoot) || (all.some((s) => s.newRoot === null) ? null : false),
      }
    }
    // Begins its own half second. A tab that isn't selected gets frames only once it is
    // warmed up, and one in a minimized window may get none for long.
    async function rest() {
      const { active, windowId } = await browser.tabs.get(tabId)
      const { state } = await browser.windows.get(windowId)
      held = !active || state === 'minimized'
      if (held) browser.tabs.warmup(tabId).catch(() => {})
      resting = Date.now()
      return pulse({ rest: true, frame: state !== 'minimized' })
    }
    const askedMore = (s) => !first || s.asked > first.asked
    // Whether the tab is still on its way to a page it left for since then. Its status
    // flips for a moment as that comes in. It may also come to nothing, as for a download:
    // then the page is the one it was.
    async function coming(then) {
      const { left, parsed } = pageOf(tabId)
      if (left < then || parsed) return false
      if ((await browser.tabs.get(tabId)).status === 'loading') loading = Date.now()
      return Date.now() - Math.max(left, loading) < CALM_MS
    }
    // Until the page may have been calm for long enough, looking at the browser meanwhile.
    const pause = (calm) => sleep(calm < CALM_MS ? Math.min(25, CALM_MS - calm) : 25)

    function stop() {
      for (const [event, fn] of listeners.splice(0)) event.removeListener(fn)
    }
    // windows: also every browser window that opens (a link clicked with Shift opens one,
    // and its tab names no opener).
    function listen(windows = false) {
      stop()
      seen = { navigated: false, addressChanged: false, closed: false, newTabs: [], newWindows: [] }
      shown = -Infinity
      const saw = (does) => (x) => does(x) && (shown = Date.now())
      const top = (key) => saw((d) => d.tabId === tabId && d.frameId === 0 && (seen[key] = true))
      listeners = [
        [browser.webNavigation.onBeforeNavigate, top('navigated')],
        [browser.webNavigation.onHistoryStateUpdated, top('addressChanged')],
        [browser.webNavigation.onReferenceFragmentUpdated, top('addressChanged')],
        [browser.tabs.onCreated, saw((t) => t.openerTabId === tabId && seen.newTabs.push(t.id))],
        [browser.tabs.onRemoved, saw((id) => id === tabId && (seen.closed = true))],
        ...(windows ? [[browser.windows.onCreated, saw((w) => seen.newWindows.push(w.id))]] : []),
      ]
      for (const [event, fn] of listeners) event.addListener(fn)
    }

    async function settled(look, signal) {
      await before
      done ??= Date.now()
      const end = since + SETTLE_MS
      let current = null // when the tab left for the page it shows, if that is a new one
      let s = null // what the page last said
      let rested = false // whether it had had its time by then
      let looked = { changes: first?.changes ?? 0 } // when it was last looked at, and its changes by then
      let failed = 0
      const early = (fresh) => {
        looked = { changes: s.changes, at: Date.now() }
        return look({ early: true, fresh })
      }
      // How long it has been calm. A look counts too, as an endless animation always has
      // something new.
      const calmSince = (at) => Math.min(s.quiet, Date.now() - Math.max(at, looked.at ?? 0))
      for (;;) {
        signal.throwIfAborted()
        const { left, parsed } = pageOf(tabId)
        let calm = 0
        let found
        try {
          if (left >= since && parsed) {
            if (current !== left) ((current = left), (recs = null))
            s = await pulse()
            const now = Date.now()
            const answer = Math.max(parsed, lastAnswer(tabId, left, { own: true }))
            if (now - answer >= HALF_MS) return await look({})
            if (now - parsed >= LONG_MS) return await look({ late: true })
            calm = calmSince(answer)
            if (calm >= CALM_MS) found = await early(true)
          } else if (!(await coming(since)) && lastAnswer(tabId, since) <= Date.now()) {
            const answer = lastAnswer(tabId, since)
            const more = resting === null || answer > resting
            // A page that keeps asking its server gets no further half second in the end.
            s = await (more && Date.now() < since + SETTLE_MS / 2 ? rest() : pulse())
            // A request from its last timer may be told of a moment later.
            if (s.rested && rested) return await look({ late: more })
            rested = s.rested
            calm = calmSince(Math.max(done, answer))
            if (calm >= CALM_MS && !askedMore(s)) return await look({})
            // Not before it has done something with the last answer.
            const news = s.changes !== looked.changes && s.quiet <= Date.now() - answer + 5
            if (calm >= CALM_MS && !held && news) found = await early(false)
          }
          if (found === undefined && Date.now() >= end) return await look({ late: true })
        } catch (e) {
          // It went away, or changed as it was read, say. A busy page is asked once more.
          if ((e.code && e.code !== ERRORS.PAGE_TIMEOUT) || ++failed > 4 || Date.now() >= end) throw e
          recs = null
        }
        if (found !== undefined) return found
        await pause(calm)
      }
    }

    return {
      since,
      wantsPage,
      listen,
      stop,
      // What happens from now on is the step's. The page is told at once, so a step sent
      // next finds it watched.
      start(of = null, { windows = false } = {}) {
        listen(windows)
        recs = of
        started = Date.now()
        before = pulse({ fresh: true }).then(
          (s) => ((first ??= s), s),
          () => null,
        )
        return before
      },
      // The step is done: what it sets off comes from now on. Gives what was seen by now.
      stepped: () => ((done = Date.now()), seen),
      // What the browser and the page showed of the step, once that has calmed down, or if
      // nothing is seen of it, once nothing is due. That takes in what a held timer starts,
      // such as a dialog or a navigation. domChanged is null if that can't be told, and
      // undefined if the page couldn't be asked.
      async watched() {
        done = Date.now()
        const start = await before
        let lost = start ? null : {} // why the page can't be asked
        let s = null
        let changed = false
        let over = false
        const ask = async (asking) => {
          if (!lost) s = await asking().catch((e) => ((lost = e), null))
          changed ||= !!s && s.changes > start.changes
        }
        async function watch() {
          await ask(rest)
          while (!over) {
            const { left, parsed } = pageOf(tabId)
            if (seen.closed || (left >= started && parsed)) return
            const now = Date.now()
            const some = changed || shown > -Infinity
            if (now - done >= (some || !s ? HALF_MS : LONG_MS) || (!some && s?.rested)) return
            const last = Math.max(done, shown, lastAnswer(tabId, started))
            const calm = Math.min(s?.quiet ?? Infinity, now - last)
            // What it opened is waited for, to tell what that shows.
            const opening = seen.newWindows.length || seen.newTabs.some((id) => !pageOf(id).parsed)
            const more = opening || (await coming(started).catch(() => false))
            if (calm >= CALM_MS && !more && (some || (s && !askedMore(s)))) return
            await pause(calm)
            await ask(pulse)
          }
        }
        // A dialog ends it: the page may answer meanwhile, but its timers stand still.
        await dialogs.whileWaiting(tabId, watch()).catch((e) => {
          if (e.code !== ERRORS.DIALOG_OPEN) throw e
          lost = e
        })
        over = true
        if (!changed) await ask(() => pulse({ end: true }))
        return { ...seen, domChanged: changed || (lost ? undefined : s.newRoot), ms: Date.now() - started }
      },
      // Has the page read by look once it is done with what the action set off, or as it is
      // when it has had its time (late: true). early: it may not be done, so look gives
      // nothing unless the page has something to show, or for the page the action was on
      // (fresh: false), something new. A dialog ends that, as it holds the page up.
      async page(look, signal) {
        const over = new AbortController()
        const until = AbortSignal.any([signal, over.signal])
        const read = settled((how) => look({ ...how, signal: until }), until)
        return dialogs.whileWaiting(tabId, read).finally(() => over.abort())
      },
    }
  }
}
