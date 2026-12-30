import { ERRORS, PROTOCOL_VERSION as protocol } from './protocol.js'
import { until, useHost } from './desktop.js'
import { dialogs, handleDialog } from './dialogs.js'
import { createActions } from './actions.js'
import { startCapture, stopCapture, networkRequests } from './network.js'
import { browserApi } from './api.js'
import { createPages } from './pages.js'
import { createFollow, SETTLE_MS } from './settle.js'
import { createTabCommands } from './tabs.js'
import { createWait } from './wait.js'

const version = browser.runtime.getManifest().version
const tabs = createTabCommands(browser, {
  waitForDialog: (tabId, task) => dialogs.whileWaiting(tabId, task, { leaving: true }),
})
const { list_tabs, open_tab, navigate, close_tab } = tabs
const commands = { list_tabs, open_tab, navigate, close_tab }
const pages = createPages(browser, dialogs)
const { commands: actions, where } = createActions(browser, pages, tabs)
const acts = new Set([...Object.keys(actions), 'open_tab', 'navigate', 'handle_dialog'])
actions.wait = createWait(browser, pages, tabs, where)
const follow = createFollow(browser, pages, tabs, dialogs)
const requests = (params, signal) => networkRequests(params, { userOn: tabs.userOn, signal })
const independent = {
  network_requests: requests,
  network_bodies: requests, // with bodies: true
  browser_api: (params) => browserApi(params),
}
const reads = { snapshot: pages.snapshot, screenshot: pages.screenshot }
const { local } = browser.storage
const queues = new Map()
const acted = new Map() // when the last call that acted on each tab began
browser.tabs.onRemoved.addListener((id) => acted.delete(id))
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

// A look at a tab's page, which read gives with what else its header says. late: the page
// had its time and wasn't done. fresh: it may have nothing to show yet. onShown: what the
// next diff goes by is given to it.
const MORE = "The page wasn't done yet, so more may show up."
const SOME = 'Some of the page, such as pictures, is still loading.'
const lookAt =
  (tabId, read, onShown) =>
  async ({ late, fresh, signal }) => {
    const { status } = await browser.tabs.get(tabId)
    const notes = [await dialogs.beforeRead(tabId), late ? MORE : status === 'loading' && SOME]
    signal.throwIfAborted()
    const maybe = notes.filter(Boolean).join('\n')
    return read({ userOn: tabs.userOn, load: tabs.load, maybe, signal, fresh, onShown })
  }

// A page that is still coming in is waited for, as after an action. For a picture of it,
// that is until all of it has loaded, for as long.
async function readPage(method, params, { signal, deadline, onShown }) {
  const { tabId, ref } = params
  const look = lookAt(tabId, (context) => reads[method](params, context), onShown)
  const loading = async () => !signal.aborted && (await browser.tabs.get(tabId)).status === 'loading'
  if (ref != null || !(await loading())) return look({ signal })
  const { left } = tabs.pageOf(tabId)
  if (method === 'snapshot') return follow(tabId, { signal, deadline, look, since: left, done: left }).read()
  let over = false
  const loaded = until(async () => over || !(await loading()), left + SETTLE_MS - Date.now())
  await dialogs.whileWaiting(tabId, loaded).finally(() => (over = true))
  return look({ signal })
}

// An action's result with the page it led to, for a caller that asked to see it.
// That page's header tells anew where the tab and the user are. If the action wasn't
// followed until it had been read, it is now, in the tab's queue, which the action may
// have gone around (not queued). The result is never lost to that: where the page can't
// be read, or not in the call's time, it says why. anew: for a wait, which was no action.
async function withPage(result, going, { queued, anew }) {
  const { tabId, next, closed } = result
  // A page that had come in may have given way to one that didn't.
  const told = (more) => ({ ...result, ...(result.loaded === true && tabs.shown(tabId)), ...more })
  const DIALOG = 'a dialog is open over the page, or may be' // next says how to answer it
  let snapshot = going.page()
  if (snapshot === undefined && (next || closed))
    return told({ snapshotSkipped: next ? DIALOG : 'the tab closed' })
  try {
    snapshot ??= await going.read({ anew, ...(!queued && { turn: (run) => inQueue(tabId, run) }) })
    for (const field of ['url', 'title', 'loading', 'user', 'dialogCheck']) delete result[field]
    return told({ snapshot })
  } catch (e) {
    if (e.found) return told({ ...dialogs.fields(tabId, e.found), snapshotSkipped: DIALOG })
    return told({ snapshotSkipped: String(e.message ?? e) })
  }
}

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
  let shown
  const onShown = (keep) => (shown = keep)
  const reading = Object.hasOwn(reads, method)
  const acting = Object.hasOwn(actions, method)
  const direct = Object.hasOwn(independent, method)
  const act = async (going) => {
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
            going,
            deadline,
            wanted,
            signal,
            askHost: (op, args) => askHost(source, op, args, deadline),
            acted: acted.get(params.tabId),
          })
        },
        { where },
      )
    }
    if (reading) return readPage(method, params, { signal, deadline, onShown })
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
  const run = async (queued) => {
    const { snapshot: how } = params
    const following = (tabId, since) => {
      const look = how && lookAt(tabId, (context) => pages.snapshotAfter(tabId, how, context), onShown)
      return follow(tabId, { signal, deadline, look, since })
    }
    let going = following(params.tabId)
    let result
    try {
      result = await act(going)
    } finally {
      going.stop()
    }
    if (acts.has(method)) acted.set(params.tabId ?? result.tabId, going.since)
    if (how) {
      if (params.tabId === undefined) going = following(result.tabId, going.since) // a new tab
      result = await withPage(result, going, { queued, anew: method === 'wait' })
    }
    // Only what the caller gets to see has been shown.
    signal.throwIfAborted()
    shown?.()
    return result
  }
  let reply
  try {
    const waits = method === 'wait'
    if (reading || acting)
      params.tabId = await pages.tabFor(params, reading || waits ? tabs.currentTabId : null)
    // It begins in its turn, but holds up nothing: what is sent next may be what brings
    // about what it waits for.
    if (waits) await inQueue(params.tabId, () => {})
    const queued = !direct && !waits && method !== 'handle_dialog' && Number.isInteger(params.tabId)
    const result = await (queued ? inQueue(params.tabId, () => run(true)) : run(false))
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
