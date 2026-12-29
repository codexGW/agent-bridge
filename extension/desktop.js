import { ERRORS } from './protocol.js'
let askHost = null
export const useHost = (fn) => (askHost = fn)

const failure = (message, code) => Object.assign(new Error(message), code ? { code } : {})
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
export async function until(fn, ms, every = 25) {
  for (const end = Date.now() + ms; ; await sleep(every)) {
    if (await fn()) return true
    if (Date.now() >= end) return false
  }
}

// One request to the host whose reply is {ok, ...} or {ok: false, code, error}.
export async function host(op, args = {}) {
  if (!askHost) throw failure("the native host isn't connected")
  const r = await askHost(op, args)
  if (!r?.ok) throw failure(r?.error ?? 'the native host gave no answer', r?.code ?? ERRORS.HOST_ERROR)
  return r
}
// Whether that failed without word of what became of it: it may have been done all the same.
export const unanswered = (e) => [ERRORS.TIMEOUT, 'HELPER_TIMEOUT', 'HELPER_STOPPED'].includes(e.code)

export async function unshownNote(tabId, windowId, isAgentsWindow) {
  const w = await browser.windows.get(windowId).catch(() => null)
  if (w?.state !== 'minimized' || !(await isAgentsWindow(windowId))) return null
  return `Tab ${tabId}'s window is the agents' own, and it is minimized: a window that has never been shown doesn't get real clicks. If the user hasn't shown it since it was made, ask them to show it once; they can minimize it again afterwards.`
}

// ---------- menus of the browser's own ----------
// What the browser last reported about a menu of its own: menus.onShown and
// onHidden (the add-on holds the menus permission, and Firefox tells a
// listener even when the add-on has no menu items). After a real right
// click the page didn't cancel, the page's context menu opens and stays,
// over other programs' windows too, until a key or a click closes it. The
// bridge never closes one or chooses in it: press_key can. Firefox shows
// one such menu at a time and onHidden names none, so it is the one shown
// last. A menu in one window says nothing about another.
let menuOpen = null // { tabId, windowId } of the menu open now, or null
let menusShown = 0
const shownInWindow = new Map() // windowId -> menusShown when one was last shown in it
const shownForTab = new Map() // tabId -> the same, by tab
globalThis.browser?.menus?.onShown.addListener((_info, tab) => {
  menusShown++
  menuOpen = { tabId: tab?.id ?? null, windowId: tab?.windowId ?? null }
  if (tab) shownInWindow.set(tab.windowId, menusShown), shownForTab.set(tab.id, menusShown)
})
globalThis.browser?.menus?.onHidden.addListener(() => (menuOpen = null))
// How to close it: a real key, which needs the window to have the keyboard.
export const closeMenuHint = (activate) =>
  activate
    ? 'press_key with Escape closes it, which brings this window to the front'
    : 'press_key with Escape closes it only while this window has the keyboard: this MCP server was started with --no-activate, so it brings no window forward, and otherwise the user has to close it'

// ---------- real keys ----------
// A window is told apart by a random mark the add-on puts at the start of
// its title for that moment (pages can't see or set it), never by a page's
// title: the host sends keys to the X window with that title only. The
// mark names a window, not a tab, so around each key the tab must still be
// its window's selected tab, with no tab switch in that window meanwhile.
// That check and the key are two steps: what changed between them is said.
// The marks put on so far (a few a minute at most; they are random, so no
// page title starts with one by chance).
const marksMade = new Set()
export function newMark() {
  const mark = `[${[...crypto.getRandomValues(new Uint8Array(12))].map((n) => 'abcdefghijklmnopqrstuvwxyz0123456789'[n % 36]).join('')}] `
  marksMade.add(mark)
  return mark
}
export const unmark = (front) => browser.windows.update(front.windowId, { titlePreface: '' }).catch(() => {})
export const focusedWindow = async (windowId) =>
  (await browser.windows.get(windowId).catch(() => null))?.focused === true

// Tab switches per window (closing the selected tab switches too).
const switches = new Map() // windowId -> { count, tabId: the last selected }
globalThis.browser?.tabs.onActivated?.addListener(({ tabId, windowId }) =>
  switches.set(windowId, { count: (switches.get(windowId)?.count ?? 0) + 1, tabId }),
)
export const switchCount = (windowId) => switches.get(windowId)?.count ?? 0

// Whether the tab stopped being its window's selected tab since front was
// taken: null, or { why, selected: the tab selected now, closed }.
export async function moved(front) {
  const tab = await browser.tabs.get(front.tabId).catch(() => null)
  if (tab?.active && tab.windowId === front.windowId && switchCount(front.windowId) === front.switches)
    return null
  const [now] = await browser.tabs.query({ windowId: front.windowId, active: true }).catch(() => [])
  const why = tab
    ? `another tab of tab ${front.tabId}'s window was selected`
    : `tab ${front.tabId} was closed`
  return { why, selected: now?.id ?? null, closed: !tab }
}

