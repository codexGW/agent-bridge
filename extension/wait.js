import { sleep } from './desktop.js'
import { ERRORS } from './protocol.js'
import { linesOf } from './pages.js'

// wait: until a text shows on a page or no longer does, until an element is gone, until the
// page or an element isn't as it was last shown, or until a download has ended. The page tells
// of its next change, and is read again then. What changes with nothing changed in its DOM,
// such as the value of a field, is found within a second or so, as it is read that often
// anyway.
const LEFT_MS = 8_000 // what is left of the call's time for a last look and to return the page
const LINES = 5 // the most lines of the page that the result has
const invalid = (message) => Object.assign(Error(message), { code: ERRORS.INVALID_REQUEST })

// A text as it is looked for: in any case, and with spaces only between letters or digits,
// as punctuation may be in an element of its own.
const MARK = /[^\p{L}\p{N} ]/u
const plain = (s) =>
  String(s)
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/ ?([^\p{L}\p{N} ]) ?/gu, '$1')
    .trim()

// The items of an outline, but for the page's title, in which one of the texts begins. It
// may go on through the next ones.
function holding(items, texts) {
  let all = ''
  const parts = []
  for (const item of items) {
    const own = plain([item.text, item.name, item.value].filter(Boolean).join(' '))
    if (!own || item.role === 'RootWebArea') continue
    if (all && !MARK.test(all.at(-1)) && !MARK.test(own[0])) all += ' '
    parts.push({ item, at: all.length })
    all += own
  }
  const found = new Set()
  for (const text of texts)
    for (let n = 0, at = all.indexOf(text); at >= 0 && n < LINES; n++, at = all.indexOf(text, at + 1))
      found.add(parts.findLast((part) => part.at <= at).item)
  return items.filter((item) => found.has(item)).slice(0, LINES)
}

// A line that holds one of the texts: if it is long, how it begins and what is around that.
function shortly(line, texts) {
  const at = Math.max(...texts.map((text) => line.toLowerCase().indexOf(text.toLowerCase())))
  return at < 150 ? line.slice(0, 200) : `${line.slice(0, 60)}… …${line.slice(at - 40, at + 100)}`
}

// Of an outline's lines, an element's and those of what it holds.
function linesUnder(ref, lines) {
  const depth = (line) => line.search(/\S/)
  const from = lines.findIndex((line) => line.includes(` [ref=${ref}]`))
  if (from < 0) return null
  const to = lines.findIndex((line, i) => i > from && depth(line) <= depth(lines[from]))
  return lines.slice(from, to < 0 ? undefined : to)
}
// What counts as a change of them: not where they stand, nor what has the focus, nor that
// an element gave way to one just like it.
const content = (lines) => lines.map((l) => l.trim().replace(/ \[ref=e\d+\]| \(focused\)/g, '')).join('\n')

// What was waited for, and how it is, was then and wasn't in the end, in a result's words.
function words({ ref, text, gone, begun }) {
  if (begun?.length)
    return [begun.length > 1 ? 'the downloads' : 'the download', 'had ended', 'ended', "hadn't ended"]
  if (begun) return ['no download', '', '', 'began']
  const sought = text?.map((t) => JSON.stringify(t)).join(gone ? ' and ' : ' or ')
  const what = sought ? `${sought}${ref == null ? '' : ` in ${ref}`}` : (ref ?? 'the page')
  if (gone) return [what, "doesn't show", 'no longer showed', 'still showed']
  if (text) return [what, 'shows', 'showed', "didn't show"]
  return [what, 'has changed since it was last shown', 'changed', "didn't change"]
}

