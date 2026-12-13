import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { createContext, runInContext } from 'node:vm'
import { createDialogs, dialogs } from '../../extension/dialogs.js'
import { capLines, createPages, diffLines } from '../../extension/pages.js'
import { createRefs, RefError } from '../../extension/refs.js'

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

test('ordered classic scripts reuse one isolated receiver and accept only background reads', async () => {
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
    browser: { runtime },
    crypto,
    document: { documentElement: { scrollWidth: 800 } },
    visualViewport: { width: 600, height: 400 },
    addEventListener: (type, handler) => {
      events[type] = handler
    },
  })
  function inject() {
    for (const file of ['outline', 'actions', 'watch', 'entry']) {
      const script = readFileSync(
        new URL('../../extension/receiver/' + file + '.js', import.meta.url),
        'utf8',
      )
      const result = runInContext(script, world)
      if (file === 'entry') return result
    }
  }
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
  assert.equal((await read({ op: 'settleNow' }, runtime)).value, true)
  assert.match((await read({ op: 'step', args: { name: 'constructor' } }, runtime)).error, /unknown step/)
  assert.match((await read({ op: 'constructor' }, runtime)).error, /unknown operation/)
  events.pagehide({ persisted: true })
  events.pageshow({ persisted: true })
  assert.deepEqual(
    sent.map((x) => x.type),
    ['pagehide', 'pageshow'],
  )
  assert.ok(sent.every((x) => x.receiverId === first.receiverId))
})

test('frame reads target exact documents, honor ref ownership, and discard incomplete baselines', async () => {
  const top = { documentId: 'doc', frameId: 0 }
  const child = { documentId: 'child', frameId: 2, parentFrameId: 0 }
  const injections = []
  let truncated = null
  let removed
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
        const record = target.frameId ? { role: 'button', name: 'Click' } : { role: 'Iframe', frame: 2 }
        return { value: { records: [{ ...record, id: 1, d: 1 }], stats: { visited: 1, ms: 1 }, truncated } }
      },
    },
  })
  const snapshot = () =>
    pages.snapshot({ tabId: 1, diff: true }, { userOn: async () => 'is here', maybe: 'warning' })
  const first = await snapshot()
  assert.match(first, /warning[\s\S]+Iframe \[ref=e1\]\n {4}- button "Click" \[ref=e2\]/)
  assert.deepEqual(
    injections,
    ['doc', 'child'].map((documentId) => ({
      target: { tabId: 1, documentIds: [documentId] },
      files: ['receiver/outline.js', 'receiver/actions.js', 'receiver/watch.js', 'receiver/entry.js'],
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
  removed(1)
  await assert.rejects(pages.tabFor({ ref: 'e2' }), { code: 'STALE_REF' })
})

test('outline enforces node, time, UTF-8 and work budgets and reports the actual limit', () => {
  const root = { nodeType: 1, localName: 'html', tagName: 'HTML' }
  const world = createContext({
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
  const walk = (opts) => world.__agentBridgeOutline.snapshot({}, opts)
  assert.equal(walk({}).records.length, 301)
  assert.match(walk({ maxNodes: 3 }).truncated, /3 nodes/)
  assert.match(walk({ cpuMs: 0 }).truncated, /0 ms/)
  assert.match(walk({ maxWork: 10 }).truncated, /work budget/)
  const small = walk({ maxBytes: 250 })
  assert.match(small.truncated, /MiB of outline/)
  assert.equal(small.records.length, 1)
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
