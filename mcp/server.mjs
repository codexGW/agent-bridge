#!/usr/bin/env node
import { readFileSync } from 'node:fs'
import { connect } from 'node:net'
import { parseArgs } from 'node:util'
import { PROTOCOL_VERSION as protocol, ERRORS } from '../extension/protocol.js'
import { lines, socketPath } from '../host/framing.mjs'
import { INSTRUCTIONS, TOOLS } from './tools.mjs'

// --no-activate controls implicit desktop activation. None of the tab or reading
// commands need it. Explicit open_tab.active still selects the requested tab.
const { values } = parseArgs({ options: { 'no-activate': { type: 'boolean' } } })
const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url)))
const protocols = ['2025-06-18', '2025-03-26', '2024-11-05']
const CALL_TIMEOUT_MS = 60_000
const DEADLINE_MS = 55_000
const running = new Map()
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const failure = (code, message) => Object.assign(Error(message), { code })

const list = (choices) => choices.map((x) => JSON.stringify(x)).join(', ')

function validate({ properties, required }, args) {
  if (!object(args)) throw Error('arguments must be an object')
  for (const key of required) {
    if (!Object.hasOwn(args, key)) throw Error(`missing required argument "${key}"`)
  }
  for (const [key, value] of Object.entries(args)) {
    if (!Object.hasOwn(properties, key)) throw Error(`unknown argument "${key}"`)
    const { type, minimum, maximum, enum: choices, items, minItems, maxItems } = properties[key]
    if (type === 'array') {
      if (!Array.isArray(value) || (items.type && !value.every((item) => typeof item === items.type)))
        throw Error(`"${key}" must be a list${items.type ? ' of ' + items.type + 's' : ''}`)
      if (value.length < minItems)
        throw Error(`"${key}" must have at least ${minItems} item${minItems > 1 ? 's' : ''}`)
      if (value.length > maxItems) throw Error(`"${key}" must have at most ${maxItems} items`)
      if (items.enum && !value.every((item) => items.enum.includes(item)))
        throw Error(`"${key}" must be a list of ${list(items.enum)}`)
      continue
    }
    if (type === 'integer' ? !Number.isInteger(value) : typeof value !== type) {
      throw Error(`"${key}" must be ${type === 'integer' ? 'an integer' : 'a ' + type}`)
    }
    if (choices && !choices.includes(value)) throw Error(`"${key}" must be one of ${list(choices)}`)
    if (value < minimum || value > maximum) throw Error(`"${key}" must be from ${minimum} to ${maximum}`)
  }
  if (args.agentsWindow && args.windowId !== undefined)
    throw Error('agentsWindow and windowId cannot be used together')
}

// A fresh socket for each call makes cancellation independent of other calls.
function relay(method, params, signal) {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + DEADLINE_MS
    let sent = false
    const connectionError = (message, code = ERRORS.DISCONNECTED) =>
      failure(
        code,
        sent
          ? `${message}. The command may have taken effect.`
          : `Connecting to Agent Bridge failed (${message}). Nothing was sent to the browser.`,
      )
    const socket = connect(socketPath())
    const timer = setTimeout(
      () => finish(connectionError('No reply within 60 seconds', ERRORS.TIMEOUT)),
      CALL_TIMEOUT_MS,
    )
    const abort = () => finish(signal.reason)
    function finish(error, result) {
      clearTimeout(timer)
      signal.removeEventListener('abort', abort)
      socket.destroy()
      if (error) reject(error)
      else resolve(result)
    }
    signal.addEventListener('abort', abort, { once: true })
    socket.once('connect', () => {
      socket.write(JSON.stringify({ id: 1, protocol, method, params, deadline }) + '\n')
      sent = true
    })
    socket.on(
      'data',
      lines((line) => {
        let msg
        try {
          msg = JSON.parse(line)
        } catch {
          return finish(failure(ERRORS.INTERNAL_ERROR, 'Bad JSON from the native host'))
        }
        if (msg?.id !== 1) return
        if (msg.error) return finish(failure(msg.error.code ?? ERRORS.INTERNAL_ERROR, msg.error.message))
        finish(null, msg.result)
      }),
    )
    socket.on('error', (error) => {
      if (!sent && ['ENOENT', 'ECONNREFUSED'].includes(error.code)) {
        return finish(
          failure(
            'NOT_RUNNING',
            'Agent Bridge is not running. Open Zen and turn on the add-on. Hover over a red ! on its button for details.',
          ),
        )
      }
      finish(connectionError(error.message))
    })
    socket.on('close', () => finish(connectionError('Host closed without replying')))
  })
}

