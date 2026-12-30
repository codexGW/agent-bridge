import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  lastAnswer,
  networkRequests,
  startCapture,
  stopCapture,
  MAX_ROWS,
  MAX_BYTES,
  MAX_CLOSED,
} from '../../extension/network.js'
import * as again from '../../extension/network.js?restarted'
function fakeStorage() {
  const data = {}
  return {
    data,
    get: async (defaults) =>
      Object.fromEntries(Object.entries(defaults).map(([k, v]) => [k, k in data ? data[k] : v])),
    set: async (o) => void Object.assign(data, o),
  }
}
const event = () => {
  const fns = []
  return {
    addListener: (fn) => fns.push(fn),
    removeListener: (fn) => fns.includes(fn) && fns.splice(fns.indexOf(fn), 1),
    fire: (...args) => [...fns].forEach((fn) => fn(...args)),
  }
}
const state = { tabs: [] }
const browser = (globalThis.browser = {
  tabs: {
    onRemoved: event(),
    onUpdated: event(),
    get: async (id) => {
      const t = state.tabs.find((x) => x.id === id)
      if (!t) throw new Error(`Invalid tab ID: ${id}`)
      return { ...t }
    },
  },
  storage: { session: fakeStorage() },
  webRequest: Object.fromEntries(
    [
      'onBeforeRequest',
      'onSendHeaders',
      'onResponseStarted',
      'onBeforeRedirect',
      'onCompleted',
      'onErrorOccurred',
    ].map((e) => [e, event()]),
  ),
})
const wr = browser.webRequest
let reqId = 0
let clockMs = Date.UTC(2026, 10, 17, 12)
// One request, as Firefox reports it: started, its headers sent, then as
// end says: a redirect; a response that starts (status and headers) and
// completes ("done"), is cut short ("cut") or goes on ("streaming"); a
// failure before any response ("failed"); or nothing yet ("open").
// Returns its requestId.
function fireRequest(
  tabId,
  url,
  {
    method = 'GET',
    type = 'xmlhttprequest',
    sent = [],
    got = [],
    status = 200,
    error,
    redirect,
    cache = false,
    ms = 5,
    id = String(++reqId),
    frameId = 0,
    parentFrameId = frameId ? 0 : -1,
    originUrl,
    end = 'done',
  } = {},
) {
  const from = { frameId, parentFrameId, ...(originUrl ? { originUrl } : {}) }
  const base = { requestId: id, tabId, url, method, type, ...from }
  wr.onBeforeRequest.fire({ ...base, timeStamp: (clockMs += 10) })
  wr.onSendHeaders.fire({ ...base, timeStamp: clockMs, requestHeaders: sent })
  const at = clockMs + ms
  if (end === 'redirect')
    wr.onBeforeRedirect.fire({
      ...base,
      timeStamp: at,
      statusCode: status,
      redirectUrl: redirect,
      responseHeaders: got,
      fromCache: false,
    })
  if (['done', 'cut', 'streaming'].includes(end))
    wr.onResponseStarted.fire({
      ...base,
      timeStamp: at - 1,
      statusCode: status,
      responseHeaders: got,
      fromCache: cache,
    })
  // With a listener at onResponseStarted, Firefox reports responseSize 0.
  if (end === 'done')
    wr.onCompleted.fire({ ...base, timeStamp: at, statusCode: status, fromCache: cache, responseSize: 0 })
  if (end === 'failed' || end === 'cut') wr.onErrorOccurred.fire({ ...base, timeStamp: at, error })
  return id
}
const listed = (params) =>
  networkRequests(params, {
    userOn: async (id) => (id === 1 ? 'is on this tab now' : 'is on tab 1 now, not this one'),
  })
const rowsOf = (text) => text.split('\n').filter((l) => /^\d\d:\d\d:\d\d\.\d{3} /.test(l))
// A row (without its time) and its header lines, by its address.
const block = (text, url) => {
  const lines = text.split('\n')
  const at = lines.findIndex((l) => /^\d\d:/.test(l) && l.endsWith(` ${url}`))
  const end = lines.findIndex((l, i) => i > at && !l.startsWith('  '))
  return [lines[at].slice(13), ...lines.slice(at + 1, end < 0 ? undefined : end)]
}

