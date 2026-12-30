import assert from 'node:assert/strict'
import { mock, test } from 'node:test'
import { setImmediate as tick } from 'node:timers/promises'
import { answered, bitwarden, ublock, watchedPage } from './watched.mjs'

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
    count: () => listeners.size,
    fire: (...values) => {
      for (const fn of listeners) fn(...values)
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
let files = [] // the browser's list of downloads
let aimed // the point of its page that a real click is to reach
async function answer(name, value, args) {
  did.push(name)
  if (name === 'realArm') aimed = args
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
const says = (type, more) =>
  browser.runtime.onMessage.fire(
    { type, receiverId: `in ${documents[10]}`, ...more },
    { id: browser.runtime.id, tab: { id: 10 } },
  )
function newPage(others) {
  const hidden = () => !tabs[0].active || windows[0].state === 'minimized'
  const page = watchedPage({
    others,
    delay: (ms) => Math.max(ms, hidden() ? 1000 : 0),
    hidden,
    alive: () => web === page,
    say: says,
  })
  return page
}
let web = newPage()
// Whether uBlock Origin is on, and Bitwarden, if it is in the browser.
let [blocker, vault] = [null, null]

const button = (name, id = 5) => ({ role: 'button', d: 0, id, name })
const page = {
  snapshot: { records: [button('Upload')] },
  viewport: { width: 800, height: 600 },
  hitCheck: { ok: true, x: 1, y: 1, dx: 1, dy: 1 },
  frameAt: { ok: true, x: 11, y: 1, scaleX: 1, scaleY: 1, left: 10, top: 0, width: 90, height: 90, clip: {} },
  screen: { x: 0, y: 0, width: 800, height: 600, ratio: 1 },
  focusedId: 5,
  refocus: true,
  scroll: { which: 'page', by: 540, told: true },
  room: { up: 540, down: 900, left: 0, right: 70 },
  focus: { keys: 0, reached: true },
  typed: { keys: 9, reached: true, matchesSet: true },
  // The element gets the pointer once its hover has been sent again, some way (off) from
  // where it was aimed at.
  off: 0,
  get realSeen() {
    const again = did.indexOf('hover') !== did.lastIndexOf('hover')
    const came = { type: 'pointermove', x: aimed.x + page.off, y: aimed.y + page.off }
    return { events: again ? [came, { type: 'mousemove' }, { type: 'click' }, { type: 'dblclick' }] : [] }
  },
}
const field = { kind: 'text', inputId: 5, selectId: 5, labels: ['One'], chosen: ['one'], current: false }
const asked = {
  sendKey({ key }) {
    if (key === 'F6') page.hasFocus = true
    return `key ${key}`
  },
  pointer: ({ action }) => action,
  typePart: ({ text }) => `keys ${text}`,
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
        : { ok: true, focused: true, closed: true, button: 'OK', dialogs: open, typed: 1, released: 1 }
    const given = await answer(asked[msg.op]?.(msg) ?? msg.op, result, msg)
    port.onMessage.fire({ type: 'answer', id: msg.id, result: given })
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
  management: api({
    async get(id) {
      const all = { 'uBlock0@raymondhill.net': blocker, '{446900e4-71c2-419f-a6a7-df9c091e268b}': vault }
      if (typeof all[id] !== 'boolean') throw Error(`No such addon ${id}`)
      return { enabled: all[id] }
    },
  }),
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
      if (args?.tell) web.tell()
      const value = (await answer(name, null, { ...args, documentId })) || pulse || (page[name] ?? {})
      return { value: answered(value) }
    },
  }),
  webNavigation: api({
    async getAllFrames({ tabId }) {
      if (!Number.isInteger(tabId)) throw Error('Invalid tab ID')
      return answer('frames', [
        { frameId: 0, parentFrameId: -1, documentId: documents[tabId] ?? 'new', url },
        { frameId: 1, parentFrameId: 0, documentId: `frame${tabId}`, url },
        { frameId: 2, parentFrameId: 1, documentId: `inner${tabId}`, url },
        { frameId: 3, parentFrameId: 0, documentId: `closed${tabId}`, url },
      ])
    },
  }),
  userScripts: { execute: () => answer('execute', [{ result: 1 }]) },
  scripting: {
    async executeScript({ target: { documentIds } }) {
      if (documentIds[0].startsWith('closed')) throw Error('Missing host permission')
      return [{ result: { receiverId: `in ${documentIds[0]}` } }]
    },
  },
  webRequest: api(),
  menus: api(),
  downloads: api({ search: async ({ id }) => files.filter((file) => file.id === id) }),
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
  ...['hitCheck', 'frameAt', 'screen', 'readState', 'selectedAre', 'fileState', 'pulse', 'room'],
  ...['keyCheck', 'hasFocus', 'focusedId', 'focusedFrame', 'fieldFocused', 'typed'],
  ...['realArm', 'realSeen', 'realDisarm', 'unhover', 'scrolled'],
])
const isStep = (name) => !harmless.has(name)
// Each call with all its steps.
const steps = {
  open_tab: [{ url, agentsWindow: true }, 'new window'],
  navigate: [{ tabId: 10, url }, 'navigate'],
  close_tab: [{ tabId: 10 }, 'close'],
  evaluate: [{ tabId: 10, expression: '1' }, 'execute'],
  scroll: [{ tabId: 20, to: 'down' }, 'reload', 'scroll'],
  'scroll, to an element': [{ ref }, 'scroll'],
  click: [{ ref, count: 2 }, 'scroll', 'pointerClick', 'pointerClick'],
  'click, then its page': [{ ref, snapshot: 'interactive' }, 'scroll', 'pointerClick', 'snapshot'],
  'click, real': [{ ref, real: true, count: 2 }, 'scroll', 'hover', 'hover', 'pressButton', 'pressButton'],
  hover: [{ ref }, 'scroll', 'hover'],
  'hover, real': [{ ref, real: true }, 'scroll', 'hover', 'hover'],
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
  type_real: [
    { ref, text: 'a', submit: true },
    'keyWindow',
    'key F6',
    'refocus',
    'focus',
    'keys a',
    'key Enter',
  ],
  'type_real, where the focus is': [
    { tabId: 20, text: 'ab' },
    'reload',
    'keyWindow',
    'key F6',
    'refocus',
    'keys ab',
    'keys b',
  ],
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
      if (method === 'click')
        assert.equal(did.includes('unhover'), did.includes('hover'), `cancelled at ${whole[at]} (${at})`)
    }
  })
}

