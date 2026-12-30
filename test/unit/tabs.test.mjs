import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate as tick } from 'node:timers/promises'
import { createFocusTracker, createTabCommands, errorPage, parseAddress } from '../../extension/tabs.js'

function event() {
  const listeners = new Set()
  return {
    addListener: (fn) => listeners.add(fn),
    removeListener: (fn) => listeners.delete(fn),
    fire: (value) => {
      for (const fn of listeners) fn(value)
    },
    count: () => listeners.size,
  }
}

function win(id, extra = {}) {
  return {
    id,
    type: 'normal',
    state: 'normal',
    tabs: [{ id: id * 10, windowId: id, active: true }],
    ...extra,
  }
}

function mock(open, state = {}) {
  const windows = {
    WINDOW_ID_NONE: -1,
    onFocusChanged: event(),
    onRemoved: event(),
    getAll: async ({ windowTypes }) => open.filter((w) => windowTypes.includes(w.type)),
  }
  const session = {
    get: async () => structuredClone(state),
    set: async (changes) => Object.assign(state, structuredClone(changes)),
  }
  const sessions = {
    getWindowValue: async (id, key) => open.find((w) => w.id === id)?.[key],
    setWindowValue: async (id, key, value) => {
      open.find((w) => w.id === id)[key] = value
    },
  }
  const webNavigation = Object.fromEntries(
    [
      'onBeforeNavigate',
      'onCommitted',
      'onDOMContentLoaded',
      'onCompleted',
      'onReferenceFragmentUpdated',
      'onErrorOccurred',
    ].map((key) => [key, event()]),
  )
  const tabs = {
    onRemoved: event(),
    get: async (id) => open.flatMap((w) => w.tabs).find((tab) => tab.id === id),
    query: async ({ windowId }) =>
      open.filter((w) => windowId === undefined || windowId === w.id).flatMap((w) => w.tabs),
  }
  const downloads = { onCreated: event(), onChanged: event(), search: async () => [] }
  return { windows, storage: { session }, sessions, webNavigation, tabs, downloads }
}

test('popup focus counts, losing focus to the desktop retains it and removal restores the prior window', async () => {
  const open = [win(1, { focused: true }), win(2), win(3, { type: 'popup' })]
  const api = mock(open)
  const tracker = createFocusTracker(api)
  assert.equal(await tracker.currentTabId(), 10)
  api.windows.onFocusChanged.fire(2)
  api.windows.onFocusChanged.fire(3)
  api.windows.onFocusChanged.fire(-1)
  assert.equal(await tracker.currentTabId(), 30)
  open.pop()
  api.windows.onRemoved.fire(3)
  assert.equal(await tracker.currentTabId(), 20)
})

test('restore drops closed windows and replays events received while storage was pending', async () => {
  const state = { focusOrder: [8, 1, 2] }
  const api = mock([win(1, { focused: true }), win(2), win(3)], state)
  const tracker = createFocusTracker(api)
  api.windows.onFocusChanged.fire(2)
  api.windows.onRemoved.fire(3)
  await tracker.ready
  assert.deepEqual(state.focusOrder, [2, 1])
  assert.equal(await tracker.currentTabId(), 20)
})

test('a shown agents window is the current tab fallback only after the user window closes', async () => {
  const open = [win(1, { focused: true }), win(2, { agentsWindow: true })]
  const api = mock(open)
  const tracker = createFocusTracker(api)
  await tracker.ready
  api.windows.onFocusChanged.fire(2)
  assert.equal(await tracker.currentTabId(), 10)
  api.windows.onFocusChanged.fire(api.windows.WINDOW_ID_NONE)
  assert.equal(await tracker.currentTabId(), 10)
  open.shift()
  api.windows.onRemoved.fire(1)
  assert.equal(await tracker.currentTabId(), 20)
})

test('session focus order survives background restart behind the minimized agents window', async () => {
  const state = {}
  const open = [win(1), win(2), win(3), win(4, { state: 'minimized', agentsWindow: true, focused: true })]
  const api = mock(open, state)
  const tracker = createFocusTracker(api)
  await tracker.ready
  for (const id of [1, 3, 2, 4]) api.windows.onFocusChanged.fire(id)
  assert.equal(await tracker.currentTabId(), 20)
  const restart = createFocusTracker(mock(open, state))
  assert.equal(await restart.currentTabId(), 20)
  open.splice(1, 1)
  assert.equal(await restart.currentTabId(), 30)
  open.splice(0, 2)
  assert.equal(await restart.currentTabId(), 40)
  open.pop()
  assert.equal(await restart.currentTabId(), null)
})

