import { ERRORS } from './protocol.js'
import { PAGE_MS, stale } from './pages.js'
import { dialogs as defaultDialogs } from './dialogs.js'

const failure = (message, code) => Object.assign(new Error(message), code ? { code } : {})
const reason = (e) => String(e?.message || e).slice(0, 300)
// Validate socket calls as well as MCP calls before any step.
const invalid = (message) => failure(message, ERRORS.INVALID_REQUEST)
const BUTTONS = ['left', 'middle', 'right']
const MODIFIERS = ['Alt', 'Control', 'Meta', 'Shift']
export function gestureOf({ button, modifiers, count }) {
  const given = (v) => v !== undefined && v !== null
  if (given(button) && !BUTTONS.includes(button))
    throw invalid(`button must be "left", "middle" or "right". Nothing was done.`)
  if (given(modifiers) && !(Array.isArray(modifiers) && modifiers.every((k) => MODIFIERS.includes(k))))
    throw invalid(`modifiers must be a list of "Alt", "Control", "Meta" and "Shift". Nothing was done.`)
  if (given(count) && count !== 1 && count !== 2) throw invalid('count must be 1 or 2. Nothing was done.')
  if (count === 2 && given(button) && button !== 'left')
    throw invalid('count 2 goes with the left button only. Nothing was done.')
  // A modifier named twice is held once. given: any of the three was given,
  // so the result reports what such a call reports.
  return {
    button: button ?? 'left',
    modifiers: MODIFIERS.filter((k) => modifiers?.includes(k)),
    count: count ?? 1,
    given: given(button) || given(modifiers) || given(count),
  }
}

// Exactly what an editable area should read after typing: with clear, the
// text itself; without, the earlier text with the typed text put in one
// place, over whatever was selected there (nothing, at a caret). That is,
// after = A + text + B where before = A + (the selection) + B: A within the
// prefix they share, B within the suffix, found with one search. Texts are
// compared as rendered, a line break as one, however many the editor's
// paragraphs give it.
const asRendered = (s) =>
  s
    .replace(/\u00a0/g, ' ')
    .replace(/\r\n?/g, '\n')
    .replace(/\n+/g, '\n')
    .replace(/^\n+|\n+$/g, '')
// And exactly what typing replaced: the area's stored text (its text
// nodes', where markup line breaks don't show) after typing must be what it
// was, with the typed text in place of what was selected when the text went
// in (at the caret, nothing), line breaks left out of both.
// (Zero-width spaces, which some editors keep in empty lines, don't count.)
const [NBSP, ZWSP, BOM] = [0xa0, 0x200b, 0xfeff].map((c) => String.fromCharCode(c))
const flat = (s) =>
  s
    .split(NBSP)
    .join(' ')
    .split(ZWSP)
    .join('')
    .split(BOM)
    .join('')
    .replace(/[\r\n]/g, '')
export function replacedExactly(before, after, text) {
  if (!before || typeof after !== 'string') return false
  return (
    flat(after) ===
    flat(before.stored.slice(0, before.start)) + flat(text) + flat(before.stored.slice(before.end))
  )
}
export function editableMatches(before, after, text, clear) {
  ;[before, after, text] = [before, after, text].map(asRendered)
  if (clear !== false) return after === text
  const t = text.length
  if (after.length < t || after.length - t > before.length) return false
  let p = 0
  while (p < before.length && p < after.length && before[p] === after[p]) p++
  let s = 0
  while (
    s < before.length &&
    s < after.length &&
    before[before.length - 1 - s] === after[after.length - 1 - s]
  )
    s++
  const lo = Math.max(0, after.length - t - s)
  const hi = Math.min(p, after.length - t)
  if (lo > hi) return false
  const i = after.indexOf(text, lo)
  return i >= 0 && i <= hi
}

// ---------- upload_file ----------
// An add-on can't hand the browser a file's path, so the native host reads
// each file, in chunks (a message from it is at most 1 MB), and the page
// builds each File from its bytes, with its name, type (from its extension)
// and modification time, and puts them on the file input (DataTransfer).
// input and change follow, as a picked file would fire them.
const KB = (n) =>
  n < 1024
    ? `${n} bytes`
    : n < 1024 * 1024
      ? `${(n / 1024).toFixed(1)} KB`
      : `${(n / 1024 / 1024).toFixed(1)} MB`

