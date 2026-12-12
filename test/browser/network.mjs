// network_requests, end to end, for run.mjs: what the add-on records of the
// browser's own requests, through the real MCP server, checked against what
// the fixture site received and what the page did.
import net from 'node:net'
import { until } from '../harness.mjs'

const ROW = /^\d\d:\d\d:\d\d\.\d{3} /
const rowsOf = (text) => text.split('\n').filter((l) => ROW.test(l))
// A row's address (for a redirect, the one before "->").
const addr = (row) => {
  const w = row.split(' ')
  const i = w.indexOf('->')
  return i > 0 ? w[i - 1] : w.at(-1)
}
// A row with its header lines (headers: true), by its address.
function block(text, url) {
  const lines = text.split('\n')
  const at = lines.findIndex((l) => ROW.test(l) && addr(l) === url)
  if (at < 0) return { row: null, headers: [] }
  const end = lines.findIndex((l, i) => i > at && !l.startsWith('  '))
  return { row: lines[at], headers: lines.slice(at + 1, end < 0 ? undefined : end) }
}
// The add-on's whole count: { requests, tabs }.
const total = (text) => {
  const x = /\nIn all, the add-on keeps (\d+) requests? for (\d+) tabs?, /.exec(text)
  return x && { requests: Number(x[1]), tabs: Number(x[2]) }
}
const SINCE_ON =
  /\nCaptured since \d{4}-\d\d-\d\d \d\d:\d\d:\d\d, when Agent Bridge started or was turned on: requests from before then aren't known\.\n/

