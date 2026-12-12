#!/usr/bin/env node
// stdout is the native messaging port. All diagnostics go to stderr.
import { chmodSync, lstatSync, mkdirSync, readFileSync, unlinkSync } from 'node:fs'
import { connect, createServer } from 'node:net'
import { dirname } from 'node:path'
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
    // Host operations are added alongside the tools that need them.
    send({
      type: 'answer',
      id: msg.id,
      error: { code: ERRORS.UNKNOWN_COMMAND, message: `Unknown host operation: ${msg.op}` },
    })
    return
  }
  const call = pending.get(msg?.id)
  if (!call) return
  pending.delete(msg.id)
  reply(call.socket, call.id, msg.error ? { error: msg.error } : { result: msg.result })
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
