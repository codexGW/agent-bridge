import { ERRORS } from './protocol.js'
import { sleep } from './desktop.js'
import { lastAnswer } from './network.js'

// Waiting for what an action sets off. A page changes its DOM, asks its server, waits for
// a timer or a frame, or gives way to another page, each in its own time. So a wait ends
// once all has been calm for a moment: no change seen, no answer awaited, and nothing due
// that the page asked for. When its timers end can't be told, so for half a second of the
// page's own time, one may be due. In a tab that isn't selected that takes longer, as
// Firefox holds timers and frames there to about one a second.
const CALM_MS = 150
const HALF_MS = 500 // the longest a watch goes on, or a new page is waited for after an answer
const LONG_MS = 3_000 // ...while something is due, and while that page still asks its server
export const SETTLE_MS = 10_000 // the longest a page is waited for in all
const READ_MS = 1_000 // what is left of a call's time to read it then
const STEP_MS = 1_500 // by then a page in a background tab had a step, and hardly two
// Add-ons that ask pages for timers of their own, which aren't waited for, and what a page is
// told of them as.
const OTHERS = {
  blocker: 'uBlock0@raymondhill.net', // uBlock Origin
  vault: '{446900e4-71c2-419f-a6a7-df9c091e268b}', // Bitwarden
}

