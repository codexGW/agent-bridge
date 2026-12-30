import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { createContext, runInContext } from 'node:vm'
import { createDialogs, dialogs } from '../../extension/dialogs.js'
import { capLines, createPages, diffLines } from '../../extension/pages.js'
import { createRefs, RefError } from '../../extension/refs.js'
import { answered, bitwarden, classes, node, signedIn, ublock, watchedPage } from './watched.mjs'

function storage(initial = {}) {
  return {
    values: { ...initial },
    async get(defaults) {
      return { ...defaults, ...this.values }
    },
    async set(change) {
      Object.assign(this.values, change)
    },
  }
}
const binding = (localId, documentId = 'doc', tabId = 1) => ({
  tabId,
  frameId: 0,
  documentId,
  receiverId: 'reader',
  localId,
})
const stale = (refs, ref) => assert.throws(() => refs.resolve(ref), { code: 'STALE_REF' })

test('refs reserve 4096 before use, share concurrent reservations and skip unused numbers on restart', async () => {
  const local = storage()
  const refs = createRefs(local)
  const issued = await Promise.all(Array.from({ length: 4097 }, (_, i) => refs.issue(binding(i))))
  assert.equal(new Set(issued).size, 4097)
  assert.equal(issued[0], 'e1')
  assert.equal(issued.at(-1), 'e4097')
  assert.equal(local.values.refHighWater, 8192)
  assert.equal(await refs.issue(binding(0)), 'e1')
  assert.deepEqual(refs.resolve('e1'), binding(0))
  const fresh = createRefs(local)
  stale(fresh, 'e1')
  const same = await Promise.all([fresh.issue(binding(0)), fresh.issue(binding(0))])
  assert.deepEqual(same, ['e8193', 'e8193'])
})

test('back/forward cache suspends refs, keeping the last 30 documents per tab', async () => {
  const refs = createRefs(storage())
  const other = await refs.issue(binding(1, 'other', 2))
  refs.suspendDocument(2, 'other')
  for (let i = 0; i < 31; i++) {
    const ref = await refs.issue(binding(1, 'd' + i))
    refs.suspendDocument(1, 'd' + i)
    stale(refs, ref)
  }
  assert.equal(refs.size(), 31)
  refs.resumeDocument('d0')
  stale(refs, 'e2')
  refs.resumeDocument('d1')
  assert.deepEqual(refs.resolve('e3'), binding(1, 'd1'))
  refs.resumeDocument('other')
  assert.equal(refs.resolve(other).tabId, 2)
})

test('released ids, overflow retention, document and tab cleanup are scoped to their owner', async () => {
  const refs = createRefs(storage())
  const [a, b, c, d, e] = await Promise.all(
    [binding(1), binding(2), binding(3), { ...binding(1), receiverId: 'second' }, binding(1, 'other', 2)].map(
      refs.issue,
    ),
  )
  refs.forgetLocal('doc', 'reader', [1, 99])
  stale(refs, a)
  assert.notEqual(await refs.issue(binding(1)), a)
  refs.retainOnly('doc', 'reader', new Set([2]))
  stale(refs, c)
  assert.equal(refs.resolve(b).localId, 2)
  assert.equal(refs.resolve(d).receiverId, 'second')
  refs.forgetDocument('doc')
  stale(refs, b)
  stale(refs, d)
  assert.equal(refs.resolve(e).documentId, 'other')
  refs.forgetTab(2)
  stale(refs, e)
  assert.equal(refs.size(), 0)
})

test('corrupt or exhausted counters issue no refs and leave storage intact', async () => {
  for (const refHighWater of [-1, 1.5, '2', null, 2 ** 53, Number.MAX_SAFE_INTEGER - 4095]) {
    const local = storage({ refHighWater })
    const refs = createRefs(local)
    const code =
      refHighWater === Number.MAX_SAFE_INTEGER - 4095 ? 'REF_ALLOCATOR_EXHAUSTED' : 'REF_ALLOCATOR_CORRUPT'
    await assert.rejects(refs.issue(binding(1)), (e) => e instanceof RefError && e.code === code)
    assert.equal(local.values.refHighWater, refHighWater)
    assert.equal(refs.size(), 0)
  }
})

test('diff counts duplicates ignoring indentation, distinguishing moves and identical outlines', () => {
  assert.deepEqual(diffLines([' x', 'x', 'a'], ['x', ' a', ' a', 'y']), {
    added: ['+  a', '+ y'],
    removed: ['- x'],
    moved: false,
  })
  for (const next of [
    ['b', 'a'],
    [' a', 'b'],
  ]) {
    assert.deepEqual(diffLines(['a', 'b'], next), { added: [], removed: [], moved: true })
  }
  assert.deepEqual(diffLines(['a'], ['a']), { added: [], removed: [], moved: false })
})

test('capLines keeps only whole lines, counts separators and includes the hint on a cut', () => {
  assert.deepEqual(capLines(['abc', 'def'], 7, 'hint'), { text: 'abc\ndef', cut: false })
  assert.deepEqual(capLines(['abc', 'def'], 6, 'hint'), {
    text: 'abc\n… truncated at 6 characters (hint)',
    cut: true,
  })
})

const pending = new Promise(() => {})
const timeout = { ms: 15, late: (reason) => Object.assign(Error(reason), { code: 'PAGE_TIMEOUT' }) }
test('unavailable, unmatched, failed and stalled probes preserve uncertainty at timeout', async () => {
  assert.equal(
    await dialogs.beforeRead(3),
    "Dialogs can't be read just now (the native host isn't connected), so one over this page wouldn't have been seen; handle_dialog asks afresh.",
  )
  for (const [hook, pattern] of [
    [dialogs, /the native host isn't connected/],
    [createDialogs({ probe: () => ({ unavailable: 'offline' }) }), /offline/],
    [createDialogs({ probe: () => ({ dialogs: [] }) }), /no matching dialog was observed/],
    [
      createDialogs({
        probe: async () => {
          throw Error('connection lost')
        },
      }),
      /connection lost/,
    ],
    [createDialogs({ probe: () => pending }), /has not finished/],
  ]) {
    await assert.rejects(
      hook.whileWaiting(3, pending, timeout),
      (e) => e.code === 'PAGE_TIMEOUT' && pattern.test(e.message) && !/no dialog is open/i.test(e.message),
    )
  }
  assert.equal(await dialogs.whileWaiting(3, Promise.resolve(42), timeout), 42)
})

test('a definite dialog carries its details before and during reads', async () => {
  const dialog = { kind: 'confirm', message: 'Leave now?' }
  const hook = createDialogs({ probe: (tabId) => ({ sure: tabId === 3, dialogs: [dialog] }) })
  await assert.rejects(hook.beforeRead(3), { code: 'DIALOG_OPEN', message: /Leave now/, dialog })
  await assert.rejects(hook.whileWaiting(3, pending, { ...timeout, leaving: true }), {
    code: 'DIALOG_OPEN',
    message: /Leave now/,
    dialog,
    leaving: true,
  })
})

test('ambiguous dialogs warn on read and timeout, and a later definite match stops waiting', async () => {
  let sure = false
  const hook = createDialogs({ probe: () => ({ sure, dialogs: [{ message: 'Save?' }] }) })
  assert.match(await hook.beforeRead(4), /may be over.*Save/)
  await assert.rejects(hook.whileWaiting(4, pending, timeout), {
    code: 'DIALOG_OPEN',
    message: /may be over.*Save.*dialogId/,
  })
  const waiting = hook.whileWaiting(4, pending, { ...timeout, ms: 2000 })
  sure = true
  await assert.rejects(waiting, { code: 'DIALOG_OPEN' })
})

// The isolated world of a page, with the scripts that are put there in their order.
function isolated({ document = { documentElement: { scrollWidth: 800 } }, ...more } = {}) {
  const listeners = []
  const events = {}
  const sent = []
  const runtime = {
    id: 'test',
    onMessage: { addListener: (fn) => listeners.push(fn) },
    async sendMessage(msg) {
      sent.push(msg)
    },
  }
  const world = createContext({
    ...classes,
    browser: { runtime },
    crypto,
    document: Object.assign(document, { createTreeWalker: () => ({}) }),
    ...{ navigator: {}, NodeFilter: {}, scrollX: 0, scrollY: 0 },
    visualViewport: { width: 600, height: 400 },
    performance: { now: () => Date.now() },
    ...{ setTimeout: () => 0, clearTimeout() {}, requestAnimationFrame: () => 0, cancelAnimationFrame() {} },
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    addEventListener: (type, handler) => {
      events[type] = handler
    },
    removeEventListener: (type) => delete events[type],
    ...more,
  })
  function inject() {
    for (const file of ['first', 'outline', 'actions', 'watch', 'entry']) {
      const script = readFileSync(
        new URL('../../extension/receiver/' + file + '.js', import.meta.url),
        'utf8',
      )
      const result = runInContext(script, world)
      if (file === 'entry') return result
    }
  }
  return { listeners, events, sent, runtime, world, inject }
}

test('ordered classic scripts reuse one isolated receiver and accept only background reads', async () => {
  const { listeners, events, sent, runtime, world, inject } = isolated()
  const first = inject()
  assert.ok(Object.isFrozen(world.__agentBridgeOutline))
  assert.equal(Object.getOwnPropertyDescriptor(world, '__agentBridgeOutline').enumerable, false)
  for (const name of ['__agentBridgeActions', '__agentBridgeWatch']) {
    assert.equal(typeof world[name], 'function')
    assert.ok(Object.isFrozen(world[name]))
    assert.equal(Object.getOwnPropertyDescriptor(world, name).enumerable, false)
  }
  assert.equal(first.existing, false)
  assert.ok(first.receiverId)
  assert.equal(inject().receiverId, first.receiverId)
  assert.equal(listeners.length, 1)
  const [read] = listeners
  const msg = { op: 'viewport' }
  assert.equal(read(msg, { id: 'other' }), undefined)
  assert.equal(read(msg, { id: 'test', tab: {} }), undefined)
  assert.equal((await read(msg, runtime)).value.pageWidth, 800)
  assert.equal((await read({ op: 'rect', args: { id: 1 } }, runtime)).value.stale, true)
  assert.equal((await read({ op: 'preflight', args: { id: 1 } }, runtime)).value.stale, true)
  assert.equal((await read({ op: 'realDisarm' }, runtime)).value, null)
  assert.match((await read({ op: 'step', args: { name: 'constructor' } }, runtime)).error, /unknown step/)
  assert.match((await read({ op: 'constructor' }, runtime)).error, /unknown operation/)
  events.pagehide({ persisted: false, isTrusted: false })
  events.pagehide({ persisted: true, isTrusted: true })
  events.pageshow({ persisted: true, isTrusted: true })
  assert.deepEqual(
    sent.map((x) => x.type),
    ['pagehide', 'pageshow'],
  )
  assert.ok(sent.every((x) => x.receiverId === first.receiverId))
})

test('a document that is still being parsed is read once it has been, or is 3 seconds old', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 })
  const { listeners, events, runtime, inject } = isolated({
    document: { readyState: 'loading' },
    performance: { now: () => Date.now() },
    setTimeout: (...args) => setTimeout(...args),
  })
  inject()
  let read
  const isRead = async () => (await new Promise(setImmediate), read)
  const start = () => {
    read = false
    listeners[0]({ op: 'snapshot', args: { rootId: 1 } }, runtime).then(() => (read = true))
    return isRead()
  }
  t.mock.timers.tick(1000)
  assert.equal(await start(), false)
  events.DOMContentLoaded()
  assert.equal(await isRead(), true)
  assert.equal(await start(), false)
  t.mock.timers.tick(1900)
  assert.equal(await isRead(), false)
  t.mock.timers.tick(100)
  assert.equal(await isRead(), true)
  assert.equal(await start(), true)
})

