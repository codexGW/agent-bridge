#!/usr/bin/env node
// stdout is the native messaging port. All diagnostics go to stderr.
import { execFile, spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { keysym } from './keys.mjs'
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

const BROWSER_PID = process.ppid
const asks = {
  readFile,
  keyCheck,
  keyWindow,
  sendKey,
  typeText,
  typePart: (args) => typeText({ ...args, part: true }),
  pointer,
  resync: () => askHelper('x11', { op: 'resync' }),
  dialogs: () => askHelper('atspi', { op: 'list', pid: BROWSER_PID }),
  focusField: ({ dialog }) =>
    askHelper('atspi', { op: 'focusField', pid: BROWSER_PID, dialog: String(dialog) }),
  fieldFocused: ({ dialog }) =>
    askHelper('atspi', { op: 'fieldFocused', pid: BROWSER_PID, dialog: String(dialog) }),
  answerDialog: ({ dialog, accept, text }) =>
    askHelper('atspi', {
      op: 'answer',
      pid: BROWSER_PID,
      dialog: String(dialog),
      accept: accept === true,
      text,
    }),
}

async function answer({ id, op, ...args }) {
  delete args.type
  let body
  if (!Object.hasOwn(asks, op)) {
    body = { error: { code: ERRORS.UNKNOWN_COMMAND, message: `Unknown host operation: ${op}` } }
  } else {
    try {
      body = { result: await asks[op](args) }
    } catch (e) {
      body = {
        error: {
          code: op === 'readFile' ? ERRORS.INVALID_REQUEST : ERRORS.HOST_ERROR,
          message: String(e.message ?? e).slice(0, 500),
        },
      }
    }
  }
  if (!stopping) send({ type: 'answer', id, ...body })
}

// One process per role. A blocked accessibility bus cannot interrupt X11
// cleanup. Wait for the old process to leave before opening its journal again.
const helpers = new Map()
const script = fileURLToPath(new URL('./desktop/helper.py', import.meta.url))
function startHelper(role) {
  const proc = spawn('python3', ['-I', script, '--role', role, '--parent', String(process.pid)], {
    stdio: ['pipe', 'pipe', 'ignore'],
    detached: true,
  })
  const h = { proc, waiting: new Map(), next: 0 }
  helpers.set(role, h)
  proc.stdin.on('error', () => {})
  proc.stdout.on(
    'data',
    lines((line) => {
      let r
      try {
        r = JSON.parse(line)
      } catch {
        return
      }
      const settle = h.waiting.get(r.id)
      h.waiting.delete(r.id)
      delete r.id
      settle?.(r)
    }),
  )
  h.closed = new Promise((resolve) => {
    let reason
    proc.on('error', (e) => {
      reason = e.message
    })
    proc.on('close', (code, signal) => {
      clearTimeout(h.kill)
      helpers.delete(role)
      if (role === 'x11') {
        clearTimeout(unbindTimer)
        bound = []
      }
      for (const settle of h.waiting.values())
        settle({
          ok: false,
          code: 'HELPER_STOPPED',
          error: `the ${role === 'atspi' ? 'dialog' : role} helper stopped (${reason ?? signal ?? code}) before it answered`,
        })
      resolve()
    })
  })
  return h
}

function terminate(h) {
  if (!h.kill) {
    h.proc.kill('SIGTERM')
    h.kill = setTimeout(() => h.proc.kill('SIGKILL'), 300)
  }
  return h.closed
}

async function askHelper(role, req) {
  const current = helpers.get(role)
  if (current?.kill) await current.closed
  if (stopping) return { ok: false, code: ERRORS.DISCONNECTED, error: 'Host stopping' }
  const h = helpers.get(role) ?? startHelper(role)
  const id = ++h.next
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      terminate(h)
      for (const settle of h.waiting.values())
        settle({
          ok: false,
          code: 'HELPER_TIMEOUT',
          error: `${role} helper didn't answer within 6 s and was stopped`,
        })
      h.waiting.clear()
    }, 6000)
    h.waiting.set(id, (r) => {
      clearTimeout(timer)
      resolve(r)
    })
    h.proc.stdin.write(JSON.stringify({ ...req, id }) + '\n')
  })
}

