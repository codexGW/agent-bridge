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

export function createPages(browser, dialogs = defaultDialogs) {
  const { local } = browser.storage
  const refs = createRefs(local)
  const receivers = new Map() // documentId -> { receiverId, tabId, frameId, documentId, suspended }
  // A frame's document id -> its frame element as the enclosing document's
  // snapshot showed it: { tabId, frameId, documentId, localId } of that document.
  const owners = new Map()
  const baselines = new Map() // tabId -> { key, lines }: what the last snapshot showed, for diff

  function forgetDocument(documentId) {
    receivers.delete(documentId)
    owners.delete(documentId)
    refs.forgetDocument(documentId)
  }

  function resume(rec) {
    rec.suspended = false
    refs.resumeDocument(rec.documentId)
  }

  // Pages leaving and coming back from the back/forward cache, as their receivers report it.
  browser.runtime.onMessage.addListener((msg, sender) => {
    if (sender.id !== browser.runtime.id || !sender.tab || typeof msg?.receiverId !== 'string') return
    const r = [...receivers.values()].find(
      (x) => x.receiverId === msg.receiverId && x.tabId === sender.tab.id,
    )
    if (!r) return
    if (msg.type === 'pagehide') {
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
    const rec = {
      receiverId: r.result.receiverId,
      tabId,
      frameId: frame.frameId,
      documentId: frame.documentId,
      suspended: false,
    }
    receivers.set(frame.documentId, rec)
    return rec
  }

  // Act only on the document and receiver that issued the ref.
  async function targetOf(ref) {
    const b = await resolveRef(ref)
    const { byId } = await framesOf(b.tabId)
    if (byId.get(b.frameId)?.documentId !== b.documentId)
      throw stale(ref, `tab ${b.tabId} no longer shows the page it came from`)
    const rec = receivers.get(b.documentId)
    if (rec?.receiverId !== b.receiverId) throw stale(ref)
    return { b, rec }
  }

  // One operation in a page. A document that went away throws { gone: true }.
  async function ask(rec, op, args = {}) {
    let reply
    try {
      reply = await timed(
        browser.tabs.sendMessage(
          rec.tabId,
          { op, args },
          { frameId: rec.frameId, documentId: rec.documentId },
        ),
        rec.tabId,
      )
    } catch (e) {
      if (e.code) throw e
      forgetDocument(rec.documentId)
      throw Object.assign(
        failure(`the page went away while it was being read (${reason(e)}); take a new snapshot`),
        { gone: true },
      )
    }
    if (!reply) {
      forgetDocument(rec.documentId)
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
  // maybe: a line about dialogs that may be over the tab, for the header.
  async function snapshot(
    { tabId, maxChars = 30_000, interactive = false, ref, diff = false },
    { userOn, load, maybe = null, signal },
  ) {
    const reloaded = await loadIfUnloaded(tabId, load, signal)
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
    const lines = []
    const gaps = []
    const used = [] // every document read, for the final check and diff
    let docs = 0
    let nodesLeft = MAX_NODES
    let cpuLeft = TOTAL_CPU_MS
    const ind = (n) => '  '.repeat(n)

    async function renderDoc(frame, depth, localRoot) {
      docs++
      const rec = frame === top ? await topReceiver(tabId, top) : await receiverIn(tabId, frame)
      signal?.throwIfAborted() // reading a page may release refs given out before
      used.push(frame)
      let snap
      try {
        snap = await ask(rec, 'snapshot', {
          rootId: localRoot,
          interactive: !!interactive,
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
      if (snap?.hidden)
        return void lines.push(
          `- (${ref} is hidden now: it, or something around it, is hidden, so nothing of it is shown)`,
        )
      if (!Array.isArray(snap?.records)) throw failure('the page reader gave a malformed answer')
      // Ids the page released (a long-lived page): their refs go too, so the
      // ref table doesn't grow for as long as such a page is open.
      if (snap.releasedOverflow === true && Array.isArray(snap.retained))
        refs.retainOnly(frame.documentId, rec.receiverId, new Set(snap.retained))
      else if (Array.isArray(snap.released) && snap.released.length)
        refs.forgetLocal(frame.documentId, rec.receiverId, snap.released)
      nodesLeft -= snap.stats?.visited ?? 0
      cpuLeft -= snap.stats?.ms ?? 0
      if (snap.truncated) gaps.push(`${frame.frameId === 0 ? 'the page' : 'a frame'}: ${snap.truncated}`)
      let rowAt = null // interactive: the row being put on one line { row, at }
      for (const x of snap.records) {
        const d = depth + x.d
        if (rowAt && x.row !== rowAt.row) rowAt = null
        if (x.text !== undefined) {
          lines.push(`${ind(d)}- text: ${x.text}`)
          continue
        }
        if (x.role === 'RootWebArea') {
          if (frame.frameId === 0 && localRoot == null)
            lines.push(`${ind(d)}- RootWebArea${x.name ? ` ${quote(x.name)}` : ''}`)
          continue
        }
        // interactive: a row's controls on one line, the first one's name the longest.
        const inRow = interactive && Number.isSafeInteger(x.row) && x.row > 0 && x.role !== 'Iframe'
        const first = x.control && !rowAt?.control
        const shown = !inRow ? x.name : clipName(x.name ?? '', first ? ROW_NAME_CHARS : ROW_LATER_NAME_CHARS)
        let line = `${x.role}${shown ? ` ${quote(shown)}` : ''}`
        if (Number.isSafeInteger(x.id)) {
          const ref = await refs.issue({ ...rec, localId: x.id })
          line += ` [ref=${ref}]`
        }
        if (x.value !== undefined) line += ` value=${quote(x.value)}`
        if (x.url) line += ` url=${x.url}`
        for (const s of x.states ?? []) line += ` (${s})`
        if (x.limit) line += ` (${x.limit})`
        if (inRow) {
          if (rowAt) lines[rowAt.at] += ` | ${line}`
          else {
            rowAt = { row: x.row, at: lines.length }
            lines.push(`${ind(d)}- row: ${line}`)
          }
          rowAt.control ||= x.control
          continue
        }
        lines.push(`${ind(d)}- ${line}`)
        if (x.role === 'Iframe') await renderChild(frame, rec, x, d + 1)
      }
    }

    async function renderChild(parent, parentRec, x, depth) {
      const say = (s) => lines.push(`${ind(depth)}- (${s})`)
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
        gaps.push("the snapshot's size or time budget ran out")
        return say("frame not read: the snapshot's budget ran out")
      }
      try {
        await renderDoc(child, depth - 1, null) // its body-level lines sit right under the Iframe line
      } catch (e) {
        if (e.code && e.code !== ERRORS.PAGE_TIMEOUT) throw e
        gaps.push("a frame that couldn't be read")
        const where = child.url.length > 80 ? child.url.slice(0, 79) + '…' : child.url
        say(
          e.refused
            ? `frame not read: Firefox doesn't let add-ons into ${where}: "${e.refused}"`
            : `frame not read: ${reason(e)}`,
        )
      }
    }

    await renderDoc(rootFrame, 0, rootId)
    if (ref != null && !lines.length) lines.push(`- (${ref} shows nothing now: it is hidden, or empty)`)
    const tab = await browser.tabs.get(tabId)
    await assertSame(tabId, [top, ...used], 'read')
    const cap = Math.max(1000, Math.min(Number(maxChars) || 30_000, 200_000))
    const scope = [interactive ? 'interactive elements' : null, ref ? `inside ${ref}` : null]
      .filter(Boolean)
      .join(', ')
    const header = [
      `The user ${await userOn(tabId)}.`,
      ...(reloaded ? [reloaded] : []),
      `Tab ${tabId}: ${tab.title}`,
      `URL: ${tab.url}`,
      ...(scope ? [`Showing: ${scope}`] : []),
      'A DOM/ARIA outline, frames included. If a ref is refused, take a new snapshot.',
      ...(gaps.length ? [`Incomplete: ${[...new Set(gaps)].join('; ')}.`] : []),
      ...(maybe ? [maybe] : []),
    ].join('\n')
    // The diff baseline is everything read of these documents with these
    // options, whether or not maxChars cut what was shown; an incomplete
    // snapshot leaves none. Nobody sees a cancelled one, so it changes nothing.
    signal?.throwIfAborted()
    const key = `${top.documentId}|${interactive ? 'i' : 'a'}|${ref ?? ''}|${used
      .map((f) => f.frameId + ':' + f.documentId)
      .sort()
      .join(',')}`
    const prev = baselines.get(tabId)
    const base = !gaps.length && prev?.key === key ? prev.lines : null
    const keep = () => (gaps.length ? baselines.delete(tabId) : baselines.set(tabId, { key, lines }))
    if (diff && base) {
      const { added, removed, moved } = diffLines(base, lines)
      if (!added.length && !removed.length) {
        keep()
        if (moved)
          return `${header}\n\nNo lines added or gone since the last snapshot of this tab, but they changed places: the same lines are there, in another order or nesting. A snapshot without diff (or of one part, with ref) shows them.`
        return `${header}\n\nNo changes since the last snapshot of this tab.`
      }
      const body = capLines([...added, ...removed], cap - header.length, 'too many changes to list')
      if (body.cut) baselines.delete(tabId)
      else keep()
      const after = body.cut
        ? '\n\nThe next snapshot with diff=true will show the whole page; or take one now (interactive=true or ref=... keeps it short).'
        : ''
      return `${header}\nChanges since the last snapshot (+ new, - gone):\n\n${body.text}${after}`
    }
    const note =
      diff && gaps.length
        ? '\n(This read was incomplete. Showing the available outline without comparing changes.)'
        : diff
          ? '\n(No earlier snapshot of this page with these options to compare against, so here is all of it.)'
          : ''
    const out = capLines(
      lines,
      cap - header.length - note.length,
      'pass a larger maxChars, use interactive: true, or snapshot one part with ref',
    )
    keep()
    return `${header}${note}\n\n${out.text}`
  }

  // ---------- screenshot ----------
  // An element's box in its tab's top document (CSS pixels), cut to what its
  // scrolling areas and frames let through: { x, y, width, height, cut, frames },
  // cut saying why only part of it is there, frames the documents measured.
  async function elementRect(ref, byId) {
    const b = await resolveRef(ref)
    let frame = byId.get(b.frameId)
    if (frame?.documentId !== b.documentId)
      throw stale(ref, `tab ${b.tabId} no longer shows the page it came from`)
    const frames = [frame]
    const measure = async (rec, args) => {
      if (!rec || rec.receiverId !== args.receiverId) return { stale: true }
      try {
        return await ask(rec, 'rect', { id: args.localId, content: args.content })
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
    let scroll = el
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
      const at = await measure(receivers.get(o.documentId), { ...o, content: true })
      if (at.stale) throw stale(ref, 'the frame it is in left the page')
      box = {
        left: at.left + box.left * at.scaleX,
        top: at.top + box.top * at.scaleY,
        right: at.left + box.right * at.scaleX,
        bottom: at.top + box.bottom * at.scaleY,
      }
      cutTo(
        { left: at.left, top: at.top, right: at.left + at.width, bottom: at.top + at.height },
        'outside the visible part of the frame it is in',
      )
      cutTo(at.clip, CLIPPED)
      scroll = at
      documentId = o.documentId
      frame = byId.get(o.frameId)
      if (frame?.documentId !== documentId) throw stale(ref, 'the frame it is in changed')
      frames.push(frame)
    }
    return {
      x: box.left + scroll.scrollX,
      y: box.top + scroll.scrollY,
      width: box.right - box.left,
      height: box.bottom - box.top,
      cut,
      frames,
    }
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
    let measured = [] // the documents the rectangle was measured in
    let what
    try {
      const { top, byId } = await framesOf(tabId)
      measured = [top]
      const page = await ask(await topReceiver(tabId, top), 'viewport')
      if (ref != null) {
        const r = await elementRect(ref, byId)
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

  async function screenPoint(a, ref) {
    const nothing = 'Nothing was sent.'
    const hit = await a.read('hitCheck', { id: a.b.localId })
    if (!hit.ok) throw failure(`${ref} wasn't clicked: ${hit.why ?? "it couldn't be checked"}. ${nothing}`)
    let { x, y } = hit
    let [scaleX, scaleY] = [1, 1] // the frames' scale, from the element's document to the top one
    const { top, byId } = await framesOf(a.tabId)
    let frame = byId.get(a.b.frameId)
    if (frame?.documentId !== a.b.documentId)
      throw stale(ref, `tab ${a.tabId} no longer shows the page it came from`)
    let documentId = a.b.documentId
    const within = (lo, v, hi) => (lo == null || v >= lo) && (hi == null || v < hi)
    while (frame.frameId !== 0) {
      const o = owners.get(documentId)
      if (!o)
        throw failure(
          `can't place ${ref}'s frame in the page: take a snapshot that shows the frame, then try again. ${nothing}`,
        )
      const rec = receivers.get(o.documentId)
      let at
      try {
        at =
          rec?.receiverId === o.receiverId
            ? await ask(rec, 'rect', { id: o.localId, content: true })
            : { stale: true }
      } catch (e) {
        if (!e.gone) throw e
        at = { stale: true }
      }
      if (at.stale) throw stale(ref, 'the frame it is in left the page')
      x = at.left + x * at.scaleX
      y = at.top + y * at.scaleY
      scaleX *= at.scaleX
      scaleY *= at.scaleY
      const shown =
        within(at.left, x, at.left + at.width) &&
        within(at.top, y, at.top + at.height) &&
        within(at.clip.left, x, at.clip.right) &&
        within(at.clip.top, y, at.clip.bottom)
      if (!shown)
        throw failure(
          `${ref} wasn't clicked: its centre is outside the visible part of the frame it is in. ${nothing}`,
        )
      documentId = o.documentId
      frame = byId.get(o.frameId)
      if (frame?.documentId !== documentId) throw stale(ref, 'the frame it is in changed')
    }
    const s = await ask(await topReceiver(a.tabId, top), 'screen')
    if (!within(0, x, s.width) || !within(0, y, s.height))
      throw failure(`${ref} wasn't clicked: its centre is outside the page's visible area. ${nothing}`)
    // The screen point is rounded to a device pixel (up to half of one off),
    // and the browser places the event back in the element's document, in a
    // whole CSS pixel there (up to half of one more). So an event from it is
    // within one device pixel, in that document's CSS pixels, plus one CSS
    // pixel: 2 at 100%; more where a device pixel is more than one CSS pixel
    // (zoomed out, or in a frame scaled down).
    const near = (scale) => 1 / (s.ratio * scale) + 1
    return {
      x: Math.round((s.x + x) * s.ratio),
      y: Math.round((s.y + y) * s.ratio),
      cssX: x,
      cssY: y,
      inDoc: { x: hit.x, y: hit.y, tx: near(scaleX), ty: near(scaleY) },
    }
  }

  // One request to the tab's top document (hasFocus, focusedId, refocus).
  async function askPage(tabId, op, args = {}, signal) {
    const { top } = await framesOf(tabId)
    const rec = await topReceiver(tabId, top)
    signal?.throwIfAborted()
    return ask(rec, op, args)
  }
  return {
    tabFor,
    screenPoint,
    askPage,
    topReceiver,
    snapshot,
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
