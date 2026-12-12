#!/usr/bin/env node
// stdout is the native messaging port. All diagnostics go to stderr.
import { constants, chmodSync, lstatSync, mkdirSync, readFileSync, unlinkSync } from 'node:fs'
import { connect, createServer } from 'node:net'
import { open } from 'node:fs/promises'
import { basename, dirname, isAbsolute } from 'node:path'
import { ERRORS, PROTOCOL_VERSION as protocol } from '../extension/protocol.js'
import { createNativeDecoder, encodeNative, lines, socketPath } from './framing.mjs'

const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url)))
const path = socketPath()
const clients = new Set()
const pending = new Map()
let nextId = 0
let ready = false
let stopping = false

const send = (message) => process.stdout.write(encodeNative(message))
function reply(socket, id, body) {
  if (socket.writable) socket.write(JSON.stringify({ id, ...body }) + '\n')
}

function mismatch(peer, received) {
  return {
    code: ERRORS.VERSION_MISMATCH,
    message: `${peer} uses protocol ${received ?? 'unknown'}, host ${version} uses protocol ${protocol}. Reinstall the add-on and native host from the same checkout and restart Zen and the MCP server.`,
  }
}

function fromBrowser(msg) {
  if (stopping) return
  if (msg?.type === 'hello' || msg?.type === 'version') {
    if (msg.type !== 'hello' || msg.protocol !== protocol) {
      return fatal(
        mismatch(`Add-on ${msg.version ?? 'unknown'}`, msg.type === 'version' ? 'legacy' : msg.protocol),
      )
    }
    send({ type: 'ready', protocol, version })
    ready = true
    for (const call of pending.values()) {
      if (call.buffered) forward(call)
    }
    return
  }
  if (!ready) return
  if (msg?.type === 'ask') {
    void answer(msg)
    return
  }
  const call = pending.get(msg?.id)
  if (!call) return
  pending.delete(msg.id)
  reply(call.socket, call.id, msg.error ? { error: msg.error } : { result: msg.result })
}

async function answer({ id, op, ...args }) {
  let body
  if (op !== 'readFile') {
    body = { error: { code: ERRORS.UNKNOWN_COMMAND, message: `Unknown host operation: ${op}` } }
  } else {
    try {
      body = { result: await readFile(args) }
    } catch (e) {
      body = { error: { code: ERRORS.INVALID_REQUEST, message: String(e.message ?? e).slice(0, 500) } }
    }
  }
  if (!stopping) send({ type: 'answer', id, ...body })
}

// One chunk of a file, for upload_file: the add-on can't read files, so it
// asks for each chunk in turn and builds the file in the page. A message to
// the browser is at most 1 MB, so a chunk is 512 KiB (about 700 KB in
// base64). Each chunk also gives the file's name, type, size and
// modification time, so the add-on can tell a file that changed between
// chunks. Any file the user can read.
const CHUNK_BYTES = 512 * 1024
async function readFile({ path: p, offset = 0 }) {
  if (typeof p !== 'string' || !isAbsolute(p))
    throw new Error(`${JSON.stringify(p)} isn't an absolute path: give the file's full path, starting with /`)
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('bad offset')
  let fh
  try {
    fh = await open(p, constants.O_RDONLY | constants.O_NONBLOCK)
  } catch (e) {
    throw new Error(
      e.code === 'ENOENT'
        ? `there is no file at ${p}`
        : e.code === 'EACCES'
          ? `${p} can't be read: permission denied`
          : `${p} can't be opened: ${e.message}`,
      { cause: e },
    )
  }
  try {
    const st = await fh.stat()
    if (st.isDirectory()) throw new Error(`${p} is a folder, not a file`)
    if (!st.isFile()) throw new Error(`${p} isn't a regular file`)
    if (offset > st.size) throw new Error('bad offset')
    const want = Math.min(CHUNK_BYTES, st.size - offset)
    const buf = Buffer.alloc(want)
    let got = 0
    while (got < want) {
      const { bytesRead } = await fh.read(buf, got, want - got, offset + got)
      if (!bytesRead) break
      got += bytesRead
    }
    const after = await fh.stat()
    if (got !== want || after.size !== st.size || after.mtimeMs !== st.mtimeMs)
      throw new Error(`${p} changed while it was read`)
    return {
      name: basename(p),
      type: typeOf(p),
      size: st.size,
      mtimeMs: Math.floor(st.mtimeMs),
      data: buf.toString('base64'),
      eof: offset + got >= st.size,
    }
  } finally {
    await fh.close()
  }
}

