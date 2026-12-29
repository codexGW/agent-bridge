import { ERRORS, PROTOCOL_VERSION as protocol } from './protocol.js'
import { useHost } from './desktop.js'
import { dialogs, handleDialog } from './dialogs.js'
import { createActions } from './actions.js'
import { startCapture, stopCapture, networkRequests } from './network.js'
import { browserApi } from './api.js'
import { createPages } from './pages.js'
import { createTabCommands } from './tabs.js'

const version = browser.runtime.getManifest().version
const tabs = createTabCommands(browser, {
  waitForDialog: (tabId, task) => dialogs.whileWaiting(tabId, task, { leaving: true }),
})
const { list_tabs, open_tab, navigate, close_tab } = tabs
const commands = { list_tabs, open_tab, navigate, close_tab }
const pages = createPages(browser, dialogs)
const { commands: actions, where } = createActions(browser, pages, tabs)
const independent = {
  network_requests: (params, signal) => networkRequests(params, { userOn: tabs.userOn, signal }),
  browser_api: (params) => browserApi(params),
}
const reads = { snapshot: pages.snapshot, screenshot: pages.screenshot }
const { local } = browser.storage
const queues = new Map()
let enabled = false
let connection = null
let problem = null
let retry
let backoff = 1000

function showState() {
  const title = !enabled
    ? 'Agent Bridge is off (click to turn on)'
    : problem
      ? `Agent Bridge: ${problem} (click to turn off)`
      : 'Agent Bridge is on (click to turn off)'
  browser.action.setIcon({ path: enabled ? 'icons/on.svg' : 'icons/off.svg' })
  browser.action.setBadgeText({ text: enabled && problem ? '!' : '' })
  browser.action.setBadgeBackgroundColor({ color: '#d70022' })
  browser.action.setTitle({ title })
}

function inQueue(tabId, run) {
  const task = (queues.get(tabId) ?? Promise.resolve()).then(run)
  const tail = task.catch(() => {})
  queues.set(tabId, tail)
  tail.then(() => {
    if (queues.get(tabId) === tail) queues.delete(tabId)
  })
  return task
}

const failure = (code, message) => Object.assign(Error(message), { code })
// An ask belongs to the native port that started it. Its id space is
// independent of relayed commands, even when both messages are in flight.
function askHost(source, op, args, deadline) {
  if (source !== connection || !source?.ready)
    return Promise.reject(failure(ERRORS.DISCONNECTED, 'The native host stopped'))
  const id = ++source.nextAsk
  const ms = Number.isFinite(deadline) ? Math.min(10_000, deadline - Date.now()) : 10_000
  return new Promise((resolve, reject) => {
    const finish = (error, result) => {
      clearTimeout(timer)
      source.pending.delete(id)
      if (error) reject(error)
      else resolve(result)
    }
    const timer = setTimeout(
      () => finish(failure(ERRORS.TIMEOUT, `The native host did not answer ${op} within ${ms} ms`)),
      ms,
    )
    source.pending.set(id, finish)
    try {
      source.port.postMessage({ type: 'ask', id, op, ...args })
    } catch (error) {
      finish(error)
    }
  })
}

useHost((op, args) => askHost(connection, op, args))

