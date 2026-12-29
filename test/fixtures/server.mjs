// Loopback only. Compare actual requests with the outcome reported by Zen.
import { execFileSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import https from 'node:https'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { deflateSync, gzipSync } from 'node:zlib'

// What /bytes sends: every byte value, 16 times, in a scrambled order.
export const BYTES = Buffer.from(Array.from({ length: 4096 }, (_, i) => (i * 167 + (i >> 8)) & 0xff))

// So many bytes of text, each line of it another.
const numbered = (size) => {
  const line = (_, i) => `${String(i).padStart(9, '0')}\n`
  return Buffer.from(
    Array.from({ length: Math.ceil(size / 10) }, line)
      .join('')
      .slice(0, size),
  )
}

// A form body's fields ({ name: [values] }) and files ([{ field, name, type, bytes }]).
function parseBody(type = '', body) {
  const fields = Object.create(null)
  const files = []
  const add = (k, v) => (fields[k] ??= []).push(v)
  const boundary = /multipart\/form-data;.*boundary=("?)([^";]+)\1/.exec(type)?.[2]
  if (!boundary) {
    for (const [k, v] of new URLSearchParams(body.toString('utf8'))) add(k, v)
    return { fields, files }
  }
  const sep = Buffer.from(`--${boundary}`)
  for (let at = body.indexOf(sep); at >= 0; ) {
    const next = body.indexOf(sep, at + sep.length)
    if (next < 0) break
    const part = body.subarray(at + sep.length + 2, next - 2) // between CRLFs
    const split = part.indexOf('\r\n\r\n')
    const head = part.subarray(0, split).toString('utf8')
    const data = part.subarray(split + 4)
    const name = /name="([^"]*)"/.exec(head)?.[1]
    const filename = /filename="([^"]*)"/.exec(head)?.[1]
    if (filename !== undefined)
      files.push({
        field: name,
        name: filename,
        type: /content-type: *([^\r\n]*)/i.exec(head)?.[1] ?? '',
        bytes: data,
      })
    else add(name, data.toString('utf8'))
    at = next
  }
  return { fields, files }
}

