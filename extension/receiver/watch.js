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
  // The page's timers and its frames are each numbered one by one, whoever asks for
  // them (an interval counts once). So one asked for here tells how many others were
  // since the last one, with nothing in the page changed.
  function createClock(target) {
    const last = {}
    let asked = 0
    const take = (ask, ...args) => {
      const id = target[ask](...args)
      asked += id - (last[ask] ?? id - 1) - 1
      last[ask] = id
      return id
    }
    const setTimeout = (fn, ms) => take('setTimeout', fn, ms)
    const requestAnimationFrame = (fn) => take('requestAnimationFrame', fn)
    return {
      setTimeout,
      requestAnimationFrame,
      clearTimeout: (id) => target.clearTimeout(id),
      now: () => target.performance.now(),
      // How many timers and frames the page asked for since the first call here, up to
      // the last timer that was taken.
      asked() {
        target.cancelAnimationFrame(requestAnimationFrame(() => {}))
        return asked
      },
    }
  }
  // How the page is getting on: what its DOM did (read-only), shadow trees included,
  // open and closed, and what it asked for. One observer watches the document and every
  // shadow root a bounded walk finds, until nobody has asked for 5 seconds. The numbers
  // go on counting from its start.
  function createPulse(clock, shadowOf) {
    const MAX_CHANGES = 10_000 // from one start; past that the page counts as busy
    let watching = null // { mo, roots, complete, changes, most, last }
    let quit // the timer that ends it
    let rest = null // the page's half second: { over }
    function noted(list) {
      watching.changes += list.length
      // A style attribute alone may change all the time, as in an animation.
      if (list.some((r) => r.type !== 'attributes' || r.attributeName !== 'style'))
        watching.last = clock.now()
      if (watching.changes > watching.most) watching.mo.disconnect()
    }
    // The shadow roots; complete: false if the walk was cut short.
    function shadowRoots() {
      const roots = new Set()
      const cursors = document.documentElement ? [document.documentElement] : []
      for (let n = 0; cursors.length;) {
        const c = cursors.pop()
        if (++n > 200_000 || roots.size > 2_000) return { roots, complete: false }
        if (c.nextSibling) cursors.push(c.nextSibling)
        if (c.nodeType !== 1) continue
        if (c.firstChild) cursors.push(c.firstChild)
        const root = shadowOf(c)
        if (!root) continue
        roots.add(root)
        if (root.firstChild) cursors.push(root.firstChild)
      }
      return { roots, complete: true }
    }
    function start() {
      rest = null
      watching ??= { mo: new MutationObserver(noted), changes: 0, last: clock.now() }
      Object.assign(watching, shadowRoots(), { most: watching.changes + MAX_CHANGES })
      for (const root of [document, ...watching.roots])
        watching.mo.observe(root, { subtree: true, childList: true, attributes: true, characterData: true })
    }
    function stop() {
      watching.mo.disconnect()
      watching = null
    }
    // A shadow root attached since the start (to an element already there) is no
    // mutation of the trees watched. null if that can't be told.
    function newRoot() {
      const now = shadowRoots()
      if ([...now.roots].some((root) => !watching.roots.has(root))) return true
      return watching.complete && now.complete ? false : null
    }
    // The page's own half second, and with frame its next frame too if that comes within
    // another second: by then, what it asked for before this has come if it was due.
    function begin(frame) {
      const mine = (rest = { over: false })
      const over = () => (mine.over = true)
      let drawn = !frame
      let due = false
      if (frame) clock.requestAnimationFrame(() => ((drawn = true), due && over()))
      clock.setTimeout(() => {
        due = true
        if (drawn) over()
        else clock.setTimeout(over, 1000)
      }, 500)
    }
    // fresh: an action starts. rest: begins the page's half second anew. end: tells of
    // new shadow roots too.
    return function pulse({ fresh = false, rest: again = false, frame = false, end = false } = {}) {
      if (fresh || !watching) start()
      clock.clearTimeout(quit)
      quit = clock.setTimeout(stop, 5000) // a new one each time, which counts the page's
      if (again) begin(frame)
      noted(watching.mo.takeRecords())
      return {
        changes: watching.changes,
        quiet: watching.changes > watching.most ? 0 : clock.now() - watching.last,
        asked: clock.asked(),
        rested: rest?.over === true,
        ...(end && { newRoot: newRoot() }),
      }
    }
  }
  function createOperations({ withElement, outline: { shadowOf } }) {
    const clock = createClock(globalThis)
    const recorder = createRecorder(globalThis, clock)
    return {
      realArm: ({ id, ...point }) => withElement(id, (el) => recorder.arm(el, point)),
      realSeen: recorder.seen,
      realDisarm: recorder.disarm,
      pulse: createPulse(clock, shadowOf),
    }
  }
  Object.assign(createOperations, { createRecorder, createClock, createPulse })
  Object.defineProperty(globalThis, '__agentBridgeWatch', { value: Object.freeze(createOperations) })
})()
