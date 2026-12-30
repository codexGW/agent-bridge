import {
  host,
  menuState,
  closeMenuHint,
  moved,
  oneKeyboard,
  sleep,
  switchCount,
  toFront,
  unanswered,
  unmark,
  unshownNote,
  until,
} from './desktop.js'
import { isAgentsWindow, NOTHING } from './tabs.js'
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

// A point of an element: [x, y] from the top left corner of its box, or undefined.
export function pointGiven(at) {
  if (at === undefined) return undefined
  if (Array.isArray(at) && at.length === 2 && at.every(Number.isFinite)) return at
  throw invalid('at must be [x, y], in CSS pixels. Nothing was done.')
}

// Exactly what an editable area should read after typing: with clear, the
// text itself; without, the earlier text with the typed text put in one
// place, over whatever was selected there (nothing, at a caret). That is,
// after = A + text + B where before = A + (the selection) + B. Texts are
// compared as rendered. An editor can add empty lines of its own, so of the
// typed line breaks there have to be at least as many, and of the others some
// where there were some. At either end there may always be. inLine: nothing
// selected was a line break, so where the text went in, those that were there
// have to be there besides its own.
// (Zero-width spaces, which some editors keep in empty lines, don't count.)
const plain = (s) => s.replace(/\u00a0/g, ' ').replace(/[\u200b\ufeff]/g, '')
function asRendered(s) {
  const lines = plain(s).replace(/\r\n?/g, '\n').split('\n')
  const breaks = new Map() // how many come before which of the other characters
  let at = 0
  for (const line of lines.slice(0, -1)) breaks.set((at += line.length), (breaks.get(at) ?? 0) + 1)
  return { text: lines.join(''), breaks }
}
// And exactly what typing replaced: the area's stored text (its text
// nodes', where markup line breaks don't show) after typing must be what it
// was, with the typed text in place of what was selected when the text went
// in (at the caret, nothing), line breaks left out of both.
const flat = (s) => plain(s).replace(/[\r\n]/g, '')
export function replacedExactly(before, after, text) {
  if (!before || typeof after !== 'string') return false
  return (
    flat(after) ===
    flat(before.stored.slice(0, before.start)) + flat(text) + flat(before.stored.slice(before.end))
  )
}
const breaksAt = ({ breaks }, ...places) =>
  [...new Set(places)].reduce((n, at) => n + (breaks.get(at) ?? 0), 0)
