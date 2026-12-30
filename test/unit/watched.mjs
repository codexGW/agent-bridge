import { readFileSync } from 'node:fs'
import { createContext, runInContext } from 'node:vm'

const [starter, watcher] = ['first', 'watch'].map((name) =>
  readFileSync(new URL(`../../extension/receiver/${name}.js`, import.meta.url), 'utf8'),
)

// An answer as the page's scripts give it: the records of an outline as text.
export const answered = (value) =>
  Array.isArray(value?.records) ? { ...value, records: JSON.stringify(value.records) } : value

// The browser's classes with the getters and methods that the page's scripts take from
// them: here each reads, or calls, what a test's node itself has by that name.
const reads = (...names) => Object.fromEntries(names.map((name) => [name, { get: read(name) }]))
const read = (name) =>
  function () {
    return this[name]
  }
const calls = (more) =>
  Object.fromEntries(
    Object.entries(more).map(([name, otherwise]) => [name, { value: call(name, otherwise) }]),
  )
const call = (name, otherwise) =>
  function (...args) {
    return this[name]?.(...args) ?? otherwise
  }
const like = (descriptors) => ({ prototype: Object.defineProperties({}, descriptors) })
export const classes = {
  Node: like({
    ...reads('nodeType', 'firstChild', 'nextSibling', 'parentElement', 'isConnected', 'ownerDocument'),
    ...calls({ getRootNode: null }),
  }),
  CharacterData: like(reads('data')),
  Element: like({
    ...reads('localName', 'namespaceURI', 'openOrClosedShadowRoot'),
    ...calls({
      getAttribute: null,
      hasAttribute: false,
      matches: false,
      closest: null,
      checkVisibility: true,
    }),
  }),
  HTMLElement: like(reads('isContentEditable')),
  HTMLAnchorElement: like(reads('href', 'protocol')),
  HTMLSlotElement: like(calls({ assignedNodes: [] })),
  TreeWalker: like(calls({ nextNode: null })),
}

// What came into the page: an element, unless said otherwise.
export const node = (more) => ({ nodeType: 1, localName: 'p', parentElement: {}, ...more })

// What uBlock Origin does in a page as its two observers hear of a change, like its version
// 1.78. Each looks at what is new with the next frame, or after 20 seconds if none comes.
// had: the classes and ids that the page had before, all of which it has met.
export function ublock({ timer, noTimer, frame, noFrame }, had = []) {
  function looks() {
    let timed, framed
    const over = () => (noTimer(timed), noFrame(framed), (timed = framed = undefined))
    const now = () => ((framed ??= frame(over)), (timed ??= timer(over, 20_000)))
    const soon = () => (timed ?? framed) || (timed = timer(() => ((timed = undefined), now()), 1))
    return { now, soon }
  }
  const [first, second] = [looks(), looks()]
  const skipped = new Set(['br', 'head', 'link', 'meta', 'script', 'style'])
  const met = new Set(had)
  const isNew = (name) => !met.has(name) && met.add(name)
  // An id is one name, and only a space parts two classes.
  const names = (kind, value) => (kind === 'id' ? [value.trim()] : value.split(' '))
  const named = ({ target, attributeName: kind }) =>
    (kind === 'class' || kind === 'id') &&
    names(kind, target.getAttribute(kind) ?? '')
      .map((name) => name.trimEnd())
      .filter((name) => name && isNew(`${kind} ${name}`)).length
  const read = (n) => n.nodeType === 1 && n.parentElement !== null && !skipped.has(n.localName)
  return [
    (list) => list.some((r) => r.type === 'childList') && first.soon(),
    (list) => list.filter((r) => r.addedNodes.some(read) || named(r)).length && second.now(),
  ]
}