// A page of 2,000 px in a window of 500 that hears of a scroll when the test says so.
function scrollable(more) {
  const document = new EventTarget()
  const root = {
    ...{ scrollTop: 0, scrollTopMax: 1500, scrollHeight: 2000, clientHeight: 500 },
    ...{ scrollLeft: 0, scrollLeftMax: 0, scrollWidth: 800, clientWidth: 800, getRootNode: () => document },
    scrollBy: ({ top }) => (root.scrollTop += top),
  }
  return {
    ...{ document, root },
    ...isolated({
      document: Object.assign(document, { scrollingElement: root, documentElement: root }),
      ...{ AbortController, Event, Set, getComputedStyle: () => ({ overflowY: 'visible' }) },
      ...{ innerWidth: 800, innerHeight: 500 },
      performance: { now: () => Date.now() },
      ...more,
    }),
  }
}

test('a scroll is over once the page has heard of it, or has been told of it a second later', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 })
  let draw
  const { document, root, listeners, runtime, inject } = scrollable({
    ...{ requestAnimationFrame: (fn) => (draw = fn), cancelAnimationFrame: () => {} },
    ...{ setTimeout: (...args) => setTimeout(...args), clearTimeout: (id) => clearTimeout(id) },
  })
  const heard = []
  document.addEventListener('scroll', (e) => heard.push([Date.now(), e.bubbles]))
  const listens = [] // until when the bridge does
  document.addEventListener = (type, fn, how) => {
    listens.push(how.signal)
    EventTarget.prototype.addEventListener.call(document, type, fn, how)
  }
  inject()
  let result
  const scroll = async (args) => {
    result = undefined
    heard.length = 0
    listeners[0]({ op: 'scroll', args: { way: 'down', ...args } }, runtime).then((r) => (result = r.value))
    await new Promise(setImmediate)
  }
  await scroll({ drawn: true })
  t.mock.timers.tick(900)
  await new Promise(setImmediate)
  assert.equal(result, undefined)
  document.dispatchEvent(new Event('scroll'))
  await new Promise(setImmediate)
  assert.deepEqual({ ...result }, { which: 'page', by: 450, told: true })
  t.mock.timers.tick(5000)
  assert.equal(heard.length, 1)
  // One that a listener of the page's kept to itself was heard by the page's next frame.
  const stops = [(e) => e.stopImmediatePropagation(), { capture: true, once: true }]
  EventTarget.prototype.addEventListener.call(document, 'scroll', ...stops)
  await scroll({ drawn: true })
  document.dispatchEvent(new Event('scroll'))
  await new Promise(setImmediate)
  assert.equal(result, undefined)
  draw()
  await new Promise(setImmediate)
  assert.deepEqual([result.told, heard.length], [true, 1])

  await scroll({ drawn: true })
  t.mock.timers.tick(999)
  assert.equal(heard.length, 0)
  t.mock.timers.tick(1)
  await new Promise(setImmediate)
  assert.deepEqual([result.told, heard], [false, [[6900, true]]])

  await scroll({ drawn: false })
  assert.deepEqual([result.told, heard], [false, [[6900, true]]])
  // One that goes nowhere is over at once.
  root.scrollBy = () => {}
  for (const drawn of [true, false]) {
    await scroll({ drawn })
    assert.deepEqual([{ ...result }, heard], [{ which: 'page', by: 0, told: true }, []])
  }
  assert.deepEqual([listens.length, listens.every(({ aborted }) => aborted)], [3, true])
})

test('what Bitwarden asks for is known as the bridge scrolls a page, until that has heard of it', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 })
  let [timers, frames] = [0, 0]
  const { document, root, listeners, events, runtime, world, inject } = scrollable({
    navigator: { credentials: { wrappedJSObject: signedIn() } },
    setTimeout: (...args) => (setTimeout(...args), ++timers),
    requestAnimationFrame: () => ++frames,
  })
  inject()
  const ask = async (op, args) => (await listeners[0]({ op, args: { vault: true, ...args } }, runtime)).value
  document.addEventListener('scroll', () => {
    world.scrollY += 100
    for (const ms of [250, 50]) world.setTimeout(() => {}, ms)
    events.scroll()
  })
  const hears = () => document.dispatchEvent(new Event('scroll'))
  async function due(scrolls) {
    t.mock.timers.tick(1000)
    await ask('pulse', { fresh: true })
    await scrolls()
    return (await ask('pulse')).due
  }
  async function bridge() {
    const scrolled = ask('scroll', { way: 'down', drawn: true })
    await new Promise(setImmediate)
    hears()
    await scrolled
  }
  assert.equal(await due(bridge), false)
  assert.equal(await due(hears), true)
  // In a page that isn't drawn, it hears of that from here.
  const undrawn = () => ask('scroll', { way: 'down', drawn: false })
  assert.equal(await due(undrawn), false)
  assert.equal(await due(hears), true)
  // Of one that goes nowhere it doesn't hear, so another one isn't the bridge's.
  root.scrollBy = () => {}
  assert.equal(await due(async () => (await undrawn(), hears())), true)
})

test('a page is watched for another minute each time that it is read', async () => {
  let minutes = 0
  const { listeners, runtime, inject } = isolated({ setTimeout: (_, ms) => void (minutes += ms === 60_000) })
  inject()
  assert.equal(minutes, 1)
  await listeners[0]({ op: 'snapshot', args: { rootId: 1 } }, runtime)
  assert.equal(minutes, 2)
})

test('a page tells when its half second is over, and its next frame came if that takes no second more', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  for (const [frame, drawnAt, over] of [
    [true, 100, 500],
    [true, 900, 900],
    [true, null, 1500],
    [false, null, 500],
  ]) {
    const page = watchedPage()
    const start = Date.now()
    assert.equal(page.pulse({ rest: 1, frame }).rested, 0)
    for (let at = 100; at <= over; at += 100) {
      t.mock.timers.tick(100)
      if (at === drawnAt) page.draw()
      assert.equal(page.pulse().rested, at === over ? 1 : 0, `${Date.now() - start} ms`)
    }
  }
  // Another may begin before one is over. Which is, is told by when it began, and a new step
  // changes nothing about that.
  const page = watchedPage()
  const told = [page.pulse({ rest: 100 }).rested]
  for (const args of [{ rest: 300 }, {}, { fresh: true }]) {
    t.mock.timers.tick(200)
    told.push(page.pulse(args).rested)
  }
  t.mock.timers.tick(100)
  told.push(page.pulse().rested)
  assert.deepEqual(told, [0, 0, 0, 100, 300])
})

test('a page tells whether it changed, when it last did and whether what it asked for may be due', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const page = watchedPage()
  const told = (args) => {
    const { changed, quiet, due } = page.pulse(args)
    return [changed, quiet, due]
  }
  const wait = (ms) => t.mock.timers.tick(ms)
  // What it asked for before anyone looked isn't known.
  assert.deepEqual(told(), [false, 0, true])
  wait(499)
  assert.deepEqual(told(), [false, 499, true])
  wait(1)
  assert.deepEqual(told(), [false, 500, false])
  // What it does before an action is none of that.
  page.change()
  page.timer(() => {}, 1000)
  assert.deepEqual(told({ fresh: true }), [false, 0, false])
  page.change()
  page.timer(() => {}, 1000)
  wait(100)
  assert.deepEqual(told(), [true, 100, true])
  // Reading it changes nothing about that.
  page.stay()
  assert.deepEqual(told(), [true, 100, true])
  // Style alone may change all the time.
  page.change({ type: 'attributes', attributeName: 'style' })
  wait(100)
  assert.deepEqual(told(), [true, 200, true])
  // Half a second after it last asked for something, nothing counts as due.
  page.frame(() => {})
  wait(100)
  told()
  wait(499)
  assert.deepEqual(told(), [true, 799, true])
  wait(1)
  assert.deepEqual(told(), [true, 800, false])
  assert.deepEqual(told({ fresh: true }), [false, 0, false])
  page.change({ type: 'attributes', attributeName: 'class' })
  wait(50)
  assert.deepEqual(told(), [true, 50, false])
  // A page that changes without end is busy, and not watched for more of that.
  page.change(undefined, 10_000)
  assert.equal(page.watched().length, 0)
  wait(1000)
  assert.deepEqual(told(), [true, 0, false])
  assert.deepEqual(told({ fresh: true }), [false, 0, false])
  assert.equal(page.watched().length, 1)
  // A later step of the same action finds what the one before asked for still due.
  page.change()
  page.timer(() => {}, 1000)
  assert.deepEqual(told({ fresh: true, goesOn: true }), [false, 0, true])
  wait(500)
  assert.deepEqual(told({ fresh: true, goesOn: true }), [false, 0, false])
  // Nor is one that nobody has asked about for a minute.
  wait(59_900)
  told()
  wait(59_900)
  assert.equal(page.watched().length, 1)
  wait(100)
  assert.equal(page.watched().length, 0)
  page.timer(() => {}, 0)
  assert.deepEqual(told(), [false, 0, true])
  assert.equal(page.watched().length, 1)
})

test('a page in a background tab tells whether it is between two steps', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const none = () => {}
  const wait = (ms) => t.mock.timers.tick(ms)
  // What the page tells from its first step on, a second after the action, for as long as it
  // is told. at: what it did right at the action. answered: how long after that step its server
  // did, if at all.
  function told(step, { at: acts = none, hidden = true, answered = Infinity, others } = {}) {
    const page = watchedPage({ hidden: () => hidden, delay: (ms) => Math.max(ms, 1000), others })
    const pulse = (args) => page.pulse({ blocker: !!others, ...args })
    pulse({ fresh: true })
    page.frame(() => step(page))
    pulse({ rest: 1, frame: true })
    acts(page)
    wait(50)
    pulse()
    wait(950)
    page.draw()
    const at = []
    for (let ms = 0; ms <= 300; ms += 25) {
      const { midway, rested } = pulse({ early: ms >= answered })
      assert.equal(rested, 1)
      if (midway) at.push(ms)
      wait(25)
    }
    return at.length ? [at[0], at.at(-1)] : null
  }
  const asks = (page) => page.frame(none)
  const changes = (page) => page.change()
  const both = (page) => (page.change(), page.frame(none))
  const sets = (attributeName) => (page) => (page.change({ type: 'attributes', attributeName }), asks(page))
  for (const [step, options, expected] of [
    [both, {}, [0, 300]],
    [sets('class'), {}, [0, 300]],
    // That may be an animation.
    [sets('style'), {}, null],
    [both, { hidden: false }, null],
    [changes, {}, null],
    [changes, { answered: 0 }, null],
    [asks, {}, null],
    [asks, { at: changes }, null],
    // What it asked for at the action is there by then, even if that isn't known for sure yet.
    [none, { at: asks }, null],
    [none, { at: both }, [0, 25]],
    // It may be at work on an answer, with nothing to show for it yet.
    [asks, { answered: 0 }, [0, 300]],
    [asks, { answered: 0, hidden: false }, null],
    [asks, { answered: 25 }, null],
    // It isn't known yet whether an observer of its own asked, or uBlock Origin.
    [changes, { others: ({ timer }) => [() => timer(none, 300)] }, [0, 300]],
    [changes, { others: ({ timer }) => [() => timer(none, 300)], hidden: false }, null],
  ])
    assert.deepEqual(told(step, options), expected, `${step} ${JSON.stringify(options)}`)
})