export async function network({ t, m, site, ok }) {
  let r
  // A page opened as the user would, with its BiDi context and tab id.
  const open = async (url) => {
    const context = await t.open(url)
    return { context, url, tabId: await m.tabIdFor(url) }
  }
  const titled = (p, title) =>
    until(async () => (await t.evaluate(p.context, 'document.title')) === title, 20_000, 200)
  // Firefox tells the add-on of a request a moment after the page sees it
  // end: the call, repeated until it has the row for url (5 s at most).
  const once = async (args, url) => {
    let x
    await until(async () => {
      x = await m.call('network_requests', args)
      return rowsOf(x.text).some((l) => addr(l) === url)
    }, 5000)
    return x
  }
  const u = (p) => site.url(p)
  const freePort = await new Promise((res) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address()
      s.close(() => res(port))
    })
  })

  // ---------- what a page did before anyone asked ----------
  const hitsBefore = site.hits.length
  const p = await open(u(`/pages/network.html?closed=${freePort}`))
  ok('setup: the network page made its requests', await titled(p, 'Network done'))
  const wsUrl = `ws://127.0.0.1:${new URL(p.url).port}/ws` // the page's last request
  r = await once({ tabId: p.tabId, limit: 100 }, wsUrl)
  const all = rowsOf(r.text)
  const row = (url) => all.find((l) => addr(l) === url) ?? ''
  ok(
    'network_requests: the first call has what the page did before it, its own load first',
    !r.isError && / GET 200 main_frame text\/html \d+ ms /.test(all[0]) && addr(all[0]) === p.url,
    r.text,
  )
  ok(
    '...under which tab it is, whether the user is on it, and since when capture runs',
    r.text.startsWith(`The user is on this tab now.\nTab ${p.tabId}: Network done\nURL: ${p.url}\n`) &&
      SINCE_ON.test(r.text),
    r.text,
  )
  // Every request the site got from this page has its row.
  const mine = site.hits
    .slice(hitsBefore)
    .filter((h) => /^\/(pages\/network|net\/|no-such-thing|redirect|receipt\?posted)/.test(h))
  const missing = mine.filter((h) => !all.some((l) => addr(l) === u(h) || addr(l) === site.cross(h)))
  ok(
    '...a row for every request the site got from the page and its frame',
    mine.length >= 10 && !missing.length,
    `missing: ${JSON.stringify(missing)}\n${r.text}`,
  )
  ok(
    '...a JSON fetch: method, status, type, MIME type, duration and the length the server stated',
    / GET 200 xmlhttprequest application\/json \d+ ms Content-Length 32 /.test(row(u('/net/json?cookies'))),
    r.text,
  )
  ok('...a 404', / GET 404 xmlhttprequest /.test(row(u('/no-such-thing'))), r.text)
  const hop1 = u(
    `/redirect?to=${encodeURIComponent(`/redirect?to=${encodeURIComponent('/net/json?chain')}`)}`,
  )
  const hop2 = u(`/redirect?to=${encodeURIComponent('/net/json?chain')}`)
  const i = all.findIndex((l) => addr(l) === hop1)
  ok(
    '...a redirect chain: a row per hop, in order, each saying where it was sent',
    i > 0 &&
      / GET 302 /.test(all[i]) &&
      all[i].endsWith(` ${hop1} -> ${hop2}`) &&
      / GET 302 /.test(all[i + 1]) &&
      all[i + 1].endsWith(` ${hop2} -> ${u('/net/json?chain')}`) &&
      / GET 200 /.test(all[i + 2]) &&
      addr(all[i + 2]) === u('/net/json?chain'),
    r.text,
  )
  ok(
    "...a request that failed, with Firefox's reason",
    / GET failed NS_ERROR_CONNECTION_REFUSED xmlhttprequest /.test(
      row(`http://127.0.0.1:${freePort}/refused`),
    ),
    r.text,
  )
  ok(
    "...the cross-site frame's load and its own fetch, marked as a frame's",
    / GET 200 sub_frame text\/html .*\(frame\) /.test(row(site.cross('/pages/network-frame.html'))) &&
      / GET 200 xmlhttprequest .*\(frame\) /.test(row(site.cross('/net/json?frame'))),
    r.text,
  )
  ok(
    '...a POST',
    / POST 200 xmlhttprequest text\/html /.test(row(u('/receipt?posted'))) &&
      site.receipts.some((x) => x.method === 'POST' && x.query === '?posted'),
    r.text,
  )
  const cached = all.filter((l) => addr(l) === u('/net/cached'))
  ok("...a WebSocket's handshake", / GET 101 websocket \d+ ms /.test(row(wsUrl)), r.text)
  ok(
    '...a response from the cache, marked so (the site was asked once)',
    cached.length === 2 &&
      !cached[0].includes('(cache)') &&
      cached[1].includes(' (cache) ') &&
      cached.every((l) => / GET 200 xmlhttprequest text\/plain /.test(l)) &&
      site.hits.filter((h) => h === '/net/cached').length === 1,
    cached.join('\n'),
  )

  // ---------- headers ----------
  r = await m.call('network_requests', {
    tabId: p.tabId,
    headers: true,
    urlPattern: '/net/json\\?(cookies|again)$',
  })
  const set = block(r.text, u('/net/json?cookies')).headers
  const again = block(r.text, u('/net/json?again')).headers
  ok(
    'headers: a request header the page set, as sent',
    set.includes('  > X-Agent-Test: set by the page'),
    r.text,
  )
  ok(
    '...both Set-Cookie headers of the response, one line each',
    set.includes('  < set-cookie: first=one; Path=/') && set.includes('  < set-cookie: second=two; Path=/'),
    r.text,
  )
  ok('...the Cookie the browser sent next', again.includes('  > Cookie: first=one; second=two'), r.text)
  // Each header the site got is a > line, value whole (allowing only Priority,
  // which some Firefox versions add after onSendHeaders).
  const got = Object.entries(site.netHeaders.find((x) => x.url === '/net/json?again')?.headers ?? {})
  const unseen = got.filter(
    ([k, v]) =>
      !again.some(
        (l) =>
          l.startsWith('  > ') &&
          l.slice(4, 4 + k.length).toLowerCase() === k &&
          l.slice(4 + k.length) === `: ${v}`,
      ),
  )
  ok(
    '...every header the site got is there, as it got it (except Priority if added later)',
    got.length >= 8 && unseen.every(([k]) => k === 'priority'),
    `${JSON.stringify(unseen)}\n${r.text}`,
  )
  r = await m.call('network_requests', { tabId: p.tabId, headers: true, limit: 500 })
  ok(
    "...and no bodies: neither a POST's nor a response's text is anywhere",
    !r.isError &&
      r.text.includes('/receipt?posted') &&
      !r.text.includes('posted-body-text') &&
      !r.text.includes('response-body-text'),
    r.text.slice(0, 1500),
  )

  // ---------- urlPattern, failedOnly, limit ----------
  r = await m.call('network_requests', { tabId: p.tabId, urlPattern: 'NET/JSON\\?' })
  const json = all.filter((l) => /net\/json\?/i.test(addr(l)))
  ok(
    'urlPattern: a regular expression, ignoring case',
    !r.isError &&
      rowsOf(r.text).join('\n') === json.join('\n') &&
      json.length === 4 &&
      r.text.includes(`\n4 of them match "NET/JSON\\\\?".\n`),
    r.text,
  )
  r = await m.call('network_requests', { tabId: p.tabId, failedOnly: true })
  const bad = all.filter((l) => /^\S+ \S+ (failed|[45]\d\d) /.test(l))
  ok(
    'failedOnly: the failed requests and those with status 400 and up',
    rowsOf(r.text).join('\n') === bad.join('\n') &&
      bad.some((l) => l.includes('/no-such-thing')) &&
      bad.some((l) => l.includes('/refused')),
    r.text,
  )
  r = await m.call('network_requests', { tabId: p.tabId, limit: 2 })
  ok(
    'limit: the newest ones, saying how many are left out and how to get them',
    rowsOf(r.text).join('\n') === all.slice(-2).join('\n') &&
      r.text.includes(
        `\nShowing the newest 2: ${all.length - 2} more are left out; pass a larger limit (up to 500) or a narrower urlPattern to see them.\n`,
      ),
    r.text,
  )
  r = await m.call('network_requests', { tabId: p.tabId, urlPattern: '(' })
  ok(
    'urlPattern: a bad regular expression is an error that says so',
    r.isError && /^BAD_PATTERN: urlPattern isn't a valid regular expression: /.test(r.text),
    r.text,
  )

  // ---------- a response cut short, and one that goes on ----------
  // Status and headers come as the response starts.
  const watch = async (url, done) => {
    let x
    await until(async () => {
      x = await m.call('network_requests', { tabId: p.tabId, headers: true, urlPattern: '/net/(cut|stream)' })
      return done(block(x.text, url).row ?? '')
    }, 5000)
    return block(x.text, url)
  }
  await t.evaluate(
    p.context,
    `(async () => { const c = new AbortController(); const res = await fetch("/net/cut", { signal: c.signal }); c.abort(); return res.status; })()`,
  )
  const cut = await watch(u('/net/cut'), (l) => l.includes(' failed '))
  ok(
    'a response cut short after its headers: the row has the failure, the status, the MIME type and the headers',
    / GET 200 failed NS_BINDING_ABORTED xmlhttprequest text\/plain /.test(cut.row) &&
      cut.headers.includes('  < x-observed: cut-short'),
    JSON.stringify(cut),
  )
  await t.evaluate(
    p.context,
    `window.streamed = fetch("/net/stream").then(async (res) => { const reader = res.body.getReader(); while (!(await reader.read()).done); return "ended"; }); true`,
  )
  const live = await watch(u('/net/stream'), (l) => / 200 /.test(l))
  ok(
    'a response still streaming: in flight, with its status and headers',
    / GET 200 xmlhttprequest text\/event-stream in flight \(\d+ ms so far\) /.test(live.row) &&
      live.headers.includes('  < x-observed: streaming'),
    JSON.stringify(live),
  )
  site.endStreams()
  const ended = await watch(u('/net/stream'), (l) => !l.includes('in flight'))
  r = await m.call('network_requests', { tabId: p.tabId, urlPattern: '/net/stream' })
  ok(
    '...and it ends in the same row',
    / GET 200 xmlhttprequest text\/event-stream \d+ ms /.test(ended.row) &&
      rowsOf(r.text).length === 1 &&
      (await t.evaluate(p.context, 'window.streamed')) === 'ended',
    `${JSON.stringify(ended)}\n${r.text}`,
  )

  // ---------- clear ----------
  const finished = Number(
    /\nKept for this tab: (\d+) requests/.exec(
      (await m.call('network_requests', { tabId: p.tabId })).text,
    )?.[1],
  )
  r = await m.call('network_requests', { tabId: p.tabId, clear: true, limit: 1 })
  ok(
    "clear: the tab's finished requests are forgotten after the result",
    finished > all.length &&
      rowsOf(r.text).length === 1 &&
      r.text.includes(`\nCleared: ${finished} finished requests are gone.\n`),
    r.text,
  )
  r = await m.call('network_requests', { tabId: p.tabId })
  ok(
    '...the next call has none',
    /\nNo requests kept for this tab since then\.\n/.test(r.text) && !rowsOf(r.text).length,
    r.text,
  )
  await t.evaluate(p.context, `fetch("/net/json?after-clear").then(() => true)`)
  r = await once({ tabId: p.tabId }, u('/net/json?after-clear'))
  ok(
    '...and then only what came after',
    rowsOf(r.text).map(addr).join() === u('/net/json?after-clear'),
    r.text,
  )

  // ---------- the bound ----------
  const many = await open(u('/pages/many-requests.html?n=520'))
  ok('setup: the page made 520 requests', await titled(many, 'Many done'))
  r = await once({ tabId: many.tabId, limit: 500 }, u('/nothing?i=519'))
  const kept = rowsOf(r.text)
  const dropped = Number(
    /; (\d+) older ones were dropped \(the newest 500 per tab, and about 4 MB of them, are kept\)/.exec(
      r.text,
    )?.[1],
  )
  ok(
    'more requests than the bound: the newest 500 are kept, and the result says how many were dropped',
    kept.length === 500 &&
      addr(kept.at(-1)) === u('/nothing?i=519') &&
      !kept.some((l) => addr(l) === u('/nothing?i=0')) &&
      dropped >= 21 &&
      site.hits.filter((h) => h.startsWith('/nothing?i=')).length >= 520,
    r.text.slice(0, 1500),
  )
  const before = total(r.text)
  await m.call('close_tab', { tabId: many.tabId })
  r = await m.call('network_requests', { tabId: p.tabId })
  const after = total(r.text)
  ok(
    '...and they go when the tab closes',
    before && after && after.tabs === before.tabs - 1 && after.requests <= before.requests - 500,
    `${JSON.stringify(before)} -> ${JSON.stringify(after)}`,
  )
  const bg = (await m.call('open_tab', { url: u('/page?title=Unloaded') })).json.tabId
  const had = rowsOf((await once({ tabId: bg }, u('/page?title=Unloaded'))).text).length
  await t.onTab(bg, 'gBrowser.discardBrowser(tab); return true;')
  const discarded = await until(
    async () =>
      /\[.*discarded.*\]$/.test(
        (await m.call('list_tabs', { query: 'Unloaded' })).text
          .split('\n')
          .find((line) => /^\d+ w\d+ /.test(line)) ?? '',
      ),
    5000,
  )
  r = await m.call('network_requests', { tabId: bg })
  ok(
    '...or when the browser unloads it',
    had >= 1 && discarded && /\nNo requests kept for this tab since then\.\n/.test(r.text),
    r.text,
  )

  // ---------- requests tied to no tab ----------
  const sw = await open(u('/pages/service-worker.html'))
  ok('setup: the service worker is active', await titled(sw, 'Worker active'))
  r = await once({ tabId: -1, urlPattern: 'from=sw' }, u('/net/json?from=sw'))
  ok(
    "tabId -1: a service worker's own fetch, saying which script made it",
    r &&
      r.text.startsWith('Tab -1: requests Firefox ties to no tab') &&
      rowsOf(r.text).some((l) => l.endsWith(` (from ${u('/sw.js')}) ${u('/net/json?from=sw')}`)),
    r?.text,
  )
  r = await m.call('network_requests', { tabId: sw.tabId })
  ok(
    "...and not in the page's tab",
    !r.isError && !r.text.includes('from=sw') && rowsOf(r.text).some((l) => addr(l) === sw.url),
    r.text,
  )

  // ---------- the add-on's background restarting ----------
  // Its process killed (as a crash would): it starts again on the next
  // event, and the rows it kept are gone, which the result says.
  const k = await open(u('/page?title=Before+the+crash'))
  r = await once({ tabId: k.tabId }, k.url)
  const pid = (
    await t.chromeEval(
      `(async () => (await ChromeUtils.requestProcInfo()).children.filter((c) => c.type === "extension").map((c) => c.pid))()`,
    )
  )[0]
  ok(
    "setup: the page's load is kept, and the add-on's process found",
    rowsOf(r.text).some((l) => addr(l) === k.url) && Number.isInteger(pid),
    r.text,
  )
  process.kill(pid, 'SIGKILL')
  await until(async () => !(await t.connectable()), 5000)
  await t.open(u('/page?title=After+the+crash'))
  ok('setup: the add-on came back and reconnected', await until(() => t.connectable(), 30_000))
  r = await m.call('network_requests', { tabId: k.tabId })
  ok(
    'after the background restarted, the result says its rows were lost, not that the page made no requests',
    !r.isError &&
      /\nCaptured since [-\d: ]+, when the add-on's background restarted: the requests it had kept were lost\.\n/.test(
        r.text,
      ) &&
      /\nNo requests kept for this tab since then\.\n/.test(r.text),
    r.text,
  )
}
