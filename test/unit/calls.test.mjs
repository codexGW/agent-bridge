import assert from 'node:assert/strict'
import { mock, test } from 'node:test'
import { setImmediate as tick } from 'node:timers/promises'
import { watchedPage } from './watched.mjs'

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

const documents = { 10: 'doc10', 20: 'doc20' } // the page each tab shows
const gone = new Set() // pages in frames, and tabs, that went away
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
const navigation = (name, more) =>
  browser.webNavigation[name].fire({
    ...{ tabId: 10, frameId: 0, documentId: documents[10], url, timeStamp: Date.now() },
    ...more,
  })
const loads = (tabId) =>
  setImmediate(() => {
    for (const name of ['onBeforeNavigate', 'onCommitted', 'onDOMContentLoaded', 'onCompleted'])
      navigation(name, { tabId, documentId: 'new' })
  })

// The page of the tab that is acted on. Its timers take at least a second there while the
// tab isn't selected or its window is minimized, and its frames come every 20 ms, or then,
// once it is warmed up, every second. In a minimized window none do.
let warm = false
function newPage() {
  const page = watchedPage({
    delay: (ms) => Math.max(ms, tabs[0].active && windows[0].state !== 'minimized' ? 0 : 1000),
    alive: () => web === page,
  })
  return page
}
let web = newPage()

