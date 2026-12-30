import assert from 'node:assert/strict'
import { once } from 'node:events'
import { existsSync, mkdirSync, statSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { createNativeDecoder, encodeNative, lines, socketPath } from '../../host/framing.mjs'
import { PROTOCOL_VERSION as protocol, ERRORS } from '../../extension/protocol.js'

import { hello, jsonLine, inbox, fixture, handshake } from './transport.mjs'

const request = { id: 'same', protocol, method: 'list_tabs', params: {} }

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
    assert.deepEqual(await host.read(), { type: 'cancel', id: lost.id })
    host.send({ id: lost.id, result: 'ignored' })
    b.send(request)
    host.send({ id: (await host.read()).id, result: 'alive' })
    assert.equal((await b.read()).result, 'alive')
  },
)

integration('a closed client cancels its call only if that was sent and not answered', async (t) => {
  const f = fixture(t)
  const host = f.host()
  const [early, done, late] = [await f.client(), await f.client(), await f.client()]
  early.send(request)
  early.socket.end()
  await once(early.socket, 'close')
  await handshake(host)
  done.send(request)
  host.send({ id: (await host.read()).id, result: 'answered' })
  assert.equal((await done.read()).result, 'answered')
  done.socket.destroy()
  late.send(request)
  const { id, method } = await host.read()
  assert.equal(method, request.method)
  late.socket.destroy()
  assert.deepEqual(await host.read(), { type: 'cancel', id })
})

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
    for (const term of [msg.version, '1.4.0', msg.protocol ?? 'legacy', 'Reinstall', 'restart']) {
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
  'MCP negotiates, lists 19 tools, validates before connecting and reports NOT_RUNNING',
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
      assert.equal(init.serverInfo.version, '1.4.0')
      assert.ok(init.instructions)
    }
    assert.deepEqual(await rpc('ping'), {})
    const { tools } = await rpc('tools/list')
    assert.deepEqual(
      tools.map((tool) => tool.name),
      [
        'list_tabs',
        'open_tab',
        'navigate',
        'close_tab',
        'snapshot',
        'wait',
        'screenshot',
        'scroll',
        'click',
        'hover',
        'type',
        'select_option',
        'set_checked',
        'upload_file',
        'press_key',
        'handle_dialog',
        'evaluate',
        'network_requests',
        'browser_api',
      ],
    )
    assert.ok(Object.hasOwn(tools.find((tool) => tool.name === 'click').inputSchema.properties, 'real'))
    assert.equal(tools[0].inputSchema.properties.limit.default, 50)
    // Every action can return its page. The rest has none, or is a read itself.
    assert.deepEqual(
      tools.filter((tool) => !tool.inputSchema.properties.snapshot).map((tool) => tool.name),
      ['list_tabs', 'close_tab', 'snapshot', 'screenshot', 'network_requests', 'browser_api'],
    )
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
      ['click', { ref: 'e1', real: true, force: true }],
      ['press_key', { tabId: 3 }],
      ['handle_dialog', { tabId: 3, accept: 'yes' }],
      ['click', { ref: 'e1', button: 'back' }],
      ['click', { ref: 'e1', count: 3 }],
      ['click', { ref: 'e1', modifiers: ['Ctrl'] }],
      ['click', { ref: 'e1', modifiers: 'Shift' }],
      ['click', { ref: 'e1', at: [1] }],
      ['click', { ref: 'e1', at: [1, 2, 3] }],
      ['click', { ref: 'e1', at: ['1', 2] }],
      ['click', { ref: 'e1', snapshot: true }],
      ['navigate', { tabId: 1, url: 'x', snapshot: 'all' }],
      ['close_tab', { tabId: 1, snapshot: 'diff' }],
      ['type', { ref: 'e1' }],
      ['type', { text: 'x' }],
      ['type', { tabId: 1, text: 'x' }],
      ['type', { text: 'x', real: true }],
      ['upload_file', { ref: 'e1', paths: [] }],
      ['upload_file', { ref: 'e1', paths: [1] }],
      ['select_option', { ref: 'e1', options: [] }],
      ['select_option', { ref: 'e1', options: ['x', null] }],
      ['select_option', { ref: 'e1', options: Array(101).fill('a') }],
      ['browser_api', { method: 'tabs.query', args: {} }],
      ['browser_api', { args: [] }],
      ['network_requests', { tabId: 1, limit: 501 }],
      ['network_requests', { tabId: 1, bodies: 'all' }],
      ['network_requests', { tabId: 1, bodies: true, maxChars: 0 }],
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
      ['click', { ref: 'e1', real: true, button: 'right' }],
      ['press_key', { tabId: 3, key: 'Enter' }],
      ['handle_dialog', { tabId: 3, dialogId: '8', accept: true }],
      ['open_tab', { url: 'https://example.org/', agentsWindow: true, active: true }],
      ['click', { ref: 'e1', button: 'left', modifiers: ['Control', 'Meta', 'Alt', 'Shift'], count: 2 }],
      ['click', { ref: 'e1', real: true, at: [0, 7.5] }],
      ['hover', { ref: 'e1', real: true, at: [0, 7.5] }],
      ['hover', { ref: 'e1', real: false, at: [0, 7.5], snapshot: 'diff' }],
      ['type', { ref: 'e1', text: 'values', clear: false, submit: true }],
      ['type', { ref: 'e1', text: '', real: true }],
      ['type', { tabId: 3, text: 'values', real: true, submit: true, snapshot: 'diff' }],
      ['select_option', { ref: 'e1', options: Array(100).fill('x') }],
      ['set_checked', { ref: 'e1', checked: false, snapshot: 'diff' }],
      ['upload_file', { ref: 'e1', paths: ['/tmp/file'], snapshot: 'interactive' }],
      ['evaluate', { ref: 'e1', expression: '1 + 1', snapshot: 'full' }],
      ['network_requests', { tabId: -1, limit: 500, headers: true }],
      ['network_requests', { tabId: 3, bodies: true, maxChars: 1_000_000 }],
      ['network_requests', { tabId: 3, bodies: false }],
      ['browser_api', { method: 'example', args: [null, true, 1, 'x', [1], { nested: [false] }] }],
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
      // What an older add-on would do otherwise goes by a name that it doesn't know.
      const method = {
        click: args.at && 'click_at',
        type: args.real && 'type_real',
        network_requests: args.bodies && 'network_bodies',
      }[name]
      assert.equal(forwarded.method, method || name)
      assert.deepEqual(
        forwarded.params,
        args.real || ['press_key', 'handle_dialog'].includes(name) ? { ...args, activate: false } : args,
      )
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