test('absolute addresses and Firefox network and blocked page details', () => {
  assert.throws(() => parseAddress('example.org'), { code: 'INVALID_REQUEST' })
  assert.equal(parseAddress('https://example.org').href, 'https://example.org/')
  // As snapshots show links of the tab's own page and site. //host is another one.
  const on = 'https://example.org/docs/page?x=1#top'
  for (const [shown, href] of [
    ['#part', 'https://example.org/docs/page?x=1#part'],
    ['/a?b', 'https://example.org/a?b'],
    ['https://other.example/a', 'https://other.example/a'],
  ])
    assert.equal(parseAddress(shown, on).href, href)
  for (const [shown, from] of [
    ['//other.example/a', on],
    ['a', on],
    ['', on],
    ['/a', 'about:blank'],
  ])
    assert.throws(() => parseAddress(shown, from), { code: 'INVALID_REQUEST' })
  assert.equal(errorPage('https://example.org/'), null)
  for (const page of ['neterror', 'blocked']) {
    const address = `about:${page}?u=https%3A%2F%2Fexample.org%2F&e=blocked&d=No+access`
    assert.equal(errorPage(address), 'blocked: No access')
  }
})

test('agents window creation is serialized even when navigation finishes before create resolves', async () => {
  const open = [win(1), win(2, { focused: true })]
  const api = mock(open)
  let next = 20
  const create = async ({ url, active, windowId }) => {
    const tab = { url, active, windowId, id: ++next, status: 'complete' }
    open.find((w) => w.id === windowId).tabs.push(tab)
    const event = { tabId: tab.id, frameId: 0, url, documentId: 'doc' }
    api.webNavigation.onCommitted.fire(event)
    api.webNavigation.onCompleted.fire(event)
    return tab
  }
  api.tabs.create = create
  api.windows.create = async ({ url, type, state }) => {
    await tick()
    const fresh = win(open.length + 1, { type, state, tabs: [] })
    open.push(fresh)
    api.windows.onFocusChanged.fire(fresh.id)
    await create({ url, active: true, windowId: fresh.id })
    return fresh
  }
  const commands = createTabCommands(api)
  const params = { url: 'https://example.org/', agentsWindow: true }
  const results = await Promise.all([commands.open_tab(params), commands.open_tab(params)])
  assert.equal(open.length, 3)
  open[1].focused = false
  open[2].focused = true
  assert.equal(await createFocusTracker(mock(open)).currentTabId(), 20)
  assert.equal(open[2].agentsWindow, true)
  assert.equal(open[2].state, 'minimized')
  assert.equal(open[2].tabs.length, 2)
  for (const result of results) {
    assert.equal(result.windowId, 3)
    assert.equal(result.loaded, true)
    assert.match(result.user, /on tab 20 now/)
  }
  await assert.rejects(commands.open_tab({ ...params, windowId: 3 }), /agentsWindow and windowId/)
  const text = await commands.list_tabs({ query: 'EXAMPLE', windowId: 3, limit: 1 })
  assert.match(text, /agents' window is w3, minimized/)
  assert.match(text, /2 of 2 tabs match/)
  assert.equal(text.match(/^\d+ w3 /gm).length, 1)
})

test('closing a navigating tab rejects and removes temporary listeners', async () => {
  const api = mock([win(1)])
  const tab = await api.tabs.get(10)
  tab.url = 'https://example.org/'
  api.tabs.update = async () => tab
  const commands = createTabCommands(api)
  const task = commands.navigate({ tabId: 10, url: 'https://example.org/new' })
  await tick()
  assert.equal(api.webNavigation.onCompleted.count(), 2) // one follows every tab
  api.tabs.onRemoved.fire(10)
  await assert.rejects(task, /closed while it loaded/)
  assert.equal(api.webNavigation.onCompleted.count(), 1)
  assert.equal(api.tabs.onRemoved.count(), 1)
})

// What Firefox reports of a tab's top page: that it leaves, that a document comes in, is
// parsed, has loaded, or that this stopped or ended without one.
const reports = {
  leaves: 'onBeforeNavigate',
  comes: 'onCommitted',
  parsed: 'onDOMContentLoaded',
  loaded: 'onCompleted',
  stops: 'onErrorOccurred',
  ends: 'onCompleted', // a download, told with the document that is still there
}
const [here, there, next] = ['', 'there', 'next'].map((path) => `https://example.org/${path}`)
const refused = 'about:neterror?e=connectionFailure&u=https%3A//example.org/there&d=Refused'
const saved = { id: 7, filename: '/saved/there.csv', state: 'complete', fileSize: 9, url: there }
// Each with when navigate gives its result, what that says, and what was reported when.
for (const [what, at, expected, events, params] of [
  [
    'has loaded',
    120,
    { loaded: true },
    [
      [0, 'leaves'],
      [100, 'comes'],
      [110, 'parsed'],
      [120, 'loaded'],
    ],
  ],
  [
    'is there, though its pictures take long',
    360,
    { loaded: true, loading: true },
    [
      [0, 'leaves'],
      [100, 'comes'],
      [110, 'parsed'],
      [3000, 'loaded'],
    ],
  ],
  [
    'is there, if the page is waited for next',
    110,
    { loaded: true, loading: true },
    [
      [0, 'leaves'],
      [100, 'comes'],
      [110, 'parsed'],
      [3000, 'loaded'],
    ],
    { snapshot: 'full' },
  ],
  [
    'has sent the tab on',
    330,
    { loaded: true, url: next },
    [
      [0, 'leaves'],
      [100, 'comes'],
      [110, 'parsed'],
      [200, 'leaves', next],
      [205, 'stops'],
      [300, 'comes', next],
      [310, 'parsed', next],
      [330, 'loaded', next],
    ],
  ],
  [
    'has sent the tab on before it was parsed',
    310,
    { loaded: true, loading: true, url: next },
    [
      [0, 'leaves'],
      [100, 'comes'],
      [105, 'leaves', next],
      [110, 'parsed'],
      [300, 'comes', next],
      [310, 'parsed', next],
      [3000, 'loaded', next],
    ],
    { snapshot: 'full' },
  ],
  [
    'moved to another process',
    130,
    { loaded: true },
    [
      [0, 'leaves'],
      [50, 'stops'],
      [52, 'leaves'],
      [110, 'comes'],
      [120, 'parsed'],
      [130, 'loaded'],
    ],
  ],
  [
    "can't be reached",
    110,
    { loaded: false, error: 'connectionFailure: Refused', url: refused },
    [
      [0, 'leaves'],
      [100, 'stops'],
      [100, 'comes', refused],
      [110, 'parsed', refused], // its last event
    ],
  ],
  [
    'turns out to be nothing to show',
    350,
    {
      loaded: false,
      note: 'Firefox showed no new page for this address: the server may have sent nothing to show, or Firefox may be asking what to do with a file.',
    },
    [
      [0, 'leaves'],
      [100, 'stops'],
    ],
  ],
  [
    'turns out to be a download',
    360,
    {
      loaded: false,
      note: 'Firefox showed no new page for this address, but began a download.',
      downloads: [{ id: 7, file: saved.filename, state: 'complete', bytes: 9, url: there }],
    },
    [
      [0, 'leaves'],
      [100, 'saves'],
      [110, 'ends'],
    ],
  ],
  // What the tab shows is still an error.
  [
    'turns out to be a download, over an error page',
    350,
    {
      ...{ loaded: false, error: 'connectionFailure: Refused', url: refused },
      note: 'Firefox showed no new page for this address, but began a download.',
      downloads: [{ id: 7, file: saved.filename, state: 'complete', bytes: 9, url: there }],
    },
    [
      [0, 'leaves'],
      [95, 'saves'],
      [100, 'stops'],
    ],
    { from: refused },
  ],
  [
    'has loaded and begun a download',
    120,
    { loaded: true, downloads: [{ id: 7, file: saved.filename, state: 'complete', bytes: 9, url: there }] },
    [
      [0, 'leaves'],
      [100, 'comes'],
      [105, 'saves'],
      [110, 'parsed'],
      [120, 'loaded'],
    ],
  ],
  [
    'comes from the back/forward cache, unparsed',
    110,
    { loaded: true },
    [
      [0, 'leaves'],
      [100, 'comes'],
      [110, 'loaded'],
    ],
  ],
  [
    "is only another part of the tab's own",
    5,
    { loaded: true, url: `${here}#part` },
    [[5, 'onReferenceFragmentUpdated', `${here}#part`]],
    { url: '#part' },
  ],
  ['takes too long to come', 20_000, { loaded: false, note: /^still loading after 20 s$/ }, [[0, 'leaves']]],
])
  test(`navigate answers as soon as its page ${what}`, async (t) => {
    const { from = here, ...more } = params ?? {}
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
    const api = mock([win(1)])
    const tab = await api.tabs.get(10)
    Object.assign(tab, { url: from, title: '', status: 'complete' })
    api.tabs.update = async (id, { url }) => (URL.canParse(url) ? tab : Promise.reject(Error('Illegal URL')))
    api.downloads.search = async ({ id }) => [saved].filter((file) => file.id === id)
    const commands = createTabCommands(api)
    const before = { tabId: 10, frameId: 0, documentId: here, url: from, timeStamp: -100 }
    for (const name of ['comes', 'parsed', 'loaded']) api.webNavigation[reports[name]].fire(before)
    api.downloads.onCreated.fire({ id: 6, state: 'in_progress' }) // one from before
    t.mock.timers.tick(5)
    let result
    const start = Date.now()
    const task = commands.navigate({ tabId: 10, url: there, ...more }).then((r) => (result = r))
    const pass = async (ms) => {
      await tick()
      for (; ms > 0 && !result; ms -= 5) {
        t.mock.timers.tick(5)
        await tick()
      }
    }
    for (const [time, name, url = there] of events) {
      await pass(start + time - Date.now())
      if (result) break
      if (name === 'saves') {
        api.downloads.onCreated.fire({ id: 7, state: 'in_progress' })
        continue
      }
      if (name === 'comes') tab.url = url
      tab.status = ['loaded', 'stops', 'ends'].includes(name) || url === refused ? 'complete' : 'loading'
      if (name.startsWith('on')) Object.assign(tab, { url, status: 'complete' })
      const event = api.webNavigation[reports[name] ?? name]
      const documentId = name === 'ends' ? here : url
      event.fire({ tabId: 10, frameId: 0, documentId, url, timeStamp: Date.now() })
      await tick()
    }
    await pass(30_000)
    await task
    const took = Date.now() - start
    assert.ok(took >= at && took <= at + 5, `${took} ms`)
    const place = { tabId: 10, windowId: 1, url: tab.url, title: '', user: 'is on this tab now' }
    if (expected.note?.test) assert.match(result.note, expected.note)
    assert.deepEqual(result, { ...place, ...expected, ...(expected.note?.test && { note: result.note }) })
    // Nothing of the call is left behind.
    assert.equal(api.webNavigation.onDOMContentLoaded.count(), 1)
  })

// Firefox tells of no navigation to where the tab is already.
for (const part of ['#part', '#top'])
  test(`going to ${part} of a page that is still loading answers once that is parsed`, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 })
    for (const parsedAt of [0, 1000]) {
      const api = mock([win(1)])
      const tab = await api.tabs.get(10)
      const url = `${here}#top`
      Object.assign(tab, { url, title: '', status: 'loading' })
      const commands = createTabCommands(api)
      const report = (name, more) =>
        api.webNavigation[reports[name] ?? name].fire({
          ...{ tabId: 10, frameId: 0, documentId: 'it', url, timeStamp: Date.now() },
          ...more,
        })
      api.tabs.update = async (id, { url }) => {
        if (url !== tab.url) report('onReferenceFragmentUpdated', { url })
        return Object.assign(tab, { url })
      }
      report('comes')
      if (!parsedAt) report('parsed')
      const start = Date.now()
      let result
      commands.navigate({ tabId: 10, url: part }).then((r) => (result = r))
      await tick()
      while (!result) {
        t.mock.timers.tick(5)
        await tick()
        // Its script may have changed its address by then.
        if (Date.now() === start + parsedAt) report('parsed', { url: here })
      }
      const took = Date.now() - start
      assert.deepEqual([result.loaded, result.loading, result.url], [true, true, `${here}${part}`])
      // Its script may send the tab on at once.
      const settled = parsedAt && parsedAt + 250
      assert.ok(took >= settled && took <= settled + 5, `${took} ms`)
    }
  })