// Reserve the last three seconds for sending the files and checking the input.
async function readFromDisk(path, askHost, deadline) {
  let bytes = null
  let first = null
  let offset = 0
  for (;;) {
    if (Number.isFinite(deadline) && Date.now() > deadline - 3000) {
      throw failure(
        `reading the files took longer than one call allows (${KB(offset)} of ${path} read so far), so nothing was uploaded`,
      )
    }
    let c
    try {
      c = await askHost('readFile', { path, offset })
    } catch (e) {
      throw failure(`${e.message}; nothing was uploaded`, e.code)
    }
    if (Number.isFinite(deadline) && Date.now() >= deadline)
      throw failure('the upload deadline passed while reading the file; nothing was uploaded', ERRORS.EXPIRED)
    if (first && (c.size !== first.size || c.mtimeMs !== first.mtimeMs))
      throw failure(`${path} changed while it was read; nothing was uploaded`)
    first ??= c
    try {
      bytes ??= new Uint8Array(first.size)
    } catch {
      throw failure(
        `${path} (${KB(first.size)}) is more than Firefox can hold in memory; nothing was uploaded`,
      )
    }
    const chunk = Uint8Array.fromBase64(String(c.data ?? ''))
    if (offset + chunk.length > bytes.length)
      throw failure(`${path} changed while it was read; nothing was uploaded`)
    bytes.set(chunk, offset)
    offset += chunk.length
    if (c.eof) break
    if (!chunk.length) throw failure(`${path} couldn't be read to its end; nothing was uploaded`)
  }
  if (offset !== first.size) throw failure(`${path} changed while it was read; nothing was uploaded`)
  return {
    name: String(first.name),
    type: String(first.type ?? ''),
    lastModified: Number.isFinite(first.mtimeMs) ? first.mtimeMs : Date.now(),
    bytes,
  }
}

