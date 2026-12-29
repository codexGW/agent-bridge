import { readFileSync } from 'node:fs'
import { createContext, runInContext } from 'node:vm'

const watcher = readFileSync(new URL('../../extension/receiver/watch.js', import.meta.url), 'utf8')

// A page with the real script that watches it, on the test's clock. Its DOM changes when
// told to. Its timers and frames are numbered one by one, as in a browser; a timer comes
// after delay(ms), and the frames when it is drawn. alive: whether it is still there.
export function watchedPage({
  delay = (ms) => ms,
  alive = () => true,
  documentElement = null,
  shadowOf = () => null,
} = {}) {
  const timers = new Map()
  const frames = new Map()
  let [timer, frame] = [0, 0]
  const observers = new Map() // those that look: what they call, and the roots they watch
  const listeners = new Set() // of the window
  const world = createContext({
    document: { documentElement },
    performance: { now: () => Date.now() },
    setTimeout(fn, ms) {
      const id = ++timer
      timers.set(
        id,
        setTimeout(() => alive() && fn(), delay(ms)),
      )
      return id
    },
    clearTimeout: (id) => clearTimeout(timers.get(id)),
    requestAnimationFrame: (fn) => (frames.set(++frame, fn), frame),
    cancelAnimationFrame: (id) => frames.delete(id),
    addEventListener: (type, fn) => listeners.add({ type, fn }),
    removeEventListener(type, fn) {
      for (const l of listeners) if (l.type === type && l.fn === fn) listeners.delete(l)
    },
    MutationObserver: class {
      constructor(fn) {
        this.observe = (root) =>
          observers.set(this, { fn, roots: [...(observers.get(this)?.roots ?? []), root] })
      }
      disconnect = () => observers.delete(this)
      takeRecords = () => []
    },
  })
  runInContext(watcher, world)
  const el = { addEventListener() {}, removeEventListener() {} }
  const ops = world.__agentBridgeWatch({ withElement: (_id, fn) => fn(el), outline: { shadowOf } })
  return {
    timer: world.setTimeout,
    frame: world.requestAnimationFrame,
    pulse: ops.pulse,
    drawn: ops.drawn,
    realArm: () => ops.realArm({ id: 1, x: 0, y: 0, tx: 1, ty: 1 }),
    realDisarm: ops.realDisarm,
    // An event that nothing stops on its way: the window hears of it.
    fire(type, more) {
      for (const l of [...listeners]) if (l.type === type) l.fn({ type, isTrusted: true, button: 0, ...more })
    },
    change(record = { type: 'childList' }, times = 1) {
      for (const { fn } of [...observers.values()]) fn(Array(times).fill(record))
    },
    watched: () => [...observers.values()].flatMap(({ roots }) => roots),
    draw() {
      const due = [...frames.values()]
      frames.clear()
      for (const fn of due) fn()
    },
  }
}