test('background requires ready, expires queued work and drops the old generation on re-enable', async (t) => {
  const api = mock([win(1)])
  const states = []
  const ports = []
  const closed = []
  api.tabs.onUpdated = event()
  api.webRequest = Object.fromEntries(
    [
      'onBeforeRequest',
      'onSendHeaders',
      'onResponseStarted',
      'onBeforeRedirect',
      'onCompleted',
      'onErrorOccurred',
    ].map((key) => [key, event()]),
  )
  api.tabs.remove = async (id) => {
    closed.push(id)
  }
  const tab = await api.tabs.get(10)
  tab.url = 'https://example.org/'
  api.tabs.update = async () => tab
  api.management = {
    get: async () => ({ enabled: false }),
    ...{ onInstalled: event(), onUninstalled: event(), onEnabled: event(), onDisabled: event() },
  }
  api.action = {
    onClicked: event(),
    setTitle() {},
    setIcon() {},
    setBadgeText() {},
    setBadgeBackgroundColor() {},
  }
  Object.assign(api.storage, {
    local: {
      get: async (defaults) => defaults,
      set: async ({ enabled }) => states.push(enabled),
    },
  })
  api.runtime = {
    getManifest: () => ({ version: '1.0.0' }),
    onStartup: event(),
    onMessage: event(),
    connectNative(name) {
      assert.equal(name, 'agent_bridge')
      const port = {
        onMessage: event(),
        onDisconnect: event(),
        messages: [],
        postMessage(msg) {
          this.messages.push(msg)
          if (msg.op === 'dialogs')
            queueMicrotask(() =>
              this.onMessage.fire({
                type: 'answer',
                id: msg.id,
                result: { ok: false, code: 'UNAVAILABLE', error: 'accessibility unavailable' },
              }),
            )
        },
        disconnect() {
          this.closed = true
        },
      }
      ports.push(port)
      return port
    },
  }
  globalThis.browser = api
  t.after(() => {
    delete globalThis.browser
  })
  await import('../../extension/background.js')
  await tick()
  const [first] = ports
  const send = first.onMessage.fire
  const close = { method: 'close_tab', params: { tabId: 10 } }
  const ready = { type: 'ready', protocol: 1, version: '1.0.0' }
  assert.deepEqual(first.messages, [{ type: 'hello', protocol: 1, version: '1.0.0' }])
  send({ id: 1, ...close })
  await tick()
  assert.deepEqual(closed, [])
  send(ready)
  send({ id: 2, ...close, deadline: Date.now() - 1 })
  await tick()
  assert.equal(first.messages.at(-1).error.code, 'EXPIRED')
  send({ id: 3, method: 'navigate', params: { tabId: 10, url: tab.url } })
  send({ id: 4, ...close })
  await tick()
  assert.equal(api.webNavigation.onCompleted.count(), 2) // the background's own and this load's
  api.action.onClicked.fire()
  await tick()
  assert.ok(first.closed)
  assert.equal(api.webRequest.onBeforeRequest.count(), 0)
  api.action.onClicked.fire()
  await tick()
  assert.equal(api.webRequest.onBeforeRequest.count(), 1)
  const second = ports[1]
  second.onMessage.fire(ready)
  assert.deepEqual(states, [false, true])
  const top = { tabId: 10, frameId: 0, documentId: 'final', url: tab.url }
  api.webNavigation.onCommitted.fire(top)
  api.webNavigation.onCompleted.fire(top)
  await tick()
  assert.deepEqual(closed, [])
  assert.equal(first.messages.length, 2)
  // Implicit reads must wait for that tab's navigation, too.
  let injections = 0
  api.webNavigation.getAllFrames = async () => [top]
  api.scripting = {
    async executeScript({ target }) {
      assert.deepEqual(target, { tabId: 10, documentIds: ['final'] })
      injections++
      return [{ result: { receiverId: 'receiver' } }]
    },
  }
  const records = [
    { role: 'RootWebArea', d: 0 },
    { role: 'button', d: 1, id: 5, name: 'Upload' },
  ]
  api.tabs.sendMessage = async () => ({ value: { records: JSON.stringify(records) } })
  second.onMessage.fire({ id: 6, method: 'navigate', params: { tabId: 10, url: tab.url } })
  second.onMessage.fire({ id: 7, method: 'snapshot', params: {} })
  await tick()
  assert.equal(injections, 0)
  api.webNavigation.onCommitted.fire(top)
  api.webNavigation.onCompleted.fire(top)
  await tick()
  assert.equal(injections, 1)
  assert.deepEqual(
    second.messages.slice(-2).map((msg) => msg.id),
    [6, 7],
  )
  assert.match(second.messages.at(-1).result, /Dialogs can't be read just now .*\n\n- RootWebArea/)
  // Hold a file read open. Another action on this ref must wait, but
  // request history and API queries can answer immediately.
  const ref = /\[ref=(e\d+)\]/.exec(second.messages.at(-1).result)[1]
  const steps = []
  api.tabs.sendMessage = async (tabId, { op, args }, target) => {
    assert.equal(tabId, 10)
    assert.deepEqual(target, { frameId: 0, documentId: 'final' })
    if (op === 'preflight') return { value: { inputId: 5 } }
    if (op === 'step') steps.push(args)
    if (op === 'fileState') return { value: { file: true, files: [{ name: 'sample.txt', size: 1 }] } }
    return { value: {} }
  }
  // The extension runs in Firefox, which provides this typed array method.
  if (!Uint8Array.fromBase64) {
    Uint8Array.fromBase64 = (data) => new Uint8Array(Buffer.from(data, 'base64'))
    t.after(() => {
      delete Uint8Array.fromBase64
    })
  }
  const sendCommand = (id, method, params) => second.onMessage.fire({ id, method, params })
  const upload = { ref, paths: ['/tmp/sample.txt'] }
  sendCommand(8, 'upload_file', upload)
  await tick()
  const ask = second.messages.at(-1)
  assert.deepEqual(
    second.messages.find((x) => x.op === 'dialogs'),
    { type: 'ask', id: 1, op: 'dialogs' },
  )
  assert.deepEqual(ask, { type: 'ask', id: 2, op: 'readFile', path: upload.paths[0], offset: 0 })
  sendCommand(9, 'evaluate', { ref, expression: '1' })
  sendCommand(14, 'handle_dialog', { tabId: 10, accept: true })
  sendCommand(10, 'network_requests', { tabId: 10 })
  sendCommand(11, 'browser_api', { method: 'runtime.getManifest' })
  await tick()
  assert.ok(!second.messages.some((x) => x.id === 9))
  // Even with a file read holding the tab queue, handle_dialog probes
  // immediately and bypasses the unavailable-result cache.
  assert.equal(second.messages.find((x) => x.id === 14).error.code, 'NO_ACCESSIBILITY')
  assert.equal(second.messages.filter((x) => x.op === 'dialogs').length, 2)
  assert.match(second.messages.find((x) => x.id === 10).result, /Tab 10:/)
  assert.equal(JSON.parse(second.messages.find((x) => x.id === 11).result).version, '1.0.0')
  const file = { name: 'sample.txt', type: 'text/plain', size: 1, mtimeMs: 0, data: 'YQ==', eof: true }
  second.onMessage.fire({ type: 'answer', id: ask.id, result: file })
  await tick()
  assert.deepEqual(
    steps.map((x) => x.name),
    ['setFiles', 'input', 'change'],
  )
  assert.equal(steps[0].files[0].bytes[0], 97)
  assert.equal(steps[0].files[0].lastModified, 0)
  const [uploaded, evaluated] = second.messages.slice(-2)
  assert.equal(uploaded.id, 8)
  assert.equal(uploaded.result.verified, true)
  assert.match(uploaded.result.dialogCheck, /accessibility unavailable/)
  assert.equal(evaluated.id, 9)
  assert.equal(evaluated.error.code, 'NO_PERMISSION')

  sendCommand(12, 'upload_file', upload)
  await tick()
  second.onMessage.fire({
    type: 'answer',
    id: second.messages.at(-1).id,
    result: { ...file, size: 2, eof: false },
  })
  await tick()
  assert.equal(second.messages.at(-1).offset, 1)
  second.onMessage.fire({
    type: 'answer',
    id: second.messages.at(-1).id,
    result: { ...file, size: 2, mtimeMs: 1 },
  })
  await tick()
  assert.match(second.messages.at(-1).error.message, /changed while it was read; nothing was uploaded/)
  assert.equal(steps.length, 3)
  second.onMessage.fire({ id: 5, ...close })
  await tick()
  assert.deepEqual(closed, [10])
  assert.equal(second.messages.at(-1).id, 5)
})