export function createActions(browser, pages, { userOn }, dialogs = defaultDialogs) {
  const { framesOf, targetOf, ask, noAccess } = pages
  // ---------- acting on pages ----------
  // An action resolves its ref (its document must be the one its frame shows
  // now, else STALE_REF), asks the page whether the element can take the
  // action (a plain refusal if not, before anything happens), sends its steps
  // one message each (receiver/actions.js STEPS), then reports what was done, what was
  // observed, whether the page reads back what was asked for, and whether the
  // user is on the tab. Every event is synthetic: isTrusted is false.
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  const VERB = { click: 'click', type: 'type into', select: 'select in', check: 'check', upload: 'upload to' }

  // What a page that stopped answering is known to wait on: its own dialog, or
  // one that may be over it (it fits another tab too).
  const waitingOn = (e) =>
    e.found.sure
      ? 'the page opened a dialog, which it is waiting on'
      : "the page stopped answering, and a dialog that may be over it is open (it fits another tab too, so whose it is can't be told)"

  // One action on a ref's element: its receiver, what the page's check said,
  // and reads and steps that say truthfully how far the action got when the
  // page stops answering, goes away or loses the element.
  async function begin(tool, ref, action, args = {}) {
    const { b, rec } = await targetOf(ref)
    const ran = [] // steps the page answered
    const sofar = () =>
      ran.length ? `after its ${ran.join(', ')} step${ran.length > 1 ? 's' : ''}` : 'before any step ran'
    const a = {
      b,
      rec,
      ran,
      tabId: b.tabId,
      // A check: changes nothing.
      async read(op, more) {
        let v
        try {
          v = await ask(rec, op, more)
        } catch (e) {
          if (e.gone)
            throw ran.length
              ? failure(
                  `the page went away during the ${tool}, ${sofar()} (it navigated, reloaded or closed); the steps that ran may have had their effect. Take a new snapshot.`,
                )
              : stale(ref, 'its page went away')
          if (e.found)
            throw Object.assign(e, {
              done: ran.length
                ? `the ${tool} stopped ${sofar()}: ${waitingOn(e)}, so it went no further; the steps that ran may have had their effect`
                : `nothing: ${waitingOn(e)}, so the ${tool} wasn't started`,
            })
          if (e.code !== ERRORS.PAGE_TIMEOUT) throw e
          if (!ran.length)
            throw failure(
              `the page didn't answer within ${PAGE_MS / 1000} s: ${e.busy}. Nothing was done; try again later.`,
              ERRORS.PAGE_TIMEOUT,
            )
          throw failure(
            `the page stopped answering during the ${tool}, ${sofar()}: ${e.busy}. The steps that ran may have had their effect: take a snapshot once the page answers, and don't repeat the ${tool} blindly.`,
            ERRORS.PAGE_TIMEOUT,
          )
        }
        if (v?.stale)
          throw ran.length
            ? failure(
                `${ref}'s element left the page during the ${tool}, ${sofar()}; the steps that ran may have had their effect. Take a new snapshot.`,
              )
            : stale(ref, 'its element left the page; nothing was done')
        return v
      },
      // A step: one thing that runs page code.
      async step(name, more = {}) {
        let v
        try {
          v = await ask(rec, 'step', { name, id: b.localId, ...more })
        } catch (e) {
          const before = ran.length ? ` (after ${ran.join(', ')})` : ''
          if (e.gone)
            throw Object.assign(
              failure(
                `the page went away during the ${tool}, while its ${name} step ran${before} (it navigated, reloaded or closed); the ${tool} may have taken effect. Take a new snapshot.`,
              ),
              { pageGone: true },
            )
          if (e.found)
            throw Object.assign(e, {
              done: `the ${tool}'s ${name} step was sent${before}, and ${waitingOn(e)}: the ${tool} went no further, and what the step did may only show once the dialog is answered`,
            })
          if (e.code !== ERRORS.PAGE_TIMEOUT) throw e
          throw failure(
            `the page stopped answering during the ${tool}: its ${name} step was sent${before} and no answer came within ${PAGE_MS / 1000} s: ${e.busy}. The ${tool} may have taken effect: take a snapshot once the page answers, and don't repeat it blindly.`,
            ERRORS.PAGE_TIMEOUT,
          )
        }
        if (v?.stale)
          throw ran.length
            ? failure(
                `${ref}'s element left the page during the ${tool}, ${sofar()}, so its ${name} step didn't run; the ${tool} may have had part of its effect. Take a new snapshot.`,
              )
            : stale(ref, 'its element left the page; nothing was done')
        ran.push(name)
        return v ?? {}
      },
      // A step the page turned down ({ refused }): what had happened by then.
      turnedDown(why, nothing) {
        return failure(
          `${why}; ${ran.length > 1 ? `the ${tool} stopped after its ${ran.slice(0, -1).join(', ')} step${ran.length > 2 ? 's' : ''}, and ${nothing}` : nothing}.`,
        )
      },
    }
    const pre = await a.read('preflight', { id: b.localId, action, ...args })
    if (pre.refuse) throw failure(`can't ${VERB[action]} ${ref}: ${pre.refuse}. Nothing was done.`)
    a.pre = pre
    return a
  }

  // What the browser shows of a tab after an action happened in it:
  // navigations, address changes in place, tabs it opened, its closing; with
  // windows, also every browser window that opened (a link clicked with Shift
  // opens one, and its tab names no opener).
  function watchTab(tabId, { windows = false } = {}) {
    const w = { navigated: false, addressChanged: false, closed: false, newTabs: [], newWindows: [] }
    const on = [
      ...(windows ? [[browser.windows.onCreated, (win) => w.newWindows.push(win.id)]] : []),
      [
        browser.webNavigation.onBeforeNavigate,
        (d) => d.tabId === tabId && d.frameId === 0 && (w.navigated = true),
      ],
      [
        browser.webNavigation.onHistoryStateUpdated,
        (d) => d.tabId === tabId && d.frameId === 0 && (w.addressChanged = true),
      ],
      [
        browser.webNavigation.onReferenceFragmentUpdated,
        (d) => d.tabId === tabId && d.frameId === 0 && (w.addressChanged = true),
      ],
      [browser.tabs.onCreated, (t) => t.openerTabId === tabId && w.newTabs.push(t.id)],
      [browser.tabs.onRemoved, (id) => id === tabId && (w.closed = true)],
    ]
    for (const [event, fn] of on) event.addListener(fn)
    w.stop = () => {
      for (const [event, fn] of on) event.removeListener(fn)
    }
    return w
  }

  const describeTabs = (ids) =>
    Promise.all(
      ids.map((id) =>
        browser.tabs.get(id).then(
          (t) => ({
            tabId: t.id,
            url: t.url,
            title: t.title,
            ...(t.status === 'loading' ? { loading: true } : {}),
          }),
          () => ({ tabId: id, closed: true }),
        ),
      ),
    )

  // Watching what a step causes, started just before it: the tab's events,
  // and the page's DOM changing (read-only, for half a second from the start,
  // so what the step itself changed counts). observed() waits that out.
  // Firefox holds a background tab's timers to a second or more, so the half
  // second is timed here, where timers aren't held back. If something has
  // been seen by then, the page is told to finish. If nothing has, its own
  // timer ends the watch: in a background tab that is about a second, by when
  // the page's own held timers have run, so what it starts from one (a dialog,
  // a navigation) is still in the result.
  const WATCH_MS = 500
  let watches = 0
  function startWatching(a, { windows = false } = {}) {
    const watch = watchTab(a.tabId, { windows })
    const t0 = Date.now()
    const id = ++watches
    let domChanged = "unknown (the page went away or didn't answer)"
    const settled = ask(a.rec, 'settle', { ms: WATCH_MS, watch: id }).then(
      (s) =>
        (domChanged =
          typeof s?.domChanged === 'boolean'
            ? s.domChanged
            : 'unknown (the page has more shadow roots than could be watched, and nothing was seen to change)'),
      () => {},
    )
    const finish = setTimeout(() => {
      const seen =
        watch.navigated ||
        watch.addressChanged ||
        watch.closed ||
        watch.newTabs.length > 0 ||
        watch.newWindows.length > 0
      browser.tabs
        .sendMessage(
          a.rec.tabId,
          { op: 'settleNow', args: { watch: id, ifChanged: !seen } },
          { frameId: a.rec.frameId, documentId: a.rec.documentId },
        )
        .catch(() => {})
    }, WATCH_MS)
    return {
      stop: () => (clearTimeout(finish), watch.stop()),
      async observed() {
        await Promise.all([settled, sleep(WATCH_MS - (Date.now() - t0))])
        await sleep(100)
        watch.stop()
        // The tabs of the windows that opened, those already in newTabs aside.
        const inNew = []
        for (const windowId of watch.newWindows)
          for (const t of await browser.tabs.query({ windowId }).catch(() => []))
            if (!watch.newTabs.includes(t.id)) inNew.push(t.id)
        return {
          navigated: watch.navigated,
          ...(watch.addressChanged ? { addressChanged: true } : {}),
          newTabs: await describeTabs(watch.newTabs),
          ...(windows ? { newWindowTabs: await describeTabs(inNew) } : {}),
          closed: watch.closed,
          domChanged,
        }
      },
    }
  }

  // The result's tail: where the tab is now, and where the user is.
  async function where(tabId) {
    const tab = await browser.tabs.get(tabId).catch(() => null)
    return {
      ...(tab
        ? { url: tab.url, title: tab.title, ...(tab.status === 'loading' ? { loading: true } : {}) }
        : { closed: true }),
      user: await userOn(tabId),
    }
  }

  const CLICK_NOTE = "A click's effect can't be confirmed from here: check the page before relying on it."
  // The facts the click sequence reports about how the page took it.
  const clickFacts = (pc) => ({
    ...(pc.pressCancelled
      ? {
          pressCancelled:
            'the page cancelled the press (pointerdown or mousedown), as it may to handle the press itself',
        }
      : {}),
    ...(pc.clickSkipped ? { clickSkipped: pc.clickSkipped } : {}),
    ...(pc.clickedElsewhere ? { clickedElsewhere: pc.clickedElsewhere } : {}),
  })

  // The click sequence and what followed it; a page that went away as the
  // click ran (it navigated or closed) still gets its observations.
  async function clickAndWatch(a, force, gesture = {}, windows = false) {
    const watch = startWatching(a, { windows })
    let pc
    try {
      pc = await a.step('pointerClick', { force, ...gesture })
    } catch (e) {
      if (!e.pageGone) {
        watch.stop()
        throw e
      }
      pc = { gone: true }
    }
    return { pc, observed: await watch.observed() }
  }

  // What a synthetic right click's contextmenu came to.
  const CONTEXT_MENU = {
    cancelled: 'the page cancelled contextmenu: it probably showed a menu of its own',
    'not cancelled':
      "the page didn't cancel contextmenu; a synthetic right click can't open the browser's own menu",
    shift: "no contextmenu was sent: with Shift held, the browser doesn't send it to the page",
    blocked: 'no contextmenu was sent: what was at the point was a disabled form control, which gets none',
  }
  const contextMenuOf = (pc) => ({
    contextMenu: pc.gone
      ? 'not known: the page went away before it said how the click went'
      : CONTEXT_MENU[pc.contextMenu],
  })

  // " with Control and Shift held (...)", or nothing.
  const heldOf = (g) =>
    g.modifiers.length ? ` with ${g.modifiers.join(' and ')} held (flags on its events; no key was sent)` : ''
  const AFTER_PRESS = {
    left: 'then a click',
    middle: 'then an auxclick',
    right: 'with contextmenu after the press, then an auxclick',
  }

  async function click({ ref, force = false, real = false, button, modifiers, count }) {
    const g = gestureOf({ button, modifiers, count })
    if (real === true) throw invalid('Real clicks arrive in Milestone 4. Nothing was done.')
    const a = await begin('click', ref, 'click', { force: force === true })
    await a.step('scroll')
    if (!force) {
      const hit = await a.read('hitCheck', { id: a.b.localId })
      if (!hit.ok)
        throw failure(
          `${ref} wasn't clicked: ${hit.why ?? "it couldn't be checked"}. It was scrolled into view first; force: true clicks it anyway, with the events sent to the element itself.`,
        )
    }
    if (g.count === 2) return doubleClick(a, ref, force === true, g)
    const events = { button: g.button, modifiers: g.modifiers }
    const { pc, observed } = await clickAndWatch(a, force === true, events, g.given)
    const after =
      g.button === 'right' && g.modifiers.includes('Shift') ? 'then an auxclick' : AFTER_PRESS[g.button]
    return {
      tabId: a.tabId,
      done: `${g.button === 'left' ? 'clicked' : `${g.button}-clicked`} ${ref}${heldOf(g)}: synthetic pointer and mouse events at its centre, ${after}${force ? ', all sent to the element itself (force)' : ''}${pc.gone ? '; the page went away before it said how they went' : ''}`,
      verified: false,
      note: CLICK_NOTE,
      ...clickFacts(pc),
      ...(g.button === 'right' ? contextMenuOf(pc) : {}),
      observed,
      ...(await where(a.tabId)),
    }
  }

  // What stops a double click after its first click, using what
  // the browser shows, not asking the page. Started before the first click;
  // why() is null, or which of these was seen: a navigation began in the tab,
  // in the ref's frame or in a frame around it; the tab closed; any tab
  // opened, whichever tab it names as its opener (one opened with noopener,
  // or as a window of its own, names none, and a second press would open
  // another); the address of the tab, the ref's frame or a frame around it
  // changed in place (a #fragment link scrolls the page and a route change
  // redraws it, either of which puts something else at the point); the ref's
  // document is no longer the one its frame shows.
  async function secondClickGuard(a, ref) {
    // The ref's frame and the frames around it: a navigation of any of them
    // replaces the ref's page.
    const { byId } = await framesOf(a.tabId)
    const around = new Set()
    for (let f = byId.get(a.b.frameId), i = 0; f && i < 100; f = byId.get(f.parentFrameId), i++)
      around.add(f.frameId)
    let navigated = null // the first of those frames seen to start a navigation
    let closed = false
    let addressChanged = false
    const opened = []
    // Firefox reports every pushState and replaceState, also one that leaves
    // the address as it was (a page that writes its selection there on each
    // click): only an address that is another one counts.
    const inPlace = (d) =>
      d.tabId === a.tabId &&
      around.has(d.frameId) &&
      d.url !== byId.get(d.frameId)?.url &&
      (addressChanged = true)
    const on = [
      [
        browser.webNavigation.onBeforeNavigate,
        (d) => d.tabId === a.tabId && around.has(d.frameId) && (navigated ??= d.frameId),
      ],
      [browser.webNavigation.onHistoryStateUpdated, inPlace],
      [browser.webNavigation.onReferenceFragmentUpdated, inPlace],
      [browser.tabs.onCreated, (t) => opened.push(t.id)],
      [browser.tabs.onRemoved, (id) => id === a.tabId && (closed = true)],
    ]
    for (const [event, fn] of on) event.addListener(fn)
    return {
      async why() {
        // The frames first: what the listeners have seen is read after the wait for them.
        const frames = await framesOf(a.tabId).catch(() => null)
        if (closed) return 'the tab closed'
        if (navigated !== null)
          return `a navigation of ${navigated === 0 ? 'the tab' : navigated === a.b.frameId ? "the ref's frame" : "a frame around the ref's"} began`
        if (opened.length) return `tab ${opened.join(' and tab ')} opened since the first click began`
        if (addressChanged)
          return 'the address changed in place after the first click (a #fragment or a route change), so what is at the point may have changed'
        if (!frames) return "the tab's pages couldn't be listed"
        if (frames.byId.get(a.b.frameId)?.documentId !== a.b.documentId)
          return `${ref}'s document is no longer the one its frame shows`
        return null
      },
      stop() {
        for (const [event, fn] of on) event.removeListener(fn)
      },
    }
  }

  // A double click: the click, then, once the add-on has seen that the first
  // didn't replace the page (looking at what the browser shows, not asking the
  // page), the second at the same point with detail 2 and the dblclick. The
  // second goes to whatever is at the point by then, as a mouse's would.
  const DOUBLE_GAP_MS = 50
  async function doubleClick(a, ref, force, g) {
    const events = { button: g.button, modifiers: g.modifiers }
    const guard = await secondClickGuard(a, ref)
    const watch = startWatching(a, { windows: true })
    let watch2 = null // the second click's own half second
    let first
    let second = null
    let stopped = null
    try {
      try {
        first = await a.step('pointerClick', { force, ...events })
      } catch (e) {
        if (!e.pageGone) throw e
        first = { gone: true }
      }
      if (!first.gone) {
        await sleep(DOUBLE_GAP_MS)
        stopped = await guard.why()
      }
      if (!first.gone && !stopped) {
        watch2 = startWatching(a)
        try {
          second = await a.step('pointerClick', { force, ...events, second: true, point: first.point })
        } catch (e) {
          if (!e.pageGone) throw e
          second = { gone: true }
        }
        if (second.elementGone)
          ((stopped = `${ref}'s element left the page after the first click, and with force every event goes to the element itself`),
            (second = null))
      }
    } catch (e) {
      watch.stop()
      watch2?.stop()
      throw e
    } finally {
      guard.stop()
    }
    // The first watch saw the tab the whole time; the second adds what the
    // DOM did in its own half second, which the first's may have ended before.
    const late = watch2 ? (await watch2.observed()).domChanged : null
    const observed = await watch.observed()
    if (watch2 && observed.domChanged !== true && (late === true || observed.domChanged === false))
      observed.domChanged = late
    const how = `synthetic pointer and mouse events at its centre${force ? ', all sent to the element itself (force)' : ''}`
    // Where each click went, by the facts each sequence reports.
    const onRef = (pc) => !pc.gone && !pc.clickSkipped && !pc.clickedElsewhere
    const went = (pc, which) => {
      const facts = which === 'first' ? '' : ' in secondClick'
      if (pc.gone) return `the page went away during the ${which}, before it said how its events went`
      if (pc.clickSkipped) return `the ${which} click wasn't sent (see clickSkipped${facts})`
      return pc.clickedElsewhere
        ? `the ${which} click went to something else (see clickedElsewhere${facts})`
        : `the ${which} click went to ${ref}`
    }
    const asked = `asked for a double click on ${ref}${heldOf(g)}`
    const tail = { verified: false, note: CLICK_NOTE, ...clickFacts(first) }
    const whereNow = await where(a.tabId)
    if (!second) {
      return {
        tabId: a.tabId,
        done: `${asked}; sent one press and release of the two, ${how}: ${went(first, 'first')}. The second wasn't sent${stopped ? `: ${stopped}` : ''}`,
        ...tail,
        observed,
        ...whereNow,
      }
    }
    const both = onRef(first) && onRef(second) && second.dblclick === true
    const dbl = second.gone
      ? ''
      : second.dblclick
        ? onRef(second)
          ? `; the dblclick went to ${ref}`
          : '; the dblclick went where the second click went'
        : '; no dblclick was sent'
    const secondFacts = clickFacts(second)
    return {
      tabId: a.tabId,
      done: both
        ? `double-clicked ${ref}${heldOf(g)}: ${how}, two clicks then a dblclick`
        : `${asked}; sent two presses and releases, ${how}: ${went(first, 'first')}; ${went(second, 'second')}${dbl}`,
      ...tail,
      ...(Object.keys(secondFacts).length ? { secondClick: secondFacts } : {}),
      ...(second.dblclick === false && !second.clickSkipped
        ? {
            dblclickSkipped:
              'the page removed or disabled the clicked element during the second click, so no dblclick was sent',
          }
        : {}),
      observed,
      ...whereNow,
    }
  }

  async function type({ ref, text, clear = true, submit = false }) {
    text = String(text ?? '')
    const a = await begin('type', ref, 'type', { text, clear })
    const id = a.b.localId
    const how = clear === false ? 'inserted at the caret' : 'replacing what it held'
    let verified
    let extra = {}
    if (a.pre.kind === 'editable') {
      // A content-editable area or an editor built on one: the browser's own
      // editing command, so the editor gets the beforeinput and input it handles.
      const prior = await a.read('readState', { id })
      await a.step('focus')
      const sel = await a.step('selectContents', { clear })
      if (sel.refused) throw a.turnedDown(sel.refused, 'nothing was typed')
      const ins = await a.step('insertText', { text })
      if (ins.refused) throw a.turnedDown(ins.refused, 'nothing was typed')
      const after = await a.read('readState', { id })
      // Verified only if the command ran and the whole text read back is
      // exactly what it should be.
      const readable = (s) => s?.editable && !s.textCut && typeof s.text === 'string'
      verified =
        ins.applied === true &&
        readable(after) &&
        (clear !== false || readable(prior)) &&
        editableMatches(prior?.text ?? '', after.text, text, clear) &&
        replacedExactly(ins.before, after.stored, text)
      if (!verified)
        extra = {
          note: 'The editor changed or turned down the text (its own input handling); take a snapshot to see what it holds.',
          ...(readable(after) ? { value: after.text.slice(0, 200) } : {}),
        }
    } else {
      // A field: focus, beforeinput, the value through the browser's own
      // setter (so frameworks that track the value they set see a change),
      // input, change.
      // Once a password, always one here: its text is never echoed.
      let password = a.pre.type === 'password'
      const st = await a.read('readState', { id })
      if (st.wasPassword || st.type === 'password') password = true
      if (!st.focused) await a.step('focus')
      const bi = await a.step('beforeinput', { data: text })
      if (bi.cancelled)
        throw failure(
          `the page cancelled the input (its beforeinput handler), so ${ref}'s value wasn't changed${st.focused ? '' : '; the field was focused'}.`,
        )
      // The page's handler may have changed the field: checked again.
      const re = await a.read('preflight', { id, action: 'type', text, clear })
      if (re.type === 'password') password = true
      if (re.refuse)
        throw a.turnedDown(`after the page's beforeinput handler, ${re.refuse}`, 'nothing was typed')
      if (clear === false && JSON.stringify(re.selection) !== JSON.stringify(a.pre.selection))
        throw a.turnedDown("the caret moved during the page's beforeinput handler", 'nothing was inserted')
      const sv = await a.step('setValue', { text, clear, selection: a.pre.selection })
      if (sv.refused) throw a.turnedDown(sv.refused, 'nothing was typed')
      await a.step('input', { data: text })
      await a.step('change')
      const after = await a.read('readState', { id })
      if (after.type === 'password' || after.wasPassword !== false) password = true
      verified = after.matchesSet === true
      if (verified && a.pre.normalized && !password)
        extra = { note: `the field keeps it in its own form: ${JSON.stringify(after.value)}` }
      if (!verified)
        extra = {
          note: 'The page changed the value after it was set (its own input handling).',
          ...(!password && typeof after.value === 'string' ? { value: after.value.slice(0, 200) } : {}),
        }
    }
    const result = {
      tabId: a.tabId,
      done: `typed ${text.length} character${text.length === 1 ? '' : 's'} into ${ref}, ${how}${submit ? ', then pressed Enter (synthetic keydown, keypress and keyup)' : ''}`,
      verified,
      ...extra,
    }
    if (submit) {
      const watch = startWatching(a)
      let en
      try {
        en = await a.step('pressEnter')
      } catch (e) {
        watch.stop()
        throw e
      }
      result.submitted = en.keyCancelled
        ? en.pageSubmitted
          ? 'not by Enter: the page cancelled the Enter key, and submitted the form itself (its submit event went through)'
          : 'no: the page cancelled the Enter key, and nothing was seen to submit the form'
        : en.submit?.done
          ? `yes, through ${en.submit.via}: the form's submit event went through`
          : `no: ${en.submit?.why ?? 'nothing said why'}`
      result.observed = await watch.observed()
    }
    return { ...result, ...(await where(a.tabId)) }
  }

  async function selectOption({ ref, option, options }) {
    const values = Array.isArray(options) ? options.map(String) : option != null ? [String(option)] : []
    if (!values.length)
      throw failure('give option (a value or label) or options (several, for a multi-select)')
    if (values.length > 100) throw failure('at most 100 options can be chosen at once')
    if (values.some((v) => v.length > 2000))
      throw failure('an option value or label is longer than 2,000 characters')
    const a = await begin('select_option', ref, 'select', { values })
    const sid = a.pre.selectId
    const names = a.pre.labels.map((l) => JSON.stringify(l)).join(', ')
    if (JSON.stringify(a.pre.current) === JSON.stringify(a.pre.chosen))
      return {
        tabId: a.tabId,
        done: `nothing: ${names} ${a.pre.labels.length > 1 ? 'were' : 'was'} already selected in ${ref}`,
        verified: true,
        ...(await where(a.tabId)),
      }
    // The steps act on the select, which is the ref or holds the option the ref names.
    const on = (name, more = {}) => a.step(name, { ...more, id: sid })
    await on('focus')
    const sv = await on('setSelected', { optionIds: a.pre.optionIds, expect: a.pre.expect })
    if (sv.refused) throw a.turnedDown(sv.refused, 'nothing was selected')
    await on('input', { select: true })
    await on('change')
    // The very options asked for, not the same positions (the page's handlers
    // may have reordered or replaced them).
    const after = await a.read('selectedAre', { id: sid, optionIds: a.pre.optionIds, expect: a.pre.expect })
    const verified = after.matched === true
    return {
      tabId: a.tabId,
      done: `selected ${names} in ${ref}`,
      verified,
      ...(verified
        ? {}
        : {
            note: 'The page changed the selection after it was made (its own handling); take a snapshot to see it.',
          }),
      ...(await where(a.tabId)),
    }
  }

  async function setChecked({ ref, checked }) {
    if (typeof checked !== 'boolean') throw failure('checked must be true or false')
    const a = await begin('set_checked', ref, 'check', { checked })
    const state = checked ? 'checked' : 'unchecked'
    if (a.pre.current === checked)
      return {
        tabId: a.tabId,
        done: `nothing: ${ref} was already ${state}`,
        verified: true,
        ...(await where(a.tabId)),
      }
    await a.step('scroll')
    const hit = await a.read('hitCheck', { id: a.b.localId })
    if (!hit.ok)
      throw failure(
        `${ref} wasn't clicked: ${hit.why ?? "it couldn't be checked"}. It was scrolled into view first; click with force: true clicks it anyway.`,
      )
    const { pc, observed } = await clickAndWatch(a, false)
    const after = pc.gone ? null : await a.read('readState', { id: a.b.localId }).catch(() => null)
    // The three states the check before the click and the snapshot see:
    // a native box's indeterminate, or aria-checked="mixed", reads as mixed.
    const now =
      after?.checked !== undefined
        ? after.indeterminate
          ? 'mixed'
          : after.checked
        : after?.ariaChecked === 'mixed'
          ? 'mixed'
          : after?.ariaChecked === 'true'
            ? true
            : after?.ariaChecked === 'false'
              ? false
              : undefined
    const verified = now === checked
    const left =
      now === 'mixed'
        ? `One click left it mixed (indeterminate), neither checked nor unchecked`
        : `One click didn't leave it ${state}`
    return {
      tabId: a.tabId,
      done: `clicked ${ref} to make it ${state} (synthetic pointer and mouse events, then a click)`,
      verified,
      ...(verified ? {} : { note: `${left}; it isn't clicked again. Take a snapshot to see it.` }),
      ...clickFacts(pc),
      observed,
      ...(await where(a.tabId)),
    }
  }

  async function uploadFile({ ref, paths }, { askHost, deadline }) {
    if (!Array.isArray(paths) || !paths.length || !paths.every((p) => typeof p === 'string' && p))
      throw failure('paths must be a list of absolute file paths')
    const a = await begin('upload_file', ref, 'upload', { count: paths.length })
    const files = []
    for (const p of paths) files.push(await readFromDisk(p, askHost, deadline))
    // The steps act on the file input: the ref, or the input its label is
    // for, or the only one next to the button it names.
    const on = (name, more = {}) => a.step(name, { ...more, id: a.pre.inputId })
    const sf = await on('setFiles', { files })
    if (sf.refused) throw a.turnedDown(sf.refused, 'nothing was uploaded')
    await on('input', { select: true })
    await on('change')
    const after = await a.read('fileState', { id: a.pre.inputId })
    const verified =
      after.file === true &&
      after.files?.length === files.length &&
      after.files.every((f, i) => f.name === files[i].name && f.size === files[i].bytes.length)
    const which =
      {
        label: 'the file input this label is for',
        nearby: "the only file input next to it (the button wasn't clicked)",
      }[a.pre.via] ?? 'the file input'
    return {
      tabId: a.tabId,
      done: `put ${files.map((f) => `${f.name} (${KB(f.bytes.length)})`).join(', ')} on ${which}, ${ref}, and fired input and change`,
      verified,
      ...(verified
        ? {}
        : {
            note: "The file input doesn't hold exactly those files now (the page's own handling); take a snapshot to see it.",
          }),
      ...(await where(a.tabId)),
    }
  }

  // The agent's code runs in the page's own JavaScript world through
  // userScripts.execute, which works on every page Firefox lets the add-on
  // into, strict content security policies included: once, as a script, and
  // the value of its last expression (a promise's, once it settles) comes
  // back as JSON. It needs the optional userScripts permission, which only the
  // user can turn on; Firefox offers the API as soon as it's granted.
  const EVAL_MS = 30_000
  const MAX_EVAL_CHARS = 50_000

  async function evaluate({ tabId, ref, expression }) {
    if (typeof browser.userScripts?.execute !== 'function') {
      throw failure(
        'evaluate needs the add-on\'s optional permission to run user scripts, which only the user can turn on: about:addons > Agent Bridge > Permissions > "Allow unverified third-party scripts to access your data". It works as soon as it\'s on. Ask the user, or use snapshot and the action tools instead.',
        ERRORS.NO_PERMISSION,
      )
    }
    let documentId
    let place
    if (ref != null) {
      const { b } = await targetOf(ref)
      documentId = b.documentId
      place = b.frameId === 0 ? 'the page' : `the frame ${ref} is in`
    } else {
      documentId = (await framesOf(tabId)).top.documentId
      place = 'the page'
    }
    // Firefox answers with one entry per document it ran the code in: the
    // code's value, or what it threw. No entry means nothing ran (a page
    // Firefox keeps add-ons out of, such as about: pages); a refusal says why
    // (its JSON viewer and PDF viewer: no host permission; a value that can't
    // be copied out of the page).
    // Code that opens a dialog waits for it: the dialog is reported instead.
    const watch = watchTab(tabId)
    let entry
    let refused = null
    try {
      const run = browser.userScripts
        .execute({ target: { tabId, documentIds: [documentId] }, js: [{ code: expression }], world: 'MAIN' })
        .then(
          (list) => (entry = list?.[0] ?? null),
          (e) => (refused = reason(e)),
        )
      const late = (unreadable) =>
        failure(
          `the code didn't finish within ${EVAL_MS / 1000} s: it may still be waiting or running${unreadable ? `, or waiting for a dialog that can't be seen here (${unreadable})` : ''}. It may have taken effect.`,
          ERRORS.PAGE_TIMEOUT,
        )
      await dialogs.whileWaiting(tabId, run, { ms: EVAL_MS, late })
      await sleep(200) // a tab the code opened shows up
    } catch (e) {
      if (e.found)
        e.done = e.found.sure
          ? `ran the code in ${place}, which opened a dialog and is waiting for it to be answered: its value isn't known yet`
          : `ran the code in ${place}; it didn't finish, and a dialog that may be over the tab is open (it fits another tab too): its value isn't known`
      throw e
    } finally {
      watch.stop()
    }
    const url = (await browser.tabs.get(tabId).catch(() => null))?.url ?? ''
    if (refused !== null) {
      if (/clonable|clone/i.test(refused))
        throw failure(
          "the code ran, but its value can't be copied out of the page (a DOM node, a function or the like): return plain data instead, such as a string, a number or JSON.stringify(...)",
        )
      if (/host permission/i.test(refused)) throw noAccess(tabId, url, refused)
      throw failure(`Firefox didn't run the code: ${refused}`)
    }
    if (!entry) throw noAccess(tabId, url, 'Firefox ran nothing in it and gave no reason')
    if ('error' in entry) throw failure(`the code threw in the page: ${String(entry.error).slice(0, 1000)}`)
    const newTabs = watch.newTabs.length ? { newTabs: await describeTabs(watch.newTabs) } : {}
    const tail = { ...newTabs, ...(await where(tabId)) }
    if (entry.result === undefined)
      return { tabId, done: `ran the code in ${place}; its value is undefined`, ...tail }
    // The value itself, as JSON carries it; past the size limit, the start of
    // its JSON text, said so.
    let json
    try {
      json = JSON.stringify(entry.result)
    } catch (e) {
      throw failure(
        `the code ran, but its value can't be written as JSON (${reason(e)}): return plain data instead`,
      )
    }
    if (json === undefined)
      return {
        tabId,
        done: `ran the code in ${place}; its value has no JSON form (a symbol, say), so it isn't shown`,
        ...tail,
      }
    if (json.length > MAX_EVAL_CHARS)
      return {
        tabId,
        done: `ran the code in ${place}`,
        value: json.slice(0, MAX_EVAL_CHARS),
        cut: `the value's JSON is ${json.length} characters; value is its first ${MAX_EVAL_CHARS}, as a string`,
        ...tail,
      }
    return { tabId, done: `ran the code in ${place}`, value: JSON.parse(json), ...tail }
  }

  return {
    where,
    commands: {
      click,
      type,
      select_option: selectOption,
      set_checked: setChecked,
      upload_file: uploadFile,
      evaluate,
    },
  }
}
