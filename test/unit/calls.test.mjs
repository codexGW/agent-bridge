import assert from 'node:assert/strict'
import { mock, test } from 'node:test'
import { setImmediate as tick } from 'node:timers/promises'

// The clock moves only in settled(), so waits cost no time and always run alike.
mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() })
mock.method(performance, 'now', () => Date.now())
mock.method(AbortSignal, 'timeout', (ms) => {
  if (!Number.isFinite(ms)) throw TypeError('not a number of ms')
  const end = new AbortController()
  setTimeout(() => end.abort(Error('timeout')), ms)
  return end.signal
})

function event() {
  const listeners = new Set()
  return {
    addListener: (fn) => listeners.add(fn),
    removeListener: (fn) => listeners.delete(fn),
    fire: (value) => {
      for (const fn of listeners) fn(value)
    },
  }
}
// Every property that isn't given is an event.
const api = (methods = {}) => new Proxy(methods, { get: (target, key) => (target[key] ??= event()) })

const url = 'https://example.test/'
const tabs = [10, 20].map((id) => ({
  id,
  windowId: id / 10,
  url: url + id,
  title: `Tab ${id}`,
  active: true,
  status: 'complete',
}))
const windows = tabs.map((tab) => ({
  id: tab.windowId,
  type: 'normal',
  title: tab.title,
  focused: true,
  tabs: [tab],
}))
const dialog = (kind) => ({
  id: 'dialog',
  kind,
  title: 'example.test',
  message: 'Hello',
  buttons: [{ label: 'OK', default: true }],
  front: true,
  pageUrl: tabs[0].url,
  window: tabs[0].title,
})

// What a page, the host or the browser was asked, in order, leaving out most tab
// and window lookups, which Firefox answers at once. during runs while each
// answer is waited for, and can give another one.
let did = []
let during = null
let open = []
let mute = false // the page can't be asked any more
async function answer(name, value, args) {
  did.push(name)
  return (await during?.(name, args)) || value
}
const loads = (tabId) =>
  setImmediate(() => {
    const top = { tabId, frameId: 0, documentId: 'new', url }
    browser.webNavigation.onBeforeNavigate.fire(top)
    browser.webNavigation.onCommitted.fire(top)
    browser.webNavigation.onCompleted.fire(top)
  })

const button = (name) => ({ role: 'button', d: 0, id: 5, name })
const page = {
  snapshot: { records: [button('Upload')] },
  viewport: { width: 800, height: 600 },
  hitCheck: { ok: true, x: 1, y: 1 },
  screen: { x: 0, y: 0, width: 800, height: 600, ratio: 1 },
  focusedId: 5,
  refocus: true,
  rest: 0,
  // The element gets the pointer once its hover has been sent again.
  get realSeen() {
    const again = did.indexOf('hover') !== did.lastIndexOf('hover')
    return { events: again ? [{ type: 'pointermove' }, { type: 'click' }, { type: 'dblclick' }] : [] }
  },
}
const field = { kind: 'text', inputId: 5, selectId: 5, labels: ['One'], chosen: ['one'], current: false }
const asked = {
  sendKey({ key }) {
    if (key === 'F6') page.hasFocus = true
    return `key ${key}`
  },
  pointer: ({ action }) => action,
  readFile: ({ offset }) => `chunk ${offset}`,
}
const replies = new Map()
const port = api({
  disconnect() {},
  async postMessage(msg) {
    if (msg.type === 'hello') return queueMicrotask(() => port.onMessage.fire({ ...msg, type: 'ready' }))
    if (msg.type !== 'ask') return replies.get(msg.id).resolve(msg)
    // A file of two bytes, one at a time.
    const result =
      msg.op === 'readFile'
        ? { name: 'a.txt', size: 2, mtimeMs: 0, data: 'YQ==', eof: msg.offset === 1 }
        : { ok: true, focused: true, closed: true, button: 'OK', dialogs: open }
    await answer(asked[msg.op]?.(msg) ?? msg.op, result)
    port.onMessage.fire({ type: 'answer', id: msg.id, result })
  },
})
let calls = 0
function send(method, params, ms = 55_000) {
  const id = ++calls
  replies.set(id, Promise.withResolvers())
  port.onMessage.fire({ id, method, params, ...(ms && { deadline: Date.now() + ms }) })
  return replies.get(id).promise
}
const cancelLast = () => port.onMessage.fire({ type: 'cancel', id: calls })
async function settled(reply) {
  let result
  reply.then((r) => (result = r))
  while (!result) {
    await tick()
    mock.timers.tick(10)
  }
  return result
}