// What Bitwarden 2026.11 does in a page while someone is signed in. It looks for shadow roots
// half a second after anything came, and through the page a moment after the last change in one,
// but not at the first change at another address. It has one timer hold back what it does at the
// next clicks, once it found a form to fill in, and asks for one as a popover or a dialog opens.
// As something scrolls it has one hold back the next 50 ms of that, and if the page itself has,
// another one the next 250 ms.
export function bitwarden(page, { form = true } = {}) {
  const { timer, noTimer, window, document, dialog, roots, place } = page
  let [at, scan, held, check] = [document.URL]
  const over = () => (scan = undefined)
  const hold = () => (held ??= timer(() => (held = undefined), 150))
  if (form) for (const type of ['click', 'mouseup']) document.addEventListener(type, hold)
  dialog.addEventListener('toggle', ({ newState }) => newState === 'open' && timer(() => {}, 100))
  let [last, soon, later] = [place()]
  function scrolls() {
    if (last !== place()) later ??= timer(() => (later = undefined), 250)
    last = place()
    soon = timer(() => (soon = undefined), 50)
  }
  window.addEventListener('scroll', () => soon ?? scrolls(), true)
  function hears(list) {
    if (list.every((r) => r.attributeName === 'class' && r.target.getRootNode() === document)) return
    if (at !== document.URL) return ((at = document.URL), noTimer(scan), over())
    if (list.some((r) => r.target.getRootNode() !== document))
      (noTimer(check), (check = timer(() => {}, 300)))
    if (list.some((r) => r.addedNodes.length)) scan ??= timer(over, 500)
  }
  return [[hears, document, ...roots]]
}

