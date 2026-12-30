// Reading pages: a tab's frames, the page receivers, snapshot and screenshot.
//
// How a page is read:
// 1. Firefox lists the tab's frames (webNavigation.getAllFrames): each
//    document's frame id, parent, document id and address.
// 2. The first time a document is read, the four receiver scripts are injected
//    into exactly that document (by its document id), in the add-on's
//    isolated world. Later reads ask that receiver over tabs.sendMessage,
//    addressed to the same frame and document.
// 3. The records come back one line each, and frames are read where their
//    Iframe line is, with refs that work like the page's own.
// Whatever Firefox refuses to inject into is reported with Firefox's reason.
import { createRefs } from './refs.js'
import { dialogs as defaultDialogs } from './dialogs.js'
import { ERRORS } from './protocol.js'

const RECEIVER_FILES = [
  'receiver/outline.js',
  'receiver/actions.js',
  'receiver/watch.js',
  'receiver/entry.js',
]
export const PAGE_MS = 5_000 // the longest a page may take to answer
const LATE_MS = 100 // ...and how long its answer may still be on its way once it has gone away
// A snapshot's budgets: documents, nodes, the walker's time (all of it well
// under the time a page has to answer), outline size and work for names and
// values per document.
const MAX_DOCS = 30
const MAX_NODES = 100_000
const DOC_CPU_MS = 1_000
const TOTAL_CPU_MS = 3_000
const DOC_BYTES = 16 << 20
const DOC_WORK = 1_000_000
// The most pixels a screenshot has on either side: most image-reading models take no more.
const MAX_SIDE = 8_000

const failure = (message, code, more = {}) => Object.assign(new Error(message), code ? { code } : {}, more)
const reason = (e) => String(e?.message || e).slice(0, 300)
const invalid = (message) => failure(message, ERRORS.INVALID_REQUEST)
// For a read that another can stand in for: null, unless its error has a code.
const orNull = (e) => {
  if (e.code) throw e
  return null
}
export const stale = (ref, why = 'its element or page is gone') =>
  failure(`ref ${ref} is stale: ${why}; take a new snapshot`, ERRORS.STALE_REF)

// ---------- text ----------
// The lines of next that weren't in prev ("+") and those of prev no longer in
// next ("-"), compared without indentation and counting duplicates; moved:
// none added or gone, but the lines as they are (indentation and order)
// differ, as when a table is sorted or an item moves to another list.
export function diffLines(prev, next) {
  const count = (arr) => {
    const m = new Map()
    for (const l of arr) m.set(l.trim(), (m.get(l.trim()) ?? 0) + 1)
    return m
  }
  const before = count(prev)
  const after = count(next)
  const pick = (lines, other, mark) => {
    const seen = new Map()
    const out = []
    for (const l of lines) {
      const k = l.trim()
      seen.set(k, (seen.get(k) ?? 0) + 1)
      if (seen.get(k) > (other.get(k) ?? 0)) out.push(mark + l)
    }
    return out
  }
  const added = pick(next, before, '+ ')
  const removed = pick(prev, after, '- ')
  const moved =
    !added.length && !removed.length && (prev.length !== next.length || prev.some((l, i) => l !== next[i]))
  return { added, removed, moved }
}

// Joins whole lines under maxChars, noting a cut.
export function capLines(lines, maxChars, hint) {
  const out = []
  let chars = 0
  for (const l of lines) {
    if (chars + l.length > maxChars)
      return { text: [...out, `… truncated at ${maxChars} characters (${hint})`].join('\n'), cut: true }
    out.push(l)
    chars += l.length + 1
  }
  return { text: out.join('\n'), cut: false }
}

const quote = (s) => `"${String(s).replaceAll('"', "'")}"`
// interactive snapshots: a row's controls share a line. The row's first
// control usually carries the row's whole description (a mail list's
// checkbox: sender, subject, date, snippet), so its name is shortened to 80
// characters and the others' to 40 (every name is shown, shortened only).
const ROW_NAME_CHARS = 80
const ROW_LATER_NAME_CHARS = 40
const clipName = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s)

// Of a page read with few refs, what an interactive outline has: the items with
// an id, each as deep as there are such ones around it.
function listedOf(items) {
  const around = [] // the depths of those among all items
  const listed = []
  for (const x of items) {
    while (around.at(-1) >= x.d) around.pop()
    if (x.id !== undefined) listed.push({ ...x, d: around.push(x.d) - 1 })
  }
  return listed
}

// The lines of an outline. interactive: the controls of a row share one, the
// first control's name the longest.
export function linesOf(items, interactive) {
  const lines = []
  let rowAt = null // the row being put on one line { row, at, control }
  for (const x of items) {
    const start = `${'  '.repeat(x.d)}- `
    if (rowAt && x.row !== rowAt.row) rowAt = null
    if (x.note !== undefined || x.text !== undefined) {
      lines.push(start + (x.note !== undefined ? `(${x.note})` : `text: ${x.text}`))
      continue
    }
    const inRow = interactive && x.row
    const first = x.control && !rowAt?.control
    const shown = !inRow ? x.name : clipName(x.name ?? '', first ? ROW_NAME_CHARS : ROW_LATER_NAME_CHARS)
    let line = `${x.role}${shown ? ` ${quote(shown)}` : ''}`
    if (x.ref) line += ` [ref=${x.ref}]`
    if (x.value !== undefined) line += ` value=${quote(x.value)}`
    if (x.url) line += ` url=${x.url}`
    for (const s of x.states ?? []) line += ` (${s})`
    if (x.limit) line += ` (${x.limit})`
    if (!inRow) {
      lines.push(start + line)
      continue
    }
    if (rowAt) lines[rowAt.at] += ` | ${line}`
    else {
      rowAt = { row: x.row, at: lines.length }
      lines.push(`${start}row: ${line}`)
    }
    rowAt.control ||= x.control
  }
  return lines
}

