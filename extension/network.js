import { bodyLines, dropBodies, dropBodiesOf, FOR_MS, keepBodies, MAX_KEPT } from './bodies.js'
import { ERRORS } from './protocol.js'

// network_requests: every request the browser makes, as Firefox's webRequest
// events report it. The listeners only observe (none blocks or changes a
// request), and run while Agent Bridge is on, for every tab, frame and window
// the add-on is let into. What requests hold is for bodies.js. Requests Firefox
// ties to no tab (a service worker's, say) are kept under tab -1. Rows live in
// this script's memory only: the newest 500 per tab, and about 4 MB of them,
// dropped when the tab closes or the browser unloads it, and all of them when
// Agent Bridge is turned off.
export const MAX_ROWS = 500
export const MAX_BYTES = 4 << 20
const LIMIT = 50 // rows shown by default
const HEADERS_LIMIT = 10 // ...and with headers or bodies

const failure = (message, code) => Object.assign(new Error(message), code ? { code } : {})

const tabs = new Map() // tabId -> { rows (oldest first), bytes, dropped }
const open = new Map() // requestId -> its row while it is in flight
// Closed tabs, and unloaded ones until they are loaded again: events of their
// requests can come a moment later (for their icon, say), and must not bring their
// rows back. The newest 1,000 ids are remembered (Firefox doesn't reuse a tab id
// within a session).
export const MAX_CLOSED = 1000
const closed = new Set()

// The requests of the last minute whose answer a page may show (data, a script, a
// style sheet or a frame), for a call that waits for it. Kept apart from the rows,
// which have a bound and can be cleared. requestId -> { tabId, own (the page itself
// asked, not a frame in it), start, at (when the answer came, or is taken to have) }
const answers = new Map()
const SHOWN = ['xmlhttprequest', 'script', 'stylesheet', 'sub_frame']
function expect({ requestId, tabId, type, frameId, parentFrameId, timeStamp: start }) {
  if (!SHOWN.includes(type)) return
  // The oldest come first, and a call is over within a minute.
  for (const [id, a] of answers) {
    if (a.start > start - 60_000) break
    answers.delete(id)
  }
  answers.delete(requestId) // a redirect's next hop comes last
  const own = frameId === 0 || (type === 'sub_frame' && parentFrameId === 0)
  answers.set(requestId, { tabId, own, start, at: Infinity })
}

// Adds n bytes to a row, then drops the tab's oldest rows past the bound.
function grow(row, n) {
  const t = tabs.get(row.tabId)
  if (!t) return
  row.bytes += n
  t.bytes += n
  while (t.rows.length > MAX_ROWS || (t.bytes > MAX_BYTES && t.rows.length > 1)) {
    const gone = t.rows.shift()
    t.bytes -= gone.bytes
    t.dropped++
    dropBodiesOf(gone)
    if (open.get(gone.requestId) === gone) open.delete(gone.requestId)
  }
}

// A redirect's next hop comes as a new start with the same requestId: a row of its own. So
// does a request that Firefox sends again to sign in, but without an end: it stays in its row.
function onStart(d) {
  if (closed.has(d.tabId)) return
  expect(d)
  const before = open.get(d.requestId)
  if (before) return void (before.again = true)
  if (!tabs.has(d.tabId)) tabs.set(d.tabId, { rows: [], bytes: 0, dropped: 0 })
  const row = {
    requestId: d.requestId,
    tabId: d.tabId,
    start: d.timeStamp,
    method: d.method,
    url: d.url,
    type: d.type,
    frame: d.frameId > 0,
    bytes: 0,
  }
  if (d.tabId === -1 && d.originUrl) row.from = d.originUrl
  tabs.get(d.tabId).rows.push(row)
  open.set(d.requestId, row)
  grow(row, 200 + d.url.length + (row.from?.length ?? 0))
}
// Headers as "name: value" lines, every one, values whole. Firefox gives a
// repeated Set-Cookie either once per value or as one header, its values
// joined by line breaks: a line each, either way.
const keep = (row, key, headers) => {
  const text = (headers ?? [])
    .flatMap((h) =>
      String(h.value)
        .split(/\r?\n/)
        .map((v) => `${h.name}: ${v}`),
    )
    .join('\n')
  grow(row, text.length - (row[key]?.length ?? 0))
  row[key] = text
}
function onSent(d) {
  const row = open.get(d.requestId)
  if (row) keep(row, 'sent', d.requestHeaders)
}
// The response's status and headers, as Firefox hands the response on (at
// its first bytes of body, or its end) or as a redirect ends: a request in
// flight after that, or cut short, has them.
function answered(row, d) {
  if (d.statusCode > 0) row.status = d.statusCode
  if (!d.responseHeaders) return
  keep(row, 'got', d.responseHeaders)
  const header = (name) => d.responseHeaders.find((h) => h.name.toLowerCase() === name)?.value
  row.mime = header('content-type')?.split(';')[0].trim() || undefined
  row.length = header('content-length')
}
function onResponse(d) {
  // It may never end, as a stream's.
  const answer = answers.get(d.requestId)
  if (answer) answer.at = answer.start + 3000
  const row = open.get(d.requestId)
  if (row) answered(row, d)
}
function end(d, more) {
  const answer = answers.get(d.requestId)
  if (answer) answer.at = d.timeStamp
  const row = open.get(d.requestId)
  if (!row) return
  open.delete(d.requestId)
  Object.assign(row, { end: d.timeStamp, cache: d.fromCache === true, ...more })
  answered(row, d)
  if (more.redirect) grow(row, more.redirect.length)
}
const onRedirect = (d) => end(d, { redirect: d.redirectUrl })
const onDone = (d) => end(d, {})
const onFailed = (d) => end(d, { error: d.error || 'failed' })

