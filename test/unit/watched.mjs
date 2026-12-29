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
  let changed = null // the observer's, while it looks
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
    MutationObserver: class {
      constructor(fn) {
        this.observe = () => (changed = fn)
      }
      disconnect = () => (changed = null)
      takeRecords = () => []
    },
  })
  runInContext(watcher, world)
  return {
    timer: world.setTimeout,
    frame: world.requestAnimationFrame,
    pulse: world.__agentBridgeWatch({ outline: { shadowOf } }).pulse,
    change: (record = { type: 'childList' }, times = 1) => changed?.(Array(times).fill(record)),
    isWatched: () => changed !== null,
    draw() {
      const due = [...frames.values()]
      frames.clear()
      for (const fn of due) fn()
    },
  }
}
