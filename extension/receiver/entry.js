// The page receiver: one per document the add-on reads, injected (with outline.js
// just before it) into that exact document in the add-on's isolated world,
// the first time the document is read. It keeps the private element ids
// behind refs (a WeakMap, nothing written into the page) and answers a closed
// set of reads, only to the add-on's own background
// (messages are addressed to this document, so they are this receiver's). It
// takes no code or function arguments and runs nothing on its own.
;(() => {
  'use strict'
  const NS = '__agentBridgeReceiver'
  // Already here (the background restarted, or the page is read again).
  if (globalThis[NS]) return { receiverId: globalThis[NS].receiverId, existing: true }
  const dom = globalThis.__agentBridgeOutline
  if (!dom) return { error: 'the outline module is missing' }

  // (crypto.randomUUID needs a secure context; plain http pages aren't one.)
  const receiverId = [...crypto.getRandomValues(new Uint32Array(4))].map((n) => n.toString(36)).join('-')
  // At most MAX_REFS elements have ids at once. A single-page app never
  // reloads, so ids are released: when the table is full, first those of
  // elements gone from the document, then the least recently used ones that
  // the snapshot being taken hasn't shown, down to RELEASE_TO. A released id
  // is never reused: its ref then reads as stale ("take a new snapshot"), and
  // the element gets a new id if it's shown again.
  const MAX_REFS = 10_000
  const RELEASE_TO = 7_500
  const ids = new WeakMap() // Element -> local id
  const els = new Map() // local id -> { ref: WeakRef<Element>, used }, least recently used first
  let nextLocal = 1
  let fullAt = -1 // skip repeated scans once all 10,000 ids belong to this snapshot
  let reading = 0 // which snapshot is being taken (ids it shows are kept)

  // Released ids not yet reported to the background (with the next
  // snapshot), which then forgets their refs. Bounded: past that, the
  // snapshot says so with every id still held, and the background forgets
  // the rest of this receiver's refs.
  let released = []
  let releasedOverflow = false
  function release(id, e) {
    els.delete(id)
    if (released.length < 50_000) released.push(id)
    else releasedOverflow = true
    const el = e.ref.deref()
    if (el && ids.get(el) === id) ids.delete(el)
  }
  function makeRoom() {
    for (const [id, e] of els) {
      const el = e.ref.deref()
      if (!el || !el.isConnected || el.ownerDocument !== document) release(id, e)
    }
    for (const [id, e] of els) {
      if (els.size <= RELEASE_TO || e.used >= reading) break
      release(id, e)
    }
  }
  const reg = {
    localIdOf(el) {
      let id = ids.get(el)
      if (id != null) {
        // Used again: to the back of the line.
        const e = els.get(id)
        els.delete(id)
        e.used = reading
        els.set(id, e)
        return id
      }
      if (els.size >= MAX_REFS) {
        if (fullAt === reading) return null
        makeRoom()
        if (els.size >= MAX_REFS) {
          fullAt = reading
          return null
        }
      }
      id = nextLocal++
      ids.set(el, id)
      els.set(id, { ref: new WeakRef(el), used: reading })
      return id
    },
    // The element behind a local id, if it's still in this document.
    elementOf(id) {
      const el = els.get(id)?.ref.deref() ?? null
      return el && el.isConnected && el.ownerDocument === document ? el : null
    },
  }
  const withElement = (id, fn) => {
    const el = reg.elementOf(id)
    return el ? fn(el) : { stale: true }
  }

  const READ = {
    snapshot: ({ rootId = null, interactive = false, maxNodes, cpuMs, maxBytes, maxWork }) => {
      reading++
      const root = rootId == null ? null : reg.elementOf(rootId)
      if (rootId != null && !root) return { stale: true }
      // Inside something hidden now: nothing of it is shown.
      if (root && dom.hiddenNow(root)) return { hidden: true }
      const out = dom.snapshot(reg, { root, interactive: !!interactive, maxNodes, cpuMs, maxBytes, maxWork })
      if (releasedOverflow) {
        out.releasedOverflow = true
        out.retained = [...els.keys()]
      } else if (released.length) out.released = released
      released = []
      releasedOverflow = false
      return out
    },
    viewport: () => dom.viewport(),
    rect: ({ id, content = false }) => withElement(id, (el) => dom.rectOf(el, !!content)),
  }
  // Additional classic scripts injected before entry can supply operation
  // factories. All operations share the same document-local registry.
  for (const factory of [globalThis.__agentBridgeActions, globalThis.__agentBridgeWatch]) {
    if (factory) Object.assign(READ, factory({ reg, withElement, outline: dom }))
  }
  Object.defineProperty(globalThis, NS, { value: Object.freeze({ receiverId }) })

  browser.runtime.onMessage.addListener((msg, sender) => {
    // Only the add-on's own background, not a content script.
    if (sender.id !== browser.runtime.id || sender.tab || typeof msg?.op !== 'string') return
    const fn = Object.hasOwn(READ, msg.op) ? READ[msg.op] : null
    if (!fn) return Promise.resolve({ error: `unknown operation ${String(msg.op).slice(0, 40)}` })
    const failed = (e) => ({ error: String(e?.message || e).slice(0, 300) })
    try {
      return Promise.resolve(fn(msg.args && typeof msg.args === 'object' ? msg.args : {})).then(
        (value) => ({ value }),
        failed,
      )
    } catch (e) {
      return Promise.resolve(failed(e))
    }
  })
  // The back/forward cache: the background suspends this document's refs
  // while it's away and restores them if it comes back; a document that is
  // gone for good loses them.
  addEventListener('pagehide', (e) => {
    void browser.runtime.sendMessage({ type: 'pagehide', receiverId, persisted: e.persisted }).catch(() => {})
  })
  addEventListener(
    'pageshow',
    (e) =>
      void (e.persisted && browser.runtime.sendMessage({ type: 'pageshow', receiverId }).catch(() => {})),
  )
  return { receiverId, existing: false }
})()
