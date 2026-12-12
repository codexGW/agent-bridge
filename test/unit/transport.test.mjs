import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { connect, createServer } from 'node:net'
import { dirname, join, resolve } from 'node:path'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { createNativeDecoder, encodeNative, lines, socketPath } from '../../host/framing.mjs'
import { PROTOCOL_VERSION as protocol, ERRORS } from '../../extension/protocol.js'

const root = resolve(import.meta.dirname, '../..')
const hello = { type: 'hello', protocol, version: '1.0.0' }
const request = { id: 'same', protocol, method: 'list_tabs', params: {} }
const jsonLine = (msg) => JSON.stringify(msg) + '\n'

test('UTF-8 lines and native frames survive split headers, code points, batches and 5 MB bodies', () => {
  const values = [{ name: '☀️' }, { text: 'x'.repeat(5_000_000) + '🦊' }, { id: 2 }]
  for (const native of [false, true]) {
    const chunks = native
      ? Buffer.concat(values.map(encodeNative))
      : Buffer.from('\n' + values.map(jsonLine).join(''))
    if (native) assert.equal(chunks.readUInt32LE(), Buffer.byteLength(JSON.stringify(values[0])))
    const found = []
    const feed = native
      ? createNativeDecoder((m) => found.push(m))
      : lines((line) => found.push(JSON.parse(line)))
    for (let i = 0; i < chunks.length;) {
      const size = i < 40 ? 1 : 1009
      feed(chunks.subarray(i, i + size))
      i += size
    }
    assert.deepEqual(found, values)
  }
})

test('socket path respects override, runtime directory and uid fallback', () => {
  const old = process.env
  try {
    process.env = { ...old, AGENT_BRIDGE_SOCKET: 'override', XDG_RUNTIME_DIR: '/runtime' }
    assert.equal(socketPath(), 'override')
    delete process.env.AGENT_BRIDGE_SOCKET
    assert.equal(socketPath(), '/runtime/agent-bridge.sock')
    delete process.env.XDG_RUNTIME_DIR
    assert.equal(socketPath(), `/run/user/${process.getuid()}/agent-bridge.sock`)
  } finally {
    process.env = old
  }
})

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

function fixture(t, socketOverride) {
  const home = mkdtempSync('/tmp/ab-unit-')
  const path = join(home, 'run', 'agent-bridge.sock')
  const env = { PATH: process.env.PATH, HOME: home, AGENT_BRIDGE_SOCKET: socketOverride ?? path }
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
  return { path, host: () => start(true), mcp: (args) => start(false, args), client }
}

async function handshake(host) {
  host.send(hello)
  assert.deepEqual(await host.read(), { ...hello, type: 'ready' })
}

const integration = (name, fn) => test(name, { timeout: 8000 }, fn)

integration(
  'host buffers until hello, validates each call and isolates concurrent ids and host asks',
  async (t) => {
    const f = fixture(t)
    const host = f.host()
    const a = await f.client()
    const b = await f.client()
    assert.equal(statSync(f.path).mode & 0o777, 0o600)
    assert.equal(statSync(dirname(f.path)).mode & 0o777, 0o700)
    a.send(request)
    a.socket.write('bad json\n')
    assert.equal((await a.read()).error.code, ERRORS.INVALID_REQUEST)
    for (const wrong of [0, undefined]) {
      b.send({ ...request, protocol: wrong })
      const refused = await b.read()
      assert.equal(refused.id, request.id)
      assert.equal(refused.error.code, ERRORS.VERSION_MISMATCH)
    }
    await handshake(host)
    const one = await host.read()
    assert.deepEqual(one, { ...request, id: one.id })
    b.send({ ...request, params: { query: '🦊' }, deadline: 1234 })
    const two = await host.read()
    assert.notEqual(one.id, two.id)
    assert.equal(two.deadline, 1234)
    assert.equal(two.params.query, '🦊')
    host.send({ type: 'ask', id: two.id, op: 'later' })
    const answer = await host.read()
    assert.equal(answer.type, 'answer')
    assert.equal(answer.error.code, ERRORS.UNKNOWN_COMMAND)
    host.send({ id: two.id, result: 'second' })
    host.send({ id: one.id, error: { code: 'BAD', message: 'first' } })
    assert.deepEqual(await b.read(), { id: request.id, result: 'second' })
    assert.deepEqual(await a.read(), { id: request.id, error: { code: 'BAD', message: 'first' } })
    a.send(request)
    const lost = await host.read()
    a.socket.destroy()
    host.send({ id: lost.id, result: 'ignored' })
    b.send(request)
    host.send({ id: (await host.read()).id, result: 'alive' })
    assert.equal((await b.read()).result, 'alive')
  },
)