const browser = (globalThis.browser = {
  runtime: api({ getManifest: () => ({ version: '1.0.0' }), connectNative: () => port }),
  action: api({ setIcon() {}, setBadgeText() {}, setBadgeBackgroundColor() {}, setTitle() {} }),
  storage: Object.fromEntries(
    ['local', 'session'].map((area) => [area, { get: async (defaults) => defaults, set: async () => {} }]),
  ),
  sessions: { getWindowValue: async () => undefined, setWindowValue: async () => {} },
  windows: api({
    WINDOW_ID_NONE: -1,
    getAll: () => answer('windows', windows),
    get: async (id) => windows.find((w) => w.id === id) ?? {},
    update: async () => {},
    async create() {
      loads(30)
      return answer('new window', { id: 3, tabs: [{ ...tabs[0], id: 30, windowId: 3 }] })
    },
  }),
  tabs: api({
    async get(id) {
      const tab = tabs.find((tab) => tab.id === id) ?? { ...tabs[0], id, windowId: 3 }
      return tab.discarded ? answer('unloaded tab', tab) : tab
    },
    query: async () => tabs,
    getZoom: async () => 1,
    captureTab: () => answer('capture', 'data:image/jpeg;base64,'),
    async warmup() {
      await answer('warmup')
      throw Error('no such window')
    },
    remove: () => answer('close'),
    async reload(id) {
      await answer('reload')
      tabs[1].discarded = false
      loads(id)
    },
    async update(id) {
      loads(id)
      return answer('navigate', tabs[0])
    },
    sendMessage: async (id, { op, args }) => {
      const name = args?.name ?? op
      if (mute && ['rest', 'snapshot'].includes(name)) return { error: 'no access' }
      return { value: await answer(name, page[name] ?? {}, args) }
    },
  }),
  webNavigation: api({
    getAllFrames: ({ tabId }) =>
      answer('frames', [
        { frameId: 0, parentFrameId: -1, documentId: `doc${tabId}`, url },
        { frameId: 1, parentFrameId: 0, documentId: `frame${tabId}`, url },
      ]),
  }),
  userScripts: { execute: () => answer('execute', [{ result: 1 }]) },
  scripting: { executeScript: async () => [{ result: { receiverId: 'receiver' } }] },
  webRequest: api(),
  menus: api(),
})
// Firefox provides these.
Uint8Array.fromBase64 ??= (data) => new Uint8Array(Buffer.from(data, 'base64'))
globalThis.createImageBitmap = async () => ({ width: 800, height: 600, close() {} })

await import('../../extension/background.js')
await tick()
const ref = /\[ref=(e\d+)\]/.exec((await settled(send('snapshot', { tabId: 10 }))).result)[1]

