import { ERRORS, PROTOCOL_VERSION as protocol } from './protocol.js'
import { dialogs } from './dialogs.js'
import { createPages } from './pages.js'
import { createTabCommands } from './tabs.js'

const version = browser.runtime.getManifest().version
const tabs = createTabCommands(browser, {
  waitForDialog: (tabId, task) => dialogs.whileWaiting(tabId, task, { leaving: true }),
})
const { list_tabs, open_tab, navigate, close_tab } = tabs
const commands = { list_tabs, open_tab, navigate, close_tab }
const pages = createPages(browser, dialogs)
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
async function handle(source, { id, method, params, deadline }) {
  const wanted = () => {
    if (!enabled || source !== connection || !source.ready) {
      throw failure(
        ERRORS.DISCONNECTED,
        `${method} was refused because its connection ended before its turn.`,
      )
    }
    if (Date.now() >= deadline)
      throw failure(ERRORS.EXPIRED, `${method} expired before its turn. Nothing was done.`)
  }
  const reading = Object.hasOwn(reads, method)
  const run = async () => {
    wanted()
    if (reading) {
      const maybe = await dialogs.beforeRead(params.tabId)
      wanted()
      return reads[method](params, { userOn: tabs.userOn, load: tabs.load, maybe })
    }
    if (!Object.hasOwn(commands, method))
      throw failure(ERRORS.UNKNOWN_COMMAND, `Unknown command "${method}" in add-on ${version}`)
    return commands[method](params, wanted)
  }
  let reply
  try {
    if (reading) params.tabId = await pages.tabFor(params, tabs.currentTabId)
    const result = await (Number.isInteger(params.tabId) ? inQueue(params.tabId, run) : run())
    reply = { id, result }
  } catch (e) {
    reply = { id, error: { code: e.code ?? ERRORS.INTERNAL_ERROR, message: String(e.message ?? e) } }
  }
  if (connection === source) source.port.postMessage(reply)
}

function disconnect() {
  clearTimeout(retry)
  const old = connection
  connection = null
  if (old) {
    clearTimeout(old.timer)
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
    const source = (connection = { port, ready: false })
    source.timer = setTimeout(
      () => failed(`No ready message for protocol ${protocol}. Reinstall the native host and restart Zen.`),
      5000,
    )
    port.onDisconnect.addListener(() => {
      if (source === connection) failed(port.error?.message ?? 'The native host stopped')
    })
    port.onMessage.addListener((msg) => {
      if (source !== connection) return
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
  connect()
})

browser.action.onClicked.addListener(async () => {
  await ready
  enabled = !enabled
  problem = null
  backoff = 1000
  if (enabled) connect()
  else disconnect()
  showState()
  await local.set({ enabled })
})