test('network: nothing is recorded until capture starts, and every request after', async () => {
  state.tabs = [
    { id: 1, windowId: 1, url: 'https://a.example/', title: 'A' },
    { id: 2, windowId: 1, url: 'https://b.example/', title: 'B' },
  ]
  fireRequest(1, 'https://a.example/before')
  await startCapture()
  fireRequest(1, 'https://a.example/after')
  const text = await listed({ tabId: 1 })
  const lines = text.split('\n')
  assert.equal(lines[0], 'The user is on this tab now.')
  assert.equal(lines[1], 'Tab 1: A')
  assert.match(
    lines[3],
    /^Captured since \d{4}-\d\d-\d\d \d\d:\d\d:\d\d, when Agent Bridge started or was turned on: requests from before then aren't known\.$/,
  )
  assert.deepEqual(
    rowsOf(text).map((l) => l.split(' ').at(-1)),
    ['https://a.example/after'],
  )
})

test('network: a row says when, method, status, type, MIME type, duration, Content-Length, marks and address', async () => {
  fireRequest(1, 'https://a.example/api', {
    method: 'POST',
    got: [
      { name: 'Content-Type', value: 'application/json; charset=utf-8' },
      { name: 'Content-Length', value: '1234' },
    ],
    ms: 42,
  })
  fireRequest(1, 'https://a.example/old', { status: 302, end: 'redirect', redirect: 'https://a.example/new' })
  fireRequest(1, 'https://a.example/gone', { status: 404 })
  fireRequest(1, 'https://down.example/', { end: 'failed', error: 'NS_ERROR_CONNECTION_REFUSED' })
  fireRequest(1, 'https://a.example/kept.css', { type: 'stylesheet', cache: true, frameId: 4 })
  fireRequest(1, 'https://a.example/slow', { end: 'open' })
  const rows = rowsOf(await listed({ tabId: 1 })).map((l) => l.slice(13))
  assert.deepEqual(rows.slice(1, 6), [
    'POST 200 xmlhttprequest application/json 42 ms Content-Length 1234 https://a.example/api',
    'GET 302 xmlhttprequest 5 ms https://a.example/old -> https://a.example/new',
    'GET 404 xmlhttprequest 5 ms https://a.example/gone',
    'GET failed NS_ERROR_CONNECTION_REFUSED xmlhttprequest 5 ms https://down.example/',
    'GET 200 stylesheet 5 ms (cache) (frame) https://a.example/kept.css',
  ])
  assert.match(rows[6], /^GET pending xmlhttprequest in flight \(\d+ ms so far\) https:\/\/a\.example\/slow$/)
})

test('network: headers: every one as sent and received, values whole, a repeated header once per value', async () => {
  const long = 't'.repeat(20_000)
  fireRequest(2, 'https://b.example/login', {
    sent: [
      { name: 'Cookie', value: 'sid=abc; theme=dark' },
      { name: 'Authorization', value: `Bearer ${long}` },
    ],
    // Firefox gives repeated Set-Cookie headers either way: one entry each, or one joined by line breaks.
    got: [
      { name: 'Set-Cookie', value: 'sid=new; HttpOnly\nlang=en' },
      { name: 'set-cookie', value: 'third=3' },
      { name: 'Content-Type', value: 'text/html' },
    ],
  })
  const text = await listed({ tabId: 2, headers: true })
  const at = text.split('\n').findIndex((l) => l.endsWith(' https://b.example/login'))
  assert.deepEqual(text.split('\n').slice(at + 1), [
    '  > Cookie: sid=abc; theme=dark',
    `  > Authorization: Bearer ${long}`,
    '  < Set-Cookie: sid=new; HttpOnly',
    '  < Set-Cookie: lang=en',
    '  < set-cookie: third=3',
    '  < Content-Type: text/html',
  ])
  assert.match(text, /; > a request header as sent, < a response header as received\.\n/)
  assert.ok(!(await listed({ tabId: 2 })).includes('> Cookie'), 'no headers unless asked')
})

