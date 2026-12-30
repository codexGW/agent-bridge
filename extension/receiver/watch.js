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
      // How many timers there had been right before the bridge scrolled something, until the
      // page has heard of that.
      scrolled: undefined,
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
  // What two add-ons ask a page for as it changes isn't the page's. Observers are told of a
  // change in the order they were made, so theirs ask between the first of all and the last.
  // The page's own may ask there too, so only what fits is left out.
  //
  // uBlock Origin looks through what changes. One of its two observers asks for a timer of 1 ms
  // once anything came or went, and as that comes for a frame and another timer, which is
  // counted between two timers right before and after its own. The second asks for a frame and a
  // timer at once: at new elements, and at a class or an id that it hasn't met. Neither asks for
  // more until its frame has come, or for 20 seconds if none does, as in a minimized window. At
  // a hundred additions one by one the first asks for a frame at once, which doesn't fit.
  //
  // Bitwarden's one observer asks for a timer of half a second once anything came, and for no
  // more until that has come. It asks for another one at each change in a shadow tree that it has
  // found, whatever that is. It goes on watching the root element that the page had at first. As
  // something scrolls it asks for a timer too, and for a second one if the page is somewhere else
  // than as it last looked, but for fewer within a quarter of a second of the last time. It
  // doesn't look at all for 50 ms after that.
  function createOthers(clock, first) {
    let on = {} // which of them are at work in this page: { blocker, vault }
    let seen = false // whether uBlock Origin was seen at work in it
    let looking // whether the first of its observers waits for its timer or frame, if known
    let reading = false // whether the second is known to wait for its frame
    const met = new Set() // the classes and ids that it is known to have met
    let doubt = false // whether it is still to be told if what was asked for was its own
    let between // what had been asked for right before its timer came
    const scanning = hold(500) // while Bitwarden waits to look for shadow trees, or may do
    const scrolling = hold(250) // while it may ask for fewer timers as something scrolls
    let address = document.URL // the page's, as it was last told of a change, if that is known
    let places = [] // where the page may have been as Bitwarden last looked
    let unseen // whether it may have looked before anyone watched here
    let round = null // while observers are told of a change: what had been asked for before
    const count = () => [clock.timers(), clock.frames()]
    const since = ([timers, frames]) => [clock.timers() - timers, clock.frames() - frames]
    // Bitwarden does no more of something until a timer of its own has come. One asked for here
    // right after that comes after it.
    function hold(ms) {
      let its = null
      return {
        on: () => its !== null,
        end: () => (its = null),
        begin() {
          const last = (its = {})
          clock.setTimeout(() => its === last && (its = null), ms)
        },
      }
    }
    // To uBlock Origin an id is one name, and only a space parts two classes.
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
        told[kind] && !told[kind].has(target) && told[kind].add(target)
      const changed = list.filter(first)
      for (const { attributeName: kind, oldValue } of changed) meet(kind, oldValue)
      const { size } = met
      for (const { attributeName: kind, target } of changed) meet(kind, target.getAttribute(kind))
      return met.size > size || list.some(({ addedNodes }) => [].some.call(addedNodes, read))
    }
    const comes = (list) => list.some((r) => r.addedNodes.length)
    // Whether Bitwarden asks for its half second at that, and whether it may ask for the other
    // timer: the page may have shadow trees that it hasn't found. The first time that it is told
    // of a change at another address it asks for neither, and waits no longer.
    function checks(list, deep) {
      if (!on.vault || !(deep || list.some((r) => r.attributeName !== 'class'))) return [false, false]
      if (first.root?.deref() !== document.documentElement) return [false, deep]
      const last = address
      address = document.URL
      if (last === address) return [!scanning.on() && comes(list), deep]
      if (last) scanning.end()
      return [false, false]
    }
    // Goes on as uBlock Origin does, once its frame has come or its 20 seconds are over.
    function drawn(over) {
      let waits = true
      const end = () => waits && ((waits = false), clock.clearTimeout(late), over())
      const late = clock.setTimeout(end, 20_000)
      clock.requestAnimationFrame(end)
    }
    // Either may have begun to wait with nobody watching. For uBlock Origin that is over once a
    // timer has come and then a frame, if one does.
    function lost() {
      looking = null
      clock.setTimeout(() => drawn(() => (looking ??= false)), 1)
      scanning.begin()
      scrolling.begin()
      if (address !== document.URL) address = null
      stands()
      unseen = true
    }
    // Bitwarden hears first that something scrolls. Where the bridge itself scrolled it, what was
    // asked for from then to right after that is its own, if it is as much as it asks for: two
    // only where the page can't have been as it last looked. It may have been at the top or the
    // end then, however short, if that was before anyone watched.
    const where = () => `${scrollX} ${scrollY}`
    const stands = () => (places = [where(), ...places.slice(0, 99)])
    const atAnEnd = () => scrollY <= 0 || scrollY >= globalThis.scrollMaxY - 1
    function scrolls() {
      const its = places.includes(where()) || (unseen && atAnEnd()) ? 1 : 2
      const asked = clock.timers() - clock.scrolled
      if (!scrolling.on()) {
        if (on.vault && asked === its) clock.leaveOut(its)
        places = []
        unseen = false
      }
      stands()
      scrolling.begin()
    }
    return {
      unsure: () => doubt,
      // An action begins, for which what was asked for before doesn't count. The timer that
      // would tell of it may never come: a page can cancel all there are.
      anew: () => (doubt = false),
      // The watch begins, with these at work. asked: something was asked for since the last one,
      // which may have been by them.
      are(those, asked) {
        if (asked || Object.keys(those).some((name) => those[name] && !on[name])) lost()
        on = { ...those }
      },
      // Only these still are. What one that came on since would do isn't known until the next.
      still(those) {
        for (const name in on) on[name] &&= those[name]
      },
      // Its listener goes after Bitwarden's, which may have come since.
      listen() {
        globalThis.addEventListener('scroll', scrolls, true)
        globalThis.addEventListener('resize', scrolling.begin)
      },
      deafen() {
        globalThis.removeEventListener('scroll', scrolls, true)
        globalThis.removeEventListener('resize', scrolling.begin)
      },
      // The first observer is told of a change.
      told(list) {
        // uBlock Origin isn't told of shadow trees. What is in no tree by now has left the page, or
        // one of those if the list tells of a change there.
        const trees = list.map(({ target }) => target.getRootNode())
        const inner = trees.some((tree) => tree instanceof ShadowRoot)
        const outer = inner ? list.filter((_, i) => trees[i] === document) : list
        const looks = !!on.blocker && !looking && outer.some((r) => r.type === 'childList')
        const reads = on.blocker && news(outer) && !reading
        const [scans, deep] = checks(list, inner)
        round = { before: count(), looks, reads, scans, deep }
        if (looks) clock.setTimeout(() => (between = count()), 1)
      },
      // The last one is.
      heard(list) {
        if (!round) return
        const { before, looks, scans, deep } = round
        const [timers, frames] = since(before)
        const reads = round.reads && timers > looks + scans && frames > 0
        round = null
        const vaults = scans + deep // Bitwarden's timers, at most
        const fits = frames === +reads && timers - reads <= looks + vaults
        if (fits) clock.leaveOut(timers + frames)
        if (reads) {
          reading = true
          drawn(() => (reading = false))
        }
        if (on.vault && comes(list) && timers > (scans ? 0 : looks + reads + deep)) scanning.begin()
        // Without a timer uBlock Origin didn't ask: it waits already, or isn't at work here.
        if (!looks || !timers) return
        // If it was waiting already, it asked for less and the page made up for that. And
        // one timer alone may be the page's, unless it was seen at work there.
        doubt = timers > vaults && (looking === null || !(reads || seen))
        looking = true
        clock.setTimeout(() => {
          const step = since(between)
          if (step.every((n) => n === 1)) {
            clock.leaveOut(2)
            seen = true
          } else if (fits) clock.leaveOut(Math.min(vaults, timers) - timers - frames)
          doubt = false
          drawn(() => (looking = false))
        }, 1)
      },
    }
  }
  // How the page is getting on: what its DOM did, shadow trees included, open and closed,
  // and what it asked for. One observer watches the document and every shadow root a
  // bounded walk finds, from when the page is first read until nobody has asked for a minute:
  // what the add-ons above wait for is known then as an action begins.
  function createPulse(clock, shadowRootsIn) {
    const MAX_CHANGES = 10_000 // past that the page counts as busy
    const first = globalThis.__agentBridgeFirst // told of a change before all others, where it is
    const others = createOthers(clock, first)
    let watching = null // { mo, complete, changes, last } and its shadow roots, as long as they are there
    let told = false // whether its observers are told of changes
    let quit // the timer that ends it
    let asked = -1 // how much the page had asked for by the last pulse, which isn't known at first
    let known = clock.asked() // the same, from when it was first read on: as they last were
    let framed = false // whether its frames are waited for
    let rested = 0 // when the last half second that is over began, by the add-on's clock
    let due = null // { at, early }, when the page last asked for something, until half a second is over
    let addons = { blocker: true, vault: true } // which of the two above are on, or may be until that is told
    function noted(list) {
      others.heard(list)
      watching.changes += list.length
      // A style attribute alone may change all the time, as in an animation.
      if (list.some((r) => r.type !== 'attributes' || r.attributeName !== 'style'))
        watching.last = clock.now()
      if (watching.changes > MAX_CHANGES) unwatch()
    }
    // Bitwarden is at work in a page while someone is signed in. A function of its own is in place
    // of the browser's for passkeys then, which its name tells. No getter of the page's is asked,
    // but if that is a proxy, it may throw.
    const own = (of, name) => Object.getOwnPropertyDescriptor(of ?? {}, name)?.value
    function signedIn() {
      try {
        const create = own(navigator.credentials?.wrappedJSObject, 'create')
        return typeof create === 'function' && own(create, 'name') === 'createWebAuthnCredential'
      } catch {
        return false
      }
    }
    // With a new observer, as the last one would go on watching roots that left the page. on:
    // which of the two add-ons are at work.
    function start(on) {
      stop()
      const mo = new MutationObserver(noted)
      const { roots, complete } = shadowRootsIn(document)
      watching = { mo, roots: new WeakSet(roots), complete, changes: 0, last: clock.now() }
      observe(mo, roots)
      others.are(on, clock.asked() > known)
      told = true
      if (!first || !(on.blocker || on.vault)) return
      first.told = others.told
      const tree = { subtree: true, childList: true }
      first.mo.observe(document, { ...tree, attributeFilter: ['class', 'id'], attributeOldValue: true })
      if (!on.vault) return
      for (const root of roots) first.mo.observe(root, { ...tree, attributes: true })
      others.listen()
    }
    function unwatch() {
      if (!told) return
      told = false
      known = clock.asked()
      watching.mo.disconnect()
      first?.mo.disconnect()
      others.deafen()
    }
    function stop() {
      unwatch()
      watching = null
    }
    // For another minute, anew or as before.
    function watch(anew) {
      const on = { ...addons, vault: addons.vault && signedIn() }
      if (anew || !watching) start(on)
      else others.still(on)
      clock.clearTimeout(quit)
      quit = clock.setTimeout(stop, 60_000)
    }
    // From now on, so that it is known what each waits for as an action begins.
    watch()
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
      return document.hidden && (others.unsure() || (due !== null && (due.early || changed())))
    }
    return {
      // The page is read again.
      stay: () => watch(),
      // fresh: a step starts, and goesOn: of an action that had one before, whose timers count
      // too. rest: a half second begins, at that time by the add-on's clock, and frame: with the
      // page's next frame, as in any that follows. end: tells of new shadow roots too. early:
      // its server may have answered, and it had one step at most since. blocker, vault: whether
      // uBlock Origin and Bitwarden are on. What one asks for isn't left out once it isn't.
      pulse({
        fresh = false,
        goesOn = false,
        rest: began = 0,
        frame = false,
        end = false,
        early = false,
        blocker = false,
        vault = false,
      } = {}) {
        addons = { blocker, vault }
        watch(fresh)
        if (began) ((framed = frame), halfSecond(() => (rested = Math.max(rested, began))))
        const last = asked
        asked = clock.asked()
        if (fresh && !goesOn) ((due = null), others.anew())
        else if (asked > last) {
          const half = (due = { at: clock.now(), early })
          halfSecond(() => half === due && (due = null))
        }
        return {
          changed: watching.changes > 0,
          quiet: watching.changes > MAX_CHANGES ? 0 : clock.now() - watching.last,
          due: due !== null || others.unsure(),
          rested,
          midway: midway(),
          ...(end && { newRoot: newRoot() }),
        }
      },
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
      // Until it hears that it, or an area in it, has scrolled. Its next frame comes after that.
      scrolled: () =>
        new Promise((done) => {
          const over = () => (globalThis.removeEventListener('scroll', over, true), done(null))
          globalThis.addEventListener('scroll', over, true)
          clock.requestAnimationFrame(over)
        }),
      ...createPulse(clock, shadowRootsIn),
      tell: createTell(say, shadowRootsIn),
    }
  }
  Object.assign(createOperations, { createRecorder, createClock, createPulse })
  Object.defineProperty(globalThis, '__agentBridgeWatch', { value: Object.freeze(createOperations) })
})()