async function handle(source, { id, method, params, deadline }) {
  // Aborted when the call is cancelled or its connection ends. Nobody gets its
  // reply then, so it takes no further step.
  const call = new AbortController()
  const { signal } = call
  source.running.set(id, call)
  const wanted = () => {
    signal.throwIfAborted()
    if (Date.now() >= deadline)
      throw failure(ERRORS.EXPIRED, `${method} expired before its turn. Nothing was done.`)
  }
  const reading = Object.hasOwn(reads, method)
  const acting = Object.hasOwn(actions, method)
  const direct = Object.hasOwn(independent, method)
  const run = async () => {
    wanted()
    if (method === 'handle_dialog')
      return handleDialog(params, { userOn: tabs.userOn, wanted, signal, where })
    if (direct) return independent[method](params, signal)
    if (acting) {
      return dialogs.acting(
        params.tabId,
        () => {
          wanted()
          return actions[method](params, {
            deadline,
            wanted,
            signal,
            askHost: (op, args) => askHost(source, op, args, deadline),
          })
        },
        { where },
      )
    }
    if (reading) {
      const maybe = await dialogs.beforeRead(params.tabId)
      wanted()
      return reads[method](params, { userOn: tabs.userOn, load: tabs.load, maybe, signal })
    }
    if (!Object.hasOwn(commands, method))
      throw failure(ERRORS.UNKNOWN_COMMAND, `Unknown command "${method}" in add-on ${version}`)
    if (method === 'navigate' || method === 'close_tab') {
      return dialogs.acting(
        params.tabId,
        async () => {
          wanted()
          try {
            return await commands[method](params, wanted)
          } catch (e) {
            if (e.found) {
              e.done =
                method === 'navigate'
                  ? 'Navigation started and a dialog appeared while leaving the page.'
                  : 'A dialog interrupted the close request.'
              if (method === 'close_tab')
                e.more = { gone: !(await browser.tabs.get(params.tabId).catch(() => null)) }
            }
            throw e
          }
        },
        { where, leaving: true, before: false },
      )
    }
    return commands[method](params, wanted)
  }
  let reply
  try {
    if (reading) params.tabId = await pages.tabFor(params, tabs.currentTabId)
    if (acting) params.tabId = await pages.tabFor(params, null)
    const result = await (!direct && method !== 'handle_dialog' && Number.isInteger(params.tabId)
      ? inQueue(params.tabId, run)
      : run())
    reply = { id, result }
  } catch (e) {
    reply = { id, error: { code: e.code ?? ERRORS.INTERNAL_ERROR, message: String(e.message ?? e) } }
  }
  source.running.delete(id)
  if (connection === source) source.port.postMessage(reply)
}

function disconnect() {
  clearTimeout(retry)
  const old = connection
  connection = null
  if (old) {
    clearTimeout(old.timer)
    const stopped = failure(ERRORS.DISCONNECTED, 'The native host stopped')
    for (const finish of old.pending.values()) finish(stopped)
    for (const call of old.running.values()) call.abort(stopped)
    old.port.disconnect()
  }
}

function failed(reason) {
  disconnect()
  problem = reason
  showState()
  if (enabled) {
    retry = setTimeout(connect, backoff)
    backoff = Math.min(backoff * 2, 20_000)
  }
}

function connect() {
  if (!enabled || connection) return
  try {
    const port = browser.runtime.connectNative('agent_bridge')
    const source = (connection = { port, ready: false, pending: new Map(), running: new Map(), nextAsk: 0 })
    source.timer = setTimeout(
      () => failed(`No ready message for protocol ${protocol}. Reinstall the native host and restart Zen.`),
      5000,
    )
    port.onDisconnect.addListener(() => {
      if (source === connection) failed(port.error?.message ?? 'The native host stopped')
    })
    port.onMessage.addListener((msg) => {
      if (source !== connection) return
      if (msg?.type === 'answer') {
        const error = msg.error
        source.pending.get(msg.id)?.(error && failure(error.code, error.message), msg.result)
        return
      }
      if (msg?.type === 'cancel')
        return source.running.get(msg.id)?.abort(failure(ERRORS.DISCONNECTED, 'The call was cancelled'))
      if (msg?.type === 'fatal') return failed(msg.message)
      if (msg?.type === 'ready') {
        if (msg.protocol !== protocol) {
          return failed(
            `Host protocol ${msg.protocol}, add-on protocol ${protocol}. Reinstall both and restart Zen.`,
          )
        }
        clearTimeout(source.timer)
        source.ready = true
        problem = null
        backoff = 1000
        showState()
      } else if (source.ready && msg?.id !== undefined && !msg.type) {
        handle(source, msg)
      }
    })
    port.postMessage({ type: 'hello', protocol, version })
  } catch (e) {
    failed(e.message)
  }
}

browser.runtime.onStartup.addListener(() => {})
const ready = local.get({ enabled: true }).then((state) => {
  enabled = state.enabled !== false
  showState()
  if (enabled) startCapture()
  connect()
})

browser.action.onClicked.addListener(async () => {
  await ready
  enabled = !enabled
  problem = null
  backoff = 1000
  if (enabled) {
    startCapture()
    connect()
  } else {
    stopCapture()
    disconnect()
  }
  showState()
  await local.set({ enabled })
})