// What only looks, waits or cleans up. Anything else a call asks is a step.
const harmless = new Set([
  ...['unloaded tab', 'windows', 'dialogs', 'frames', 'capture', 'warmup', 'viewport', 'preflight'],
  ...['hitCheck', 'screen', 'readState', 'selectedAre', 'fileState', 'settle', 'settleNow', 'rest'],
  ...['keyCheck', 'hasFocus', 'focusedId', 'fieldFocused', 'realArm', 'realSeen', 'realDisarm', 'unhover'],
])
const isStep = (name) => !harmless.has(name)
// Each call with all its steps.
const steps = {
  open_tab: [{ url, agentsWindow: true }, 'new window'],
  navigate: [{ tabId: 10, url }, 'navigate'],
  close_tab: [{ tabId: 10 }, 'close'],
  evaluate: [{ tabId: 10, expression: '1' }, 'execute'],
  click: [{ ref, count: 2 }, 'scroll', 'pointerClick', 'pointerClick'],
  'click, then its page': [{ ref, snapshot: 'interactive' }, 'scroll', 'pointerClick', 'snapshot'],
  'click, real': [{ ref, real: true, count: 2 }, 'scroll', 'hover', 'hover', 'pressButton', 'pressButton'],
  type: [
    { ref, text: 'a', submit: true },
    'focus',
    'beforeinput',
    'setValue',
    'input',
    'change',
    'pressEnter',
  ],
  'type, in an editor': [{ ref, text: 'a' }, 'focus', 'selectContents', 'insertText'],
  select_option: [{ ref, option: 'one' }, 'focus', 'setSelected', 'input', 'change'],
  set_checked: [{ ref, checked: true }, 'scroll', 'pointerClick'],
  upload_file: [{ ref, paths: ['/a.txt'] }, 'chunk 0', 'chunk 1', 'setFiles', 'input', 'change'],
  press_key: [{ tabId: 20, key: 'a' }, 'reload', 'keyWindow', 'key F6', 'refocus', 'key a'],
  snapshot: [{ tabId: 20 }, 'reload', 'snapshot', 'snapshot'], // its frame too
  screenshot: [{ tabId: 20 }, 'reload'],
  handle_dialog: [{ tabId: 10, accept: true }, 'answerDialog'],
  'handle_dialog, a prompt': [
    { tabId: 10, accept: true, promptText: 'a' },
    'keyWindow',
    'focusField',
    'key Control+A',
    'typeText',
    'answerDialog',
  ],
}
for (const [name, [params, ...expected]] of Object.entries(steps)) {
  const [method, kind] = name.split(', ')
  // Everything the call asked, when it is cancelled as it waits for answer number `at`.
  async function run(at) {
    page.preflight = kind === 'in an editor' ? { kind: 'editable' } : field
    page.hasFocus = false // F6 gives it the focus
    page.snapshot = {
      records: method === 'snapshot' ? [{ role: 'Iframe', d: 0, id: 6, frame: 1 }] : [button('Upload')],
    }
    tabs[1].discarded = true // so it is loaded first
    open = method === 'handle_dialog' ? [dialog(kind ? 'prompt' : 'alert')] : []
    did = []
    during = () => did.length - 1 === at && cancelLast()
    const { error } = await settled(send(method, params))
    if (at === undefined) assert.equal(error, undefined)
    during = null
    open = []
    return did
  }
  test(`${name}: cancelled at any of its waits, it takes no further step`, { timeout: 8000 }, async () => {
    const whole = await run()
    assert.deepEqual(whole.filter(isStep), expected)
    for (let at = 0; at < whole.length; at++) {
      const after = (list) => list.filter((name, i) => i > at && isStep(name)).join(' ')
      // Only what was already set is still told to the page.
      const told = /^(input )?(change)?/.exec(after(whole))[0]
      assert.equal(after(await run(at)), told, `cancelled at ${whole[at]} (${at})`)
      // The page sees the pointer leave too, so that only undoes a hover.
      assert.equal(did.includes('unhover'), did.includes('hover'), `cancelled at ${whole[at]} (${at})`)
    }
  })
}

test('a call cancelled behind another in its tab or at the keyboard never starts', async () => {
  for (const [ahead, held, method, params, step] of [
    [['snapshot', { tabId: 10 }], 'snapshot', 'close_tab', { tabId: 10 }, 'close'],
    [['click', { ref, real: true }], 'press', 'press_key', { tabId: 20, key: 'a' }, 'keyCheck'],
  ])
    for (const cancelled of [false, true]) {
      did = []
      let behind
      during = async (name) => {
        if (name !== held || behind) return
        behind = send(method, params)
        await tick()
        if (cancelled) cancelLast()
      }
      assert.equal((await settled(send(...ahead))).error, undefined)
      const { error } = await settled(behind)
      assert.equal(did.includes(step), !cancelled)
      assert.equal(error?.message, cancelled ? 'The call was cancelled' : undefined)
    }
  during = null
})