// A page with the real script that watches it, on the test's clock. Its DOM changes when
// told to. Its timers and frames are numbered one by one, as in a browser; a timer comes
// after delay(ms), and the frames when it is drawn. alive: whether it is still there.
// hidden: whether its tab isn't shown. say: what it tells the background. others: what else
// watches the page, if that came in with the add-on there: gives what each does as it hears
// of a change, or that and the roots it watches. cancelled: of each timer cancelled, how long
// it still had. signedIn: whether someone is signed in to Bitwarden, if that is on.
export function watchedPage({
  delay = (ms) => ms,
  alive = () => true,
  hidden = () => false,
  say = () => {},
  shadowRootsIn = () => ({ roots: new Set(), complete: true }),
  others,
  signedIn = true,
} = {}) {
  const timers = new Map()
  const cancelled = []
  const frames = new Map()
  let [timer, frame] = [0, 0]
  let made = 0
  const observers = new Map() // those that look: what they call, and the roots they watch
  // What events go through, and who listens there.
  const listeners = new Set()
  function target(more = {}) {
    const listener = (type, fn, how) => ({ on, type, fn, capture: how === true || !!how?.capture, how })
    const same = (l) => (has) => ['on', 'type', 'fn', 'capture'].every((k) => l[k] === has[k])
    const on = Object.assign(more, {
      addEventListener(...args) {
        const l = listener(...args)
        if (![...listeners].some(same(l))) listeners.add(l)
      },
      removeEventListener: (...args) => listeners.delete([...listeners].find(same(listener(...args)))),
    })
    return on
  }
  const document = Object.defineProperty(target({ URL: 'http://localhost/' }), 'hidden', { get: hidden })
  document.documentElement = target()
  const dialog = target({ matches: (selector) => selector === '[popover], dialog' })
  const credentials = { wrappedJSObject: signedIn ? { create() {} } : {} }
  const window = target()
  const world = createContext({
    ...window,
    ...{ scrollX: 0, scrollY: 0 },
    document,
    navigator: { credentials },
    performance: { now: () => Date.now() },
    setTimeout(fn, ms) {
      const real = setTimeout(() => alive() && fn(), delay(ms))
      real.unref?.() // it doesn't hold up the end of the tests
      timers.set(++timer, { real, due: Date.now() + ms })
      return timer
    },
    clearTimeout(id) {
      const { real, due } = timers.get(id) ?? {}
      if (due > Date.now()) cancelled.push(due - Date.now())
      clearTimeout(real)
    },
    requestAnimationFrame: (fn) => (frames.set(++frame, fn), frame),
    cancelAnimationFrame: (id) => frames.delete(id),
    MutationObserver: class {
      constructor(fn) {
        const nth = ++made
        this.observe = (root, how = {}) => {
          if (!observers.has(this)) observers.set(this, { nth, fn, roots: new Map() })
          observers.get(this).roots.set(root, how)
        }
      }
      disconnect = () => observers.delete(this)
      takeRecords = () => []
    },
    ShadowRoot: class {
      static [Symbol.hasInstance] = (root) => root !== document
    },
  })
  const asks = {
    timer: world.setTimeout,
    noTimer: world.clearTimeout,
    frame: world.requestAnimationFrame,
    noFrame: world.cancelAnimationFrame,
    window,
    document,
    dialog,
    place: () => world.scrollY,
    roots: [...shadowRootsIn(document).roots],
  }
  if (others) {
    runInContext(starter, world)
    for (const other of others(asks)) {
      const [hears, ...trees] = [other].flat()
      const mo = new world.MutationObserver(hears)
      for (const root of trees.length ? trees : [document]) mo.observe(root, { attributes: true })
    }
  }
  runInContext(watcher, world)
  const el = { addEventListener() {}, removeEventListener() {} }
  const ops = world.__agentBridgeWatch({
    withElement: (_id, fn) => fn(el),
    say,
    clock: world.__agentBridgeWatch.createClock(world),
    outline: { shadowRootsIn },
  })
  return {
    ...asks,
    pulse: ops.pulse,
    drawn: ops.drawn,
    scrolled: ops.scrolled,
    tell: ops.tell,
    realArm: () => ops.realArm({ id: 1, x: 0, y: 0, tx: 1, ty: 1 }),
    realDisarm: ops.realDisarm,
    // An event that nothing stops on its way to its target and, but for some kinds, back.
    fire(type, more) {
      const event = { type, target: document.documentElement, isTrusted: true, button: 0, ...more }
      const all = [window, document, document.documentElement, dialog]
      const around = all.slice(0, all.indexOf(event.target))
      const bubbles = type === 'scroll' ? event.target === document : type !== 'toggle'
      const back = bubbles ? around.toReversed() : []
      const way = [...around.map((on) => [on, true]), [event.target, true], [event.target, false]]
      for (const [on, capture] of [...way, ...back.map((on) => [on, false])])
        for (const l of [...listeners]) {
          if (l.on !== on || l.type !== type || l.capture !== capture) continue
          if (l.how?.once) listeners.delete(l)
          l.fn(event)
        }
    },
    // The page scrolls, or only something in it. All hear of that on the way there.
    scroll({ page = true } = {}) {
      if (page) world.scrollY += 100
      this.fire('scroll', { target: page ? document : dialog })
    },
    // Those who watch the page, or a shadow tree by its root, hear of changes there, in the order
    // they were made: of a new element, unless the records say otherwise. value: what an
    // attribute has now.
    change(changes = { addedNodes: [node()] }, times = 1) {
      const all = Array(times).fill(changes).flat()
      const records = all.map(({ value = null, root = document, ...more }) => ({
        ...{ type: 'childList', addedNodes: [] },
        ...more,
        target: Object.assign(more.target ?? { getAttribute: () => value }, { getRootNode: () => root }),
      }))
      for (const { fn, roots } of [...observers.values()].sort((a, b) => a.nth - b.nth)) {
        const its = records.filter(({ type, attributeName, target }) => {
          const { attributes, attributeFilter = attributes && [attributeName] } =
            roots.get(target.getRootNode()) ?? {}
          return (
            roots.has(target.getRootNode()) &&
            (type !== 'attributes' || attributeFilter?.includes(attributeName))
          )
        })
        const old = (r) => roots.get(r.target.getRootNode()).attributeOldValue
        if (its.length) fn(its.map((r) => (old(r) ? r : { ...r, oldValue: null })))
      }
    },
    cancelled,
    watched: () => [...observers.values()].flatMap(({ roots }) => [...roots.keys()]),
    draw() {
      const due = [...frames.values()]
      frames.clear()
      for (const fn of due) fn()
    },
  }
}