// In a background tab Firefox has all timers wait for another second each time that the
// next one due is cancelled.
test("looking at a page doesn't put its timers off", (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const page = watchedPage({ others: ublock })
  page.pulse({ fresh: true, blocker: true })
  for (let at = 0; at < 2000; at += 25) {
    if (at % 400 < 100) page.change()
    page.pulse({ blocker: true, ...(at === 500 && { rest: at, frame: true }) })
    t.mock.timers.tick(25)
  }
  assert.ok(page.cancelled.length > 100)
  assert.ok(Math.min(...page.cancelled) > 59_900, `${Math.min(...page.cancelled)} ms`)
})

// ---------- a page that uBlock Origin and Bitwarden watch ----------
const none = () => {}
const later = (ms, act) => (page) => setTimeout(() => act(page), ms)
const all =
  (...acts) =>
  (page) =>
    acts.forEach((act) => act(page))
// Whether something is due as the page is asked every 25 ms from an action on, as runs:
// when that began and ended. held: in a background tab, where timers and frames come
// once a second. ready: what happened in the page, with the bridge looking, before that.
// idle: for how many seconds nobody looked then. unseen: what the page did at the end of it,
// or some seconds (ago) before. drawn: when its next frame comes, or null in a minimized
// window, where none does. vault: whether Bitwarden is on, from: ...or when it is turned on,
// and passkeys: what is in place of the browser's functions for them. off: when both are
// turned off.
function due(t, act, options = {}) {
  const {
    held,
    others = ublock,
    blocker = true,
    vault = false,
    passkeys,
    ready,
    root,
    idle = 61,
    unseen,
    ago = 0,
    drawn = 0,
    from = 0,
    off = Infinity,
  } = options
  const wait = (ms) => t.mock.timers.tick(ms)
  const draws = (at) => drawn !== null && (!held || (at >= drawn && at % 1000 === 0))
  wait(1000 - (Date.now() % 1000))
  const page = watchedPage({
    delay: (ms) => (held ? 1000 * Math.ceil((Date.now() + ms) / 1000) - Date.now() : ms),
    hidden: () => held,
    others,
    passkeys,
    ...(root && { shadowRootsIn: () => ({ roots: new Set([root]), complete: true }) }),
  })
  const on = (at) => ({ blocker: blocker && at < off, vault: vault && at >= from && at < off })
  function runs(act) {
    page.pulse({ fresh: true, ...on(0) })
    act(page)
    wait(2)
    const all = []
    for (let at = 0; at < 4000; at += 25) {
      if (draws(at)) page.draw()
      if (page.pulse(on(at)).due !== !!(all.length % 2)) all.push(at)
      wait(at === 3975 ? 23 : 25)
    }
    return all
  }
  if (ready) runs(ready)
  for (let second = 0; second < idle; second++) (draws(1e6) && page.draw(), wait(1000))
  unseen?.(page)
  // By steps: what is asked for within one is asked for at its end here.
  for (let at = 0; at < 1000 * ago; at += 5) wait(5)
  return runs(act)
}
const news = (page) => page.change()
const gone = (page) => page.change({ type: 'childList' })
const set = (attributeName, value, oldValue) => ({ type: 'attributes', attributeName, value, oldValue })
const sets =
  (...args) =>
  (page) =>
    page.change(set(...args))
const names = (...values) => sets('class', ...values)
// One element's class changes step by step before anybody hears of it.
const steps =
  (...values) =>
  (page) => {
    const target = { getAttribute: () => values.at(-1) }
    page.change(values.slice(1).map((_, i) => ({ ...set('class', null, values[i]), target })))
  }
// What the page asks for itself: a timer or a frame, or as one of its own observers hears of
// a change, before those of uBlock Origin or after them.
const asks = (page) => page.timer(none, 100)
const frame = (page) => page.frame(none)
const own =
  (asks, ...roots) =>
  (page) => [[() => asks(page), ...roots]]
const besides =
  (asks, ...roots) =>
  (page) => [...own(asks, ...roots)(page), ...ublock(page)]
const after = (asks) => (page) => [...ublock(page), ...own(asks)(page)]

test("what uBlock Origin asks for as a page changes isn't the page's, but all else is", (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const often = all(...[0, 3, 40, 300, 1500].map((ms) => later(ms, news)), later(700, names('new')))
  // The second time, one of its observers still waits for its frame.
  const twice = all(gone, later(1.5, news))
  for (const act of [
    news,
    gone,
    twice,
    names('open'),
    sets('id', 'new'),
    sets('style'),
    all(names('open'), news),
    often,
  ])
    assert.deepEqual(due(t, act), [], `${act}`)
  // A background tab gets to its timers once a second. What only a timer was asked for is
  // known as its own then, and from then on at once.
  assert.deepEqual(due(t, gone, { held: true }), [0, 1000])
  for (const act of [news, names('open'), all(news, later(300, gone), later(1500, news))])
    assert.deepEqual(due(t, act, { held: true }), [], `${act}`)
  for (const ready of [news, gone]) assert.deepEqual(due(t, gone, { held: true, ready }), [], `${ready}`)

  // What the page asks for still is due: itself, before a change or after one, and also
  // right as uBlock's own timer comes.
  const soon = later(0.5, asks)
  for (const act of [all(asks, news), all(news, asks), all(news, soon), all(names('open'), soon)])
    for (const held of [false, true])
      assert.deepEqual(due(t, act, { held }), [0, held ? 1000 : 500], `${act}`)
  assert.deepEqual(due(t, all(news, later(60, asks))), [75, 575])
  assert.deepEqual(due(t, all(news, later(1, asks), later(1, asks))), [0, 500])
  assert.deepEqual(due(t, gone, { others: own(later(1, all(asks, frame))) }), [0, 500])
  // ...or an observer of its own, whether it hears of a change before uBlock's or after them,
  // and in each round or only in one while uBlock's wait for their frame.
  let times
  const once = (nth) => (page) => ++times === nth && page.timer(none, 300)
  for (const act of [news, gone, names('open'), names()])
    for (const others of [own(asks), besides(asks), after(asks), after(frame)])
      assert.deepEqual(due(t, act, { others }), [0, 500], `${act}`)
  for (const act of [gone, sets('title', 'Save')])
    for (const others of [own(all(asks, frame)), besides(all(asks, frame))])
      assert.deepEqual(due(t, act, { others }), [0, 500], `${act}`)
  for (const others of [own(once(1)), besides(once(1)), after(once(2))]) {
    times = 0
    assert.deepEqual(due(t, all(news, news), { others }).slice(0, 2), [0, 500])
  }
  // In a background tab too, where what is left out at first is only counted a second later.
  const root = {} // of a shadow tree
  const inside = (page) => page.change({ addedNodes: [node()], root })
  const again = (act) => own((page) => page.timer(() => act(page), 1))
  // ...in a page where uBlock was at work as the bridge's script came in.
  function waits(asks) {
    return (page) => {
      const [first, second] = ublock(page)
      first([{ type: 'childList' }])
      return [...own(asks)(page), first, second]
    }
  }
  for (const [act, options, expected] of [
    [gone, { others: own(asks) }, [0, 2000]],
    [gone, { others: own(all(asks, asks)) }, [0, 1000]],
    [news, { others: own(all(asks, asks, frame, frame)) }, [0, 1000]],
    // Its own timer asks for as much as uBlock's does and more, so that isn't at work there.
    [gone, { others: again(all(asks, asks, frame)), ready: gone }, [0, 2000]],
    [gone, { others: again(all(asks, frame, frame)), ready: gone }, [0, 2000]],
    // uBlock doesn't see into this tree, so it is one of the page's own that asks.
    [inside, { others: besides(asks, root), root, ready: news }, [0, 1000]],
    // uBlock may have been waiting before anybody looked. It asks for less then, and the
    // page makes up for that.
    [news, { others: besides(once(2)), unseen: gone }, [0, 2000]],
    [gone, { others: besides(once(3)), ready: news, unseen: gone }, [0, 2000]],
    // ...until both its timer and then its frame have come.
    [later(300, news), { others: besides(once(2)), unseen: gone }, [300, 2000]],
    [later(1500, news), { others: besides(once(2)), unseen: gone, ago: 1, drawn: 3000 }, [1500, 3000]],
    [all(later(1001, gone), later(1500, news)), { others: besides(once(2)), unseen: asks }, [1000, 3000]],
    [news, { others: besides(once(2)), ready: gone, idle: 0 }, [0, 1000]],
    [news, { others: waits(once(1)), idle: 0 }, [0, 2000]],
  ]) {
    times = 0
    assert.deepEqual(due(t, act, { held: true, ...options }), expected, `${options.others}`)
  }
  // Without uBlock in the browser, all of it is the page's.
  assert.deepEqual(due(t, news, { blocker: false }), [0, 500])
  // So it seems in a page that was there before the add-on, whose first observer isn't.
  assert.deepEqual(due(t, all(news, asks), { others: undefined }), [0, 500])

  // Neither the first nor the last to hear of a change goes on watching when nobody asks.
  const shadowRootsIn = () => ({ roots: new Set([root]), complete: true })
  const page = watchedPage({ others: ublock, passkeys: {}, shadowRootsIn })
  const watches = () => [page.watched().length, page.listening('scroll'), page.listening('resize')]
  page.pulse({ blocker: true })
  assert.deepEqual(watches(), [5, 0, 0])
  t.mock.timers.tick(60_000)
  assert.deepEqual(watches(), [2, 0, 0])
  page.pulse({ blocker: true })
  page.change(undefined, 10_001)
  assert.deepEqual(watches(), [2, 0, 0])
  // Without an add-on to tell from the page, one is enough.
  page.pulse({ fresh: true })
  assert.deepEqual(watches(), [4, 0, 0])
  // Bitwarden is told of changes in shadow trees and of scrolls too.
  page.passkeys.create = signedIn().create
  page.pulse({ fresh: true, vault: true })
  assert.deepEqual(watches(), [6, 1, 1])
  page.pulse({ fresh: true, vault: true })
  assert.deepEqual(watches(), [6, 1, 1])
  t.mock.timers.tick(60_000)
  assert.deepEqual(watches(), [2, 0, 0])
})