test('a cancelled snapshot does not count as the last one, nor does a cancelled clear', async () => {
  const run = async (method, params, held) => {
    during = (name) => name === held && cancelLast()
    const { result } = await settled(send(method, { tabId: 10, ...params }))
    during = null
    return result
  }
  page.snapshot = { records: [button('Upload')] }
  await run('snapshot')
  page.snapshot = { records: [button('Send')] }
  assert.equal(await run('snapshot', {}, 'snapshot'), undefined)
  assert.match(await run('snapshot', { diff: true }), /\+ - button "Send".*\n- - button "Upload"/)

  const request = { requestId: '1', tabId: 10, type: 'main_frame', method: 'GET', url, timeStamp: Date.now() }
  browser.webRequest.onBeforeRequest.fire(request)
  browser.webRequest.onCompleted.fire({ ...request, statusCode: 200 })
  assert.equal(await run('network_requests', { clear: true }, 'windows'), undefined)
  assert.match(await run('network_requests', { clear: true }), /Kept for this tab: 1 request/)
  assert.match(await run('network_requests'), /No requests kept/)
})

test('a call that has begun goes on past its deadline', async () => {
  did = []
  during = (name) => name === 'frames' && mock.timers.tick(200)
  const { error } = await settled(send('evaluate', { tabId: 10, expression: '1' }, 100))
  during = null
  assert.equal(error, undefined)
  assert.ok(did.includes('execute'))
})

// ---------- the page after an action ----------
const later = (ms, then) => setTimeout(then, ms)
const show = (name) => (page.snapshot = { records: [button(name)] })
const traffic = (name, type, more) =>
  browser.webRequest[name].fire({
    ...{ requestId: '2', tabId: 10, type, method: 'GET', url, timeStamp: Date.now() },
    ...more,
  })
const navigation = (name, frameId = 0) =>
  browser.webNavigation[name].fire({ tabId: 10, frameId, timeStamp: Date.now() })
const ask = (at, answered) => {
  later(at, () => traffic('onBeforeRequest', 'xmlhttprequest'))
  later(answered, () => traffic('onCompleted', 'xmlhttprequest', { statusCode: 200 }))
}
// What the page draws in its next frame. As in a background tab, those come once
// it is warmed up, a second apart.
let frames = []
// An action that sets this off, asked to show what changed since a page showing
// "Before": its result, and how long it took. The page's timers take their time,
// at least held; a click's watch, half a second.
async function act(setOff, { method = 'click', step = 'pointerClick', held = 0, ms, ...params } = {}) {
  page.preflight = field
  show('Before')
  await settled(send('snapshot', { tabId: 10 }))
  did = []
  const mine = (frames = [])
  let warm = false
  const wait = (ms) => new Promise((resolve) => later(Math.max(held, ms), resolve))
  during = (name, args) => {
    if (name === step) setOff()
    if (name === 'warmup' && !warm)
      for (let ms = 200; ms < 9000; ms += 1000) later(ms, () => mine.splice(0).forEach((draw) => draw()))
    warm ||= name === 'warmup'
    if (name === 'settle') return new Promise((resolve) => later(500, resolve))
    if (name === 'rest') {
      const drawn = args.frame && new Promise((resolve) => frames.push(() => resolve(Date.now())))
      return wait(args.ms)
        .then(() => Promise.race([drawn, wait(1000)]))
        .then((at) => (at ? Date.now() - at : 0))
    }
  }
  const start = Date.now()
  const { result } = await settled(send(method, { ref, ...params, snapshot: 'diff' }, ms))
  during = null
  open = []
  mute = false
  return { result, took: Date.now() - start }
}