// Text that was cut in the middle of an emoji has half a character at its end, for which a strict
// JSON parser refuses all of a reply.
const block = (text) => ({ type: 'text', text: text.toWellFormed() })
const text = (text, isError = false) => ({ content: [block(text)], ...(isError && { isError }) })
const json = (value) => JSON.stringify(value, null, 2)

// What an older add-on would leave out without a word (it would click the centre, type without
// keys or show no bodies) goes by a name of its own, which that add-on doesn't know.
const commandFor = (name, args) =>
  (name === 'click' && args.at && 'click_at') ||
  (name === 'type' && args.real && 'type_real') ||
  (name === 'network_requests' && args.bodies && 'network_bodies') ||
  name

async function callTool({ name, arguments: args = {} }, signal) {
  const tool = TOOLS.find((tool) => tool.name === name)
  if (!tool) return text(`${ERRORS.UNKNOWN_COMMAND}: Unknown tool "${name}"`, true)
  try {
    if (name === 'click' && object(args)) {
      // A null gesture option is the same as leaving it out.
      for (const key of ['at', 'button', 'modifiers', 'count']) if (args[key] === null) delete args[key]
      if (args.real && args.force) throw Error("real and force can't go together. Nothing was done.")
    }
    validate(tool.inputSchema, args)
    if (name === 'type' && args.ref === undefined && !(args.real && args.tabId !== undefined))
      throw Error('missing required argument "ref" (or with real: true, "tabId")')
    if (
      values['no-activate'] &&
      (['press_key', 'handle_dialog'].includes(name) ||
        (['click', 'hover', 'type'].includes(name) && args.real))
    )
      args.activate = false
  } catch (error) {
    return text(`${ERRORS.INVALID_REQUEST}: Invalid arguments for ${name}: ${error.message}`, true)
  }
  try {
    const result = await relay(commandFor(name, args), args, signal)
    if (typeof result?.data === 'string' && typeof result.mimeType === 'string')
      return {
        content: [
          { type: 'image', data: result.data, mimeType: result.mimeType },
          block(String(result.note ?? '')),
        ],
      }
    if (args.snapshot && object(result)) {
      const { snapshot, ...outcome } = result
      if (typeof snapshot === 'string') return { content: [block(json(outcome)), block(snapshot)] }
      // An older add-on takes no notice of the argument.
      result.snapshotSkipped ??= `the add-on in Zen is older than this server (${version}) and can't return the page; use the snapshot tool until it is updated`
    }
    return text(typeof result === 'string' ? result : json(result))
  } catch (error) {
    return text(`${error.code ?? ERRORS.INTERNAL_ERROR}: ${error.message}`, true)
  }
}

const send = (id, body) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, ...body }) + '\n')
const reject = (id, code, message) => send(id, { error: { code, message } })

async function receive(line) {
  let msg
  try {
    msg = JSON.parse(line)
  } catch {
    return reject(null, -32700, 'Parse error')
  }
  const { method, params, id } = msg ?? {}
  if (
    !object(msg) ||
    msg.jsonrpc !== '2.0' ||
    typeof method !== 'string' ||
    (id !== undefined && typeof id !== 'string' && !Number.isFinite(id))
  ) {
    return reject(null, -32600, 'Invalid Request')
  }
  if (id === undefined) {
    if (method === 'notifications/cancelled') running.get(params?.requestId)?.abort()
    return
  }
  if (params !== undefined && !object(params)) return reject(id, -32602, 'Invalid params')
  switch (method) {
    case 'initialize':
      return send(id, {
        result: {
          protocolVersion: protocols.includes(params?.protocolVersion)
            ? params.protocolVersion
            : protocols[0],
          capabilities: { tools: {} },
          serverInfo: { name: 'agent-bridge', version },
          instructions: INSTRUCTIONS,
        },
      })
    case 'ping':
      return send(id, { result: {} })
    case 'tools/list':
      return send(id, { result: { tools: TOOLS } })
    case 'tools/call': {
      if (typeof params?.name !== 'string') return reject(id, -32602, 'tools/call needs params.name')
      if (running.has(id)) return reject(id, -32600, 'Request id already in use')
      const controller = new AbortController()
      running.set(id, controller)
      try {
        const result = await callTool(params, controller.signal)
        if (!controller.signal.aborted) send(id, { result })
      } finally {
        running.delete(id)
      }
      return
    }
    default:
      return reject(id, -32601, `Method not found: ${method}`)
  }
}

process.stdin.on('data', lines(receive))
process.stdin.on('end', () => {
  for (const controller of running.values()) controller.abort()
})