test("a timer and a frame are the page's if uBlock Origin has nothing to ask for them", (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const both = all(asks, frame)
  const had = ['class btn', 'class open', 'id new', 'id one']
  const alone = (page) => ublock(page, had)
  const besides = (asks) => (page) => [...own(asks)(page), ...alone(page)]
  const brings = (more) => (page) => page.change({ addedNodes: [node(more)] })
  for (const act of [
    // It doesn't look through these.
    brings({ nodeType: 3 }), // a text
    brings({ nodeType: 8 }), // a comment
    brings({ localName: 'style' }),
    brings({ parentElement: null }), // gone again
    // Nor at a class or an id that goes.
    names(null, 'open'),
    names('', 'open'),
    names('btn', 'btn open'),
    sets('id', '', 'new'),
    // Nor at one that was there before, on whatever element.
    names('btn \n open', 'btn open'),
    sets('id', ' new', 'new'),
    steps('btn open', 'btn', 'btn open'),
    (page) => page.change([set('class', 'btn open', 'btn'), set('class', 'btn', 'btn open')]),
  ]) {
    assert.deepEqual(due(t, act, { others: alone }), [], `${act}`)
    for (const held of [false, true])
      assert.deepEqual(due(t, act, { held, others: besides(both) }), [0, held ? 1000 : 500], `${act}`)
  }
  let times
  const once = (nth, asks) => (page) => ++times === nth && asks(page)
  // ...even if it was gone for a moment.
  times = 0
  const back = all(names('btn', 'btn open'), names('btn open', 'btn'))
  assert.deepEqual(due(t, back, { others: besides(once(2, both)) }), [0, 500])
  // It does at any other. A page may add the same one twice in a row. An id is one name, and
  // only a space parts two classes.
  const target = { getAttribute: (kind) => ({ class: 'btn', id: 'other' })[kind] }
  for (const act of [
    steps('btn', 'btn last', 'btn last'),
    names('btn\nopen', 'btn open'),
    names('btn \nopen', 'btn open'),
    all(sets('id', 'one', 'new'), sets('id', 'new one', 'one')),
    (page) => page.change([set('class', null, 'btn open'), set('id')].map((r) => ({ ...r, target }))),
  ])
    assert.deepEqual(due(t, act, { others: alone }), [], `${act}`)
  // Then it has met that too, also one that came while it waited for its frame.
  const ready = all(
    (page) => page.change([set('class', 'btn more', 'btn'), set('class', 'btn last', 'btn')]),
    names('btn most', 'btn'),
  )
  assert.deepEqual(due(t, ready, { others: alone }), [])
  assert.deepEqual(due(t, sets('id', 'more'), { ready, others: alone }), [])
  for (const name of ['more', 'most', 'last'])
    assert.deepEqual(due(t, names(`btn ${name}`, 'btn'), { ready, others: besides(both) }), [0, 500], name)
  // It does at nothing until its next frame has come.
  for (const held of [false, true])
    for (const act of [news, names('more')]) {
      times = 0
      const options = { held, others: besides(once(2, both)) }
      assert.deepEqual(due(t, all(news, later(1.5, act)), options), [0, held ? 1000 : 500], `${act}`)
    }
  // It doesn't wait for one that only the page asked for.
  times = 0
  const act = all(names('btn open', 'btn'), later(600, news))
  const lone = { held: true, drawn: 1000, others: besides(once(1, frame)) }
  assert.deepEqual(due(t, act, lone), [0, 1000])
  // Nor once it is off.
  const options = { others: own(both), off: 50 }
  assert.deepEqual(due(t, later(100, names('open')), options), [100, 600])
})

test('uBlock Origin waits for a frame for 20 seconds, and asks again after that', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  let times
  const once = (nth) => (page) => ++times === nth && page.timer(none, 300)
  for (const idle of [0, 10, 25, 50]) {
    const minimized = { held: true, drawn: null, ready: news, idle }
    for (const act of [news, gone, names('new'), all(news, later(300, gone))])
      assert.deepEqual(due(t, act, minimized), [], `${act} ${idle}`)
    times = 0
    assert.deepEqual(due(t, news, { ...minimized, others: besides(once(2)) }), [0, 1000], `${idle}`)
  }
})

test("what Bitwarden asks for as a page changes isn't the page's, but all else is", (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const text = (page) => page.change({ addedNodes: [node({ nodeType: 3 })] })
  const moves = (page) => (page.document.URL += '?next')
  const [scrolls, area] = [true, false].map((page) => (to) => to.scroll({ page }))
  const often = all(...[0, 100, 499.5, 501.5, 700, 1200].map((ms) => later(ms, news)))
  const together = (page) => [...ublock(page), ...bitwarden(page)]
  // In a shadow tree it hears of any change, and asks for a timer each time.
  const root = {}
  const inside =
    (...changes) =>
    (page) =>
      page.change(changes.map((change) => ({ ...change, root })))
  const [comes, styled] = [{ addedNodes: [node()] }, set('style')]
  const deep = all(...[0, 100, 499.5, 501.5, 700].map((ms) => later(ms, inside(comes, styled))))
  // What has left its tree by the time that anybody hears of it, or is in another one.
  const left = [comes, set('class', 'new'), set('title')].map((change) => ({ ...change, now: {} }))
  const came = { ...set('title'), root, now: {} }
  // It is known to have waited for nothing in the minute before.
  const alone = { others: bitwarden, blocker: false, vault: true, ready: news, root }
  const besides = { ...alone, others: together, blocker: true }
  for (const how of [alone, besides])
    for (const held of [false, true])
      for (const idle of [30, 61])
        for (const act of [
          ...[news, text, gone, names('new'), often, scrolls, area],
          all(news, later(60, scrolls)),
          all(area, area, later(300, scrolls), later(600, area)),
          ...[inside(comes), inside({}), inside(set('class', 'new')), inside(styled), deep],
          all(news, inside(styled), later(100, all(inside(comes), gone))),
          (page) => page.change([comes, set('class', 'new'), { ...comes, root }, { ...styled, root }]),
          (page) => page.change([...left, {}]),
          (page) => inside(...left, {})(page),
          (page) => page.change([{ ...came, now: page.document }, { root }]),
          // Not at the first change at another address, and then at once.
          all(news, later(100, all(moves, news)), later(200, news)),
          all(moves, gone, news),
          all(moves, inside(styled), inside(comes)),
        ])
          assert.deepEqual(due(t, act, { ...how, held, idle }), [], `${act} ${held} ${idle}`)

  // The page's own is due, as an observer of its own asks before Bitwarden's or after it, or
  // as something else does.
  const mine = (how, asks, ...roots) => ({
    ...how,
    others: (page) => [...own(asks, ...roots)(page), ...how.others(page), ...own(asks, ...roots)(page)],
  })
  const once = (how, asks) => ({ ...how, others: (page) => [...own(asks)(page), ...how.others(page)] })
  const listens = (how, asks, on = 'window', capture = true) => ({
    ...how,
    others(page) {
      page[on].addEventListener('scroll', () => asks(page), capture)
      return how.others(page)
    },
  })
  let times
  const nth = (n) => (page) => ++times === n && asks(page)
  for (const how of [alone, besides]) {
    for (const act of [news, text, gone, all(moves, news)])
      for (const wants of [asks, frame, all(asks, frame)])
        for (const own of [mine, once])
          assert.deepEqual(due(t, act, own(how, wants)).slice(0, 2), [0, 500], `${act} ${wants}`)
    for (const act of [inside(comes), inside(styled), all(moves, inside(styled))])
      for (const wants of [asks, frame, all(asks, frame)])
        assert.deepEqual(due(t, act, mine(how, wants, root)), [0, 500], `${act} ${wants}`)
    for (const act of [
      all(asks, news),
      all(news, asks),
      all(asks, scrolls),
      all(scrolls, asks),
      all(area, area, asks),
      all(frame, area),
    ])
      assert.deepEqual(due(t, act, how), [0, 500], `${act}`)
    // Bitwarden asks for nothing where it waits already, or at the first change at another
    // address that it hears of, so one timer is the page's there.
    for (const [act, n, expected] of [
      [all(news, later(400, news)), 2, [400, 900]],
      [all(news, later(400, text)), 2, [400, 900]],
      [all(inside(comes), later(400, news)), 1, [400, 900]],
      [all(moves, names('new'), news), 2, [0, 500]],
      [all(moves, sets('style'), news), 2, [0, 500]],
      [all(news, later(100, all(moves, news)), later(200, news), later(600, news)), 4, [600, 1100]],
      // It isn't waiting after a change that brought nothing.
      [all(gone, later(300, news)), 1, [0, 500]],
    ]) {
      times = 0
      assert.deepEqual(due(t, act, { ...once(how, nth(n)), ready: undefined }), expected, `${act}`)
    }

    // As something scrolls, a listener of the page's may ask.
    for (const act of [scrolls, area])
      for (const [on, capture] of [
        ['window', true],
        [act === area ? 'area' : 'window', false],
      ])
        assert.deepEqual(due(t, act, listens(how, asks, on, capture)), [0, 500], `${act} ${on}`)
    // Bitwarden asks for none within 50 ms of the last time, and within 250 ms of that, or of a
    // new size of its window, for one of its two, which isn't told from the page's then.
    const resized = { idle: 1, ago: 0.1, unseen: (page) => page.fire('resize') }
    for (const [act, n, expected, without, more] of [
      [all(area, later(20, area)), 2, [25, 525], []],
      [all(area, later(20, scrolls)), 2, [25, 525], []],
      [all(scrolls, later(100, scrolls)), 2, [100, 600], [100, 600]],
      [scrolls, 1, [0, 500], [0, 500], resized],
    ])
      for (const [its, result] of [
        [nth(n), expected],
        [none, without],
      ]) {
        times = 0
        assert.deepEqual(due(t, act, { ...listens(how, its), ...more }), result, `${act}`)
      }
  }
  // For 50 ms after it looked where the page is it doesn't look again. As the page is back there
  // after that, it asks for one timer, and another one is the page's. at: when the page is where
  // it asks for that.
  const jumps = (...ys) =>
    all(...ys.map((to, i) => later(20 * i, (page) => page.scroll({ to, bridge: false }))))
  const to = (y) => (page) => page.scroll({ to: y })
  const seen = (before) => ({ ready: before, idle: 1 })
  const unseen = (before) => ({ ready: later(300, jumps(700)), unseen: before, ago: 1 })
  for (const [name, act, y, at, how] of [
    ['there', to(500), 500, 0, seen(jumps(500, 400))],
    ['there, by steps', to(500), 500, 0, seen(jumps(500, 400, 300))],
    ['elsewhere', to(900), 900, 0, seen(jumps(500, 400))],
    ['there a second time', all(to(600), later(300, to(500))), 500, 300, seen(jumps(500, 400))],
    // If nobody watched then, it may have been at an end of the page, or where that is now.
    ['the end', later(300, to(4999.5)), 4999.5, 300, unseen(jumps(4999.5, 4700))],
    ['the top', later(300, to(0)), 0, 300, unseen(jumps(0, 100))],
    ['between', later(300, to(900)), 900, 300, unseen(jumps(4999.5, 400))],
    ['as it is', later(300, area), 900, 300, unseen(jumps(900))],
    // ...until it is seen to look.
    ['the top, later', all(later(300, to(900)), later(600, to(0))), 0, 600, unseen(jumps(800))],
  ])
    for (const others of [alone, besides])
      for (const wants of [none, asks]) {
        let acts = false
        const its = (page) => acts && page.place() === y && wants(page)
        const result = due(
          t,
          all(() => (acts = true), act),
          { ...listens(others, its), ...how },
        )
        assert.deepEqual(result, wants === none ? [] : [at, at + 500], `${name} ${wants}`)
      }
  // It isn't known if it asks for one as the page scrolls by itself, at a click, or as a popover
  // or a dialog opens, so that is waited for.
  const form = { ...alone, others: (page) => bitwarden(page, { form: true }) }
  for (const act of [
    ...[true, false].map((page) => (to) => to.scroll({ page, bridge: false })),
    (page) => page.fire('mouseup'),
    (page) => page.fire('toggle', { target: page.area, newState: 'open' }),
  ])
    assert.deepEqual(due(t, act, form), [0, 500], `${act}`)

  // uBlock Origin is on, but not at work in this page.
  const only = { ...alone, blocker: true, held: true }
  for (const act of [news, all(news, later(100, inside(styled)))]) assert.deepEqual(due(t, act, only), [])
  assert.deepEqual(due(t, news, once(only, all(asks, frame))), [0, 1000])
  times = 0
  const second = once({ ...only, held: false }, nth(2))
  // ...which only the timer a millisecond later tells here.
  assert.deepEqual(due(t, all(news, later(100, news)), { ...second, ready: undefined }), [100, 625])
  // Bitwarden hasn't found this shadow tree yet, so it asks for less than it could.
  const less = { ...only, held: false, others: (page) => bitwarden({ ...page, roots: [] }) }
  const both = (page) => page.change([comes, { ...styled, root }])
  assert.deepEqual(due(t, all(both, later(1.5, asks)), less), [0, 500])
})