integration("MCP returns an action's result, then the page it asked for as text of its own", async (t) => {
  const f = fixture(t)
  const host = f.host()
  await handshake(host)
  const m = f.mcp()
  const result = { tabId: 1, done: 'clicked e1' }
  const outline = 'Tab 1: Page\n\n- button "Go" [ref=e1]'
  const older =
    "the add-on in Zen is older than this server (1.4.0) and can't return the page; use the snapshot tool until it is updated"
  const text = (text) => ({ type: 'text', text })
  // Half an emoji, which a cut leaves and a page may hold: a strict client takes no reply with one.
  const cut = (half) => `Tab 1: Page 🦄\n\n- button "So ${half}…" [ref=e1]`
  for (const [more, ...content] of [
    [{ snapshot: outline }, text(JSON.stringify(result, null, 2)), text(outline)],
    [{ snapshot: cut('\ud83e') }, text(JSON.stringify(result, null, 2)), text(cut('\ufffd'))],
    [{ snapshotSkipped: 'why' }, text(JSON.stringify({ ...result, snapshotSkipped: 'why' }, null, 2))],
    [{}, text(JSON.stringify({ ...result, snapshotSkipped: older }, null, 2))],
  ]) {
    m.send({
      id: 1,
      method: 'tools/call',
      params: { name: 'click', arguments: { ref: 'e1', snapshot: 'diff' } },
    })
    host.send({ id: (await host.read()).id, result: { ...result, ...more } })
    assert.deepEqual((await m.read()).result, { content })
  }
})

// A host with stand-ins, and no display: each search finds a window of its own, titled with the
// mark looked for, which has the keyboard, and the helper answers with what it was asked and more.
async function hostWithout(t, more = '{}') {
  const f = fixture(t, undefined, { localBin: true, env: { DISPLAY: ':none' } })
  const standIn = (name, code) =>
    writeFileSync(join(f.homeDir, name), `#!/usr/bin/env node\n${code}`, { mode: 0o755 })
  standIn(
    'xdotool',
    `const fs = require('node:fs')
const log = require('node:os').homedir() + '/searches'
const [command, ...args] = process.argv.slice(2)
if (command === 'search') fs.appendFileSync(log, args.at(-1).replace(/[\\\\^]/g, '') + '\\n')
const found = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\\n').slice(0, -1) : []
console.log(command === 'getwindowname' ? found.at(-1) + 'Zen' : found.length)`,
  )
  standIn(
    'python3',
    `const more = (req) => (${more})
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const req = JSON.parse(line)
  console.log(JSON.stringify({ ...req, ok: true, ...more(req) }))
})`,
  )
  const host = f.host()
  await handshake(host)
  return host
}