// A file's type from its extension, as browsers give a picked file one; "" if unknown.
const TYPES = {
  txt: 'text/plain',
  csv: 'text/csv',
  tsv: 'text/tab-separated-values',
  md: 'text/markdown',
  html: 'text/html',
  htm: 'text/html',
  css: 'text/css',
  js: 'text/javascript',
  mjs: 'text/javascript',
  json: 'application/json',
  xml: 'text/xml',
  pdf: 'application/pdf',
  zip: 'application/zip',
  gz: 'application/gzip',
  tar: 'application/x-tar',
  '7z': 'application/x-7z-compressed',
  rtf: 'application/rtf',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  odt: 'application/vnd.oasis.opendocument.text',
  ods: 'application/vnd.oasis.opendocument.spreadsheet',
  odp: 'application/vnd.oasis.opendocument.presentation',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  bmp: 'image/bmp',
  ico: 'image/vnd.microsoft.icon',
  avif: 'image/avif',
  heic: 'image/heic',
  tif: 'image/tiff',
  tiff: 'image/tiff',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  flac: 'audio/flac',
  m4a: 'audio/mp4',
  opus: 'audio/ogg',
  mp4: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
  mkv: 'video/x-matroska',
  avi: 'video/x-msvideo',
  ogv: 'video/ogg',
}
function typeOf(name) {
  const ext = /\.([A-Za-z0-9]{1,10})$/.exec(name)?.[1].toLowerCase()
  return (ext && Object.hasOwn(TYPES, ext) && TYPES[ext]) || ''
}

function forward(call) {
  clearTimeout(call.timer)
  send(call.buffered)
  call.buffered = null
}

function fromClient(socket, line) {
  if (stopping) return
  let msg
  try {
    msg = JSON.parse(line)
  } catch {
    return reply(socket, null, { error: { code: ERRORS.INVALID_REQUEST, message: 'Bad JSON' } })
  }
  const { id, method, params, deadline } = msg ?? {}
  if (msg?.protocol !== protocol)
    return reply(socket, id ?? null, { error: mismatch('MCP server', msg?.protocol) })
  if (
    !(typeof id === 'string' || Number.isFinite(id)) ||
    typeof method !== 'string' ||
    !params ||
    typeof params !== 'object' ||
    Array.isArray(params) ||
    (deadline !== undefined && !Number.isFinite(deadline))
  ) {
    return reply(socket, id ?? null, {
      error: { code: ERRORS.INVALID_REQUEST, message: 'Expected {id, protocol, method, params, deadline?}' },
    })
  }

  // Distinct clients routinely use the same request id.
  const key = ++nextId
  const call = { socket, id, buffered: { id: key, protocol, method, params, deadline } }
  pending.set(key, call)
  if (ready) return forward(call)
  call.timer = setTimeout(() => {
    pending.delete(key)
    reply(socket, id, { error: mismatch('Add-on (no hello)', null) })
  }, 3000)
}

const server = createServer((socket) => {
  clients.add(socket)
  socket.on(
    'data',
    lines((line) => fromClient(socket, line)),
  )
  socket.on('error', () => socket.destroy())
  socket.on('close', () => {
    clients.delete(socket)
    for (const [key, call] of pending) {
      if (call.socket !== socket) continue
      clearTimeout(call.timer)
      pending.delete(key)
    }
  })
})

const disconnected = {
  code: ERRORS.DISCONNECTED,
  message: 'The browser connection ended before a reply. The command may have taken effect.',
}

function shutdown(status = 0, error = disconnected) {
  if (stopping) return
  stopping = true
  if (server.listening) server.close() // Node also unlinks the socket it bound.
  for (const call of pending.values()) {
    clearTimeout(call.timer)
    reply(call.socket, call.id, { error: call.buffered ? error : disconnected })
  }
  pending.clear()
  // Drain both the final native frame and all client replies, even on SIGTERM.
  setTimeout(() => process.exit(status), 1000)
  const streams = [process.stdout, ...clients].filter((stream) => stream.writable)
  Promise.all(streams.map((stream) => new Promise((resolve) => stream.end(resolve)))).then(() =>
    process.exit(status),
  )
}

function fatal(error) {
  if (stopping) return
  console.error(error.message)
  send({ type: 'fatal', ...error })
  shutdown(1, error)
}

// Probe only existing sockets. Never remove a file or a replacement listener.
async function prepare() {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const old = lstatSync(path, { throwIfNoEntry: false })
  if (!old?.isSocket()) return
  const live = await new Promise((resolve, reject) => {
    const probe = connect(path, () => {
      probe.destroy()
      resolve(true)
    })
    probe.on('error', (e) => (['ECONNREFUSED', 'ENOENT'].includes(e.code) ? resolve(false) : reject(e)))
  })
  if (live) throw Error('Agent Bridge is already running in another browser. Turn it off there first.')
  if (lstatSync(path, { throwIfNoEntry: false })?.ino === old.ino) unlinkSync(path)
}

const failed = (e) => fatal({ code: ERRORS.INTERNAL_ERROR, message: e.message })
server.on('error', failed)
process.stdout.on('error', () => shutdown(1))
process.on('SIGTERM', () => shutdown())
process.on('SIGINT', () => shutdown())
try {
  await prepare()
  server.listen(path, () => {
    try {
      chmodSync(path, 0o600)
      process.stdin.on('end', () => shutdown())
      process.stdin.on(
        'data',
        createNativeDecoder(fromBrowser, () => console.error('Bad JSON from add-on')),
      )
    } catch (e) {
      failed(e)
    }
  })
} catch (e) {
  failed(e)
}