export function createFollow(browser, pages, { pageOf, went, drawn, downloads }, dialogs) {
  const on = {} // which of those are
  async function look() {
    for (const [name, id] of Object.entries(OTHERS))
      on[name] = !!(await browser.management.get(id).catch(() => null))?.enabled
  }
  for (const event of ['onInstalled', 'onUninstalled', 'onEnabled', 'onDisabled'])
    browser.management[event].addListener(look)
  look()

  // Follows a tab from just before an action on. look: reads its page after the action,
  // which is over only once that is done. done: when what is waited for began, if that is
  // no action. signal, deadline: the call's, which has a minute if it came with none.
  return function follow(
    tabId,
    { signal, deadline = Date.now() + 60_000, look, since = Date.now(), done } = {},
  ) {
    let seen // what the browser showed of the action in the tab, from when on
    let shown // when it last did
    let gone // the tabs that closed meanwhile
    let listeners = []
    let recs = null // the receivers asked: the action's document's and the tab's top one's
    let acted = null // ...those of the page the step is on, while they answer
    let changed = false // whether that page's DOM did since the step began
    let started // when the first step that is watched did
    let there = since // ...and when the tab was last known to show the page that it is on
    let before = null // the page is told of a step: a promise
    let resting = -Infinity // when the page's half second last began
    let rests = 0 // how often it has, for the action and for answers
    let further = false // whether it had another one, as it was midway
    let was = { due: false, rested: 0 } // what the page last said
    let loading = since // when the tab was last seen loading
    let current = null // when the tab left for the page it shows, if that is a new one
    let looked = -Infinity // when the page was last read
    let page // what look gave of it
    let unread // why the page couldn't be read after a step, unless a dialog kept it
    let end // when it has had its time
    let failed = 0

    // How the page is getting on. due: something it asked for may be. rested: when the last
    // half second that is over began. Either tells so only at the second look, as a request
    // or navigation from its last timer may be told of a moment later. midway: in a background
    // tab, it is between two steps.
    async function pulse(args = {}) {
      const asked = (recs ??= [await pages.topReceiver(tabId)])
      // It may be at work on an answer, with nothing to show for that yet.
      const early = lastAnswer(tabId, since) >= since && Date.now() - done < STEP_MS
      const told = { ...args, ...on, early }
      const all = await Promise.all(asked.map((rec) => pages.ask(rec, 'pulse', told)))
      if (asked === acted) changed ||= all.some((s) => s.changed)
      const last = was
      was = { due: all.some((s) => s.due), rested: Math.min(...all.map((s) => s.rested)) }
      return {
        quiet: Math.min(...all.map((s) => s.quiet)),
        due: was.due || last.due,
        rested: Math.min(was.rested, last.rested),
        midway: all.some((s) => s.midway),
        newRoot: all.some((s) => s.newRoot) || (all.some((s) => s.newRoot === null) ? null : false),
      }
    }
    // Begins its half second. more: another one, as it is midway.
    async function rest(more = false) {
      const frame = await drawn(tabId)
      resting = Date.now()
      if (more) further = true
      else rests++
      return pulse({ rest: resting, frame })
    }
    // Asks it again. An answer that came since its half second began gets it a new one. A page
    // that keeps asking its server gets no more of those in the end.
    function renew(answer) {
      const answered = answer <= Date.now() && answer > resting
      return answered && (rests < 2 || Date.now() < done + SETTLE_MS / 2) ? rest() : pulse()
    }
    // The same of the page the step is on: null from when it can't be asked.
    const ask = (asking) => asking().catch(() => (acted = null))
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
      seen = { from: Date.now(), addressChanged: false, closed: false, newTabs: [], newWindows: [] }
      shown = -Infinity
      gone = new Set()
      const saw = (does) => (x) => does(x) && (shown = Date.now())
      const inPlace = saw((d) => d.tabId === tabId && d.frameId === 0 && (seen.addressChanged = true))
      listeners = [
        [browser.webNavigation.onHistoryStateUpdated, inPlace],
        [browser.webNavigation.onReferenceFragmentUpdated, inPlace],
        [browser.tabs.onCreated, saw((t) => t.openerTabId === tabId && seen.newTabs.push(t.id))],
        [browser.tabs.onRemoved, saw((id) => gone.add(id) && id === tabId && (seen.closed = true))],
        ...(windows ? [[browser.windows.onCreated, saw((w) => seen.newWindows.push(w.id))]] : []),
      ]
      for (const [event, fn] of listeners) event.addListener(fn)
    }

    const sofar = () => ({ ...seen, downloads: downloads.since(seen.from) })

    // Until the step is over, or for half a second: the page's own if something is due,
    // which takes in what a held timer starts, such as a dialog.
    async function watch(until) {
      let s = acted && (await ask(rest))
      const first = resting
      for (;;) {
        until.throwIfAborted()
        const { left, parsed } = pageOf(tabId)
        if (seen.closed || (left >= there && parsed)) return
        const now = Date.now()
        // A page that the tab is leaving has nothing more to do.
        const due = s?.due && s.rested < first && left < there
        if (now - done >= (due ? LONG_MS : HALF_MS)) return
        const begun = downloads.since(started)
        const last = Math.max(done, shown, lastAnswer(tabId, started), ...begun.map((d) => d.at))
        // A page that can't be asked may be up to something, unless the tab has left it.
        const quiet = s ? s.quiet : left >= there ? Infinity : 0
        const calm = Math.min(quiet, now - last)
        // What it opened or downloads is waited for, to tell what came of that.
        const opening =
          seen.newWindows.length ||
          seen.newTabs.some((id) => !gone.has(id) && !pageOf(id).parsed) ||
          begun.some((d) => !d.over)
        if (calm >= CALM_MS && !due && !opening && !(await coming(there).catch(() => false))) return
        await pause(calm)
        // Where the page is read next, what an answer sets off is waited for from now on.
        if (s) s = await ask(() => (look ? renew(lastAnswer(tabId, since)) : pulse()))
      }
    }

    // Until the tab's page, whichever that is by now, is done or has had its time (late:
    // true). fresh: it is a new one, which may have nothing to show yet.
    async function settled(until) {
      done ??= Date.now()
      end = Math.min(done + SETTLE_MS, deadline - READ_MS)
      for (;;) {
        until.throwIfAborted()
        let calm = 0
        try {
          const { left, parsed } = pageOf(tabId)
          if (left >= since && parsed) {
            if (current !== left) ((current = left), (recs = null))
            const s = await pulse()
            const now = Date.now()
            const answer = Math.max(parsed, lastAnswer(tabId, left, { own: true }))
            if (now - answer >= HALF_MS) return {}
            if (now - parsed >= LONG_MS) return { late: true }
            calm = Math.min(s.quiet, now - Math.max(answer, looked))
            if (calm >= CALM_MS) return { fresh: true }
          } else if (!(await coming(since))) {
            const answer = Math.max(done, lastAnswer(tabId, since))
            const awaited = answer > Date.now()
            const s = await renew(answer)
            const now = Date.now()
            calm = Math.min(s.quiet, now - Math.max(answer, looked))
            if (calm >= CALM_MS && !s.due) return {}
            // A busy page in a background tab may get to only one of its timers a second.
            const rested = s.rested >= resting
            if (!awaited && (rested || now - resting >= LONG_MS)) {
              const more = answer > resting // which came too late for a half second of its own
              if (s.midway && rested && !further) await rest(true)
              else if (calm >= CALM_MS || !more) return { late: more || s.midway || !rested }
            }
          }
        } catch (e) {
          if (!again(e)) throw e
        }
        if (Date.now() >= end) return { late: true }
        await pause(calm)
      }
    }
    // Whether to go on after that failed. The page went away, say, or changed as it was
    // read. A busy one is asked once more.
    function again(e) {
      recs = null
      return (!e.code || e.code === ERRORS.PAGE_TIMEOUT) && ++failed <= 4 && Date.now() < end
    }
    // Has the page read by look, once it is done or has had its time (late: true). Of a new
    // page (fresh: true), look gives nothing while there is nothing to show.
    async function read(until) {
      for (;;) {
        const how = await settled(until)
        looked = Date.now()
        try {
          page = await look({ ...how, signal: until })
          if (page !== undefined) return page
        } catch (e) {
          if (!again(e)) throw e
        }
      }
    }
    // Waits, but not once the call is cancelled or out of time, nor while a dialog holds the
    // page up: it may answer meanwhile, but its timers stand still.
    async function waiting(wait) {
      signal.throwIfAborted()
      const over = new AbortController()
      const time = AbortSignal.timeout(Math.max(0, deadline - Date.now()))
      const until = AbortSignal.any([signal, time, over.signal])
      const ended = new Promise((_, reject) =>
        until.addEventListener('abort', () => reject(Error('the call had no time left for it'))),
      )
      return dialogs.whileWaiting(tabId, Promise.race([wait(until), ended])).finally(() => over.abort())
    }

    return {
      since,
      wantsPage: !!look,
      page: () => page,
      // turn: runs that in its turn, if it has none yet. anew: what the page asked for before
      // isn't waited for, unless it is a new one.
      read({ turn = (run) => run(), anew = false } = {}) {
        if (unread) return Promise.reject(unread)
        async function begin(until) {
          if (anew) {
            const { left } = pageOf(tabId)
            since = left >= since ? left : Infinity
            await pulse({ fresh: true }).catch(() => (recs = null))
          }
          return read(until)
        }
        return waiting((until) => turn(() => begin(until)))
      },
      within: waiting,
      listen,
      stop,
      seen: sofar,
      // What happens from now on is told as the step's. What an earlier one left due still
      // is. The page hears of it at once, so a step sent next finds it watched. recs: whom
      // to ask of it, if that is known. there: when the tab was last known to show it.
      start({ recs: of = null, there: at = Date.now() } = {}, { windows = false } = {}) {
        listen(windows)
        recs = of
        const goesOn = started !== undefined
        if (!goesOn) ((started = Date.now()), (there = at))
        before = pulse({ fresh: true, goesOn }).then(
          () => (acted = recs),
          () => null,
        )
        return before
      },
      // The step is done. Gives what the browser and the page showed of it once it is over,
      // and the page has been read if that is wanted. Before that is waited for, release is
      // called: it takes no turn at the keyboard. domChanged is null if that can't be told,
      // and undefined if the page couldn't be asked.
      async watched(release = () => {}) {
        done = Date.now()
        const wait = async (until) => {
          await before
          await watch(until)
          await release()
          if (look && !seen.closed) await read(until)
        }
        await ask(() =>
          waiting(wait).catch((e) => {
            if (!e.found) unread = e
            throw e
          }),
        )
        const same = !changed && acted && recs === acted
        const told = same && (await ask(() => waiting(() => pulse({ end: true }))))
        const domChanged = changed || (told || {}).newRoot
        const { navigated, noPage } = await went(tabId, there).catch(() => ({ navigated: true }))
        return { ...sofar(), navigated, noPage, domChanged, ms: Date.now() - started }
      },
    }
  }
}