// ---------- real keys (desktop/x11.py) ----------
// Firefox has no add-on API for trusted key presses, so they are X11 key
// events sent by the helper to one window of the browser: the window whose
// title starts with the random mark the add-on put there for that moment
// (pages can't see or set it). They go to that window only, never to
// whatever has the keyboard focus.
const MARK_RE = /^\[[A-Za-z0-9]{12}\] $/
const xdo = (args, ms = 3000) =>
  new Promise((resolve, reject) => {
    // Read window titles in UTF-8 regardless of the browser locale.
    execFile(
      'xdotool',
      args,
      { timeout: ms, encoding: 'utf8', env: { ...process.env, LC_ALL: 'C.UTF-8' } },
      (e, out, err) =>
        e
          ? reject(
              Object.assign(
                new Error(
                  String(err || e.message)
                    .trim()
                    .split('\n')[0]
                    .slice(0, 200),
                ),
                { code: e.code },
              ),
            )
          : resolve(out.trim()),
    )
  })
let keysReady = null // why keys can't be sent, or "" once xdotool answered
async function keysUnavailable() {
  if (keysReady === null) {
    if (!process.env.DISPLAY)
      return "there is no X11 display (DISPLAY isn't set), so real keys and clicks can't be sent"
    keysReady = await xdo(['version']).then(
      () => '',
      (e) =>
        e.code === 'ENOENT'
          ? "xdotool isn't installed, so real keys and clicks can't be sent"
          : `xdotool doesn't work here (${e.message})`,
    )
  }
  return keysReady
}

// Whether a key is one press_key sends, and whether keys can be sent at all.
async function keyCheck({ key }) {
  const why = await keysUnavailable()
  if (why) return { ok: false, code: ERRORS.NO_KEYS, error: why }
  const sym = keysym(key)
  if (!sym)
    return {
      ok: false,
      code: ERRORS.BAD_KEY,
      error: `${JSON.stringify(String(key).slice(0, 60))} isn't a key press_key knows: give a key name (Enter, Tab, Escape, Backspace, Delete, Space, the arrows, Home, End, PageUp, PageDown, Insert, F1 to F12), one character, or a combination such as Control+A or Shift+Tab`,
    }
  return { ok: true, sym }
}

// The browser's X window whose title starts with the mark. Firefox gives
// the window its new title a moment after the add-on sets it. Every action
// marks its window anew, so for its later requests the window is known.
let marked = {} // the window last found: { mark, wid }
async function markedWindow(mark) {
  if (typeof mark !== 'string' || !MARK_RE.test(mark))
    return { ok: false, code: ERRORS.BAD_REQUEST, error: 'bad window mark' }
  const why = await keysUnavailable()
  if (why) return { ok: false, code: ERRORS.NO_KEYS, error: why }
  if (marked.mark === mark) return { ok: true, wid: marked.wid }
  const pattern = '^' + mark.replace(/[[\]]/g, '\\$&')
  for (let i = 0; i < 40; i++) {
    // --all: the browser's window, and with that title (by default xdotool
    // takes a window that matches either).
    const ids = await xdo(['search', '--all', '--pid', String(BROWSER_PID), '--name', pattern]).then(
      (o) => o.split(/\s+/).filter(Boolean),
      () => [],
    )
    const named = []
    for (const w of ids) if ((await xdo(['getwindowname', w]).catch(() => '')).startsWith(mark)) named.push(w)
    if (named.length > 1)
      return {
        ok: false,
        code: ERRORS.NO_WINDOW,
        error: "more than one browser window has the tab's window mark",
      }
    if (named.length === 1) {
      marked = { mark, wid: named[0] }
      return { ok: true, wid: marked.wid }
    }
    await new Promise((r) => setTimeout(r, 50))
  }
  return {
    ok: false,
    code: ERRORS.NO_WINDOW,
    error: "the tab's window wasn't found on the X11 display by the mark put in its title",
  }
}