test('network: urlPattern (a regular expression, ignoring case), failedOnly and limit, and what is left out', async () => {
  let text = await listed({ tabId: 1, urlPattern: 'A\\.EXAMPLE/(api|gone)' })
  assert.deepEqual(
    rowsOf(text).map((l) => l.split(' ').at(-1)),
    ['https://a.example/api', 'https://a.example/gone'],
  )
  assert.match(text, /\n2 of them match "A\\\\.EXAMPLE\/\(api\|gone\)"\.\n/)
  text = await listed({ tabId: 1, failedOnly: true })
  assert.deepEqual(
    rowsOf(text).map((l) => l.split(' ').at(-1)),
    ['https://a.example/gone', 'https://down.example/'],
  )
  text = await listed({ tabId: 1, limit: 2 })
  assert.deepEqual(
    rowsOf(text).map((l) => l.split(' ').at(-1)),
    ['https://a.example/kept.css', 'https://a.example/slow'],
  )
  assert.match(
    text,
    /\nShowing the newest 2: 5 more are left out; pass a larger limit \(up to 500\) or a narrower urlPattern to see them\.\n/,
  )
  await assert.rejects(
    listed({ tabId: 1, urlPattern: '(' }),
    (e) => e.code === 'BAD_PATTERN' && /^urlPattern isn't a valid regular expression: /.test(e.message),
  )
  // Defaults: 50 rows, or 10 with headers.
  for (let i = 0; i < 60; i++) fireRequest(2, `https://b.example/n${i}`)
  assert.equal(rowsOf(await listed({ tabId: 2 })).length, 50)
  assert.equal(rowsOf(await listed({ tabId: 2, headers: true })).length, 10)
})

test('network: the newest 500 requests of a tab are kept, and the result says how many were dropped', async () => {
  state.tabs.push({ id: 3, windowId: 1, url: 'https://c.example/', title: 'C' })
  for (let i = 0; i < MAX_ROWS + 20; i++) fireRequest(3, `https://c.example/r${i}`)
  const text = await listed({ tabId: 3, limit: 500 })
  const rows = rowsOf(text)
  assert.equal(rows.length, 500)
  assert.ok(rows[0].endsWith('/r20') && rows.at(-1).endsWith(`/r${MAX_ROWS + 19}`))
  assert.match(
    text,
    /\nKept for this tab: 500 requests, about \d+ KB; 20 older ones were dropped \(the newest 500 per tab, and about 4 MB of them, are kept\)\.\n/,
  )
})

test("network: a huge header doesn't defeat the bound: older rows go past about 4 MB, the newest is kept whole", async () => {
  state.tabs.push({ id: 4, windowId: 1, url: 'https://d.example/', title: 'D' })
  for (let i = 0; i < 3; i++) fireRequest(4, `https://d.example/small${i}`)
  const huge = 'x'.repeat(MAX_BYTES / 2 + 1000)
  for (let i = 0; i < 3; i++)
    fireRequest(4, `https://d.example/huge${i}`, { got: [{ name: 'X-Huge', value: huge }] })
  const text = await listed({ tabId: 4, headers: true, limit: 500 })
  assert.deepEqual(
    rowsOf(text).map((l) => l.split(' ').at(-1)),
    ['https://d.example/huge2'],
  )
  assert.ok(text.includes(`  < X-Huge: ${huge}\n`) || text.endsWith(`  < X-Huge: ${huge}`))
  assert.match(text, /\nKept for this tab: 1 request, about 2\.0 MB; 5 older ones were dropped/)
})

test('network: clear forgets the finished rows and keeps those in flight, which then end as usual', async () => {
  const id = fireRequest(1, 'https://a.example/waiting', { end: 'open' })
  let text = await listed({ tabId: 1, clear: true, limit: 1 })
  assert.match(text, /\nCleared: 6 finished requests are gone; 2 still in flight stay\.\n/)
  wr.onResponseStarted.fire({
    requestId: id,
    tabId: 1,
    url: 'https://a.example/waiting',
    timeStamp: clockMs + 20,
    statusCode: 201,
    responseHeaders: [{ name: 'Content-Length', value: '10' }],
  })
  wr.onCompleted.fire({
    requestId: id,
    tabId: 1,
    url: 'https://a.example/waiting',
    timeStamp: clockMs + 30,
    statusCode: 201,
    responseSize: 0,
  })
  text = await listed({ tabId: 1 })
  assert.deepEqual(
    rowsOf(text)
      .map((l) => l.slice(13))
      .filter((l) => !l.includes('in flight')),
    ['GET 201 xmlhttprequest 30 ms Content-Length 10 https://a.example/waiting'],
  )
})

test('network: tab -1 holds requests tied to no tab, saying which script made each', async () => {
  fireRequest(-1, 'https://a.example/sync', { originUrl: 'https://a.example/sw.js' })
  const text = await listed({ tabId: -1 })
  assert.match(text, /^Tab -1: requests Firefox ties to no tab/)
  assert.ok(!text.includes('The user '))
  assert.ok(rowsOf(text)[0].endsWith(' (from https://a.example/sw.js) https://a.example/sync'), text)
})