export function editableMatches(before, after, text, clear, inLine = false) {
  ;[before, after, text] = [clear === false ? before : '', after, text].map(asRendered)
  const end = after.text.length
  const t = text.text.length
  const gone = before.text.length + t - end // how much of the earlier text the typed one replaced
  if (gone < 0 || t > end) return false
  // How far they begin alike, and end alike.
  let p = 0
  while (p < end && before.text[p] === after.text[p]) p++
  let s = 0
  while (s < end && before.text.at(-1 - s) === after.text.at(-1 - s)) s++
  const typed = [...text.breaks]
  const [had, has] = [before, after].map(({ text, breaks }) =>
    [...breaks.keys()].filter((at) => at > 0 && at < text.length),
  )
  // Whether the line breaks are right with the text at i, too. Those around what it replaced
  // may be on either side of it now, or were a part of that.
  const fits = (i) =>
    typed.every(([at, n]) => after.breaks.get(i + at) >= n) &&
    has.every((at) => {
      if (at < i || at > i + t) return before.breaks.has(at < i ? at : at - t + gone)
      const around = at === i || at === i + t
      return text.breaks.has(at - i) || (around && (before.breaks.has(i) || before.breaks.has(i + gone)))
    }) &&
    had.every((at) => (at >= i && at <= i + gone) || after.breaks.has(at < i ? at : at - gone + t)) &&
    (!inLine || breaksAt(after, i, i + t) >= breaksAt(before, i, i + gone) + breaksAt(text, 0, t))
  for (let i = Math.max(0, end - t - s); i <= Math.min(p, end - t); i++)
    if (after.text.startsWith(text.text, i) && fits(i)) return true
  return false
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
async function readFromDisk(path, askHost, deadline, signal) {
  let bytes = null
  let first = null
  let offset = 0
  for (;;) {
    if (Number.isFinite(deadline) && Date.now() > deadline - 3000) {
      throw failure(
        `reading the files took longer than one call allows (${KB(offset)} of ${path} read so far), so nothing was uploaded`,
      )
    }
    signal?.throwIfAborted()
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

export function modifierNote(events, g, away = null) {
  // The modifier flags the element's (first) press carried.
  const pressed = events.find((e) => e.type === 'pointerdown' || e.type === 'mousedown')
  const flags =
    pressed &&
    ['Alt', 'Control', 'Meta', 'Shift'].filter(
      (k) => pressed[{ Alt: 'alt', Control: 'ctrl', Meta: 'meta', Shift: 'shift' }[k]],
    )
  if (flags && flags.join() !== g.modifiers.join())
    return `The element's press carried ${flags.length ? `the modifier flags ${flags.join(' and ')}` : 'no modifier flag'}; the click asked for ${g.modifiers.length ? g.modifiers.join(' and ') : 'none'}.`
  else if (!flags && g.modifiers.length)
    return `The modifier flags the element's press carried couldn't be read: ${away ? `${away} first` : 'the element got no press'}.`
  return null
}

export const cleanupFailure = (message, cleanup) =>
  `${message} The pointer's hover couldn't be cleaned up after (${cleanup}): the page may count the pointer as still over the element until the real pointer moves.`

export function createActions(browser, pages, { userOn, load, drawn, downloads }, dialogs = defaultDialogs) {
  const { framesOf, targetOf, ask, noAccess, askPage, focusedReceivers, loadIfUnloaded } = pages
  const { screenPoint, outwards, stillThere, topReceiver, receiverIn } = pages
  // ---------- acting on pages ----------
  // An action resolves its ref (its document must be the one its frame shows
  // now, else STALE_REF), asks the page whether the element can take the
  // action (a plain refusal if not, before anything happens), sends its steps
  // one message each (receiver/actions.js STEPS), then reports what was done, what was
  // observed, whether the page reads back what was asked for, and whether the
  // user is on the tab. Synthetic events are untrusted. Real clicks and keys use X11.
  const VERB = {
    scroll: 'scroll to',
    click: 'click',
    hover: 'put the pointer over',
    type: 'type into',
    select: 'select in',
    check: 'check',
    upload: 'upload to',
  }

  // What a page that stopped answering is known to wait on: its own dialog, or
  // one that may be over it (it fits another tab too).
  const waitingOn = (e) =>
    e.found.sure
      ? 'the page opened a dialog, which it is waiting on'
      : 'the page stopped answering, and a dialog that may be over it is open (the match is uncertain)'

  // One action on a ref's element: its receiver, what the page's check said,
  // and reads and steps that say truthfully how far the action got when the
  // page stops answering, goes away or loses the element.
  async function begin(tool, ref, action, args = {}, signal) {
    const there = Date.now() // its page still was, if the ref holds
    const { b, rec, recs } = await targetOf(ref)
    const ran = [] // steps the page answered
    const sofar = () =>
      ran.length ? `after its ${ran.join(', ')} step${ran.length > 1 ? 's' : ''}` : 'before any step ran'
    const a = {
      ref,
      b,
      rec,
      recs,
      there,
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
              ? Object.assign(
                  failure(
                    `the page went away during the ${tool}, ${sofar()} (it navigated, reloaded or closed); the steps that ran may have had their effect. Take a new snapshot.`,
                  ),
                  { pageGone: true },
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
            ? Object.assign(
                failure(
                  `${ref}'s element left the page during the ${tool}, ${sofar()}; the steps that ran may have had their effect. Take a new snapshot.`,
                ),
                { left: true },
              )
            : stale(ref, 'its element left the page; nothing was done')
        return v
      },
      // A step: one thing that runs page code. A cancelled call takes no
      // further one, but input and change still tell the page what was set.
      async step(name, more = {}) {
        if (name !== 'input' && name !== 'change') signal?.throwIfAborted()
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
        if (v?.stale) {
          // One that the page took away on hearing of its input gets no change either.
          if (name === 'change') return {}
          throw ran.length
            ? Object.assign(
                failure(
                  `${ref}'s element left the page during the ${tool}, ${sofar()}, so its ${name} step didn't run; the ${tool} may have had part of its effect. Take a new snapshot.`,
                ),
                { left: true },
              )
            : stale(ref, 'its element left the page; nothing was done')
        }
        if (!v?.again) ran.push(name)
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

  // What came of the step that going (settle.js) followed from its start. windows: also
  // of windows that opened. release: ends the turn at the keyboard once the step is over.
  const UNKNOWN = "unknown (the page went away or didn't answer)"
  const TOO_MANY =
    'unknown (the page has more shadow roots than could be watched, and nothing was seen to change)'
  async function observedOf(going, { windows = false, release } = {}) {
    const seen = await going.watched(release)
    // The tabs of the windows that opened, those already in newTabs aside.
    const inNew = []
    for (const windowId of seen.newWindows)
      for (const t of await browser.tabs.query({ windowId }).catch(() => []))
        if (!seen.newTabs.includes(t.id)) inNew.push(t.id)
    const files = await downloads.named(seen.downloads)
    return {
      navigated: seen.navigated,
      ...(seen.noPage && !files.downloads ? { noPage: `${seen.noPage.slice(0, 300)}: ${NOTHING}` } : {}),
      ...(seen.addressChanged ? { addressChanged: true } : {}),
      newTabs: await describeTabs(seen.newTabs),
      ...(windows ? { newWindowTabs: await describeTabs(inNew) } : {}),
      ...files,
      closed: seen.closed,
      domChanged: seen.domChanged === undefined ? UNKNOWN : (seen.domChanged ?? TOO_MANY),
      watchedMs: seen.ms,
    }
  }

  // What a step opened or downloads, for a result that tells no more of what it set off.
  const openedBy = async (seen) => ({
    ...(seen.newTabs.length ? { newTabs: await describeTabs(seen.newTabs) } : {}),
    ...(await downloads.named(seen.downloads)),
  })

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

  // ---------- scroll ----------
  // An element (ref) into view, or with to, the area around it that scrolls that way.
  // Without a ref, that is the page, or if that doesn't scroll, what is in the middle of it.
  // What the page does as it hears of that is watched, as after a click.
  const WAYS = { up: 'up', down: 'down', left: 'left', right: 'right', top: 'up', bottom: 'down' }
  const NOT_TOLD =
    'No frame of the page was drawn, so it was told of this only by a scroll event sent from here: what it loads as that comes into view may not come.'
  const MINIMIZED =
    "The tab's window is minimized. In one that isn't, a tab is drawn for this even if it isn't selected (browser_api, tabs.move)."

  async function scroll({ tabId, ref, to }, { going, signal }) {
    if (to === undefined ? ref == null : !Object.hasOwn(WAYS, to))
      throw invalid(
        `pass to (${Object.keys(WAYS).join(', ')}), or a ref to bring into view. Nothing was done.`,
      )
    const reloaded = ref == null && (await loadIfUnloaded(tabId, load, signal))
    const frames = await drawn(tabId)
    const ctx = { going, signal, drawn: frames }
    const { told, note, ...result } = to ? await scrollArea(tabId, ref, to, ctx) : await scrollTo(ref, ctx)
    const notes = [note, !told && NOT_TOLD, !told && !frames && MINIMIZED].filter(Boolean)
    return {
      tabId,
      ...result,
      ...(notes.length && { note: notes.join(' ') }),
      ...(reloaded && { loaded: reloaded }),
      ...(await where(tabId)),
    }
  }

  async function scrollTo(ref, { going, signal, drawn }) {
    const a = await begin('scroll', ref, 'scroll', {}, signal)
    going.start(a)
    const { told } = await a.step('scroll', { drawn })
    const observed = await observedOf(going)
    const now = await stateThen(a, going, async () => ({ why: await unreached(a) }))
    const unseen = now
      ? `It can't be seen now: ${now.why}.`
      : "Whether it can be seen now isn't known: its page went away or didn't answer."
    const verified = now?.why === null
    return {
      told,
      done: `scrolled to ${ref}`,
      verified,
      note: now?.left ? LEFT : !verified && unseen,
      observed,
    }
  }

  async function scrollArea(tabId, ref, to, { going, signal, drawn }) {
    const { top, byId } = await framesOf(tabId)
    const main = await topReceiver(tabId, top)
    const { rec: inside = main, b } = ref == null ? {} : await targetOf(ref)
    const way = WAYS[to]
    // In a page, and if a frame is where it looks, first in that.
    async function within(rec, args) {
      going.start({ recs: rec === main ? [rec] : [rec, main] })
      signal?.throwIfAborted()
      const r = await ask(rec, 'scroll', { ...args, way, all: to !== way, drawn }).catch((e) => {
        if (e.code === ERRORS.PAGE_TIMEOUT) e.message += ' It may have scrolled all the same.'
        throw e
      })
      if (r.stale) throw stale(ref)
      if (r.none) return null
      if (r.frameId === undefined) return { ...r, rec }
      const inner = await receiverIn(tabId, byId.get(r.frameId)).catch(() => null)
      return (inner && (await within(inner))) ?? within(rec, { ...args, past: true })
    }
    const r = await within(inside, { id: b?.localId })
    if (!r)
      throw failure(
        ref == null
          ? `neither the page nor what is in the middle of it scrolls ${way}. To scroll another area, pass the ref of something in it.`
          : `nothing around ${ref}${inside === main ? '' : ', in the frame it is in,'} scrolls ${way}. Leave ref out to scroll the page.`,
      )
    const { by, told, rec } = r
    const what = {
      page: rec === main ? 'the page' : 'the page in a frame',
      element: ref,
      around: ref == null ? 'the area in the middle of the page' : `the area around ${ref}`,
    }[r.which]
    const observed = by ? { observed: await observedOf(going) } : {}
    const { up, down, left, right } = (await ask(rec, 'room').catch(() => null)) ?? {}
    const more = way === 'up' || way === 'down' ? { up, down } : { left, right }
    const atEnd = !by && more[way] === 0
    return {
      told,
      done: by
        ? `scrolled ${what} ${way} by ${by} px`
        : atEnd
          ? `nothing: ${what} is as far ${way} as it goes`
          : `tried to scroll ${what} ${way}, but it stayed where it was`,
      verified: by > 0 || atEnd,
      ...(more[way] !== undefined && { more }),
      ...observed,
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
  async function clickAndWatch(a, going, args, windows = false) {
    going.start(a, { windows })
    const pc = await clickStep(a, args)
    return { pc, observed: await observedOf(going, { windows }) }
  }
  async function clickStep(a, args = {}) {
    const refuse = (why, left) => {
      throw notClicked(a, why, left ? 'Nothing was pressed. Take a new snapshot' : FORCE)
    }
    const framed = a.b.frameId !== 0 && !args.force && !args.second
    let over
    const step = (name, more, gone) =>
      a.step(name, more).catch((e) => {
        if (e.pageGone) return gone()
        if (e.left) refuse(`${over ? 'as the pointer came over it, ' : ''}it left the page`, true)
        throw e
      })
    for (let tries = 5; ; tries--) {
      // The pages around a frame may change too as the pointer comes over what is in it.
      if (framed) {
        over = await step('hover', { at: args.at, press: true, over }, () =>
          refuse('as the pointer came over it, its page went away', true),
        )
        if (over.why) refuse(over.why, over.left)
        const why = await whyNot(outwards(a, a.ref, over))
        if (why) refuse(`as the pointer came over it, that changed what is there: ${why}`)
      }
      const pc = await step('pointerClick', { ...args, over }, () => ({ gone: true }))
      if (pc.again && tries) continue
      if (pc.refused) refuse(pc.refused, pc.left)
      return pc
    }
  }
  const FORCE = 'Click with force: true clicks it anyway, with the events sent to the element itself'
  const notClicked = (a, why, then) =>
    failure(
      `${a.ref} wasn't clicked: ${why}.${a.scrolled ? ' It was scrolled into view first.' : ''} ${then}.`,
    )
  // Has the element, or a point of it, come into view, unless the pointer gets to it already:
  // the page may show it only while the pointer is where it is, as an item of a menu. For one
  // in a frame, that is up to the pages around it as well. Why the pointer doesn't get to it
  // there, if it doesn't. The pages hear that they were scrolled a moment later, which is
  // waited for: what they ask for then isn't what the next step sets off.
  async function bringIntoView(a, at) {
    const framed = a.b.frameId !== 0
    const unless = !framed || !(await unreached(a, at).catch(() => true))
    const { scrolled, why } = await a.step('scroll', { at, unless })
    a.scrolled = scrolled
    if (why || !scrolled) return why ?? null
    const heard = Promise.all(a.recs.map((rec) => ask(rec, 'scrolled').catch(() => {})))
    if (await drawn(a.tabId)) await Promise.race([heard, sleep(FRAMES_MS)])
    return framed ? unreached(a, at) : null
  }
  // Why the pointer doesn't get to an element, or a point of it, now, or null if it does.
  const unreached = (a, at) => whyNot(screenPoint(a, a.ref, at))
  const whyNot = (point) =>
    point.then(
      () => null,
      (e) => {
        if (e.code || e.left || e.pageGone) throw e
        return e.message
      },
    )
  const eventsAt = ({ where }) => `synthetic pointer and mouse events ${where}`
  // A page that went away in the middle of a click may have got all of its events, some or none.
  const askedFor = (click, ref) =>
    `asked for a ${click} on ${ref}; its page went away before it said whether the element got it`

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

  async function click(
    { ref, at, force = false, real = false, activate = true, button, modifiers, count },
    { going, wanted, signal } = {},
  ) {
    at = pointGiven(at)
    const g = gestureOf({ button, modifiers, count })
    if (real === true && force === true)
      throw invalid(
        "real and force can't go together: a real click can't be sent to a covered element. Nothing was done.",
      )
    const a = await begin('click', ref, 'click', { force: force === true, at }, signal)
    const why = await bringIntoView(a, at)
    if (why && force !== true) throw notClicked(a, why, real === true ? 'Nothing was sent' : FORCE)
    if (real === true)
      return realClick(a, ref, {
        at,
        activate: activate !== false,
        going,
        wanted,
        signal,
        gesture: g.given ? g : null,
      })
    const events = { at, force: force === true, button: g.button, modifiers: g.modifiers }
    if (g.count === 2) return doubleClick(a, ref, going, events, g)
    const { pc, observed } = await clickAndWatch(a, going, events, g.given)
    const after =
      g.button === 'right' && g.modifiers.includes('Shift') ? 'then an auxclick' : AFTER_PRESS[g.button]
    const kind = `${g.button === 'left' ? '' : `${g.button}-`}click`
    const it = `${ref}${heldOf(g)}`
    return {
      tabId: a.tabId,
      done: pc.gone
        ? askedFor(kind, it)
        : `${kind}ed ${it}: ${eventsAt(pc)}, ${after}${force ? ', all sent to the element itself (force)' : ''}`,
      verified: false,
      note: CLICK_NOTE,
      ...clickFacts(pc),
      ...(g.button === 'right' ? contextMenuOf(pc) : {}),
      observed,
      ...(await where(a.tabId)),
    }
  }

  // ---------- hover ----------
  // The pointer over an element, by events that the page's scripts get, or for real, by X11
  // events. It stays there: for the page until the next hover or click in it, for the browser
  // until the next real one, or until the user's pointer moves over the window.
  async function hover({ ref, at, real = false, activate = true }, { going, wanted, signal } = {}) {
    at = pointGiven(at)
    const a = await begin('hover', ref, 'hover', { at }, signal)
    const why = await bringIntoView(a, at)
    if (why) throw notOver(ref, why)
    const { done, note, unseen, brought, observed } =
      real === true
        ? await oneKeyboard(async (release) => {
            const { front, point } = await pointAt(a, ref, {
              at,
              activate: activate !== false,
              going,
              signal,
            })
            return {
              done: `X11 motion events, sent to its window ${point.where} (${point.x}, ${point.y} on the screen), which ${point.label ? 'its label' : 'the element'} was seen to get; the pointer itself wasn't moved`,
              note: "It stays there until the next real click or hover in this window, or until the user's own pointer moves over it.",
              unseen: "What only the page's styles show doesn't change its DOM: a snapshot shows that.",
              brought: front.brought,
              observed: await observedOf(going, { release }),
            }
          }, wanted)
        : await hoverEvents(a, at, going)
    return {
      tabId: a.tabId,
      done: `put the pointer over ${ref}: ${done}`,
      verified: false,
      ...(brought?.length ? { broughtForward: brought.join('; ') } : {}),
      note: observed.domChanged === false ? `${note} ${unseen}` : note,
      observed,
      ...(await where(a.tabId)),
    }
  }
  const notOver = (ref, why) => failure(`the pointer wasn't put over ${ref}: ${why}.`)
  async function hoverEvents(a, at, going) {
    going.start(a)
    const r = await a.step('hover', { at })
    if (r.refused) throw notOver(a.ref, r.refused)
    return {
      done: eventsAt(r),
      note: "The page's scripts are told of it, but its styles (:hover) don't follow it.",
      unseen: 'If something should show, use real: true.',
      observed: await observedOf(going),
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
  async function doubleClick(a, ref, going, events, g) {
    const guard = await secondClickGuard(a, ref)
    let first
    let second = null
    let stopped = null
    try {
      going.start(a, { windows: true })
      first = await clickStep(a, events)
      if (!first.gone) {
        await sleep(DOUBLE_GAP_MS)
        stopped = await guard.why()
        // In a frame, what the pages around it have there by now would get a mouse's.
        if (!stopped && a.b.frameId !== 0 && !events.force)
          stopped = await outwards(a, ref, first.point).then(
            () => null,
            (e) => e.message,
          )
        if (!stopped) second = await clickStep(a, { ...events, second: true, point: first.point })
        if (second?.elementGone) {
          second = null
          stopped = `${ref}'s element left the page after the first click, and with force every event goes to the element itself`
        }
      }
    } finally {
      guard.stop()
    }
    const observed = await observedOf(going, { windows: true })
    const how = `${eventsAt(first)}${events.force ? ', all sent to the element itself (force)' : ''}`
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
        done: `${asked}; ${first.gone ? '' : `sent one press and release of the two, ${how}: `}${went(first, 'first')}. The second wasn't sent${stopped ? `: ${stopped}` : ''}`,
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
        : `${asked}; sent ${second.gone ? 'one press and release, and asked for the other' : 'two presses and releases'}, ${how}: ${went(first, 'first')}; ${went(second, 'second')}${dbl}`,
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

  // How an element is once its page is done: left if the page no longer has it, or the frame
  // it was in, and null if that can't be told (the page went on to another one, say).
  const stateThen = (a, going, read) =>
    going.within(read).catch(async (e) => {
      const { top, byId } = await framesOf(a.tabId).catch(() => ({}))
      const same = top?.documentId === a.recs.at(-1).documentId
      return e.left || (same && !byId.has(a.b.frameId)) ? { left: true } : null
    })
  // How it is right after it was set: left too if the page has taken it away on hearing of that.
  const stateNow = (read) =>
    read().catch((e) => {
      if (e.left) return { left: true }
      throw e
    })
  // What was set as the page reads it back: right after, and with its page wanted, once that
  // is done and has been read, as the page may have changed it by then, or put another
  // element in its place. If that can't be told any more, what it was at first (once).
  // opened: what the page opened or downloads by then, for the result.
  async function readBack(a, going, read) {
    const first = await stateNow(read)
    if (!going.wantsPage) return first
    const opened = await openedBy(await going.watched())
    const then = first.left ? first : await stateThen(a, going, read)
    return { ...(then ?? { ...first, once: true }), opened }
  }
  const LEFT =
    'Its element has left the page since: the page may have put another one in its place. Check what that holds.'
  const ONCE =
    "That is how it was right after: its page couldn't be asked again once it was done, as when it goes on to another one."
  // What a result says of a readback: why it isn't verified, and whether that is from right after.
  const readNote = (verified, after, why) => {
    const note = after.left ? LEFT : [!verified && why, after.once && ONCE].filter(Boolean).join(' ')
    return note ? { note } : {}
  }

  // Whether an editable area reads back exactly what typing a text should have made of it.
  const readable = (s) => s.editable === true && !s.textCut && typeof s.text === 'string'
  const editedRight = (prior, before, after, text, clear) =>
    readable(after) &&
    (clear !== false || readable(prior)) &&
    editableMatches(prior.text ?? '', after.text, text, clear, before?.inLine) &&
    replacedExactly(before, after.stored, text)

  async function type({ ref, text, clear = true, submit = false }, { going, signal } = {}) {
    text = String(text ?? '')
    const a = await begin('type', ref, 'type', { text, clear }, signal)
    if (going.wantsPage) going.start(a)
    const id = a.b.localId
    const how = clear === false ? 'inserted at the caret' : 'replacing what it held'
    // Before Enter, as the page may well empty the field for that.
    const read = () => a.read('readState', { id })
    const typed = () => (submit ? stateNow(read) : readBack(a, going, read))
    let after
    let verified
    let extra
    if (a.pre.kind === 'editable') {
      // A content-editable area or an editor built on one: the browser's own
      // editing command, so the editor gets the beforeinput and input it handles.
      const prior = await read()
      await a.step('focus')
      const sel = await a.step('selectContents', { clear })
      if (sel.refused) throw a.turnedDown(sel.refused, 'nothing was typed')
      const ins = await a.step('insertText', { text })
      if (ins.refused) throw a.turnedDown(ins.refused, 'nothing was typed')
      after = await typed()
      verified = ins.applied === true && editedRight(prior, ins.before, after, text, clear)
      extra = {
        ...readNote(
          verified,
          after,
          'The editor changed or turned down the text (its own input handling). Take a snapshot to see what it holds. If that is wrong, use real: true.',
        ),
        ...(!verified && readable(after) ? { value: after.text.slice(0, 200) } : {}),
      }
    } else {
      // A field: focus, beforeinput, the value through the browser's own
      // setter (so frameworks that track the value they set see a change),
      // input, change.
      // Once a password, always one here: its text is never echoed.
      let password = a.pre.type === 'password'
      const st = await read()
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
      after = await typed()
      if (after.type === 'password' || after.wasPassword !== false) password = true
      verified = after.matchesSet === true
      extra = readNote(
        verified,
        after,
        'The page changed the value after it was set (its own input handling). If that is wrong, use real: true.',
      )
      if (verified && a.pre.normalized && !password)
        extra.note = `the field keeps it in its own form: ${JSON.stringify(after.value)}${extra.note ? `. ${extra.note}` : ''}`
      if (!verified && !password && typeof after.value === 'string') extra.value = after.value.slice(0, 200)
    }
    const enter = submit && !after.left
    const result = {
      tabId: a.tabId,
      done: `typed ${text.length} character${text.length === 1 ? '' : 's'} into ${ref}, ${how}${enter ? ', then pressed Enter (synthetic keydown, keypress and keyup)' : ''}`,
      verified,
      ...extra,
      ...after.opened,
      ...(submit && !enter ? { submitted: 'no: its element left the page before Enter was pressed' } : {}),
    }
    if (enter) {
      going.start(a)
      const en = await a.step('pressEnter')
      result.submitted = en.keyCancelled
        ? en.pageSubmitted
          ? 'not by Enter: the page cancelled the Enter key, and submitted the form itself (its submit event went through)'
          : 'no: the page cancelled the Enter key, and nothing was seen to submit the form'
        : en.submit?.done
          ? `yes, through ${en.submit.via}: the form's submit event went through`
          : `no: ${en.submit?.why ?? 'nothing said why'}`
      result.observed = await observedOf(going)
    }
    return { ...result, ...(await where(a.tabId)) }
  }

  async function selectOption({ ref, option, options }, { going, signal } = {}) {
    const values = Array.isArray(options) ? options.map(String) : option != null ? [String(option)] : []
    if (!values.length)
      throw failure('give option (a value or label) or options (several, for a multi-select)')
    if (values.length > 100) throw failure('at most 100 options can be chosen at once')
    if (values.some((v) => v.length > 2000))
      throw failure('an option value or label is longer than 2,000 characters')
    const a = await begin('select_option', ref, 'select', { values }, signal)
    const sid = a.pre.selectId
    const names = a.pre.labels.map((l) => JSON.stringify(l)).join(', ')
    if (JSON.stringify(a.pre.current) === JSON.stringify(a.pre.chosen))
      return {
        tabId: a.tabId,
        done: `nothing: ${names} ${a.pre.labels.length > 1 ? 'were' : 'was'} already selected in ${ref}`,
        verified: true,
        ...(await where(a.tabId)),
      }
    if (going.wantsPage) going.start(a)
    // The steps act on the select, which is the ref or holds the option the ref names.
    const on = (name, more = {}) => a.step(name, { ...more, id: sid })
    await on('focus')
    const sv = await on('setSelected', { optionIds: a.pre.optionIds, expect: a.pre.expect })
    if (sv.refused) throw a.turnedDown(sv.refused, 'nothing was selected')
    await on('input', { select: true })
    await on('change')
    // The very options asked for, not the same positions (the page's handlers
    // may have reordered or replaced them).
    const which = { id: sid, optionIds: a.pre.optionIds, expect: a.pre.expect }
    const after = await readBack(a, going, () => a.read('selectedAre', which))
    const verified = after.matched === true
    return {
      tabId: a.tabId,
      done: `selected ${names} in ${ref}`,
      verified,
      ...readNote(
        verified,
        after,
        'The page changed the selection after it was made (its own handling); take a snapshot to see it.',
      ),
      ...after.opened,
      ...(await where(a.tabId)),
    }
  }

  async function setChecked({ ref, checked }, { going, signal } = {}) {
    if (typeof checked !== 'boolean') throw failure('checked must be true or false')
    const a = await begin('set_checked', ref, 'check', { checked }, signal)
    const state = checked ? 'checked' : 'unchecked'
    if (a.pre.current === checked)
      return {
        tabId: a.tabId,
        done: `nothing: ${ref} was already ${state}`,
        verified: true,
        ...(await where(a.tabId)),
      }
    const why = await bringIntoView(a)
    if (why) throw notClicked(a, why, FORCE)
    const { pc, observed } = await clickAndWatch(a, going)
    const read = () => a.read('readState', { id: a.b.localId })
    const after = pc.gone ? null : await stateThen(a, going, read)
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
    const note = !after
      ? `Whether one click left it ${state} isn't known: its page went away or didn't answer.`
      : after.left
        ? LEFT
        : `${left}; it isn't clicked again. Take a snapshot to see it.`
    return {
      tabId: a.tabId,
      done: pc.gone
        ? askedFor('click', `${ref} to make it ${state}`)
        : `clicked ${ref} to make it ${state} (${eventsAt(pc)}, then a click)`,
      verified,
      ...(verified ? {} : { note }),
      ...clickFacts(pc),
      observed,
      ...(await where(a.tabId)),
    }
  }

  async function uploadFile({ ref, paths }, { going, askHost, deadline, signal }) {
    if (!Array.isArray(paths) || !paths.length || !paths.every((p) => typeof p === 'string' && p))
      throw failure('paths must be a list of absolute file paths')
    const a = await begin('upload_file', ref, 'upload', { count: paths.length }, signal)
    const files = []
    for (const p of paths) files.push(await readFromDisk(p, askHost, deadline, signal))
    if (going.wantsPage) going.start(a)
    // The steps act on the file input: the ref, or the input its label is
    // for, or the only one next to the button it names.
    const on = (name, more = {}) => a.step(name, { ...more, id: a.pre.inputId })
    const sf = await on('setFiles', { files })
    if (sf.refused) throw a.turnedDown(sf.refused, 'nothing was uploaded')
    await on('input', { select: true })
    await on('change')
    const after = await readBack(a, going, () => a.read('fileState', { id: a.pre.inputId }))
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
      done: `put ${files.map((f) => `${f.name} (${KB(f.bytes.length)})`).join(', ')} on ${which}, ${ref}, and fired input${a.ran.includes('change') ? ' and change' : ''}`,
      verified,
      ...readNote(
        verified,
        after,
        "The file input doesn't hold exactly those files now: the page may have taken them, or turned them down. Take a snapshot to see before uploading them again.",
      ),
      ...after.opened,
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

  async function evaluate({ tabId, ref, expression }, { going, signal } = {}) {
    if (typeof browser.userScripts?.execute !== 'function') {
      throw failure(
        'evaluate needs the add-on\'s optional permission to run user scripts, which only the user can turn on: about:addons > Agent Bridge > Permissions > "Allow unverified third-party scripts to access your data". It works as soon as it\'s on. Ask the user, or use snapshot and the action tools instead.',
        ERRORS.NO_PERMISSION,
      )
    }
    let documentId
    let place
    let recs = null
    if (ref != null) {
      const { b, ...target } = await targetOf(ref)
      recs = target.recs
      documentId = b.documentId
      place = b.frameId === 0 ? 'the page' : `the frame ${ref} is in`
    } else {
      documentId = (await framesOf(tabId)).top.documentId
      place = 'the page'
    }
    if (going.wantsPage) await going.start({ recs })
    else going.listen()
    signal?.throwIfAborted()
    // Firefox answers with one entry per document it ran the code in: the
    // code's value, or what it threw. No entry means nothing ran (a page
    // Firefox keeps add-ons out of, such as about: pages); a refusal says why
    // (its JSON viewer and PDF viewer: no host permission; a value that can't
    // be copied out of the page).
    // Code that opens a dialog waits for it: the dialog is reported instead.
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
    } catch (e) {
      if (e.found)
        e.done = e.found.sure
          ? `ran the code in ${place}, which opened a dialog and is waiting for it to be answered: its value isn't known yet`
          : `ran the code in ${place}; it didn't finish, and a dialog that may be over the tab is open: its value isn't known`
      throw e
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
    // A tab the code opened shows up within a few milliseconds.
    const seen = going.wantsPage ? await going.watched() : (await sleep(50), going.seen())
    const tail = { ...(await openedBy(seen)), ...(await where(tabId)) }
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

  // ---------- real keys ----------
  const MAX_F6 = 8
  // Has a tab's page take real keys: brings the tab and its window to the front, and the keyboard
  // focus into the page. Then use sends them there with send, which does so only while the tab
  // is its window's selected one and the page has the focus. what: what is to be sent first, as
  // messages name it.
  async function atKeyboard(tabId, what, { activate, wanted, signal }, use) {
    // A menu of the browser's own open in the tab's window as the call
    // begins (bringing the window forward may close it), or shown in it
    // before a key is sent, may take the key: then the result doesn't say
    // what had the keyboard focus.
    const menuWindow = (await browser.tabs.get(tabId).catch(() => null))?.windowId
    const menuAtStart = menuWindow !== undefined && menuState().menuOpen?.windowId === menuWindow
    const shownBefore = menuState().menusShown
    // An unloaded tab is loaded first, in the background.
    const reloaded = await loadIfUnloaded(tabId, load, signal)
    signal?.throwIfAborted()
    const front = await toFront(tabId, activate, `${what} wasn't sent`)
    const hasFocus = async () => (await askPage(tabId, 'hasFocus')) === true
    let gave = null
    let f6 = false
    const menuOpen = () => menuState().menuOpen?.windowId === front.windowId
    const k = { hasFocus, menuOpen, send, menuSeen: false }
    async function send(op, args, of) {
      what = of
      // Right before: still the selected tab, the page still focused.
      const m = await moved(front)
      if (m)
        throw failure(
          `${m.why} just before ${what} was sent, so it wasn't${f6 ? ' (F6 was)' : ''}.`,
          ERRORS.TAB_CHANGED,
        )
      if (!(await hasFocus()))
        throw failure(
          `the page in tab ${tabId} lost the keyboard focus just before ${what} was sent, so it wasn't${f6 ? ' (F6 was)' : ''}.`,
          ERRORS.FOCUS_ELSEWHERE,
        )
      k.menuSeen = menuAtStart || (menuState().shownInWindow.get(front.windowId) ?? 0) > shownBefore
      wanted?.()
      const sent = await host(op, { mark: front.mark, ...args }).catch((e) => {
        if (unanswered(e)) e.message += `: ${what} may have been sent all the same`
        throw e
      })
      const after = await moved(front)
      // It went to the window, but the tab it shows, or the window that has
      // the keyboard, changed meanwhile.
      const strayed = [
        after &&
          `${after.why} while it was being sent${after.selected ? `: tab ${after.selected} was selected then, and ${op === 'sendKey' ? 'the key' : 'some of it'} may have reached it instead` : ''}`,
        sent.focused === false &&
          `the browser's window lost the desktop's keyboard focus while it was being sent (${op === 'sendKey' ? 'the key' : 'it'} was sent to the browser's window all the same)`,
      ].filter(Boolean)
      return { ...sent, strayed: strayed.join('; and '), mayHaveReached: after?.selected }
    }
    try {
      // The page must have the keyboard focus: a key in the address bar (or
      // another of the browser's controls) would act on the wrong thing. F6
      // moves the focus from one part of the window to the next (the address
      // bar, the page, and any dialog open in another tab), so it is pressed
      // until the page has it. It goes to the page itself, so the element
      // the page had focused is given it back.
      // The focus follows a tab or window that was brought forward after a moment.
      let focus = await until(hasFocus, front.brought.length ? 1000 : 200)
      if (!focus) {
        const had = await askPage(tabId, 'focusedId')
        for (let i = 0; i < MAX_F6 && !focus; i++) {
          const m = await moved(front)
          if (m)
            throw failure(
              `${m.why} while the page was being given the keyboard focus, so ${what} wasn't sent${f6 ? ' (F6 was)' : ''}.`,
              ERRORS.TAB_CHANGED,
            )
          signal?.throwIfAborted()
          const r6 = await host('sendKey', { mark: front.mark, key: 'F6' })
          f6 = true
          if (r6.focused === false)
            throw failure(
              `the browser's window lost the desktop's keyboard focus while F6 was being sent; F6 was sent to the browser's window all the same, and where the focus went in it isn't known. So ${what} wasn't sent.`,
              ERRORS.KEYBOARD_ELSEWHERE,
            )
          const m2 = await moved(front)
          if (m2)
            throw failure(
              `${m2.why} while F6 was being sent${m2.selected ? `: tab ${m2.selected} was selected then, and may have got it` : ''}. So ${what} wasn't sent.`,
              ERRORS.TAB_CHANGED,
            )
          focus = await until(hasFocus, 500)
        }
        if (!focus)
          throw failure(
            `the page in tab ${tabId} doesn't have the keyboard focus (the browser's address bar or another of its controls has it), and F6, pressed ${MAX_F6} times, didn't move it there, so ${what} wasn't sent.`,
            ERRORS.FOCUS_ELSEWHERE,
          )
        const back =
          Number.isSafeInteger(had) && (await askPage(tabId, 'refocus', { id: had }, signal)) === true
        gave = `the browser's own controls (such as the address bar) had the keyboard focus, so F6 was pressed first to move it into the page${back ? ', and the element the page had focused was given it back' : ''}`
      }
      k.common = {
        ...(reloaded ? { loaded: reloaded } : {}),
        ...(front.brought.length ? { broughtForward: front.brought.join('; ') } : {}),
        ...(gave ? { focus: gave } : {}),
      }
      await use(k)
      return k
    } catch (e) {
      if (e.found)
        e.done = `nothing: ${what} wasn't sent${f6 ? ' (F6 was, to move the focus into the page)' : ''}`
      if (e.code === ERRORS.NO_ACCESS)
        e.message += ` So whether the page has the keyboard focus can't be checked, and ${what} wasn't sent.`
      if (e.code === ERRORS.KEYBOARD_ELSEWHERE && !/wasn't sent/.test(e.message))
        e.message = `${e.message.replace(/, so nothing was sent$/, '')}, so ${what} wasn't sent${f6 ? ' (F6 was)' : ''}.`
      throw e
    } finally {
      await unmark(front)
    }
  }

  const pressKey = (params, ctx = {}) =>
    oneKeyboard((release) => pressKeyNow(params, { ...ctx, release }), ctx.wanted)

  async function pressKeyNow({ tabId, key, activate = true }, { going, wanted, signal, release }) {
    if (typeof key !== 'string' || !key)
      throw invalid(
        'key must be a key name (Enter, Tab, Escape, ArrowDown...), one character, or a combination such as Control+A',
      )
    const { sym } = await host('keyCheck', { key })
    let sent
    const { hasFocus, menuSeen, common } = await atKeyboard(
      tabId,
      key,
      { activate, wanted, signal },
      async ({ send }) => {
        await going.start({ recs: await focusedReceivers(tabId) })
        sent = await send('sendKey', { key }, key)
      },
    )
    if (sent.strayed)
      return {
        tabId,
        done: `${key} (${sym}) was sent to tab ${tabId}'s window, but ${sent.strayed}. Whether tab ${tabId} got it isn't known.`,
        ...(sent.mayHaveReached ? { mayHaveReached: sent.mayHaveReached } : {}),
        ...common,
        ...(await where(tabId)),
      }
    let stillFocused
    const observed = await observedOf(going, {
      release: async () => ((stillFocused = await hasFocus().catch(() => null)), release()),
    })
    return {
      tabId,
      done: menuSeen
        ? `pressed ${key} (${sym}): a real key event, sent to tab ${tabId}'s window while it was the window's selected tab. A menu of the browser's own was seen open in that window during this call, so what in the window took the key isn't known`
        : `pressed ${key} (${sym}) in tab ${tabId}: a real key event, sent to its window while it was the window's selected tab, with the keyboard focus in the page`,
      ...common,
      note: `A key's effect can't be confirmed from here: check the page before relying on it.${stillFocused === false ? " After it, the page no longer has the keyboard focus (the key may have moved it out, as Tab does past the page's last control)." : ''}`,
      observed,
      ...(await where(tabId)),
    }
  }

  // ---------- type with real keys ----------
  // For what takes no synthetic input: an editor that goes by the keys, or a page that draws its
  // text itself. Without a ref, the text goes to whatever has the keyboard focus in the page.
  const PART = 500 // how many characters go at once, at most: then the focus is looked at again
  const SHOWN_MS = 30 // how long the page may take to show them once it has had their keys
  const STUCK_MS = 2000 // how long it may take over one key
  const LEFT_MS = 3000 // what is left of a call's time when no more is sent
  async function typeReal(
    { tabId, ref, text, clear = true, submit = false, activate = true },
    { going, wanted, signal, deadline } = {},
  ) {
    text = String(text ?? '').replace(/\r\n?/g, '\n')
    const chars = [...text]
    if (chars.some((c) => (c < ' ' && c !== '\n') || c === '\x7f'))
      throw invalid(
        "text can't hold control characters other than line breaks: press_key sends Tab and the like. Nothing was done.",
      )
    const a = ref == null ? null : await begin('type', ref, 'type', { text, clear, real: true }, signal)
    const field = a !== null && a.pre.kind !== 'unsupported'
    const over = field && clear !== false
    if (!text && !over)
      throw invalid('there is no text to type, and nothing that it would clear. Nothing was done.')
    await host('keyCheck', { key: 'Enter' })
    const count = `${chars.length} character${chars.length === 1 ? '' : 's'}`
    let recs = a?.recs
    let first // how what takes the keys was before them
    let last // and how it is now
    let typed = 0
    let due // how many keys it has had in all once it has had those sent so far
    let sent
    let entered // what became of Enter
    const look = (first) =>
      (a ? a.read('typed', { id: a.b.localId }) : ask(recs.at(-1), 'typed', { first })).catch((e) => {
        if (e.left) return { why: 'its element left the page', left: true }
        if (e.pageGone || e.gone) return { why: 'its page went away' }
        throw e
      })
    // Whether it did so before all of the keys: it may do so with the last one. Those that go to
    // another frame don't go down in this document. If it has come back, those that weren't heard
    // may have gone elsewhere.
    const strayed = () => {
      const { why, lost, reached, away, heard, downs } = last
      const all = due - first.keys
      return !why && (lost || (reached ? away && heard < all : downs - first.downs < all))
    }
    const astray = () => last.why ?? (last.reached && !strayed() ? null : 'the keyboard focus moved on')
    const right = (s) =>
      a?.pre.kind === 'text'
        ? s.matchesSet === true
        : field && editedRight(first, first.before, s, text, clear)
    // Until the page has had the keys sent so far, and shows the whole text if that can be told.
    // (Those that follow the focus into another frame aren't counted.)
    const arrived = () =>
      going.within(async () => {
        const whole = field && typed === chars.length
        let progress
        let since
        for (;;) {
          last = await look()
          const had = last.keys >= due
          if (last.why || (had && (!whole || !last.reached || right(last)))) return
          const now = `${last.keys} ${last.valueLength ?? last.stored?.length}`
          if (now !== progress) ((progress = now), (since = Date.now()))
          if (Date.now() - since >= (had || !last.reached ? SHOWN_MS : STUCK_MS)) return
          await sleep(5)
        }
      })
    async function use({ send, menuOpen }) {
      recs ??= await focusedReceivers(tabId)
      going.start({ recs })
      last = first = a ? await a.step('focus', { keys: { text, clear } }) : await look(true)
      // (A frame may hear only a moment later that it has the keyboard focus.)
      if (!last.reached) await until(async () => (last = await look()).reached || last.why, 500)
      if (astray())
        throw failure(
          `${ref ?? 'the page'} didn't take the keyboard focus${last.why ? ` (${last.why})` : ''}, so the text wasn't sent.${a ? ' If a click gives it that, click it with real: true, then type with real: true and tabId instead of ref.' : ''}`,
          ERRORS.FOCUS_ELSEWHERE,
        )
      if (menuOpen())
        throw failure(
          `a menu of the browser's own is open in tab ${tabId}'s window, and would take the keys: ${closeMenuHint(activate)}. So the text wasn't sent.`,
          ERRORS.FOCUS_ELSEWHERE,
        )
      due = last.keys
      do {
        const rest = typed ? 'the rest of the text' : 'the text'
        if (typed && (astray() || Date.now() > deadline - LEFT_MS))
          throw failure(
            `${astray() ?? "the call's time was up"} before ${rest} was sent, so it wasn't.`,
            astray() ? ERRORS.FOCUS_ELSEWHERE : ERRORS.EXPIRED,
          )
        const part = chars.slice(typed, typed + PART).join('')
        sent = await send('typePart', { text: part, select: over && !typed }, rest)
        typed += sent.typed
        due += sent.released
        if (sent.strayed) return
        await arrived()
      } while (typed < chars.length)
      if (!submit) return
      if (astray()) return void (entered = `no: ${astray()}, so Enter wasn't sent`)
      going.start({ recs })
      entered = await send('sendKey', { key: 'Enter' }, 'Enter').then(
        (r) =>
          r.strayed
            ? `not known: Enter was sent, but ${r.strayed}`
            : 'Enter was sent, as a real key: observed says what was seen of it',
        (e) => {
          if (e.found) throw e
          return `no: ${e.message}`
        },
      )
    }
    return oneKeyboard(async (release) => {
      const some = () => (typed === chars.length ? count : `${typed} of ${count}`)
      const { hasFocus, common } = await atKeyboard(
        tabId,
        'the text',
        { activate, wanted, signal },
        use,
      ).catch((e) => {
        if (sent && e.found)
          e.done = `sent ${some()} as real keys, and then ${waitingOn(e)}: it may have got some of them`
        else if (sent)
          e.message = `${e.message.replace(/\.?$/, '.')} Before that, ${some()} had been sent as real keys.`
        throw e
      })
      if (sent.strayed)
        return {
          tabId,
          done: `${some()} went to tab ${tabId}'s window as real keys, but ${sent.strayed}. Whether tab ${tabId} got them all isn't known.`,
          ...(sent.mayHaveReached ? { mayHaveReached: sent.mayHaveReached } : {}),
          ...common,
          ...(await where(tabId)),
        }
      let stillFocused
      let observed
      if (submit || going.wantsPage || !right(last)) {
        observed = await observedOf(going, {
          release: async () => ((stillFocused = await hasFocus().catch(() => null)), release()),
        })
        // Enter may well have the page empty the field: what counts is how it was before that.
        if (a && !submit) last = (await stateThen(a, going, () => look())) ?? last
      }
      const verified = right(last)
      const elsewhere = strayed()
      const unlike = last.left
        ? LEFT
        : last.why
          ? 'Its page went away as it was typed into.'
          : field
            ? "It doesn't hold exactly that now: the page may have changed or turned down the text (its own input handling)."
            : "What became of the text can't be confirmed from here: check the page before relying on it."
      const notes = [
        elsewhere &&
          'The keyboard focus moved on before it had all of the text, so some of that may have gone elsewhere. Check the page.',
        !verified && !elsewhere && unlike,
        !verified && stillFocused === false && 'The page no longer has the keyboard focus.',
      ].filter(Boolean)
      const value = verified || !field ? undefined : (last.value ?? last.text)
      const how = over
        ? ', replacing what it held'
        : field
          ? ', at the caret'
          : a && clear !== false && '; it is no text field, so nothing was cleared first'
      return {
        tabId,
        done: `typed ${count} with real keys ${a ? `into ${ref}` : 'where the page has the keyboard focus'}${how || ''}`,
        verified,
        ...common,
        ...(notes.length ? { note: notes.join(' ') } : {}),
        ...(typeof value === 'string' ? { value: value.slice(0, 200) } : {}),
        ...(submit ? { submitted: entered } : {}),
        ...(observed ? { observed } : {}),
        ...(await where(tabId)),
      }
    }, wanted)
  }
  // ---------- a real click ----------
  // X11 pointer events, built by host/desktop/x11.py and sent to the browser's window
  // (the one the mark names) with XSendEvent: the page gets them as from the
  // mouse (isTrusted true, with the user activation a click gives), at the
  // point in the events, without the pointer moving. The window's selected
  // tab gets them, whether the window is focused, covered or minimized.
  // First the pointer's hover is sent to the element's point, and the press
  // only once the element is seen to get it: that is what keeps the click
  // from landing on something else (the browser's own panels, a page in an
  // enclosing frame, a point that is off), which the page's covered check
  // can't see. The page may put something else there for the pointer, or move
  // the element, so that check comes again right before the press. A click's hover
  // is always cleaned up after. If nothing was pressed, a tab made its window's
  // selected tab for the click is switched back.
  //
  // A call that gives a button, modifiers or a count (gesture) presses with
  // pressButton, which a host older than it refuses rather than pressing the
  // left button; the hover carries no modifier, and no key is pressed. A
  // double click is two press and release pairs, to the same point; the
  // second goes only if, 50 ms or more after the first was sent, what the
  // browser shows (not the page) gives no reason to stop, and less than
  // 200 ms have passed. It goes to whatever is at the point by then.
  const HOVER = new Set([
    'pointerover',
    'pointerenter',
    'mouseover',
    'mouseenter',
    'pointermove',
    'mousemove',
  ])
  const PRESS = ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']
  const LAST = { left: 'click', middle: 'auxclick', right: 'auxclick' } // what ends the wait after a button's press
  const X_BUTTON = { left: 1, middle: 2, right: 3 }
  const HOVER_MS = 1500 // how long the hover may take to reach the element
  const HOVER_AGAIN_MS = 400 // the hover is sent again this often meanwhile (a tab just selected may not be drawn yet)
  const FRAMES_MS = 50 // how long the page may take to hear that it scrolled, or that the pointer moved: its next frame, if it is drawn
  const DRAWN_MS = 100 // how long a page just brought forward may take to be drawn, if it is at all
  const CLICK_MS = 1000 // how long the click may take to reach it after the press
  const untilSeen = (fn, ms) => until(fn, ms, 5) // the page is asked for either this often
  const SECOND_AFTER_MS = 50 // a double click's check, no sooner than this after the first pair was sent
  const SECOND_WITHIN_MS = 200 // and its second pair only before this
  // The desktop counts a press this soon after another at about the same point as part
  // of a double click, so a new click there waits until that is over.
  const APART_MS = 500
  let pressed = { x: NaN, y: NaN, at: 0 } // the last press

  // Sends the pointer's hover to an element until the element is seen to get it, then has
  // press send what follows there. Without press (hover) the pointer stays there. What it
  // gives is what press gets too: { front, point, pixel, seen } and what becomes of it.
  async function pointAt(a, ref, { at, activate, going, signal, windows = false, ready }, press) {
    const tabId = a.tabId
    const not = press ? `${ref} wasn't clicked` : `the pointer wasn't put over ${ref}`
    const nothing = press ? ' Nothing was pressed or clicked.' : ''
    const p = {
      front: await toFront(tabId, activate, press ? 'nothing was clicked' : 'the pointer was sent nowhere', {
        keyboard: false,
      }),
      point: null, // where in the element, and on the screen
      pixel: null, // the same, for the host
      record: null, // the element's record, as last read
      menuCancelled: null, // whether the page cancelled contextmenu, once a read showed one
      pressing: false,
      gone: false, // the page couldn't be asked any more after the press
      silent: false, // ...but is there: it is busy, or waiting on a dialog
      cleanup: null, // why the hover couldn't be cleaned up after
      // The element's record so far, or null once it can't be had: its page is gone (it
      // navigated or closed) or silent.
      seen: () =>
        a.read('realSeen').then(
          (r) => ((p.silent = false), keep(r)),
          (e) => ((p.silent = e.code === ERRORS.PAGE_TIMEOUT || !!e.found), null),
        ),
    }
    function keep(r) {
      if (r) p.record = r
      if (r && r.menuCancelled !== null) p.menuCancelled = r.menuCancelled
      return r
    }
    const { front } = p
    let armed = false
    let hovering = false
    let failed = null
    let taker // what in the element takes the click where it is first aimed, or null: all that may
    // A label over the element gets the pointer, and passes a click on to it.
    const aim = async () => {
      const point = await screenPoint(a, ref, at, press && taker).catch((e) => {
        if (!e.code) e.message = `${not}: ${e.message}.${nothing}`
        throw e
      })
      p.point = point
      if (taker === undefined) taker = point.taken ?? null
      await a.read('realArm', { id: point.label ?? a.b.localId, ...point.inDoc })
      armed = true
      p.pixel = { x: point.x, y: point.y }
      if (press && Math.hypot(point.x - pressed.x, point.y - pressed.y) < 10)
        await sleep(pressed.at + APART_MS - Date.now())
    }
    try {
      // A page never shown before learns with its first frames where it is: the browser may
      // put a bar of its own above it then.
      if (front.brought.length) await Promise.race([a.read('drawn').catch(() => {}), sleep(DRAWN_MS)])
      await aim()
      const m = await moved(front)
      if (m)
        throw failure(
          `${m.why} before ${press ? 'the click' : 'the hover'} was sent, so nothing was sent.`,
          ERRORS.TAB_CHANGED,
        )
      await ready?.()
      const watch = () => going.start(a, { windows })
      if (going.wantsPage || !press) await watch() // what the hover sets off shows there too
      let sentAt = 0
      let cameAt = null // when it was first seen there
      let over // what is over the element by now, if it got the hover
      const hovered = await untilSeen(async () => {
        if (Date.now() - sentAt >= HOVER_AGAIN_MS) {
          signal?.throwIfAborted()
          hovering = true
          await host('pointer', { mark: front.mark, action: 'hover', ...p.pixel })
          sentAt = Date.now()
        }
        const s = await p.seen()
        if (!s?.moved) {
          if (!s?.events.some((e) => HOVER.has(e.type))) return
          if (!press) return true
          cameAt ??= Date.now()
          if (!s.events.some((e) => e.type === 'pointermove') && Date.now() - cameAt < FRAMES_MS) return
          // (A mouse event says where in whole pixels only.)
          const came = s.events.findLast((e) => e.type.startsWith('pointer'))
          const [now] = await Promise.all([stillThere(a, ref, { ...p.point, came }, at, taker), watch()])
          if (now.ok) {
            p.point.where = now.where ?? p.point.where
            return true
          }
          over = now.why ?? 'it moves away each time'
        }
        // It may be elsewhere by now, or free again in a moment.
        cameAt = null
        await aim().then(
          () => (sentAt = 0),
          (e) => {
            if (e.code) throw e
          },
        )
      }, HOVER_MS)
      if (!hovered) {
        if (over)
          throw failure(
            `${not}: as the pointer came over it, that changed what is there: ${over}.${nothing}`,
            ERRORS.NOT_REACHED,
          )
        const why =
          menuState().menuOpen?.tabId === tabId
            ? `A menu of the browser's own was last seen open for this tab, and it takes the pointer while it is open: ${closeMenuHint(activate)}.`
            : "Something of the browser's own, or of a page, may be over it."
        throw failure(
          `${not}: the browser's window doesn't see it at its point (${p.point.x}, ${p.point.y} on the screen): the pointer's hover, sent there, didn't reach it. ${why}${nothing}`,
          ERRORS.NOT_REACHED,
        )
      }
      const m2 = await moved(front)
      if (m2)
        throw failure(
          `${m2.why} after the pointer's hover was sent${press ? ', so nothing was pressed or clicked' : ''}.`,
          ERRORS.TAB_CHANGED,
        )
      await press?.(p)
      return p
    } catch (e) {
      failed = e
      if (e.left && hovering && !p.pressing)
        e.message = `${not}: as the pointer came over it, it left the page.${nothing} Take a new snapshot.`
      if (e.code === ERRORS.NOT_REACHED) {
        const unshown = await unshownNote(tabId, front.windowId, isAgentsWindow)
        if (unshown) e.message = `${e.message} ${unshown}`
      }
      throw e
    } finally {
      if (p.pressing) pressed = { ...p.pixel, at: Date.now() }
      if (hovering && (press || failed))
        p.cleanup = await host('pointer', { mark: front.mark, action: 'unhover' }).then(
          () => null,
          (e) => e.message,
        )
      if (armed && !p.gone) p.gone = !keep(await a.read('realDisarm').catch(() => null))
      if (failed && front.brought.length) {
        // Nothing pressed: the tab selected before is selected again, unless
        // the window switched tabs meanwhile.
        let back = ''
        if (!p.pressing && front.before != null && switchCount(front.windowId) === front.switches) {
          back = await browser.tabs.update(front.before, { active: true }).then(
            () =>
              `; ${press ? 'nothing was pressed, so ' : ''}tab ${front.before}, selected before, was selected again`,
            () => `; tab ${front.before}, selected before, couldn't be selected again`,
          )
        }
        failed.message = `${failed.message} (Tab ${tabId} had been made its window's selected tab for ${press ? 'the click' : 'that'}${back}.)`
      }
      if (failed && p.cleanup) failed.message = cleanupFailure(failed.message, p.cleanup)
      await unmark(front)
    }
  }

  const realClick = (a, ref, ctx) =>
    oneKeyboard((release) => realClickNow(a, ref, { ...ctx, release }), ctx.wanted)

  async function realClickNow(a, ref, { wanted, release, gesture: g = null, ...ctx }) {
    const { activate, going } = ctx
    const tabId = a.tabId
    const last = LAST[g?.button ?? 'left']
    const double = g?.count === 2
    let guard = null
    let after
    let pairs // press and release pairs the host acknowledged sending
    let stopped = null // why a double click's second pair wasn't sent
    let unsure = null // why it isn't known whether the second pair went
    let gap = null // ms from the first pair's dispatch to the second's
    const shownBefore = menuState().menusShown
    async function press(p) {
      const { front, pixel } = p
      const pair = g
        ? { action: 'pressButton', button: g.button, modifiers: g.modifiers }
        : { action: 'press' }
      wanted?.()
      p.pressing = true
      const t0 = performance.now()
      await host('pointer', { mark: front.mark, ...pair, ...pixel }).catch((e) => {
        // An older host or helper refuses pressButton as an action it
        // doesn't know, before anything is sent.
        if (g && e.code === ERRORS.BAD_REQUEST && e.message === 'bad pointer action') {
          p.pressing = false
          e.message = `nothing was pressed: the native host is older than the add-on and doesn't know this kind of press (it answered "${e.message}"). Turn Agent Bridge off and on in about:addons, which starts the native host anew, then try again.`
        } else if (g && e.code === ERRORS.BAD_REQUEST && e.message === 'bad pointer request') {
          // The host knew it; the helper it starts from host/desktop/x11.py didn't.
          p.pressing = false
          e.message = `nothing was pressed: the native host's helper (host/desktop/x11.py) is older than the add-on and doesn't know this kind of press (it answered "${e.message}"). It is started from the file on disk, so the checkout the host runs from needs updating.`
        } else
          e.message = `the press and release for ${ref} couldn't be sent (${e.message}); whether they reached its window isn't known.`
        throw e
      })
      pairs = 1
      after = await moved(front)
      if (double) {
        // What the add-on can see without asking the page, no sooner than
        // 50 ms after the first pair was sent.
        await sleep(SECOND_AFTER_MS - (performance.now() - t0))
        const notWanted = () => {
          try {
            wanted?.()
            return null
          } catch (e) {
            return e.code === ERRORS.EXPIRED
              ? "the command's deadline passed"
              : 'Agent Bridge was turned off, or its connection to the native host ended'
          }
        }
        const m3 = after ?? (await moved(front))
        stopped = m3?.why ?? (await guard.why()) ?? notWanted()
        const ms = Math.round(performance.now() - t0)
        if (!stopped && ms >= SECOND_WITHIN_MS)
          stopped = `${ms} ms had passed since the first was sent, and the second goes only within ${SECOND_WITHIN_MS} ms`
        if (!stopped) {
          gap = ms
          await host('pointer', { mark: front.mark, ...pair, ...pixel }).then(
            () => (pairs = 2),
            (e) => (unsure = e.message),
          )
          after = await moved(front)
        }
      }
      // Until the last event comes, or the page can't be asked any more.
      const want = pairs === 2 ? 'dblclick' : last
      await untilSeen(async () => {
        const s = await p.seen()
        if (!s) return (p.gone = true)
        return s.events.some((e) => e.type === want)
      }, CLICK_MS)
    }
    const { front, point, record, menuCancelled, gone, silent, cleanup } = await pointAt(
      a,
      ref,
      { ...ctx, windows: !!g, ready: async () => double && (guard = await secondClickGuard(a, ref)) },
      press,
    ).finally(() => guard?.stop())
    const events = (record?.events ?? []).filter((e) => !HOVER.has(e.type))
    // A plain real click lists each press event once, as it always has; a
    // gesture's, the record as it came.
    const received = g ? events.map((e) => e.type) : PRESS.filter((t) => events.some((e) => e.type === t))
    const observed = await observedOf(going, { windows: !!g, release })
    const place = `${point.where} (${point.x}, ${point.y} on the screen)`
    const it = point.label ? 'its label' : 'the element'
    // The page went away (navigated or closed) before it said whether the
    // element got the rest: what it was seen to get is all that is known.
    const left =
      !received.includes(double ? 'dblclick' : last) && (gone || observed.navigated || observed.closed)
    // A tab closed as the click went (its page went away, which is said), or a
    // new tab opened by this click and selected before the pointer reply came
    // back, is this click's own effect rather than another tab getting it.
    const doneEvent = double && pairs === 2 ? 'dblclick' : last
    if (
      after &&
      ((after.closed && (left || received.includes(last))) ||
        (after.selected != null &&
          received.includes(doneEvent) &&
          observed.newTabs.some((t) => t.tabId === after.selected)))
    ) {
      after = null
    }
    const changed = after
      ? `; but ${after.why} while it was being sent${after.selected ? `: tab ${after.selected} was selected then, and the click may have reached it instead` : ''}`
      : ''
    const notes = [CLICK_NOTE]
    const unshown =
      !left && !received.includes('pointerdown') && (await unshownNote(tabId, front.windowId, isAgentsWindow))
    if (unshown) notes.push(unshown)
    let done
    // The page went away, or is there and stopped answering.
    const away =
      silent && !observed.navigated && !observed.closed
        ? 'its page stopped answering (it may be busy, or waiting on a dialog)'
        : 'its page went away (the tab navigated or closed)'
    if (double)
      done = doubleDone(ref, g, place, it, events, { pairs, gap, stopped, unsure, away: gone ? away : null })
    else {
      const sent = `${g && g.button !== 'left' ? `a real ${g.button}-button` : 'a real'} press and release (X11 events) were sent to ${ref}'s window ${place}${g ? heldOf(g) : ''}, once ${it} was seen to get the pointer's hover there`
      done = left
        ? `${sent}; by then ${it} had got ${received.length ? received.join(', ') : "none of the press's events"}, and then ${away} before it could be asked for the rest`
        : !received.includes('pointerdown')
          ? `${sent}, but ${it} got no press${received.length ? ` (only ${received.join(', ')})` : ''}: something else may have got the click`
          : g && !received.includes(last)
            ? // Its press, but not what makes it a click: no gesture is named.
              `${sent}; ${it} got ${received.join(', ')} but no ${last}`
            : g
              ? `${g.button === 'left' ? 'clicked' : `${g.button}-clicked`} ${ref}${heldOf(g)} with a real click: X11 button ${X_BUTTON[g.button]} press and release events, sent to its window ${place} once ${it} was seen to get the pointer's hover there; the pointer itself wasn't moved`
              : `clicked ${ref} with a real click: X11 button press and release events, sent to its window ${place} once ${it} was seen to get the pointer's hover there; the pointer itself wasn't moved`
      if (!left && received.includes('pointerdown') && !received.includes(last))
        notes.push(
          `${it[0].toUpperCase()}${it.slice(1)} got ${received.join(', ')} but no ${last} (the page may have removed or moved it on the press, or the ${last} went to what holds both the press and the release).`,
        )
    }
    if (g && pairs) {
      const mismatch = modifierNote(events, g, left || gone ? away : null)
      if (mismatch) notes.push(mismatch)
      // The desktop counts presses close together in time and place, whoever made them.
      const counted = Math.max(0, ...events.filter((e) => e.type === 'mousedown').map((e) => e.detail))
      if (counted > pairs)
        notes.push(
          `The browser counted ${pairs === 1 ? 'this press' : 'these presses'} together with one that came just before at the same spot (mousedown carries detail ${counted}), so the page may take ${pairs === 1 ? 'it as part of a double click' : 'them as a triple click'}.`,
        )
    }
    if (cleanup)
      notes.push(
        `The pointer's hover couldn't be cleaned up after (${cleanup}): the page may count the pointer as still over the element until the real pointer moves.`,
      )
    return {
      tabId,
      done: done + changed,
      received,
      ...(g?.button === 'right'
        ? { contextMenu: realContextMenu(tabId, g, { menuCancelled, gone, away, shownBefore, activate }) }
        : {}),
      verified: false,
      ...(after?.selected ? { mayHaveReached: after.selected } : {}),
      ...(front.brought.length ? { broughtForward: front.brought.join('; ') } : {}),
      note: notes.join(' '),
      observed,
      ...(await where(tabId)),
    }
  }

  // A real double click's done: "double click" only if the element's record
  // shows a trusted dblclick with detail 2; otherwise what it got.
  function doubleDone(ref, g, place, it, events, { pairs, gap, stopped, unsure, away }) {
    const clicks = events.filter((e) => e.type === 'click').length
    const dbl = events.some((e) => e.type === 'dblclick' && e.detail === 2)
    const asked = `requested a double click on ${ref}${heldOf(g)}`
    const got = `${ref}'s record shows ${clicks === 0 ? 'no click' : clicks === 1 ? 'one click' : `${clicks} clicks`}${pairs === 2 ? (dbl ? ' and a dblclick' : ' and no dblclick') : ''}${away ? ` (${away} before it could be asked for the rest)` : ''}`
    if (unsure)
      return `${asked}; sent the first of the two press and release pairs (X11 events) to its window ${place}, once ${it} was seen to get the pointer's hover there. The request for the second failed (${unsure}), so whether that pair reached the window isn't known, and nothing was sent again. ${got}`
    // Two clicks and the dblclick on the ref: a dblclick alone can be the
    // first press counted with a click that came just before it.
    if (pairs === 2 && dbl && clicks >= 2)
      return `double-clicked ${ref}${heldOf(g)} with a real double click: two X11 button press and release pairs, sent to its window ${place}, the first once ${it} was seen to get the pointer's hover there and the second ${gap} ms after the first; ${got}; the pointer itself wasn't moved`
    if (pairs === 2)
      return `${asked}; sent both press and release pairs (X11 events) to its window ${place}, the first once ${it} was seen to get the pointer's hover there and the second ${gap} ms after the first, to the same point and whatever was there by then. ${got}: no double click was observed on it`
    return `${asked}; sent one of the two press and release pairs (X11 events) to its window ${place}, once ${it} was seen to get the pointer's hover there. ${got}. The second pair wasn't sent: ${stopped}`
  }

  // A real right click's contextMenu: what the page did with contextmenu,
  // then what the browser reported about a menu of its own for the tab.
  function realContextMenu(tabId, g, { menuCancelled, gone, away, shownBefore, activate }) {
    const page =
      menuCancelled === true
        ? 'the page cancelled contextmenu'
        : menuCancelled === false
          ? "the page didn't cancel contextmenu"
          : menuCancelled === 'pending'
            ? "the page's contextmenu outcome could not be read (its handlers were still running when the record was read, as when one waits on a dialog)"
            : gone
              ? `the page's contextmenu outcome could not be read (${away} before it could be)`
              : `the element's record is complete and holds no contextmenu${g.modifiers.includes('Shift') ? " (with Shift held, the browser doesn't send it to the page)" : ''}`
    const own =
      menuState().menuOpen?.tabId === tabId
        ? `a menu of the browser's own is open for this tab (last seen open); it stays until closed, over other windows too, and screenshot doesn't show it: ${closeMenuHint(activate)}`
        : (menuState().shownForTab.get(tabId) ?? 0) > shownBefore
          ? "a menu of the browser's own was shown for this tab and hidden again"
          : "no menu of the browser's own was seen open for this tab"
    return `${page}; ${own}`
  }
  return {
    where,
    commands: {
      scroll,
      press_key: pressKey,
      click,
      click_at: click,
      hover,
      type,
      type_real: typeReal,
      select_option: selectOption,
      set_checked: setChecked,
      upload_file: uploadFile,
      evaluate,
    },
  }
}