const xFocused = async (wid) => (await xdo(['getwindowfocus']).catch(() => '')) === wid

// Whether the marked window has the X11 keyboard focus; with raise, it is
// given it first if it hasn't: through the window manager (which brings it
// to the front), or directly when there is none.
async function keyWindow({ mark, raise }) {
  const w = await markedWindow(mark)
  if (!w.ok) return w
  let focused = await xFocused(w.wid)
  const raised = !focused && raise === true
  if (raised) {
    await xdo(['windowactivate', '--sync', w.wid])
      .catch(() => xdo(['windowfocus', '--sync', w.wid]).then(() => xdo(['windowraise', w.wid])))
      .catch(() => {})
    focused = await xFocused(w.wid)
  }
  // raised: it hadn't the keyboard, and was given it.
  return { ok: true, wid: w.wid, focused, ...(raised && focused ? { raised: true } : {}) }
}

// The browser looks up keycodes when it processes the events. Leave
// temporary bindings in place briefly after the last send.
const KEEP_BOUND_MS = 2_000
let bound = [] // the spare keys in use
let unbindTimer = null
// part: the browser has read the last keys, so those bound for them may make way, and run gets
// the keysyms there was no room for all the same.
async function withKeysyms(keysyms, run, part = false) {
  clearTimeout(unbindTimer)
  try {
    const r = await askHelper('x11', { op: 'bind', keysyms: [...new Set(keysyms)], part })
    if (!r.ok)
      return {
        ok: false,
        code: ERRORS.NOT_SENT,
        error: `characters missing from the keyboard map couldn't be put on spare keys (${r.error}), so nothing was sent`,
      }
    bound.push(...r.codes)
    return await run(r.left)
  } finally {
    unbindTimer = setTimeout(() => {
      const codes = bound
      bound = []
      if (codes.length) askHelper('x11', { op: 'unbind', codes })
    }, KEEP_BOUND_MS)
  }
}
// X11 Unicode keysym name for any character.
const unicodeName = (ch) => `U${ch.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}`

// Sends to window wid only while it has the X keyboard focus: if another
// window has the keyboard (a dialog of another program, say), nothing is
// sent; if the window lost it during the send, that is reported (focused:
// false). The key still went to window wid only, but whether the browser
// took it while it wasn't focused isn't known.
async function whileFocused(wid, send) {
  if (!(await xFocused(wid)))
    return {
      ok: false,
      code: ERRORS.KEYBOARD_ELSEWHERE,
      error: 'another window has the keyboard focus on the desktop, so nothing was sent',
    }
  try {
    const r = await send()
    const focused = await xFocused(wid)
    if (!r.ok) return { ok: false, code: r.code ?? ERRORS.NOT_SENT, error: r.error }
    return { ...r, focused }
  } catch (e) {
    return { ok: false, code: ERRORS.NOT_SENT, error: `X11 couldn't send it (${e.message})` }
  }
}

// One key or combination, to the marked window.
async function sendKey({ mark, key }) {
  const k = await keyCheck({ key })
  if (!k.ok) return k
  const w = await markedWindow(mark)
  if (!w.ok) return w
  const last = k.sym.split('+').at(-1)
  return withKeysyms([last], async () => {
    const r = await whileFocused(w.wid, () => askHelper('x11', { op: 'key', wid: Number(w.wid), sym: k.sym }))
    return r.ok ? { ...r, sent: k.sym } : r
  })
}