// acted: when the last call that acted on the tab began, if there was one.
export function createWait(browser, pages, { load, downloads }, where) {
  return async function wait(
    { tabId, ref, text, gone = false, download = false, seconds = 20 },
    { going, deadline, signal, acted },
  ) {
    if (download && (text || gone || ref != null))
      throw invalid("download can't go with text, gone or ref: wait for one thing at a time.")
    if (text !== undefined && !(Array.isArray(text) && text.length && text.every(plain)))
      throw invalid('text must be a list of texts, none of them empty.')
    if (gone && !text && ref == null) throw invalid('gone needs text or ref: what is to be gone.')
    const loaded = !download && (await pages.loadIfUnloaded(tabId, load, signal))
    const began = Date.now()
    const end = Math.min(began + seconds * 1000, (deadline ?? Infinity) - LEFT_MS)
    const texts = text?.map(plain)
    const last = texts || gone ? null : pages.lastLook(tabId)
    // For a text, only what can be acted on needs a ref. To compare, the page is read as it
    // was last shown.
    let fewRefs = last === null || !!(last?.lines && last.interactive)
    const as = last === null ? { urls: false, whole: true } : { urls: last?.urls }
    let before = last?.lines && (ref == null ? last.lines : linesUnder(ref, last.lines))
    before &&= content(before)
    let showing = [] // the items that hold one of the texts
    let blank = false // whether a new page has nothing to show yet

    // Whether it is as is waited for.
    function met({ tab, items, top }) {
      const another = ref == null && !!last && last.documentId !== top.documentId
      blank = ref == null && items.length < 2 && (another || tab.status === 'loading')
      if (blank && (gone || Date.now() < end)) return false
      if (texts) showing = holding(items, texts)
      if (texts) return !showing.length === gone
      if (gone) return items.every((item) => item.note !== undefined)
      if (another) return true
      const now = content(linesOf(items))
      before ??= now
      return now !== before
    }

    async function look(until) {
      const busy = new Map()
      let problem
      for (let first = true; ; first = false) {
        until.throwIfAborted()
        const change = pages.changed(tabId)
        const tab = await browser.tabs.get(tabId).catch(() => null)
        if (!tab) return { closed: true }
        // Without this, a page that isn't selected may draw nothing at all.
        if (!tab.active) browser.tabs.warmup(tabId).catch(() => {})
        let ms = 0
        try {
          const page = await pages.read(tabId, { ref, fewRefs, ...as, busy, tell: true }, until)
          if (met(page)) return { first, gaps: page.gaps }
          ms = page.ms
          problem = null
        } catch (e) {
          if (e.code === ERRORS.STALE_REF && (gone || !texts)) {
            showing = []
            return { first, left: true }
          }
          const comingIn = e.code === ERRORS.NO_ACCESS && tab.status === 'loading'
          if (e.code && e.code !== ERRORS.PAGE_TIMEOUT && !comingIn) throw e
          // It may just be too large to be read so.
          if (!e.code && last === null) fewRefs = false
          problem = e
        }
        const now = Date.now()
        if (now >= end) return { late: true, problem }
        const next = problem ? 250 : Math.min(5000, Math.max(1000, 10 * ms))
        await Promise.race([change, sleep(Math.min(next, end - now))])
        // The longer it changes all the time, the less often it is read.
        const pause = Math.min(1000, Math.max(50, 5 * ms, (now - began) / 50))
        await sleep(Math.min(end, now + pause) - Date.now())
      }
    }

    // Until all that began since the tab was last acted on have ended, or the next one has.
    async function saved() {
      for (let first = true; ; first = false) {
        const next = downloads.next()
        const begun = downloads.since(acted ?? began)
        if (begun.length && begun.every((d) => d.over)) return { first, begun }
        const more = end - Date.now()
        if (more <= 0) return { late: true, begun }
        await Promise.race([next, sleep(more)])
      }
    }

    const waited = () => `waited ${((Date.now() - began) / 1000).toFixed(1)} s`
    const over = going.within(download ? saved : look)
    const { first, gaps, left, late, problem, closed, begun } = await over.catch((e) => {
      if (e.found) e.done = `${waited()}, until a dialog opened that is over the page, or may be`
      throw e
    })
    const took = waited()

    const [what, is, was, never] = words({ ref, text, gone, begun })
    const files = await downloads.named(begun ?? [])
    const partly = gone && gaps?.length > 0
    const unread = problem
      ? `At last, the page couldn't be read: ${problem.message}`
      : late && blank && 'The page is still loading, and shows nothing yet.'
    const note = [
      left && `${ref} has left the page.`,
      first && gone && !left && 'If it was still to come, wait for what comes after it.',
      partly && `It may show in what couldn't be read of the page: ${[...new Set(gaps)].join('; ')}.`,
      unread,
    ]
      .filter(Boolean)
      .join(' ')
    return {
      tabId,
      done: closed
        ? `${took}, until the tab closed`
        : late
          ? `${took}, and ${what} ${gone && unread ? 'may still show' : never}`
          : first
            ? `didn't have to wait: ${what} ${is}`
            : `${took} until ${what} ${was}`,
      verified: !closed && !late && !partly && !files.downloads?.some((d) => d.state !== 'complete'),
      ...files,
      ...(showing.length && {
        found: showing.map((item) => shortly(linesOf([{ ...item, d: 0 }])[0].slice(2), text)),
      }),
      ...(note && { note }),
      ...(loaded && { loaded }),
      ...(await where(tabId)),
    }
  }
}
