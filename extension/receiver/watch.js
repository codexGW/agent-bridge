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
        if (released !== null && clock.timers() > released) clock.leaveOut(1)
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
      for (const on of active.getting) for (const t of events) on.removeEventListener(t, active.fn, true)
      for (const [type, fn] of Object.entries(between)) target.removeEventListener(type, fn, true)
      target.removeEventListener('pagehide', disarm, true)
      const result = seen()
      active = null
      return result
    }
    // What gets the events at a point of an element: it, or if it is an image with a map,
    // an area of that.
    const gettersAt = (el) => {
      const maps = el.useMap ? [...el.getRootNode().querySelectorAll('map')] : []
      return [el, ...maps.filter((map) => el.useMap === `#${map.name}`)]
    }
    function arm(el, { x, y, tx, ty }) {
      disarm()
      function fn(e) {
        if (!e.isTrusted || !(Math.abs(e.clientX - x) <= tx && Math.abs(e.clientY - y) <= ty)) return
        // What a label passes on to its control isn't another click.
        if (e.type === 'click' && active.got.at(-1)?.type === 'click') return
        active.got.push({
          type: e.type,
          x: e.clientX,
          y: e.clientY,
          button: e.button,
          detail: e.detail,
          alt: e.altKey,
          ctrl: e.ctrlKey,
          meta: e.metaKey,
          shift: e.shiftKey,
        })
        if (e.type === 'contextmenu') active.menu = e
      }
      const timer = clock.setTimeout(disarm, 15000)
      active = { getting: gettersAt(el), fn, got: [], menu: null, place: place(), timer }
      for (const on of active.getting) for (const t of events) on.addEventListener(t, fn, true)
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
    let left = 0 // how many of those are left out, as they aren't the page's
    const take = (ask, ...args) => {
      const id = target[ask](...args)
      others[ask] += id - (last[ask] ?? id - 1) - 1
      last[ask] = id
      return id
    }
    const setTimeout = (fn, ms) => take('setTimeout', fn, ms)
    const requestAnimationFrame = (fn) => take('requestAnimationFrame', fn)
    // Far off: each time that the next one due is cancelled in a background tab, Firefox
    // has those after it wait for another second.
    const timers = () => (target.clearTimeout(setTimeout(() => {}, 1e9)), others.setTimeout)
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
      asked: () => timers() + frames() - left,
      leaveOut: (n) => (left += n),
    }
  }
  // Has the observer watch the document and its shadow trees (read-only).
  function observe(mo, roots) {
    for (const root of [document, ...roots])
      mo.observe(root, { subtree: true, childList: true, attributes: true, characterData: true })
  }
  // Has the page say so once it changes, for a call that waits for that.
  function createTell(say, shadowRootsIn) {
    let mo
    return function tell() {
      mo?.disconnect()
      mo = new MutationObserver(() => (mo.disconnect(), say('changed')))
      observe(mo, shadowRootsIn(document).roots)
    }
  }
  // How the page is getting on: what its DOM did, shadow trees included, open and closed,
  // and what it asked for. One observer watches the document and every shadow root a
  // bounded walk finds, until nobody has asked for 5 seconds.
  function createPulse(clock, shadowRootsIn) {
    const MAX_CHANGES = 10_000 // past that the page counts as busy
    const first = globalThis.__agentBridgeFirst // told of a change before all others, where it is
    let watching = null // { mo, roots, complete, changes, last }
    let quit // the timer that ends it
    let asked = -1 // how much the page had asked for by the last pulse, which isn't known at first
    let known // the same, when it was last looked at
    let before = null // ...and when first was told of a change
    let after = null // until others have asked for more in turn: { until }, the longest that takes
    let framed = false // whether its frames are waited for
    let rested = 0 // when the last half second that is over began, by the add-on's clock
    let due = null // { at }, when the page last asked for something, until half a second is over
    function noted(list) {
      if (before !== null) others()
      watching.changes += list.length
      // A style attribute alone may change all the time, as in an animation.
      if (list.some((r) => r.type !== 'attributes' || r.attributeName !== 'style'))
        watching.last = clock.now()
      if (watching.changes > MAX_CHANGES) unwatch()
    }
    // Leaves out what others ask for as they hear of a change, as another add-on may that
    // looks through what is new: a timer, and once that comes, more. Observers are told in
    // the order they were made, so what is asked for between the first and this one, the
    // last, isn't the page's, but for its own observers'. A timer that is due just after
    // theirs tells what these asked for.
    function others() {
      const n = clock.asked() - before
      before = null
      if (n <= 0) return
      clock.leaveOut(n)
      if (!after) known = clock.asked()
      const mark = (after = { until: after?.until ?? clock.now() + 50 })
      clock.setTimeout(() => {
        if (after !== mark) return // others heard of another change since
        after = null
        clock.leaveOut(clock.asked() - known)
      }, 5)
    }
    // With a new observer, as the last one would go on watching roots that left the page.
    function start() {
      stop()
      const mo = new MutationObserver(noted)
      watching = { mo, ...shadowRootsIn(document), changes: 0, last: clock.now() }
      observe(mo, watching.roots)
      if (!first) return
      first.told = () => (before = clock.asked())
      observe(first.mo, watching.roots)
    }
    function unwatch() {
      watching?.mo.disconnect()
      first?.mo.disconnect()
    }
    function stop() {
      unwatch()
      watching = null
    }
    // A shadow root attached since the start (to an element already there) is no
    // mutation of the trees watched. null if that can't be told.
    function newRoot() {
      const now = shadowRootsIn(document)
      if ([...now.roots].some((root) => !watching.roots.has(root))) return true
      return watching.complete && now.complete ? false : null
    }
    // Half a second of the page's own time, and its next frame too, if that comes within
    // another second. By then, what was asked for before has come, but for longer timers.
    function halfSecond(over) {
      let up = false
      let ahead = framed
      if (framed) clock.requestAnimationFrame(() => ((ahead = false), up && over()))
      clock.setTimeout(() => {
        up = true
        if (ahead) clock.setTimeout(over, 1000)
        else over()
      }, 500)
    }
    // For a moment after others asked for something, what comes may be theirs.
    const unsure = () => after !== null && clock.now() < after.until
    // Whether the page asked for something since it was last looked at, as far as that is sure.
    function asks(anew) {
      const last = asked
      if (anew || !unsure()) known = clock.asked()
      asked = known
      return asked > last
    }
    // Whether it is on its way in a background tab, where each step takes a second: it changed
    // as it last asked for something, and that hasn't come.
    const midway = () =>
      due !== null && document.hidden && watching.changes > 0 && Math.abs(watching.last - due.at) < 100
    // fresh: a step starts, and goesOn: of an action that had one before, whose timers count
    // too. rest: a half second begins, at that time by the add-on's clock, and frame: with the
    // page's next frame, as in any that follows. end: tells of new shadow roots too.
    return function pulse({
      fresh = false,
      goesOn = false,
      rest: began = 0,
      frame = false,
      end = false,
    } = {}) {
      if (fresh || !watching) start()
      clock.clearTimeout(quit)
      quit = clock.setTimeout(stop, 5000)
      if (began) ((framed = frame), halfSecond(() => (rested = Math.max(rested, began))))
      const anew = fresh && !goesOn
      const more = asks(anew)
      if (anew) due = null
      else if (more) {
        const half = (due = { at: clock.now() })
        halfSecond(() => half === due && (due = null))
      }
      return {
        changed: watching.changes > 0,
        quiet: watching.changes > MAX_CHANGES ? 0 : clock.now() - watching.last,
        due: due !== null,
        rested: unsure() ? 0 : rested,
        midway: midway(),
        ...(end && { newRoot: newRoot() }),
      }
    }
  }
  function createOperations({ withElement, say, clock, outline: { shadowRootsIn } }) {
    const recorder = createRecorder(globalThis, clock)
    return {
      realArm: ({ id, ...point }) => withElement(id, (el) => recorder.arm(el, point)),
      realSeen: recorder.seen,
      realDisarm: recorder.disarm,
      // Until the page's second frame from now.
      drawn: () =>
        new Promise((done) => clock.requestAnimationFrame(() => clock.requestAnimationFrame(done))),
      pulse: createPulse(clock, shadowRootsIn),
      tell: createTell(say, shadowRootsIn),
    }
  }
  Object.assign(createOperations, { createRecorder, createClock, createPulse })
  Object.defineProperty(globalThis, '__agentBridgeWatch', { value: Object.freeze(createOperations) })
})()