for (const msg of [
  { ...hello, version: '9.0', protocol: 77 },
  { type: 'version', version: '0.3.0' },
]) {
  integration(`native ${msg.type} mismatch rejects buffered calls and exits 1`, async (t) => {
    const f = fixture(t)
    const host = f.host()
    const client = await f.client()
    client.send(request)
    client.send({ ...request, protocol: -1 })
    assert.equal((await client.read()).error.code, ERRORS.VERSION_MISMATCH)
    host.send(msg)
    const fatal = await host.read()
    assert.equal(fatal.type, 'fatal')
    assert.equal(fatal.code, ERRORS.VERSION_MISMATCH)
    for (const term of [msg.version, '1.0.0', msg.protocol ?? 'legacy', 'Reinstall', 'restart']) {
      assert.ok(fatal.message.includes(term))
    }
    assert.equal((await client.read()).error.code, ERRORS.VERSION_MISMATCH)
    assert.equal((await host.exit)[0], 1)
    assert.ok(!existsSync(f.path))
  })
}

integration('live host survives a duplicate, new host replaces stale socket after a crash', async (t) => {
  const f = fixture(t)
  const first = f.host()
  await handshake(first)
  const duplicate = f.host()
  const fatal = await duplicate.read()
  assert.equal(fatal.type, 'fatal')
  assert.match(fatal.message, /already running/)
  assert.equal((await duplicate.exit)[0], 1)
  const client = await f.client()
  client.send(request)
  assert.equal((await first.read()).method, request.method)
  first.proc.kill('SIGKILL')
  await first.exit
  assert.ok(statSync(f.path).isSocket())
  await handshake(f.host())
})

for (const how of ['EOF', 'SIGTERM', 'SIGINT']) {
  integration(`${how} flushes DISCONNECTED to pending clients and removes the socket`, async (t) => {
    const f = fixture(t)
    const host = f.host()
    await handshake(host)
    const clients = [await f.client(), await f.client()]
    for (const client of clients) {
      client.send(request)
      await host.read()
    }
    if (how === 'EOF') host.proc.stdin.end()
    else host.proc.kill(how)
    for (const client of clients) {
      const reply = await client.read()
      assert.equal(reply.id, request.id)
      assert.equal(reply.error.code, ERRORS.DISCONNECTED)
      assert.match(reply.error.message, /may have taken effect/)
    }
    assert.equal((await host.exit)[0], 0)
    assert.ok(!existsSync(f.path))
  })
}

integration(
  'MCP negotiates, lists six tools, validates before connecting and reports NOT_RUNNING',
  async (t) => {
    const f = fixture(t)
    const m = f.mcp()
    const rpc = async (method, params) => {
      m.send({ id: 0, method, params })
      const msg = await m.read()
      assert.equal(msg.id, 0)
      assert.equal(msg.jsonrpc, '2.0')
      return msg.result
    }
    for (const protocolVersion of ['2025-06-18', '2025-03-26', '2024-11-05', 'future']) {
      const init = await rpc('initialize', { protocolVersion })
      assert.equal(init.protocolVersion, protocolVersion === 'future' ? '2025-06-18' : protocolVersion)
      assert.equal(init.serverInfo.version, '1.0.0')
      assert.ok(init.instructions)
    }
    assert.deepEqual(await rpc('ping'), {})
    const { tools } = await rpc('tools/list')
    assert.deepEqual(
      tools.map((tool) => tool.name),
      ['list_tabs', 'open_tab', 'navigate', 'close_tab', 'snapshot', 'screenshot'],
    )
    assert.equal(tools[0].inputSchema.properties.limit.default, 50)
    const call = (name, args) => rpc('tools/call', { name, arguments: args })
    for (const args of [
      null,
      [],
      { limit: 0 },
      { limit: 1001 },
      { limit: 2.1 },
      { query: null },
      { windowId: '2' },
      { windowId: 2.5 },
      { constructor: 3 },
      { unknown: true },
    ]) {
      assert.match((await call('list_tabs', args)).content[0].text, /^INVALID_REQUEST:/)
    }
    for (const [name, args] of [
      ['navigate', { tabId: 1 }],
      ['snapshot', { maxChars: 999 }],
      ['snapshot', { maxChars: 200001 }],
      ['snapshot', { ref: 1 }],
      ['screenshot', { format: 'gif' }],
      ['screenshot', { maxWidth: 319 }],
      ['screenshot', { maxWidth: 3841 }],
      ['close_tab', { tabId: false }],
      ['open_tab', { url: 'x', active: 1 }],
      ['open_tab', { url: 'x', agentsWindow: true, windowId: 2 }],
    ]) {
      assert.match((await call(name, args)).content[0].text, /^INVALID_REQUEST:/)
    }
    assert.match((await call('unknown')).content[0].text, /^UNKNOWN_COMMAND:/)
    const absent = await call('list_tabs', { windowId: 3 })
    assert.ok(absent.isError)
    assert.match(absent.content[0].text, /^NOT_RUNNING: .*Zen/)
    const host = f.host()
    await handshake(host)
    host.proc.kill('SIGKILL')
    await host.exit
    assert.match((await call('list_tabs')).content[0].text, /^NOT_RUNNING:/)
  },
)