// When a tab got the last answer its page may show, of those asked for since then:
// Infinity while one is awaited, -Infinity if there are none. own: only what the page
// itself asked for, its frames included.
export function lastAnswer(tabId, since, { own = false } = {}) {
  let last = -Infinity
  for (const a of answers.values())
    if (a.tabId === tabId && a.start >= since && (a.own || !own)) last = Math.max(last, a.at)
  return last
}

function forget(tabId) {
  dropBodies(tabId)
  tabs.delete(tabId)
  for (const [id, row] of open) if (row.tabId === tabId) open.delete(id)
}

function onRemoved(tabId) {
  closed.add(tabId)
  if (closed.size > MAX_CLOSED) closed.delete(closed.values().next().value) // the oldest
  forget(tabId)
}
const onUpdated = (tabId, { discarded }) => (discarded ? onRemoved(tabId) : closed.delete(tabId))

// ---------- on and off ----------
// With a listener at onResponseStarted, Firefox reports every responseSize
// as 0, so bytes received aren't known: the status and headers of a request
// in flight or cut short are worth more.
const ALL = { urls: ['<all_urls>'] }
const LISTENERS = [
  ['onBeforeRequest', onStart],
  ['onSendHeaders', onSent, ['requestHeaders']],
  ['onResponseStarted', onResponse, ['responseHeaders']],
  ['onBeforeRedirect', onRedirect, ['responseHeaders']],
  ['onCompleted', onDone],
  ['onErrorOccurred', onFailed],
]
let on = false
let starting = null
let since = null // { at, lost }: when capture began, and whether rows were lost then
// Added once the add-on knows it's on, never while the script starts, so
// Firefox doesn't wake a stopped background for requests while it's off.
// storage.session outlives this script, not the add-on: a capture still
// marked there means the background stopped and restarted while it was on.
export function startCapture() {
  if (on) return starting
  on = true
  starting = (async () => {
    const { capturing } = await browser.storage.session.get({ capturing: 0 }).catch(() => ({}))
    if (!on || since) return
    since = { at: Date.now(), lost: capturing > 0 }
    browser.tabs.onRemoved.addListener(onRemoved)
    browser.tabs.onUpdated.addListener(onUpdated, { properties: ['discarded'] })
    for (const [name, fn, extra] of LISTENERS)
      browser.webRequest[name].addListener(fn, ALL, ...(extra ? [extra] : []))
    browser.storage.session.set({ capturing: since.at }).catch(() => {})
  })()
  return starting
}
export function stopCapture() {
  on = false
  if (!since) return
  since = null
  for (const [name, fn] of LISTENERS) browser.webRequest[name].removeListener(fn)
  browser.tabs.onRemoved.removeListener(onRemoved)
  browser.tabs.onUpdated.removeListener(onUpdated)
  dropBodies()
  closed.clear()
  tabs.clear()
  open.clear()
  answers.clear()
  browser.storage.session.set({ capturing: 0 }).catch(() => {})
}

// ---------- the result ----------
const pad = (n, w = 2) => String(n).padStart(w, '0')
const clock = (t) => {
  const d = new Date(t)
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`
}
const day = (t) => {
  const d = new Date(t)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${clock(t).slice(0, 8)}`
}
const kb = (n) => (n < 1 << 20 ? `${Math.ceil(n / 1024)} KB` : `${(n / (1 << 20)).toFixed(1)} MB`)
const failed = (r) => !!r.error || r.status >= 400

function rowLine(r) {
  const outcome = r.error
    ? `${r.status ? `${r.status} ` : ''}failed ${r.error}`
    : (r.status ?? (r.end ? 'no-status' : 'pending'))
  const time =
    r.end !== undefined
      ? `${Math.round(r.end - r.start)} ms`
      : `in flight (${Math.round(Date.now() - r.start)} ms so far)`
  const marks = [
    r.again && '(sent again to sign in)',
    r.cache && '(cache)',
    r.frame && '(frame)',
    r.from && `(from ${r.from})`,
  ].filter(Boolean)
  return [
    clock(r.start),
    r.method,
    outcome,
    r.type,
    r.mime,
    time,
    r.length && `Content-Length ${r.length}`,
    ...marks,
    r.url,
    r.redirect && `-> ${r.redirect}`,
  ]
    .filter(Boolean)
    .join(' ')
}