export async function startSite() {
  const hits = []
  const receipts = []
  const netHeaders = [] // [{ url, headers }] as /net/json got them
  const streams = [] // /net/stream responses still going
  const posted = new Map() // address -> the bytes that came to /net/body with a POST

  const server = createServer((req, res) => {
    const u = new URL(req.url, 'http://localhost')
    const { pathname, searchParams } = u
    hits.push(req.url)
    res.setHeader('cache-control', 'no-store')
    if (pathname === '/auth') {
      res.writeHead(401, {
        'www-authenticate': 'Basic realm="Fixture"',
        'content-type': 'text/html; charset=utf-8',
      })
      return res.end('<!doctype html><title>Not signed in</title>')
    }
    if (pathname === '/receipt') {
      const parts = []
      req.on('data', (d) => parts.push(d))
      req.on('end', () => {
        receipts.push({
          method: req.method,
          query: u.search,
          ...parseBody(req.headers['content-type'], Buffer.concat(parts)),
        })
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
        res.end(`<!doctype html><title>Received</title><h1>Received ${receipts.length}</h1>`)
      })
      return
    }
    if (pathname === '/data.json') {
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      return res.end('{"shown": "in the JSON viewer"}')
    }
    if (pathname === '/net/json') {
      netHeaders.push({ url: pathname + u.search, headers: req.headers })
      const body = '{"answer": "response-body-text"}'
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'content-length': String(body.length),
        ...(searchParams.has('cookies') && { 'set-cookie': ['first=one; Path=/', 'second=two; Path=/'] }),
      })
      return res.end(body)
    }
    if (pathname === '/net/cut') {
      res.writeHead(200, {
        'content-type': 'text/plain',
        'cache-control': 'no-store',
        'x-observed': 'cut-short',
      })
      return res.write('the start of a body that never ends')
    }
    // As asked: ?text or ?size bytes of numbered lines, as ?type, with ?status, ?location, ?gzip (no:
    // only its header says so), ?etag, ?cache or ?attachment, its second half ?ms later or, with
    // ?breaks, never. ?damaged: packed, but with a wrong checksum, which comes ?ms later. With ?user
    // it wants a sign-in first, of its own for each path. ?asks is what a 401 asks for in vain.
    if (/^\/net\/body(\/|$)/.test(pathname)) {
      const get = (name) => searchParams.get(name)
      const headers = { 'content-type': get('type') ?? 'text/plain; charset=utf-8' }
      if (get('etag')) Object.assign(headers, { etag: `"${get('etag')}"`, 'cache-control': 'no-cache' })
      if (get('cache')) headers['cache-control'] = 'max-age=3600'
      if (get('gzip')) headers['content-encoding'] = 'gzip'
      if (get('damaged')) headers['content-encoding'] = 'deflate'
      if (get('location')) headers.location = get('location')
      if (get('asks')) headers['www-authenticate'] = get('asks')
      if (get('attachment')) headers['content-disposition'] = `attachment; filename=${get('attachment')}`
      if (get('user') && !req.headers.authorization) {
        // Each path has a sign-in of its own.
        res.writeHead(401, {
          'content-type': 'text/html; charset=utf-8',
          'www-authenticate': `Basic realm="${pathname}"`,
        })
        return res.end('sign in first')
      }
      if (headers.etag && req.headers['if-none-match'] === headers.etag)
        return res.writeHead(304, headers).end()
      const whole = get('size')
        ? numbered(Number(get('size')))
        : Buffer.from(get('text') ?? '', get('as') ?? 'utf8')
      const body = get('gzip') === '1' ? gzipSync(whole) : get('damaged') ? deflateSync(whole) : whole
      if (get('damaged')) body.write('oops', body.length - 4)
      const later = get('damaged') ? body.length - 4 : body.length / 2
      const chunks = []
      req.on('data', (chunk) => chunks.push(chunk))
      return req.on('end', () => {
        if (req.method === 'POST') posted.set(req.url, Buffer.concat(chunks))
        res.writeHead(Number(get('status') ?? 200), headers)
        if (!get('ms')) return res.end(body)
        res.write(body.subarray(0, later))
        const rest = () => (get('breaks') ? res.destroy() : res.end(body.subarray(later)))
        setTimeout(rest, Number(get('ms')))
      })
    }
    if (pathname === '/net/stream') {
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-store',
        'x-observed': 'streaming',
      })
      res.write('data: one\n\n')
      return streams.push(res)
    }
    if (pathname === '/net/cached') {
      res.writeHead(200, { 'content-type': 'text/plain', 'cache-control': 'max-age=3600' })
      return res.end('kept')
    }
    if (pathname === '/sw.js') {
      res.writeHead(200, { 'content-type': 'text/javascript', 'cache-control': 'no-store' })
      return res.end(
        'self.addEventListener("install", () => self.skipWaiting());\nself.addEventListener("activate", (e) => e.waitUntil(fetch("/net/json?from=sw")));\n',
      )
    }
    if (pathname === '/bytes') {
      res.writeHead(200, {
        'content-type': 'application/octet-stream',
        'content-disposition': 'attachment; filename=bytes.bin',
        'cache-control': 'no-store',
      })
      return res.end(BYTES)
    }
    const file = /^\/pages\/([\w-]+\.html)$/.exec(pathname)?.[1]
    if (file) {
      const path = new URL('./pages/' + file, import.meta.url)
      if (fs.existsSync(path)) {
        if (searchParams.has('cache')) res.removeHeader('cache-control')
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        return res.end(
          fs
            .readFileSync(path, 'utf8')
            .replaceAll('{{SAME}}', base)
            .replaceAll('{{CROSS}}', base.replace('127.0.0.1', 'localhost'))
            .replaceAll('{{BUSY}}', base.replace('127.0.0.1', 'busy.test')),
        )
      }
    }
    function page() {
      const title = (searchParams.get('title') || 'Fixture').replaceAll('<', '&lt;')
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      const heading = searchParams.get('h')?.replaceAll('<', '&lt;') || title
      res.end(`<!doctype html><title>${title}</title><h1 id="here">${heading}</h1>`)
    }
    switch (pathname) {
      case '/doc.pdf': {
        const pdf =
          '%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj 2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj 3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>endobj 4 0 obj<</Length 39>>stream\nBT /F1 18 Tf 20 100 Td (PDF TEXT) Tj ET\nendstream endobj 5 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF'
        res.writeHead(200, { 'content-type': 'application/pdf', 'cache-control': 'no-store' })
        return res.end(pdf)
      }
      case '/page':
        return page()
      case '/slow': {
        const timer = setTimeout(page, Number(searchParams.get('ms')))
        res.on('close', () => clearTimeout(timer))
        return
      }
      case '/halves': {
        // The page's end comes later. With blank, that is all there is.
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        const first = searchParams.has('blank') ? '' : '<h1>First half</h1>'
        res.write(`<!doctype html><title>Halves</title>${first}`)
        const timer = setTimeout(() => res.end('<h1>Second half</h1>'), Number(searchParams.get('ms')))
        res.on('close', () => clearTimeout(timer))
        return
      }
      case '/file': {
        // One to save, whose headers come after head ms. Its second half comes body ms later,
        // or with cut, never.
        const wait = (name) => Number(searchParams.get(name) ?? 0)
        const half = 'x'.repeat(500)
        let timer = setTimeout(() => {
          const how = searchParams.has('inline') ? 'inline' : 'attachment'
          res.writeHead(200, {
            'content-type': 'text/csv',
            'content-length': '1000',
            'content-disposition': `${how}; filename="${searchParams.get('name')}"`,
          })
          res.write(half)
          timer = setTimeout(() => (searchParams.has('cut') ? res.destroy() : res.end(half)), wait('body'))
        }, wait('head'))
        res.on('close', () => clearTimeout(timer))
        return
      }
      case '/redirect':
        res.writeHead(302, { location: searchParams.get('to') })
        return res.end()
      case '/download':
        res.writeHead(200, {
          'content-type': 'application/octet-stream',
          'content-disposition': 'attachment; filename=file.bin',
        })
        return res.end('file')
      case '/nothing':
        res.writeHead(204)
        return res.end()
      default:
        res.writeHead(404)
        res.end()
    }
  })
  const sockets = new Set() // upgraded to WebSocket, so the server no longer counts them
  server.on('upgrade', (req, socket) => {
    if (req.url !== '/ws') return socket.destroy()
    sockets.add(socket)
    const accept = crypto
      .createHash('sha1')
      .update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64')
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    )
    socket.on('close', () => sockets.delete(socket))
    socket.on('error', () => {})
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const base = `http://127.0.0.1:${server.address().port}`
  return {
    hits,
    receipts,
    netHeaders,
    posted,
    endStreams: () => streams.splice(0).forEach((s) => s.end('data: two\n\n')),
    cross: (p) => base.replace('127.0.0.1', 'localhost') + p,
    url: (path) => base + path,
    close() {
      for (const socket of sockets) socket.destroy()
      server.close()
      server.closeAllConnections()
    },
  }
}

