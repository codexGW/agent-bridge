import { ERRORS } from './protocol.js'

// Public element refs (e12 and so on) and what each points at: { tabId,
// frameId, documentId, receiverId, localId }, the tab, the exact document and
// the receiver's private id for the element. A ref carries its own tab, so it
// is resolved without one. Numbers are never reused, across background and
// browser restarts too: they come from ranges reserved in local extension storage
// (refHighWater) before any of the range is issued.
// After a restart the unused rest of the last range is skipped and every map
// is empty, so an old ref is unknown, never another element.
//
// A document in the back/forward cache keeps its refs, suspended: they're
// refused while it's away and work again if it comes back (at most 30 kept
// per tab; older ones are forgotten).
const BLOCK = 4096
const KEY = 'refHighWater'
const MAX_SUSPENDED_PER_TAB = 30

export class RefError extends Error {
  constructor(code, message) {
    super(message)
    this.code = code
  }
}

export function createRefs(storage) {
  let next = null // the next number to issue
  let limit = null // the last number of the reserved range
  let reserving = null
  const pending = new Set() // issues waiting for storage, invalidated on document or tab removal
  const byRef = new Map() // n -> what ref n points at
  const byKey = new Map() // `${documentId}|${receiverId}|${localId}` -> n
  const suspended = new Map() // documentId -> tabId
  const key = (b) => `${b.documentId}|${b.receiverId}|${b.localId}`

  async function reserve() {
    const got = await storage.get({ [KEY]: 0 })
    const hw = got?.[KEY]
    if (!Number.isSafeInteger(hw) || hw < 0)
      throw new RefError(
        ERRORS.REF_ALLOCATOR_CORRUPT,
        'the stored ref counter is invalid, so no refs can be issued; reinstall the add-on or ask the user to clear its data',
      )
    if (hw > Number.MAX_SAFE_INTEGER - BLOCK)
      throw new RefError(ERRORS.REF_ALLOCATOR_EXHAUSTED, 'ref numbers are used up; reinstall the add-on')
    await storage.set({ [KEY]: hw + BLOCK })
    next = hw + 1
    limit = hw + BLOCK
  }

  function forget(n) {
    const b = byRef.get(n)
    if (!b) return
    byRef.delete(n)
    byKey.delete(key(b))
  }

  return {
    // The public ref for an element of a document (the same one each time
    // while the document and its receiver last).
    async issue(b) {
      const k = key(b)
      let n = byKey.get(k)
      if (n === undefined) {
        while (next === null || next > limit) {
          const request = { tabId: b.tabId, documentId: b.documentId }
          pending.add(request)
          try {
            reserving ??= reserve().finally(() => (reserving = null))
            await reserving
          } finally {
            pending.delete(request)
          }
          if (request.forgotten)
            throw new RefError(ERRORS.STALE_REF, 'the page went away while issuing a ref; take a new snapshot')
          if (byKey.has(k)) return `e${byKey.get(k)}` // issued meanwhile
        }
        n = next++
        byKey.set(k, n)
        byRef.set(n, {
          tabId: b.tabId,
          frameId: b.frameId,
          documentId: b.documentId,
          receiverId: b.receiverId,
          localId: b.localId,
        })
      }
      return `e${n}`
    },
    // What a ref points at, its tab included, or a RefError saying to
    // snapshot again.
    resolve(ref) {
      const m = /^e(\d{1,16})$/.exec(String(ref ?? ''))
      const b = m ? byRef.get(Number(m[1])) : undefined
      if (!b)
        throw new RefError(
          ERRORS.STALE_REF,
          `unknown ref ${ref}: its page is gone, or it came from before the add-on restarted; take a new snapshot and use a ref from it`,
        )
      if (suspended.has(b.documentId))
        throw new RefError(
          ERRORS.STALE_REF,
          `ref ${ref} belongs to a page tab ${b.tabId} has left (it's in the back/forward cache); take a new snapshot`,
        )
      return b
    },
    suspendDocument(tabId, documentId) {
      suspended.delete(documentId)
      suspended.set(documentId, tabId)
      const mine = [...suspended].filter(([, t]) => t === tabId).map(([d]) => d)
      if (mine.length > MAX_SUSPENDED_PER_TAB) {
        this.forgetDocument(mine[0])
        return mine[0]
      }
    },
    resumeDocument(documentId) {
      suspended.delete(documentId)
    },
    forgetDocument(documentId) {
      for (const r of pending) if (r.documentId === documentId) r.forgotten = true
      suspended.delete(documentId)
      for (const [n, b] of byRef) if (b.documentId === documentId) forget(n)
    },
    // Element ids a receiver released (it keeps at most 10,000 at once on a
    // page that never reloads): their refs are forgotten, their numbers never
    // reused.
    forgetLocal(documentId, receiverId, localIds) {
      for (const id of localIds) {
        const n = byKey.get(`${documentId}|${receiverId}|${id}`)
        if (n !== undefined) forget(n)
      }
    },
    // Too many releases to list: keep only the refs of this receiver whose
    // ids are in keep (every id the receiver still holds).
    retainOnly(documentId, receiverId, keep) {
      for (const [n, b] of byRef)
        if (b.documentId === documentId && b.receiverId === receiverId && !keep.has(b.localId)) forget(n)
    },
    forgetTab(tabId) {
      for (const r of pending) if (r.tabId === tabId) r.forgotten = true
      for (const [d, t] of suspended) if (t === tabId) suspended.delete(d)
      for (const [n, b] of byRef) if (b.tabId === tabId) forget(n)
    },
    size: () => byRef.size,
  }
}