export async function networkRequests(
  { tabId, urlPattern, failedOnly = false, limit, clear = false, headers = false, bodies, maxChars = 2000 },
  { userOn, signal },
) {
  let re = null
  if (typeof urlPattern === 'string') {
    try {
      re = new RegExp(urlPattern, 'i')
    } catch (e) {
      throw failure(`urlPattern isn't a valid regular expression: ${e.message}`, ERRORS.BAD_PATTERN)
    }
  }
  const max = Math.min(limit ?? (headers || bodies ? HEADERS_LIMIT : LIMIT), MAX_ROWS)
  const head = []
  if (tabId === -1)
    head.push("Tab -1: requests Firefox ties to no tab (a service worker's, and others no page made).")
  else {
    const tab = await browser.tabs.get(tabId) // a tab that doesn't exist gets Firefox's error
    head.push(`The user ${await userOn(tabId)}.`, `Tab ${tabId}: ${tab.title}`, `URL: ${tab.url}`)
  }
  await starting
  signal?.throwIfAborted() // clear would drop requests that nobody gets to see
  const from = since ?? { at: Date.now() }
  head.push(
    `Captured since ${day(from.at)}, when ${from.lost ? "the add-on's background restarted: the requests it had kept were lost" : "Agent Bridge started or was turned on: requests from before then aren't known"}.`,
  )
  if (bodies) {
    const kept = keepBodies(tabId, (id) => open.get(id))
    const lost = kept.dropped
      ? `; older ones dropped: ${kept.dropped} (about ${MAX_KEPT >> 20} MB are kept)`
      : ''
    head.push(
      kept.had
        ? `Bodies kept since ${clock(kept.since)}${lost}.`
        : `Bodies are kept for this tab from now on, until ${FOR_MS / 60_000} minutes after the last call with bodies: true. Make the requests again to see theirs.`,
    )
  } else if (bodies === false) {
    dropBodies(tabId)
    head.push('No bodies are kept for this tab any more.')
  }
  const t = tabs.get(tabId) ?? { rows: [], bytes: 0, dropped: 0 }
  const matched = t.rows.filter((r) => (!re || re.test(r.url)) && (!failedOnly || failed(r)))
  const shown = matched.slice(-max)
  const body = shown.flatMap((r) => [
    rowLine(r),
    ...(headers
      ? [
          ...(r.sent ? r.sent.split('\n').map((h) => `  > ${h}`) : []),
          ...(r.got ? r.got.split('\n').map((h) => `  < ${h}`) : []),
        ]
      : []),
    ...(bodies ? bodyLines(r, maxChars) : []),
  ])
  const which = [
    re && `match ${JSON.stringify(urlPattern)}`,
    failedOnly && 'failed (or got status 400 and up)',
  ]
    .filter(Boolean)
    .join(' and ')
  if (!t.rows.length) head.push('No requests kept for this tab since then.')
  else {
    const dropped = t.dropped
      ? `; ${t.dropped} older ones were dropped (the newest ${MAX_ROWS} per tab, and about ${MAX_BYTES >> 20} MB of them, are kept)`
      : ''
    head.push(
      `Kept for this tab: ${t.rows.length} request${t.rows.length === 1 ? '' : 's'}, about ${kb(t.bytes)}${dropped}.`,
    )
    if (which) head.push(`${matched.length} of them ${which}.`)
    if (shown.length < matched.length)
      head.push(
        `Showing the newest ${shown.length}: ${matched.length - shown.length} more are left out; pass a larger limit (up to ${MAX_ROWS}) or a narrower urlPattern to see them.`,
      )
  }
  if (clear && t.rows.length) {
    const left = t.rows.filter((r) => open.get(r.requestId) === r)
    const gone = t.rows.length - left.length
    for (const r of t.rows) if (!left.includes(r)) dropBodiesOf(r)
    head.push(
      `Cleared: ${gone} finished request${gone === 1 ? ' is' : 's are'} gone${left.length ? `; ${left.length} still in flight stay` : ''}.`,
    )
    Object.assign(t, { rows: left, bytes: left.reduce((n, r) => n + r.bytes, 0), dropped: 0 })
  }
  let all = 0
  let bytes = 0
  for (const x of tabs.values()) ((all += x.rows.length), (bytes += x.bytes))
  head.push(
    `In all, the add-on keeps ${all} request${all === 1 ? '' : 's'} for ${tabs.size} tab${tabs.size === 1 ? '' : 's'}, about ${kb(bytes)}.`,
  )
  if (shown.length)
    head.push(
      `Each line: start time, method, status (with the failure, if it failed; pending if no response has started), type, MIME type, duration, the body's length as the server stated it (Content-Length), marks, address (-> where a redirect sent it)${headers ? '; > a request header as sent, < a response header as received' : ''}.`,
    )
  return [...head, ...(body.length ? ['', ...body] : [])].join('\n')
}