test('what the two add-ons wait for is known from when a page is first read on', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const others = (page) => [...ublock(page), ...bitwarden(page)]
  for (const held of [false, true]) {
    // Something was asked for before the first action, and both add-ons were seen at work.
    const how = { held, others, vault: true, idle: 3, unseen: asks }
    assert.deepEqual(due(t, news, how), [])
    assert.deepEqual(due(t, gone, { ...how, unseen: news, ago: 3 }), [])
    // They still wait, so one timer is the page's.
    let times = 0
    const besides = own((page) => ++times === 2 && asks(page))
    const more = { others: (page) => [...besides(page), ...others(page)], unseen: news }
    assert.deepEqual(due(t, news, { ...how, ...more }), [0, held ? 1000 : 500])
    // After a minute that isn't known any more, unless the page was read again meanwhile.
    assert.deepEqual(due(t, news, { ...how, idle: 60 }).slice(0, 1), [0])
    const reads = (page) => page.stay()
    assert.deepEqual(due(t, news, { ...how, idle: 59, unseen: all(reads, asks), ago: 30 }), [])
    // If it was only then, what each waits for is known a moment later.
    const waits = (page) => (t.mock.timers.tick(2000), page.draw())
    assert.deepEqual(due(t, news, { ...how, unseen: all(asks, reads, waits), idle: 70 }), [])
  }
})

test('a page may have gone to another address, or an add-on come on, while nobody looked', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const moves = (page) => (page.document.URL += '?next')
  const how = { others: (page) => [...own(asks)(page), ...bitwarden(page)], blocker: false, vault: true }
  const alone = { ...how, others: bitwarden, ready: news }
  // If Bitwarden hasn't been told of a change there yet, it asks for nothing, and the page may.
  for (const unseen of [moves, all(asks, moves)])
    for (const at of [0, 600])
      assert.deepEqual(due(t, later(at, news), { ...how, ready: news, unseen }), [at, at + 500], `${unseen}`)
  // If it has, it asks for a timer, which isn't known.
  assert.deepEqual(due(t, news, { ...alone, unseen: all(moves, news), ago: 1 }), [0, 500])
  assert.deepEqual(due(t, later(600, news), { ...alone, unseen: all(moves, news), ago: 1 }), [600, 1100])
  // It may be waiting for it too, and holding back what it does as something scrolls.
  let times
  const nth = (n) => (page) => ++times === n && asks(page)
  const waits = { ago: 0.1, ready: news, unseen: all(moves, gone, news) }
  for (const [n, act] of [
    [4, news],
    [5, all(news, news)],
  ]) {
    times = 0
    const others = (page) => [...own(nth(n))(page), ...bitwarden(page)]
    assert.deepEqual(due(t, act, { ...how, ...waits, others }), [0, 500], `${n}`)
  }
  times = 0
  const scrolls = (page) => page.scroll()
  const others = (page) => {
    page.window.addEventListener('scroll', () => nth(2)(page), true)
    return bitwarden(page)
  }
  assert.deepEqual(due(t, scrolls, { ...how, ago: 0.1, ready: news, unseen: scrolls, others }), [0, 500])
  // What it does is only known once a step begins with it on.
  const both = { others: (page) => [...ublock(page), ...bitwarden(page)], vault: true, from: 50 }
  assert.deepEqual(due(t, later(100, news), both), [100, 600])
  assert.deepEqual(due(t, later(600, news), { ...both, ready: news }), [600, 1100])
})

test("a timer isn't taken for one of Bitwarden's where that has none", (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const how = { others: own(asks), blocker: false, vault: true, ready: none }
  // It is in a page where nobody is signed in, or isn't any more, or where Bitwarden isn't on.
  // The page may also have put a function of its own in place of the browser's.
  const { create } = signedIn()
  let gets = 0
  const get = () => (gets++, undefined)
  const without = [
    ...[{ vault: false }, { off: 50 }],
    ...[
      ...[null, {}, { create: null }, { create() {} }, { create: (() => {}).bind() }],
      ...[{ create: create.bind() }, { create: { name: create.name } }],
      Object.defineProperty({}, 'create', { get }),
      { create: Object.defineProperty(() => {}, 'name', { get }) },
      { create: new Proxy(create, { getOwnPropertyDescriptor: () => assert.fail('it throws') }) },
      Object.create({ create }),
    ].map((passkeys) => ({ passkeys })),
  ]
  // As an observer of the page's own asks for one, that isn't told from Bitwarden's.
  assert.deepEqual(due(t, news, how), [])
  for (const [i, more] of without.entries())
    assert.deepEqual(due(t, later(100, news), { ...how, ...more }), [100, 600], `${i}`)
  assert.equal(gets, 0)
  // ...nor are two that the page asks for right as the bridge scrolls it, but one is.
  const listens = (asks) => (page) => (page.window.addEventListener('scroll', () => asks(page), true), [])
  const scrolls = later(300, (page) => page.scroll())
  const two = { ...how, others: listens(all(asks, asks)) }
  assert.deepEqual(due(t, scrolls, two), [])
  assert.deepEqual(due(t, scrolls, { ...how, others: listens(asks) }), [300, 800])
  for (const [i, more] of without.entries())
    assert.deepEqual(due(t, scrolls, { ...two, ...more }), [300, 800], `${i}`)
  // ...and at what Bitwarden doesn't ask for one.
  const moved = (page) => (page.document.URL += '?next')
  for (const act of [gone, names('new'), all(moved, news)])
    assert.deepEqual(due(t, act, how), [0, 500], `${act}`)
  // ...and once the page has another root element than the one that Bitwarden watches.
  const anew = (page) => (page.document.documentElement = {})
  assert.deepEqual(due(t, all(anew, news), how), [0, 500])
  assert.deepEqual(due(t, news, { ...how, ready: anew }), [0, 500])
  // ...and if the page asks for it a moment after the change.
  assert.deepEqual(due(t, all(news, asks, sets('style')), { ...how, others: () => [] }), [0, 500])
  // For half a second it may be waiting: after nobody looked for over a minute, in which the
  // page asked for something.
  const waits = { ...how, others: (page) => [...own(asks)(page), ...bitwarden(page)] }
  assert.deepEqual(due(t, news, { ...waits, unseen: asks }), [0, 500])
  assert.deepEqual(due(t, later(501, news), { ...how, unseen: asks }), [])
  // In a shadow tree too, one of the page's isn't told from one of Bitwarden's, whatever root
  // element the page has by then.
  const root = {}
  const inside = (page) => page.change({ ...set('style'), root })
  const deep = { ...how, others: own(asks, root), root }
  for (const act of [inside, all(anew, inside)]) assert.deepEqual(due(t, act, deep), [])
  for (const more of [{ passkeys: {} }, { vault: false }, { others: own(all(asks, asks), root) }])
    assert.deepEqual(due(t, inside, { ...deep, ...more }), [0, 500], JSON.stringify(more))
})

test('a page is waited for no longer than it takes to tell what is its own', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  // Where uBlock Origin isn't at work, nobody asks for anything.
  for (const act of [news, gone, names('open')])
    for (const held of [false, true]) assert.deepEqual(due(t, act, { held, others: () => [] }), [], `${act}`)
  // A page can cancel all timers, also the one by which that is told.
  function clears(page) {
    for (let id = page.timer(none, 0); id > 0; id--) page.noTimer(id)
  }
  for (const held of [false, true]) {
    assert.deepEqual(due(t, none, { held, ready: all(gone, clears) }), [])
    // What happened right before an action is none of that.
    assert.deepEqual(due(t, none, { held, ready: none, idle: 0, unseen: gone }), [])
  }
  // ...but then uBlock Origin is still waiting, so another timer is the page's.
  let times = 0
  const second = (page) => ++times === 2 && asks(page)
  const options = { held: true, others: besides(second), ready: none, idle: 0, unseen: gone }
  assert.deepEqual(due(t, gone, options), [0, 1000])
})

test('a page tells once that it has changed, wherever, each time it is asked to', () => {
  const tree = {}
  const said = []
  const page = watchedPage({
    say: (type) => said.push(type),
    shadowRootsIn: () => ({ roots: new Set([tree]), complete: true }),
  })
  page.change()
  assert.deepEqual(said, [])
  for (let i = 1; i <= 2; i++) {
    const before = page.watched()
    page.tell()
    page.tell()
    assert.deepEqual(page.watched(), [...before, page.document, tree], 'once')
    page.change()
    page.change()
    assert.deepEqual(said, Array(i).fill('changed'))
  }
})

test('a page has been drawn once its second frame from now has come', async () => {
  const page = watchedPage()
  let drawn = false
  page.drawn().then(() => (drawn = true))
  for (const by of [false, true]) {
    page.draw()
    await new Promise(setImmediate)
    assert.equal(drawn, by)
  }
})