for (const [what, wait, setOff, options] of [
  ['nothing more', 0, () => show('After')],
  [
    'a request',
    2000,
    () => {
      ask(0, 2000)
      later(2400, () => show('After'))
    },
  ],
  [
    'a request whose answer has had its time by the end of a round',
    1000,
    () => {
      ask(650, 700)
      later(750, () => show('After'))
    },
    { held: 1000 },
  ],
  [
    "a request answered after a round's frame, and drawn in the next",
    1800,
    () => {
      ask(850, 900)
      later(900, () => frames.push(() => show('After')))
    },
    { held: 1000 },
  ],
  [
    'a request answered only just before the end of a round',
    2100,
    () => {
      ask(700, 900)
      ask(1700, 1750)
      later(2100, () => show('After'))
    },
  ],
  [
    'a request, among more others than the history keeps',
    2000,
    () => {
      ask(0, 2000)
      for (let i = 0; i < 600; i++)
        later(10, () => traffic('onBeforeRequest', 'image', { requestId: `image${i}` }))
      later(2400, () => show('After'))
    },
  ],
  [
    'nothing more, while its history is cleared again and again',
    0,
    () => {
      show('After')
      for (let at = 50; at < 3000; at += 100)
        later(at, () => send('network_requests', { tabId: 10, clear: true }))
    },
  ],
  [
    'a request answered less than half a second before the end of a round',
    1240,
    () => {
      ask(500, 590)
      ask(650, 740)
      later(1230, () => show('After'))
    },
  ],
  [
    'a request answered as the watch ends',
    1090,
    () => {
      traffic('onBeforeRequest', 'xmlhttprequest')
      later(490, () => traffic('onErrorOccurred', 'xmlhttprequest', { error: 'NS_ERROR' }))
      later(980, () => show('After'))
    },
  ],
  [
    'a stream',
    3000,
    () => {
      traffic('onBeforeRequest', 'xmlhttprequest')
      traffic('onResponseStarted', 'xmlhttprequest', { statusCode: 200 })
      later(2900, () => show('After'))
    },
  ],
  [
    'a stream that begins late',
    4500,
    () => {
      traffic('onBeforeRequest', 'xmlhttprequest')
      later(4000, () => traffic('onResponseStarted', 'xmlhttprequest', { statusCode: 200 }))
      later(4450, () => show('After'))
    },
  ],
  [
    'a request that takes seven seconds',
    7500,
    () => {
      ask(0, 7000)
      later(7450, () => show('After'))
    },
  ],
  [
    'a page that loads',
    2000,
    () => {
      tabs[0].status = 'loading'
      navigation('onBeforeNavigate')
      later(2000, () => (tabs[0].status = 'complete'))
      later(2400, () => show('After'))
    },
  ],
  [
    'a page that has loaded before the watch ends',
    950,
    () => {
      later(350, () => navigation('onBeforeNavigate'))
      later(450, () => navigation('onCompleted'))
      later(940, () => show('After'))
    },
  ],
  [
    'a page that loads within a round',
    1200,
    () => {
      later(600, () => navigation('onBeforeNavigate'))
      later(700, () => navigation('onCompleted'))
      later(1150, () => show('After'))
    },
  ],
  [
    'a request cleared from the history as soon as it is answered',
    1450,
    () => {
      ask(0, 1010)
      later(1020, () => send('network_requests', { tabId: 10, clear: true }))
      later(1450, () => show('After'))
    },
  ],
  [
    'a request answered and cleared from the history before the watch ends',
    1090,
    () => {
      ask(100, 480)
      later(490, () => send('network_requests', { tabId: 10, clear: true }))
      later(980, () => show('After'))
    },
  ],
  [
    'frames, one with a request and one with its answer',
    1800,
    () =>
      frames.push(() => {
        traffic('onBeforeRequest', 'xmlhttprequest')
        later(100, () => {
          traffic('onCompleted', 'xmlhttprequest', { statusCode: 200 })
          frames.push(() => show('After'))
        })
      }),
  ],
])
  test(`an action's page is shown once what it set off is done: ${what}`, async () => {
    const { result, took } = await act(setOff, options)
    assert.match(result.snapshot, /\+ - button "After".*\n- - button "Before"/)
    assert.ok(took >= wait && took <= wait + 1100, `${took} ms`)
    // Where the tab and the user are is told once, above the page.
    assert.match(result.snapshot, /^The user is on this tab now\.\nTab 10: Tab 10\nURL: /)
    assert.deepEqual(Object.keys(result), ['tabId', 'done', 'verified', 'note', 'observed', 'snapshot'])
    assert.deepEqual(noted(result), [])
  })

