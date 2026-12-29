;(() => {
  'use strict'
  if (globalThis.__agentBridgeWatch) return
  // One short-lived listener set for the requested point. Keep the actual
  // contextmenu event so the page can still cancel it after capture.
  function createRecorder(target, clock) {
    // Between a real left button's release and its click, Firefox itself asks for one
    // timer, which isn't the page's.
    let released = null // how many had been asked for by then
    const between = {
      mouseup(e) {
        released = e.button === 0 ? clock.timers() : null
      },
      click(e) {
        if (!e.isTrusted) return
        if (released !== null && clock.timers() > released) clock.discount()
        released = null
      },
    }
    // Where the page is on the screen, and its size. Both change as the browser shows or
    // hides a bar of its own, and the point aimed at is then somewhere else in the page.
    const place = () =>
      [target.mozInnerScreenX, target.mozInnerScreenY, target.innerWidth, target.innerHeight].join()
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
        moved: place() !== active.place,
      }
    }
    function disarm() {
      if (!active) return null
      clock.clearTimeout(active.timer)
      for (const t of events) active.el.removeEventListener(t, active.fn, true)
      for (const [type, fn] of Object.entries(between)) target.removeEventListener(type, fn, true)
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
      active = { el, fn, got: [], menu: null, place: place(), timer: clock.setTimeout(disarm, 15000) }
      for (const t of events) el.addEventListener(t, fn, true)
      for (const [type, fn] of Object.entries(between)) target.addEventListener(type, fn, true)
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
    const others = { setTimeout: 0, requestAnimationFrame: 0 } // since the first call here
    const take = (ask, ...args) => {
      const id = target[ask](...args)
      others[ask] += id - (last[ask] ?? id - 1) - 1
      last[ask] = id
      return id
    }
    const setTimeout = (fn, ms) => take('setTimeout', fn, ms)
    const requestAnimationFrame = (fn) => take('requestAnimationFrame', fn)
    const timers = () => (target.clearTimeout(setTimeout(() => {})), others.setTimeout)
    const frames = () => (
      target.cancelAnimationFrame(requestAnimationFrame(() => {})),
      others.requestAnimationFrame
    )
    return {
      setTimeout,
      requestAnimationFrame,
      clearTimeout: (id) => target.clearTimeout(id),
      now: () => target.performance.now(),
      timers,
      asked: () => timers() + frames(),
      // One of the timers wasn't the page's.
      discount: () => others.setTimeout--,
    }
  }
  // How the page is getting on: what its DOM did (read-only), shadow trees included,
  // open and closed, and what it asked for. One observer watches the document and every
  // shadow root a bounded walk finds, until nobody has asked for 5 seconds.
  function createPulse(clock, shadowOf) {
    const MAX_CHANGES = 10_000 // past that the page counts as busy
    let watching = null // { mo, roots, complete, changes, last }
    let quit // the timer that ends it
    let asked = -1 // how much the page had asked for by the last pulse, which isn't known at first
    let framed = false // whether its frames are waited for
    let rest = null // the half second that the add-on last began: { over }
    let due = null // ...and the one since the page last asked for something
    function noted(list) {
      watching.changes += list.length
      // A style attribute alone may change all the time, as in an animation.
      if (list.some((r) => r.type !== 'attributes' || r.attributeName !== 'style'))
        watching.last = clock.now()
      if (watching.changes > MAX_CHANGES) watching.mo.disconnect()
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
    // With a new observer, as the last one would go on watching roots that left the page.
    function start() {
      stop()
      watching = { mo: new MutationObserver(noted), ...shadowRoots(), changes: 0, last: clock.now() }
      for (const root of [document, ...watching.roots])
        watching.mo.observe(root, { subtree: true, childList: true, attributes: true, characterData: true })
    }
    function stop() {
      watching?.mo.disconnect()
      watching = null
    }
    // A shadow root attached since the start (to an element already there) is no
    // mutation of the trees watched. null if that can't be told.
    function newRoot() {
      const now = shadowRoots()
      if ([...now.roots].some((root) => !watching.roots.has(root))) return true
      return watching.complete && now.complete ? false : null
    }
    // Half a second of the page's own time, and its next frame too, if that comes within
    // another second. By then, what was asked for before has come, but for longer timers.
    function halfSecond() {
      const half = { over: false }
      const over = () => (half.over = true)
      let up = false
      let ahead = framed
      if (framed) clock.requestAnimationFrame(() => ((ahead = false), up && over()))
      clock.setTimeout(() => {
        up = true
        if (ahead) clock.setTimeout(over, 1000)
        else over()
      }, 500)
      return half
    }
    // fresh: a step starts, and goesOn: of an action that had one before, whose timers count
    // too. rest: begins a half second, and frame: with its next frame, as in any that
    // follows. end: tells of new shadow roots too.
    return function pulse({
      fresh = false,
      goesOn = false,
      rest: again = false,
      frame = false,
      end = false,
    } = {}) {
      if (fresh || !watching) start()
      clock.clearTimeout(quit)
      quit = clock.setTimeout(stop, 5000)
      if (again) ((framed = frame), (rest = halfSecond()))
      const before = asked
      asked = clock.asked()
      if (fresh && !goesOn) due = rest = null
      else if (asked > before) due = halfSecond()
      return {
        changed: watching.changes > 0,
        quiet: watching.changes > MAX_CHANGES ? 0 : clock.now() - watching.last,
        due: due?.over === false,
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
      // Until the page's second frame from now.
      drawn: () =>
        new Promise((done) => clock.requestAnimationFrame(() => clock.requestAnimationFrame(done))),
      pulse: createPulse(clock, shadowOf),
    }
  }
  Object.assign(createOperations, { createRecorder, createClock, createPulse })
  Object.defineProperty(globalThis, '__agentBridgeWatch', { value: Object.freeze(createOperations) })
})()