test("network: a tab's rows go when it closes or is unloaded; a tab that doesn't exist gets Firefox's error", async () => {
  browser.tabs.onRemoved.fire(3, {})
  browser.tabs.onUpdated.fire(4, { discarded: true }, {})
  assert.match(await listed({ tabId: 4 }), /\nNo requests kept for this tab since then\.\n/)
  assert.match(
    await listed({ tabId: 1 }),
    /\nIn all, the add-on keeps \d+ requests for 3 tabs, about \d+ KB\.\n/,
  ) // 1, 2 and -1
  state.tabs = state.tabs.filter((t) => t.id !== 3)
  await assert.rejects(listed({ tabId: 3 }), /Invalid tab ID: 3/)
})

test("network: a response's status and headers come as it starts: a request in flight, or cut short, has them", async () => {
  state.tabs.push({ id: 5, windowId: 1, url: 'https://e.example/', title: 'E' })
  const got = [
    { name: 'Content-Type', value: 'text/event-stream' },
    { name: 'X-Observed', value: 'yes' },
  ]
  fireRequest(5, 'https://e.example/cut', { got, end: 'cut', error: 'NS_BINDING_ABORTED' })
  const id = fireRequest(5, 'https://e.example/events', { got, end: 'streaming' })
  let text = await listed({ tabId: 5, headers: true })
  assert.deepEqual(block(text, 'https://e.example/cut'), [
    'GET 200 failed NS_BINDING_ABORTED xmlhttprequest text/event-stream 5 ms https://e.example/cut',
    '  < Content-Type: text/event-stream',
    '  < X-Observed: yes',
  ])
  const live = block(text, 'https://e.example/events')
  assert.match(
    live[0],
    /^GET 200 xmlhttprequest text\/event-stream in flight \(\d+ ms so far\) https:\/\/e\.example\/events$/,
  )
  assert.deepEqual(live.slice(1), ['  < Content-Type: text/event-stream', '  < X-Observed: yes'])
  // It ends in the same row.
  wr.onCompleted.fire({
    requestId: id,
    tabId: 5,
    url: 'https://e.example/events',
    timeStamp: clockMs + 900,
    statusCode: 200,
    responseSize: 0,
  })
  text = await listed({ tabId: 5, urlPattern: 'events' })
  assert.deepEqual(
    rowsOf(text).map((l) => l.slice(13)),
    ['GET 200 xmlhttprequest text/event-stream 900 ms https://e.example/events'],
  )
})

test("network: a closed tab's request events that come after it closed leave nothing behind", async () => {
  state.tabs.push({ id: 6, windowId: 1, url: 'https://f.example/', title: 'F' })
  const count = async () =>
    /\nIn all, the add-on keeps (\d+ requests? for \d+ tabs?)/.exec(await listed({ tabId: 1 }))[1]
  const before = await count()
  browser.tabs.onRemoved.fire(6, {})
  // Its load's events, all of them after onRemoved.
  fireRequest(6, 'https://f.example/', { type: 'main_frame', end: 'streaming' })
  fireRequest(6, 'https://f.example/late', { end: 'open' })
  assert.equal(await count(), before)
  state.tabs = state.tabs.filter((t) => t.id !== 6)
  // The closed ids remembered are bounded: after MAX_CLOSED more closes the
  // oldest is forgotten (its late events would count again), the newest isn't.
  for (let id = 1000; id < 1000 + MAX_CLOSED; id++) browser.tabs.onRemoved.fire(id, {})
  fireRequest(1000 + MAX_CLOSED - 1, 'https://f.example/late-newest')
  assert.equal(await count(), before)
  fireRequest(6, 'https://f.example/late-oldest')
  assert.notEqual(await count(), before)
  browser.tabs.onRemoved.fire(6, {})
  assert.equal(await count(), before)
})

test('network: an unloaded tab has no requests until it is loaded again, whatever comes late', async () => {
  state.tabs.push({ id: 8, windowId: 1, url: 'https://h.example/', title: 'H' })
  const asked = async () => rowsOf(await listed({ tabId: 8 })).map((l) => l.split(' ').at(-1))
  fireRequest(8, 'https://h.example/', { type: 'main_frame' })
  browser.tabs.onUpdated.fire(8, { discarded: true }, {})
  fireRequest(8, 'https://h.example/favicon.ico', { type: 'image' })
  assert.deepEqual(await asked(), [])
  browser.tabs.onUpdated.fire(8, { discarded: false }, {})
  fireRequest(8, 'https://h.example/again', { type: 'main_frame' })
  assert.deepEqual(await asked(), ['https://h.example/again'])
  browser.tabs.onRemoved.fire(8, {})
})

