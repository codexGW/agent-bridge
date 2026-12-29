;(() => {
  'use strict'
  if (globalThis.__agentBridgeWatch) return
  // One short-lived listener set for the requested point. Keep the actual
  // contextmenu event so the page can still cancel it after capture.
  function createRecorder(target, clock) {
    const events = [
      'pointerover',
      'pointerenter',
      'mouseover',
      'mouseenter',
      'pointermove',
      'mousemove',
      'pointerdown',
      'mousedown',
      'contextmenu',
      'pointerup',
      'mouseup',
      'click',
      'auxclick',
      'dblclick',
    ]
    let active
    function seen() {
      if (!active) return null
      const { got, menu } = active
      return {
        events: got.map((e) => ({ ...e })),
        menuCancelled: !menu ? null : menu.eventPhase !== 0 ? 'pending' : menu.defaultPrevented,
      }
    }
    function disarm() {
      if (!active) return null
      clock.clearTimeout(active.timer)
      for (const t of events) active.el.removeEventListener(t, active.fn, true)
      target.removeEventListener('pagehide', disarm, true)
      const result = seen()
      active = null
      return result
    }
    function arm(el, { x, y, tx, ty }) {
      disarm()
      function fn(e) {
        if (!e.isTrusted || !(Math.abs(e.clientX - x) <= tx && Math.abs(e.clientY - y) <= ty)) return
        active.got.push({
          type: e.type,
          button: e.button,
          detail: e.detail,
          alt: e.altKey,
          ctrl: e.ctrlKey,
          meta: e.metaKey,
          shift: e.shiftKey,
        })
        if (e.type === 'contextmenu') active.menu = e
      }
      active = { el, fn, got: [], menu: null, timer: clock.setTimeout(disarm, 15000) }
      for (const t of events) el.addEventListener(t, fn, true)
      target.addEventListener('pagehide', disarm, true)
      return true
    }
    return { arm, seen, disarm }
  }
  function createOperations({ withElement, outline: { shadowOf } }) {
    const recorder = createRecorder(globalThis, globalThis)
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
      realArm: ({ id, ...point }) => withElement(id, (el) => recorder.arm(el, point)),
      realSeen: recorder.seen,
      realDisarm: recorder.disarm,
      settle: ({ ms, watch }) => {
        const s = settle(Number(ms) || 400)
        watching.set(watch, s)
        return s.done.finally(() => watching.delete(watch))
      },
      settleNow: ({ watch, ifChanged }) => (watching.get(watch)?.finish(ifChanged === true), true),
      // Ends once the page's timers due in ms have run and, with frame, its next
      // frame too, if that comes within another second. Gives how many ms ago that
      // was drawn, or 0.
      rest: async ({ ms, frame }) => {
        const wait = (ms) => new Promise((done) => setTimeout(done, ms))
        const drawn = frame && new Promise((done) => requestAnimationFrame(() => done(performance.now())))
        await wait(ms)
        const at = await Promise.race([drawn, wait(1000)])
        return at ? performance.now() - at : 0
      },
    }
  }
  createOperations.createRecorder = createRecorder
  Object.defineProperty(globalThis, '__agentBridgeWatch', { value: Object.freeze(createOperations) })
})()