// Text typed into the marked window (into whatever has the focus there). part: only as much of
// it as there are spare keys for (typed: how many characters), after the page has had the last
// one. select: over all that is there (Control+A first), or if there is no text, instead of it.
async function typeText({ mark, text, select = false, part = false }) {
  if (typeof text !== 'string' || !(text || select))
    return { ok: false, code: ERRORS.BAD_REQUEST, error: 'no text to type' }
  const w = await markedWindow(mark)
  if (!w.ok) return w
  // Bind any character absent from keyboard levels 0-1 (including AltGr ASCII).
  const chars = [...text]
  const syms = chars.map((ch) => (ch === '\n' ? 'Return' : unicodeName(ch)))
  return withKeysyms(
    select ? ['a', ...syms] : syms,
    async (left) => {
      const end = syms.findIndex((k) => left.includes(k))
      if (end === 0)
        return { ok: false, code: ERRORS.NOT_SENT, error: 'too few spare keys for it, so nothing was sent' }
      const now = end < 0 ? chars : chars.slice(0, end)
      const r = await whileFocused(w.wid, () =>
        askHelper('x11', { op: 'type', wid: Number(w.wid), text: now.join(''), select }),
      )
      return r.ok ? { ...r, typed: now.length } : r
    },
    part,
  )
}

// ---------- a real click (desktop/x11.py) ----------
// X11 pointer events built by the helper and sent (XSendEvent) to the
// marked window only, at a point on the screen; the pointer itself isn't
// moved. action: "hover" (the pointer comes over the point), "press" (the
// left button pressed and released there), "pressButton" (button pressed
// and released there, with modifiers as flags on both events; no key is
// pressed) or "unhover" (the hover cleaned up: the window is told where the
// real pointer is if it's over the window, or that the pointer left it).
// A host older than pressButton refuses it as an action it doesn't know,
// and presses nothing: that is why it is an action of its own. For the
// same reason a field, a button or a modifier this host doesn't know is
// refused, not ignored.
const X_BUTTON = { left: 1, middle: 2, right: 3 }
const X_MODIFIER = { Shift: 1, Control: 4, Alt: 8, Meta: 64 } // ShiftMask, ControlMask, Mod1Mask, Mod4Mask
const POINTER_FIELDS = {
  hover: ['x', 'y'],
  press: ['x', 'y'],
  pressButton: ['x', 'y', 'button', 'modifiers'],
  unhover: [],
}
async function pointer({ mark, action, ...more }) {
  if (!Object.hasOwn(POINTER_FIELDS, action))
    return { ok: false, code: ERRORS.BAD_REQUEST, error: 'bad pointer action' }
  const unknown = Object.keys(more).find((k) => !POINTER_FIELDS[action].includes(k))
  if (unknown !== undefined)
    return {
      ok: false,
      code: ERRORS.BAD_REQUEST,
      error: `unknown pointer field ${JSON.stringify(unknown.slice(0, 40))}`,
    }
  const { x, y, button, modifiers } = more
  if (action !== 'unhover' && !(Number.isSafeInteger(x) && Number.isSafeInteger(y)))
    return { ok: false, code: ERRORS.BAD_REQUEST, error: 'bad point' }
  if (action === 'pressButton' && !Object.hasOwn(X_BUTTON, button))
    return { ok: false, code: ERRORS.BAD_REQUEST, error: 'bad button' }
  if (
    action === 'pressButton' &&
    !(Array.isArray(modifiers) && modifiers.every((k) => Object.hasOwn(X_MODIFIER, k)))
  )
    return { ok: false, code: ERRORS.BAD_REQUEST, error: 'bad modifiers' }
  const w = await markedWindow(mark)
  if (!w.ok) return w
  if (action !== 'pressButton') return askHelper('x11', { op: 'pointer', action, wid: Number(w.wid), x, y })
  return askHelper('x11', {
    op: 'pointer',
    action,
    wid: Number(w.wid),
    x,
    y,
    button: X_BUTTON[button],
    state: modifiers.reduce((s, k) => s | X_MODIFIER[k], 0),
  })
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
      if (!call.buffered) send({ type: 'cancel', id: key })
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
  clearTimeout(unbindTimer)
  const drains = streams.map((stream) => new Promise((resolve) => stream.end(resolve)))
  Promise.all([...drains, ...Array.from(helpers.values(), terminate)]).then(() => process.exit(status))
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
