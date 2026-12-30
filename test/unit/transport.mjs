import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { connect } from 'node:net'
import { join, resolve } from 'node:path'
import { PassThrough } from 'node:stream'
import { setTimeout as sleep } from 'node:timers/promises'
import { createNativeDecoder, encodeNative, lines } from '../../host/framing.mjs'
import { PROTOCOL_VERSION as protocol } from '../../extension/protocol.js'

const root = resolve(import.meta.dirname, '../..')
const hello = { type: 'hello', protocol, version: '1.4.2' }
const jsonLine = (msg) => JSON.stringify(msg) + '\n'

function inbox(stream, native = false) {
  const queue = new PassThrough({ objectMode: true })
  const push = (msg) => queue.write(msg)
  stream.on('data', native ? createNativeDecoder(push) : lines((line) => push(JSON.parse(line))))
  stream.on('end', () => queue.end())
  const messages = queue[Symbol.asyncIterator]()
  return async () => {
    const { value, done } = await messages.next()
    assert.ok(!done, 'Stream ended without a reply')
    return value
  }
}

function fixture(t, socketOverride, { localBin = false, env: more = {} } = {}) {
  const home = mkdtempSync('/tmp/ab-unit-')
  const path = join(home, 'run', 'agent-bridge.sock')
  const env = {
    PATH: localBin ? home + ':' + process.env.PATH : process.env.PATH,
    HOME: home,
    AGENT_BRIDGE_SOCKET: socketOverride ?? path,
    ...more,
  }
  const children = []
  const sockets = []
  t.after(async () => {
    for (const socket of sockets) socket.destroy()
    for (const { proc, exit } of children) {
      proc.kill()
      await exit
    }
    rmSync(home, { recursive: true, force: true })
  })
  function start(native, args = []) {
    const file = native ? 'host/host.mjs' : 'mcp/server.mjs'
    const proc = spawn(join(root, file), args, { env, stdio: ['pipe', 'pipe', 'pipe'] })
    const child = {
      proc,
      exit: once(proc, 'exit'),
      read: inbox(proc.stdout, native),
      send: (msg) => proc.stdin.write(native ? encodeNative(msg) : jsonLine({ jsonrpc: '2.0', ...msg })),
    }
    children.push(child)
    return child
  }
  async function client() {
    for (let i = 0; !existsSync(path) && i < 200; i++) await sleep(10)
    const socket = connect(path)
    sockets.push(socket)
    await once(socket, 'connect')
    return { socket, read: inbox(socket), send: (msg) => socket.write(jsonLine(msg)) }
  }
  return { path, homeDir: home, host: () => start(true), mcp: (args) => start(false, args), client }
}

async function handshake(host) {
  host.send(hello)
  assert.deepEqual(await host.read(), { ...hello, type: 'ready' })
}

export { hello, jsonLine, inbox, fixture, handshake }