test('a page tells once it hears that it has scrolled, or has its next frame', async () => {
  for (const goes of ['fire', 'draw']) {
    const page = watchedPage()
    let told = false
    page.scrolled().then(() => (told = true))
    for (const by of [false, true]) {
      if (by) page[goes]('scroll')
      await new Promise(setImmediate)
      assert.equal(told, by, goes)
    }
    // Nobody goes on listening for that.
    assert.equal(page.listening('scroll'), 0, goes)
  }
})

test("a timer that Firefox asks for as it makes a click of a real button's release isn't the page's", (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const page = watchedPage()
  const timer = () => page.timer(() => {}, 100)
  const frame = () => page.frame(() => {})
  const none = () => {}
  // before: what the page does before the release. on: ...as it hears of it. after: ...of the click.
  const click = ({ real = true, stopped, button, before = none, on = none, after = none } = {}) => {
    const event = { isTrusted: real, button }
    page.pulse({ fresh: true })
    before()
    if (!stopped) page.fire('mouseup', event)
    on()
    timer()
    page.fire('click', event)
    after()
    return page.pulse().due
  }
  page.realArm()
  assert.equal(click({ button: 0 }), false)
  assert.equal(click({ button: 0 }), false)
  // The page's own still are, whenever it asks for them.
  for (const when of ['before', 'on', 'after'])
    for (const own of [timer, frame])
      assert.equal(click({ button: 0, [when]: own }), true, `${when} ${own.name}`)
  // Only a real left button has one that isn't.
  assert.equal(click({ button: 0, real: false }), true)
  assert.equal(click({ button: 2 }), true)
  // Nor is it taken for one that a script's own click has, on its way to the real one.
  assert.equal(click({ button: 0, on: () => page.fire('click', { isTrusted: false }) }), false)
  // A click may come without one.
  for (const own of [none, timer, frame]) {
    page.pulse({ fresh: true })
    page.fire('mouseup')
    page.fire('click')
    own()
    assert.equal(page.pulse().due, own !== none)
  }
  // Where the page keeps the release from the window, that can't be told.
  page.realDisarm()
  page.realArm()
  assert.equal(click({ button: 0, stopped: true }), true)
  page.realDisarm()
  assert.equal(click({ button: 0 }), true)
})

test('a shadow root attached since the start is told of, or that there may be one', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  // Elements by tree, some with a shadow root: a tree of its own, open or closed.
  const page = { elements: [] }
  const world = createContext({
    ...classes,
    NodeFilter: { SHOW_ELEMENT: 1 },
    document: {
      createTreeWalker({ elements }, what) {
        assert.equal(what, 1)
        let n = 0
        return { nextNode: () => elements[n++] ?? null }
      },
    },
  })
  runInContext(readFileSync(new URL('../../extension/receiver/outline.js', import.meta.url), 'utf8'), world)
  const { shadowRootsIn } = world.__agentBridgeOutline
  const watched = watchedPage({ shadowRootsIn: () => shadowRootsIn(page) })
  const newRoot = () => watched.pulse({ end: true }).newRoot
  const [outer, inner] = [{ elements: [] }, { elements: [] }]
  const last = {}
  page.elements.push({}, { openOrClosedShadowRoot: outer }, {})
  outer.elements.push(last)
  assert.equal('newRoot' in watched.pulse({ fresh: true }), false)
  assert.equal(newRoot(), false)
  last.openOrClosedShadowRoot = inner
  assert.equal(newRoot(), true)
  watched.pulse({ fresh: true })
  assert.equal(newRoot(), false)
  // Each is watched while it is there.
  assert.deepEqual(watched.watched().slice(1), [outer, inner])
  outer.elements.pop()
  watched.pulse({ fresh: true })
  assert.deepEqual(watched.watched().slice(1), [outer])
  // More than are looked for.
  outer.elements.push(...Array.from({ length: 2001 }, () => ({ openOrClosedShadowRoot: { elements: [] } })))
  watched.pulse({ fresh: true })
  assert.equal(newRoot(), null)
})

test('frame reads target exact documents, honor ref ownership, and discard incomplete baselines', async () => {
  const top = { documentId: 'doc', frameId: 0 }
  const child = { documentId: 'child', frameId: 2, parentFrameId: 0 }
  const injections = []
  let truncated = null
  let removed
  let silent = false
  const pages = createPages({
    runtime: { onMessage: { addListener() {} } },
    storage: { local: storage() },
    webNavigation: { getAllFrames: async () => [top, child] },
    scripting: {
      executeScript: async (opts) => {
        injections.push(opts)
        return [{ result: { receiverId: 'r' + opts.target.documentIds[0] } }]
      },
    },
    tabs: {
      onRemoved: {
        addListener(fn) {
          removed = fn
        },
      },
      get: async () => ({ title: 'fixture', url: 'about:blank' }),
      async sendMessage(id, { op, args }, target) {
        assert.equal(id, 1)
        assert.equal(op, 'snapshot')
        assert.equal(args.maxNodes, target.frameId ? 99999 : 100000)
        assert.deepEqual(target, target.frameId ? { frameId: 2, documentId: 'child' } : top)
        if (silent) return undefined
        const record = target.frameId ? { role: 'button', name: 'Click' } : { role: 'Iframe', frame: 2 }
        const records = [{ ...record, id: 1, d: 1 }]
        return { value: answered({ records, stats: { visited: 1, ms: 1 }, truncated }) }
      },
    },
  })
  const context = { userOn: async () => 'is here', maybe: 'warning', onShown: (keep) => keep() }
  const snapshot = () => pages.snapshot({ tabId: 1, diff: true }, context)
  const first = await snapshot()
  assert.match(first, /warning[\s\S]+Iframe \[ref=e1\]\n {4}- button "Click" \[ref=e2\]/)
  assert.deepEqual(
    injections,
    ['doc', 'child'].map((documentId) => ({
      target: { tabId: 1, documentIds: [documentId] },
      files: ['receiver/outline.js', 'receiver/actions.js', 'receiver/watch.js', 'receiver/entry.js'],
      injectImmediately: true,
    })),
  )
  assert.equal(await pages.tabFor({ ref: 'e2' }, async () => 4), 1)
  await assert.rejects(pages.tabFor({ ref: 'e2', tabId: 4 }), { code: 'INVALID_REQUEST' })
  assert.match(await snapshot(), /No changes/)
  truncated = 'limit'
  assert.match(await snapshot(), /Incomplete: the page: limit/)
  truncated = null
  assert.match(await snapshot(), /No earlier snapshot/)
  assert.equal(injections.length, 2)
  // Nobody is there to answer any more, so the refs are gone, and it is read anew.
  silent = true
  await assert.rejects(snapshot(), /^Error: the page reader is gone \(the page went away\); take a new/)
  silent = false
  await assert.rejects(pages.tabFor({ ref: 'e1' }), { code: 'STALE_REF' })
  assert.match(await snapshot(), /\n\+ {3}- Iframe \[ref=e3\]\n- {3}- Iframe \[ref=e1\]$/)
  assert.equal(injections.length, 3)
  removed(1)
  await assert.rejects(pages.tabFor({ ref: 'e2' }), { code: 'STALE_REF' })
})

// A page with a button and something around it, which answers as the walker does:
// with few refs asked for, that has the id few, if any. next: the page that takes
// its place once its frames were listed. answer: gives another answer, if any.
// Its frames have a button each. closed: a document that is closed to add-ons.
function shownPage() {
  const page = { documentId: 'first', around: [], asked: 0 }
  const removed = []
  const pages = createPages({
    runtime: { onMessage: { addListener() {} } },
    storage: { local: storage() },
    webNavigation: {
      async getAllFrames() {
        const { documentId } = page
        page.documentId = page.next ?? documentId
        return [
          { documentId, frameId: 0, url: page.url },
          ...page.around
            .filter((x) => x.frame)
            .map(({ frame }) => ({
              documentId: `frame${frame}`,
              frameId: frame,
              parentFrameId: 0,
              url: 'about:srcdoc',
            })),
        ]
      },
    },
    scripting: {
      async executeScript({ target }) {
        if (target.documentIds[0] === page.closed) throw Error('closed')
        return [{ result: { receiverId: 'reader' } }]
      },
    },
    tabs: {
      onRemoved: { addListener: (fn) => removed.push(fn) },
      get: async () => ({ title: 'fixture', url: 'about:blank' }),
      async sendMessage(id, { args }, { frameId }) {
        page.asked++
        const other = page.answer?.(args, frameId)
        if (other) return { ...other, value: answered(other.value) }
        if (frameId)
          return { value: answered({ records: [{ role: 'button', name: 'Inside', id: 1, d: 1 }] }) }
        const button = { role: 'button', name: 'Save', id: 1, d: 0, states: page.states }
        const around = page.around.map((x) => (args.fewRefs ? { ...x, id: x.few } : x))
        const shown = args.interactive ? page.around.filter((x) => x.few) : around
        return { value: answered({ records: [button, ...shown], truncated: page.truncated }) }
      },
    },
  })
  const context = { userOn: async () => 'is here', onShown: (keep) => keep() }
  // What is shown, after the header.
  const body = async (text) => (await text).split('\n\n').slice(1).join('\n\n')
  return {
    page,
    pages,
    context,
    show: (...texts) => (page.around = texts.map((text) => ({ text, d: 0 }))),
    look: (options) => body(pages.snapshot({ tabId: 1, ...options }, context)),
    after: (how) => body(pages.snapshotAfter(1, how, context)),
    close: () => removed.forEach((remove) => remove(1)),
  }
}
const outline = (...lines) => ['- button "Save" [ref=e1]', ...lines].join('\n')
const same = 'No changes since the last snapshot of this tab.'

test("an action's diff is of the whole page since its last snapshot, its text included", async () => {
  const { page, pages, context, show, look, after } = shownPage()
  show('Ready')
  assert.equal(await after('diff'), outline('- text: Ready'), 'never shown')
  assert.equal(await look({ interactive: true }), outline())
  show('Saved')
  assert.equal(await after('diff'), '+ - text: Saved\n- - text: Ready')
  assert.equal(await after('diff'), same)
  assert.equal(await look({ interactive: true, diff: true }), same)

  // A part shown in between isn't the whole page.
  show('Sent')
  await look({ ref: 'e1' })
  assert.equal(await after('diff'), '+ - text: Sent\n- - text: Saved')

  // The snapshot tool compares with what was shown last too.
  await look()
  show('Kept')
  assert.equal(await after('diff'), '+ - text: Kept\n- - text: Sent')
  assert.equal(await look({ diff: true }), same)

  // What is new is listed in full, but not all that is gone.
  show(...Array(200).fill('A line gone'))
  await look({ interactive: true })
  show('New')
  const gone = Array(90).fill('- - text: A line gone')
  assert.equal(await after('diff'), ['+ - text: New', ...gone, '… and 110 more gone'].join('\n'))

  // The page is shown instead if too much is new, or not all of it was read.
  show(...Array(2000).fill('A new line'))
  assert.equal(await after('diff'), outline())
  show(...Array(1999).fill('A new line'))
  assert.equal(await after('diff'), '- - text: A new line')
  page.truncated = 'limit'
  assert.equal(await after('diff'), outline())
  page.truncated = null
  assert.equal(await after('diff'), outline())
  assert.equal(await after('diff'), same)

  // Another page is shown the way the last one was, or as asked.
  show('Bye')
  await look({ interactive: true })
  page.documentId = 'second'
  show('Hello')
  page.asked = 0
  assert.match(await pages.snapshotAfter(1, 'diff', context), /Showing: interactive[^]+No list of changes/)
  assert.equal(page.asked, 1)
  assert.equal(await after('full'), '- button "Save" [ref=e2]\n- text: Hello')
  assert.equal(await after('interactive'), '- button "Save" [ref=e2]')
  page.next = 'third'
  assert.equal(await after('diff'), '- button "Save" [ref=e3]')
})