const button = (name, id = 5) => ({ role: 'button', d: 0, id, name })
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
  port.onMessage.fire({ id, method, params, ...(ms && { deadline: Date.now() + ms }) })
  return replies.get(id).promise
}
const cancelLast = () => port.onMessage.fire({ type: 'cancel', id: calls })
let drawn = 0
async function settled(reply) {
  let result
  reply.then((r) => (result = r))
  while (!result) {
    await tick()
    mock.timers.tick(10)
    if (windows[0].state === 'minimized' || !(tabs[0].active || warm)) continue
    if (Date.now() < drawn + (tabs[0].active ? 20 : 1000)) continue
    drawn = Date.now()
    web.draw()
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
      if (!Number.isInteger(id) || gone.has(id)) throw Error('Invalid tab ID')
      const tab = tabs.find((tab) => tab.id === id) ?? { ...tabs[0], id, windowId: 3 }
      return tab.discarded ? answer('unloaded tab', tab) : tab
    },
    query: async () => tabs,
    getZoom: async () => 1,
    captureTab: () => answer('capture', 'data:image/jpeg;base64,'),
    async warmup() {
      warm = true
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
    sendMessage: async (id, { op, args }, { documentId }) => {
      if (documentId.startsWith('new') && documentId !== (documents[id] ?? 'new')) throw Error('gone')
      if (gone.has(documentId) || (documentId === 'doc10' && documentId !== documents[10]))
        throw Error('gone')
      const name = args?.name ?? op
      if (mute && ['pulse', 'snapshot'].includes(name)) return { error: 'no access' }
      const pulse = name === 'pulse' && web.pulse(args) // before any step that is sent next
      return { value: (await answer(name, null, { ...args, documentId })) || pulse || (page[name] ?? {}) }
    },
  }),
  webNavigation: api({
    async getAllFrames({ tabId }) {
      if (!Number.isInteger(tabId)) throw Error('Invalid tab ID')
      return answer('frames', [
        { frameId: 0, parentFrameId: -1, documentId: documents[tabId] ?? 'new', url },
        { frameId: 1, parentFrameId: 0, documentId: `frame${tabId}`, url },
      ])
    },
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
let ref // of the button that is acted on
const look = async () =>
  ([, ref] = /"Upload" \[ref=(e\d+)\]/.exec((await settled(send('snapshot', { tabId: 10 }))).result))
await look()

// What only looks, waits or cleans up. Anything else a call asks is a step.
const harmless = new Set([
  ...['unloaded tab', 'windows', 'dialogs', 'frames', 'capture', 'warmup', 'viewport', 'preflight'],
  ...['hitCheck', 'screen', 'readState', 'selectedAre', 'fileState', 'pulse'],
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
// The button that is acted on, and another that tells the states of the page apart.
const show = (name, more = []) => {
  page.snapshot = { records: [button('Upload'), button(name, 6), ...more] }
  web.change()
}
const traffic = (name, type, more) =>
  browser.webRequest[name].fire({
    ...{ requestId: '2', tabId: 10, frameId: 0, type, method: 'GET', url, timeStamp: Date.now() },
    ...more,
  })
const ask = (at, answered, more) => {
  later(at, () => traffic('onBeforeRequest', 'xmlhttprequest', more))
  later(answered, () => traffic('onCompleted', 'xmlhttprequest', { statusCode: 200, ...more }))
}
// The tab goes to another page, whose DOM is parsed, and then all of it loaded.
const leave = () => ((tabs[0].status = 'loading'), navigation('onBeforeNavigate'))
const arrive = (documentId) => {
  documents[10] = documentId
  web = newPage()
  page.snapshot = { records: [root] }
  navigation('onCommitted')
}
const root = { role: 'RootWebArea', d: 0, id: null, name: 'New' }
const parse = () => navigation('onDOMContentLoaded')
const load = () => ((tabs[0].status = 'complete'), navigation('onCompleted'))
// An action that sets this off, asked for the page as it changed since one showing
// "Before": its result, and how long it took. back: its tab isn't selected.
async function act(
  setOff,
  { method = 'click', step = 'pointerClick', back, ms, snapshot = 'diff', ...params } = {},
) {
  page.preflight = field
  tabs[0].active = !back
  web = newPage()
  show('Before')
  await look()
  did = []
  warm = false
  during = (name) => void (name === step && setOff())
  const start = Date.now()
  const { result, error } = await settled(send(method, { ref, ...params, snapshot }, ms))
  const took = Date.now() - start
  assert.equal(error, undefined)
  during = null
  const looks = did.filter((name) => name === 'snapshot').length
  // What is still to come of it does, before the next one.
  mock.timers.tick(12_000)
  open = []
  mute = false
  Object.assign(tabs[0], { active: true, status: 'complete' })
  documents[10] = 'doc10'
  return { result, took, looks }
}
const some = 'Some of the page, such as pictures, is still loading.'
const more = 'The page was still loading or waiting for a server, so more may show up.'
const noted = ({ snapshot }) => snapshot.split('\n').filter((line) => [some, more].includes(line))
const shows = ({ snapshot }) => /- button "(?!Upload|Before)(.*?)"/.exec(snapshot)?.[1]

// What an action sets off, when its page is shown, and what that shows.
for (const [what, at, sees, setOff, options] of [
  ['nothing', 150, undefined, () => {}],
  ['a change', 150, 'After', () => show('After')],
  ['a change a bit later', 270, 'After', () => later(120, () => show('After'))],
  ['a timer that comes to nothing', 500, undefined, () => web.timer(() => {}, 100), { most: 1 }],
  ['a timer that changes the page', 450, 'After', () => web.timer(() => show('After'), 300)],
  ['a timer that comes just in time', 500, 'After', () => web.timer(() => show('After'), 480)],
  [
    'a timer whose request is told of a moment after the page said that its time was over',
    950,
    'After',
    () => {
      const { pulse } = web
      web.timer(() => {}, 0)
      web.pulse = (args) => {
        const s = pulse(args)
        if (s.rested) ((web.pulse = pulse), ask(5, 300), later(300, () => show('After')))
        return s
      }
    },
  ],
  ['a frame that changes the page', 170, 'After', () => web.frame(() => show('After'))],
  [
    'news, with more due from a timer',
    150,
    'Working',
    () => (show('Working'), web.timer(() => show('After'), 300)),
  ],
  [
    "a change of the button's own, with more due from a timer",
    450,
    'After',
    () => {
      page.snapshot = { records: [button('Uploading'), button('Before', 6)] }
      web.change()
      web.timer(() => show('After'), 300)
    },
  ],
  [
    'a change of states, with more due from a timer',
    450,
    'After',
    () => {
      page.snapshot = { records: [button('Upload'), { ...button('Before', 6), states: ['expanded'] }] }
      web.change()
      web.timer(() => show('After'), 300)
    },
  ],
  [
    "a clock's change, with more due from a timer",
    450,
    'After',
    () => {
      show('Before', [{ d: 0, text: '0:35' }])
      web.timer(() => show('After'), 300)
    },
  ],
  [
    'an endless animation, by its style alone, with news after the first look',
    300,
    'After',
    () => {
      const move = () => (web.change({ type: 'attributes', attributeName: 'style' }), web.frame(move))
      move()
      later(170, () => (page.snapshot = { records: [button('Upload'), button('After', 6)] }))
    },
    { most: 4 },
  ],
  [
    'an endless animation that shows nothing new',
    500,
    undefined,
    () => {
      const move = () => (web.change({ type: 'attributes', attributeName: 'style' }), web.frame(move))
      move()
    },
    { most: 4 },
  ],
  ['a request', 2150, 'After', () => (ask(0, 2000), later(2000, () => show('After')))],
  [
    'a request whose answer is worked on for a moment, with news before',
    1450,
    'After',
    () => (show('Working'), ask(0, 1000), later(1000, () => web.timer(() => show('After'), 300))),
  ],
  [
    'requests, one after the other',
    1350,
    'After',
    () => {
      for (const at of [0, 400, 800]) ask(at, at + 300, { requestId: `r${at}` })
      later(1200, () => show('After'))
    },
  ],
  [
    'a request, among more others than the history keeps',
    2150,
    'After',
    () => {
      ask(0, 2000)
      for (let i = 0; i < 600; i++)
        later(10, () => traffic('onBeforeRequest', 'image', { requestId: `image${i}` }))
      later(2000, () => show('After'))
    },
  ],
  [
    'a request whose history is cleared again and again',
    1150,
    'After',
    () => {
      ask(0, 1000)
      for (let at = 50; at < 1100; at += 100)
        later(at, () => send('network_requests', { tabId: 10, clear: true }))
      later(1000, () => show('After'))
    },
  ],
  [
    'a request that fails',
    1150,
    'After',
    () => {
      traffic('onBeforeRequest', 'xmlhttprequest')
      later(1000, () => (traffic('onErrorOccurred', 'xmlhttprequest', { error: 'NS_ERROR' }), show('After')))
    },
  ],
  [
    'a stream, which is given three seconds',
    3150,
    'After',
    () => {
      traffic('onBeforeRequest', 'xmlhttprequest')
      traffic('onResponseStarted', 'xmlhttprequest', { statusCode: 200 })
      later(2800, () => show('After'))
    },
  ],
  [
    'a stream that begins late',
    4150,
    'After',
    () => {
      traffic('onBeforeRequest', 'xmlhttprequest')
      later(4000, () => traffic('onResponseStarted', 'xmlhttprequest', { statusCode: 200 }))
      later(4000, () => show('After'))
    },
  ],
  [
    'a request that takes seven seconds',
    7150,
    'After',
    () => (ask(0, 7000), later(7000, () => show('After'))),
  ],
  // Where timers and frames are held back, news isn't shown before those have come.
  ['nothing, in a background tab', 150, undefined, () => {}, { back: true }],
  ['a change, in a background tab', 150, 'After', () => show('After'), { back: true }],
  [
    'a held timer, with news before',
    1000,
    'After',
    () => (show('Working'), web.timer(() => show('After'), 0)),
    { back: true, frame: true },
  ],
  [
    'a held timer that asks the server',
    3000,
    'After',
    () =>
      web.timer(() => {
        ask(0, 1000)
        later(1000, () => web.timer(() => show('After'), 0))
      }, 0),
    { back: true, frame: true },
  ],
  [
    'a frame, in a background tab',
    1000,
    'After',
    () => web.frame(() => show('After')),
    { back: true, frame: true },
  ],
  // Other pages.
  [
    'a new page',
    550,
    'New',
    () => {
      leave()
      later(300, () => arrive('new1'))
      later(400, () => (show('New'), parse(), load()))
    },
  ],
  [
    'a page from the back/forward cache, which is not parsed again',
    460,
    'New',
    () => {
      leave()
      later(300, () => arrive('back'))
      later(310, () => (show('New'), load()))
    },
  ],
  [
    'a new page whose pictures take long',
    550,
    'New',
    () => {
      leave()
      later(300, () => arrive('new2'))
      later(400, () => (show('New'), parse()))
    },
    { note: some },
  ],
  [
    'a new page that asks its server',
    1110,
    'New',
    () => {
      leave()
      later(300, () => arrive('new3'))
      later(400, () => (show('Loading'), parse()))
      ask(410, 900)
      // A frame's own requests are not waited for.
      ask(420, 5000, { requestId: 'ad', frameId: 7, parentFrameId: 0 })
      later(960, () => show('New')) // after working on the answer
    },
    { note: some },
  ],
  [
    'a new page that is empty at first',
    850,
    'New',
    () => {
      leave()
      later(300, () => arrive('new4'))
      later(400, parse)
      later(700, () => show('New'))
    },
    { note: some },
  ],
  [
    'a new page that never rests',
    900,
    'New',
    () => {
      leave()
      later(300, () => arrive('new5'))
      later(400, () => (show('New'), parse()))
      for (let at = 410; at < 3000; at += 50) later(at, () => web.change())
    },
    { note: some },
  ],
  [
    'a new page whose server is slow',
    3400,
    'New',
    () => {
      leave()
      later(300, () => arrive('new6'))
      later(400, () => (show('New'), parse()))
      ask(350, 9000)
    },
    { note: more },
  ],
  [
    'a page that sends the tab on',
    650,
    'New',
    () => {
      leave()
      later(100, () => arrive('stop'))
      later(120, () => (show('Stop'), parse()))
      later(200, leave)
      later(400, () => arrive('new7'))
      later(500, () => (show('New'), parse(), load()))
    },
  ],
  [
    'a new page as whose document comes in, the tab counts as loaded for a moment',
    700,
    'New',
    () => {
      leave()
      later(300, () => (tabs[0].status = 'complete'))
      later(330, () => (tabs[0].status = 'loading'))
      later(500, () => arrive('new8'))
      later(550, () => (show('New'), parse(), load()))
    },
  ],
  [
    'a download, for which the page stays',
    430,
    undefined,
    () => {
      leave()
      later(300, () => (tabs[0].status = 'complete'))
    },
  ],
])
  test(`an action's page is shown once what it set off is done: ${what}`, async () => {
    const { note, frame, most = 2, ...rest } = options ?? {}
    const { result, took, looks } = await act(setOff, rest)
    assert.equal(shows(result), sees)
    // Reading a page costs it time, so that isn't tried without need.
    assert.ok(looks <= most, `${looks} looks`)
    // The next frame of a tab that isn't selected can take another second.
    assert.ok(took >= at && took <= at + 100 + (frame ? 1000 : 0), `${took} ms`)
    // Where the tab and the user are is told once, above the page.
    assert.match(result.snapshot, /^The user is on .*\nTab 10: Tab 10\nURL: /)
    assert.deepEqual(Object.keys(result), ['tabId', 'done', 'verified', 'note', 'observed', 'snapshot'])
    assert.deepEqual(noted(result), note ? [note] : [])
  })

test('a page still loading from before an action is not waited for, and its header says so', async () => {
  const { result, took } = await act(() => {
    tabs[0].status = 'loading'
    navigation('onBeforeNavigate', { frameId: 1 }) // a frame in it
    show('After')
  })
  assert.deepEqual(noted(result), [some])
  assert.equal(shows(result), 'After')
  assert.ok(took <= 250, `${took} ms`)
})

test('an action that does not watch the page has it followed all the same', async () => {
  for (const [method, step, params] of [
    ['type', 'input', { text: 'a' }],
    ['select_option', 'change', { option: 'one' }],
    ['upload_file', 'setFiles', { paths: ['/a.txt'] }],
    ['evaluate', 'execute', { tabId: 10, expression: '1' }],
    ['navigate', 'navigate', { tabId: 10, url }],
  ])
    for (const [at, setOff] of [
      [150, () => show('After')],
      [450, () => web.timer(() => show('After'), 300)],
    ]) {
      if (method === 'navigate' && at === 150) continue
      // Without a deadline it has a minute.
      const { result, took } = await act(setOff, { method, step, ...params, ms: null })
      const [left] = AbortSignal.timeout.mock.calls.at(-1).arguments
      if (method === 'navigate') {
        assert.equal(result.loaded, true)
        continue
      }
      assert.equal(shows(result), 'After', method)
      assert.ok(took >= at && took <= at + 130, `${method}: ${took} ms`)
      assert.ok(left > 59_000 && left <= 60_000, `${left} ms`)
    }
})

test('an action without a watch that takes long has its page followed from its end', async () => {
  const { result, took } = await act(
    () => {
      const others = during
      during = (name) => (name === 'execute' ? new Promise((resolve) => later(1000, resolve)) : others(name))
      later(1150, () => show('After'))
    },
    { method: 'evaluate', step: 'frames', tabId: 10, expression: '1' },
  )
  assert.equal(shows(result), 'After')
  assert.ok(took >= 1300 && took <= 1400, `${took} ms`)
})

test('a minimized window holds the timers of its selected tab too, and no frame is waited for there', async () => {
  windows[0].state = 'minimized'
  const { result, took } = await act(() => {
    show('Working')
    web.timer(() => show('After'), 0)
    web.frame(() => show('Drawn'))
  })
  windows[0].state = 'normal'
  assert.equal(shows(result), 'After')
  assert.ok(took >= 1000 && took <= 1100, `${took} ms`)
})

test('a page too busy to answer for some seconds is asked again', async () => {
  const work = () => {
    show('Working')
    later(100, () => {
      const over = Date.now() + 5500
      during = (name) =>
        name === 'pulse' && Date.now() < over
          ? new Promise((resolve) => later(over - Date.now(), resolve))
          : undefined
      show('After')
    })
  }
  const { result, took } = await act(work, {
    method: 'evaluate',
    step: 'execute',
    tabId: 10,
    expression: '1',
  })
  assert.equal(shows(result), 'After')
  assert.ok(took >= 5600 && took <= 5800, `${took} ms`)
})

test('an element whose frame goes away leaves the page around it to be waited for', async () => {
  const inside = 'frame10'
  page.preflight = field
  web = newPage()
  const read = (name, args) => {
    if (name !== 'snapshot') return
    if (args.documentId === inside) return { records: [button('Inside')] }
    return { records: [{ role: 'Iframe', d: 0, id: 6, frame: 1 }, button(shown, 7)] }
  }
  let shown = 'Before'
  during = read
  const { result: before } = await settled(send('snapshot', { tabId: 10 }))
  during = (name, args) => {
    if (name === 'pointerClick') {
      navigation('onBeforeNavigate', { frameId: 1 })
      gone.add(inside)
      ask(0, 1000)
      later(1000, () => ((shown = 'After'), web.change()))
    }
    return read(name, args)
  }
  const start = Date.now()
  const [, target] = /"Inside" \[ref=(e\d+)\]/.exec(before)
  const { result } = await settled(send('click', { ref: target, snapshot: 'full' }))
  during = null
  gone.clear()
  assert.equal(result.snapshotSkipped, undefined)
  assert.match(result.snapshot, /"After"/)
  assert.equal(result.observed.navigated, false)
  assert.ok(Date.now() - start >= 1150 && Date.now() - start <= 1300, `${Date.now() - start} ms`)
})

test('an action waits some 10 seconds at most for its page, and says if that was not done', async () => {
  const asks = () => traffic('onBeforeRequest', 'xmlhttprequest')
  for (const setOff of [asks, () => (ask(0, 10_300), later(10_400, asks)), leave]) {
    const { result, took } = await act(() => (show('Working'), setOff()))
    traffic('onErrorOccurred', 'xmlhttprequest', { error: 'NS_ERROR' })
    assert.deepEqual(noted(result), [more])
    assert.equal(shows(result), 'Working')
    assert.ok(took >= 10_000 && took <= 10_200, `${took} ms`)
  }
})

test('a page that keeps asking for more is shown after half of that', async () => {
  let asking = true
  const poll = () => {
    if (!asking) return
    ask(0, 100)
    web.timer(poll, 0)
  }
  const { result, took } = await act(() => (show('Polling'), poll()), { back: true })
  asking = false
  assert.equal(shows(result), 'Polling')
  assert.deepEqual(noted(result), [more])
  assert.ok(took >= 5000 && took <= 7200, `${took} ms`)
})

test("an action whose page can't be shown keeps its result and says why", async () => {
  for (const [why, setOff, ms] of [
    [/^a dialog is open/, () => (open = [dialog('alert')])],
    // The page answers all the same, but its timers stand still.
    [
      /^the page in tab 10 is waiting for a alert dialog/,
      () => {
        show('Working')
        ask(0, 5000)
        later(550, () => (open = [dialog('alert')]))
      },
    ],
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
    // The page isn't asked any more then.
    did = []
    for (let i = 0; i < 20; i++) {
      await tick()
      mock.timers.tick(50)
    }
    assert.ok(!did.includes('pulse') && !did.includes('snapshot'), did.join(' '))
    // The end of its time, some time after its reply, is no error either.
    mock.timers.tick(60_000)
    await tick()
  }
})

test('a page that is still coming in is waited for before it is read, or all of it before a picture', async () => {
  const none = () => {}
  for (const [method, at, what, comes, params] of [
    ['snapshot', 550, 'New', () => (show('New'), parse())],
    ['snapshot', 3400, 'New', () => (show('New'), parse(), ask(0, 9000))],
    ['snapshot', 10_000, 'Old', none], // the page it was is still there
    ['screenshot', 3000, null, () => (parse(), later(2600, load))],
    ['screenshot', 10_000, null, none],
    // A part of a page was seen there before, so it is read as it is.
    ['snapshot', 0, 'Old', none, () => ({ ref })],
  ]) {
    web = newPage()
    show('Old')
    await look()
    did = []
    const start = Date.now()
    leave()
    if (comes !== none) {
      later(300, () => arrive('new20'))
      later(400, comes)
    }
    const { result, error } = await settled(send(method, { tabId: 10, ...params?.() }))
    const took = Date.now() - start
    assert.equal(error, undefined)
    if (what) assert.equal(shows({ snapshot: result }), what)
    assert.ok(took >= at && took <= at + 60, `${took} ms`)
    mock.timers.tick(12_000)
    load()
    documents[10] = 'doc10'
  }
})

test('a page that gives way to another as it is read is read again', async () => {
  let reads = 0
  page.preflight = field
  show('Before')
  await settled(send('snapshot', { tabId: 10 }))
  during = (name) => {
    if (name === 'pointerClick') show('Old')
    if (name !== 'snapshot' || reads++) return
    leave()
    arrive('new9')
    show('New')
    later(50, () => (parse(), load()))
  }
  const { result } = await settled(send('click', { ref, snapshot: 'diff' }))
  during = null
  documents[10] = 'doc10'
  assert.equal(shows(result), 'New')
  assert.equal(result.snapshotSkipped, undefined)
})

test('a page that came in and gave way to an error page before it was read is no loaded one', async () => {
  const address = 'about:neterror?e=connectionFailure&d=Refused'
  const failing = () => {
    leave()
    later(100, () => {
      arrive('error')
      for (const name of ['onCommitted', 'onDOMContentLoaded']) navigation(name, { url: address })
    })
  }
  const params = { method: 'navigate', step: 'navigate', tabId: 10, url }
  const { result } = await act(() => later(50, failing), params)
  assert.equal(result.loaded, false)
  assert.equal(result.error, 'connectionFailure: Refused')
})

test('nothing is looked for over a tab that has closed', async () => {
  did = []
  during = (name) => void (name === 'close' && gone.add(40))
  const { result } = await settled(send('close_tab', { tabId: 40 }))
  during = null
  gone.clear()
  assert.equal(result.gone, true)
  assert.ok(!did.slice(did.indexOf('close')).includes('dialogs'))
})

// ---------- what an action's result says it set off ----------
const quiet = { navigated: false, newTabs: [], closed: false, domChanged: false }
for (const [what, at, sees, setOff, options] of [
  ['nothing', 150, {}, () => {}],
  ['a change', 150, { domChanged: true }, () => show('After')],
  ['a held timer', 1000, { domChanged: true }, () => web.timer(() => show('After'), 0), { back: true }],
  ['a timer that comes to nothing', 500, {}, () => web.timer(() => {}, 0)],
  [
    'changes without end',
    500,
    { domChanged: true },
    () => {
      for (let at = 0; at < 2000; at += 50) later(at, () => web.change())
    },
  ],
  ['an address change in place', 150, { addressChanged: true }, () => navigation('onHistoryStateUpdated')],
  [
    'a #fragment, and a change a moment later',
    350,
    { addressChanged: true, domChanged: true },
    () => {
      later(100, () => navigation('onReferenceFragmentUpdated'))
      later(200, () => show('After'))
    },
  ],
  [
    'a request, and what its answer brings',
    460,
    { domChanged: true },
    () => (ask(0, 300), later(310, () => show('After'))),
  ],
  [
    'what frames and other tabs do meanwhile',
    150,
    {},
    () => {
      navigation('onBeforeNavigate', { frameId: 1 })
      navigation('onBeforeNavigate', { tabId: 20 })
      browser.tabs.onCreated.fire({ id: 40, openerTabId: 20 })
      browser.tabs.onRemoved.fire(21)
    },
  ],
  [
    'a shadow root on an element that was there',
    150,
    { domChanged: true },
    () => {
      const { pulse } = web
      web.pulse = (args) => ({ ...pulse(args), ...(args.end && { newRoot: true }) })
    },
  ],
  [
    'a window, which has half a second to show its page',
    500,
    { newWindowTabs: tabs.map(({ id, url, title }) => ({ tabId: id, url, title })) },
    () => browser.windows.onCreated.fire({ id: 4 }),
    { modifiers: ['Shift'] },
  ],
  [
    'a new page, once it has been parsed',
    400,
    { navigated: true, domChanged: "unknown (the page went away or didn't answer)" },
    () => {
      leave()
      later(300, () => arrive('new10'))
      later(400, parse)
    },
  ],
  [
    'a new page that is there at once',
    40,
    { navigated: true, domChanged: "unknown (the page went away or didn't answer)" },
    () => {
      leave()
      later(20, () => arrive('new11'))
      later(40, parse)
    },
  ],
  ['a new page that takes long', 500, { navigated: true }, () => leave()],
  [
    'a new tab, once its page has been parsed',
    400,
    { newTabs: [{ tabId: 40, url: tabs[0].url, title: 'Tab 10' }] },
    () => {
      browser.tabs.onCreated.fire({ id: 40, openerTabId: 10 })
      later(300, () => navigation('onCommitted', { tabId: 40 }))
      later(400, () => navigation('onDOMContentLoaded', { tabId: 40 }))
    },
  ],
  ['its closing', 0, { closed: true }, () => browser.tabs.onRemoved.fire(10)],
])
  test(`a click tells what it set off as soon as that is over: ${what}`, async () => {
    const { result } = await act(setOff, { ...options, snapshot: null })
    const { watchedMs, ...observed } = result.observed
    assert.deepEqual(observed, { ...quiet, ...sees })
    // The next frame of a tab that isn't selected can take another second.
    const most = at + 60 + (options?.back ? 1000 : 0)
    assert.ok(watchedMs >= at && watchedMs <= most, `${watchedMs} ms`)
  })

test('a dialog that a click opens from a timer is told, though the page still answers', async () => {
  // The page's timers stand still meanwhile, so its own half second doesn't end.
  const stuck = (then) => () => {
    const { pulse } = web
    web.pulse = (args) => ({ ...pulse(args), rested: false })
    web.timer(() => {}, 0)
    then?.()
  }
  const opens = stuck(() => later(150, () => (open = [dialog('confirm')])))
  const { result, took } = await act(opens, { snapshot: null })
  assert.equal(result.dialog.kind, 'confirm')
  assert.ok(took <= 400, `${took} ms`)
  // Nor is it waited for without end if nothing tells why.
  const { result: other } = await act(stuck(), { snapshot: null })
  assert.ok(other.observed.watchedMs >= 3000 && other.observed.watchedMs <= 3100)
  assert.equal(other.observed.domChanged, false)
})

test('a real click where the last one was waits until the two are no double click', async () => {
  const pressed = []
  during = (name) => void (name === 'press' && pressed.push(Date.now()))
  for (const x of [1, 1, 50, 1]) {
    page.hitCheck = { ok: true, x, y: 1 }
    await settled(send('click', { ref, real: true }))
  }
  during = null
  page.hitCheck = { ok: true, x: 1, y: 1 }
  const [same, away, back] = pressed.slice(1).map((at, i) => at - pressed[i])
  assert.ok(same >= 500 && same <= 600, `${same} ms`)
  assert.ok(away < 400 && back < 400, `${away} ms, ${back} ms`)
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
        assert.equal(shows(result), 'After')
        assert.ok(did.lastIndexOf('snapshot') > did.indexOf('executed'))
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
