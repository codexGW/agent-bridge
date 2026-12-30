// network_requests with bodies: true, end to end, for run.mjs: what is shown of what requests send
// and get back is compared with what the fixture site got and sent, and so is what reaches the page
// while its responses pass through the add-on.
import crypto from 'node:crypto'
import fs from 'node:fs'
import { join } from 'node:path'
import { until } from '../harness.mjs'

const ROW = /^\d\d:\d\d:\d\d\.\d{3} /
const NONE = '  < body: empty, or kept from the page by its CORS or Content-Encoding headers'
const sha = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex')

export async function bodies({ t, m, site, ok }) {
  const u = (p) => site.url(p)
  const body = (params, at = '') => `/net/body${at}?${new URLSearchParams(params)}`
  const url = u('/page?title=Bodies')
  const context = await t.open(url)
  const tabId = await m.tabIdFor(url)
  const inPage = (expression) => t.evaluate(context, expression)
  const ask = async (more) =>
    (await m.call('network_requests', { tabId, bodies: true, limit: 50, ...more })).text
  // The address of the request that a row is about. One that was sent on names the next too.
  const addressOf = (line) => ROW.test(line) && line.split(' -> ')[0].split(' ').at(-1)
  // What a result shows below the row of each request, by its address: the newest one's.
  const shown = (text) => {
    const found = {}
    let at
    for (const line of text.split('\n\n').slice(1).join('\n\n').split('\n')) {
      const next = addressOf(line)
      if (next) found[(at = next)] = []
      else found[at].push(line)
    }
    return Object.fromEntries(Object.entries(found).map(([k, lines]) => [k, lines.join('\n')]))
  }
  // Firefox tells the add-on of a request's end a moment after the page sees it.
  const once = async (path, more) => {
    let text
    await until(async () => {
      text = await ask(more)
      const rows = text.split('\n').filter((l) => addressOf(l) === u(path))
      return rows.length && !rows.some((l) => l.includes('in flight'))
    }, 5000)
    return shown(text)
  }
  // Fetches each in the page, one after the other: [status, length, sha256] of what it gets.
  const fetched = (paths) =>
    inPage(`(async () => {
      const got = []
      for (const path of ${JSON.stringify(paths)}) {
        const r = await fetch(path)
        const bytes = await r.arrayBuffer()
        const hash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))]
        got.push([r.status, bytes.byteLength, hash.map((b) => b.toString(16).padStart(2, '0')).join('')].join(' '))
      }
      return got.join('\\n')
    })()`)

  // ---------- from the first call on ----------
  const early = body({ text: 'early' })
  await fetched([early])
  await once(early, { bodies: undefined })
  let text = await ask()
  ok(
    'bodies: the first call keeps them for the tab from then on, and says so',
    /\nBodies are kept for this tab from now on, until 15 minutes after the last call with bodies: true\. Make/.test(
      text,
    ) && shown(text)[u(early)] === '',
    text,
  )

  // ---------- responses ----------
  const answers = {
    [body({ text: '{"a":"é 🦄"}', type: 'application/json' })]: '  < body (12 characters): {"a":"é 🦄"}',
    [body({ text: 'packed\ntwo', gzip: 1 })]: '  < body (10 characters): packed\ntwo',
    [body({ text: 'café', as: 'latin1', type: 'text/plain; charset=iso-8859-1' })]:
      '  < body (4 characters): café',
    [body({ text: 'café too', as: 'latin1', type: 'text/plain; x=";charset=utf-8"; charset=windows-1252' })]:
      '  < body (8 characters): café too',
    [body({ text: 'no type', type: '' })]: '  < body (7 characters): no type',
    [body({ text: 'why it failed', status: 500 })]: '  < body (13 characters): why it failed',
    [body({ text: 'which one', status: 300 })]: '  < body (9 characters): which one',
    [body({ text: 'go by that', status: 305, location: '/page' })]: '  < body (10 characters): go by that',
    [body({ text: 'cut é', as: 'latin1' })]: '  < body (5 characters): cut \ufffd',
    [body({ text: '{"error":"expired"}', type: 'application/json', status: 401 })]:
      '  < body (19 characters): {"error":"expired"}',
    [body({ text: 'no token', status: 401, asks: 'Bearer realm="our, basic users", digest="x"' })]:
      '  < body (8 characters): no token',
    [body({ type: 'application/json' })]: NONE,
    [body({ type: 'application/json', status: 204 })]: '',
    [body({ text: 'a\0b' })]: '  < body: 3 bytes, not text',
    [body({ text: 'a', type: 'application/octet-stream' })]: '',
    [body({ size: 3_000_000 })]:
      '  < body (20 of the first 1048576 characters, see maxChars): 000000000\n000000001\n',
    [body({ size: 3_000_001, gzip: 1 })]:
      '  < body (20 of the first 1048576 characters, see maxChars): 000000000\n000000001\n',
    [body({ size: 40, ms: 200 })]: '  < body (20 of 40 characters, see maxChars): 000000000\n000000001\n',
  }
  const paths = Object.keys(answers)
  const got = await fetched(paths)
  const sent = []
  for (const path of paths) {
    const r = await fetch(u(path))
    const bytes = Buffer.from(await r.arrayBuffer())
    sent.push([r.status, bytes.length, sha(bytes)].join(' '))
  }
  ok(
    '...the page gets each response as the site sends it, byte for byte',
    got === sent.join('\n'),
    `${got}\n\n${sent.join('\n')}`,
  )
  await once(paths.at(-1))
  const below = shown(await ask({ maxChars: 20 }))
  const wrong = paths.filter((path) => below[u(path)] !== answers[path])
  ok(
    '...and each is shown as text: packed, in another charset, of an error, empty, no text, and long',
    !wrong.length,
    wrong.map((path) => `${path}\n${below[u(path)]}`).join('\n'),
  )
  const big = body({ size: 3_000_000 })
  text = await ask({ urlPattern: 'size=3000000$', limit: 1, maxChars: 1_000_000 })
  const whole = Buffer.from(await (await fetch(u(big))).arrayBuffer()).toString()
  ok(
    'maxChars: up to 1,000,000 characters of it',
    text.endsWith(
      `\n  < body (1000000 of the first 1048576 characters, see maxChars): ${whole.slice(0, 1_000_000)}`,
    ),
    text.slice(0, 1500),
  )
  text = await ask({ urlPattern: 'text=%7B%22a', limit: 1, maxChars: 9 })
  ok(
    '...cut in the middle of an emoji, which is left out',
    text.endsWith('\n  < body (9 of 12 characters, see maxChars): {"a":"é \ufffd'),
    text,
  )
  // Once from the site and once from the cache, unasked or after asking whether it is still good.
  const cached = body({ text: 'kept', cache: 1 })
  const checked = body({ text: 'the same', etag: 'v1' })
  const twice = await fetched([cached, cached, checked, checked])
  await once(checked)
  text = await ask()
  const rows = (path) => text.split('\n').filter((l) => l.endsWith(` ${u(path)}`))
  ok(
    'a response from the cache is shown too',
    new Set(twice.split('\n')).size === 2 &&
      rows(cached).length === 2 &&
      rows(checked).length === 2 &&
      rows(cached)[1].includes(' (cache) ') &&
      rows(checked)[1].includes(' (cache) ') &&
      text.split('  < body (4 characters): kept').length === 3 &&
      text.split('  < body (8 characters): the same').length === 3,
    text,
  )
  const last = body({ text: 'the end of it' })
  const hop = `/redirect?to=${encodeURIComponent(last)}`
  await fetched([hop])
  const hops = await once(last)
  ok(
    'of a redirect, only the last response has a body',
    hops[u(hop)] === '' && hops[u(last)] === '  < body (13 characters): the end of it',
    JSON.stringify(hops),
  )

  // ---------- what a page isn't given or told ----------
  // Fetches of one that breaks off, one that does so after 1 MiB, one of another site without
  // CORS headers, one that isn't packed as it says and two that were damaged once they were, one
  // of them longer than 1 MiB. Then a frame that breaks off.
  const half = (more) => body({ ms: 50, breaks: 1, ...more })
  const lost = [
    half({ text: 'half of it' }),
    half({ size: 3_000_000 }),
    site.cross(body({ text: 'not for you' })),
    body({ text: 'not packed', gzip: 'no' }),
    body({ size: 50_000, damaged: 1, ms: 50 }),
    body({ size: 2_000_000, damaged: 1, ms: 50 }),
    half({ text: '<title>Half</title>'.padEnd(38, '.'), type: 'text/html' }),
  ]
  const gets = () =>
    inPage(`(async () => {
      const got = []
      const paths = ${JSON.stringify(lost)}
      const page = paths.pop()
      for (const path of paths) got.push(await fetch(path).then((r) => r.text()).then((x) => 'got ' + x.slice(0, 5) + (x.length > 5 ? '…' + x.length : ''), () => 'told'))
      const frame = document.body.appendChild(document.createElement('iframe'))
      frame.src = page
      while (frame.contentDocument.title !== 'Half' || frame.contentDocument.readyState === 'loading')
        await new Promise((done) => setTimeout(done, 20))
      got.push(frame.contentDocument.readyState)
      frame.remove()
      return got.join('|')
    })()`)
  await ask({ bodies: false })
  const without = await gets()
  await ask()
  const kept = await gets()
  ok(
    'a response that breaks off or is damaged: while bodies are kept a fetch is told only after 1 MiB. A page always is',
    without === 'told|told|told|told|told|told|interactive' &&
      kept === 'got half |told|told|got |got 00000…50000|told|interactive',
    `${without}\n${kept}`,
  )
  const said = shown(await ask({ maxChars: 20 }))
  const lines = lost.map((path) => said[new URL(path, url).href])
  ok(
    '...the result says so, and what may have kept a body from the page',
    JSON.stringify(lines) ===
      JSON.stringify([
        "  < body (5 characters; it broke off there, which the page isn't told while bodies are kept): half ",
        '  < body (20 of the first 1048576 characters, see maxChars): 000000000\n000000001\n',
        NONE,
        NONE,
        '  < body (20 of 50000 characters, see maxChars): 000000000\n000000001\n',
        '  < body (20 of the first 1048576 characters, see maxChars): 000000000\n000000001\n',
        '  < body (19 characters): <title>Half</title>',
      ]),
    JSON.stringify(lines),
  )

  // ---------- a sign-in ----------
  // By a script that has the name and the password, for a text in another charset than the page
  // that asked for them, and for a file that breaks off. The last one sends none.
  const wants = [
    ['text', { text: 'café', as: 'latin1', type: 'text/plain; charset=windows-1252' }],
    ['file', { size: 300_000, type: 'application/octet-stream', ms: 50, breaks: 1 }],
    ['none', { text: 'secret' }],
  ]
  // Firefox signs in unasked for what is in a folder that it has signed in for.
  const signIns = (run) => wants.map(([name, params]) => body({ ...params, user: 1 }, `/${run}/${name}/`))
  const signIn = (run) =>
    inPage(`(async () => {
      const got = []
      const paths = ${JSON.stringify(signIns(run))}
      const last = paths.pop()
      for (const path of paths)
        got.push(await new Promise((done) => {
          const x = new XMLHttpRequest()
          x.open('POST', path, true, 'ada', 'pw')
          x.onload = () => done(x.status + ' ' + x.responseText)
          x.onerror = () => done('told')
          x.send('let me in')
        }))
      const r = await fetch(last, { credentials: 'omit' })
      got.push(r.status + ' ' + (await r.text()))
      return got.join('|')
    })()`)
  await ask({ bodies: false })
  const asBefore = await signIn('off')
  await ask()
  const signed = await signIn('on')
  ok(
    'a script that signs in gets what comes back then, and is told if it breaks off, as without bodies',
    asBefore === '200 café|told|401 sign in first' && signed === asBefore,
    `${asBefore}\n${signed}`,
  )
  await once(signIns('on').at(-1))
  text = await ask({ urlPattern: '/net/body/on/' })
  const [toText, toFile, toNone] = signIns('on').map((path) => u(path))
  const asAda = (address) => address.replace('//', '//ada:pw@')
  const timeless = text
    .split('\n\n')[1]
    .replace(/^[\d:.]{12} /gm, '')
    .replace(/ \d+ ms /g, ' ')
  ok(
    '...each is one row, with the body of what the page got. None is kept if Firefox could have signed in',
    timeless ===
      [
        `POST 200 xmlhttprequest text/plain (sent again to sign in) ${asAda(toText)}`,
        '  > body (9 characters): let me in',
        '  < body (4 characters): café',
        `POST 200 failed NS_ERROR_NET_PARTIAL_TRANSFER xmlhttprequest application/octet-stream (sent again to sign in) ${asAda(toFile)}`,
        '  > body (9 characters): let me in',
        `GET 401 xmlhttprequest text/html ${toNone}`,
        '  < body: not kept, since Firefox may sign in and get the page another answer',
      ].join('\n'),
    text,
  )

  // ---------- what is sent ----------
  const post = (name) => body({ text: 'ok', name })
  const file = join(t.dirs.root, 'sent.txt')
  fs.writeFileSync(file, 'from the disk\n'.repeat(3))
  await inPage(`document.body.insertAdjacentHTML('beforeend', '<input type="file" id="file">'), true`)
  const { nodes } = await t.bidi.send('browsingContext.locateNodes', {
    context,
    locator: { type: 'css', value: '#file' },
  })
  await t.bidi.send('input.setFiles', { context, element: { sharedId: nodes[0].sharedId }, files: [file] })
  const sends = [
    ['json', `JSON.stringify({ name: 'é 🦄' })`, '  > body (15 characters): {"name":"é 🦄"}'],
    [
      'form',
      `new URLSearchParams({ user: 'ada', pw: 'x y' })`,
      '  > form (29 characters): {"user":["ada"],"pw":["x y"]}',
    ],
    ['bytes', `new Uint8Array([1, 0, 2])`, '  > body: 3 bytes, not text'],
    [
      'latin1',
      `new Blob([new Uint8Array([99, 97, 102, 233])], { type: 'text/plain; charset=windows-1252' })`,
      '  > body (4 characters): café',
    ],
    ['none', `null`, ''],
    ['file', `document.getElementById('file').files[0]`],
    [
      'around',
      `new Blob(['before ', document.getElementById('file').files[0], ' after'])`,
      '  > body (13 characters, and a file, which Firefox does not show): before  after',
    ],
    [
      'large',
      `new URLSearchParams({ a: 'x'.repeat(1_100_000) })`,
      '  > form: empty, or over 1 MiB, which Firefox does not show',
    ],
    [
      'parts',
      `(() => { const f = new FormData(); f.append('note', 'hi'); f.append('file', document.getElementById('file').files[0]); return f })()`,
      '  > form (35 characters): {"note":["hi"],"file":["sent.txt"]}',
    ],
    [
      'long',
      `'x'.repeat(3_000_000)`,
      `  > body (20 of the first 1048576 characters, see maxChars): ${'x'.repeat(20)}`,
    ],
  ]
  for (const [name, value] of sends)
    await inPage(
      `fetch(${JSON.stringify(post(name))}, { method: 'POST', body: ${value} }).then((r) => r.text())`,
    )
  await once(post('long'))
  const short = shown(await ask({ maxChars: 20 }))
  const full = shown(await ask())
  const off = sends.filter(([name, , line]) => {
    const all = (name === 'long' ? short : full)[u(post(name))]
    return line !== undefined && all !== `${line}${line && '\n'}  < body (2 characters): ok`
  })
  ok(
    'what a request sends is shown: JSON, a form, bytes, nothing, text or a form with a file, and a long text',
    !off.length,
    `${off.map(([name]) => full[u(post(name))]?.slice(0, 300)).join('\n')}`,
  )
  const came = (name) => site.posted.get(post(name))
  ok(
    '...and the site gets it all',
    came('json').equals(Buffer.from('{"name":"é 🦄"}')) &&
      came('form').toString() === 'user=ada&pw=x+y' &&
      came('bytes').equals(Buffer.from([1, 0, 2])) &&
      came('file').equals(fs.readFileSync(file)) &&
      came('parts').includes(fs.readFileSync(file)) &&
      came('around').equals(Buffer.from(`before ${fs.readFileSync(file)} after`)) &&
      came('large').length === 1_100_002 &&
      came('long').length === 3_000_000,
    [...site.posted].map(([k, v]) => `${k} ${v.length}`).join('\n'),
  )
  ok(
    '...a file on its own as what it holds, or saying that it is one',
    /^ {2}> body(: a file, which Firefox does not show| \(42 characters\): from the disk\n)/.test(
      full[u(post('file'))],
    ),
    full[u(post('file'))],
  )

  // ---------- a response that goes on ----------
  await inPage(`window.events = [], (async () => {
    const reader = (await fetch('/net/stream')).body.getReader()
    for (;;) {
      const { done, value } = await reader.read()
      events.push(done ? 'end' : new TextDecoder().decode(value))
      if (done) break
    }
  })(), true`)
  const events = () => inPage('events.join("|")')
  await until(async () => (await events()) === 'data: one\n\n', 5000)
  text = await ask({ urlPattern: 'stream' })
  ok(
    'a response still on its way: the page has its start at once, and so does the result',
    (await events()) === 'data: one\n\n' &&
      text.endsWith('\n  < body (11 characters, more may come): data: one\n\n'),
    `${await events()}\n${text}`,
  )
  site.endStreams()
  const ended = await once('/net/stream', { urlPattern: 'stream' })
  ok(
    '...and all of it once it ends',
    (await events()) === 'data: one\n\n|data: two\n\n|end' &&
      ended[u('/net/stream')] === '  < body (22 characters): data: one\n\ndata: two\n\n',
    `${await events()}\n${JSON.stringify(ended)}`,
  )

  // ---------- pages, a sign-in and a download ----------
  let r = await m.call('navigate', { tabId, url: u('/pages/network.html') })
  await until(async () => (await inPage('document.title')) === 'Network done', 20_000)
  let docs = await once('/net/cached')
  ok(
    'pages: as the site sent them, with a frame from another site and what that fetched',
    r.json?.loaded === true &&
      docs[u('/pages/network.html')].includes('<h1>Network</h1>') &&
      docs[site.cross('/pages/network-frame.html')].includes('<body') &&
      docs[site.cross('/net/json?frame')] === '  < body (32 characters): {"answer": "response-body-text"}',
    `${r.text}\n${JSON.stringify(docs)}`,
  )
  const inside = u(body({ text: '<title>Signed in</title>', type: 'text/html', user: 1 }, '/page'))
  r = await m.call('navigate', { tabId, url: asAda(inside) })
  text = await ask({ urlPattern: '/net/body/page' })
  ok(
    'a page behind a sign-in is there after it, and is shown once',
    r.json?.title === 'Signed in' &&
      text.split('\n').filter((l) => ROW.test(l)).length === 1 &&
      text.endsWith(
        ' (sent again to sign in) ' + asAda(inside) + '\n  < body (24 characters): <title>Signed in</title>',
      ),
    `${r.text}\n${text}`,
  )
  const csv = body({ size: 3_000_000, type: 'text/csv', attachment: 'kept.csv' })
  r = await m.call('navigate', { tabId, url: u(csv) })
  const saved = r.json?.downloads?.[0]
  docs = await once(csv)
  ok(
    "a download is saved whole. It doesn't pass through the add-on, so none of it is shown",
    saved?.state === 'complete' && fs.readFileSync(saved.file, 'utf8') === whole && docs[u(csv)] === '',
    `${r.text}\n${docs[u(csv)]?.slice(0, 300)}`,
  )

  await m.call('navigate', { tabId, url })
  // ---------- a service worker's ----------
  // It fetches as it activates. The one that the network checks left has done so, and wouldn't again.
  await m.call('network_requests', { tabId: -1, bodies: true })
  await inPage(
    `navigator.serviceWorker.register('/sw.js?bodies').then(() => navigator.serviceWorker.ready).then(() => true)`,
  )
  await until(async () => {
    text = (await m.call('network_requests', { tabId: -1, bodies: true, urlPattern: 'from=sw' })).text
    return ROW.test(text.split('\n\n')[1]) && !text.includes('in flight')
  }, 5000)
  ok(
    "tabId -1: a service worker's own",
    text.endsWith(`${u('/net/json?from=sw')}\n  < body (32 characters): {"answer": "response-body-text"}`),
    text,
  )
  await m.call('network_requests', { tabId: -1, bodies: false })
  await inPage(
    `navigator.serviceWorker.getRegistrations().then((all) => Promise.all(all.map((r) => r.unregister()))).then(() => true)`,
  )

  // ---------- until told to stop, or the add-on stops ----------
  const slow = body({ size: 200_000, ms: 1500 })
  for (const [what, ends] of [
    ['bodies: false', () => ask({ bodies: false })],
    ['Agent Bridge turned off', () => t.clickButton()],
    ['the add-on reloaded, as for an update', () => t.reloadAddon()],
  ]) {
    await ask()
    const got = fetched([slow])
    const passes = await until(
      async () => / characters, see maxChars, more may come\): 0/.test(await ask({ urlPattern: 'ms=1500' })),
      5000,
    )
    const at = Date.now()
    const said = await ends()
    ok(
      `${what} in the middle of a response: the page still gets the rest of it`,
      passes && (await got) === `200 200000 ${sha(whole.slice(0, 200_000))}` && Date.now() - at > 500,
      `${passes} ${await got}`,
    )
    if (what === 'Agent Bridge turned off') await t.clickButton()
    await until(() => t.connectable(), 15_000)
    if (what === 'bodies: false') {
      await fetched([last])
      ok('...as the result says', said.includes('\nNo bodies are kept for this tab any more.\n'), said)
    }
    text = await ask()
    ok(
      '...and none are kept any more',
      /\nBodies are kept for this tab from now on/.test(text) && !/^ {2}[<>] /m.test(text),
      text,
    )
  }
  await ask({ bodies: false })
}