integration(
  'MCP --no-activate sends canonical names, protocol and deadline, preserves coded errors',
  async (t) => {
    const f = fixture(t)
    const host = f.host()
    await handshake(host)
    const m = f.mcp(['--no-activate'])
    for (const [name, args] of [
      ['open_tab', { url: 'https://example.org/', agentsWindow: true, active: true }],
      ['list_tabs', { windowId: 2, limit: 1000 }],
      ['navigate', { tabId: 3, url: 'https://example.org/' }],
      ['close_tab', { tabId: 3 }],
      ['snapshot', { ref: 'e10', interactive: true, diff: true, maxChars: 200000 }],
      ['screenshot', { tabId: 4, format: 'png', fullPage: true, maxWidth: 3840 }],
    ]) {
      const before = Date.now()
      m.send({ id: 'test', method: 'tools/call', params: { name, arguments: args } })
      const forwarded = await host.read()
      assert.equal(forwarded.protocol, protocol)
      assert.equal(forwarded.method, name)
      assert.deepEqual(forwarded.params, args)
      assert.ok(forwarded.deadline >= before + 55_000 && forwarded.deadline <= Date.now() + 55_000)
      host.send({ id: forwarded.id, error: { code: 'EXPIRED', message: 'too late' } })
      assert.equal((await m.read()).result.content[0].text, 'EXPIRED: too late')
    }
  },
)

integration('MCP cancellation closes just that socket and suppresses its reply', async (t) => {
  const f = fixture(t)
  const server = createServer()
  t.after(() => server.close())
  mkdirSync(dirname(f.path))
  server.listen(f.path)
  await once(server, 'listening')
  const m = f.mcp()
  const connected = once(server, 'connection')
  m.send({ id: 1, method: 'tools/call', params: { name: 'list_tabs' } })
  const [socket] = await connected
  const closed = once(socket, 'close')
  assert.equal((await inbox(socket)()).protocol, protocol)
  m.send({ method: 'notifications/cancelled', params: { requestId: 1 } })
  await closed
  m.send({ id: 2, method: 'ping' })
  assert.deepEqual(await m.read(), { id: 2, jsonrpc: '2.0', result: {} })
})

integration('a 5 MB UTF-8 result reaches the caller through the host and MCP server', async (t) => {
  const f = fixture(t)
  const host = f.host()
  await handshake(host)
  const m = f.mcp()
  m.send({ id: 'large', method: 'tools/call', params: { name: 'list_tabs' } })
  const call = await host.read()
  const result = '🍊\n'.repeat(1_000_000)
  host.send({ id: call.id, result })
  const reply = await m.read()
  assert.equal(reply.id, 'large')
  assert.equal(reply.result.content[0].text, result)
})

integration('MCP reports a failed connection before dispatch without implying an effect', async (t) => {
  const m = fixture(t, '/tmp/' + 'x'.repeat(200)).mcp()
  m.send({ id: 2, method: 'tools/call', params: { name: 'close_tab', arguments: { tabId: 5 } } })
  const { result } = await m.read()
  assert.equal(result.isError, true)
  assert.match(
    result.content[0].text,
    /^DISCONNECTED: Connecting .*failed .*EINVAL.*Nothing was sent to the browser/,
  )
  assert.doesNotMatch(result.content[0].text, /may have taken effect/)
})

integration('MCP returns a screenshot as image then text, preserving bytes and note', async (t) => {
  const f = fixture(t)
  const host = f.host()
  await handshake(host)
  const m = f.mcp()
  m.send({ id: 1, method: 'tools/call', params: { name: 'screenshot' } })
  const call = await host.read()
  const image = { data: 'AAE+/w==', mimeType: 'image/jpeg' }
  host.send({ id: call.id, result: { ...image, note: 'Tab 1, zoom 150%' } })
  assert.deepEqual((await m.read()).result, {
    content: [
      { type: 'image', ...image },
      { type: 'text', text: 'Tab 1, zoom 150%' },
    ],
  })
})