export function createPages(browser, dialogs = defaultDialogs) {
  const { local } = browser.storage
  const refs = createRefs(local)
  const receivers = new Map() // documentId -> { receiverId, tabId, frameId, documentId, suspended }
  // A frame's document id -> its frame element as the enclosing document's
  // snapshot showed it: { tabId, frameId, documentId, localId } of that document.
  const owners = new Map()
  const baselines = new Map() // tabId -> { key, lines }: what the last snapshot showed, for diff
  // tabId -> the whole page as last shown, for an action's diff: { documentId, lines (in
  // full; null if it couldn't be read so), complete (whether that is all of it),
  // interactive and urls (the outline it was), listed (its changes were shown since) }.
  const looks = new Map()
  const changes = new Map() // tabId -> its next change (see changed), if one is waited for

  // A promise of a tab's next change, as told by a page in it that was read with tell.
  function changed(tabId) {
    if (!changes.has(tabId)) changes.set(tabId, Promise.withResolvers())
    return changes.get(tabId).promise
  }
  function tell(tabId) {
    changes.get(tabId)?.resolve()
    changes.delete(tabId)
  }

  function forgetDocument(documentId) {
    receivers.delete(documentId)
    owners.delete(documentId)
    refs.forgetDocument(documentId)
  }

  function resume(rec) {
    rec.suspended = false
    refs.resumeDocument(rec.documentId)
  }

  // What receivers report: a page that changed, or that leaves for the back/forward cache
  // or comes back from it.
  browser.runtime.onMessage.addListener((msg, sender) => {
    if (sender.id !== browser.runtime.id || !sender.tab || typeof msg?.receiverId !== 'string') return
    tell(sender.tab.id)
    const r = [...receivers.values()].find(
      (x) => x.receiverId === msg.receiverId && x.tabId === sender.tab.id,
    )
    if (!r) return
    if (msg.type === 'pagehide') {
      for (const over of r.asked) setTimeout(over, LATE_MS)
      if (!msg.persisted) forgetDocument(r.documentId)
      else {
        r.suspended = true
        const evicted = refs.suspendDocument(r.tabId, r.documentId)
        if (evicted !== undefined) {
          receivers.delete(evicted)
          owners.delete(evicted)
        }
      }
    } else if (msg.type === 'pageshow' && r.suspended) {
      resume(r)
    }
  })
  browser.tabs.onRemoved.addListener((tabId) => {
    for (const r of [...receivers.values()]) if (r.tabId === tabId) forgetDocument(r.documentId)
    for (const [d, o] of owners) if (o.tabId === tabId) owners.delete(d)
    refs.forgetTab(tabId)
    baselines.delete(tabId)
    looks.delete(tabId)
    tell(tabId)
  })

  // What a ref points at. A page back from the back/forward cache can be shown
  // before its receiver's pageshow message arrives: Firefox's frame list settles it.
  async function resolveRef(ref) {
    try {
      return refs.resolve(ref)
    } catch (e) {
      const away = [...receivers.values()].filter((r) => r.suspended)
      if (!away.length) throw e
      for (const tabId of new Set(away.map((r) => r.tabId))) {
        for (const f of (await browser.webNavigation.getAllFrames({ tabId }).catch(() => null)) ?? []) {
          const r = receivers.get(f.documentId)
          if (r?.suspended) resume(r)
        }
      }
      return refs.resolve(ref)
    }
  }

  // The tab a command acts on: the ref's own (a tabId that disagrees is an
  // error), else tabId, else the user's current tab (for snapshot and
  // screenshot; currentTabId is null for the others).
  async function tabFor({ tabId, ref }, currentTabId) {
    if (ref != null) {
      const b = await resolveRef(ref)
      if (tabId !== undefined && tabId !== b.tabId)
        throw invalid(
          `ref ${ref} belongs to tab ${b.tabId}, not tab ${tabId}; leave tabId out, or use a ref from a snapshot of tab ${tabId}`,
        )
      return b.tabId
    }
    if (tabId !== undefined) return tabId
    if (!currentTabId) throw invalid('pass tabId (from list_tabs) or ref (from a snapshot)')
    const current = await currentTabId()
    if (current === null)
      throw invalid("no tabId was given and the user isn't on a browser tab now; pass a tabId from list_tabs")
    return current
  }

  // A page's answer, within PAGE_MS. A page waiting for a dialog can't answer:
  // that gives DIALOG_OPEN with the dialog, as soon as it's found.
  function timed(promise, tabId) {
    return dialogs.whileWaiting(tabId, promise, {
      ms: PAGE_MS,
      late: (unreadable) => {
        const busy = `it may be busy running a script or waiting for a dialog (${unreadable})`
        return failure(
          `the page didn't answer within ${PAGE_MS / 1000} s: ${busy}. Try again later.`,
          ERRORS.PAGE_TIMEOUT,
          { busy },
        )
      },
    })
  }

  // The tab's frames: { top, byId }.
  async function framesOf(tabId) {
    const list = await browser.webNavigation.getAllFrames({ tabId })
    const byId = new Map((list ?? []).map((f) => [f.frameId, f]))
    const top = byId.get(0)
    if (!top)
      throw failure(
        `Firefox lists no page in tab ${tabId} (it may still be opening); try again, or navigate it`,
      )
    return { top, byId }
  }

  // The receiver in a document, injected the first time it's read. A document
  // Firefox won't let the add-on into throws { refused: Firefox's message }.
  async function receiverIn(tabId, frame) {
    const have = receivers.get(frame.documentId)
    if (have && have.tabId === tabId && have.frameId === frame.frameId) {
      // Firefox lists only documents that are shown: this one is back.
      if (have.suspended) resume(have)
      return have
    }
    let res
    try {
      res = await timed(
        browser.scripting.executeScript({
          target: { tabId, documentIds: [frame.documentId] },
          files: RECEIVER_FILES,
          injectImmediately: true, // else a busy page that still loads can take seconds
        }),
        tabId,
      )
    } catch (e) {
      if (e.code) throw e
      throw Object.assign(failure(reason(e)), { refused: reason(e) })
    }
    const r = res?.[0]
    if (r?.error || !r?.result?.receiverId) {
      // Firefox answers some pages it keeps add-ons out of (about: pages) with no result at all.
      const why = reason(r?.error ?? r?.result?.error ?? 'Firefox ran nothing in it and gave no reason')
      throw Object.assign(failure(why), { refused: why })
    }
    const { receiverId } = r.result
    const same = receivers.get(frame.documentId)
    if (same?.receiverId === receiverId) return same // another call put it in meanwhile
    const rec = {
      receiverId,
      tabId,
      frameId: frame.frameId,
      documentId: frame.documentId,
      suspended: false,
      asked: new Set(), // what ends each question on its way to it
    }
    receivers.set(frame.documentId, rec)
    return rec
  }

  // Act only on the document and receiver that issued the ref. recs: that receiver, and
  // for an element in a frame, the top page's too: what an action sets off can show there.
  async function targetOf(ref) {
    const b = await resolveRef(ref)
    const { top, byId } = await framesOf(b.tabId)
    if (byId.get(b.frameId)?.documentId !== b.documentId)
      throw stale(ref, `tab ${b.tabId} no longer shows the page it came from`)
    const rec = receivers.get(b.documentId)
    if (rec?.receiverId !== b.receiverId) throw stale(ref)
    const above = receivers.get(top.documentId)
    return { b, rec, recs: above && above !== rec ? [rec, above] : [rec] }
  }

  // One operation in a page. A document that went away throws { gone: true }. Firefox doesn't
  // tell of one that it put into the back/forward cache in the middle of that.
  async function ask(rec, op, args = {}) {
    const { promise: away, resolve } = Promise.withResolvers()
    const over = () => resolve({ away: true })
    rec.asked.add(over)
    let reply
    try {
      const answer = browser.tabs.sendMessage(
        rec.tabId,
        { op, args },
        { frameId: rec.frameId, documentId: rec.documentId },
      )
      reply = await timed(Promise.race([answer, away]), rec.tabId)
    } catch (e) {
      if (e.code) throw e
      if (!rec.suspended) forgetDocument(rec.documentId)
      throw Object.assign(
        failure(`the page went away while it was being read (${reason(e)}); take a new snapshot`),
        { gone: true },
      )
    } finally {
      rec.asked.delete(over)
    }
    if (!reply || reply.away) {
      if (!reply) forgetDocument(rec.documentId) // else its pagehide has said what became of it
      throw Object.assign(failure('the page reader is gone (the page went away); take a new snapshot'), {
        gone: true,
      })
    }
    if (reply.error) throw failure(`the page couldn't be read: ${reply.error}`)
    return reply.value
  }

  // An unloaded (discarded) tab has no page to read: it is loaded first, in the
  // background, with tabs.reload, which restores it with its history. Returns
  // what to say about it, or null.
  async function loadIfUnloaded(tabId, load, signal) {
    if (!(await browser.tabs.get(tabId)).discarded) return null
    signal?.throwIfAborted()
    const r = await load(null, () => browser.tabs.reload(tabId).then(() => browser.tabs.get(tabId)))
    const how = r.loaded ? '' : ` (it didn't load: ${r.error ?? r.note})`
    return `Tab ${tabId} was unloaded; it was loaded again, in the background, for this${how}.`
  }

  // The page changed under a read: a result must never mix two pages.
  async function assertSame(tabId, frames, what) {
    const now = await framesOf(tabId).catch(() => null)
    if (frames.some((f) => now?.byId.get(f.frameId)?.documentId !== f.documentId)) {
      throw failure(
        `the page in tab ${tabId} changed while it was ${what}, so nothing is shown; take a new ${what === 'read' ? 'snapshot' : 'screenshot'}`,
      )
    }
  }

  // The top document's receiver, or a plain error for a page Firefox keeps add-ons out of.
  async function topReceiver(tabId, top) {
    top ??= (await framesOf(tabId)).top
    try {
      return await receiverIn(tabId, top)
    } catch (e) {
      if (!e.refused) throw e
      throw noAccess(tabId, top.url, e.refused)
    }
  }
  function noAccess(tabId, url, refused) {
    const why = url.startsWith('file:')
      ? 'Firefox lets add-ons into file: pages only once the user turns on "Access local files on your computer" in about:addons > Agent Bridge > Permissions.'
      : "Mozilla's own sites, the PDF viewer, about: pages and view-source: are closed to add-ons."
    return failure(
      `Firefox doesn't let add-ons into the page in tab ${tabId} (${url.slice(0, 100)}): "${refused}". ${why}`,
      ERRORS.NO_ACCESS,
    )
  }

  // ---------- snapshot ----------
  // A tab's page, or the part of it inside ref: { tab, top, used (every document
  // read), items, gaps (what couldn't be read) }. An item is a record of the page's
  // walker, its depth, row and ref now the whole page's, or a note on what isn't
  // there. fewRefs: all of it, but only what an interactive outline lists has a ref,
  // and is named as there, and frames in controls are left out. This fails where an
  // interactive read may get further: when a size or time budget runs out, or the
  // reader in a frame fails. whole: with those frames, and with texts and values however
  // long. busy: the frames that didn't answer in time, and their errors, so that a second
  // read doesn't wait for them again. tell: has changed(tabId) tell of what comes after
  // this. ms: how long the walkers took.
  async function read(
    tabId,
    { interactive = false, urls = true, fewRefs = false, whole, ref, busy = new Map(), tell },
    signal,
  ) {
    const { top, byId } = await framesOf(tabId)
    // A ref picks the part to show: an element in a page this tab shows now.
    let rootFrame = top
    let rootId = null
    if (ref != null) {
      const b = await resolveRef(ref)
      // The frame may be gone, or show another document now. Its receiver's
      // pagehide message usually forgets the ref first; this covers the
      // moment before that message arrives.
      rootFrame = byId.get(b.frameId)
      if (rootFrame?.documentId !== b.documentId)
        throw stale(ref, `tab ${tabId} no longer shows the page it came from`)
      rootId = b.localId
    }
    const items = []
    const gaps = []
    const used = [] // for the final check and diff
    let docs = 0
    let nodesLeft = MAX_NODES
    let cpuLeft = TOTAL_CPU_MS
    const cutShort = (why) => {
      if (fewRefs) throw failure(why)
      gaps.push(why)
    }

    async function readDoc(frame, depth, localRoot) {
      const doc = ++docs
      if (busy.has(frame.documentId)) throw busy.get(frame.documentId)
      const rec = frame === top ? await topReceiver(tabId, top) : await receiverIn(tabId, frame)
      signal?.throwIfAborted() // reading a page may release refs given out before
      used.push(frame)
      let snap
      try {
        snap = await ask(rec, 'snapshot', {
          rootId: localRoot,
          interactive: !!interactive,
          urls,
          tabUrl: top.url,
          fewRefs,
          whole,
          tell,
          maxNodes: nodesLeft,
          cpuMs: Math.min(DOC_CPU_MS, cpuLeft),
          maxBytes: DOC_BYTES,
          maxWork: DOC_WORK,
        })
      } catch (e) {
        if (e.gone && localRoot != null) throw stale(ref)
        throw e
      }
      if (snap?.stale)
        throw stale(ref, 'its element left the page, or was released on a page that kept making new ones')
      if (snap?.hidden) {
        const note = `${ref} is hidden now: it, or something around it, is hidden, so nothing of it is shown`
        return void items.push({ d: 0, note })
      }
      if (typeof snap?.records !== 'string') throw failure('the page reader gave a malformed answer')
      // Ids the page released (a long-lived page): their refs go too, so the
      // ref table doesn't grow for as long as such a page is open.
      if (snap.releasedOverflow === true && Array.isArray(snap.retained))
        refs.retainOnly(frame.documentId, rec.receiverId, new Set(snap.retained))
      else if (Array.isArray(snap.released) && snap.released.length)
        refs.forgetLocal(frame.documentId, rec.receiverId, snap.released)
      nodesLeft -= snap.stats?.visited ?? 0
      cpuLeft -= snap.stats?.ms ?? 0
      if (snap.truncated) cutShort(`${frame.frameId === 0 ? 'the page' : 'a frame'}: ${snap.truncated}`)
      for (const x of JSON.parse(snap.records)) {
        if (x.role === 'RootWebArea' && (frame.frameId !== 0 || localRoot != null)) continue
        const item = { ...x, d: depth + x.d, row: x.row && `${doc}.${x.row}` }
        if (Number.isSafeInteger(x.id)) item.ref = await refs.issue({ ...rec, localId: x.id })
        items.push(item)
        if (x.role === 'Iframe') await readChild(frame, rec, x, item.d + 1)
      }
    }

    async function readChild(parent, parentRec, x, depth) {
      const say = (note) => items.push({ d: depth, id: null, note })
      const fid = x.frame
      if (!Number.isInteger(fid) || fid < 0) {
        if (fid === -1 && (x.tag === 'object' || x.tag === 'embed')) return // showing an image or nothing
        gaps.push("a frame Firefox couldn't identify")
        return say(
          `frame not read: Firefox couldn't say which frame this is${fid?.error ? ` (${fid.error})` : ''}`,
        )
      }
      const child = byId.get(fid)
      if (!child || child.parentFrameId !== parent.frameId) {
        gaps.push("a frame missing from Firefox's frame list")
        return say("frame not read: it isn't in Firefox's frame list (it may have just been added)")
      }
      if (Number.isSafeInteger(x.id))
        owners.set(child.documentId, {
          tabId,
          frameId: parent.frameId,
          documentId: parent.documentId,
          receiverId: parentRec.receiverId,
          localId: x.id,
        })
      if (docs >= MAX_DOCS) {
        gaps.push(`more than ${MAX_DOCS} documents`)
        return say(`frame not read: a snapshot reads at most ${MAX_DOCS} documents`)
      }
      if (nodesLeft <= 0 || cpuLeft <= 0) {
        cutShort("the snapshot's size or time budget ran out")
        return say("frame not read: the snapshot's budget ran out")
      }
      try {
        await readDoc(child, depth - 1, null) // its body-level lines sit right under the Iframe line
      } catch (e) {
        if (e.code === ERRORS.PAGE_TIMEOUT) busy.set(child.documentId, e)
        else if (e.code || (fewRefs && !e.refused)) throw e
        gaps.push("a frame that couldn't be read")
        const where = child.url.length > 80 ? child.url.slice(0, 79) + '…' : child.url
        say(
          e.refused
            ? `frame not read: Firefox doesn't let add-ons into ${where}: "${e.refused}"`
            : `frame not read: ${reason(e)}`,
        )
      }
    }

    await readDoc(rootFrame, 0, rootId)
    if (ref != null && !items.length)
      items.push({ d: 0, note: `${ref} shows nothing now: it is hidden, or empty` })
    const tab = await browser.tabs.get(tabId)
    await assertSame(tabId, [top, ...used], 'read')
    return { tab, top, used, items, gaps, ms: TOTAL_CPU_MS - cpuLeft }
  }

  // What is said above an outline. maybe: a line about dialogs that may be over
  // the tab, say.
  const headerOf = async (tabId, { tab, gaps }, { userOn, maybe }, { reloaded, scope } = {}) =>
    [
      `The user ${await userOn(tabId)}.`,
      ...(reloaded ? [reloaded] : []),
      `Tab ${tabId}: ${tab.title}`,
      `URL: ${tab.url}`,
      ...(scope ? [`Showing: ${scope}`] : []),
      'A DOM/ARIA outline, frames included. If a ref is refused, take a new snapshot.',
      ...(gaps.length ? [`Incomplete: ${[...new Set(gaps)].join('; ')}.`] : []),
      ...(maybe ? [maybe] : []),
    ].join('\n')

  // diffLines' result under a header, at most cap characters: { text, cut }.
  function changesText(header, { added, removed, moved }, cap) {
    if (moved)
      return {
        text: `${header}\n\nNo lines added or gone since the last snapshot of this tab, but they changed places: the same lines are there, in another order or nesting. A snapshot without diff (or of one part, with ref) shows them.`,
      }
    if (!added.length && !removed.length)
      return { text: `${header}\n\nNo changes since the last snapshot of this tab.` }
    const { text, cut } = capLines([...added, ...removed], cap - header.length, 'too many changes to list')
    const after = cut
      ? '\n\nThe next snapshot with diff=true will show the whole page; or take one now (interactive=true or ref=... keeps it short).'
      : ''
    return {
      text: `${header}\nChanges since the last snapshot (+ new, - gone):\n\n${text}${after}`,
      cut,
    }
  }

  const keyOf = ({ top, used }, { interactive, urls, ref } = {}) =>
    `${top.documentId}|${interactive ? 'i' : 'a'}|${urls ? 'u' : ''}|${ref ?? ''}|${used
      .map((f) => f.frameId + ':' + f.documentId)
      .sort()
      .join(',')}`

  // diff: true compares with the last snapshot that had the same options, or goes on
  // from the changes an action returned, if those came last. 'whole', for an action,
  // compares with the whole page as last shown, whatever the options were.
  // The context's fresh: nothing (undefined) is given of a page with nothing to show yet.
  // Its onShown is given what to keep for the next diff, to be run once the caller has this.
  async function snapshot(
    { tabId, maxChars = 30_000, interactive = false, urls = true, ref, diff = false },
    context,
  ) {
    const { load, signal, fresh, onShown } = context
    const reloaded = await loadIfUnloaded(tabId, load, signal)
    const cap = Math.max(1000, Math.min(Number(maxChars) || 30_000, 200_000))
    const busy = new Map()
    const last = looks.get(tabId)
    const goesOn = diff && ref == null && last?.listed && last.urls === urls
    const ofWhole = diff === 'whole' || goesOn
    const listed = ofWhole ? await changesOf(tabId, cap, busy, context) : null
    if (listed !== null) return listed
    // An interactive outline leaves out the text that an action's diff shows. So all of
    // the page is read and the outline made of that, or asked for by itself if that
    // fails.
    let whole = null
    if (interactive && ref == null)
      whole = await read(tabId, { fewRefs: true, urls, busy }, signal).catch(orNull)
    const page = whole
      ? { ...whole, items: listedOf(whole.items) }
      : await read(tabId, { interactive, urls, ref, busy }, signal)
    const lines = linesOf(page.items, interactive)
    if (!interactive) whole = page
    const { top, gaps } = page
    const all = interactive ? whole && linesOf(whole.items) : lines
    if (fresh && page.items.length < 2) return // its root, if anything
    const scope = [
      interactive ? 'interactive elements' : null,
      ref ? `inside ${ref}` : null,
      urls ? null : 'no link addresses',
    ]
      .filter(Boolean)
      .join(', ')
    const header = await headerOf(tabId, page, context, { reloaded, scope })
    // The diff baseline is everything read of these documents with these
    // options, whether or not maxChars cut what was shown; an incomplete
    // snapshot leaves none, nor does a tab closed by then. Nobody sees a cancelled
    // one, so it changes nothing.
    signal?.throwIfAborted()
    const key = keyOf(page, { interactive, urls, ref })
    const prev = baselines.get(tabId)
    const base = diff && !ofWhole && !gaps.length && prev?.key === key ? prev.lines : null
    const changes = base && changesText(header, diffLines(base, lines), cap)
    onShown(() => {
      const open = receivers.has(top.documentId)
      if (gaps.length || !open || changes?.cut) baselines.delete(tabId)
      else baselines.set(tabId, { key, lines })
      if (ref == null && open) {
        const complete = !!whole && !whole.gaps.length && !changes?.cut
        looks.set(tabId, { documentId: top.documentId, lines: all, complete, interactive, urls })
      }
    })
    if (changes) return changes.text
    const note = ofWhole
      ? "\n(No list of changes: this page is new, wasn't read in full or changed too much. Here it is.)"
      : diff && gaps.length
        ? '\n(This read was incomplete. Showing the available outline without comparing changes.)'
        : diff
          ? '\n(No earlier snapshot of this page with these options to compare against, so here is all of it.)'
          : ''
    const out = capLines(
      lines,
      cap - header.length - note.length,
      'pass a larger maxChars, use interactive: true, or snapshot one part with ref',
    )
    return `${header}${note}\n\n${out.text}`
  }

  // What changed on a tab's page since all of it was last shown, text included even
  // if that outline was interactive, in at most cap characters. All that is new is
  // listed, but only the first part of what is gone, as that was seen before. null
  // if the page is another one, or there is too much new or no telling.
  async function changesOf(tabId, cap, busy, context) {
    const last = looks.get(tabId)
    if (!last?.complete || (await framesOf(tabId)).top.documentId !== last.documentId) return null
    const page = await read(
      tabId,
      { fewRefs: last.interactive, urls: last.urls, busy },
      context.signal,
    ).catch(orNull)
    if (page?.top.documentId !== last.documentId || page.gaps.length) return null
    const lines = linesOf(page.items)
    const header = await headerOf(tabId, page, context)
    context.signal?.throwIfAborted()
    const { added, removed, moved } = diffLines(last.lines, lines)
    let room = cap - header.length - added.join('\n').length
    if (room < 0) return null
    room = Math.min(room, 2_000)
    const cut = removed.findIndex((line) => (room -= line.length + 1) < 0)
    if (cut >= 0) removed.splice(cut, Infinity, `… and ${removed.length - cut} more gone`)
    context.onShown(
      () => receivers.has(last.documentId) && looks.set(tabId, { ...last, lines, listed: true }),
    )
    return changesText(header, { added, removed, moved }, Infinity).text
  }

  // The page after an action: "full", "interactive" or "diff", its changes. Where
  // those can't be listed, the page is shown the way the last one was.
  function snapshotAfter(tabId, how, context) {
    const { interactive, urls } = looks.get(tabId) ?? {}
    return snapshot(
      how === 'diff'
        ? { tabId, diff: 'whole', interactive, urls }
        : { tabId, interactive: how === 'interactive' },
      context,
    )
  }

  // ---------- screenshot ----------
  // An element's box in its tab's top document (CSS pixels), cut to what its
  // scrolling areas and frames let through: { x, y, width, height, cut, whole, frames },
  // cut saying why only part of it is there, whole where all of it would begin and how
  // much its frames scale it, and frames the documents measured.
  async function elementRect(ref, byId) {
    const b = await resolveRef(ref)
    let frame = byId.get(b.frameId)
    if (frame?.documentId !== b.documentId)
      throw stale(ref, `tab ${b.tabId} no longer shows the page it came from`)
    const frames = [frame]
    const measure = async (rec, args) => {
      if (!rec || rec.receiverId !== args.receiverId) return { stale: true }
      try {
        return await ask(rec, 'rect', { id: args.localId, content: args.content, ratio: args.ratio })
      } catch (e) {
        if (e.gone) return { stale: true }
        throw e
      }
    }
    const el = await measure(receivers.get(b.documentId), b)
    if (el.stale) throw stale(ref)
    const area = (r) => Math.max(0, r.right - r.left) * Math.max(0, r.bottom - r.top)
    const CLIPPED = 'scrolled out of view, or cut off, by a scrolling area or another box that clips it'
    let box = { left: el.left, top: el.top, right: el.left + el.width, bottom: el.top + el.height }
    let whole = { left: el.left, top: el.top, scaleX: 1, scaleY: 1 }
    let cut = null // why only part of it can be seen
    const cutTo = (r, why) => {
      const before = area(box)
      box = {
        left: Math.max(box.left, r.left),
        top: Math.max(box.top, r.top),
        right: Math.min(box.right, r.right),
        bottom: Math.min(box.bottom, r.bottom),
      }
      if (area(box) >= before - 0.5) return
      if (area(box) < 0.5)
        throw invalid(`${ref} can't be seen: it is ${why}, so nothing of it can be captured`)
      cut ??= `the rest is ${why}`
    }
    cutTo(
      {
        left: el.visible.left,
        top: el.visible.top,
        right: el.visible.left + el.visible.width,
        bottom: el.visible.top + el.visible.height,
      },
      CLIPPED,
    )
    let around = el // the element, or its frame, in the page looked at last
    let documentId = b.documentId
    // Up through each enclosing frame: its page is drawn in its element's
    // content box, at that box's scale, and the frame element can be cut off
    // as any element can.
    while (frame.frameId !== 0) {
      const o = owners.get(documentId)
      if (!o)
        throw failure(
          `can't place ${ref}'s frame in the page: take a snapshot that shows the frame, then try again`,
        )
      const at = await measure(receivers.get(o.documentId), { ...o, content: true, ratio: around.ratio })
      if (at.stale) throw stale(ref, 'the frame it is in left the page')
      box = {
        left: at.left + box.left * at.scaleX,
        top: at.top + box.top * at.scaleY,
        right: at.left + box.right * at.scaleX,
        bottom: at.top + box.bottom * at.scaleY,
      }
      whole = {
        left: at.left + whole.left * at.scaleX,
        top: at.top + whole.top * at.scaleY,
        scaleX: whole.scaleX * at.scaleX,
        scaleY: whole.scaleY * at.scaleY,
      }
      cutTo(
        { left: at.left, top: at.top, right: at.left + at.width, bottom: at.top + at.height },
        'outside the visible part of the frame it is in',
      )
      cutTo(at.clip, CLIPPED)
      around = at
      documentId = o.documentId
      frame = byId.get(o.frameId)
      if (frame?.documentId !== documentId) throw stale(ref, 'the frame it is in changed')
      frames.push(frame)
    }
    return {
      x: box.left + around.scrollX,
      y: box.top + around.scrollY,
      width: box.right - box.left,
      height: box.bottom - box.top,
      cut,
      whole: { ...whole, x: whole.left + around.scrollX, y: whole.top + around.scrollY },
      frames,
    }
  }
  // Where a point [x, y] of an element's picture is in the element, in words, or null if that
  // is [x, y] too: the picture begins at rect in the page, and fit is its scale.
  function pointIn(whole, rect, fit) {
    const along = (from, scale, name) => {
      const start = Math.round((10 * from) / scale) / 10
      const by = Math.round(1000 / (scale * fit)) / 1000
      return `${start < 0.5 ? '' : `${start} + `}${by === 1 ? '' : `${by} * `}${name}`
    }
    const x = along(rect.x - whole.x, whole.scaleX, 'x')
    const y = along(rect.y - whole.y, whole.scaleY, 'y')
    return x === 'x' && y === 'y' ? null : `for at, the point [x, y] of it is [${x}, ${y}]`
  }

  const sizeOf = async (dataUrl) => {
    const bmp = await createImageBitmap(await (await fetch(dataUrl)).blob())
    const size = { w: bmp.width, h: bmp.height }
    bmp.close()
    return size
  }

  async function screenshot(
    { tabId, format = 'jpeg', maxWidth = 1280, fullPage = false, ref },
    { userOn, load, maybe = null, signal },
  ) {
    if (format !== 'jpeg' && format !== 'png')
      throw invalid(`format must be "jpeg" or "png", not ${quote(format)}`)
    if (fullPage && ref != null) throw invalid('pass fullPage or ref, not both')
    const cap = Math.max(320, Math.min(Number(maxWidth) || 1280, 3840))
    const reloaded = await loadIfUnloaded(tabId, load, signal)
    // Firefox's image is rect (CSS px) x scale x the tab's zoom; the screen's
    // pixel ratio doesn't enter. Divide by zoom for CSS-pixel size.
    const zoom = (await browser.tabs.getZoom(tabId).catch(() => 1)) || 1
    const quality = format === 'jpeg' ? { quality: 80 } : {}
    const extra = []
    let unmeasured = null // why the page couldn't be measured
    let rect = null
    let whole = null // of an element, where all of it begins
    let measured = [] // the documents the rectangle was measured in
    let what
    try {
      const { top, byId } = await framesOf(tabId)
      measured = [top]
      const page = await ask(await topReceiver(tabId, top), 'viewport')
      if (ref != null) {
        const r = await elementRect(ref, byId)
        whole = r.whole
        measured.push(...r.frames)
        // Only the part inside the page can be drawn.
        const x = Math.max(0, r.x)
        const y = Math.max(0, r.y)
        rect = {
          x,
          y,
          width: Math.min(page.pageWidth, r.x + r.width) - x,
          height: Math.min(page.pageHeight, r.y + r.height) - y,
        }
        if (!(rect.width >= 1 && rect.height >= 1))
          throw invalid(`${ref} has no visible area to capture: it is empty, or outside the page`)
        if (r.cut || rect.width < r.width - 0.5 || rect.height < r.height - 0.5)
          extra.push(
            `only the part of the element that can be seen: ${r.cut ?? 'the rest is outside the page'}`,
          )
        what = `element ${ref}`
      } else if (fullPage) {
        rect = { x: 0, y: 0, width: page.pageWidth, height: page.pageHeight }
        what = 'the whole page'
      } else {
        rect = { x: page.pageLeft, y: page.pageTop, width: page.width, height: page.height }
        what = 'the visible area'
      }
    } catch (e) {
      if (ref != null || fullPage || e.code !== ERRORS.NO_ACCESS) throw e
      unmeasured = e.message.replace(/\.$/, '')
      what = 'the visible area'
    }
    // The scale for an image at most cap wide and MAX_SIDE on either side.
    const fitFor = (w, h) => {
      const fit = Math.min(1, cap / w)
      if (h * fit <= MAX_SIDE) return fit
      extra.push(
        `scaled down to ${MAX_SIDE} pixels on its longer side, the most image-reading models take; a screenshot with ref captures one part, in more detail`,
      )
      return MAX_SIDE / Math.ceil(h)
    }
    let fit
    let url
    if (rect) {
      fit = fitFor(rect.width, rect.height)
      url = await browser.tabs.captureTab(tabId, { format, rect, scale: fit / zoom, ...quality })
    } else {
      // The visible area as Firefox draws it, at CSS-pixel size, then again smaller if it's too big.
      url = await browser.tabs.captureTab(tabId, { format, scale: 1 / zoom, ...quality })
      const first = await sizeOf(url)
      fit = fitFor(first.w, first.h)
      if (fit < 1) url = await browser.tabs.captureTab(tabId, { format, scale: fit / zoom, ...quality })
      extra.push(`its size couldn't be measured from the page, so it is what Firefox shows: ${unmeasured}`)
    }
    if (typeof url !== 'string' || !url.startsWith('data:image/')) throw failure('Firefox returned no image')
    const { w, h } = await sizeOf(url)
    const tab = await browser.tabs.get(tabId)
    await assertSame(tabId, measured, 'captured')
    const size = rect ? ` (${Math.round(rect.width)}x${Math.round(rect.height)} CSS pixels)` : ''
    // Firefox gives add-ons only a blurred picture, at most 300 pixels, of its own privileged pages.
    const blurred = !rect && Math.max(w, h) <= 300 && tab.width > 320
    const point = whole && pointIn(whole, rect, fit)
    if (point) extra.push(point)
    const scale = blurred
      ? 'blurred and shrunk to at most 300 pixels by Firefox, as it does for its own privileged pages'
      : fit < 1
        ? `scaled to ${Math.round(fit * 1000) / 10}% of the page's CSS pixels`
        : '1 image pixel = 1 CSS pixel'
    const note = [
      `The user ${await userOn(tabId)}.`,
      ...(reloaded ? [reloaded] : []),
      `Tab ${tabId}: ${tab.title}`,
      `Screenshot of ${what}${size}: ${w}x${h} ${format.toUpperCase()}, ${[scale, ...extra].join('; ')}${zoom !== 1 ? `; the tab is zoomed to ${Math.round(zoom * 100)}%` : ''}.`,
      ...(maybe ? [maybe] : []),
    ].join('\n')
    return { mimeType: `image/${format}`, data: url.slice(url.indexOf(',') + 1), note }
  }

  // Where a point of the page in a frame is in the page around it now, by its frame element
  // there (owner): { x, y, scaleX, scaleY and its box }, with ok, or why the pointer doesn't
  // get to the frame there. here: true for a point of the page around it.
  async function outside(ref, owner, at) {
    const rec = receivers.get(owner.documentId)
    const r =
      rec?.receiverId === owner.receiverId &&
      (await ask(rec, 'frameAt', { id: owner.localId, ...at }).catch((e) => {
        if (!e.gone) throw e
      }))
    if (!r || r.stale) throw stale(ref, 'the frame it is in left the page')
    return r.ok ? r : { ...r, why: `in the page around its frame, ${r.why}` }
  }

  // Where a point of the element's document is in the tab's visible area (x, y), and in each
  // page on the way there (frames, from the element's outwards: its element, and its box in
  // the page around it). Throws why the pointer doesn't get to the element there. ratio: the
  // screen's pixels to one of that page. scaleX, scaleY: the frames' scale, all in all.
  async function outwards(a, ref, { x, y, ratio }) {
    let [scaleX, scaleY] = [1, 1]
    const { top, byId } = await framesOf(a.tabId)
    let frame = byId.get(a.b.frameId)
    if (frame?.documentId !== a.b.documentId)
      throw stale(ref, `tab ${a.tabId} no longer shows the page it came from`)
    let documentId = a.b.documentId
    const frames = []
    const within = (lo, v, hi) => (lo == null || v >= lo) && (hi == null || v < hi)
    while (frame.frameId !== 0) {
      const owner = owners.get(documentId)
      if (!owner)
        throw failure(
          "its frame can't be placed in the page; take a snapshot that shows the frame, then try again",
        )
      const at = await outside(ref, owner, { x, y, ratio })
      frames.push({ owner, inner: ratio, ...at })
      ;({ x, y, ratio } = at)
      scaleX *= at.scaleX
      scaleY *= at.scaleY
      const shown =
        within(at.left, x, at.left + at.width) &&
        within(at.top, y, at.top + at.height) &&
        within(at.clip.left, x, at.clip.right) &&
        within(at.clip.top, y, at.clip.bottom)
      if (!shown) throw failure('that point of it is outside the visible part of the frame it is in')
      if (!at.ok) throw failure(at.why)
      documentId = owner.documentId
      frame = byId.get(owner.frameId)
      if (frame?.documentId !== documentId) throw stale(ref, 'the frame it is in changed')
    }
    const s = await ask(await topReceiver(a.tabId, top), 'screen')
    if (!within(0, x, s.width) || !within(0, y, s.height))
      throw failure("that point of it is outside the page's visible area")
    return { x, y, scaleX, scaleY, frames, s }
  }

  // Where the pointer gets to an element (spot: at which point of it): the pixel of the
  // screen, for the host, and where that is in each page on the way there and in the element
  // (inIt). label: of the label that gets it there, if one does. taken: of what in the element
  // takes a click there, if anything (taker: all that may). Throws why it doesn't.
  async function screenPoint(a, ref, spot, taker) {
    const hit = await a.read('hitCheck', { id: a.b.localId, at: spot, taker })
    if (!hit.ok) throw failure(hit.why)
    const { x, y, scaleX, scaleY, frames, s } = await outwards(a, ref, hit)
    const pixel = { x: Math.round((s.x + x) * s.ratio), y: Math.round((s.y + y) * s.ratio) }
    // That can be half a pixel off, where something else may be.
    let at = { x: pixel.x / s.ratio - s.x, y: pixel.y / s.ratio - s.y }
    for (const f of frames.toReversed()) {
      ;({ x: f.x, y: f.y } = at)
      at = { x: (at.x - f.left) / f.scaleX, y: (at.y - f.top) / f.scaleY }
    }
    // An event comes in whole CSS pixels of the element's document, so one from there is
    // within one of those, and one device pixel is allowed for besides: 2 in all at 100%,
    // more where a device pixel is more than one CSS pixel (zoomed out, or in a frame
    // scaled down).
    const near = (scale) => 1 / (s.ratio * scale) + 1
    const { where, label, taken } = hit
    const inIt = { x: hit.dx + at.x - hit.x, y: hit.dy + at.y - hit.y }
    const inDoc = { ...at, tx: near(scaleX), ty: near(scaleY) }
    return { ...pixel, where, label, taken, inIt, inDoc, frames }
  }

  // Whether the pointer still gets to the element at the pixel that screenPoint gave: ok, or
  // why not, or neither if a frame it is in has moved, or a label came or went there. came:
  // where it came in the element's document. Only the browser knows that exactly: in a frame
  // of another site it can be some pixels off. where: at which point of the element, if that
  // is another one now, which with a spot isn't ok if something has moved.
  async function stillThere(a, ref, { inDoc, inIt, label, frames, came = inDoc }, spot, taker) {
    // From the tab's top document inwards, as a frame may have moved under that pixel.
    let at = frames.at(-1) ?? inDoc
    for (const { owner, inner } of frames.toReversed()) {
      const { ok, why, ...box } = await outside(ref, owner, { x: at.x, y: at.y, here: true, ratio: inner })
      if (!ok) return { why }
      at = { x: (at.x - box.left) / box.scaleX, y: (at.y - box.top) / box.scaleY }
    }
    const [dx, dy] = [at.x - inDoc.x, at.y - inDoc.y]
    if (Math.hypot(dx, dy) >= 1) return {}
    const point = { x: came.x + dx, y: came.y + dy }
    const hit = await a.read('hitCheck', { id: a.b.localId, point, taker })
    if (!hit.ok) return { why: hit.why }
    const off = [hit.dx - inIt.x, hit.dy - inIt.y]
    const moved = Math.hypot(off[0] - (came.x - inDoc.x), off[1] - (came.y - inDoc.y)) >= 1
    return { ok: hit.label === label && !(moved && spot), where: Math.hypot(...off) >= 1 ? hit.where : null }
  }

  // The receivers of the tab's top document and of the frames in it, one in the other,
  // that have the keyboard focus. Some may be closed to add-ons, or go away meanwhile.
  async function focusedReceivers(tabId) {
    const { top, byId } = await framesOf(tabId)
    const recs = [await topReceiver(tabId, top)]
    for (;;) {
      const frame = byId.get(await ask(recs.at(-1), 'focusedFrame').catch(() => null))
      const rec = frame && (await receiverIn(tabId, frame).catch(() => null))
      if (!rec || recs.includes(rec)) return recs
      recs.push(rec)
    }
  }

  // One request to the tab's top document (hasFocus, focusedId, refocus).
  async function askPage(tabId, op, args = {}, signal) {
    const rec = await topReceiver(tabId)
    signal?.throwIfAborted()
    return ask(rec, op, args)
  }
  return {
    tabFor,
    read,
    changed,
    lastLook: (tabId) => looks.get(tabId),
    screenPoint,
    outwards,
    stillThere,
    askPage,
    focusedReceivers,
    topReceiver,
    snapshot,
    snapshotAfter,
    screenshot,
    framesOf,
    receiverIn,
    ask,
    loadIfUnloaded,
    assertSame,
    resolveRef,
    targetOf,
    noAccess,
  }
}