// Keys and a prompt's text take turns: there is one keyboard. When the
// turn comes, wanted() (from the command) throws if the command is no
// longer wanted, before anything is loaded, brought forward or asked of the
// host. fn can end its turn before it is done, with the function it gets.
let keyTurn = Promise.resolve()
export function oneKeyboard(fn, wanted) {
  const { promise: released, resolve: release } = Promise.withResolvers()
  const run = keyTurn.then(() => {
    wanted?.()
    return fn(release)
  })
  keyTurn = Promise.race([released, run.catch(() => {})])
  return run
}

// Brings a tab and its window to the front, so that real keys reach it, and
// marks the window. activate false: nothing is brought forward, and a tab
// that isn't already in front is refused. nothing: what a refusal says was
// done. keyboard false (for the pointer): the tab is made its window's
// selected tab, and the window is marked, but not focused or raised.
// { tabId, windowId, mark, switches (the window's count then), brought,
// before (the tab that was selected before, if it was switched from) }
const BROUGHT_WINDOW = 'its window was brought to the front'
export async function toFront(tabId, activate, nothing, { keyboard = true } = {}) {
  const tab = await browser.tabs.get(tabId)
  const brought = []
  let before = null
  const noActivate = `this MCP server was started with --no-activate, so it doesn't bring tabs${keyboard ? ' or windows' : ''} forward`
  if (!tab.active) {
    if (!activate)
      throw failure(
        `tab ${tabId} isn't the selected tab of its window, and ${keyboard ? 'real keys reach' : 'the pointer reaches'} only that tab; ${noActivate}. So ${nothing}.`,
        ERRORS.NOT_IN_FRONT,
      )
    before =
      (await browser.tabs.query({ windowId: tab.windowId, active: true }).catch(() => []))[0]?.id ?? null
    await browser.tabs.update(tabId, { active: true })
    // The switch is counted once its event has come.
    await until(() => switches.get(tab.windowId)?.tabId === tabId, 1000)
    brought.push('it was made the selected tab of its window')
  }
  const front = {
    tabId,
    windowId: tab.windowId,
    mark: newMark(),
    switches: switchCount(tab.windowId),
    brought,
    before,
  }
  if (!keyboard) {
    await browser.windows.update(tab.windowId, { titlePreface: front.mark })
    const m = await moved(front)
    if (m) {
      await unmark(front)
      throw failure(`${m.why} while it was being made the selected tab. So ${nothing}.`, ERRORS.TAB_CHANGED)
    }
    return front
  }
  if (activate && !(await focusedWindow(tab.windowId))) {
    await browser.windows.update(tab.windowId, { focused: true })
    brought.push(BROUGHT_WINDOW)
  }
  await browser.windows.update(tab.windowId, { titlePreface: front.mark })
  try {
    const w = await host('keyWindow', { mark: front.mark, raise: activate })
    // The browser may count a window as focused that never had the
    // keyboard (one made minimized): the host says when it gave it to it.
    if (w.raised && !brought.includes(BROUGHT_WINDOW)) brought.push(BROUGHT_WINDOW)
    if (!w.focused) {
      throw failure(
        activate
          ? `tab ${tabId}'s window couldn't be given the keyboard focus: the desktop kept another window focused. So ${nothing}.`
          : `tab ${tabId}'s window isn't the focused window on the desktop, and real keys reach only that one; ${noActivate}. So ${nothing}.`,
        ERRORS.NOT_IN_FRONT,
      )
    }
    // The browser's own view must agree: it follows X11's focus events, and
    // counts its window as inactive while another program holds a keyboard
    // grab, or, having missed the end of one, until it's resynced.
    if (!(await until(() => focusedWindow(tab.windowId), 1000))) {
      const g = await resync()
      if (g.grab === 'busy')
        throw failure(
          `the browser counts tab ${tabId}'s window as inactive while another program holds the keyboard (an open menu, an app switcher or a shortcut being pressed), so keys wouldn't reach the page. So ${nothing}.`,
          ERRORS.KEYBOARD_BUSY,
        )
      if (!(await until(() => focusedWindow(tab.windowId), 1000)))
        throw failure(
          `the desktop has tab ${tabId}'s window focused, but the browser still counts it as inactive, so keys wouldn't reach the page. So ${nothing}.`,
          ERRORS.NOT_IN_FRONT,
        )
      brought.push(
        "the browser was brought back in step with the desktop's keyboard focus (a momentary keyboard grab)",
      )
    }
    const m = await moved(front)
    if (m)
      throw failure(`${m.why} while it was being brought to the front. So ${nothing}.`, ERRORS.TAB_CHANGED)
    return front
  } catch (e) {
    await unmark(front)
    throw e
  }
}
export const resync = () => host('resync')
export const menuState = () => ({ menuOpen, menusShown, shownInWindow, shownForTab })
export function stripMarks(title) {
  if (typeof title !== 'string') return title
  const prefix = title.slice(0, 15)
  return marksMade.has(prefix) ? title.slice(prefix.length) : title
}
