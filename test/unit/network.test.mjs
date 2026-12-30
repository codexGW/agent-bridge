import assert from 'node:assert/strict'
import { mock, test } from 'node:test'
import { FOR_MS, MAX_BODY, MAX_KEPT } from '../../extension/bodies.js'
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
// As Firefox does, it goes by the tab and the types that a listener was added for.
const event = () => {
  const on = new Map() // listener -> [filter, options]
  return {
    on,
    addListener: (fn, ...how) => on.set(fn, how),
    removeListener: (fn) => on.delete(fn),
    fire: (d, ...more) => {
      for (const [fn, [{ tabId = d.tabId, types } = {}]] of [...on])
        if (tabId === d.tabId && (!types || types.includes(d.type))) fn(d, ...more)
    },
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
      'onHeadersReceived',
      'onResponseStarted',
      'onBeforeRedirect',
      'onCompleted',
      'onErrorOccurred',
    ].map((e) => [e, event()]),
  ),
})
const wr = browser.webRequest
// Responses that pass through the add-on: what the page gets of each, and as in Firefox, which
// calls fit where it is.
const filters = []
wr.filterResponseData = (requestId) => {
  const to = (status, ...from) => {
    assert.ok(from.includes(f.status), `${status} while ${f.status}`)
    f.status = status
  }
  const f = {
    requestId,
    status: 'uninitialized',
    page: [],
    write: (data) => (to('transferringdata', 'transferringdata'), f.page.push(data)),
    disconnect: () => to('disconnected', 'transferringdata', 'finishedtransferringdata'),
    close: () => to('closed', 'transferringdata', 'finishedtransferringdata'),
    start: () => (to('transferringdata', 'uninitialized'), f.onstart({})),
    piece: (data) => (f.status === 'transferringdata' ? f.ondata({ data }) : f.page.push(data)),
    stop: () => f.status === 'transferringdata' && (to('finishedtransferringdata', f.status), f.onstop({})),
  }
  filters.push(f)
  return f
}
let reqId = 0
let clockMs = Date.UTC(2026, 10, 17, 12)
// One request, as Firefox reports it: started, its headers sent, then as
// end says: a redirect; a response that starts (status and headers) and
// completes ("done"), is cut short ("cut") or goes on ("streaming"); a
// failure before any response ("failed"); or nothing yet ("open"). body is
// what it sends, and pieces are what the page is to get, through the filters
// put in the way. Returns its requestId.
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
    body = null,
    pieces = [],
  } = {},
) {
  const from = { frameId, parentFrameId, ...(originUrl ? { originUrl } : {}) }
  const base = { requestId: id, tabId, url, method, type, ...from }
  wr.onBeforeRequest.fire({ ...base, timeStamp: (clockMs += 10), requestBody: body })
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
  if (!['failed', 'open'].includes(end))
    wr.onHeadersReceived.fire({
      ...base,
      statusCode: status,
      responseHeaders: redirect ? [...got, { name: 'Location', value: redirect }] : got,
    })
  const passes = filters.filter((f) => f.requestId === id && f.status === 'uninitialized')
  for (const f of passes) f.start()
  for (const piece of pieces) for (const f of passes) f.piece(piece)
  if (end !== 'streaming') for (const f of passes) f.stop()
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

test('network: a request that Firefox sends again to sign in stays in its row, which ends with the answer', async () => {
  const url = 'https://b.example/signed'
  const id = fireRequest(2, url, { sent: [{ name: 'Accept', value: '*/*' }], end: 'open' })
  fireRequest(2, url, { id, sent: [{ name: 'Authorization', value: 'Basic YQ==' }], ms: 7 })
  const text = await listed({ tabId: 2, headers: true, clear: true, urlPattern: 'signed' })
  assert.equal(rowsOf(text).length, 1)
  assert.deepEqual(block(text, url), [
    `GET 200 xmlhttprequest 17 ms (sent again to sign in) ${url}`,
    '  > Authorization: Basic YQ==',
  ])
  assert.equal(rowsOf(await listed({ tabId: 2 })).length, 0)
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

// ---------- bodies ----------
const utf8 = (text) => new TextEncoder().encode(text).buffer
const é = new Uint8Array([0xe9]).buffer // in some charsets
const type = (value) => [{ name: 'content-type', value }]
const JSON_TYPE = type('application/json')
const NONE = '  < body: empty, or kept from the page by its CORS or Content-Encoding headers'
const api = 'https://b.example/api'
const raw = (...parts) => ({ raw: parts.map((p) => (typeof p === 'string' ? { bytes: utf8(p) } : p)) })
const perTab = () =>
  [wr.onBeforeRequest, wr.onHeadersReceived].flatMap((e) =>
    [...e.on.values()].filter(([where]) => where.tabId !== undefined),
  )

test('bodies: kept from the first call that asks for them, for its tab alone', async () => {
  mock.timers.enable({ apis: ['setTimeout'] }) // until the last of these
  await startCapture()
  const sends = {
    method: 'POST',
    body: raw('{"a":', '1}'),
    got: JSON_TYPE,
    pieces: [utf8('{"b":'), utf8('2}')],
  }
  fireRequest(2, api, sends)
  let text = await listed({ tabId: 2, bodies: true })
  assert.match(
    text,
    /\nBodies are kept for this tab from now on, until 15 minutes after the last call with bodies: true\. Make the requests again to see theirs\.\n/,
  )
  assert.equal(block(text, api).length, 1)
  assert.equal(filters.length, 0)
  const where = { urls: ['<all_urls>'], tabId: 2 }
  assert.deepEqual(perTab(), [
    [where, ['requestBody']],
    [
      { ...where, types: ['main_frame', 'sub_frame', 'xmlhttprequest', 'json', 'other'] },
      ['blocking', 'responseHeaders'],
    ],
  ])
  fireRequest(1, 'https://a.example/api', sends)
  fireRequest(2, `${api}?2`, sends)
  assert.equal(filters.length, 1)
  assert.deepEqual([filters[0].page, filters[0].status], [sends.pieces, 'closed'])
  text = await listed({ tabId: 2, bodies: true })
  const since = /\nBodies kept since \d\d:(\d\d):(\d\d\.\d{3})\.\n/.exec(text)
  assert.ok((Date.now() / 1000 - since[1] * 60 - since[2] + 3600) % 3600 < 5, text)
  assert.deepEqual(block(text, `${api}?2`).slice(1), [
    '  > body (7 characters): {"a":1}',
    '  < body (7 characters): {"b":2}',
  ])
  assert.equal(perTab().length, 2)
  text = await listed({ tabId: 2, headers: true })
  assert.ok(!text.includes('> body') && !text.includes('Bodies'), text)
  // Each comes after its headers.
  text = await listed({ tabId: 2, headers: true, bodies: true, urlPattern: '2$' })
  assert.deepEqual(block(text, `${api}?2`).slice(1), [
    '  < content-type: application/json',
    '  > body (7 characters): {"a":1}',
    '  < body (7 characters): {"b":2}',
  ])
  for (let i = 0; i < 12; i++) fireRequest(2, `https://b.example/more${i}`)
  assert.equal(rowsOf(await listed({ tabId: 2, bodies: true })).length, 10)
})

test('bodies: what a request sent, as Firefox gives it', async () => {
  for (const [body, ...lines] of [
    [null],
    [
      { formData: { user: ['ada'], file: ['a.txt'] } },
      '  > form (33 characters): {"user":["ada"],"file":["a.txt"]}',
    ],
    [raw('one\ntwo'), '  > body (7 characters): one\ntwo'],
    [raw({ bytes: new Uint8Array([1, 0, 2]).buffer }), '  > body: 3 bytes, not text'],
    // A last character whose bytes aren't all there, and one that was cut.
    [raw('a=', { bytes: utf8('é').slice(0, 1) }), '  > body (3 characters): a=\ufffd'],
    [
      raw('the start', { bytes: utf8('é').slice(0, 1), truncated: true, originalSize: 99 }),
      '  > body (the first 9 characters): the start',
    ],
    [raw({ file: '<file>' }), '  > body: a file, which Firefox does not show'],
    [
      raw('before ', { file: '<file>' }, ' after'),
      '  > body (13 characters, and a file, which Firefox does not show): before  after',
    ],
    [raw(''), '  > body: empty'],
    // A form without a field, or one that came as a stream.
    [{ formData: {} }, '  > form: empty, or over 1 MiB, which Firefox does not show'],
    [
      { error: 'The request body is streamed and cannot be read' },
      '  > body: The request body is streamed and cannot be read',
    ],
  ]) {
    fireRequest(2, 'https://b.example/sent', {
      method: 'POST',
      body,
      status: 302,
      end: 'redirect',
      redirect: api,
    })
    const text = await listed({ tabId: 2, bodies: true, limit: 1 })
    const at = text.split('\n').findIndex((l) => l.includes(' https://b.example/sent '))
    assert.equal(
      text
        .split('\n')
        .slice(at + 1)
        .join('\n'),
      lines.join('\n'),
    )
  }
  // In the charset that its header names, which a form's fields no longer have.
  const cyrillic = { method: 'POST', sent: type('text/plain; charset=windows-1251') }
  fireRequest(2, api, { ...cyrillic, body: raw({ bytes: é }) })
  fireRequest(2, api, { ...cyrillic, body: { formData: { a: ['é'] } } })
  assert.deepEqual(
    (await listed({ tabId: 2, bodies: true, limit: 2 })).split('\n').filter((l) => l.startsWith('  > ')),
    ['  > body (1 character): й', '  > form (11 characters): {"a":["é"]}'],
  )
})

test('bodies: what came back, in any charset, and what is none or no text', async () => {
  const UNTOLD = "; it broke off there, which the page isn't told while bodies are kept"
  const breaks = { got: JSON_TYPE, end: 'cut', error: 'NS_ERROR_NET_PARTIAL_TRANSFER' }
  const moved = [...JSON_TYPE, { name: 'Location', value: '/there' }]
  const asks = (...values) => [...JSON_TYPE, ...values.map((value) => ({ name: 'WWW-Authenticate', value }))]
  const signsIn = '  < body: not kept, since Firefox may sign in and get the page another answer'
  for (const [how, ...lines] of [
    [{ got: [], pieces: [utf8('no type')] }, '  < body (7 characters): no type'],
    [
      { got: type('text/html'), type: 'main_frame', pieces: [utf8('<p>\n</p>')] },
      '  < body (8 characters): <p>\n</p>',
    ],
    [{ got: type('text/plain; charset=iso-8859-1'), pieces: [é] }, '  < body (1 character): é'],
    [{ got: type('text/plain; CHARSET="Windows-1251"; x=y'), pieces: [é] }, '  < body (1 character): й'],
    [{ got: type('text/plain;charset=windows-1251;x=y'), pieces: [é] }, '  < body (1 character): й'],
    [
      { got: type('text/plain; nocharset=utf-8;charset=iso-8859-1, text/plain'), pieces: [é] },
      '  < body (1 character): é',
    ],
    [{ got: type('text/plain; charset=none'), pieces: [utf8('é')] }, '  < body (1 character): é'],
    [{ got: type('text/plain; charset = windows-1251'), pieces: [é] }, '  < body (1 character): \ufffd'],
    [
      { got: type('text/plain; log="x\\";charset=utf-8"; charset=windows-1251'), pieces: [é] },
      '  < body (1 character): й',
    ],
    [{ got: type('text/plain; log=";charset=windows-1251'), pieces: [é] }, '  < body (1 character): \ufffd'],
    [
      { got: type('text/plain; charset=windows-1251; charset=utf-8'), pieces: [é] },
      '  < body (1 character): й',
    ],
    // A character whose bytes come in two pieces, and one that is no UTF-8.
    [{ got: JSON_TYPE, pieces: [utf8('é').slice(0, 1), utf8('é').slice(1)] }, '  < body (1 character): é'],
    [{ got: JSON_TYPE, pieces: [é, utf8('!')] }, '  < body (2 characters): \ufffd!'],
    // One that isn't all there at the end, or not yet.
    [{ got: JSON_TYPE, pieces: [utf8('aé').slice(0, 2)] }, '  < body (2 characters): a\ufffd'],
    [
      { got: JSON_TYPE, pieces: [utf8('aé').slice(0, 2)], end: 'streaming' },
      '  < body (1 character, more may come): a',
    ],
    [{ got: JSON_TYPE, pieces: [new Uint8Array([0, 1]).buffer] }, '  < body: 2 bytes, not text'],
    [{ got: JSON_TYPE }, NONE],
    [{ got: JSON_TYPE, status: 500, pieces: [utf8('why')] }, '  < body (3 characters): why'],
    [{ got: JSON_TYPE, status: 300, pieces: [utf8('which')] }, '  < body (5 characters): which'],
    [{ got: moved, status: 201, pieces: [utf8('made')] }, '  < body (4 characters): made'],
    [{ got: moved, status: 409, pieces: [utf8('there')] }, '  < body (5 characters): there'],
    [{ got: JSON_TYPE, status: 302, pieces: [utf8('where')] }, '  < body (5 characters): where'],
    ...[300, 305, 306, 399].map((status) => [
      { got: moved, status, pieces: [utf8('there')] },
      '  < body (5 characters): there',
    ]),
    // A filter put there would get what comes back once Firefox has signed in.
    ...['Basic realm="x"', 'digest realm="x", nonce="y"', 'NTLM', 'Negotiate abc', 'Basic'].map((value) => [
      { got: asks(value), status: 401, passes: 0 },
      signsIn,
    ]),
    [{ got: asks('Bearer realm="x"', 'Basic realm="x"'), status: 401, passes: 0 }, signsIn],
    [{ got: asks('Bearer realm="x"\nBasic realm="x"'), status: 401, passes: 0 }, signsIn],
    [{ got: asks('Bearer realm="x", Basic realm="x"'), status: 401, passes: 0 }, signsIn],
    [{ got: asks('Basic realm="x"'), status: 401, end: 'streaming', passes: 0 }, signsIn],
    [
      {
        got: [...JSON_TYPE, { name: 'Proxy-Authenticate', value: 'Basic realm="x"' }],
        status: 407,
        passes: 0,
      },
      signsIn,
    ],
    [{ got: asks('Bearer digest="x",NTLM,Bearer'), status: 401, passes: 0 }, signsIn],
    // It knows no other way.
    ...[
      ['Bearer realm="the \\", basic users", scope=basic', 'Basics x'],
      ['Bearer realm="x", digest="y"'],
      ['Bearer realm="x", basic = y'],
      ['Basic-Test realm="x"'],
    ].map((values) => [
      { got: asks(...values), status: 401, pieces: [utf8('why')] },
      '  < body (3 characters): why',
    ]),
    [{ got: JSON_TYPE, status: 401, pieces: [utf8('why')] }, '  < body (3 characters): why'],
    [{ got: asks('Basic realm="x"'), status: 403, pieces: [utf8('why')] }, '  < body (3 characters): why'],
    [{ got: asks('Basic realm="x"'), status: 407, pieces: [utf8('why')] }, '  < body (3 characters): why'],
    [{ got: type('multipart/mixed; boundary=x'), pieces: [utf8('--x')] }, '  < body (3 characters): --x'],
    [
      { got: JSON_TYPE, body: raw('ask'), pieces: [utf8('so ')], end: 'streaming' },
      '  > body (3 characters): ask',
      '  < body (3 characters, more may come): so ',
    ],
    [{ got: null, pieces: [utf8('no headers')] }, '  < body (10 characters): no headers'],
    [{ got: JSON_TYPE, end: 'streaming' }],
    [
      { got: JSON_TYPE, pieces: [utf8('half')], end: 'cut', error: 'NS_BINDING_ABORTED' },
      '  < body (4 characters): half',
    ],
    // A script that waits for it isn't told that it broke off, but Firefox itself is of a page.
    [{ ...breaks, pieces: [utf8('half')] }, `  < body (4 characters${UNTOLD}): half`],
    [{ ...breaks, pieces: [new Uint8Array(3).buffer] }, `  < body: 3 bytes, not text${UNTOLD}`],
    [{ ...breaks, type: 'sub_frame', pieces: [utf8('half')] }, '  < body (4 characters): half'],
    // Refused: the row says why.
    [{ got: JSON_TYPE, end: 'cut', error: 'NS_ERROR_DOM_CORP_FAILED' }],
    // None that may hold text, or that need not wait for us.
    [{ got: JSON_TYPE, method: 'HEAD', passes: 0 }],
    ...[301, 302, 303, 307, 308].map((status) => [{ got: moved, status, passes: 0 }]),
    [{ got: JSON_TYPE, status: 204, passes: 0 }],
    [{ got: JSON_TYPE, status: 205, passes: 0 }],
    [{ got: JSON_TYPE, status: 304, passes: 0 }],
    [{ got: [{ name: 'Content-Type', value: 'image/png' }], passes: 0 }],
    [{ got: type('application/octet-stream; name="a.json"'), passes: 0 }],
    [{ got: type('application/vnd.openxmlformats-officedocument.wordprocessingml.document'), passes: 0 }],
    [{ got: type('application/vnd.oasis.opendocument.text'), passes: 0 }],
    [{ got: type('multipart/x-mixed-replace; boundary=x'), passes: 0 }],
    [{ got: type('text/javascript'), type: 'script', passes: 0 }],
    [{ got: type('text/css'), type: 'stylesheet', passes: 0 }],
    [{ got: type('image/svg+xml'), type: 'image', passes: 0 }],
  ]) {
    filters.length = 0
    fireRequest(2, 'https://b.example/got', how)
    const text = await listed({ tabId: 2, bodies: true, limit: 1 })
    const what = JSON.stringify(how)
    assert.deepEqual(text.split(' https://b.example/got')[1], ['', ...lines].join('\n'), what)
    assert.equal(filters.length, how.passes ?? 1, what)
    assert.deepEqual(filters[0]?.page ?? [], how.pieces ?? [], what)
  }
  filters.length = 0
  for (const mime of [
    'text/csv',
    'APPLICATION/JSON',
    'application/ld+json',
    'application/xhtml+xml',
    'application/javascript',
    'application/x-www-form-urlencoded',
    'application/yaml',
    'application/graphql',
  ])
    fireRequest(2, api, { got: [{ name: 'Content-Type', value: mime }] })
  assert.equal(filters.length, 8)
  // A response that becomes a download never starts to pass, and none of it is known.
  filters.length = 0
  const id = fireRequest(2, 'https://b.example/file', { end: 'open' })
  const headers = {
    requestId: id,
    tabId: 2,
    type: 'main_frame',
    statusCode: 200,
    responseHeaders: type('text/csv'),
  }
  wr.onHeadersReceived.fire(headers)
  filters[0].onerror?.({})
  wr.onCompleted.fire({ requestId: id, tabId: 2, statusCode: 200, timeStamp: clockMs })
  assert.equal(block(await listed({ tabId: 2, bodies: true }), 'https://b.example/file').length, 1)
  // With two in the way, as of a copy that is asked for in part, the body is there once.
  const twice = fireRequest(2, 'https://b.example/twice', { end: 'open' })
  for (const statusCode of [401, 200]) wr.onHeadersReceived.fire({ ...headers, requestId: twice, statusCode })
  const both = filters.filter((f) => f.requestId === twice)
  for (const f of both) f.start()
  for (const f of both) f.piece(utf8('in'))
  assert.equal(
    block(await listed({ tabId: 2, bodies: true }), 'https://b.example/twice')[1],
    '  < body (2 characters, more may come): in',
  )
  // Of several under way each gets its own, and one from before the capture none.
  filters.length = 0
  const [one] = ['one', 'two'].map((x) => fireRequest(2, `https://b.example/${x}`, { end: 'open' }))
  wr.onHeadersReceived.fire({ ...headers, requestId: 'unknown' })
  wr.onHeadersReceived.fire({ ...headers, requestId: one })
  assert.deepEqual(
    filters.map((f) => f.requestId),
    [one],
  )
  filters[0].start()
  filters[0].piece(utf8('first'))
  const text = await listed({ tabId: 2, bodies: true })
  assert.equal(block(text, 'https://b.example/one')[1], '  < body (5 characters, more may come): first')
  assert.equal(block(text, 'https://b.example/two').length, 1)
})

test('bodies: of a request that Firefox sends again to sign in, what it sent and what the page got', async () => {
  const url = 'https://b.example/signed'
  const asks = {
    tabId: 2,
    type: 'xmlhttprequest',
    statusCode: 401,
    responseHeaders: [...type('text/html'), { name: 'WWW-Authenticate', value: 'Basic realm="x"' }],
  }
  const sends = { method: 'POST', body: raw('what is sent') }
  for (const [got, ...lines] of [
    [
      { got: type('text/plain; charset=windows-1251'), pieces: [é] },
      '  > body (12 characters): what is sent',
      '  < body (1 character): й',
    ],
    [{ got: type('application/octet-stream') }, '  > body (12 characters): what is sent'],
  ]) {
    filters.length = 0
    const id = fireRequest(2, url, { ...sends, end: 'open' })
    wr.onHeadersReceived.fire({ ...asks, requestId: id })
    assert.equal(filters.length, 0)
    fireRequest(2, url, { ...sends, ...got, id })
    assert.equal(filters.length, got.pieces ? 1 : 0)
    const text = await listed({ tabId: 2, bodies: true, clear: true, urlPattern: 'signed' })
    assert.equal(rowsOf(text).length, 1)
    assert.match(block(text, url)[0], /^POST 200 xmlhttprequest \S+ 15 ms \(sent again to sign in\) /)
    assert.deepEqual(block(text, url).slice(1), lines)
  }
})

test('bodies: up to maxChars of each are shown, and the first 1 MiB kept', async () => {
  const shows = async (more) => {
    const text = await listed({ tabId: 2, bodies: true, limit: 1, ...more })
    return text.split(` ${api}\n`)[1]
  }
  fireRequest(2, api, { got: JSON_TYPE, pieces: [utf8('é'.repeat(2001))] })
  assert.equal(await shows(), `  < body (2000 of 2001 characters, see maxChars): ${'é'.repeat(2000)}`)
  assert.equal(await shows({ maxChars: 2001 }), `  < body (2001 characters): ${'é'.repeat(2001)}`)
  assert.equal(await shows({ maxChars: 1 }), '  < body (1 of 2001 characters, see maxChars): é')
  const half = utf8('x'.repeat(MAX_BODY / 2))
  for (const [pieces, says, status] of [
    [[half, half], `3 of ${MAX_BODY} characters`, 'closed'],
    [[half, half, utf8('y'), utf8('z')], '3 of the first 1048576 characters', 'disconnected'],
    [[half, utf8('x'.repeat(MAX_BODY))], `3 of the first ${MAX_BODY} characters`, 'disconnected'],
  ]) {
    filters.length = 0
    fireRequest(2, api, { body: { raw: pieces.map((bytes) => ({ bytes })) }, got: JSON_TYPE, pieces })
    assert.equal(
      await shows({ maxChars: 3 }),
      `  > body (${says}, see maxChars): xxx\n  < body (${says}, see maxChars): xxx`,
    )
    // The page gets it all, and what is over goes past us.
    assert.deepEqual([filters[0].page, filters[0].status], [pieces, status])
  }
  // Past that the page is told if it breaks off.
  const over = [half, half, utf8('y')]
  fireRequest(2, api, { got: JSON_TYPE, pieces: over, end: 'cut', error: 'NS_ERROR_NET_RESET' })
  assert.equal(await shows({ maxChars: 1 }), '  < body (1 of the first 1048576 characters, see maxChars): x')
})

test('bodies: the oldest go once a tab has more than 16 MiB of them, their rows stay', async () => {
  await listed({ tabId: 2, bodies: false })
  await listed({ tabId: 2, bodies: true })
  const piece = utf8('x'.repeat(MAX_BODY))
  const most = MAX_KEPT / MAX_BODY
  fireRequest(2, `${api}?empty`, { got: JSON_TYPE })
  filters.length = 0
  fireRequest(2, `${api}?0`, { got: JSON_TYPE, pieces: [utf8('first')], end: 'streaming' })
  for (let i = 1; i <= most; i++) fireRequest(2, `${api}?${i}`, { got: JSON_TYPE, pieces: [piece] })
  const text = await listed({ tabId: 2, bodies: true, limit: 500, maxChars: 1 })
  assert.match(text, /\nBodies kept since [\d:.]+; older ones dropped: 1 \(about 16 MB are kept\)\.\n/)
  assert.deepEqual(
    [0, 1, most].map((i) => block(text, `${api}?${i}`).length),
    [1, 2, 2],
  )
  assert.equal(block(text, `${api}?empty`)[1], NONE) // to forget it would make no room
  // Its response is still coming: the browser goes on with it alone from the next piece on.
  filters[0].piece(utf8('second'))
  assert.equal(filters[0].status, 'disconnected')
  assert.equal(filters[0].page.length, 2)
  for (let i = 0; i < 2; i++) fireRequest(2, api, { got: JSON_TYPE, pieces: [piece] })
  assert.match(await listed({ tabId: 2, bodies: true }), /; older ones dropped: 3 /)
})

test('bodies: those of rows that leave the history go with them, also what is still to come', async () => {
  const piece = utf8('x'.repeat(MAX_BODY))
  const most = MAX_KEPT / MAX_BODY
  state.tabs.push({ id: 7, windowId: 1, url: 'https://b.example/', title: 'B too' })
  const asks = (more) => listed({ tabId: 7, bodies: true, limit: 500, maxChars: 1, ...more })
  const sends = { body: { raw: [{ bytes: piece }] } }
  const fill = () => {
    for (let i = 0; i < most / 2; i++) fireRequest(7, api, { ...sends, got: JSON_TYPE, pieces: [piece] })
  }
  const shown = (text) => text.split('\n').filter((l) => /^ {2}[<>] body \(1 of /.test(l)).length
  await asks()
  // Sent again to sign in, it still has what it sent once.
  fireRequest(7, api, { ...sends, id: fireRequest(7, api, { ...sends, end: 'open' }) })
  await asks({ clear: true })
  fill()
  let text = await asks({ clear: true })
  assert.ok(shown(text) === most && !text.includes('older ones dropped'), text.slice(0, 900))
  fill() // cleared, but only after that result
  text = await asks()
  assert.ok(shown(text) === most && !text.includes('older ones dropped'), text.slice(0, 900))
  // One on its way and one that has yet to start stay when the others are cleared, with what they have.
  await asks({ clear: true })
  filters.length = 0
  const going = { got: JSON_TYPE, pieces: [utf8('first')], end: 'streaming' }
  fireRequest(7, `${api}?on`, going)
  const waiting = fireRequest(7, `${api}?waiting`, { end: 'open' })
  wr.onHeadersReceived.fire({
    ...{ requestId: waiting, tabId: 7, type: 'xmlhttprequest', statusCode: 200 },
    responseHeaders: JSON_TYPE,
  })
  assert.equal(filters.length, 2)
  assert.match(
    await asks({ clear: true }),
    /\nCleared: 0 finished requests are gone; 2 still in flight stay\.\n/,
  )
  filters[0].piece(utf8('more'))
  assert.equal(
    block(await asks(), `${api}?on`)[1],
    '  < body (1 of 9 characters, see maxChars, more may come): f',
  )
  // Then 500 others push them out.
  const both = filters.slice()
  for (let i = 0; i < MAX_ROWS; i++) fireRequest(7, `${api}?${i}`)
  both[1].start()
  for (const f of both) f.piece(piece)
  assert.deepEqual(
    both.map((f) => [f.status, f.page.length]),
    [
      ['disconnected', 3],
      ['disconnected', 1],
    ],
  )
  fill()
  text = await asks()
  assert.ok(shown(text) === most && !text.includes('older ones dropped'), text.slice(0, 900))
  await asks({ bodies: false })
})

test('bodies: that ends when told to, 15 minutes after the last call for them, and with the tab or the capture', async () => {
  const later = async (ms) => mock.timers.tick(ms)
  const asks = (params) => listed({ tabId: 2, ...params })
  const first = { got: JSON_TYPE, pieces: [utf8('first')], end: 'streaming' }
  for (const [what, ends] of [
    ['told to', () => asks({ bodies: false })],
    [
      '15 minutes after the last call for them',
      async () => {
        await later(FOR_MS - 1)
        await asks({ bodies: true })
        await later(FOR_MS - 1)
        await asks()
        assert.equal(perTab().length, 2)
        await later(1)
      },
    ],
    ['the tab unloaded', () => browser.tabs.onUpdated.fire(2, { discarded: true }, {})],
    ['turned off', () => stopCapture()],
    ['the tab closed', () => browser.tabs.onRemoved.fire(2, {})],
  ]) {
    await startCapture()
    browser.tabs.onUpdated.fire(2, { discarded: false }, {})
    await asks({ bodies: false })
    await asks({ bodies: true, clear: true })
    filters.length = 0
    fireRequest(2, `${api}?on`, first)
    const waiting = fireRequest(2, `${api}?waiting`, { end: 'open' })
    wr.onHeadersReceived.fire({
      requestId: waiting,
      tabId: 2,
      type: 'xmlhttprequest',
      statusCode: 200,
      responseHeaders: JSON_TYPE,
    })
    assert.equal(filters.length, 2, what)
    await ends()
    assert.equal(perTab().length, 0, what)
    // Those on their way go past us from the next piece on.
    filters[1].start()
    for (const f of filters) f.piece(utf8('second'))
    assert.deepEqual(
      filters.map((f) => [f.status, f.page.length]),
      [
        ['disconnected', 2],
        ['disconnected', 1],
      ],
      what,
    )
    if (what === 'the tab closed') continue
    await startCapture()
    const text = await asks({ bodies: true })
    assert.match(text, /\nBodies are kept for this tab from now on/, what)
    assert.ok(!text.includes('< body'), what)
  }
  // Each tab has its own time, counted anew if it was turned off in between.
  const kept = () => perTab().map(([where]) => where.tabId)
  await listed({ tabId: 1, bodies: true })
  await later(60_000)
  assert.match(await listed({ tabId: 1, bodies: false }), /\nNo bodies are kept for this tab any more\.\n/)
  await listed({ tabId: -1, bodies: true })
  await listed({ tabId: 1, bodies: true })
  assert.deepEqual(kept(), [-1, 1, -1, 1])
  await listed({ tabId: 1, bodies: false })
  assert.deepEqual(kept(), [-1, -1])
  await later(60_000)
  await listed({ tabId: 1, bodies: true })
  await later(FOR_MS - 60_000)
  assert.deepEqual(kept(), [1, 1])
  await later(60_000)
  assert.deepEqual(kept(), [])
  mock.timers.reset()
  stopCapture()
})