integration('host looks for the window of an action once, whatever it sends there', async (t) => {
  const host = await hostWithout(t)
  const got = []
  for (const [mark, action, at] of [
    ['[aaaaaaaaaaaa] ', 'hover', { x: 1, y: 2 }],
    ['[aaaaaaaaaaaa] ', 'press', { x: 1, y: 2 }],
    ['[aaaaaaaaaaaa] ', 'unhover'],
    ['[bbbbbbbbbbbb] ', 'hover', { x: 1, y: 2 }],
  ]) {
    host.send({ type: 'ask', id: got.length, op: 'pointer', mark, action, ...at })
    const { result } = await host.read()
    got.push(`${result.action} ${result.wid}`)
  }
  assert.deepEqual(got, ['hover 1', 'press 1', 'unhover 1', 'hover 2'])
})

integration('host sends as much of a text at once as there are spare keys for', async (t) => {
  // There are two for Cyrillic letters, and none for Є. What was to be bound comes with the text.
  const host = await hostWithout(
    t,
    `req.op === 'bind' ? (bound = { keysyms: req.keysyms, part: req.part }, { codes: [], left:
      req.keysyms.filter((k) => k === 'U0404' || /^U04/.test(k)).slice(2).concat(req.keysyms.includes('U0404') ? 'U0404' : []) })
      : { ...bound, released: 9 }`,
  )
  const ask = async (op, more) => {
    host.send({ type: 'ask', id: 1, op, mark: '[aaaaaaaaaaaa] ', ...more })
    const { ok, code, error, text, select, part, keysyms, typed, focused, released } = (await host.read())
      .result
    return ok ? { text, select, part, keysyms, typed, focused, released } : `${code}: ${error}`
  }
  const sent = { focused: true, released: 9 }
  assert.deepEqual(await ask('typePart', { text: 'a\n🦄бвгд', select: true }), {
    ...{ text: 'a\n🦄бв', select: true, typed: 5, part: true, ...sent },
    keysyms: ['a', 'U0061', 'Return', 'U1F984', 'U0431', 'U0432', 'U0433', 'U0434'],
  })
  assert.deepEqual(await ask('typePart', { text: 'гд' }), {
    ...{ text: 'гд', select: false, typed: 2, part: true, ...sent },
    keysyms: ['U0433', 'U0434'],
  })
  assert.deepEqual(await ask('typePart', { text: '', select: true }), {
    ...{ text: '', select: true, typed: 0, part: true, keysyms: ['a'], ...sent },
  })
  assert.deepEqual(await ask('typeText', { text: 'hello' }), {
    ...{ text: 'hello', select: false, typed: 5, part: false, ...sent },
    keysyms: ['U0068', 'U0065', 'U006C', 'U006F'],
  })
  // Nothing goes if the first character can't, which with select would empty the field.
  assert.equal(
    await ask('typePart', { text: 'Єa', select: true }),
    'NOT_SENT: too few spare keys for it, so nothing was sent',
  )
  for (const args of [{ text: '' }, { text: 5, select: true }, {}])
    assert.equal(await ask('typePart', args), 'BAD_REQUEST: no text to type')
})

test(
  'host times out only AT-SPI, escalates a stuck process and keeps X11 alive',
  { timeout: 15000 },
  async (t) => {
    // A stand-in on this host's PATH deliberately ignores SIGTERM. No display or bus.
    const f = fixture(t, undefined, { localBin: true })
    writeFileSync(
      join(f.homeDir, 'python3'),
      `#!/usr/bin/env node
const role = process.argv[process.argv.indexOf('--role')+1]
const fs = require('node:fs')
const log = require('node:os').homedir() + '/signals'
process.on('SIGTERM',()=> {
  fs.appendFileSync(log, role + ' TERM\\n')
  if(role === 'x11') process.exit(0)
})
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
  const {id,op}=JSON.parse(line)
  if(role === 'atspi' && !fs.existsSync(log)) return
  console.log(JSON.stringify({id,ok:true,pid:process.pid,role,op}))
})
`,
      { mode: 0o755 },
    )
    const host = f.host()
    await handshake(host)
    const ask = (id, op) => host.send({ type: 'ask', id, op })
    ask(1, 'dialogs')
    ask(2, 'resync')
    const x11 = await host.read()
    assert.equal(x11.id, 2)
    assert.equal(x11.result.role, 'x11')
    const timeout = await host.read()
    assert.equal(timeout.id, 1)
    assert.equal(timeout.result.code, 'HELPER_TIMEOUT')
    ask(3, 'dialogs')
    const retry = await host.read()
    assert.equal(retry.result.role, 'atspi')
    assert.equal(retry.result.op, 'list')
    assert.equal(readFileSync(join(f.homeDir, 'signals'), 'utf8'), 'atspi TERM\n')
    ask(4, 'resync')
    assert.equal((await host.read()).result.pid, x11.result.pid)
    host.proc.stdin.end()
    assert.equal((await host.exit)[0], 0)
    assert.match(readFileSync(join(f.homeDir, 'signals'), 'utf8'), /x11 TERM/)
  },
)