test('a page still loading from before an action is not waited for, and its header says so', async () => {
  const { result, took } = await act(() => {
    tabs[0].status = 'loading'
    navigation('onBeforeNavigate', 1) // a frame in it
    show('After')
  })
  tabs[0].status = 'complete'
  assert.deepEqual(noted(result), [loading])
  assert.match(result.snapshot, /\+ - button "After"/)
  assert.ok(took <= 1000, `${took} ms`)
})

test('an action that does not watch the page gives it half a second too', async () => {
  const setOff = () => later(490, () => show('After'))
  // Without a deadline it has a minute.
  const { result, took } = await act(setOff, { method: 'type', step: 'input', text: 'a', ms: null })
  assert.match(result.snapshot, /\+ - button "After"/)
  assert.ok(took >= 500 && took <= 700, `${took} ms`)
  const [left] = AbortSignal.timeout.mock.calls.at(-1).arguments
  assert.ok(left > 59_000 && left <= 60_000, `${left} ms`)
})

test('a minimized window, whose tabs may get no frame for long, is not waited for', async () => {
  windows[0].state = 'minimized'
  const { result, took } = await act(() => frames.push(() => show('Drawn')))
  windows[0].state = 'normal'
  assert.match(result.snapshot, /\nNo changes since the last snapshot /)
  assert.ok(took <= 800, `${took} ms`)
})

test("a background tab's held timers run before its page is shown", async () => {
  // One of them asks the server for what is shown.
  const setOff = () =>
    later(1000, () => {
      traffic('onBeforeRequest', 'xmlhttprequest')
      later(1000, () => traffic('onCompleted', 'xmlhttprequest', { statusCode: 200 }))
      later(1010, () => show('After'))
    })
  const { result, took } = await act(setOff, { held: 1000 })
  assert.match(result.snapshot, /\+ - button "After"/)
  assert.ok(took >= 2000 && took <= 3400, `${took} ms`)
})

const loading = 'The page is still loading.'
const more = 'The page was still loading or waiting for a server, so more may show up.'
const noted = ({ snapshot }) => snapshot.split('\n').filter((line) => [loading, more].includes(line))
test('an action waits some 10 seconds at most for its page, and says if that was not done', async () => {
  const asks = () => traffic('onBeforeRequest', 'xmlhttprequest')
  for (const [note, setOff] of [
    [more, asks],
    [
      more,
      () => {
        ask(0, 10_300)
        later(10_400, asks)
      },
    ],
    [
      loading,
      () => {
        tabs[0].status = 'loading'
        navigation('onBeforeNavigate')
      },
    ],
  ]) {
    const { result, took } = await act(() => (show('Working'), setOff()))
    traffic('onErrorOccurred', 'xmlhttprequest', { error: 'NS_ERROR' })
    tabs[0].status = 'complete'
    assert.deepEqual(noted(result), [note])
    assert.match(result.snapshot, /\+ - button "Working"/)
    assert.ok(took >= 10_000 && took <= 11_500, `${took} ms`)
  }
})