test('network: turned off, capture stops and its rows go; a background restarted while on says its rows were lost', async () => {
  stopCapture()
  fireRequest(2, 'https://b.example/while-off')
  assert.ok(!browser.storage.session.data.capturing)
  await startCapture()
  let text = await listed({ tabId: 2 })
  assert.match(text, /when Agent Bridge started or was turned on/)
  assert.match(text, /\nNo requests kept for this tab since then\.\n/)
  // A new copy of the script, as after the background stopped while on.
  assert.ok(browser.storage.session.data.capturing > 0)
  stopCapture()
  browser.storage.session.data.capturing = Date.now() - 60_000 // as a script that stopped while capturing leaves it

  await again.startCapture()
  text = await again.networkRequests({ tabId: 2 }, { userOn: async () => 'is on this tab now' })
  assert.match(
    text,
    /\nCaptured since [-\d: ]+, when the add-on's background restarted: the requests it had kept were lost\.\n/,
  )
  again.stopCapture()
})

test('network: when a tab got the last answer its page may show, of those asked for since then', async () => {
  await startCapture()
  const since = clockMs + 1
  for (const [tabId, options, expected] of [
    [70, { end: 'open' }, Infinity],
    [71, { end: 'open', type: 'sub_frame' }, Infinity],
    [79, { end: 'open', type: 'script' }, Infinity],
    [80, { end: 'open', type: 'stylesheet' }, Infinity],
    [72, { end: 'streaming' }, 3000], // may never end
    [73, { end: 'done' }, 5],
    [74, { end: 'failed', error: 'NS_ERROR' }, 5],
    [75, { end: 'open', type: 'image' }],
    [76, { end: 'open', type: 'websocket' }],
  ]) {
    fireRequest(tabId, 'https://a.example/' + tabId, options)
    const start = clockMs
    assert.equal(lastAnswer(tabId, since), expected ? start + expected : -Infinity, JSON.stringify(options))
    assert.equal(lastAnswer(tabId, start + 1), -Infinity, 'asked for before then')
  }
  // What the page itself asked for can be told from what the frames in it did.
  const own = (options) => {
    const tabId = 90 + reqId
    fireRequest(tabId, 'https://a.example/', { ...options, end: 'open' })
    assert.equal(lastAnswer(tabId, since), Infinity)
    return lastAnswer(tabId, since, { own: true }) === Infinity
  }
  assert.equal(own({ frameId: 0 }), true)
  assert.equal(own({ frameId: 3 }), false)
  assert.equal(own({ frameId: 3, parentFrameId: 0, type: 'sub_frame' }), true)
  assert.equal(own({ frameId: 4, parentFrameId: 3, type: 'sub_frame' }), false)

  const id = fireRequest(77, 'https://a.example/hop', { end: 'redirect', redirect: 'https://a.example/next' })
  fireRequest(78, 'https://a.example/', { end: 'open' })
  fireRequest(77, 'https://a.example/next', { end: 'open', id })
  assert.equal(lastAnswer(77, since), Infinity)
  assert.equal(lastAnswer(81, since), -Infinity, 'a tab that asked for nothing')

  // A request counts for a minute, even if the history has dropped it or was cleared.
  const start = clockMs
  for (let i = 0; i < MAX_ROWS; i++) fireRequest(77, 'https://a.example/' + i, { type: 'image' })
  state.tabs.push({ id: 77, windowId: 1, url: 'https://a.example/', title: 'A' })
  assert.match(await listed({ tabId: 77, clear: true }), /2 older ones were dropped[^]*\nCleared: 500 /)
  assert.equal(lastAnswer(77, since), Infinity)
  wr.onResponseStarted.fire({ requestId: id })
  for (const [ms, ...expected] of [
    [59_999, -Infinity, start + 3000], // the one before it is that old
    [60_000, -Infinity, -Infinity],
  ]) {
    clockMs = start + ms - 10 // a request comes 10 ms after the one before
    fireRequest(81, 'https://a.example/')
    assert.deepEqual([lastAnswer(78, since), lastAnswer(77, since)], expected)
  }
  stopCapture()
  assert.equal(lastAnswer(81, since), -Infinity)
})
