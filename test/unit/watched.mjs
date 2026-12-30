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

// The root of a shadow tree.
export class ShadowRoot {}

// What uBlock Origin does in a page as its two observers hear of a change, like its version
// 1.78. Each looks at what is new with the next frame, or after 20 seconds if none comes.
export function ublock({ timer, noTimer, frame }) {
  function looks() {
    let timed, framed
    const over = () => (noTimer(timed), (timed = framed = undefined))
    const now = () => ((framed ??= frame(over)), (timed ??= timer(over, 20_000)))
    const soon = () => (timed ?? framed) || (timed = timer(() => ((timed = undefined), now()), 1))
    return { now, soon }
  }
  const [first, second] = [looks(), looks()]
  const known = new Set()
  const isNew = ({ addedNodes, name }) => addedNodes.length || (name && !known.has(name) && known.add(name))
  return [
    (list) => list.some((r) => r.type === 'childList') && first.soon(),
    (list) => list.some(isNew) && second.now(),
  ]
}

// A page with the real script that watches it, on the test's clock. Its DOM changes when
// told to. Its timers and frames are numbered one by one, as in a browser; a timer comes
// after delay(ms), and the frames when it is drawn. alive: whether it is still there.
// hidden: whether its tab isn't shown. say: what it tells the background. others: what else
// watches the page, if that came in with the add-on there: gives what each does as it hears
// of a change, or that and the root it watches. cancelled: of each timer cancelled, how long
// it still had.
export function watchedPage({
  delay = (ms) => ms,
  alive = () => true,
  hidden = () => false,
  say = () => {},
  shadowRootsIn = () => ({ roots: new Set(), complete: true }),
  others,
} = {}) {
  const timers = new Map()
  const cancelled = []
  const frames = new Map()
  let [timer, frame] = [0, 0]
  let made = 0
  const observers = new Map() // those that look: what they call, and the roots they watch
  const listeners = new Set() // of the window
  const world = createContext({
    document: Object.defineProperty({}, 'hidden', { get: hidden }),
    performance: { now: () => Date.now() },
    ShadowRoot,
    setTimeout(fn, ms) {
      const real = setTimeout(() => alive() && fn(), delay(ms))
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
    addEventListener: (type, fn) => listeners.add({ type, fn }),
    removeEventListener(type, fn) {
      for (const l of listeners) if (l.type === type && l.fn === fn) listeners.delete(l)
    },
    MutationObserver: class {
      constructor(fn) {
        const nth = ++made
        this.observe = (root) =>
          observers.set(this, { nth, fn, roots: [...(observers.get(this)?.roots ?? []), root] })
      }
      disconnect = () => observers.delete(this)
      takeRecords = () => []
    },
  })
  const asks = {
    timer: world.setTimeout,
    noTimer: world.clearTimeout,
    frame: world.requestAnimationFrame,
  }
  if (others) {
    runInContext(starter, world)
    for (const [hears, root = world.document] of others(asks).map((other) => [other].flat()))
      new world.MutationObserver(hears).observe(root)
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
    tell: ops.tell,
    realArm: () => ops.realArm({ id: 1, x: 0, y: 0, tx: 1, ty: 1 }),
    realDisarm: ops.realDisarm,
    // An event that nothing stops on its way: the window hears of it.
    fire(type, more) {
      for (const l of [...listeners]) if (l.type === type) l.fn({ type, isTrusted: true, button: 0, ...more })
    },
    // Those who watch the tree of that root hear of a change, in the order they were made:
    // of new elements, unless the record says otherwise.
    change({ root = world.document, ...more } = { addedNodes: [{}] }, times = 1) {
      const record = { type: 'childList', addedNodes: [], target: { getRootNode: () => root }, ...more }
      const told = [...observers.values()].filter(({ roots }) => roots.includes(root))
      for (const { fn } of told.sort((a, b) => a.nth - b.nth)) fn(Array(times).fill(record))
    },
    cancelled,
    watched: () => [...observers.values()].flatMap(({ roots }) => roots),
    draw() {
      const due = [...frames.values()]
      frames.clear()
      for (const fn of due) fn()
    },
  }
}