test('a call cancelled behind another in its tab or at the keyboard never starts', async () => {
  for (const [ahead, held, method, params, step] of [
    [['snapshot', { tabId: 10 }], 'snapshot', 'close_tab', { tabId: 10 }, 'close'],
    [['click', { ref, real: true }], 'press', 'press_key', { tabId: 20, key: 'a' }, 'keyCheck'],
    [['press_key', { tabId: 20, key: 'a' }], 'key a', 'hover', { ref, real: true }, 'hover'],
    [['type_real', { ref, text: 'a' }], 'keys a', 'press_key', { tabId: 20, key: 'b' }, 'key b'],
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
  // With bodies: true it goes by this name, which an older add-on doesn't know.
  assert.match(await run('network_bodies', { bodies: true }), /Bodies are kept for this tab from now on/)
  assert.match(await run('network_requests', { bodies: false }), /No bodies are kept/)
})

test('a call whose turn at the keyboard comes after its deadline sends nothing', async () => {
  page.preflight = field
  for (const [method, params, step] of [
    ['press_key', { tabId: 20, key: 'b' }, 'key b'],
    ['click', { ref, real: true }, 'press'],
    ['hover', { ref, real: true }, 'hover'],
    ['type_real', { ref, text: 'b' }, 'keys b'],
  ]) {
    let behind
    did = []
    during = (name) => {
      if (name !== 'key a') return
      behind = send(method, params, 300)
      return new Promise((resolve) => setTimeout(resolve, 500))
    }
    assert.equal((await settled(send('press_key', { tabId: 20, key: 'a' }))).error, undefined)
    during = null
    assert.equal((await settled(behind)).error?.code, 'EXPIRED', method)
    assert.ok(!did.includes(step), method)
    assert.equal(did.filter((name) => name === 'keyWindow').length, 1, method) // for the first
  }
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
// What the page does at once, and again from each timer that it asks for then.
const endless = (does) => (does(), web.timer(() => endless(does), 0))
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
const leave = (to = url) => ((tabs[0].status = 'loading'), navigation('onBeforeNavigate', { url: to }))
const arrive = (documentId) => {
  documents[10] = documentId
  web = newPage()
  page.snapshot = { records: [root] }
  navigation('onCommitted')
}
const root = { role: 'RootWebArea', d: 0, id: null, name: 'New' }
const parse = () => navigation('onDOMContentLoaded')
const load = () => ((tabs[0].status = 'complete'), navigation('onCompleted'))
// A download begins, and ends or goes on.
const begins = (id, more) => {
  const file = { id, url: `${url}${id}.csv`, filename: `/saved/${id}.csv`, state: 'in_progress' }
  files.push({ ...file, bytesReceived: 5, totalBytes: 99, fileSize: -1, error: null, ...more })
  browser.downloads.onCreated.fire(files.at(-1))
}
const ends = (id, current = 'complete', more) => {
  Object.assign(
    files.find((file) => file.id === id),
    { state: current, fileSize: 99, ...more },
  )
  browser.downloads.onChanged.fire({ id, state: { previous: 'in_progress', current } })
}
const saved = (id, more) => ({
  ...{ id, file: `/saved/${id}.csv`, state: 'complete', bytes: 99, url: `${url}${id}.csv` },
  ...more,
})
// An action that sets this off, asked for the page as it changed since one showing
// "Before": its result, and how long it took. back: its tab isn't selected. slow: how
// long the step takes that sets it off. kind: of field. others: what else watches the page
// for changes, with uBlock Origin on, unless told. They are done with it by then, but for
// what it does since the bridge last looked (since), some seconds before (ago). signedIn:
// Bitwarden is on, too.
async function act(setOff, options = {}) {
  const { method = 'click', step = 'pointerClick', snapshot = 'diff', ...more } = options
  const { kind, back, slow, ms, others, on = others ? true : null, signedIn, ...rest } = more
  const { since, ago = 0, ...params } = rest
  page.preflight = { ...field, ...(kind && { kind }) }
  tabs[0].active = !back
  blocker = on
  vault = signedIn ?? null
  browser.management.onEnabled.fire()
  web = newPage(others)
  show('Before')
  await look()
  const pass = () => [1, 2, 3].forEach(() => (mock.timers.tick(1000), web.draw()))
  if (others) (pass(), web.pulse({ blocker, vault }), pass(), mock.timers.tick(ago * 1000), since?.())
  did = []
  warm = false
  during = (name) => {
    if (name !== step) return
    setOff()
    if (slow) return new Promise((resolve) => later(slow, resolve))
  }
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
const more = "The page wasn't done yet, so more may show up."
const noted = ({ snapshot }) => snapshot.split('\n').filter((line) => [some, more].includes(line))
const shows = ({ snapshot }) => /- button "(?!Upload|Before)(.*?)"/.exec(snapshot)?.[1]

// An observer of the page's own that works on what it hears of.
const works = ({ timer }) => [
  () => page.snapshot.records[1]?.name === 'Working' && timer(() => show('After'), 300),
]

const looks = (attributeName) => web.change({ type: 'attributes', attributeName })

// What an action sets off, when its page is shown, and what that shows.
for (const [what, at, sees, setOff, options] of [
  ['nothing', 150, undefined, () => {}],
  ['a change', 150, 'After', () => show('After')],
  ['a change a bit later', 270, 'After', () => later(120, () => show('After'))],
  ['a change of its classes a bit later', 270, undefined, () => later(120, () => looks('class'))],
  ['a timer that comes to nothing', 500, undefined, () => web.timer(() => {}, 100)],
  ['a timer that changes the page', 500, 'After', () => web.timer(() => show('After'), 300)],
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
  ['a frame that changes the page', 500, 'After', () => web.frame(() => show('After'))],
  ['a change, with more due', 500, 'After', () => (show('Working'), web.timer(() => show('After'), 300))],
  // The longer one comes after its page's own half second.
  [
    'timers one after the other',
    500,
    'After',
    () => web.timer(() => (show('After'), web.timer(() => show('Late'), 400)), 300),
  ],
  [
    'an endless animation, by its style alone, and that a timer started',
    500,
    'After',
    () => {
      for (let at = 0; at < 2000; at += 20) later(at, () => looks('style'))
      web.timer(() => show('After'), 300)
    },
  ],
  [
    'an endless animation, by its style alone',
    150,
    undefined,
    () => {
      for (let at = 0; at < 2000; at += 20) later(at, () => looks('style'))
    },
  ],
  [
    'changes without end',
    500,
    'After',
    () => {
      for (let at = 0; at < 2000; at += 50) later(at, () => show('After'))
      web.timer(() => {}, 0)
    },
  ],
  ['a request', 2150, 'After', () => (ask(0, 2000), later(2000, () => show('After')))],
  [
    'a request whose answer is worked on for a moment, with a change before',
    1500,
    'After',
    () => (show('Working'), ask(0, 1000), later(1000, () => web.timer(() => show('After'), 300))),
  ],
  // Its half second begins with the answer, not once the click's own is over.
  [
    'a timer, and a request whose answer is worked on for longer than that is waited for',
    800,
    'After',
    () => {
      web.timer(() => {}, 0)
      ask(0, 300)
      later(300, () => web.timer(() => show('After'), 400))
    },
  ],
  // Its timers are long over by then.
  [
    'a timer, and a request whose answer is shown at once',
    1150,
    'After',
    () => (web.timer(() => {}, 0), ask(0, 1000), later(1000, () => show('After'))),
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
  [
    'a request that takes seven seconds, and a timer after it',
    7500,
    'After',
    () => (ask(0, 7000), later(7000, () => web.timer(() => show('After'), 300))),
  ],
  [
    'requests, one after the other, the last of which takes until long after',
    7200,
    'After',
    () => {
      ask(0, 2000)
      ask(2100, 4000, { requestId: '3' })
      ask(4100, 7000, { requestId: '4' })
      later(7050, () => show('After'))
    },
  ],
  ['nothing, in a background tab', 150, undefined, () => {}, { back: true }],
  ['a change, in a background tab', 150, 'After', () => show('After'), { back: true }],
  [
    'a held timer, with news before',
    1000,
    'After',
    () => (show('Working'), web.timer(() => show('After'), 0)),
    { back: true },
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
    { back: true },
  ],
  ['a frame, in a background tab', 1000, 'After', () => web.frame(() => show('After')), { back: true }],
  // Each step takes a second there.
  [
    'two frames, one after the other, in a background tab',
    2050,
    'After',
    () => web.frame(() => (show('Working'), web.frame(() => show('After')))),
    { back: true },
  ],
  [
    'the first answer, long after two such steps',
    8000,
    'After',
    () =>
      web.frame(() => {
        show('Working')
        web.frame(() => {
          show('Asking')
          ask(0, 5000)
          later(5000, () => web.timer(() => show('After'), 0))
        })
      }),
    { back: true },
  ],
  // If the first shows nothing, that another one follows can be told only of an answer.
  [
    'two frames, of which the first changes nothing, in a background tab',
    1000,
    undefined,
    () => web.frame(() => web.frame(() => show('After'))),
    { back: true },
  ],
  [
    'an early answer that is worked on in two timers, of which the first changes nothing',
    2150,
    'After',
    () => {
      web.timer(() => {}, 0)
      ask(0, 90)
      later(90, () => web.timer(() => web.timer(() => show('After'), 0), 0))
    },
    { back: true },
  ],
  [
    '...also if it comes while the page is still at work on the action',
    2150,
    'After',
    () => {
      ask(0, 20)
      later(20, () => web.timer(() => web.timer(() => show('After'), 0), 0))
    },
    { back: true, slow: 40 },
  ],
  // Its half second ends only after the second frame was asked for, as timers have their own time.
  [
    'an early answer that is worked on in two frames, of which the first changes nothing',
    2150,
    'After',
    () => {
      ask(0, 600)
      later(600, () => web.frame(() => web.frame(() => show('After'))))
    },
    { back: true },
  ],
  // ...that came early. After a later one the page is read once its half second is over.
  [
    'a late answer that is worked on in two timers, of which the first changes nothing',
    2650,
    undefined,
    () => {
      ask(0, 1600)
      later(1600, () => web.timer(() => web.timer(() => show('After'), 0), 0))
    },
    { back: true },
  ],
  // Content that is there but hidden may be shown last.
  [
    'content that is shown in the second step, after its classes changed',
    2050,
    'After',
    () => {
      show('Hidden')
      web.frame(() => (looks('class'), web.frame(() => show('After'))))
    },
    { back: true },
  ],
  // It gets one more second in all, however long it goes on.
  [
    'changes and timers without end, in a background tab',
    2000,
    'After',
    () => endless(() => show('After')),
    { back: true, note: more },
  ],
  [
    'changes and timers without end, and an answer, in a background tab',
    2650,
    'After',
    () => {
      endless(() => show('After'))
      ask(1100, 1600)
    },
    { back: true, note: more },
  ],
  // What uBlock Origin asks for as the page changes isn't waited for. In a background tab it
  // may take a second until it is known to be that.
  ['a change that uBlock Origin looks at', 150, 'After', () => show('After'), { others: ublock }],
  [
    'a change that uBlock Origin looks at, in a background tab',
    150,
    'After',
    () => show('After'),
    { others: ublock, back: true },
  ],
  [
    '...if it may have been waiting already, as nobody looked for a minute',
    1000,
    'After',
    () => show('After'),
    { others: ublock, back: true, ago: 60, since: () => web.timer(() => {}, 0) },
  ],
  [
    '...if it was, and an observer of the page asks for a timer',
    1000,
    'After',
    () => show('Working'),
    {
      others: (page) => [...works(page), ...ublock(page)],
      ...{ back: true, since: () => web.change({ type: 'childList' }) },
    },
  ],
  // What the page asks for as it does so is, even if one of its own observers asks.
  [
    'a change that uBlock Origin looks at, and a timer that the page asks for right then',
    500,
    'After',
    () => {
      show('Working')
      later(1, () => web.timer(() => show('After'), 300))
    },
    { others: ublock },
  ],
  ...[
    ['a change that an observer of its own works on', null, works],
    ['...with uBlock Origin on', true, (page) => [...works(page), ...ublock(page)]],
    ['...with uBlock Origin on, but not in that page', true, works],
    ['...with uBlock Origin turned off', false, works],
  ].map(([what, on, others]) => [what, 500, 'After', () => show('Working'), { on, others }]),
  [
    'a second step that an observer of its own works on, in a background tab with uBlock Origin on',
    2000,
    'After',
    () => web.frame(() => show('Working')),
    { others: works, back: true },
  ],
  // An observer that asks as uBlock Origin's do is the page's own without that.
  ...[null, false].map((on) => [
    `a change that is looked at as by uBlock Origin, which is ${on === null ? 'not there' : 'off'}`,
    500,
    'After',
    () => show('After'),
    { others: ublock, on },
  ]),
  // Nor is what Bitwarden asks for, with or without uBlock Origin.
  ...[true, false].flatMap((back) =>
    [bitwarden, (page) => [...ublock(page), ...bitwarden(page)]].map((others, i) => [
      `a change that Bitwarden is told of${i ? ' with uBlock Origin' : ''}${back ? ', in a background tab' : ''}`,
      150,
      'After',
      () => show('After'),
      { others, on: !!i, signedIn: true, back },
    ]),
  ),
  ...[true, false].map((back) => [
    `a scroll that Bitwarden is told of${back ? ', in a background tab' : ''}`,
    150,
    'After',
    () => (web.scroll(), show('After')),
    { others: bitwarden, on: null, signedIn: true, back },
  ]),
  [
    'a change that Bitwarden is told of, and that an observer of the page works on',
    500,
    'After',
    () => show('Working'),
    { others: (page) => [...works(page), ...bitwarden(page)], on: null, signedIn: true },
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
    { note: some, most: 3 },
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
    'pages that each send the tab on',
    1250,
    'New',
    () => {
      leave()
      for (let i = 0; i < 6; i++) {
        later(200 * i + 100, () => (arrive(`new3${i}`), show(i < 5 ? 'Stop' : 'New'), parse()))
        later(200 * i + 200, i < 5 ? leave : load)
      }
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
    const { note, most = 1, ...rest } = options ?? {}
    const { result, took, looks } = await act(setOff, rest)
    assert.equal(shows(result), sees)
    // Reading a page costs it time, so that isn't tried without need.
    assert.ok(looks <= most, `${looks} looks`)
    assert.ok(took >= at && took <= at + 100, `${took} ms`)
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
      [500, () => web.timer(() => show('After'), 300)],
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

test('an action that takes long has its page followed from its end', async () => {
  const code = { method: 'evaluate', step: 'execute', tabId: 10, expression: '1' }
  for (const [slow, answered, params] of [
    [1000, 0, code],
    [9900, 1000, code],
    [12_000, 0, code],
    // What the end of its last step sets off shows a moment later.
    [300, 400, { method: 'type', step: 'change', text: 'a' }],
  ]) {
    const setOff = () => {
      if (answered) ask(slow + 100, slow + answered)
      later(slow + (answered || 100), () => show('After'))
    }
    const { result, took } = await act(setOff, { ...params, slow })
    assert.equal(shows(result), 'After')
    assert.deepEqual(noted(result), [])
    const at = slow + (answered || 100) + 150
    assert.ok(took >= at && took <= at + 100, `${took} ms`)
  }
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
  for (const params of [
    { method: 'evaluate', step: 'execute', tabId: 10, expression: '1' },
    { method: 'type', step: 'change', text: 'a' },
  ]) {
    const { result, took } = await act(work, params)
    assert.equal(shows(result), 'After')
    assert.ok(took >= 5600 && took <= 5800, `${took} ms`)
  }
  // One that never does is given up after its 10 seconds.
  const hang = () => (during = (name) => (name === 'pulse' ? new Promise(() => {}) : undefined))
  const { result, took } = await act(hang, { method: 'type', step: 'change', text: 'a' })
  assert.match(result.snapshotSkipped, /^the page didn't answer within 5 s/)
  assert.ok(took >= 10_000 && took <= 10_100, `${took} ms`)
})

test("a page that can't be read is read again a moment later", async () => {
  const { result, took } = await act(() => {
    page.snapshot = {}
    later(300, () => show('After'))
  })
  assert.equal(shows(result), 'After')
  assert.ok(took >= 450 && took <= 500, `${took} ms`)
})

test('a page that is closed to add-ons is not asked again and again', async () => {
  const { executeScript } = browser.scripting
  let tries = 0
  browser.scripting.executeScript = async () => (tries++, [])
  const { result } = await act(() => {
    leave()
    later(100, () => (arrive('closed'), parse(), load()))
  })
  browser.scripting.executeScript = executeScript
  assert.match(result.snapshotSkipped, /^Firefox doesn't let add-ons into the page in tab 10/)
  assert.equal(tries, 1)
})

test('what an action in a frame changes in the page around it is seen', async () => {
  const inside = 'frame10'
  page.preflight = field
  web = newPage()
  during = (name, { documentId } = {}) => {
    const records = documentId === inside ? [button('Inside')] : [{ role: 'Iframe', d: 0, id: 6, frame: 1 }]
    if (name === 'snapshot') return { records }
  }
  const { result: before } = await settled(send('snapshot', { tabId: 10 }))
  const [, target] = /"Inside" \[ref=(e\d+)\]/.exec(before)
  during = (name, { documentId, fresh } = {}) => {
    if (name === 'pointerClick') web.change()
    if (name === 'pulse' && documentId === inside) return { changed: false, quiet: 1000, due: false }
    // It is busy as the click comes.
    if (name === 'pulse' && fresh) return new Promise((resolve) => later(100, resolve))
  }
  const { result } = await settled(send('click', { ref: target }))
  during = null
  assert.equal(result.observed.domChanged, true)
  assert.ok(result.observed.watchedMs <= 300, `${result.observed.watchedMs} ms`)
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
  // Its refs went with it.
  assert.equal((await settled(send('click', { ref: target }))).error?.code, 'STALE_REF')
})

test('an action waits some 10 seconds at most for its page, and says if that was not done', async () => {
  const asks = () => traffic('onBeforeRequest', 'xmlhttprequest')
  for (const [setOff, at, ms] of [
    [asks, 10_000],
    [() => (ask(0, 10_300), later(10_400, asks)), 10_000],
    [leave, 10_000],
    // A second of the call's time is kept to read it.
    [asks, 4000, 5000],
  ]) {
    const { result, took } = await act(() => (show('Working'), setOff()), { ms })
    traffic('onErrorOccurred', 'xmlhttprequest', { error: 'NS_ERROR' })
    assert.deepEqual(noted(result), [more])
    assert.equal(shows(result), 'Working')
    assert.ok(took >= at && took <= at + 200, `${took} ms`)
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

test('a page that does not get to its timers is shown after three seconds, and says so', async () => {
  for (const answered of [0, 1000]) {
    const { result, took } = await act(
      () => {
        const { pulse } = web
        web.pulse = (args) => ({ ...pulse(args), due: true, rested: 0 })
        if (answered) ask(0, answered)
        later(answered, () => show('After'))
      },
      { back: true },
    )
    assert.equal(shows(result), 'After')
    assert.deepEqual(noted(result), [more])
    assert.ok(took >= answered + 3000 && took <= answered + 3100, `${took} ms`)
  }
})

test("an action whose page can't be shown keeps its result and says why", async () => {
  const alert = () => (open = [dialog('alert')])
  const waits = () => traffic('onBeforeRequest', 'xmlhttprequest')
  for (const [why, setOff, options, most = 1000] of [
    [/^a dialog is open/, alert, undefined, 130],
    // The page answers all the same, but its timers stand still.
    [/^a dialog is open/, () => (show('Working'), waits(), later(550, alert))],
    [/^a dialog is open/, () => (waits(), later(550, alert)), { method: 'type', step: 'input', text: 'a' }],
    [/^the page reader gave a malformed answer$/, () => (page.snapshot = {})],
    [/^the page couldn't be read: no access$/, () => (mute = true)],
  ]) {
    const { result, took } = await act(setOff, options)
    traffic('onErrorOccurred', 'xmlhttprequest', { error: 'NS_ERROR' })
    assert.match(result.snapshotSkipped, why)
    assert.equal(result.snapshot, undefined)
    assert.match(result.done, /^clicked|^typed/)
    assert.equal(result.url, tabs[0].url)
    // What to do about a dialog is told as ever.
    const { dialog, next } = result
    if (`${why}`.includes('dialog')) assert.match(`${dialog.kind}: ${next}`, /^alert: .* call handle_dialog/)
    else assert.deepEqual([dialog, next], [undefined, undefined])
    assert.ok(took <= most, `${took} ms`)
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
  let busy = 0
  during = (name) =>
    name === 'pulse' && Date.now() < busy
      ? new Promise((resolve) => later(busy - Date.now(), resolve))
      : undefined
  for (const [method, at, what, comes, params, ms] of [
    ['snapshot', 550, 'New', () => (show('New'), parse())],
    ['snapshot', 3400, 'New', () => (show('New'), parse(), ask(0, 9000))],
    ['snapshot', 10_000, 'Old', none], // the page it was is still there
    ['snapshot', 2000, 'Old', none, null, 3000], // a second is kept to read it
    ['snapshot', 5550, 'New', () => (show('New'), parse(), (busy = Date.now() + 5150))],
    ['screenshot', 3000, null, () => (parse(), later(2600, load))],
    ['screenshot', 10_000, null, none],
    ['screenshot', 400, 'dialog', () => (open = [dialog('alert')])],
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
    const { result, error } = await settled(send(method, { tabId: 10, ...params?.() }, ms))
    const took = Date.now() - start
    assert.equal(error?.code, what === 'dialog' ? 'DIALOG_OPEN' : undefined)
    if (what && !error) assert.equal(shows({ snapshot: result }), what)
    assert.ok(took >= at && took <= at + (error ? 300 : 60), `${took} ms`)
    open = []
    mock.timers.tick(12_000)
    load()
    documents[10] = 'doc10'
  }
  during = null
})

test('a page that has long been coming in is not waited for anew', async () => {
  web = newPage()
  show('Old')
  await look()
  leave()
  mock.timers.tick(8000)
  const start = Date.now()
  const { result } = await settled(send('snapshot', { tabId: 10 }))
  const took = Date.now() - start
  assert.deepEqual(noted({ snapshot: result }), [more])
  assert.ok(took >= 2000 && took <= 2050, `${took} ms`)
  load()
})

test('a page that gives way to another as it is read is read again', async () => {
  for (const snapshot of ['diff', 'full']) {
    let reads = 0
    page.preflight = field
    web = newPage()
    show('Before')
    await look()
    during = (name) => {
      if (name === 'pointerClick') show('Old')
      if (name !== 'snapshot' || ++reads > 2) return
      leave()
      arrive(`new9${reads}`)
      show(reads < 2 ? 'Old' : 'New')
      later(50, () => (parse(), load()))
    }
    const { result } = await settled(send('click', { ref, snapshot }))
    during = null
    documents[10] = 'doc10'
    assert.equal(shows(result), 'New')
    assert.equal(result.snapshotSkipped, undefined)
  }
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

test('what a call returns with its page tells of all that came until that was done', async () => {
  const opens = () => browser.tabs.onCreated.fire({ id: 40, openerTabId: 10 })
  // A timer of the page that takes it back, once its server has answered.
  let checked
  const setOff = () => {
    checked = true
    show('Saving')
    ask(0, 2000)
    later(2000, () => web.timer(() => ((checked = false), opens(), show('Refused')), 300))
  }
  const state = { get: () => ({ checked }), configurable: true }
  Object.defineProperty(page, 'readState', state)
  for (const [snapshot, sees] of [
    ['full', [false, 1, 'Refused']],
    [null, [true, 0, undefined]],
  ]) {
    const { result } = await act(setOff, { method: 'set_checked', checked: true, snapshot })
    assert.equal(result.verified, sees[0])
    assert.equal(result.observed.newTabs.length, sees[1])
    if (snapshot) assert.equal(shows(result), sees[2])
  }
  delete page.readState
  // So do the tabs that code opened.
  const params = { method: 'evaluate', step: 'execute', tabId: 10, expression: '1' }
  const { result } = await act(() => (show('Working'), web.timer(opens, 300)), params)
  assert.deepEqual(
    result.newTabs.map((t) => t.tabId),
    [40],
  )
})

test('what setting a value opens or downloads is told with the page', async () => {
  for (const [i, [method, params]] of [
    ['type', { text: 'abc' }],
    ['select_option', { option: 'one' }],
    ['upload_file', { paths: ['/a.txt'] }],
  ].entries()) {
    const id = 80 + i
    const opens = () => (begins(id), browser.tabs.onCreated.fire({ id: 20, openerTabId: 10, windowId: 2 }))
    const { result } = await act(() => (opens(), later(50, () => ends(id))), {
      method,
      step: 'change',
      ...params,
    })
    assert.deepEqual(result.downloads, [saved(id)], method)
    assert.deepEqual(
      result.newTabs.map((tab) => tab.tabId),
      [20],
      method,
    )
  }
})

test('what was set is read back once the page is done, if that is wanted', async () => {
  let set
  const state = {
    get: () => ({
      ...{ matchesSet: set, matched: set, file: true, files: set ? [{ name: 'a.txt', size: 2 }] : [] },
      ...{ editable: true, text: set ? 'a' : 'b', stored: set ? 'a' : 'b' },
    }),
    configurable: true,
  }
  const reads = ['readState', 'selectedAre', 'fileState']
  page.insertText = { applied: true, before: { stored: 'b', start: 0, end: 1 } }
  const takesBack = () => {
    set = true
    web.timer(() => ((set = false), show('Refused')), 300)
  }
  // Another element is there instead, which may hold anything.
  const replaces = () => {
    set = true
    web.timer(() => {
      show('Replaced')
      for (const op of reads) Object.defineProperty(page, op, { value: { stale: true }, configurable: true })
    }, 300)
  }
  // By then there is nothing more to read: it was right, or the page had changed it already.
  const goesOn = () => {
    set = true
    leave()
    later(100, () => (arrive('new50'), show('New'), parse(), load()))
  }
  const changesAndGoesOn = () => (goesOn(), (set = false))
  for (const [method, step, params] of [
    ['type', 'change', { text: 'a' }],
    ['type', 'insertText', { text: 'a', kind: 'editable' }],
    ['select_option', 'change', { option: 'one' }],
    ['upload_file', 'change', { paths: ['/a.txt'] }],
  ])
    for (const [setOff, snapshot, verified, sees] of [
      [takesBack, 'full', false, 'Refused'],
      [replaces, 'full', false, 'Replaced'],
      [takesBack, null, true],
      [goesOn, 'full', true, 'New'],
      [changesAndGoesOn, 'full', false, 'New'],
    ]) {
      for (const op of reads) Object.defineProperty(page, op, state)
      const { result } = await act(setOff, { method, step, ...params, snapshot })
      assert.equal(result.verified, verified, `${method}, ${snapshot}`)
      assert.equal(/^Its element has left the page since/.test(result.note), setOff === replaces, method)
      const once = [goesOn, changesAndGoesOn].includes(setOff)
      assert.equal(/\bThat is how it was right after: /.test(result.note), once, method)
      const why = /^The (page|editor) changed|^The file input doesn't hold exactly/
      assert.equal(why.test(result.note), !verified && setOff !== replaces, method)
      if (snapshot) assert.equal(shows(result), sees)
      // Without its page that isn't read twice.
      const last = did.slice(did.lastIndexOf(step))
      if (!snapshot) assert.equal(last.filter((name) => reads.includes(name)).length, 1)
    }
  // A box whose click has another take its place, or leads to another page.
  for (const [setOff, note] of [
    [replaces, /^Its element has left the page since/],
    [goesOn, /^Whether one click left it checked isn't known: its page went away/],
  ]) {
    for (const op of reads) Object.defineProperty(page, op, state)
    const { result } = await act(setOff, { method: 'set_checked', checked: true, snapshot: 'full' })
    assert.equal(result.verified, false)
    assert.match(result.note, note)
  }
  // Enter may well empty the field, so that is read before.
  for (const op of reads) Object.defineProperty(page, op, state)
  const sent = { method: 'type', step: 'pressEnter', text: 'a', submit: true, snapshot: 'full' }
  set = true
  const { result } = await act(() => ((set = false), show('Sent')), sent)
  assert.deepEqual([result.verified, shows(result)], [true, 'Sent'])
  for (const op of [...reads, 'insertText']) delete page[op]
})

test('an element that the page takes away as it hears of its input is told, with the page', async () => {
  const left = ['readState', 'selectedAre', 'fileState', 'change', 'pressEnter']
  const takesAway = () => {
    for (const op of left) if (op !== did.at(-1)) page[op] = { stale: true }
    show('Taken away')
  }
  page.insertText = { applied: true, before: { stored: '', start: 0, end: 0 } }
  for (const [method, steps, params] of [
    ['type', ['input', 'change'], { text: 'a' }],
    ['type', ['input', 'change'], { text: 'a', submit: true }],
    ['type', ['insertText'], { text: 'a', kind: 'editable', submit: true }],
    ['select_option', ['input', 'change'], { option: 'one' }],
    ['upload_file', ['input', 'change'], { paths: ['/a.txt'] }],
  ])
    for (const step of steps)
      for (const snapshot of ['full', null]) {
        for (const op of left) delete page[op]
        const { result } = await act(takesAway, { method, step, ...params, snapshot })
        assert.equal(result.verified, false, method)
        assert.match(result.note, /^Its element has left the page since/)
        if (snapshot) assert.equal(shows(result), 'Taken away')
        assert.equal(/^no: its element left the page before Enter/.test(result.submitted), !!params.submit)
        assert.ok(!did.includes('pressEnter') && !/Enter/.test(result.done), result.done)
        if (method === 'upload_file')
          assert.ok(result.done.endsWith(step === 'input' ? 'fired input' : 'fired input and change'))
      }
  for (const op of [...left, 'insertText']) delete page[op]
})

test('what was set in a frame that the page then takes out is not verified', async () => {
  const [inside, top] = ['frame10', documents[10]]
  page.preflight = field
  page.readState = { matchesSet: true }
  const frame = (frameId, documentId) => ({ frameId, documentId, url, parentFrameId: frameId - 1 })
  for (const [what, then, verified] of [
    ['takes it out', [frame(0, top)], false],
    ['puts another in its place', [frame(0, top), frame(9, 'frame40')], false],
    // By then there is nothing more to read, and it was right.
    ['has it go on to another page', [frame(0, top), frame(1, 'frame40')], true],
    ['goes on to another page itself', [frame(0, 'new52')], true],
    ['closes', null, true],
  ]) {
    web = newPage()
    let frames = [frame(0, top), frame(1, inside)]
    during = (name, { documentId } = {}) => {
      if (name === 'frames' && !frames) throw Error('Invalid tab ID')
      if (name === 'frames') return frames
      if (name === 'snapshot')
        return {
          records: [
            documentId === top && frames[1]
              ? { role: 'Iframe', d: 0, id: 6, frame: frames[1].frameId }
              : button('Inside'),
          ],
        }
      if (name === 'change') web.timer(() => ((frames = then), gone.add(inside), web.change()), 300)
    }
    const { result: before } = await settled(send('snapshot', { tabId: 10 }))
    const [, target] = /"Inside" \[ref=(e\d+)\]/.exec(before)
    const { result, error } = await settled(send('type', { ref: target, text: 'a', snapshot: 'full' }))
    during = null
    gone.clear()
    assert.equal(error, undefined, what)
    assert.equal(result.verified, verified, what)
    assert.match(
      result.note,
      verified ? /^That is how it was right after: / : /^Its element has left the page/,
    )
  }
  delete page.readState
})

test('a page is done only once all is that the steps before the last set off', async () => {
  for (const [step, params] of [
    ['input', { method: 'type', text: 'a', submit: true }],
    ['hover', { real: true }],
  ]) {
    const { result, took } = await act(
      () => {
        if (did.filter((name) => name === step).length === (params.real ? 2 : 1))
          web.timer(() => show('Found'), 300)
      },
      { step, slow: 100, ...params },
    )
    assert.equal(shows(result), 'Found', step)
    assert.ok(took <= (params.real ? 1200 : 700), `${took} ms`)
    // It was watched from the first of them.
    assert.ok(params.real || result.observed.watchedMs >= took - 50, `${result.observed.watchedMs} ms`)
  }
})

test('what a new page does until it has something to show is told too', async () => {
  const { result } = await act(() => {
    leave()
    later(100, () => (arrive('new51'), parse()))
    later(400, () => (show('New'), navigation('onReferenceFragmentUpdated')))
  })
  assert.equal(shows(result), 'New')
  assert.equal(result.observed.addressChanged, true)
  assert.ok(result.observed.watchedMs >= 400, `${result.observed.watchedMs} ms`)
})

test('the page of a call that did not watch it is waited for from its end', async () => {
  const answered = (then) => (name) => {
    if (name !== 'answerDialog') return
    open = []
    then()
  }
  const answer = () => {
    open = [dialog('alert')]
    return settled(send('handle_dialog', { tabId: 10, accept: true, snapshot: 'full' }))
  }
  // Though a click before had it watched, and it has been calm for long since.
  page.preflight = field
  web = newPage()
  show('Before')
  during = null
  await settled(send('click', { ref }))
  mock.timers.tick(1000)
  during = answered(() => later(100, () => show('After')))
  const { result } = await answer()
  assert.equal(shows(result), 'After')
  // It may well ask something else.
  during = answered(() => {
    ask(0, 1000)
    later(300, () => (open = [dialog('confirm')]))
  })
  const { result: other } = await answer()
  open = []
  during = null
  assert.match(other.snapshotSkipped, /^a dialog is open/)
  assert.deepEqual([other.dialog.kind, other.dialogClosed], ['confirm', true])
  mock.timers.tick(12_000)
  // A new tab's page has its timers, as almost every one does, and those aren't waited for.
  web = newPage()
  show('New')
  web.timer(() => show('Late'), 400)
  during = (name) => name === 'new window' && new Promise((resolve) => later(50, resolve))
  const start = Date.now()
  const { result: opened } = await settled(send('open_tab', { url, agentsWindow: true, snapshot: 'full' }))
  during = null
  assert.equal(shows(opened), 'New')
  assert.ok(Date.now() - start <= 250, `${Date.now() - start} ms`)
})

test('a page that was read before a dialog came over it is shown with that', async () => {
  const { result } = await act(
    () => {
      show('After')
      const last = during
      during = (name) => (name === 'readState' && (open = [dialog('alert')]), last(name))
    },
    { method: 'set_checked', checked: true },
  )
  assert.equal(shows(result), 'After')
  assert.equal(result.dialog.kind, 'alert')
  assert.equal(result.snapshotSkipped, undefined)
})

test('a page is shown after all if the dialog that kept it from being read is gone by then', async () => {
  const { result } = await act(() => {
    show('After')
    open = [dialog('alert')]
    const last = during
    during = (name) => (name === 'dialogs' && (open = []), last(name))
  })
  assert.equal(shows(result), 'After')
  assert.equal(result.dialog, undefined)
})

test('what a key sets off in the frame that has the focus is waited for', async () => {
  page.hasFocus = true
  for (const [what, focused, waited] of [
    ['a frame', { doc10: 1 }, 'frame10'],
    ['a frame in it', { doc10: 1, frame10: 2 }, 'inner10'],
    // The key is sent all the same.
    ['a frame that goes away', { doc10: 1 }],
    ['a frame that is closed to add-ons', { doc10: 3 }],
  ]) {
    const inside = watchedPage()
    web = newPage()
    show('Before')
    during = (name, { documentId, ...args } = {}) => {
      if (name === 'focusedFrame' && !focused[documentId] && !waited) throw Error('gone')
      if (name === 'focusedFrame') return focused[documentId]
      if (name === 'pulse' && documentId === waited) return inside.pulse(args)
      if (name === 'key a') inside.timer(() => (inside.change(), show('After')), 300)
    }
    const { result } = await settled(send('press_key', { tabId: 10, key: 'a', snapshot: 'full' }))
    assert.match(result.done, /^pressed a/, what)
    if (waited) assert.deepEqual([shows(result), result.observed.domChanged], ['After', true], what)
    mock.timers.tick(1000)
  }
  during = null
})

test('a real click is not sent to what came over its element for the pointer', async () => {
  const why = 'something else covers it (a <div>)'
  page.preflight = field
  web = newPage()
  await look()
  // Over it for a while, for good, or until it is aimed at again: then it is elsewhere, or
  // the page asks something.
  for (const then of [120, null, { ok: true, x: 40, y: 1 }, dialog('alert')]) {
    const at = {}
    during = (name, args) => {
      if (name === 'press') Object.assign(at, { pressed: Date.now(), x: args.x })
      if (name !== 'hitCheck' || !(args.point || at.over)) return
      at.over ??= Date.now()
      if (then?.ok && args.point?.x !== 1) return then
      if (then?.id && !args.point) return ((open = [then]), new Promise(() => {}))
      if (typeof then !== 'number' || Date.now() < at.over + then) return { ok: false, why }
    }
    did = []
    const { result, error } = await settled(send('click', { ref, real: true }))
    const took = (at.pressed ?? Date.now()) - at.over
    open = []
    assert.equal(did.includes('press'), !!(then?.ok || then === 120))
    assert.ok(did.includes('unhover'))
    if (!then) {
      assert.equal(error.code, 'NOT_REACHED')
      assert.match(error.message, /as the pointer .* covers it \(a <div>\)\. Nothing was pressed/)
    } else if (then.id) {
      assert.equal(result.dialog.kind, 'alert')
      assert.ok(took <= 200, `${took} ms`)
    } else {
      assert.match(result.done, /press and release .* were sent/)
      assert.equal(at.x, then.x ?? 1)
      assert.ok(took >= (then.ok ? 0 : 120) && took <= 200, `${took} ms`)
    }
  }
  during = null
})

test('a real click is not sent to a control in its element that came up for the pointer', async () => {
  page.preflight = field
  web = newPage()
  await look()
  const { hitCheck } = page
  for (const [what, method, taken, expected] of [
    ['nothing in it takes it', 'click', undefined, null],
    ['something in it does from the start', 'click', 7, 7],
    ['the pointer is only to be there', 'hover', 7, undefined],
  ]) {
    // It is aimed at once more, as something else is there at first, or it has moved.
    const takers = []
    during = (name, { point, taker } = {}) => {
      if (name === 'realSeen' && method === 'hover' && takers.length < 2) return { moved: true, events: [] }
      if (name !== 'hitCheck') return
      takers.push(taker)
      return point && takers.length === 2 ? { ok: false, why: 'something covers it' } : { ...hitCheck, taken }
    }
    const { error } = await settled(send(method, { ref, real: true }))
    during = null
    assert.equal(error, undefined, what)
    const again = method === 'click' ? [expected, expected, expected] : [undefined]
    assert.deepEqual(takers, [undefined, ...again], what)
  }
  const why = 'a <button> in it takes the click now'
  during = (name, { point } = {}) => name === 'hitCheck' && point && { ok: false, why }
  did = []
  const { error } = await settled(send('click', { ref, real: true }))
  during = null
  assert.equal(error.code, 'NOT_REACHED')
  assert.match(error.message, /changed what is there: a <button> in it takes the click now\. Nothing was/)
  assert.ok(!did.includes('press'))
})

test('a real click goes to the point asked for, wherever that is once the pointer is there', async () => {
  page.preflight = field
  web = newPage()
  await look()
  const { hitCheck } = page
  // By the time the pointer comes, the element has moved so far to the right.
  for (const [at, far, x, where] of [
    [[5, 5], 0.6, 1, 'at 5, 5 in it'],
    [[5, 5], 10, 11, 'at 5, 5 in it'],
    [undefined, 0.6, 1, 'at its centre'],
    [undefined, 10, 1, 'at -5, 5 in it'],
  ]) {
    let pressed
    during = (name, args) => {
      if (name === 'press') pressed = args.x
      if (name !== 'hitCheck') return
      const left = did.includes('hover') ? far - 4 : -4
      const dx = args.point ? args.point.x - left : 5
      const words = dx === 5 && !at ? 'at its centre' : `at ${dx}, 5 in it`
      return { ...hitCheck, x: left + dx, dx, dy: 5, where: words }
    }
    did = []
    const { result } = await settled(send(at ? 'click_at' : 'click', { ref, real: true, at }))
    during = null
    assert.equal(pressed, x, `${at}, ${far}`)
    assert.ok(result.done.includes(` ${where} (${x}, 1 on the screen)`), result.done)
  }
  // One that moves away each time is given up.
  let n = 0
  during = (name, { point } = {}) => name === 'hitCheck' && { ...hitCheck, dx: point ? 1 + 2 * ++n : 1 }
  did = []
  const { error } = await settled(send('click_at', { ref, real: true, at: [5, 5] }))
  during = null
  assert.match(error.message, /changed what is there: it moves away each time\. Nothing was pressed/)
  assert.ok(!did.includes('press'))
})

test('before it presses, a real click lets the page hear that the pointer moved, if that is drawn', async () => {
  page.preflight = field
  web = newPage()
  await look()
  const seen = Object.getOwnPropertyDescriptor(page, 'realSeen')
  for (const [frame, most, covered] of [
    [15, 25],
    [null, 60],
    [null, 60, true], // at first: then it is aimed at anew
  ]) {
    let [came, pressed, checked] = []
    const events = () => [
      came && 'pointerover',
      came && frame && Date.now() >= came + frame && 'pointermove',
      pressed && 'click',
    ]
    const value = () => ({ events: events().flatMap((type) => (type ? [{ type }] : [])) })
    Object.defineProperty(page, 'realSeen', { get: value, configurable: true })
    during = (name, { point } = {}) => {
      if (name === 'hover') came ??= Date.now()
      if (name === 'press') pressed = Date.now()
      if (!covered || name !== 'hitCheck' || !point || checked) return
      ;[came, checked] = [undefined, true]
      return { ok: false, why: 'something covers it' }
    }
    const { error } = await settled(send('click', { ref, real: true }))
    during = null
    assert.equal(error, undefined)
    const took = pressed - came
    assert.ok(took >= (frame ?? 50) && took <= most, `${took} ms`)
  }
  Object.defineProperty(page, 'realSeen', seen)
})

test('a real click in a frame is not sent to what came over the frame, nor to where it was', async () => {
  page.preflight = field
  web = newPage()
  // A button in a frame in a frame.
  const frames = { doc10: 1, frame10: 2 }
  const read = (name, { documentId } = {}) => {
    if (name !== 'snapshot') return
    const frame = frames[documentId]
    return { records: [frame ? { role: 'Iframe', d: 0, id: 6, frame } : button('Inside')] }
  }
  during = read
  const { result: before } = await settled(send('snapshot', { tabId: 10 }))
  const [, inside] = /"Inside" \[ref=(e\d+)\]/.exec(before)
  const { frameAt } = page
  const covered =
    'in the page around its frame, something else covers it \\(a <div>\\)\\. Nothing was pressed'
  for (const around of ['doc10', 'frame10'])
    // Where the page around has the frame some ms after the pointer came over the button in
    // it (null before that), asked for the nth time, and up to where something covers that.
    // Then where the button is pressed, or why not.
    for (const [what, says, sees] of [
      ['nothing', () => ({ left: 10 }), 11],
      ['moves away', (ms) => ({ left: ms === null ? 10 : 30 }), 31],
      ['drifts', (ms, n) => ({ left: 10 + n * 0.3 }), 11],
      // Its pixel is under something else then, though the button isn't, which is at 11.75.
      ['drifts from under it', (ms) => (ms === null ? { left: 10 } : { left: 10.75, over: 11.5 }), 12],
      ['is covered for a moment', (ms) => ({ left: 10, over: ms !== null && ms < 60 ? 50 : 0 }), 11],
      [
        'is covered',
        (ms) => ({ left: 10, over: ms === null ? 0 : 50 }),
        `^e\\d+ .* changed what is there: ${covered}`,
      ],
      ['was covered', () => ({ left: 10, over: 50 }), `^e\\d+ wasn't clicked: ${covered}`],
      [
        'is cut off',
        () => ({ left: 10, clip: { right: 5 } }),
        'that point of it is outside the visible part',
      ],
      [
        'goes',
        (ms) => (ms === null ? { left: 10 } : { stale: true }),
        'is stale: the frame it is in left the page',
      ],
    ]) {
      let since = null
      let n = 0
      let x
      during = (name, args) => {
        if (name === 'press') x = args.x
        if (name !== 'frameAt') return read(name, args)
        if (did.indexOf('hover') !== did.lastIndexOf('hover')) since ??= Date.now()
        const {
          left = 0,
          over = 0,
          ...more
        } = args.documentId === around ? says(since && Date.now() - since, n++) : {}
        const at = args.here ? args.x : left + args.x
        const hit = at < over ? { ok: false, why: 'something else covers it (a <div>)' } : {}
        return { ...frameAt, left, x: at, ...hit, ...more }
      }
      did = []
      const { result, error } = await settled(send('click', { ref: inside, real: true }))
      const label = `its frame in ${around} ${what}`
      assert.equal(x, typeof sees === 'number' ? sees : undefined, label)
      if (x) assert.match(result.done, /press and release .* were sent/, label)
      else assert.match(error.message, RegExp(sees), label)
      assert.equal(did.includes('hover'), !/^(was|is cut)/.test(what), label)
    }
  during = null
})

test('a click in a frame is not sent to what came over the frame by then', async () => {
  page.preflight = field
  web = newPage()
  const frames = { doc10: 1, frame10: 2 } // a button in a frame in a frame
  const read = (name, { documentId } = {}) => {
    if (name !== 'snapshot') return
    const frame = frames[documentId]
    return { records: [frame ? { role: 'Iframe', d: 0, id: 6, frame } : button('Inside')] }
  }
  during = read
  const { result: before } = await settled(send('snapshot', { tabId: 10 }))
  const [, inside] = /"Inside" \[ref=(e\d+)\]/.exec(before)
  const { frameAt } = page
  const found = {
    ok: true,
    x: 7,
    y: 8,
    ratio: 2,
    taken: 9,
    where: 'at its centre',
    point: { x: 7, y: 8, ratio: 2 },
  }
  const why = 'in the page around its frame, something else covers it \\(a <p>\\)'
  const cameOver = `^e\\d+ wasn't clicked: as the pointer came over it, that changed what is there: ${why}\\. Click with force`
  for (const around of ['doc10', 'frame10'])
    // What covers it there comes up at this step, or doesn't.
    for (const [what, step, more, says, steps] of [
      ['nothing does', null, {}, /^clicked e\d+: /, 'scroll hover pointerClick'],
      ['as the pointer comes', 'hover', {}, RegExp(cameOver), 'scroll hover'],
      ['...for a double click', 'hover', { count: 2 }, RegExp(cameOver), 'scroll hover'],
      [
        'at the first click',
        'pointerClick',
        { count: 2 },
        RegExp(`went to e\\d+\\. The second wasn't sent: ${why}$`),
        'scroll hover pointerClick',
      ],
      ['by force', 'hover', { force: true }, /^clicked e\d+: .* \(force\)$/, 'scroll pointerClick'],
      [
        'by force, twice',
        'pointerClick',
        { count: 2, force: true },
        /^double-clicked e\d+: /,
        'scroll pointerClick pointerClick',
      ],
    ]) {
      const label = `${around}, ${what}`
      did = []
      const aimed = []
      during = (name, args) => {
        if (name === 'hover') aimed.push(['hover', args.at, args.press])
        if (name === 'pointerClick') aimed.push(['pointerClick', args.over?.x, args.over?.taken])
        if (name === 'hover' || name === 'pointerClick') return { ...found, dblclick: args.second }
        if (name !== 'frameAt') return read(name, args)
        if (args.documentId === around && did.includes(step))
          return { ...frameAt, ok: false, why: 'something else covers it (a <p>)' }
      }
      const { result, error } = await settled(send('click', { ref: inside, ...more }))
      assert.match(result?.done ?? error.message, says, label)
      assert.equal(did.filter(isStep).join(' '), steps, label)
      if (!more.force)
        assert.deepEqual(
          aimed,
          [
            ['hover', undefined, true],
            ['pointerClick', 7, 9],
          ].slice(0, aimed.length),
          label,
        )
    }
  // One that has moved by the time of the press is aimed at anew, but not for good.
  const refused = 'as the pointer came over it, that changed what is there: it moves away each time'
  for (const [times, says] of [
    [2, /^clicked e\d+: /],
    [20, RegExp(`^e\\d+ wasn't clicked: ${refused}\\. Click with force`)],
  ]) {
    const hovers = []
    during = (name, args) => {
      if (name === 'hover') return (hovers.push(args.over?.taken), found)
      if (name !== 'pointerClick') return read(name, args)
      return hovers.length > times ? found : { refused, again: true }
    }
    const { result, error } = await settled(send('click', { ref: inside }))
    assert.match(result?.done ?? error.message, says)
    assert.deepEqual(hovers, [undefined, 9, 9, 9, 9, 9].slice(0, times + 1))
  }
  // One that leaves its page for that is told so.
  during = (name, args) =>
    name === 'hover' ? { why: 'as the pointer came over it, it left the page', left: true } : read(name, args)
  did = []
  const { error } = await settled(send('click', { ref: inside }))
  during = null
  assert.match(
    error.message,
    /^e\d+ wasn't clicked: as the pointer came over it, it left the page\. Nothing was pressed\. Take a new snapshot\.$/,
  )
  assert.ok(!did.includes('pointerClick'))
})

test('a real click is checked where its pixel is, in its page and in those around its frame', async () => {
  page.preflight = field
  const frames = { doc10: 1, frame10: 2 }
  // A frame in a frame, the inner one drawn smaller, and a ratio that each page has.
  const boxes = {
    doc10: { left: 5, top: 3, scaleX: 1, scaleY: 1 },
    frame10: { left: 10, top: 4, scaleX: 0.5, scaleY: 0.25, ratio: 1.2 },
  }
  const { hitCheck, screen, frameAt } = page
  // Its centre is at 25.15, 17.225 in the tab. With two pixels to one, the nearest is at
  // 25, 17, and with one to two at 26, 18. The browser may have it elsewhere (off) in its
  // page, and the outer frame may move a little (slid) once it is there.
  for (const [ratio, off, slid, pixel, inTab, inFrame, inside] of [
    [2, 0, 0, [50, 34], [25, 17], [20, 14], [20, 40]],
    [0.5, 0, 0, [13, 9], [26, 18], [21, 15], [22, 44]],
    [2, 0.75, 0, [50, 34], [25, 17], [20, 14], [20.75, 40.75]],
    [2, 0.75, 0.25, [50, 34], [25, 17], [19.75, 14], [20.25, 40.75]],
  ]) {
    web = newPage()
    Object.assign(page, { off, screen: { ...screen, ratio } })
    const asked = {}
    let pressed
    during = (name, { documentId, ...args } = {}) => {
      const frame = frames[documentId]
      if (name === 'snapshot')
        return { records: [frame ? { role: 'Iframe', d: 0, id: 6, frame } : button('Inside')] }
      if (name === 'press') pressed = [args.x, args.y]
      if (name === 'hitCheck') {
        const { x, y } = args.point ?? { x: 20.3, y: 40.9 }
        if (args.point) asked.inside = [x, y]
        return { ...hitCheck, x, y, dx: x - 15, dy: y - 35, ratio: 1.6 }
      }
      if (name !== 'frameAt') return
      const { left, top, scaleX, scaleY } = boxes[documentId]
      assert.equal(args.ratio, { frame10: 1.6, doc10: 1.2 }[documentId])
      if (args.here) asked[documentId] = [args.x, args.y]
      const at = args.here ? args : { x: left + args.x * scaleX, y: top + args.y * scaleY }
      const box = { ...boxes[documentId], left: left + (args.here && documentId === 'doc10' ? slid : 0) }
      return { ...frameAt, ...box, x: at.x, y: at.y }
    }
    const { result: before } = await settled(send('snapshot', { tabId: 10 }))
    const [, ref] = /"Inside" \[ref=(e\d+)\]/.exec(before)
    did = []
    const { result } = await settled(send('click_at', { ref, real: true, at: [5.3, 5.9] }))
    during = null
    assert.match(result.done, /press and release .* were sent/)
    assert.deepEqual([pressed, asked], [pixel, { inside, frame10: inFrame, doc10: inTab }])
    const then = did.slice(did.indexOf('scroll'))
    assert.equal(then.filter((name) => name === 'screen').length, 1, 'aimed once')
  }
  Object.assign(page, { off: 0, screen })
})

test('a click goes to the point of its element that was asked for', async () => {
  page.preflight = field
  web = newPage()
  await look()
  const { hitCheck } = page
  page.hitCheck = { ...hitCheck, where: 'at 5, 7.5 in it' }
  for (const [more, steps, done] of [
    [
      {},
      'preflight scroll pointerClick',
      /^clicked e\d+: synthetic .* events at 5, 7\.5 in it, then a click$/,
    ],
    [
      { count: 2 },
      'preflight scroll pointerClick',
      /^double-clicked e\d+: synthetic .* events at 5, 7\.5 in it,/,
    ],
    [
      { method: 'hover' },
      'preflight scroll hover',
      /^put the pointer over e\d+: synthetic .* events at 5, 7\.5 in it$/,
    ],
    [
      { method: 'hover', real: true },
      'preflight scroll',
      /^put the pointer .* sent to its window at 5, 7\.5 in it \(1, 1 on the screen\)/,
    ],
    [{ real: true }, 'preflight scroll', /to e\d+'s window at 5, 7\.5 in it \(1, 1 on the screen\)/],
  ]) {
    const got = []
    during = (name, args = {}) => {
      if (args.at || args.point) got.push([name, args.at])
      if (['pointerClick', 'hover'].includes(name) && args.name)
        return { where: 'at 5, 7.5 in it', point: { x: 1, y: 1 }, dblclick: true }
    }
    const { method = 'click_at', ...params } = more
    const { result } = await settled(send(method, { ref, at: [5, 7.5], ...params }))
    during = null
    assert.match(result.done, done)
    for (const name of steps.split(' '))
      assert.deepEqual(got.find((g) => g[0] === name)?.[1], [5, 7.5], `${name} for ${JSON.stringify(more)}`)
    // It is found on the screen; then the pointer goes to that pixel, wherever that is in
    // the element, and a click there is checked by that.
    if (more.real)
      assert.deepEqual(
        got.filter(([name]) => name === 'hitCheck').map((g) => g[1]),
        more.method ? [[5, 7.5]] : [[5, 7.5], undefined],
      )
  }
  page.hitCheck = hitCheck
  did = []
  for (const at of [[1], [1, 2, 3], ['1', 2], [1, null], [1, Infinity], 5, '1, 2']) {
    const { error } = await settled(send('click_at', { ref, at }))
    assert.deepEqual(
      [error.code, error.message],
      ['INVALID_REQUEST', 'at must be [x, y], in CSS pixels. Nothing was done.'],
    )
  }
  assert.ok(!did.some(isStep))
})

test('a click that would go to something else is refused, and nothing waited for', async () => {
  page.preflight = field
  web = newPage()
  await look()
  const why = 'something else covers it (a <p>)'
  const force = 'Click with force: true clicks it anyway, with the events sent to the element itself.'
  let scrolled = true
  let late // whether that comes only as the pointer gets there
  during = (name, args) =>
    (name === 'pointerClick' && !args.force && { refused: why }) ||
    (name === 'scroll' && { scrolled, why: late ? null : why })
  for (const [method, more, then] of [
    ['click', {}, force],
    ['click', { count: 2 }, force],
    ['set_checked', { checked: true }, force],
    ['click', { real: true }, 'Nothing was sent.'],
  ])
    for (late of more.real ? [false] : [false, true]) {
      did = []
      const start = Date.now()
      const { error } = await settled(send(method, { ref, ...more }))
      assert.equal(
        error.message,
        `${ref} wasn't clicked: ${why}. ${scrolled ? 'It was scrolled into view first. ' : ''}${then}`,
      )
      scrolled = !scrolled
      assert.ok(Date.now() - start <= 50, `${Date.now() - start} ms`)
      assert.deepEqual(did.filter(isStep), late ? ['scroll', 'pointerClick'] : ['scroll'], method)
    }
  const { result } = await settled(send('click', { ref, force: true }))
  assert.match(result.done, /, then a click, all sent to the element itself \(force\)$/)
  during = null
})

// A page hears that it was scrolled only a moment later, as here in so many milliseconds.
test("what a page asks for as it hears that it was scrolled to a click isn't the click's", async () => {
  page.preflight = field
  blocker = vault = null
  for (const [hears, took, { back = false, state = 'normal' } = {}] of [
    [10, 160],
    [10, 160, { back: true }],
    // Its next frame would have come after that, so it is waited for no longer. Nor is it for
    // long where that takes its time, or at all where none comes.
    [100, 540],
    [null, 170],
    [null, 200, { back: true }],
    [null, 150, { state: 'minimized' }],
  ]) {
    tabs[0].active = !back
    windows[0].state = state
    web = newPage()
    await look()
    did = []
    warm = false
    let scrolled = true
    during = (name) => {
      if (name === 'scrolled') return web.scrolled()
      if (name !== 'scroll') return
      if (hears) later(hears, () => (web.timer(() => {}, 100), web.fire('scroll')))
      return { scrolled }
    }
    const name = `${hears} ms, ${back ? 'in the background' : state}`
    for (scrolled of [true, false]) {
      const start = (drawn = Date.now()) // its last frame was just now
      const { error } = await settled(send('click', { ref }))
      assert.equal(error, undefined)
      if (scrolled) about(Date.now() - start, took, 40)
    }
    assert.equal(did.filter((name) => name === 'scrolled').length, 1, name)
    mock.timers.tick(5000)
  }
  during = null
  tabs[0].active = true
  windows[0].state = 'normal'
})

test('what the pointer gets to already is not scrolled, which in a frame is up to those around it', async () => {
  page.preflight = field
  web = newPage()
  const read = (name, { documentId } = {}) => {
    if (name !== 'snapshot') return
    if (documentId === 'inner10') return { records: [button('Inside')] }
    return { records: [{ role: 'Iframe', d: 0, id: 6, frame: documentId === 'doc10' ? 1 : 2 }] }
  }
  during = read
  const { result: before } = await settled(send('snapshot', { tabId: 10 }))
  const [, inside] = /"Inside" \[ref=(e\d+)\]/.exec(before)
  during = null
  await look()
  const { frameAt } = page
  const over = { ...frameAt, ok: false, why: 'something else covers it (a <div>)' }
  for (const [what, target, around, unless] of [
    ['of the page itself', ref, {}, true],
    ['in a frame that is in reach', inside, {}, true],
    ['in a frame that is covered', inside, { frame10: () => over }, false],
    ['in a frame in one that is covered', inside, { doc10: () => over }, false],
    ['in a frame that is cut off', inside, { doc10: () => ({ ...frameAt, clip: { right: 5 } }) }, false],
    [
      'in a frame below what the page shows',
      inside,
      { doc10: () => ({ ...frameAt, y: 700, height: 900 }) },
      false,
    ],
    ['in a frame that is gone', inside, { doc10: () => ({ stale: true }) }, false],
  ])
    for (const [method, more] of [
      ['click', { at: [2, 3] }],
      ['hover', { at: [2, 3] }],
      ['set_checked', { checked: true }],
    ]) {
      let asked // then it is in reach
      const heard = [] // the pages asked whether they heard of that
      during = (name, args) => {
        if (name === 'scroll') return ((asked = [args.unless, args.at]), { scrolled: true })
        if (name === 'scrolled') heard.push(args.documentId)
        return name === 'frameAt' && !asked ? around[args.documentId]?.() : undefined
      }
      did = []
      const { error } = await settled(send(method, { ref: target, ...more }))
      assert.equal(error, undefined, what)
      assert.deepEqual(asked, [unless, more.at], `${method}, ${what}`)
      assert.deepEqual(heard, target === ref ? ['doc10'] : ['inner10', 'doc10'], `${method}, ${what}`)
      // What isn't in a frame costs no more than the step itself.
      if (target === ref) assert.ok(!did.includes('hitCheck') && !did.includes('screen'), method)
    }
  during = null
})

test('the pointer is put over an element by what its page is told, wherever its tab is', async () => {
  const over = (setOff) => act(setOff, { method: 'hover', step: 'hover', back: true })
  page.hover = { where: 'at its centre' }
  let { result } = await over(() => {})
  assert.deepEqual(did.filter(isStep), ['scroll', 'hover', 'snapshot'])
  assert.equal(result.done, `put the pointer over ${ref}: synthetic pointer and mouse events at its centre`)
  assert.equal(result.verified, false)
  assert.equal(
    result.note,
    "The page's scripts are told of it, but its styles (:hover) don't follow it. If something should show, use real: true.",
  )
  assert.equal(result.broughtForward, undefined)
  // What shows only a while later is waited for.
  ;({ result } = await over(() => web.timer(() => show('Menu'), 300)))
  assert.equal(shows(result), 'Menu')
  assert.equal(result.observed.domChanged, true)
  assert.match(result.note, /don't follow it\.$/)
  delete page.hover

  // Refused once it is in view, or as the events are about to be sent, or before anything.
  for (const [at, says, real] of [
    ['scroll', { why: 'something else covers it (a <p>)' }],
    ['scroll', { why: 'something else covers it (a <p>)' }, true],
    ['hover', { refused: 'something else covers it (a <p>)' }],
    ['preflight', { refuse: "it's hidden" }],
  ]) {
    during = (name) => name === at && says
    did = []
    const start = Date.now()
    const { error } = await settled(send('hover', { ref, real }))
    assert.equal(
      error.message,
      says.refuse
        ? `can't put the pointer over ${ref}: it's hidden. Nothing was done.`
        : `the pointer wasn't put over ${ref}: something else covers it (a <p>).`,
    )
    assert.ok(did.at(-1) === at && Date.now() - start <= 30, `${did} ${Date.now() - start} ms`)
  }
  during = null
  for (const real of [false, true]) {
    did = []
    const { error } = await settled(send('hover', { ref, real, at: [1] }))
    assert.equal(error.message, 'at must be [x, y], in CSS pixels. Nothing was done.')
    assert.deepEqual(did.filter(isStep), [])
  }
})

test('a real hover leaves the pointer over its element, which was seen to get it', async () => {
  page.preflight = field
  const { hitCheck } = page
  const label = { ...hitCheck, where: 'on its label', label: 9 }
  for (const [found, words] of [
    [
      { ...hitCheck, where: 'at 5, 7.5 in it' },
      'at 5, 7.5 in it (1, 1 on the screen), which the element was seen to get',
    ],
    [label, 'on its label (1, 1 on the screen), which its label was seen to get'],
  ]) {
    web = newPage()
    page.hitCheck = found
    // It is watched from before the pointer comes, though no page is asked for.
    during = (name) => name === 'hover' && did.filter((s) => s === name).length === 1 && void web.change()
    did = []
    const { result } = await settled(send('hover', { ref, real: true, at: [5, 7.5] }))
    during = null
    assert.equal(
      result.done,
      `put the pointer over ${ref}: X11 motion events, sent to its window ${words}; the pointer itself wasn't moved`,
    )
    assert.equal(result.verified, false)
    assert.equal(result.observed.domChanged, true)
    assert.match(result.note, /^It stays there until .*moves over it\.$/)
    assert.deepEqual(did.filter(isStep), ['scroll', 'hover', 'hover'])
    assert.ok(did.includes('realDisarm') && !did.includes('unhover'))
  }
  page.hitCheck = hitCheck
  web = newPage()
  // What shows for the pointer may well come over the element.
  during = (name, { point } = {}) => name === 'hitCheck' && point && { ok: false, why: 'something covers it' }
  const { result } = await settled(send('hover', { ref, real: true }))
  during = null
  assert.match(
    result.note,
    /moves over it\. What only the page's styles show doesn't change its DOM: a snapshot/,
  )
})

test("a real hover that doesn't get there is undone, and says so", async () => {
  page.preflight = field
  const seen = Object.getOwnPropertyDescriptor(page, 'realSeen')
  const gets = (events) => Object.defineProperty(page, 'realSeen', { value: { events }, configurable: true })
  const { hitCheck } = page
  const { update, query } = browser.tabs
  const not = `the pointer wasn't put over ${ref}: `
  for (const [what, set, says, steps] of [
    [
      'covered as it is looked for on the screen',
      () => (page.hitCheck = { ok: false, why: 'something else covers it (a <p>)' }),
      RegExp(`^${not}something else covers it \\(a <p>\\)\\.$`),
      ['scroll'],
    ],
    [
      'not seen by the browser',
      () => gets([]),
      RegExp(
        `^${not}the browser's window doesn't see it at its point \\(1, 1 on the screen\\).* may be over it\\.$`,
      ),
      ['scroll', 'hover', 'hover', 'hover', 'hover'],
    ],
  ]) {
    web = newPage()
    set()
    did = []
    const { error } = await settled(send('hover', { ref, real: true }))
    assert.match(error.message, says, what)
    assert.deepEqual(did.filter(isStep), steps, what)
    assert.equal(did.includes('unhover'), steps.length > 1, what)
    Object.defineProperty(page, 'realSeen', seen)
    page.hitCheck = hitCheck
  }
  // The tab that was selected before is selected again.
  gets([])
  const selected = []
  tabs[0].active = false
  tabs.push({ ...tabs[0], id: 11, active: true })
  browser.tabs.query = async () => tabs.filter((tab) => tab.windowId === 1 && tab.active)
  browser.tabs.update = async (id) => {
    selected.push(id)
    for (const tab of tabs) if (tab.windowId === 1) tab.active = tab.id === id
    browser.tabs.onActivated.fire({ tabId: id, windowId: 1 })
  }
  const { error } = await settled(send('hover', { ref, real: true }))
  assert.deepEqual(selected, [10, 11])
  assert.match(
    error.message,
    / \(Tab 10 had been made its window's selected tab for that; tab 11, selected before, was selected again\.\)$/,
  )
  // With activate: false (--no-activate) it isn't selected at all.
  selected.length = 0
  const { error: refused } = await settled(send('hover', { ref, real: true, activate: false }))
  assert.deepEqual(selected, [])
  assert.match(
    refused.message,
    /the pointer reaches only that tab; .*--no-activate.* So the pointer was sent nowhere\.$/,
  )
  Object.defineProperty(page, 'realSeen', seen)
  // One that gets there leaves the tab selected, which the result says.
  const { result } = await settled(send('hover', { ref, real: true }))
  assert.deepEqual(selected, [10])
  assert.equal(result.broughtForward, 'it was made the selected tab of its window')
  Object.assign(browser.tabs, { update, query })
  tabs.pop()
  tabs[0].active = true
})

test('a real click on what is under its label is told by what that label gets', async () => {
  page.preflight = field
  web = newPage()
  await look()
  const { hitCheck } = page
  const onLabel = { ...hitCheck, where: 'on its label', label: 9 }
  // The label stays, or gives way to the element as the pointer comes, or comes over it.
  for (const [before, after, armed, words] of [
    [onLabel, onLabel, [9], /window on its label \(1, 1 on the screen\).* once its label was seen to get/],
    [onLabel, hitCheck, [9, 5], /once the element was seen to get/],
    [hitCheck, onLabel, [5, 9], /once its label was seen to get/],
  ]) {
    const got = []
    let hovers = 0
    during = (name, args) => {
      if (name === 'realArm') got.push(args.id)
      if (name === 'hover') hovers++
      if (name === 'hitCheck') return hovers ? after : before
    }
    const { result } = await settled(send('click', { ref, real: true, count: 2 }))
    during = null
    assert.deepEqual(got, armed)
    assert.match(result.done, words)
  }
})

test('a cancelled call waits for its page no longer, nor does the next one on the tab', async () => {
  page.preflight = field
  during = (name) => {
    if (name !== 'pointerClick') return
    traffic('onBeforeRequest', 'xmlhttprequest')
    later(1000, cancelLast)
  }
  const start = Date.now()
  await settled(send('click', { ref, snapshot: 'full' }))
  during = null
  traffic('onErrorOccurred', 'xmlhttprequest', { error: 'NS_ERROR' })
  await settled(send('snapshot', { tabId: 10 }))
  assert.ok(Date.now() - start <= 1050, `${Date.now() - start} ms`)
})

test('a call that is cancelled or out of time does not wait for a page that hangs', async () => {
  page.preflight = field
  for (const [what, op, method, read] of [
    ['as it is followed', 'pulse', 'type', false],
    ['as it is read', 'snapshot', 'type', false],
    ['as what was set is read back', 'readState', 'type', true],
    ['as its state is read', 'readState', 'set_checked', true],
    ['as its last changes are asked for', 'pulse', 'click', true],
  ])
    for (const ms of [undefined, 2000]) {
      web = newPage()
      show('Before')
      let done = false
      let hung = false
      during = (name) => {
        if (name === 'change' || name === 'pointerClick') done = true
        // Whether it has been read by then.
        if (!hung && !(done && name === op && read === did.slice(0, -1).includes('snapshot'))) return
        if (!hung && !ms) later(500, cancelLast)
        hung = true
        // From then on it answers nothing any more.
        if (['pulse', 'snapshot', 'readState'].includes(name)) return new Promise(() => {})
      }
      did = []
      const start = Date.now()
      const params = { ref, text: 'a', checked: true, snapshot: 'full' }
      const { result } = await settled(send(method, params, ms))
      const took = Date.now() - start
      during = null
      assert.ok(took >= 500 && took <= (ms ?? 700) + 20, `${what}: ${took} ms`)
      const skipped = !read && 'the call had no time left for it'
      if (ms) assert.equal(result.snapshotSkipped ?? false, skipped, what)
      else assert.equal(result, undefined)
    }
})

test('the keyboard is free for the next call once a key, real click or hover has been watched', async () => {
  page.hasFocus = true
  for (const [method, params, step] of [
    ['press_key', { tabId: 10, key: 'a' }, 'key a'],
    ['click', { ref, real: true }, 'press'],
    ['hover', { ref, real: true }, 'hover'],
    ['type_real', { ref, text: 'a' }, 'keys a'],
  ]) {
    const at = {}
    let second
    during = (name) => {
      if (at[name] || (name !== step && name !== 'key b')) return
      at[name] = Date.now()
      if (name !== step) return
      second = send('press_key', { tabId: 20, key: 'b' })
      ask(0, 3000)
      // An answer meanwhile has the page waited for longer, but not the keyboard.
      web.timer(() => {}, 0)
      ask(0, 300, { requestId: '3' })
    }
    const { result } = await settled(send(method, { ...params, snapshot: 'full' }))
    assert.ok(Date.now() - at[step] >= 3000)
    assert.match(result.snapshot, /"Upload"/)
    assert.ok(!/keyboard focus \(the key/.test(result.note), result.note)
    await settled(second)
    const waited = at['key b'] - at[step]
    assert.ok(waited >= 500 && waited <= 700, `${method}: ${waited} ms`)
  }
  during = null
})

test('a page that never rests has the keyboard for no longer, whatever is told of its changes', async () => {
  page.hasFocus = true
  blocker = true
  browser.management.onEnabled.fire()
  const own = ({ timer }) => [() => timer(() => {}, 1)]
  for (const others of [own, ublock, (page) => [...own(page), ...ublock(page)]]) {
    web = newPage(others)
    let first, second, next
    during = (name) => {
      if (name === 'key b') next = Date.now()
      if (name !== 'key a') return
      first = Date.now()
      second = send('press_key', { tabId: 20, key: 'b' })
      for (let at = 0; at < 4000; at += 7) later(at, () => web.change())
    }
    await settled(send('press_key', { tabId: 10, key: 'a' }))
    await settled(second)
    assert.ok(next - first >= 500 && next - first <= 700, `${others}: ${next - first} ms`)
    mock.timers.tick(4000)
  }
  during = null
})

test('an answer has only a call that returns the page wait for longer', async () => {
  const setOff = () => {
    web.timer(() => {}, 0)
    ask(0, 300)
    later(300, () => web.timer(() => {}, 0))
  }
  for (const [snapshot, at] of [
    [null, 500],
    ['diff', 800],
  ]) {
    const { took } = await act(setOff, { snapshot })
    assert.ok(took >= at && took <= at + 100, `${snapshot}: ${took} ms`)
  }
})

test('what a new page does is none of what a click changed', async () => {
  const comes = (documentId) => (arrive(documentId), parse())
  for (const [i, setOff] of [
    () => (leave(), later(300, () => comes('new40')), later(400, () => show('New'))),
    // Once the click itself has been watched.
    () => (ask(0, 1000), later(1000, leave), later(1100, () => comes('new41'))),
  ].entries()) {
    const { result } = await act(setOff, { snapshot: 'full' })
    const unknown = "unknown (the page went away or didn't answer)"
    assert.deepEqual([i, result.observed.domChanged], [i, unknown])
  }
})

// What is said of a click whose page left in the middle of it.
const UNTOLD =
  /^asked for a click on e\d+( to make it checked)?; its page went away before it said whether the element got it$/

test('a page that leaves as it is scrolled to what is clicked has been left', async () => {
  for (const [comes, least, most] of [
    [0, 0, 60],
    [300, 300, 350],
    // It has nothing more to do, though its timers go on.
    [1000, 500, 560],
  ]) {
    const comesIn = () => (says('pagehide'), arrive('new54'), parse())
    const goes = () => {
      const old = web
      const goesOn = () => web === old && web.timer(goesOn, 100)
      goesOn()
      leave()
      if (comes) later(comes, comesIn)
      else comesIn()
    }
    const { result, took } = await act(goes, { step: 'scroll', slow: 20, snapshot: null })
    assert.equal(UNTOLD.test(result.done), !comes, result.done)
    assert.equal(result.observed.navigated, true)
    assert.ok(took >= least && took <= most, `${comes}: ${took} ms`)
  }
})

test('a click whose page left before it told of that is said to be asked for, not made', async () => {
  const [events, left] = ['synthetic pointer and mouse events at its centre', 'the page went away during']
  for (const [nth, { method = 'click', ...params }, done] of [
    [1, { method: 'set_checked', checked: true }, UNTOLD],
    [1, { button: 'right' }, / a right-click on e\d+; its page went away before it said whether the element/],
    [
      1,
      { modifiers: ['Shift'], force: true },
      / a click on e\d+ with Shift held \(.*?\); its page went away /,
    ],
    [1, { count: 2 }, `; ${left} the first, before it said how its events went. The second wasn't sent`],
    [
      2,
      { count: 2 },
      `; sent one press and release, and asked for the other, ${events}: the first click went to e…; ${left} the second, before it said how its events went`,
    ],
  ]) {
    documents[10] = 'doc10'
    web = newPage()
    page.preflight = field
    show('Before')
    await look()
    let presses = 0
    during = (name) => {
      if (name !== 'pointerClick') return
      if (++presses < nth) return { where: 'at its centre', point: { x: 1, y: 1 } }
      later(20, () => (leave(), says('pagehide'), arrive('new56'), parse()))
      return new Promise(() => {})
    }
    const { result } = await settled(send(method, { ref, ...params }))
    during = null
    assert.match(result.done, /^asked for a /)
    if (typeof done !== 'string') assert.match(result.done, done)
    else assert.equal(result.done.replaceAll(ref, 'e…'), `asked for a double click on e…${done}`)
    assert.equal(result.observed.navigated, true)
  }
  documents[10] = 'doc10'
})

test('what a scroll sets off in a tab that had to be loaded for it is waited for', async () => {
  web = newPage()
  show('Before')
  tabs[1].discarded = true
  during = (name) => {
    if (name === 'frames') return new Promise((resolve) => later(10, resolve))
    if (name === 'scroll') web.timer(() => show('After'), 400)
  }
  const { result } = await settled(send('scroll', { tabId: 20, to: 'down', snapshot: 'full' }))
  during = null
  assert.match(result.loaded, /was unloaded; it was loaded again/)
  assert.equal(result.observed.navigated, false)
  assert.equal(shows(result), 'After')
})

test('a page that is put away in the middle of a step is asked no longer', async () => {
  for (const [i, persisted, slow, gone] of [
    // Its answer may still be on its way.
    [0, true, 60, false],
    [1, true, 1e6, true],
    [2, false, 1e6, true],
  ]) {
    documents[10] = 'doc10'
    const goes = () => (leave(), says('pagehide', { persisted }), arrive(`new5${i}`), parse())
    const { result, took } = await act(() => later(20, goes), { slow, snapshot: 'full' })
    assert.ok(took < 1000, `${i}: ${took} ms`)
    assert.equal(UNTOLD.test(result.done), gone, result.done)
    assert.equal(result.observed.navigated, true)
    // Its refs hold again once it is back, if it was kept for that.
    documents[10] = 'doc10'
    says('pageshow')
    const { error } = await settled(send('click', { ref }))
    assert.equal(error?.code, persisted ? undefined : 'STALE_REF', `${i}: ${error?.message}`)
  }
  // So is one that two calls ask at once.
  documents[10] = 'doc10'
  web = newPage()
  during = (name, { documentId } = {}) =>
    name === 'snapshot' && documentId === 'doc10' && new Promise(() => {})
  const start = Date.now()
  const both = [1, 2].map(() => send('wait', { tabId: 10, text: ['New'] }))
  later(20, () => (leave(), says('pagehide'), arrive('new53'), now(text('New')), parse()))
  for (const one of both) assert.equal((await settled(one)).result?.verified, true)
  during = null
  assert.ok(Date.now() - start < 1000, `${Date.now() - start} ms`)
  // The refs of one hold too that is back before its answer was given up.
  documents[10] = 'doc10'
  const returns = () => (says('pagehide', { persisted: true }), later(40, () => says('pageshow')))
  const { result, took } = await act(() => later(20, returns), { slow: 1e6, snapshot: null })
  assert.match(result.done, UNTOLD)
  assert.ok(took < 1000, `${took} ms`)
  assert.equal((await settled(send('click', { ref }))).error, undefined)
})

// ---------- wait ----------
const text = (text) => ({ d: 0, text })
// The page as it shows by now, for a snapshot of it.
const now = (...records) => (page.snapshot = { records: [root, ...records] })
// What a wait gives, how long it took and how often the page was read for it. goes: what the
// page does meanwhile, begun once the wait has been sent.
async function waitFor(params, goes = () => {}) {
  did = []
  const start = Date.now()
  const reply = send('wait', { tabId: 10, ...params })
  goes()
  const { result, error } = await settled(reply)
  const looks = did.filter((name) => name === 'snapshot').length
  return { ...result, error, took: Date.now() - start, looks }
}
const about = (took, ms, more = 60) => assert.ok(took >= ms && took <= ms + more, `${took} ms, not ${ms}`)

test('a wait ends as soon as a text shows, and reads the page only as it changes meanwhile', async () => {
  web = newPage()
  now(text('Working'))
  const r = await waitFor({ text: ['Saved', 'Failed'] }, () => {
    later(700, () => web.change())
    later(3500, () => (now(button('Undo'), text('Could not save: it failed.')), web.change()))
  })
  about(r.took, 3500)
  assert.equal(r.done, 'waited 3.5 s until "Saved" or "Failed" showed')
  assert.equal(r.verified, true)
  assert.deepEqual(r.found, ['text: Could not save: it failed.'])
  assert.equal(r.note, undefined)
  // At first, as it changed, and once a second since.
  assert.ok(r.looks <= 6, `${r.looks} looks`)

  const again = await waitFor({ text: ['Undo'] })
  about(again.took, 0)
  assert.equal(again.done, 'didn\'t have to wait: "Undo" shows')
  assert.match(again.found.join(), /^button "Undo" \[ref=e\d+\]$/)
  assert.equal(again.looks, 1)
})

test('a text is found as the page shows it, whatever elements it is in', async () => {
  web = newPage()
  const link = { role: 'link', d: 1, id: 7, name: 'Order 12' }
  const input = { role: 'textbox', d: 0, id: 8, name: 'Search', value: 'red shoes' }
  const icon = { role: 'image', d: 0, id: 9, name: '' }
  now(
    text('Total'),
    text(': 5'),
    text('Status :'),
    icon,
    text('ready'),
    icon,
    text('again'),
    text('items'),
    link,
    text('is on its way'),
    input,
    text(`${'x '.repeat(900)}end`),
  )
  for (const [sought, found] of [
    ['total: 5 STATUS: ready', 'text: Total'],
    ['Ready again', 'text: ready'],
    ['order   12 is\non its way', /^link "Order 12" \[ref=e\d+\]$/],
    ['search red', /^textbox "Search" \[ref=e\d+\] value="red shoes"$/],
    ['x x end', /^text: x x [x ]+… …x [x ]+ end$/],
    ['New', null], // the page's title
    ['totals', null],
    ['12is', null],
  ]) {
    const r = await waitFor({ text: [sought], seconds: 1 })
    assert.equal(r.verified, found !== null, sought)
    if (found)
      assert.match(r.found.join('\n'), found === String(found) ? RegExp(`^${found}$`) : found, sought)
  }
  // Those of the first few places, in the page's order.
  now(...['One', 'Two', 'One', 'One', 'One', 'One', 'Two'].map(text))
  const { found } = await waitFor({ text: ['two', 'one'] })
  assert.deepEqual(
    found,
    ['One', 'Two', 'One', 'One', 'One'].map((t) => `text: ${t}`),
  )
})

test('a wait for a text to go ends once none of them shows', async () => {
  web = newPage()
  now(text('Loading the list'), text('Saving'))
  const r = await waitFor({ text: ['loading', 'saving'], gone: true }, () => {
    later(1500, () => (now(text('Saving')), web.change()))
    later(2500, () => (now(text('A list')), web.change()))
  })
  about(r.took, 2500)
  assert.equal(r.done, 'waited 2.5 s until "loading" and "saving" no longer showed')
  assert.deepEqual([r.verified, r.found, r.note], [true, undefined, undefined])

  // It may be yet to come.
  const none = await waitFor({ text: ['loading'], gone: true })
  assert.equal(none.done, 'didn\'t have to wait: "loading" doesn\'t show')
  assert.match(none.note, /^If it was still to come, /)

  now(text('Loading'))
  // The note is on what is to be gone.
  now({ role: 'Iframe', d: 0, id: 6, frame: 3 }, text('Loading'))
  const there = await waitFor({ text: ['loading'] })
  assert.deepEqual([there.verified, there.note], [true, undefined])

  now(text('Loading'))
  const still = await waitFor({ text: ['saving', 'loading'], gone: true, seconds: 2 })
  about(still.took, 2000)
  assert.equal(still.done, 'waited 2.0 s, and "saving" and "loading" still showed')
  assert.deepEqual([still.verified, still.found], [false, ['text: Loading']])

  // It may be in a frame that can't be read.
  now({ role: 'Iframe', d: 0, id: 6, frame: 3 })
  const partly = await waitFor({ text: ['loading'], gone: true })
  assert.equal(partly.verified, false)
  assert.match(
    partly.note,
    /It may show in what couldn't be read of the page: a frame that couldn't be read\.$/,
  )
})

test('a wait for an element to go ends once it is hidden or has left the page', async () => {
  web = newPage()
  now(button('Upload'))
  await look()
  for (const [what, then, note] of [
    ['left', { stale: true }, `${ref} has left the page.`],
    ['hidden', { hidden: true }],
    ['empty', { records: [] }],
  ]) {
    page.snapshot = { records: [button('Upload')] }
    const r = await waitFor({ tabId: undefined, ref, gone: true }, () =>
      later(600, () => ((page.snapshot = then), web.change())),
    )
    about(r.took, 600)
    assert.equal(r.done, `waited 0.6 s until ${ref} no longer showed`, what)
    assert.deepEqual([r.verified, r.note], [true, note], what)
  }
  now(button('Upload'))
  const still = await waitFor({ ref, gone: true, seconds: 1 })
  assert.equal(still.done, `waited 1.0 s, and ${ref} still showed`)
  // A text can't show in it any more either.
  page.snapshot = { stale: true }
  assert.match((await waitFor({ ref, text: ['Sent'] })).error.message, /is stale/)
  const none = await waitFor({ ref, text: ['Sent'], gone: true })
  assert.deepEqual([none.verified, none.note], [true, `${ref} has left the page.`])
})

test('a wait without a text ends once the page is not as it was last shown', async () => {
  for (const interactive of [false, true]) {
    web = newPage()
    now(button('Upload'), text('One'))
    await settled(send('snapshot', { tabId: 10, interactive }))
    const r = await waitFor({}, () => {
      // Neither the focus nor an element like the one before makes a difference.
      later(300, () => (now({ ...button('Upload', 9), states: ['focused'] }, text('One')), web.change()))
      later(1500, () => (now(button('Upload', 9), text('Two')), web.change()))
    })
    about(r.took, 1500)
    assert.equal(r.done, 'waited 1.5 s until the page changed')
    assert.equal(r.verified, true)
    // It has not been shown since.
    const again = await waitFor({})
    assert.equal(again.done, "didn't have to wait: the page has changed since it was last shown")
    assert.equal(again.looks, 1)
    const { result } = await settled(send('snapshot', { tabId: 10, interactive, diff: true }))
    assert.equal(/\+ - text: Two/.test(result), !interactive)
    await settled(send('snapshot', { tabId: 10, interactive }))
    const still = await waitFor({ seconds: 1 })
    assert.equal(still.done, "waited 1.0 s, and the page didn't change")
    assert.equal(still.verified, false)
  }
})

test('a wait for an element to change takes no notice of the rest of the page', async () => {
  web = newPage()
  const list = (...names) => [
    { role: 'list', d: 0, id: 11, name: 'Chat' },
    ...names.map((n) => ({ d: 1, text: n })),
  ]
  now(...list('Hello'), text('12:00'))
  const { result } = await settled(send('snapshot', { tabId: 10 }))
  const [, chat] = /list "Chat" \[ref=(e\d+)\]/.exec(result)
  const all = page.snapshot.records
  // A snapshot of it alone has only what it holds.
  const only = (...names) => (page.snapshot = { records: list(...names) })
  only('Hello')
  const r = await waitFor({ ref: chat }, () => {
    later(500, () => web.change())
    later(900, () => (only('Hello', 'Hi!'), web.change()))
  })
  about(r.took, 900)
  assert.equal(r.done, `waited 0.9 s until ${chat} changed`)
  // The answer had come before it was waited for.
  assert.match((await waitFor({ ref: chat })).done, /^didn't have to wait: e\d+ has changed since/)
  page.snapshot = { stale: true }
  const left = await waitFor({ ref: chat })
  assert.deepEqual([left.verified, left.note], [true, `${chat} has left the page.`])

  // One that the last snapshot didn't show counts from now on.
  page.snapshot = { records: all }
  await settled(send('snapshot', { tabId: 10 }))
  page.snapshot = { records: [button('Upload')] }
  await settled(send('snapshot', { tabId: 10 }))
  only('Hello')
  assert.equal((await waitFor({ ref: chat, seconds: 1 })).verified, false)
})

test('a wait goes on through other pages, and until they have something to show', async () => {
  web = newPage()
  now(text('Sign in'))
  await settled(send('snapshot', { tabId: 10 }))
  const go =
    (documentId, ...records) =>
    () => {
      later(500, leave)
      later(700, () => (says('pagehide'), arrive(documentId)))
      later(800, parse)
      later(1200, () => (now(...records), web.change(), load()))
    }
  const r = await waitFor({ text: ['Welcome'] }, go('wait1', text('Welcome')))
  about(r.took, 1200)
  assert.equal(r.verified, true)
  const other = await waitFor({}, go('wait2', text('Another')))
  assert.deepEqual([other.verified, other.took < 100], [true, true], 'it is another page already')
  await settled(send('snapshot', { tabId: 10 }))
  const next = await waitFor({}, go('wait3', text('Another')))
  about(next.took, 1200)
  // One just like it is another one too, but not for an element of it.
  await settled(send('snapshot', { tabId: 10 }))
  documents[10] = 'wait3b'
  assert.match((await waitFor({})).done, /^didn't have to wait/)
  now(button('Upload'))
  const { found } = await waitFor({ text: ['upload'] })
  const [, inIt] = /\[ref=(e\d+)\]/.exec(found)
  assert.equal((await waitFor({ ref: inIt, seconds: 1 })).verified, false)
  now(text('Another'))
  const gone = await waitFor({ text: ['another'], gone: true }, go('wait4', text('A third')))
  about(gone.took, 1200)
  // That may well come only once it has been loaded.
  await settled(send('snapshot', { tabId: 10 }))
  const slow = await waitFor({}, () => {
    later(500, leave)
    later(700, () => (says('pagehide'), arrive('wait5'), parse(), load()))
    later(1200, () => (now(text('Drawn')), web.change()))
  })
  about(slow.took, 1200)
})

test('the last that a page shows is gone at once, but for a page that is still coming in', async () => {
  web = newPage()
  now(text('Working'))
  const emptied = () => later(500, () => (now(), web.change()))
  const r = await waitFor({ text: ['working'], gone: true }, emptied)
  about(r.took, 500)
  assert.deepEqual([r.done, r.found], ['waited 0.5 s until "working" no longer showed', undefined])
  about((await waitFor({ text: ['working'], gone: true })).took, 0)
  // Nor does it take longer to be another one than it was last shown.
  now(text('Working'))
  await settled(send('snapshot', { tabId: 10 }))
  about((await waitFor({}, emptied)).took, 500)
  leave()
  const loading = await waitFor({ text: ['working'], gone: true }, () => later(700, load))
  about(loading.took, 700, 1000)
  leave()
  const never = await waitFor({ text: ['working'], gone: true, seconds: 1 })
  assert.deepEqual(
    [never.done, never.verified, never.note],
    [
      'waited 1.0 s, and "working" may still show',
      false,
      'The page is still loading, and shows nothing yet.',
    ],
  )
  const sent = await waitFor({ text: ['sent'], seconds: 1 })
  assert.deepEqual([sent.done, sent.note], ['waited 1.0 s, and "sent" didn\'t show', never.note])
  load()
  // Of an element that is there, it is gone even then.
  now(button('Upload'))
  await look()
  leave()
  about((await waitFor({ ref, text: ['working'], gone: true })).took, 0)
  load()
})

test('what a text was last found in is not told of an element that has left', async () => {
  web = newPage()
  now(button('Upload'))
  await look()
  const r = await waitFor({ ref, text: ['upload'], gone: true }, () =>
    later(400, () => ((page.snapshot = { stale: true }), web.change())),
  )
  about(r.took, 400)
  assert.deepEqual([r.verified, r.note, r.found], [true, `${ref} has left the page.`, undefined])
})

test('of a long text, a wait tells how it begins and what is around what was found', async () => {
  web = newPage()
  const log = `${'one line and another '.repeat(30)}Build: OK in 3 s, ${'and more '.repeat(30)}`
  now({ role: 'textbox', d: 0, id: 8, name: 'Log', value: log })
  const { found } = await waitFor({ text: ['build:ok', 'BUILD: ok'] })
  assert.match(
    found[0],
    /^textbox "Log" \[ref=e\d+\] value="one line .*… ….* another Build: OK in 3 s, and more /,
  )
  assert.ok(found[0].length <= 205, `${found[0].length}`)
  // Where that can't be told, as it is spaced otherwise, it is how it begins.
  const [other] = (await waitFor({ text: ['build:ok'] })).found
  assert.ok(other.startsWith('textbox "Log"') && other.length === 200)
})

test('a wait that returns the page begins to follow it only in its turn', async () => {
  page.preflight = field
  web = newPage()
  now(button('Upload'))
  await look()
  const wait = send('wait', { tabId: 10, text: ['Sending'], snapshot: 'full' })
  await tick()
  during = (name) => {
    if (name !== 'pointerClick') return
    web.timer(() => (now(text('Rejected')), web.change()), 450)
    now(button('Upload'), text('Sending'))
    web.change()
  }
  const { result } = await settled(send('click', { ref }))
  during = null
  about(result.observed.watchedMs, 500)
  const { result: waited } = await settled(wait)
  assert.match(waited.done, /^waited 0\.\d s until "Sending" showed$/)
  assert.match(waited.snapshot, /Rejected/)
})

test('a wait holds up no other call on its tab, but begins in its turn', async () => {
  page.preflight = field
  web = newPage()
  now(button('Upload'))
  await look()
  const wait = send('wait', { text: ['Sent'] }) // on the tab that the user is on
  during = (name) => name === 'pointerClick' && later(900, () => (now(text('Sent')), web.change()))
  mock.timers.tick(100)
  await tick()
  const start = Date.now()
  await settled(send('click', { ref }))
  assert.ok(Date.now() - start < 300, 'the click went ahead')
  const { result } = await settled(wait)
  about(Date.now() - start, 900)
  assert.deepEqual([result.tabId, result.verified], [10, true])

  // One sent after a click sees what that has set off.
  now(button('Upload'))
  await look()
  during = (name) => {
    if (name === 'preflight') return new Promise((resolve) => later(300, () => resolve(field)))
    if (name === 'pointerClick') now(button('Upload'), text('Sent'))
  }
  send('click', { ref })
  await tick()
  assert.match((await settled(send('wait', { tabId: 10, text: ['sent'] }))).result.done, /^didn't have/)
  during = null
})

test('a wait ends with its tab, its call or a dialog over the page', async () => {
  web = newPage()
  now(text('Working'))
  const closed = await waitFor({ tabId: 20, text: ['Sent'] }, () =>
    later(800, () => (gone.add(20), browser.tabs.onRemoved.fire(20))),
  )
  gone.clear()
  about(closed.took, 800)
  assert.equal(closed.done, 'waited 0.8 s, until the tab closed')
  assert.deepEqual([closed.verified, closed.closed], [false, true])

  const cancelled = await waitFor({ text: ['Sent'] }, () => later(300, cancelLast))
  about(cancelled.took, 300)
  assert.ok(cancelled.error)
  did = []
  await settled(send('list_tabs', {}))
  mock.timers.tick(5000)
  await tick()
  assert.ok(!did.includes('snapshot'), 'it reads the page no more')

  const asked = await waitFor({ text: ['Sent'] }, () => later(600, () => (open = [dialog('confirm')])))
  about(asked.took, 600, 300)
  assert.match(asked.done, /^waited 0\.\d s, until a dialog opened that is over the page, or may be$/)
  assert.equal(asked.dialog.kind, 'confirm')
  const before = await waitFor({ text: ['Sent'] })
  open = []
  assert.match(before.done, /^nothing: the page is waiting for a dialog/)
  assert.equal(before.looks, 0)
})

test('a wait looks once more at its end, and in between for what no change tells', async () => {
  web = newPage()
  const input = { role: 'textbox', d: 0, id: 8, name: 'Code' }
  now(input)
  // A script sets the value of a field, say.
  const r = await waitFor({ text: ['1234'] }, () => later(2300, () => now({ ...input, value: '1234' })))
  about(r.took, 2300, 1000)
  assert.equal(r.verified, true)
  now(input)
  const last = await waitFor({ text: ['1234'], seconds: 2 }, () =>
    later(1950, () => now({ ...input, value: '1234' })),
  )
  about(last.took, 2000)
  assert.equal(last.verified, true)
})

test('a page that changes all the time is read less and less often for a wait', async () => {
  web = newPage()
  now(text('Working'))
  const read = []
  during = (name) => void (name === 'snapshot' && read.push(Date.now()))
  let goesOn = true
  const change = () =>
    goesOn && (web.change({ type: 'attributes', attributeName: 'style' }), later(10, change))
  await waitFor({ text: ['Sent'], seconds: 40 }, change)
  goesOn = false
  const within = (from, to) => read.filter((at) => at >= read[0] + from && at < read[0] + to).length
  assert.ok(within(0, 1000) >= 15, `${within(0, 1000)} at first`)
  assert.ok(within(30_000, 31_000) <= 2, `${within(30_000, 31_000)} in the end`)
  // One that takes long to read rests for longer.
  read.length = 0
  goesOn = true
  page.snapshot = { ...page.snapshot, stats: { visited: 9, ms: 90 } }
  await waitFor({ text: ['Sent'], seconds: 5 }, change)
  goesOn = false
  assert.ok(within(0, 5000) <= 12, `${within(0, 5000)} of a large one`)
  // Even one that doesn't change is read now and then.
  for (const [ms, looks] of [
    [1, 16],
    [300, 6],
    [900, 4],
  ]) {
    read.length = 0
    page.snapshot = { ...page.snapshot, stats: { visited: 9, ms } }
    await waitFor({ text: ['Sent'], seconds: 15 })
    assert.equal(read.length, looks, `${ms} ms`)
  }
  during = null
})

test('a page is read for a wait as it was last shown, to compare the two', async () => {
  web = newPage()
  now(button('Upload'))
  const options = []
  for (const params of [{ interactive: true, urls: false }, { interactive: true }, {}]) {
    await settled(send('snapshot', { tabId: 10, ...params }))
    during = (name, args) => void (name === 'snapshot' && options.push([args.fewRefs, args.urls, args.whole]))
    await waitFor({ seconds: 1 })
    during = null
  }
  assert.deepEqual(options, [
    ...Array(2).fill([true, false, undefined]),
    ...Array(2).fill([true, true, undefined]),
    ...Array(2).fill([false, true, undefined]),
  ])
})

test('a wait goes on when the page can not be read for a while, and says so at the end', async () => {
  web = newPage()
  const failing = (reads) => {
    during = (name) => {
      if (name === 'snapshot' && reads-- > 0) throw Error('gone')
    }
  }
  now(text('Sent'))
  failing(2)
  const r = await waitFor({ text: ['Sent'] })
  about(r.took, 500, 100)
  assert.deepEqual([r.verified, r.note], [true, undefined])
  failing(2)
  assert.equal((await waitFor({ text: ['Seen'], seconds: 2 })).note, undefined, 'it could be read at last')
  failing(Infinity)
  const never = await waitFor({ text: ['Sent'], seconds: 2 })
  assert.equal(never.verified, false)
  assert.match(never.note, /^At last, the page couldn't be read: the page went away while it was being read/)
  // It hangs for some seconds.
  let hangs = true
  during = (name) => name === 'snapshot' && hangs && new Promise(() => {})
  const busy = await waitFor({ text: ['Sent'] }, () => later(6000, () => (hangs = false)))
  during = null
  about(busy.took, 10_500)
  assert.equal(busy.verified, true)

  // Too large to be read with few refs: with all of them, as far as that gets.
  const sizes = []
  during = (name, args) => {
    if (name !== 'snapshot') return
    sizes.push([args.fewRefs, args.urls, args.whole, args.tell])
    return { records: [root, text('Sent')], truncated: args.fewRefs && 'stopped at 20000 nodes' }
  }
  assert.equal((await waitFor({ text: ['Sent'] })).verified, true)
  during = null
  assert.deepEqual(
    sizes,
    [true, false].map((few) => [few, false, true, true]),
  )
})

test('a wait gives up on a page closed to add-ons, unless another is coming in', async () => {
  web = newPage()
  now(text('Working'))
  await settled(send('snapshot', { tabId: 10 }))
  documents[10] = 'closed1'
  assert.equal((await waitFor({ text: ['Sent'] })).error.code, 'NO_ACCESS')
  tabs[0].status = 'loading'
  const r = await waitFor({ text: ['Sent'] }, () => {
    later(900, () => (leave(), arrive('wait5')))
    later(1000, () => (now(text('Sent')), parse(), load()))
  })
  about(r.took, 1000, 300)
  assert.equal(r.verified, true)
})

test('a frame that hangs holds up only the first look of a wait', async () => {
  web = newPage()
  now({ role: 'Iframe', d: 0, id: 6, frame: 1 })
  let asked = 0
  during = (name, { documentId } = {}) => {
    if (name === 'snapshot' && documentId === 'frame10') return (asked++, new Promise(() => {}))
  }
  const r = await waitFor({ text: ['Sent'], seconds: 10 }, () =>
    later(7000, () => (now(text('Sent')), web.change())),
  )
  during = null
  about(r.took, 7000)
  assert.deepEqual([r.verified, asked], [true, 1])
})

test('a tab that is not selected is warmed up for a wait, and an unloaded one loaded', async () => {
  web = newPage()
  now(text('Working'))
  tabs[0].active = false
  await waitFor({ text: ['Sent'], seconds: 3 })
  assert.ok(did.filter((name) => name === 'warmup').length >= 3)
  tabs[0].active = true
  await waitFor({ text: ['Sent'], seconds: 3 })
  assert.ok(!did.includes('warmup'))

  tabs[1].discarded = true
  const r = await waitFor({ tabId: 20, text: ['Working'] })
  assert.match(r.loaded, /^Tab 20 was unloaded; it was loaded again/)
  assert.equal(r.verified, true)
})

test('the page after a wait is read once that is calm, whatever it asked for before', async () => {
  web = newPage()
  now(text('Working'))
  await settled(send('snapshot', { tabId: 10 }))
  const sent = () => (now(text('Sent')), web.change())
  const r = await waitFor({ text: ['Sent'], snapshot: 'diff' }, () => {
    // It hears of news through a request that stays open until there is some.
    later(100, () => traffic('onBeforeRequest', 'xmlhttprequest', { requestId: 'poll' }))
    later(1000, sent)
    later(1100, () => (now(text('Sent'), text('Two more')), web.change()))
  })
  traffic('onCompleted', 'xmlhttprequest', { requestId: 'poll', statusCode: 200 })
  about(r.took, 1250)
  assert.match(r.snapshot, /\n\+ - text: Sent\n\+ - text: Two more\n- - text: Working$/)
  assert.deepEqual([r.url, r.user], [undefined, undefined], 'its header has those')

  // A timer it asks for right then may be due.
  const timed = await waitFor({ text: ['Done'], snapshot: 'full' }, () => {
    later(1000, () => (now(text('Done')), web.change()))
    later(1050, () => web.timer(() => (now(text('Done'), text('Three')), web.change()), 300))
  })
  about(timed.took, 1500, 100)
  assert.match(timed.snapshot, /Three/)

  // A new page's own requests are waited for.
  const fresh = await waitFor({ text: ['Hello'], snapshot: 'full' }, () => {
    later(300, leave)
    later(500, () => (says('pagehide'), arrive('wait6')))
    later(600, () => (now(text('Hello')), web.change(), parse(), load()))
    ask(650, 1400)
    later(1420, () => (now(text('Hello'), text('News')), web.change()))
  })
  about(fresh.took, 1570)
  assert.match(fresh.snapshot, /News/)
  const late = await waitFor({ text: ['Nothing'], seconds: 1, snapshot: 'full' })
  assert.equal(late.verified, false)
  assert.match(late.snapshot, /News/)
  // The page may just then be gone.
  let went = false
  during = (name, { fresh } = {}) => {
    if (name !== 'pulse' || !fresh || went) return
    went = true
    throw Error('gone')
  }
  const { snapshot } = await waitFor({ text: ['News'], snapshot: 'full' })
  during = null
  assert.ok(went && /News/.test(snapshot), snapshot)
})

test('a wait leaves time for its last look and the page', async () => {
  web = newPage()
  now(text('Working'))
  const reply = send('wait', { tabId: 10, text: ['Sent'], seconds: 45, snapshot: 'full' }, 20_000)
  const start = Date.now()
  const { result } = await settled(reply)
  about(Date.now() - start, 12_150, 100)
  assert.equal(result.done, 'waited 12.0 s, and "Sent" didn\'t show')
  assert.match(result.snapshot, /Working/)
  // It is 20 seconds unless told otherwise, also for a call without a deadline.
  did = []
  const plain = await settled(send('wait', { tabId: 10, text: ['Sent'] }, 0))
  assert.equal(plain.result.done, 'waited 20.0 s, and "Sent" didn\'t show')
  const looks = did.filter((name) => name === 'dialogs').length
  assert.ok(looks > 20 && looks < 40, `the dialogs were looked at ${looks} times`)
})

test('a wait for nothing is refused', async () => {
  await anew()
  for (const params of [
    ...[{ text: [] }, { text: ['Sent', ' '] }, { text: 'Sent' }, { gone: true }],
    ...[{ text: ['Sent'] }, { ref }, { gone: true }].map((more) => ({ download: true, ...more })),
  ]) {
    const { error, looks } = await waitFor(params)
    assert.equal(error.code, 'INVALID_REQUEST', JSON.stringify(params))
    assert.equal(looks, 0)
  }
})

// ---------- a wait for a download ----------
test('a wait for a download ends as soon as all that the last action began have ended', async () => {
  begins(100) // one from before, which goes on
  const click = async (setOff) => (await act(setOff, { snapshot: null })).result
  assert.equal((await click(() => {})).observed.downloads, undefined)
  const one = await waitFor({ download: true }, () => {
    later(700, () => begins(101))
    later(1900, () => browser.downloads.onChanged.fire({ id: 101, canResume: { current: true } }))
    later(2300, () => ends(101))
  })
  about(one.took, 2300)
  assert.equal(one.done, 'waited 2.3 s until the download ended')
  assert.equal(one.verified, true)
  assert.deepEqual(one.downloads, [saved(101)])
  assert.equal(one.looks, 0, 'the page has nothing to do with it')

  // It may have ended by the time that the wait is sent, and the page been read.
  await look()
  const again = await waitFor({ download: true })
  about(again.took, 0)
  assert.equal(again.done, "didn't have to wait: the download had ended")
  assert.deepEqual(again.downloads, [saved(101)])

  const { observed } = await click(() => (begins(102), later(100, () => begins(103))))
  assert.deepEqual(
    observed.downloads.map(({ id, state }) => [id, state]),
    [
      [102, 'in_progress'],
      [103, 'in_progress'],
    ],
  )
  const refused = await settled(send('click', { ref: 'e1' })) // it did nothing
  assert.equal(refused.error.code, 'STALE_REF')
  const both = await waitFor({ download: true }, () => {
    later(400, () => ends(103))
    later(900, () => ends(102, 'interrupted', { error: 'NETWORK_FAILED' }))
  })
  about(both.took, 900)
  assert.equal(both.done, 'waited 0.9 s until the downloads ended')
  assert.equal(both.verified, false)
  const failed = saved(102, { state: 'interrupted', bytes: 5, total: 99, error: 'NETWORK_FAILED' })
  assert.deepEqual(both.downloads, [failed, saved(103)])
})

test('a wait for a download that does not end or begin says so, and can return the page', async () => {
  await act(() => {}, { snapshot: null })
  const none = await waitFor({ download: true, seconds: 1 })
  about(none.took, 1000)
  assert.equal(none.done, 'waited 1.0 s, and no download began')
  assert.deepEqual([none.verified, none.downloads], [false, undefined])
  begins(110)
  now(button('Exported'))
  const late = await waitFor({ download: true, seconds: 2, snapshot: 'full' })
  about(late.took, 2150, 100)
  assert.equal(late.done, "waited 2.0 s, and the download hadn't ended")
  assert.equal(late.verified, false)
  assert.deepEqual(late.downloads, [saved(110, { state: 'in_progress', bytes: 5, total: 99 })])
  assert.match(late.snapshot, /Exported/)
  files = files.filter(({ id }) => id !== 110)
  browser.downloads.onChanged.fire({ id: 110, state: { current: 'interrupted' } })
  const lost = await waitFor({ download: true })
  assert.deepEqual(
    [lost.verified, lost.downloads],
    [false, [{ id: 110, state: "gone from the browser's list" }]],
  )
})

test('a wait for a download counts those that began as its tab was opened, or else the next', async () => {
  begins(120)
  mock.timers.tick(10)
  during = (name) => void (name === 'new window' && begins(121))
  const { result } = await settled(send('open_tab', { url, agentsWindow: true }))
  during = null
  assert.deepEqual(result.downloads, [saved(121, { state: 'in_progress', bytes: 5, total: 99 })])
  const opened = await waitFor({ tabId: result.tabId, download: true }, () => later(300, () => ends(121)))
  assert.deepEqual(opened.downloads, [saved(121)])
  // Nothing was done in this one, and it stays unloaded.
  tabs[1].discarded = true
  browser.tabs.onRemoved.fire(20)
  const other = await waitFor({ tabId: 20, download: true }, () => {
    later(200, () => ends(120))
    later(500, () => (begins(122), ends(122)))
  })
  tabs[1].discarded = false
  about(other.took, 500)
  assert.deepEqual(other.downloads, [saved(122)])
  assert.ok(!did.includes('reload'))
  // Any call that acts on the tab counts, and one that has ended as it begins does too.
  for (const [i, [method, params]] of [
    ['navigate', { url }],
    ['handle_dialog', { accept: true }],
  ].entries()) {
    mock.timers.tick(10)
    open = method === 'handle_dialog' ? [dialog('confirm')] : []
    during = (name) => void (['navigate', 'answerDialog'].includes(name) && ((open = []), begins(123 + i)))
    await settled(send(method, { tabId: 10, ...params }))
    during = null
    ends(123 + i)
    assert.deepEqual((await waitFor({ download: true })).downloads, [saved(123 + i)], method)
    documents[10] = 'doc10'
  }
  await act(() => {}, { snapshot: null })
  const whole = () => begins(125, { state: 'complete', fileSize: 99 })
  const at = await waitFor({ download: true }, () => later(300, whole))
  about(at.took, 300)
  assert.deepEqual(at.downloads, [saved(125)])
})

test('a wait for a download ends with its call or a dialog over the page', async () => {
  await act(() => {}, { snapshot: null })
  const cancelled = await waitFor({ download: true }, () => later(300, cancelLast))
  about(cancelled.took, 300)
  assert.ok(cancelled.error)
  const asked = await waitFor({ download: true }, () => later(600, () => (open = [dialog('confirm')])))
  open = []
  about(asked.took, 600, 300)
  assert.match(asked.done, /^waited 0\.\d s, until a dialog opened/)
})

// ---------- scroll ----------
async function anew() {
  documents[10] = 'doc10'
  web = newPage()
  page.preflight = {}
  show('Before')
  await look()
}
// What a scroll gives, and what the pages were asked for it. says: a page's answer to that.
async function scrolls(params, says = () => {}) {
  did = []
  const asked = []
  during = (name, args) => {
    if (name === 'scroll') asked.push(args)
    return says(name, args)
  }
  const { result, error } = await settled(send('scroll', { ...(!params.ref && { tabId: 10 }), ...params }))
  during = null
  return { ...result, error, asked }
}

test('a scroll tells how far it went, how far it can still go, and what the page did', async () => {
  await anew()
  const r = await scrolls({ to: 'down', snapshot: 'diff' }, (name) => {
    if (name === 'scroll') later(100, () => show('Loaded'))
  })
  assert.equal(r.done, 'scrolled the page down by 540 px')
  assert.deepEqual([r.verified, r.note, r.more], [true, undefined, { up: 540, down: 900 }])
  assert.equal(r.observed.domChanged, true)
  assert.equal(shows(r), 'Loaded')
  assert.deepEqual(r.asked, [{ id: undefined, way: 'down', all: false, drawn: true, documentId: 'doc10' }])

  const { asked, more } = await scrolls({ to: 'top' })
  assert.deepEqual([asked[0].way, asked[0].all, more], ['up', true, { up: 540, down: 900 }])
  assert.deepEqual((await scrolls({ to: 'left' })).more, { left: 0, right: 70 })
  tabs[1].discarded = true
  assert.match((await scrolls({ tabId: 20, to: 'down' })).loaded, /^Tab 20 was unloaded; it was loaded again/)
})

test('a scroll that goes nowhere says why, at once', async () => {
  const still = (name) => name === 'scroll' && { which: 'page', by: 0, told: true }
  const start = Date.now()
  const end = await scrolls({ to: 'left' }, still)
  assert.equal(end.done, 'nothing: the page is as far left as it goes')
  assert.deepEqual([end.verified, end.observed], [true, undefined])
  assert.ok(Date.now() - start < 50)
  const held = await scrolls({ to: 'right' }, still)
  assert.equal(held.done, 'tried to scroll the page right, but it stayed where it was')
  assert.equal(held.verified, false)
  // Its page went away meanwhile.
  const left = await scrolls({ to: 'right' }, (name) => name === 'room' && Promise.reject(Error('gone')))
  assert.deepEqual([left.verified, left.more], [true, undefined])
})

test('a scroll looks into the frames in the middle of a page, and then around them', async () => {
  // The documents that say so hold a frame there, or nothing that scrolls.
  const says = (at) => (name, args) => {
    if (name !== 'scroll') return
    const here = at[args.documentId]
    return args.past ? here.past : here
  }
  const documents = (r) => r.asked.map(({ documentId, past }) => documentId + (past ? ', past' : ''))
  const main = { which: 'page', by: 5, told: true }
  let r = await scrolls({ to: 'down' }, says({ doc10: { frameId: 1 }, frame10: main }))
  assert.equal(r.done, 'scrolled the page in a frame down by 5 px')
  assert.deepEqual(documents(r), ['doc10', 'frame10'])

  const around = { which: 'around', by: 5, told: true }
  const none = { none: true }
  r = await scrolls(
    { to: 'down' },
    says({ doc10: { frameId: 1, past: around }, frame10: { frameId: 2, past: none }, inner10: none }),
  )
  assert.equal(r.done, 'scrolled the area in the middle of the page down by 5 px')
  assert.deepEqual(documents(r), ['doc10', 'frame10', 'inner10', 'frame10, past', 'doc10, past'])

  // One that is closed to add-ons, or no frame of the tab.
  for (const frameId of [3, 9, { error: 'no frame' }]) {
    r = await scrolls({ to: 'down' }, says({ doc10: { frameId, past: none } }))
    assert.match(r.error.message, /^neither the page nor what is in the middle of it scrolls down\. /)
    assert.deepEqual(documents(r), ['doc10', 'doc10, past'])
  }
})

test('a scroll by a ref goes by the element, in its frame', async () => {
  await anew()
  const which = (kind) => (name) => name === 'scroll' && { which: kind, by: 5, told: true }
  const around = await scrolls({ ref, to: 'down' }, which('around'))
  assert.equal(around.done, `scrolled the area around ${ref} down by 5 px`)
  assert.deepEqual(around.asked, [{ id: 5, way: 'down', all: false, drawn: true, documentId: 'doc10' }])
  assert.equal((await scrolls({ ref, to: 'up' }, which('element'))).done, `scrolled ${ref} up by 5 px`)
  const lost = await scrolls({ ref, to: 'up' }, (name) => name === 'scroll' && { stale: true })
  assert.equal(lost.error.code, 'STALE_REF')
  const none = await scrolls({ ref, to: 'up' }, (name) => name === 'scroll' && { none: true })
  assert.equal(none.error.message, `nothing around ${ref} scrolls up. Leave ref out to scroll the page.`)

  // In a frame, the page around it is watched too.
  during = (name, { documentId } = {}) =>
    name === 'snapshot' && {
      records: documentId === 'frame10' ? [button('Inside')] : [{ role: 'Iframe', d: 0, id: 6, frame: 1 }],
    }
  const [, target] = /"Inside" \[ref=(e\d+)\]/.exec((await settled(send('snapshot', { tabId: 10 }))).result)
  // The frame itself: its page first, then what is around it.
  const frame = /Iframe \[ref=(e\d+)\]/.exec((await settled(send('snapshot', { tabId: 10 }))).result)[1]
  const both = await scrolls({ ref: frame, to: 'down' }, (name, { documentId, past } = {}) => {
    if (name !== 'scroll') return
    if (documentId !== 'doc10') return { none: true }
    return past ? { which: 'around', by: 5, told: true } : { frameId: 1 }
  })
  assert.equal(both.done, `scrolled the area around ${frame} down by 5 px`)
  assert.deepEqual(
    both.asked.map(({ documentId, id, past }) => [documentId, id, past]),
    [
      ['doc10', 6, undefined],
      ['frame10', undefined, undefined],
      ['doc10', 6, true],
    ],
  )
  const inside = (kind) => (name, args) => {
    if (name === 'scroll') return { which: kind, by: 5, told: true, none: kind === 'none' }
    if (name === 'pulse' && args.documentId === 'doc10') return { changed: true, quiet: 1000 }
    if (name === 'pulse') return { changed: false, quiet: 1000 }
  }
  const r = await scrolls({ ref: target, to: 'down' }, inside('page'))
  assert.equal(r.done, 'scrolled the page in a frame down by 5 px')
  assert.equal(r.asked[0].documentId, 'frame10')
  assert.equal(r.observed.domChanged, true)
  const { error } = await scrolls({ ref: target, to: 'down' }, inside('none'))
  assert.match(error.message, /^nothing around e\d+, in the frame it is in, scrolls down\./)
})

test('an element that was scrolled to is looked for once the page is calm', async () => {
  await anew()
  const r = await scrolls({ ref }, (name) => {
    if (name === 'scroll') later(100, () => web.change())
    if (name === 'hitCheck') did.push(`at ${Date.now()}`)
  })
  assert.deepEqual([r.done, r.verified, r.note], [`scrolled to ${ref}`, true, undefined])
  assert.ok(r.observed.watchedMs >= 250)
  assert.deepEqual(r.asked, [{ name: 'scroll', id: 5, drawn: true, documentId: 'doc10' }])

  const why = async (says) => await scrolls({ ref }, (name) => name === 'hitCheck' && says())
  const covered = await why(() => ({ ok: false, why: 'something else covers it (a <p>)' }))
  assert.equal(covered.verified, false)
  assert.equal(covered.note, "It can't be seen now: something else covers it (a <p>).")
  assert.match((await why(() => ({ stale: true }))).note, /^Its element has left the page since/)
  const away = await why(() => {
    documents[10] = 'new20'
    throw Error('gone')
  })
  assert.match(away.note, /^Whether it can be seen now isn't known/)
  assert.equal(away.verified, false)
  await anew()
  const hidden = await scrolls({ ref }, (name) => name === 'preflight' && { refuse: "it's hidden" })
  assert.equal(hidden.error.message, `can't scroll to ${ref}: it's hidden. Nothing was done.`)
  assert.deepEqual(hidden.asked, [])
})

test('a page that is not drawn is scrolled all the same, and the result says what that means', async () => {
  const untold = (name) => name === 'scroll' && { which: 'page', by: 5, told: false }
  windows[0].state = 'minimized'
  const minimized = await scrolls({ to: 'down' }, untold)
  windows[0].state = 'normal'
  assert.equal(minimized.asked[0].drawn, false)
  assert.match(minimized.note, /^No frame of the page was drawn, .* The tab's window is minimized\./)
  const slow = await scrolls({ to: 'down' }, untold)
  assert.equal(slow.asked[0].drawn, true)
  assert.match(slow.note, /^No frame of the page was drawn, .* may not come\.$/)
  // One that isn't selected is warmed up first, so that it is drawn.
  for (const [active, first] of [
    [true, 'pulse'],
    [false, 'warmup'],
  ]) {
    tabs[0].active = active
    await scrolls({ to: 'down' })
    assert.equal(
      did.find((name) => ['warmup', 'pulse'].includes(name)),
      first,
    )
  }
  tabs[0].active = true
})

test('a page too busy to say that it scrolled may have done so', async () => {
  const { error } = await scrolls({ to: 'down' }, (name) => name === 'scroll' && new Promise(() => {}))
  assert.equal(error.code, 'PAGE_TIMEOUT')
  assert.match(error.message, /It may have scrolled all the same\.$/)
})

test('a scroll without a way or an element is refused', async () => {
  for (const params of [{}, { to: 'sideways' }, { to: 'constructor' }, { ref, to: 'around' }]) {
    const { error, asked } = await scrolls(params)
    assert.equal(error.code, 'INVALID_REQUEST', JSON.stringify(params))
    assert.deepEqual(asked, [])
  }
})

// ---------- what an action's result says it set off ----------
begins(99) // one from before, which goes on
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
      navigation('onHistoryStateUpdated', { frameId: 1 })
      navigation('onHistoryStateUpdated', { tabId: 20 })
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
    'a change, and a timer that comes to more',
    500,
    { domChanged: true, addressChanged: true },
    () => (show('Working'), web.timer(() => navigation('onHistoryStateUpdated'), 480)),
  ],
  [
    'a change, and a timer that sends the tab on',
    360,
    { domChanged: true, navigated: true },
    () => {
      show('Working')
      web.timer(leave, 300)
      later(350, () => arrive('new12'))
      later(360, parse)
    },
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
  // Its old page's timers, held in a background tab, don't matter any more.
  [
    'a new page that takes long, in a background tab',
    500,
    { navigated: true },
    () => (web.timer(() => {}, 0), leave()),
    { back: true },
  ],
  [
    'a request that is told of a moment after a long step, and what its answer brings',
    800,
    { domChanged: true },
    () => (ask(400, 700), later(700, () => show('After'))),
    { slow: 300 },
  ],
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
  [
    'a download, once it has ended',
    180,
    { downloads: [saved(1)] },
    () => {
      leave()
      later(30, () => {
        begins(1)
        tabs[0].status = 'complete'
        navigation('onCompleted', { url: `${url}1.csv` }) // so it says, with the page that stays
      })
      later(120, () => ends(1))
    },
  ],
  [
    'a download that takes long',
    500,
    { downloads: [saved(2, { state: 'in_progress', bytes: 5, total: 99 })] },
    () => later(20, () => begins(2, { state: 'in_progress' })),
  ],
  [
    'downloads one after the other, from addresses that hold them',
    350,
    {
      downloads: [3, 4, 5].map((id) =>
        saved(id, { url: `data:text/csv,${'1,2;'.repeat(100)}`.slice(0, 200) + '…' }),
      ),
    },
    () => {
      for (const id of [3, 4, 5])
        later((id - 3) * 100, () => {
          begins(id, { url: `data:text/csv,${'1,2;'.repeat(100)}` })
          ends(id)
        })
    },
  ],
  [
    'a download of a size that is not known, which fails',
    170,
    { downloads: [saved(6, { state: 'interrupted', bytes: 5, error: 'FILE_FAILED' })] },
    () => later(20, () => (begins(6, { totalBytes: -1 }), ends(6, 'interrupted', { error: 'FILE_FAILED' }))),
  ],
  [
    'an address with nothing to show',
    150,
    {
      noPage: `${url}nothing: the server may have sent nothing to show, or Firefox may be asking what to do with a file`,
    },
    () => {
      leave(`${url}nothing`)
      later(10, () => ((tabs[0].status = 'complete'), navigation('onErrorOccurred')))
    },
  ],
  [
    'a new page, which begins a download at once',
    220,
    { navigated: true, domChanged: "unknown (the page went away or didn't answer)", downloads: [saved(7)] },
    () => {
      leave()
      later(40, () => arrive('new13'))
      later(50, leave)
      later(60, parse)
      later(70, () => {
        begins(7)
        ends(7)
        tabs[0].status = 'complete'
        navigation('onCompleted', { url: `${url}7.csv` })
      })
    },
  ],
  [
    'a download that is there at once',
    150,
    { downloads: [saved(9)] },
    () => begins(9, { state: 'complete', fileSize: 99 }),
  ],
  [
    'nothing that is known of, on a page that can not be asked any more',
    500,
    { domChanged: "unknown (the page went away or didn't answer)" },
    () => (mute = true),
  ],
  // Its status can change for a moment as the page comes in. Only the end of a load tells.
  [
    'a page to come, though the tab seems to have loaded',
    150,
    { navigated: true },
    () => (leave(), (tabs[0].status = 'complete'), navigation('onErrorOccurred', { frameId: 1 })),
  ],
  // Its load ends as it moves to another process, and begins again.
  [
    'a new page that takes long, from another site',
    500,
    { navigated: true },
    () => (leave(), later(100, () => navigation('onErrorOccurred'))),
  ],
  [
    'an error page that is there at once',
    30,
    { navigated: true, domChanged: "unknown (the page went away or didn't answer)" },
    () => later(20, () => (arrive('error2'), later(10, parse))),
  ],
  [
    'a new tab that closes again, as for a download',
    200,
    { newTabs: [{ tabId: 41, closed: true }], downloads: [saved(8)] },
    () => {
      browser.tabs.onCreated.fire({ id: 41, openerTabId: 10 })
      later(50, () => (begins(8), ends(8)))
      later(80, () => (gone.add(41), browser.tabs.onRemoved.fire(41)))
    },
  ],
  ['its closing', 0, { closed: true }, () => browser.tabs.onRemoved.fire(10)],
])
  test(`a click tells what it set off as soon as that is over: ${what}`, async () => {
    const { result } = await act(setOff, { ...options, snapshot: null })
    const { watchedMs, ...observed } = result.observed
    assert.deepEqual(observed, { ...quiet, ...sees })
    // The next frame of a tab that isn't selected can take another second.
    const most = at + 60 + (options?.back && at >= 1000 ? 1000 : 0)
    assert.ok(watchedMs >= at && watchedMs <= most, `${watchedMs} ms`)
  })

test('what typing sets off is not told as what Enter did', async () => {
  const typed = () => (show('Suggestions'), navigation('onHistoryStateUpdated'))
  const { result } = await act(typed, { method: 'type', step: 'input', text: 'a', submit: true })
  const { watchedMs, ...observed } = result.observed
  assert.deepEqual(observed, quiet)
  assert.ok(watchedMs >= 150)
  assert.equal(shows(result), 'Suggestions')
})

test('a call leaves no listener behind', async () => {
  const count = () =>
    ['webNavigation', 'tabs', 'windows'].map((api) =>
      Object.entries(browser[api]).reduce((n, [, { count }]) => n + (count?.() ?? 0), 0),
    )
  await act(() => {}, { modifiers: ['Shift'], snapshot: null })
  const before = count()
  await act(() => {}, { modifiers: ['Shift'], snapshot: null })
  assert.deepEqual(count(), before)
})

test('a key that moves the focus out of the page is told', async () => {
  page.hasFocus = true
  during = (name) => void (name === 'key a' && (page.hasFocus = false))
  const { result } = await settled(send('press_key', { tabId: 10, key: 'a' }))
  during = null
  assert.match(result.note, /After it, the page no longer has the keyboard focus/)
})

test('the keyboard focus gets a second to follow to a window brought forward before F6 moves it', async () => {
  const [window] = windows
  during = (name) => void (name === 'keyWindow' && (window.focused = true))
  for (const front of [true, false]) {
    window.focused = front
    page.hasFocus = false
    later(600, () => (page.hasFocus = true))
    did = []
    await settled(send('press_key', { tabId: 10, key: 'a' }))
    assert.deepEqual([did.includes('key F6'), did.includes('key a')], [front, true])
  }
  during = null
})

test('no page is looked for in a tab that a click closed', async () => {
  const { result, took } = await act(() => (gone.add(10), browser.tabs.onRemoved.fire(10)))
  gone.clear()
  assert.equal(result.snapshotSkipped, 'the tab closed')
  assert.deepEqual([result.closed, result.observed.closed], [true, true])
  assert.ok(took <= 50, `${took} ms`)
})

test('a dialog that a click opens from a timer is told, though the page still answers', async () => {
  // The page's timers stand still meanwhile, so its own half second doesn't end.
  const stuck = (then) => () => {
    const { pulse } = web
    web.pulse = (args) => ({ ...pulse(args), due: true, rested: false })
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
  web = newPage()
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
  page.preflight = field
  const unseen = async (method, params, then, ms) => {
    during = null
    show('Before')
    await look()
    show('Unseen')
    did = []
    during = then
    const { result } = await settled(send(method, params, ms))
    during = null
    await settled(new Promise((resolve) => later(1000, () => resolve(true))))
    return result
  }
  const listed = async (what) => {
    const { result } = await settled(send('click', { ref, snapshot: 'diff' }))
    assert.match(result.snapshot, /\+ - button "Unseen".*\n- - button "Before"/, what)
  }
  const late = (name) => name === 'snapshot' && new Promise((resolve) => later(1000, resolve))
  assert.equal((await unseen('click', { ref, snapshot: 'diff' }, late, 1000)).snapshot, undefined)
  await listed('too late')
  // Cancelled at whatever it waits for, from the reading on until its reply.
  for (const [method, params, most] of [
    ['click', { ref, snapshot: 'diff' }, 6],
    ['set_checked', { ref, checked: true, snapshot: 'diff' }, 7],
    ['type', { ref, text: 'a', snapshot: 'full' }, 7],
    ['snapshot', { tabId: 10 }, 3],
  ])
    for (let at = 0, cancelled = true; cancelled; at++) {
      cancelled = false
      await unseen(method, params, () => {
        const from = did.indexOf('snapshot')
        if (from >= 0 && did.length - 1 === from + at) ((cancelled = true), cancelLast())
      })
      const what = `${method}, cancelled at ${did[did.indexOf('snapshot') + at]} (${at})`
      if (cancelled) await listed(what)
      else assert.equal(at, most, what)
    }
})

// ---------- typing with real keys ----------
// A field that gets the keys as the host sends them, takes characters at a time: one every
// `each` ms. becomes: what the page makes of its text. more: what else is seen of it.
function keyedField({ kind = 'text', held = 'old', takes = 1000, each = 0, becomes = (s) => s, more } = {}) {
  const it = { sent: [], keys: 7, held, waiting: 0, more: { reached: true, ...more } }
  let wanted
  const typed = () => ({
    ...{ downs: it.keys, keys: it.keys, heard: it.keys - 7 },
    ...{ value: it.held, valueLength: it.held.length, matchesSet: it.held === wanted },
    ...it.more,
  })
  page.preflight = { kind }
  page.hasFocus = true
  during = async (name, args) => {
    if (name === 'focus') wanted = args.keys.clear === false ? it.held + args.keys.text : args.keys.text
    if (name === 'typed') it.of = args.documentId
    if (name === 'focus' || name === 'typed') return typed()
    if (name === 'preflight') it.asked = args
    if (!name.startsWith('keys ')) return it.also?.(name, args)
    const { text, select } = args
    const part = [...text].slice(0, takes)
    it.sent.push([text.length, select, it.waiting])
    it.waiting += part.length
    if (select) it.held = ''
    const comes = async () => {
      for (const c of part) {
        if (each) await new Promise((done) => setTimeout(done, each))
        it.waiting--
        it.keys++
        it.held = becomes(it.held + c)
        it.got?.(it.held)
      }
    }
    each ? void comes() : await comes()
    return (
      it.reply?.(it.sent.length) || { ok: true, focused: true, typed: part.length, released: part.length }
    )
  }
  return it
}
const typeKeys = async (params, ms) => {
  did = []
  const start = Date.now()
  const { result, error } = await settled(send('type_real', params, ms))
  during = null
  return { result, error, took: Date.now() - start }
}

test('a text goes as real keys part by part, each once the page has had the last', async () => {
  web = newPage()
  await look()
  const it = keyedField({ each: 2 })
  const { result, took } = await typeKeys({ ref, text: 'abcdé'.repeat(220) })
  // (How long each part was, whether over all there is, and how many keys were still to come.)
  assert.deepEqual(it.sent, [
    [500, true, 0],
    [500, false, 0],
    [100, false, 0],
  ])
  assert.deepEqual(result, {
    tabId: 10,
    done: `typed 1100 characters with real keys into ${ref}, replacing what it held`,
    verified: true,
    url: tabs[0].url,
    title: 'Tab 10',
    user: result.user,
  })
  assert.ok(took >= 2200 && took <= 12_000, `${took} ms`)
})

test('of a text, what the host had no keys for goes next', async () => {
  const it = keyedField({ takes: 3 })
  const { result, took } = await typeKeys({ ref, text: 'abc\r\nef🦄', clear: false })
  assert.deepEqual(it.sent, [
    [8, false, 0],
    [5, false, 0],
    [2, false, 0],
  ])
  assert.equal(it.held, 'oldabc\nef🦄')
  assert.equal(took, 10) // and none for a look at each part
  assert.equal(result.done, `typed 7 characters with real keys into ${ref}, at the caret`)
  assert.equal(result.verified, true)
})

test('what became of a text typed with real keys is told as it was seen', async () => {
  const into = `typed 3 characters with real keys into ${ref}`
  const over = `${into}, replacing what it held`
  const changed = /^It doesn't hold exactly that now: the page may have changed or turned down the text/
  const moved = /^The keyboard focus moved on before it had all of the text/
  const unknown = /^What became of the text can't be confirmed from here/
  const area = (text) => ({ editable: true, text, stored: text, value: undefined })
  // Once it has got that much, more is seen of it.
  const at = (got, more) => (it) =>
    (it.got = (held) => held.endsWith(got) && Object.assign(it.more, more(it)))
  for (const [what, ms, how, seen, says, params] of [
    ['as it was sent', 10, {}, null, { done: over, verified: true }],
    [
      'one character',
      10,
      {},
      null,
      { done: `typed 1 character with real keys into ${ref}, replacing what it held`, verified: true },
      { text: 'a' },
    ],
    [
      'none, which empties it',
      10,
      {},
      null,
      { done: `typed 0 characters with real keys into ${ref}, replacing what it held`, verified: true },
      { text: '' },
    ],
    [
      'a moment after its keys',
      30,
      {},
      (it) => {
        it.more.matchesSet = false
        it.got = (now) => now === 'abc' && later(20, () => delete it.more.matchesSet)
      },
      { done: over, verified: true },
    ],
    // Until then a script may still be at work on it.
    [
      'before all of its keys are over',
      50,
      {},
      (it) => {
        it.more.keys = 0
        later(40, () => delete it.more.keys)
      },
      { done: over, verified: true },
    ],
    ['changed', 190, { becomes: (s) => s.toUpperCase() }, null, { done: over, value: 'ABC', note: changed }],
    [
      'changed, a password',
      190,
      { becomes: () => 'x', more: { value: undefined } },
      null,
      { done: over, note: changed },
    ],
    [
      'the focus hands on, in the page',
      160,
      { becomes: (s) => s.slice(0, 1) },
      at('a', () => ({ reached: false, lost: true })),
      { done: over, value: 'a', note: moved },
    ],
    [
      'the focus goes to another frame, where the last key is released',
      40,
      {},
      at('abc', (it) => ({ reached: false, away: true, keys: it.keys - 1 })),
      { done: over, verified: true },
    ],
    [
      'the focus moves on with the last key, and the page changes the text',
      160,
      { becomes: (s) => (s === 'abc' ? 'ABC' : s) },
      at('ABC', () => ({ reached: false, away: true })),
      { done: over, value: 'ABC', note: changed },
    ],
    // It holds what was to be typed, but the page put that there.
    ...[false, true].map((reached) => [
      `the focus moves on before the last key, ${reached ? 'and comes back' : 'for good'}, and it holds the text`,
      10,
      {},
      at('abc', () => ({ reached, lost: true, away: true })),
      { done: over, verified: true, note: moved },
    ]),
    ...[
      ['the focus moves on between two keys, and comes back', { away: true }],
      ['a page keeps its keys to itself', { heard: 0 }],
      [
        'a page keeps those to itself that come while the focus is elsewhere',
        { away: true, heard: 2 },
        moved,
      ],
    ].map(([what, more, note]) => [
      what,
      10,
      {},
      at('abc', () => more),
      { done: over, verified: true, note },
    ]),
    [
      'the focus goes to another frame, and the text with it',
      190,
      { becomes: (s) => s.slice(0, 1) },
      at('a', () => ({ reached: false, downs: 8, keys: 7 })),
      { done: over, value: 'a', note: moved },
    ],
    [
      'the focus goes to another frame for a key, and comes back',
      2160,
      { becomes: (s) => s.slice(0, 1) },
      at(
        'a',
        (it) => (
          later(20, () => (it.more.reached = true)),
          { reached: false, away: true, downs: 9, keys: 9, heard: 2 }
        ),
      ),
      { done: over, value: 'a', note: moved },
    ],
    [
      'the focus leaves the page',
      160,
      { becomes: (s) => s.slice(0, 1) },
      (it) =>
        (it.got = () => (Object.assign(it.more, { reached: false, downs: 8 }), (page.hasFocus = false))),
      {
        done: over,
        value: 'a',
        note: /gone elsewhere\. Check the page\. The page no longer has the keyboard focus\.$/,
      },
    ],
    [
      'an editable area',
      10,
      { kind: 'editable', more: { before: { stored: 'old', start: 0, end: 3 } } },
      (it) => ((it.got = (now) => Object.assign(it.more, area(now))), Object.assign(it.more, area('old'))),
      { done: over, verified: true },
    ],
    [
      'an editable area, at the caret',
      10,
      { kind: 'editable', more: { before: { stored: 'old', start: 3, end: 3 } } },
      (it) => ((it.got = (now) => Object.assign(it.more, area(now))), Object.assign(it.more, area('old'))),
      { done: `${into}, at the caret`, verified: true },
      { clear: false },
    ],
    [
      'an editable area, changed',
      190,
      { kind: 'editable', more: { ...area('ABC'), before: { stored: 'old', start: 0, end: 3 } } },
      null,
      { done: over, value: 'ABC', note: changed },
    ],
    [
      'no text field',
      160,
      { kind: 'unsupported' },
      null,
      { done: `${into}; it is no text field, so nothing was cleared first`, note: unknown },
    ],
    [
      'no text field, nothing to be cleared',
      160,
      { kind: 'unsupported' },
      null,
      { done: into, note: unknown },
      { clear: false },
    ],
    [
      'no element',
      160,
      {},
      null,
      { done: 'typed 3 characters with real keys where the page has the keyboard focus', note: unknown },
      { ref: undefined, tabId: 10 },
    ],
    [
      'gone',
      160,
      {},
      at('ab', () => ({ stale: true })),
      { done: over, note: /^Its element has left the page since/ },
    ],
    ...[{}, { ref: undefined, tabId: 10 }].map((params) => [
      'gone with its page',
      10,
      {},
      at('ab', () => void ((documents[10] = 'doc11'), arrive('doc11'), parse())),
      {
        done: params.tabId ? 'typed 3 characters with real keys where the page has the keyboard focus' : over,
        note: /^Its page went away as it was typed into\.$/,
        navigated: true,
      },
      params,
    ]),
  ]) {
    web = newPage()
    const it = keyedField(how)
    seen?.(it)
    const { result, took } = await typeKeys({ ref, text: 'abc', ...params })
    const { verified = false, navigated = false, note = /^$/, ...more } = says
    assert.equal(result.verified, verified, what)
    assert.match(result.note ?? '', note, what)
    assert.deepEqual([result.done, result.value], [more.done, more.value], what)
    assert.equal(it.asked?.real, params?.tabId ? undefined : true, what)
    // Only what needs a look at the page takes the time for one.
    assert.equal(result.observed?.navigated, verified ? undefined : navigated, what)
    assert.equal(took, ms, what)
    if (navigated) await anew()
  }
})

test('a page is waited for as long as it goes on taking keys', async () => {
  const waited = async (...how) => {
    web = newPage()
    keyedField(...how)
    const { result, took } = await typeKeys({ ref, text: 'abcde' })
    assert.equal(result.verified, false)
    return took
  }
  // With 2 seconds for each. What a page draws itself shows only by its keys that it goes on.
  const drawn = { value: undefined, valueLength: undefined }
  const steady = await waited({ kind: 'unsupported', each: 1500, more: drawn })
  assert.ok(steady >= 7500 && steady <= 7900, `${steady} ms`)
  const stuck = await waited({ each: 2500 })
  assert.ok(stuck >= 2000 && stuck <= 2400, `${stuck} ms`)
})

test('a text goes by the frame that has the focus, and what the page makes of it by the end', async () => {
  web = newPage()
  const it = keyedField()
  it.also = (name, { documentId } = {}) => (name === 'focusedFrame' && documentId === 'doc10' ? 1 : undefined)
  await typeKeys({ tabId: 10, text: 'abc' })
  assert.equal(it.of, 'frame10')
  // With its page asked for, it is read back once that is done.
  web = newPage()
  const field = keyedField()
  field.got = (held) => held === 'abc' && web.timer(() => (show('After'), (field.held = 'ABC')), 200)
  const { result } = await typeKeys({ ref, text: 'abc', snapshot: 'full' })
  assert.deepEqual([shows(result), result.verified, result.value], ['After', false, 'ABC'])
})

test('the rest of a text is not sent once that is no use, and the error says what was', async () => {
  const before = ' Before that, 500 of 1200 characters had been sent as real keys.'
  for (const [what, how, seen, code, message, ms] of [
    [
      'the focus moves on',
      {},
      () => ({ reached: false }),
      'FOCUS_ELSEWHERE',
      `the keyboard focus moved on before the rest of the text was sent, so it wasn't.${before}`,
    ],
    [
      'the focus moves on for a while',
      {},
      () => ({ lost: true, away: true }),
      'FOCUS_ELSEWHERE',
      `the keyboard focus moved on before the rest of the text was sent, so it wasn't.${before}`,
    ],
    [
      'the element goes',
      {},
      () => ({ stale: true }),
      'FOCUS_ELSEWHERE',
      `its element left the page before the rest of the text was sent, so it wasn't.${before}`,
    ],
    [
      'the time is up',
      {},
      (it) => (later(1100, () => delete it.more.keys), { keys: 0 }),
      'EXPIRED',
      `the call's time was up before the rest of the text was sent, so it wasn't.${before}`,
      4000,
    ],
    [
      'the host fails',
      {},
      (it) =>
        void (it.reply = (n) => n > 1 && { ok: false, code: 'NOT_SENT', error: 'the X server refused it' }),
      'NOT_SENT',
      `the X server refused it.${before}`,
    ],
  ]) {
    web = newPage()
    const it = keyedField(how)
    it.got = (held) => held.length === 500 && Object.assign(it.more, seen(it))
    const { error } = await typeKeys({ ref, text: 'a'.repeat(1200) }, ms)
    assert.deepEqual([error?.code, error?.message], [code, message], what)
    assert.equal(it.sent.length, what === 'the host fails' ? 2 : 1, what)
  }
  // Nor is any of it if its tab gives way to another meanwhile, or its window loses the keyboard.
  const { query } = browser.tabs
  for (const [what, reply, says, reached] of [
    [
      'another tab',
      () => {
        browser.tabs.onActivated.fire({ tabId: 11, windowId: 1 })
        browser.tabs.query = async () => [{ ...tabs[0], id: 11 }]
      },
      "another tab of tab 10's window was selected while it was being sent: tab 11 was selected then, and some of it may have reached it instead",
      11,
    ],
    [
      'another window',
      () => ({ ok: true, focused: false, typed: 500, released: 500 }),
      "the browser's window lost the desktop's keyboard focus while it was being sent (it was sent to the browser's window all the same)",
    ],
  ]) {
    const it = keyedField()
    it.reply = reply
    const { result } = await typeKeys({ ref, text: 'a'.repeat(1200), submit: true })
    browser.tabs.query = query
    assert.equal(
      result.done,
      `500 of 1200 characters went to tab 10's window as real keys, but ${says}. Whether tab 10 got them all isn't known.`,
      what,
    )
    assert.deepEqual([result.mayHaveReached, 'verified' in result, it.sent.length], [reached, false, 1], what)
  }
})

test('no key of a text is sent where it has no place to go', async () => {
  const none = async (says, params, how, change) => {
    const it = keyedField(how)
    change?.(it)
    const { error } = await typeKeys({ ref, text: 'abc', ...params })
    assert.match(error?.message ?? '', says)
    assert.deepEqual(it.sent, [])
  }
  // Neither the tab nor the host is touched for these.
  for (const [says, params, how] of [
    [/^text can't hold control characters .* Nothing was done\.$/, { text: 'a\tb' }],
    [/^text can't hold control characters .* Nothing was done\.$/, { text: 'a\x7f' }],
    [
      /^there is no text to type, and nothing that it would clear\. Nothing was done\.$/,
      { text: '', clear: false },
    ],
    [/^there is no text to type, /, { text: '' }, { kind: 'unsupported' }],
    [/^there is no text to type, /, { text: '', ref: undefined, tabId: 10 }],
  ]) {
    await none(says, params, how)
    assert.ok(!did.includes('keyWindow') && !did.includes('keyCheck'), `${did}`)
  }
  await none(
    RegExp(
      `^${ref} didn't take the keyboard focus, so the text wasn't sent\\. If a click gives it that, click it`,
    ),
    {},
    { more: { reached: false } },
  )
  await none(
    /^the page didn't take the keyboard focus, so the text wasn't sent\.$/,
    { ref: undefined, tabId: 10 },
    { more: { reached: false } },
  )
  // The host is asked whether it can send keys at all, before a tab is brought forward for them,
  // which with --no-activate none is.
  const none10 = (name) => name === 'keyCheck' && { ok: false, code: 'NO_KEYS', error: 'no display' }
  await none(/^no display$/, {}, {}, (it) => (it.also = none10))
  assert.ok(!did.includes('keyWindow'), `${did}`)
  tabs[0].active = false
  await none(/--no-activate, so it doesn't bring tabs or windows forward.* So the text wasn't sent\.$/, {
    activate: false,
  })
  tabs[0].active = true
  // A frame hears of the focus a moment later.
  const it = keyedField({ more: { reached: false } })
  later(200, () => (it.more.reached = true))
  assert.equal((await typeKeys({ ref, text: 'abc' })).result.verified, true)
  const menu = { id: 10, windowId: 1 }
  await none(
    /^a menu of the browser's own is open in tab 10's window, and would take the keys: .*Escape closes it.* So the text wasn't sent\.$/,
    {},
    {},
    () => browser.menus.onShown.fire({}, menu),
  )
  browser.menus.onHidden.fire()
})

test('Enter follows a text only where that went, and what became of it is told', async () => {
  for (const [what, seen, says, note = /^$/] of [
    ['as it should', () => {}, /^Enter was sent, as a real key: observed says what was seen of it$/],
    [
      'the page empties the field for it',
      (it) => (it.also = (name) => void (name === 'key Enter' && (it.held = ''))),
      /^Enter was sent, as a real key/,
    ],
    [
      'the focus has moved on',
      (it) => (it.got = (held) => held === 'abc' && Object.assign(it.more, { reached: false, away: true })),
      /^no: the keyboard focus moved on, so Enter wasn't sent$/,
    ],
    [
      'the focus was elsewhere for a while',
      (it) => (it.got = (held) => held === 'abc' && Object.assign(it.more, { lost: true, away: true })),
      /^no: the keyboard focus moved on, so Enter wasn't sent$/,
      /^The keyboard focus moved on before it had all of the text/,
    ],
    [
      'another window has the keyboard',
      (it) =>
        (it.also = (name) =>
          name === 'key Enter' && { ok: false, code: 'KEYBOARD_ELSEWHERE', error: 'another window has it' }),
      /^no: another window has it$/,
    ],
    [
      'another window takes the keyboard',
      (it) => (it.also = (name) => name === 'key Enter' && { ok: true, focused: false }),
      /^not known: Enter was sent, but the browser's window lost the desktop's keyboard focus/,
    ],
  ]) {
    web = newPage()
    const it = keyedField()
    seen(it)
    const { result } = await typeKeys({ ref, text: 'abc', submit: true })
    assert.match(result.submitted, says, what)
    assert.equal(result.verified, true, what)
    assert.match(result.note ?? '', note, what)
    assert.ok(result.observed, what)
    assert.equal(did.includes('key Enter'), !/^no: the keyboard/.test(result.submitted), what)
  }
})

test('what a text typed with real keys sets off is not told as what Enter did', async () => {
  for (const what of ['text', 'key Enter']) {
    web = newPage()
    const it = keyedField()
    const sets = () => (show(what), navigation('onHistoryStateUpdated'))
    it.got = (held) => what === 'text' && held === 'abc' && sets()
    it.also = (name) => void (name === what && sets())
    const { result } = await typeKeys({ ref, text: 'abc', submit: true, snapshot: 'full' })
    const { domChanged, addressChanged = false } = result.observed
    assert.deepEqual([domChanged, addressChanged], Array(2).fill(what === 'key Enter'), what)
    assert.equal(shows(result), what)
  }
})

test('a dialog that a text opens is told, with how much of the text was sent', async () => {
  web = newPage()
  const it = keyedField()
  it.got = (held) => {
    if (held !== 'abc') return
    open = [dialog('confirm')]
    // The page answers no more: it waits for the dialog.
    during = (name) => name === 'typed' && new Promise(() => {})
  }
  const { result, took } = await typeKeys({ ref, text: 'abc' })
  open = []
  assert.equal(result.dialog.kind, 'confirm')
  assert.equal(
    result.done,
    'sent 3 characters as real keys, and then the page opened a dialog, which it is waiting on: it may have got some of them',
  )
  assert.ok(took <= 200, `${took} ms`)
})

test('keys that nobody says were sent may have been', async () => {
  const lost = { ok: false, code: 'HELPER_STOPPED', error: 'the x11 helper stopped' }
  page.preflight = field
  page.hasFocus = true
  for (const [method, params, step, says] of [
    [
      'press_key',
      { tabId: 10, key: 'a' },
      'key a',
      'the x11 helper stopped: a may have been sent all the same',
    ],
    [
      'type_real',
      { ref, text: 'ab' },
      'keys ab',
      'the x11 helper stopped: the text may have been sent all the same',
    ],
    [
      'type_real',
      { ref, text: 'ab' },
      'keys b',
      'the x11 helper stopped: the rest of the text may have been sent all the same. Before that, 1 of 2 characters had been sent as real keys.',
    ],
    [
      'handle_dialog',
      { tabId: 10, accept: true, promptText: 'a' },
      'typeText',
      "Control+A was already sent to select the field's text; the x11 helper stopped: it may have been typed all the same. Nothing more was typed, and nothing was pressed.",
    ],
  ]) {
    open = method === 'handle_dialog' ? [dialog('prompt')] : []
    during = (name) => name === step && lost
    const { error } = await settled(send(method, params))
    assert.deepEqual([error?.code, error?.message], ['HELPER_STOPPED', says])
  }
  during = null
  open = []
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