test('an interactive outline nests what it lists, whatever else is around that', async () => {
  const { page, look, after } = shownPage()
  const cell = (id, name, more) => ({ role: 'cell', name, id, d: 6, row: 1, control: false, ...more })
  const url = 'https://a.example/'
  page.around = [
    { role: 'heading', name: 'Orders', id: 2, d: 1 },
    { role: 'list', d: 1 },
    { role: 'listitem', name: 'First', id: 3, d: 2 },
    { role: 'paragraph', d: 3 },
    { role: 'link', name: 'Inside', id: 4, d: 4, url, states: ['focused'] },
    { text: 'More', d: 2 },
    { role: 'table', d: 1 },
    { role: 'row', name: 'Whole', id: 5, d: 5 },
    cell(6, 'A cell'),
    { text: 'Between', d: 7 },
    cell(7, 'x'.repeat(90), { control: true }),
    cell(12, 'y'.repeat(90), { control: true, value: 'z' }),
    cell(8, 'Next row', { row: 2 }),
    { role: 'Iframe', id: 9, frame: 2, d: 7 },
    cell(10, 'Beside it', { row: 2 }),
    { role: 'button', name: 'After', id: 11, d: 1 },
    { role: 'button', name: 'One too many', id: null, d: 1, limit: 'no ref' },
  ].map((x) => ({ ...x, few: x.id }))
  // The frame's page counts its rows by itself.
  const inside = { role: 'button', name: 'Inside', id: 1, d: 1, row: 2, control: true }
  page.answer = (args, frameId) => frameId && { value: { records: [inside] } }
  assert.equal(
    await look({ interactive: true }),
    outline(
      '  - heading "Orders" [ref=e2]',
      '  - listitem "First" [ref=e3]',
      `    - link "Inside" [ref=e4] url=${url} (focused)`,
      '  - row "Whole" [ref=e5]',
      `    - row: cell "A cell" [ref=e6] | cell "${'x'.repeat(79)}…" [ref=e7] | cell "${'y'.repeat(39)}…" [ref=e8] value="z"`,
      '    - row: cell "Next row" [ref=e9]',
      '      - Iframe [ref=e10]',
      '        - row: button "Inside" [ref=e11]',
      '    - row: cell "Beside it" [ref=e12]',
      '  - button "After" [ref=e13]',
      '  - button "One too many" (no ref)',
    ),
  )
  assert.equal(await after('diff'), same)
})

test('an interactive outline is made of one answer from each document, if that is all of it', async () => {
  const save = { role: 'button', name: 'Save', id: 1, d: 0 }
  const part = { role: 'link', name: 'Part', id: 9, d: 0 }
  const frames = [2, 3].map((frame) => ({ role: 'Iframe', id: frame, few: frame, frame, d: 0 }))
  const inside = (id) => [`- Iframe [ref=e${id}]`, `  - button "Inside" [ref=e${id + 1}]`]
  const whole = outline(...inside(2), ...inside(4))
  const missing = (why, next = 3) =>
    outline('- Iframe [ref=e2]', `  - (frame not read: ${why})`, ...inside(next))
  // What is shown of a page that nobody has seen, and how many questions that took.
  const looked = async (answer, more) => {
    const { page, pages, context } = shownPage()
    Object.assign(page, { around: [{ text: 'Around', d: 0 }, ...frames], answer, ...more })
    const text = await pages.snapshot({ tabId: 1, interactive: true }, context)
    const [header, body] = text.split('\n\n')
    return [body, page.asked, header.includes('Incomplete: ')]
  }
  assert.deepEqual(await looked(), [whole, 3, false])

  // Where a budget ran out, or the page or a frame failed, it is asked for by itself,
  // and its refs are those it would have had.
  for (const [failing, all, asked] of [
    [0, { error: 'broken' }, 4],
    [0, { value: { records: [part], truncated: 'limit' } }, 4],
    [0, { value: { records: [save, ...frames], stats: { visited: 1e6 } } }, 4],
    [2, { error: 'broken' }, 5],
    [2, { value: { records: [part], truncated: 'limit' } }, 5],
  ]) {
    const answer = ({ fewRefs }, frameId) => fewRefs && frameId === failing && all
    assert.deepEqual(await looked(answer), [whole, asked, false])
  }

  // Nothing is asked again for a frame that is closed or busy, nor is a busy one if
  // another fails.
  const closed = missing(`Firefox doesn't let add-ons into about:srcdoc: "closed"`)
  assert.deepEqual(await looked(null, { closed: 'frame2' }), [closed, 2, true])
  const busy = (frame) => (args, frameId) => {
    if (frameId === frame) throw Object.assign(Error('busy'), { code: 'PAGE_TIMEOUT' })
  }
  assert.deepEqual(await looked(busy(2)), [missing('busy'), 3, true])
  const both = (args, frameId) =>
    busy(2)(args, frameId) ?? (args.fewRefs && frameId === 3 && { error: 'broken' })
  assert.deepEqual(await looked(both), [missing('busy'), 5, true])
  // It still counts as one of the 30 documents that are read at most.
  const many = Array.from({ length: 30 }, (_, i) => ({ ...frames[0], id: i + 2, few: i + 2, frame: i + 2 }))
  const [text] = await looked(both, { around: many })
  assert.match(text, /\n {2}- \(frame not read: a snapshot reads at most 30 documents\)$/)

  // So it is after an action, and what lacks it is nothing to compare with.
  const { page, look, after } = shownPage()
  page.around = frames
  for (const interactive of [true, false]) {
    await look({ interactive })
    Object.assign(page, { answer: busy(2), asked: 0 })
    assert.equal(await after('diff'), missing('busy', 4))
    assert.equal(page.asked, 5)
    page.answer = null
    assert.equal(await after('diff'), whole)
  }

  // Nor is the page itself asked twice.
  page.answer = busy(0)
  for (const read of [() => after('diff'), () => look({ interactive: true })]) {
    page.asked = 0
    await assert.rejects(read, /^Error: busy$/)
    assert.equal(page.asked, 1)
  }
})

test('what a diff was too long to show counts as not shown', async () => {
  const { page, look, after } = shownPage()
  const buttons = Array.from({ length: 10 }, (_, i) => ({
    role: 'button',
    name: 'N'.repeat(200),
    id: i + 2,
    d: 0,
  }))
  for (const interactive of [false, true])
    for (const next of [() => after('diff'), () => look({ interactive, diff: true })]) {
      page.around = []
      await look({ interactive })
      page.around = [...buttons.map((x) => ({ ...x, few: x.id })), { text: 'New', d: 0 }]
      assert.match(await look({ interactive, diff: true, maxChars: 1000 }), /truncated at/)
      const shown = await next()
      assert.equal(shown, await look({ interactive }))
      assert.equal(shown.endsWith('text: New'), !interactive)
    }
})

test("an action's diff gives a ref to what the last outline would, and to nothing else", async () => {
  const { page, look, after } = shownPage()
  for (const [interactive, ref] of [
    [true, ''],
    [false, ' [ref=e2]'],
  ]) {
    page.around = []
    await look({ interactive })
    page.around = [{ role: 'status', name: 'Saved', id: 2, d: 0 }]
    assert.equal(await after('diff'), `+ - status "Saved"${ref}`)
  }
})

