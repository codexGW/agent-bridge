;(() => {
  'use strict'
  if (globalThis.__agentBridgeWatch) return
  function createOperations({ outline: { shadowOf } }) {
    // DOM changes for a short while after an action (bounded; read-only),
    // shadow trees included, open and closed: one observer on the document
    // and on every shadow root a bounded walk finds. If the walk was cut short
    // and nothing was seen, whether anything changed isn't known (null).
    // finish() ends it now, or with ifChanged only if a change has been seen
    // (the background times it, since a background tab's timers are held to a
    // second or more); the timer ends it otherwise.
    function settle(ms) {
      let changes = 0
      let finish = () => {}
      const done = new Promise((resolve) => {
        const mo = new MutationObserver((list) => {
          changes += list.length
          if (changes > 10_000) mo.disconnect()
        })
        const opts = { subtree: true, childList: true, attributes: true, characterData: true }
        mo.observe(document, opts)
        // The shadow roots, found by a bounded walk; complete: false if it was
        // cut short.
        const shadowRoots = () => {
          const found = []
          const cursors = document.documentElement ? [document.documentElement] : []
          let n = 0
          while (cursors.length) {
            const c = cursors.pop()
            if (++n > 200_000 || found.length > 2_000) return { found, complete: false }
            if (c.nextSibling) cursors.push(c.nextSibling)
            if (c.nodeType !== 1) continue
            if (c.firstChild) cursors.push(c.firstChild)
            const sr = shadowOf(c)
            if (sr) {
              found.push(sr)
              if (sr.firstChild) cursors.push(sr.firstChild)
            }
          }
          return { found, complete: true }
        }
        const start = shadowRoots()
        for (const sr of start.found) mo.observe(sr, opts)
        // A shadow root attached meanwhile (to an element already there) is
        // no mutation of the trees watched: looked for again at the end.
        const newRoot = () => {
          const known = new Set(start.found)
          const end = shadowRoots()
          return end.found.some((sr) => !known.has(sr)) ? true : start.complete && end.complete ? false : null
        }
        let ended = false
        // ifChanged: only if a change has been seen by now; if none has, the
        // timer ends the watch.
        finish = (ifChanged) => {
          if (ended) return
          changes += mo.takeRecords().length
          if (ifChanged && !changes) return
          ended = true
          clearTimeout(timer)
          mo.disconnect()
          resolve({ domChanged: changes > 0 ? true : newRoot() })
        }
        const timer = setTimeout(() => finish(false), Math.max(0, Math.min(ms, 1000)))
      })
      return { done, finish: (ifChanged) => finish(ifChanged === true) }
    }
    const watching = new Map()
    return {
      // Whether the page's DOM changes over the next moment (read-only), and
      // ending that watch now, when the background has timed it (with
      // ifChanged, only if a change has been seen by then).
      settle: ({ ms, watch }) => {
        const s = settle(Number(ms) || 400)
        watching.set(watch, s)
        return s.done.finally(() => watching.delete(watch))
      },
      settleNow: ({ watch, ifChanged }) => (watching.get(watch)?.finish(ifChanged === true), true),
    }
  }
  Object.defineProperty(globalThis, '__agentBridgeWatch', { value: Object.freeze(createOperations) })
})()
