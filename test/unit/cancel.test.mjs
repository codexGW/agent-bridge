import assert from 'node:assert/strict'
import { mock, test } from 'node:test'
import { setImmediate as tick } from 'node:timers/promises'

// The clock moves only in settled(), so waits cost no time and always run alike.
mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() })
mock.method(performance, 'now', () => Date.now())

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
// answer is waited for.
let did = []
let during = null
let open = []
async function answer(name, value) {
  did.push(name)
  await during?.(name)
  return value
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
  port.onMessage.fire({ id, method, params, deadline: Date.now() + ms })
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
    get: async (id) => windows.find((w) => w.id === id),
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
      return { value: await answer(name, page[name] ?? {}) }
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
  ...['unloaded tab', 'windows', 'dialogs', 'frames', 'capture', 'viewport', 'preflight', 'hitCheck'],
  ...['screen', 'readState', 'selectedAre', 'fileState', 'settle', 'settleNow', 'keyCheck', 'hasFocus'],
  ...['focusedId', 'fieldFocused', 'realArm', 'realSeen', 'realDisarm', 'unhover'],
])
const isStep = (name) => !harmless.has(name)
// Each call with all its steps.
const steps = {
  open_tab: [{ url, agentsWindow: true }, 'new window'],
  navigate: [{ tabId: 10, url }, 'navigate'],
  close_tab: [{ tabId: 10 }, 'close'],
  evaluate: [{ tabId: 10, expression: '1' }, 'execute'],
  click: [{ ref, count: 2 }, 'scroll', 'pointerClick', 'pointerClick'],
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