test('after a list of changes a diff goes on from that, however it is asked for', async () => {
  const { page, pages, context, show, look, after } = shownPage()
  for (const interactive of [true, false])
    for (const options of [{ diff: true }, { diff: true, interactive: true }]) {
      page.states = undefined
      show('Ready')
      await look({ interactive })
      page.states = ['pressed']
      assert.equal(await after('diff'), '+ - button "Save" [ref=e1] (pressed)\n- - button "Save" [ref=e1]')
      assert.equal(await look(options), same)
      // As the last outline had it, but not as the list did.
      page.states = undefined
      assert.equal(await look(options), '+ - button "Save" [ref=e1]\n- - button "Save" [ref=e1] (pressed)')
      show('Done')
      assert.equal(await look(options), '+ - text: Done\n- - text: Ready')
    }

  // A part is compared with that part.
  assert.equal(await look({ ref: 'e1', diff: true }), outline('- text: Done'))
  show('Sent')
  for (const next of [() => after('diff'), () => look({ ref: 'e1', diff: true })])
    assert.equal(await next(), '+ - text: Sent\n- - text: Done')

  // With too much new for maxChars the page is shown, as it was asked for.
  const short = (options) =>
    pages.snapshot({ tabId: 1, interactive: true, diff: true, maxChars: 1000, ...options }, context)
  show('New '.repeat(225))
  assert.match(
    await short(),
    /\nShowing: interactive elements\n[^]+\n\(No list of changes: [^]+\n\n- button "Save" \[ref=e1\]$/,
  )
  // From then on its diff is one of interactive outlines again.
  show('Other')
  assert.equal(await look({ interactive: true, diff: true }), same)

  // What was shown before the list doesn't count, even if the page is as it was then.
  show('Long '.repeat(300))
  await look()
  show(...Array(200).fill('A line gone'))
  await after('diff')
  show('Long '.repeat(300))
  assert.match(await short({ interactive: false }), /\n\(No list of changes: /)

  show(...Array(200).fill('A line gone'))
  await after('diff')
  show()
  const { length } = await short()
  assert.ok(length > 900 && length < 1100, `${length} characters`)
})

test('a tab closed by the time its page is shown leaves nothing to compare with', async () => {
  const { context, show, look, after, close } = shownPage()
  const { onShown } = context
  const whole = /^- button "Save" \[ref=e\d+\]\n- text: Ready$/
  show('Ready')
  for (const last of [look, () => after('diff')])
    for (const next of [() => look({ diff: true }), () => after('diff')]) {
      await look()
      context.onShown = (keep) => (close(), keep())
      await last()
      context.onShown = onShown
      assert.match(await next(), whole)
    }
  close()
  assert.match(await after('diff'), whole)
})

test('a page shown without link addresses goes on so, and is compared only with the like', async () => {
  const { page, look, after } = shownPage()
  page.answer = ({ urls, tabUrl }) => {
    assert.equal(tabUrl, page.url)
    return {
      value: { records: [{ role: 'link', name: page.name, id: 1, d: 0, url: urls ? '/a' : undefined }] },
    }
  }
  page.url = 'https://a.example/'
  page.name = 'One'
  assert.equal(await look({ urls: false }), '- link "One" [ref=e1]')
  page.name = 'Two'
  assert.equal(await after('diff'), '+ - link "Two" [ref=e1]\n- - link "One" [ref=e1]')
  assert.equal(await look(), '- link "Two" [ref=e1] url=/a')
  assert.match(await look({ urls: false, diff: true }), /^- link "Two" \[ref=e1\]$/)
  assert.equal(await look({ urls: false, diff: true }), same)
  // After a list of changes too.
  page.name = 'Three'
  assert.equal(await after('diff'), '+ - link "Three" [ref=e1]\n- - link "Two" [ref=e1]')
  page.name = 'Four'
  assert.equal(await look({ diff: true }), '- link "Four" [ref=e1] url=/a')
  assert.equal(await after('interactive'), '- link "Four" [ref=e1] url=/a')
  assert.equal(await look({ urls: false, interactive: true }), '- link "Four" [ref=e1]')
  // So is another page, which has no list of changes.
  page.documentId = 'other'
  assert.equal(await after('diff'), '- link "Four" [ref=e2]')
})

test('a new page is shown once there is something on it', async () => {
  const { page, pages, context, show } = shownPage()
  const fresh = (how) => pages.snapshotAfter(1, how, { ...context, fresh: true })
  page.around = []
  show()
  for (const how of ['diff', 'interactive', 'full']) assert.equal(await fresh(how), undefined, how)
  show('New')
  assert.match(await fresh('full'), /- text: New$/)
})

test('outline enforces node, time, UTF-8 and work budgets and reports the actual limit', () => {
  const root = { nodeType: 1, localName: 'html', tagName: 'HTML' }
  const world = createContext({
    ...classes,
    document: { documentElement: root, title: 'Page' },
    TextEncoder,
    performance: { now: () => ++clock },
    getComputedStyle: () => ({ display: 'block', visibility: 'visible' }),
  })
  let clock = 0
  for (let i = 0; i < 300; i++) {
    root.firstChild = { nodeType: 3, data: '🌄'.repeat(60), nextSibling: root.firstChild }
  }
  runInContext(readFileSync(new URL('../../extension/receiver/outline.js', import.meta.url), 'utf8'), world)
  const walk = (opts) => {
    const { records, ...rest } = world.__agentBridgeOutline.snapshot({}, opts)
    return { ...rest, records: JSON.parse(records) }
  }
  assert.equal(walk({}).records.length, 301)
  assert.match(walk({ maxNodes: 3 }).truncated, /3 nodes/)
  assert.match(walk({ cpuMs: 0 }).truncated, /0 ms/)
  assert.match(walk({ maxWork: 10 }).truncated, /work budget/)
  assert.equal(walk({ maxWork: 10 }).stats.visited, 11)
  assert.equal(walk({ maxWork: 10, fewRefs: true }).stats.visited, 1, 'of use only in full')
  const small = walk({ maxBytes: 250 })
  assert.match(small.truncated, /MiB of outline/)
  assert.equal(small.records.length, 1)
})

test('a name is looked for within the work and the time of its snapshot', () => {
  const HTML = 'http://www.w3.org/1999/xhtml'
  const root = { nodeType: 1, localName: 'html', namespaceURI: HTML }
  let now = 0
  const world = createContext({
    ...classes,
    TextEncoder,
    document: { documentElement: root, title: 'Page' },
    performance: { now: () => now },
    getComputedStyle: () => ({ display: 'block', visibility: 'visible' }),
  })
  runInContext(readFileSync(new URL('../../extension/receiver/outline.js', import.meta.url), 'utf8'), world)
  const element = (localName, attributes, more) => ({
    ...{ nodeType: 1, localName, namespaceURI: HTML, parentElement: root, tabIndex: 0 },
    hasAttribute: (name) => name in attributes,
    getAttribute: (name) => attributes[name] ?? null,
    matches: (selector) => Object.keys(attributes).some((name) => selector.includes(`[${name}]`)),
    getRootNode: () => world.document,
    ...more,
  })
  const names = (elements, options) => {
    elements.forEach((el, i) => (el.nextSibling = elements[i + 1] ?? null))
    root.firstChild = elements[0]
    const { records, truncated } = world.__agentBridgeOutline.snapshot({ localIdOf: () => 1 }, options)
    const [, ...shown] = JSON.parse(records)
    return { names: shown.map((rec) => rec.name), truncated }
  }
  // Many buttons named by what one slot holds, which a browser lists anew each time.
  let listed = 0
  const held = Array.from({ length: 5000 }, () => ({ nodeType: 3, data: 'Save it now' }))
  const slot = element('slot', {}, { assignedNodes: () => (listed++, held) })
  const host = element('div', {}, { openOrClosedShadowRoot: { firstChild: slot } })
  world.document.getElementById = () => host
  const buttons = () => Array.from({ length: 50 }, () => element('button', { 'aria-labelledby': 'host' }))
  for (const nth of [1, 2]) {
    const { names: all, truncated } = names(buttons())
    assert.deepEqual([all.length, new Set(all).size, truncated], [50, 1, null])
    assert.match(all[0], /^Save it now Save it now /)
    assert.equal(listed, nth, 'once for each snapshot, as it may hold others by the next')
  }
  // A field whose label is the last of many.
  let read = 0
  const labels = Array.from({ length: 5000 }, (_, i) =>
    element(
      'label',
      {
        get for() {
          return (read++, i < 4999 ? `other${i}` : 'field')
        },
      },
      { firstChild: { nodeType: 3, data: 'Last' } },
    ),
  )
  world.document.querySelectorAll = (selector) => (assert.equal(selector, 'label[for]'), labels)
  const field = () => [element('meter', { id: 'field' })]
  assert.deepEqual(names(field()), { names: ['Last'], truncated: null })
  read = 0
  const { names: unnamed, truncated } = names(field(), { maxWork: 1000 })
  assert.deepEqual(unnamed, [''])
  assert.match(truncated, /stopped at their work budget/)
  assert.ok(read <= 1000, `${read} labels`)
  // Its time ends in the middle of them.
  read = 0
  world.performance.now = () => read
  const late = names(field(), { cpuMs: 1500 })
  assert.deepEqual(late.names, [''])
  assert.match(late.truncated, /stopped at their time budget/)
  assert.ok(read < 3000, `${read} labels`)
})

test("links are shown from where they leave the tab's own address, or without theirs", () => {
  const root = { nodeType: 1, localName: 'html', tagName: 'HTML' }
  const world = createContext({
    ...classes,
    URL,
    TextEncoder,
    document: { documentElement: root, title: 'Page', baseURI: 'https://a.example/docs/page?x=1' },
    performance: { now: () => 0 },
    getComputedStyle: () => ({ display: 'block', visibility: 'visible' }),
  })
  runInContext(readFileSync(new URL('../../extension/receiver/outline.js', import.meta.url), 'utf8'), world)
  // Firefox has the full address of HTML's links, but not of an SVG's.
  let html
  const shown = (href, options) => {
    const attributes = { href, 'aria-label': 'Link' }
    const full = URL.canParse(href, world.document.baseURI) ? new URL(href, world.document.baseURI) : null
    root.firstChild = {
      ...{ nodeType: 1, localName: 'a', tagName: 'A', parentElement: root, tabIndex: 0 },
      ...(html && {
        ...{ namespaceURI: 'http://www.w3.org/1999/xhtml', isContentEditable: false },
        ...{ href: full?.href ?? href, protocol: full?.protocol ?? ':' },
      }),
      hasAttribute: (name) => name in attributes,
      getAttribute: (name) => attributes[name] ?? null,
      matches: (selector) => selector.includes('[aria-label]'),
      getRootNode: () => world.document,
    }
    const { records } = world.__agentBridgeOutline.snapshot({ localIdOf: () => 1 }, options)
    const [, link] = JSON.parse(records)
    assert.equal(link.role, 'link')
    return link.url
  }
  const tabUrl = 'https://me@a.example/docs/page?x=1#top'
  const long = 'x'.repeat(200)
  const expected = [
    ['#part', '#part'],
    ['#', '#'],
    ['page?x=1#part', '#part'],
    ['', '/docs/page?x=1'], // the page itself
    ['page#part', '/docs/page#part'],
    ['../other?y=2#z', '/other?y=2#z'],
    ['https://user:secret@a.example/in', '/in'],
    ['https://a.example//b.example/', 'https://a.example//b.example/'],
    ['//b.example/', 'https://b.example/'],
    ['http://a.example/', 'http://a.example/'],
    ['https://a.example.org/', 'https://a.example.org/'],
    ['https://a.example:8443/', 'https://a.example:8443/'],
    ['blob:https://a.example/1', 'blob:https://a.example/1'],
    ['mailto:me@a.example', 'mailto:me@a.example'],
    [`/${long}`, `/${long.slice(0, 148)}…`],
    ['http://[a.example/', ''], // no address
  ]
  for (html of [false, true])
    for (const [href, url] of expected) assert.equal(shown(href, { tabUrl }), url, `${href} ${html}`)
  // From a frame of another site, or a file, or with no address known.
  assert.equal(shown('/docs', { tabUrl: 'https://b.example/' }), 'https://a.example/docs')
  assert.equal(shown('file:///b.html', { tabUrl: 'file:///a.html' }), 'file:///b.html')
  assert.equal(shown('file:///a.html#b', { tabUrl: 'file:///a.html' }), '#b')
  // A path leads nowhere from an address in a blob, though that has its site's origin.
  assert.equal(shown('/docs', { tabUrl: 'blob:https://a.example/1' }), 'https://a.example/docs')
  assert.equal(shown('/docs'), 'https://a.example/docs')
  assert.equal(shown('/docs', { tabUrl, urls: false }), undefined)
})

test('registry caps live ids, preserves recently read elements and reports releases without reuse', async () => {
  let read
  const runtime = {
    id: 'test',
    onMessage: {
      addListener(fn) {
        read = fn
      },
    },
  }
  const document = {}
  let nodes = Array.from({ length: 10002 }, () => ({ isConnected: true, ownerDocument: document }))
  const world = createContext({
    document,
    browser: { runtime },
    crypto,
    addEventListener() {},
    __agentBridgeOutline: {
      snapshot(reg) {
        return { ids: nodes.map((el) => reg.localIdOf(el)) }
      },
      isIn: (el) => el.isConnected && el.ownerDocument === document,
    },
  })
  runInContext(readFileSync(new URL('../../extension/receiver/entry.js', import.meta.url), 'utf8'), world)
  const snapshot = async () => (await read({ op: 'snapshot' }, runtime)).value
  const first = await snapshot()
  assert.deepEqual(first.ids.slice(-3), [10000, null, null])
  nodes[1].isConnected = false
  nodes = [nodes[0], nodes.at(-1)]
  const next = await snapshot()
  assert.equal(next.released.length, 2500)
  assert.ok(next.released.includes(2))
  assert.ok(!next.released.includes(1))
  assert.deepEqual(next.ids, [1, 10001])
  assert.equal((await snapshot()).released, undefined)
})