// Loopback TLS fixture with a fresh certificate for tls.test.
export async function startTlsSite() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-bridge-tls-'))
  const [key, cert] = ['key.pem', 'cert.pem'].map((f) => path.join(dir, f))
  let credentials
  try {
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'ec',
        '-pkeyopt',
        'ec_paramgen_curve:prime256v1',
        '-nodes',
        '-days',
        '1',
        '-subj',
        '/CN=tls.test',
        '-addext',
        'subjectAltName=DNS:tls.test',
        '-keyout',
        key,
        '-out',
        cert,
      ],
      { env: { PATH: process.env.PATH }, stdio: 'ignore' },
    )
    credentials = { key: fs.readFileSync(key), cert: fs.readFileSync(cert) }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
  const hits = []
  const server = https.createServer(credentials, (req, res) => {
    const u = new URL(req.url, 'https://localhost')
    hits.push(u.pathname + u.search)
    const title = (u.searchParams.get('title') || 'Page').replace(/[<&]/g, '')
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    res.end(`<!doctype html><title>${title}</title><h1>${title}</h1>`)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const port = server.address().port
  return {
    hits,
    http: (p) => `http://tls.test:${port}${p}`,
    https: (p) => `https://tls.test:${port}${p}`,
    close() {
      server.closeAllConnections()
      server.close()
    },
  }
}
