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
      frames,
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
  // uBlock Origin looks through what changes in a page. What it asks for to do so isn't the
  // page's. One of its two observers asks for a timer of 1 ms once anything came or went,
  // and as that comes for a frame and another timer. The second asks for a frame and a timer
  // at once: at new elements, and at a class or an id that it hasn't met. Neither asks for
  // more until its frame has come. (If none does in 20 seconds, as in a minimized window, it
  // goes on without. What it asks for from then until a frame comes counts as the page's.)
  // Observers are told of a change in the order they were made, so both ask between the
  // first of all and the last. The page's own may ask there too, so only what fits is left
  // out: in a round of observers, and between two timers right before and after its own. At a
  // hundred additions one by one the first asks for a frame at once, which doesn't fit.
  function createUBlock(clock) {
    let seen = false // whether it was seen at work in this page
    let looking // whether the first of its observers waits for its timer or frame, if known
    let reading = false // whether the second is known to wait for its frame
    const met = new Set() // the classes and ids that it is known to have met
    let doubt = false // whether it is still to be told if what was asked for was its own
    let round = null // while observers are told of a change: what had been asked for before
    let between // what had been asked for right before its timer came
    const count = () => [clock.timers(), clock.frames()]
    const since = ([timers, frames]) => [clock.timers() - timers, clock.frames() - frames]
    // To it an id is one name, and only a space parts two classes.
    function meet(kind, value) {
      if (!value) return
      const names = kind === 'id' ? [value.trim()] : value.split(' ').map((name) => name.trimEnd())
      for (const name of names) if (name) met.add(`${kind} ${name}`)
    }
    // Whether the second asks at that: an element that is there, but for some kinds, and a
    // class or an id that it hasn't met. It has met what an element had before, which the
    // first record of a change there tells.
    const skipped = ['br', 'head', 'link', 'meta', 'script', 'style']
    const read = (n) => n.nodeType === 1 && n.parentElement && !skipped.includes(n.localName)
    function news(list) {
      const told = { class: new Set(), id: new Set() }
      const first = ({ attributeName: kind, target }) =>
        kind && !told[kind].has(target) && told[kind].add(target)
      const changed = list.filter(first)
      for (const { attributeName: kind, oldValue } of changed) meet(kind, oldValue)
      const { size } = met
      for (const { attributeName: kind, target } of changed) meet(kind, target.getAttribute(kind))
      return met.size > size || list.some(({ addedNodes }) => [].some.call(addedNodes, read))
    }
    // It may have begun to wait with nobody watching. That is over once a timer and then a
    // frame have come.
    function lost() {
      looking = null
      clock.setTimeout(() => clock.requestAnimationFrame(() => (looking ??= false)), 1)
    }
    lost()
    return {
      lost,
      unsure: () => doubt,
      // An action begins, for which what was asked for before doesn't count. The timer that
      // would tell of it may never come: a page can cancel all there are.
      anew: () => (doubt = false),
      // The first observer is told of a change.
      told(list) {
        const looks = !looking && list.some((r) => r.type === 'childList')
        round = { before: count(), looks, reads: news(list) && !reading }
        if (looks) clock.setTimeout(() => (between = count()), 1)
      },
      // The last one is.
      heard() {
        if (!round) return
        const { before, looks } = round
        const [timers, frames] = since(before)
        const reads = round.reads && timers > looks && frames > 0
        round = null
        const its = looks + 2 * reads
        const fits = timers === looks + reads && frames === +reads
        if (fits) clock.leaveOut(its)
        if (reads) {
          reading = true
          clock.requestAnimationFrame(() => (reading = false))
        }
        // Without a timer it didn't ask: it waits already, or isn't at work in this page.
        if (!looks || !timers) return
        // If it was waiting already, it asked for less and the page made up for that. And
        // one timer alone may be the page's, unless it was seen at work there.
        doubt = looking === null || !(reads || seen)
        looking = true
        clock.setTimeout(() => {
          const [timers, frames] = since(between)
          if (timers === 1 && frames === 1) {
            clock.leaveOut(2)
            seen = true
          } else if (fits) clock.leaveOut(-its)
          doubt = false
          clock.requestAnimationFrame(() => (looking = false))
        }, 1)
      },
    }
  }
  // How the page is getting on: what its DOM did, shadow trees included, open and closed,
  // and what it asked for. One observer watches the document and every shadow root a
  // bounded walk finds, until nobody has asked for 5 seconds.
  function createPulse(clock, shadowRootsIn) {
    const MAX_CHANGES = 10_000 // past that the page counts as busy
    const first = globalThis.__agentBridgeFirst // told of a change before all others, where it is
    const ublock = createUBlock(clock)
    let watching = null // { mo, roots, complete, changes, last }
    let quit // the timer that ends it
    let asked = -1 // how much the page had asked for by the last pulse, which isn't known at first
    let known = clock.asked() // the same, from when it was first read on
    let framed = false // whether its frames are waited for
    let rested = 0 // when the last half second that is over began, by the add-on's clock
    let due = null // { at, early }, when the page last asked for something, until half a second is over
    function noted(list) {
      ublock.heard()
      watching.changes += list.length
      // A style attribute alone may change all the time, as in an animation.
      if (list.some((r) => r.type !== 'attributes' || r.attributeName !== 'style'))
        watching.last = clock.now()
      if (watching.changes > MAX_CHANGES) unwatch()
    }
    // With a new observer, as the last one would go on watching roots that left the page.
    function start(blocker) {
      stop()
      const mo = new MutationObserver(noted)
      watching = { mo, ...shadowRootsIn(document), changes: 0, last: clock.now() }
      observe(mo, watching.roots)
      if (!first || !blocker) return
      if (clock.asked() > known) ublock.lost()
      first.told = ublock.told
      // Like uBlock Origin's own two, so of shadow trees it isn't told either.
      const names = { attributeFilter: ['class', 'id'], attributeOldValue: true }
      first.mo.observe(document, { subtree: true, childList: true, ...names })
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
    // Whether it is between two steps in a background tab, where each takes a second: what it
    // asked for last hasn't come, and it either changed then or may still be at work on an
    // answer that came early.
    function midway() {
      const changed = () => watching.changes > 0 && Math.abs(watching.last - due.at) < 100
      return document.hidden && (ublock.unsure() || (due !== null && (due.early || changed())))
    }
    // fresh: a step starts, and goesOn: of an action that had one before, whose timers count
    // too. rest: a half second begins, at that time by the add-on's clock, and frame: with the
    // page's next frame, as in any that follows. end: tells of new shadow roots too. early:
    // its server may have answered, and it had one step at most since. blocker: whether
    // uBlock Origin is on. Once it isn't, nothing is left out.
    return function pulse({
      fresh = false,
      goesOn = false,
      rest: began = 0,
      frame = false,
      end = false,
      early = false,
      blocker = false,
    } = {}) {
      if (fresh || !watching) start(blocker)
      else if (!blocker) first?.mo.disconnect()
      clock.clearTimeout(quit)
      quit = clock.setTimeout(stop, 5000)
      if (began) ((framed = frame), halfSecond(() => (rested = Math.max(rested, began))))
      const last = asked
      asked = known = clock.asked()
      if (fresh && !goesOn) ((due = null), ublock.anew())
      else if (asked > last) {
        const half = (due = { at: clock.now(), early })
        halfSecond(() => half === due && (due = null))
      }
      return {
        changed: watching.changes > 0,
        quiet: watching.changes > MAX_CHANGES ? 0 : clock.now() - watching.last,
        due: due !== null || ublock.unsure(),
        rested,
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