test('a page that keeps asking for more is shown after half of that', async () => {
  let asking = true
  const poll = () => {
    if (!asking) return
    ask(0, 100)
    later(400, poll)
  }
  const { result, took } = await act(() => (show('Polling'), poll()), { held: 1000 })
  asking = false
  assert.match(result.snapshot, /\+ - button "Polling"/)
  assert.deepEqual(noted(result), [more])
  assert.ok(took >= 5000 && took <= 7500, `${took} ms`)
})

test("an action whose page can't be shown keeps its result and says why", async () => {
  for (const [why, setOff, ms] of [
    [/^a dialog is open/, () => (open = [dialog('alert')])],
    [/^the page in tab 10 is waiting for a alert dialog/, () => later(650, () => (open = [dialog('alert')]))],
    [/^the page reader gave a malformed answer$/, () => (page.snapshot = {})],
    [/^the page couldn't be read: no access$/, () => (mute = true)],
    [/^the call had no time left for it$/, () => traffic('onBeforeRequest', 'xmlhttprequest'), 3000],
  ]) {
    const { result, took } = await act(setOff, { ms })
    traffic('onErrorOccurred', 'xmlhttprequest', { error: 'NS_ERROR' })
    assert.match(result.snapshotSkipped, why)
    assert.equal(result.snapshot, undefined)
    assert.match(result.done, /^clicked/)
    assert.equal(result.url, tabs[0].url)
    assert.ok(took <= (ms ?? 1000) + 10, `${took} ms`)
    // The end of its time, some time after its reply, is no error either.
    mock.timers.tick(60_000)
    await tick()
  }
})

test('a call that went around the queue of its tab returns the page from within it', async () => {
  for (const [method, tabId, step, params] of [
    ['handle_dialog', 10, 'answerDialog', { tabId: 10, accept: true }],
    ['open_tab', 30, 'new window', { url, agentsWindow: true }],
  ])
    for (const ms of [undefined, 2000]) {
      show('Before')
      open = method === 'handle_dialog' ? [dialog('alert')] : []
      did = []
      let other
      during = (name) => {
        if (name === step) {
          open = []
          other = send('evaluate', { tabId, expression: '1' })
        }
        if (name === 'execute')
          return new Promise((resolve) => later(3000, resolve)).then(() => {
            did.push('executed')
            show('After')
          })
      }
      const start = Date.now()
      const { result } = await settled(send(method, { ...params, snapshot: 'full' }, ms))
      const took = Date.now() - start
      const { error } = await settled(other)
      await tick()
      during = null
      assert.equal(error, undefined)
      assert.equal(result.tabId, tabId)
      if (ms) {
        assert.equal(result.snapshotSkipped, 'the call had no time left for it')
        assert.ok(took <= ms + 10, `${took} ms`)
        assert.ok(!did.includes('snapshot'), 'nothing is read after that')
      } else {
        assert.match(result.snapshot, /\n\n- button "After"/)
        assert.ok(did.indexOf('rest') > did.indexOf('executed'))
      }
    }
})

test('a page read for a cancelled call, or too late for its call, does not count as shown', async () => {
  for (const [held, ms] of [[cancelLast], [() => new Promise((resolve) => later(1000, resolve)), 1000]]) {
    await act(() => show('Before'))
    show('Unseen')
    during = (name) => name === 'snapshot' && held()
    const { result: unseen } = await settled(send('click', { ref, snapshot: 'diff' }, ms))
    assert.equal(unseen.snapshot, undefined)
    during = null
    await settled(new Promise((resolve) => later(1000, () => resolve(true))))
    const { result } = await settled(send('click', { ref, snapshot: 'diff' }))
    assert.match(result.snapshot, /\+ - button "Unseen".*\n- - button "Before"/)
  }
})

test('turning the bridge off stops a running call too', async () => {
  page.preflight = field
  did = []
  during = (name) => name === 'beforeinput' && browser.action.onClicked.fire()
  send('type', { ref, text: 'a', submit: true })
  for (let i = 0; i < 200; i++) {
    await tick()
    mock.timers.tick(10)
  }
  assert.equal(did.filter(isStep).at(-1), 'beforeinput')
})
