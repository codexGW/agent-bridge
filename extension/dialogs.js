import { ERRORS } from './protocol.js'
import { host, moved, oneKeyboard, stripMarks, toFront, unanswered, unmark } from './desktop.js'
const failure = (message, code = ERRORS.INVALID_REQUEST) => Object.assign(Error(message), { code })
// ---------- the open dialogs ----------
// When the dialogs can't be listed (no Python bindings, no accessibility
// bus, a helper that hung or died), the checks around commands leave them
// alone for a minute, with the reason; handle_dialog always asks afresh.
const RETRY_MS = 60_000
let off = null // { why, at }

// { dialogs } (as host/desktop/atspi.py reports them), or { unavailable: why }.
async function listDialogs({ fresh = false } = {}) {
  if (!fresh && off && Date.now() - off.at < RETRY_MS) return { unavailable: off.why }
  let r
  try {
    r = await host('dialogs')
  } catch (e) {
    off = { why: e.message, at: Date.now() }
    return { unavailable: e.message }
  }
  off = null
  return { dialogs: Array.isArray(r.dialogs) ? r.dialogs.filter((d) => typeof d?.id === 'string') : [] }
}

// Which of the open dialogs could be the tab's, and whether one certainly
// is (sure: it fits this tab and no other, in a window the add-on knows by
// its title). tabs: every tab; titles: windowId -> window title.
export function ownDialogs(dialogs, tab, tabs, titles) {
  // Titles compared without the marks the add-on put on windows for a key
  // (only those: a page's own title is left as it is): a mark may be there
  // on one side and not yet on the other.
  titles = new Map([...titles].map(([id, t]) => [id, stripMarks(t)]))
  dialogs = dialogs.map((d) => ({ ...d, window: stripMarks(d.window) }))
  const known = new Set(titles.values())
  const fits = (d, t) =>
    !t.discarded &&
    typeof d.front === 'boolean' &&
    d.front === !!t.active &&
    // Firefox may omit DocURL on background panels in large windows.
    (d.pageUrl == null || d.pageUrl === t.url) &&
    // A window title no window the add-on knows has (a window it isn't let
    // into, or a title that changed meanwhile) doesn't rule a tab out.
    (!known.has(d.window) || titles.get(t.windowId) === d.window)
  const mine = dialogs.filter((d) => fits(d, tab))
  const shared = mine.some((d) => tabs.some((t) => t.id !== tab.id && fits(d, t)))
  // ...but only a dialog in a window it knows can be certain.
  return {
    dialogs: mine,
    sure:
      mine.length === 1 &&
      !shared &&
      typeof mine[0].window === 'string' &&
      titles.get(tab.windowId) === mine[0].window,
  }
}

// Changes to the tabs that a match depends on: a tab selected, opened,
// closed, moved between windows, or at another address or title.
let tabChanges = 0
const changed = () => tabChanges++
export function trackDialogChanges(tabs) {
  for (const event of [tabs.onActivated, tabs.onCreated, tabs.onRemoved, tabs.onAttached, tabs.onDetached])
    event?.addListener(changed)
  tabs.onUpdated.addListener((_id, info) => {
    if ('url' in info || 'title' in info || 'discarded' in info) changed()
  })
}
if (globalThis.browser) trackDialogChanges(browser.tabs)

// The dialogs that could be a tab's: { dialogs, sure }, or { unavailable }.
// The dialogs are listed, then the tabs read: a match is certain only if no
// tab changed between the two readings (they describe one moment); else
// they are read again, and after three tries it stays undecided.
export async function dialogsOf(tabId, { fresh = false } = {}) {
  for (let i = 0; ; i++) {
    const before = tabChanges
    const listed = await listDialogs({ fresh })
    if (listed.unavailable) return { unavailable: listed.unavailable, dialogs: [], sure: false }
    if (!listed.dialogs.length) return { dialogs: [], sure: false }
    const [tab, tabs, wins] = await Promise.all([
      browser.tabs.get(tabId).catch(() => null),
      browser.tabs.query({}),
      browser.windows.getAll(),
    ])
    if (!tab) return { dialogs: [], sure: false }
    const found = ownDialogs(listed.dialogs, tab, tabs, new Map(wins.map((w) => [w.id, w.title])))
    if (tabChanges === before) return found
    if (i === 2) return { ...found, sure: false }
  }
}

const WHY_SEVERAL = 'the address, selection and window information do not identify a unique tab and dialog'

// What an agent sees of a dialog, with the buttons handle_dialog would press.
export function view(d, { leaving = false } = {}) {
  if (!d.buttons) return d
  const def = d.buttons.filter((b) => b.default)
  const other = d.buttons.filter((b) => !b.default)
  const accept = def[0] ?? (d.buttons.length === 1 ? d.buttons[0] : null)
  const dismiss = other.length === 1 ? other[0] : d.buttons.length === 1 ? d.buttons[0] : null
  // Two buttons and no field, met while the tab was being left: its page's "leave page?".
  const kind = leaving && d.kind === 'confirm' ? 'beforeunload' : d.kind
  return {
    id: d.id,
    kind,
    title: d.title,
    message: d.message,
    buttons: d.buttons.map((b) => b.label),
    ...(accept ? { accept: accept.label } : {}),
    ...(dismiss ? { dismiss: dismiss.label } : {}),
    ...(d.kind === 'prompt' ? { value: d.value ?? '' } : {}),
  }
}

// The fields a result gets for the dialogs found: dialog (the tab's own) or
// dialogs (those that could be), and what to do.
function dialogFields(tabId, found, opts) {
  if (!found.dialogs?.length) return {}
  if (found.sure) {
    const v = view(found.dialogs[0], opts)
    return {
      dialog: v,
      next: `The page is waiting for this ${v.kind} dialog: call handle_dialog with tabId ${tabId} and accept true or false${v.kind === 'prompt' ? ' (and promptText to fill it)' : ''}.`,
    }
  }
  return {
    dialogs: found.dialogs.map((d) => view(d, opts)),
    next: `These dialogs may be over tab ${tabId} (${WHY_SEVERAL}); if one is, the page is waiting for it. handle_dialog with tabId ${tabId}, dialogId and accept answers the one you pick.`,
  }
}

// The error for a command on a page that waits for a dialog; actions turn it
// into a result (see acting).
function dialogOpen(tabId, found, opts) {
  const f = dialogFields(tabId, found, opts)
  const what = f.dialog
    ? `the page in tab ${tabId} is waiting for a ${f.dialog.kind} dialog ${JSON.stringify(f.dialog)}, so it can't go on until that's closed`
    : `dialogs that may be over tab ${tabId} are open: ${JSON.stringify(f.dialogs)}`
  return Object.assign(failure(`${what}. ${f.next}`, ERRORS.DIALOG_OPEN), {
    found,
    dialog: f.dialog,
    leaving: !!opts?.leaving,
  })
}

// While something is waited for, most of which comes sooner, the dialogs are looked at
// after this long, and then this often, or less after a few seconds: each look costs the
// browser some work.
const FIRST_LOOK_MS = 100
const NEXT_LOOK_MS = 250
// Keep polling serial. An ambiguous match warns on reads and stops a stalled
// command at its deadline. Never let a stuck probe extend that deadline.
export function createDialogs({ probe = dialogsOf } = {}) {
  async function checkDialogs(tabId) {
    let found
    try {
      found = await probe(tabId)
    } catch (error) {
      found = { unavailable: String(error?.message ?? error) }
    }
    return found ?? { unavailable: 'dialog inspection returned no result' }
  }

  function warning(found) {
    if (found.unavailable)
      return `Dialogs can't be read just now (${found.unavailable}), so one over this page wouldn't have been seen; handle_dialog asks afresh.`
    if (found.dialogs?.length)
      return `Dialogs that may be over this tab (${WHY_SEVERAL}. Use handle_dialog with dialogId to answer one): ${JSON.stringify(found.dialogs.map((d) => view(d)))}`
    return null
  }

  async function beforeRead(tabId) {
    const found = await checkDialogs(tabId)
    if (found.sure) throw dialogOpen(tabId, found)
    return warning(found)
  }

  function whileWaiting(tabId, promise, { ms, late = (reason) => Error(reason), leaving = false } = {}) {
    const began = Date.now()
    let timer,
      poll,
      over = false
    let latest = { unavailable: 'dialog inspection has not finished' }
    const watching = new Promise((_, reject) => {
      async function check() {
        const found = await checkDialogs(tabId)
        if (over) return
        latest = found
        if (found.sure || (leaving && found.dialogs?.length)) throw dialogOpen(tabId, found, { leaving })
        poll = setTimeout(start, Math.max(NEXT_LOOK_MS, (Date.now() - began) / 10))
      }
      const start = () => check().catch(reject)
      poll = setTimeout(start, ms ? Math.min(FIRST_LOOK_MS, ms / 2) : FIRST_LOOK_MS)
      if (ms)
        timer = setTimeout(
          () =>
            reject(
              latest.dialogs?.length
                ? dialogOpen(tabId, latest, { leaving })
                : late(latest.unavailable || 'no matching dialog was observed'),
            ),
          ms,
        )
    })
    return Promise.race([promise, watching]).finally(() => {
      over = true
      clearTimeout(timer)
      clearTimeout(poll)
    })
  }

  async function acting(tabId, run, { where, leaving = false, before = true }) {
    const fields = (found) => dialogFields(tabId, found, { leaving })
    const prior = before ? await checkDialogs(tabId) : {}
    if (prior.sure || prior.dialogs?.length) {
      const done = prior.sure
        ? 'nothing: the page is waiting for a dialog, so nothing was sent to it'
        : 'nothing: a dialog that may be over this tab is open, so nothing was sent to it'
      return { tabId, done, ...fields(prior), ...(await where(tabId)) }
    }
    let result, found
    try {
      result = await run()
    } catch (e) {
      if (e.code !== ERRORS.DIALOG_OPEN || !e.found) throw e
      found = e.found
      result = {
        tabId,
        done: e.done ?? 'A dialog interrupted the action. Its effect is unknown.',
        ...e.more,
        ...(await where(tabId)),
      }
    }
    if (result.gone) return result // the tab closed, and what was open over it with it
    found ??= await checkDialogs(tabId)
    const dialogCheck = found.unavailable ? warning(found) : prior.unavailable ? warning(prior) : null
    return { ...result, ...fields(found), ...(dialogCheck && { dialogCheck }) }
  }

  return { beforeRead, whileWaiting, acting, fields: dialogFields }
}

export const dialogs = createDialogs()

// ---------- handle_dialog ----------
export async function handleDialog(
  { tabId, accept, promptText, dialogId, activate = true },
  { userOn, wanted, signal, where },
) {
  if (typeof accept !== 'boolean')
    throw failure("accept must be true (press the dialog's default button) or false (dismiss it)")
  await browser.tabs.get(tabId) // a tab that doesn't exist gets Firefox's error
  const found = await dialogsOf(tabId, { fresh: true })
  if (found.unavailable)
    throw failure(
      `the browser's dialogs can't be read here, so whether one is over tab ${tabId} isn't known: ${found.unavailable}. Nothing was pressed; ask the user to answer it.`,
      ERRORS.NO_ACCESSIBILITY,
    )
  const listing = () => JSON.stringify(found.dialogs.map((d) => view(d)))
  let d
  if (dialogId !== undefined && dialogId !== null) {
    d = found.dialogs.find((x) => x.id === String(dialogId))
    if (!d)
      throw failure(
        `no dialog with id ${JSON.stringify(String(dialogId))} may be over tab ${tabId}${found.dialogs.length ? `; these may: ${listing()}` : ': none is'}. Nothing was pressed.`,
        ERRORS.NO_DIALOG,
      )
  } else if (!found.dialogs.length) {
    throw failure(
      `tab ${tabId} shows no dialog that could be matched to it. Nothing was pressed.`,
      ERRORS.NO_DIALOG,
    )
  } else if (!found.sure) {
    throw failure(
      `which dialog is over tab ${tabId} can't be told (${WHY_SEVERAL}): ${listing()}. Pass dialogId to say which to answer; nothing was pressed.`,
      ERRORS.WHICH_DIALOG,
    )
  } else d = found.dialogs[0]
  const text = promptText === undefined || promptText === null ? undefined : String(promptText)
  if (text !== undefined && d.kind !== 'prompt')
    throw failure(
      `promptText is for a prompt; this is a ${d.kind} dialog. Nothing was pressed.`,
      ERRORS.NO_FIELD,
    )
  if (text !== undefined && text.length > 500)
    throw failure('promptText can be at most 500 characters. Nothing was pressed.')
  // eslint-disable-next-line no-control-regex
  if (text !== undefined && /[\u0000-\u001f\u007f]/.test(text))
    throw failure(
      "promptText can't hold line breaks or other control characters (a prompt's field is one line). Nothing was pressed.",
    )
  wanted?.()
  const typing = text !== undefined && accept
  let front = null
  let answering = false
  const answer = () => {
    answering = true
    return host('answerDialog', { dialog: d.id, accept, ...(typing && { text }) })
  }
  let r
  try {
    // The text is typed (the browser's accessibility doesn't take it any
    // other way): the prompt's tab and window come to the front, and the
    // keys take their turn with press_key's.
    r = typing
      ? await oneKeyboard(
          async () => (front = await typeIntoPrompt(tabId, d, text, activate, answer, signal)).answered,
          wanted,
        )
      : await answer()
  } catch (e) {
    // The helper or host wait can end during the closure check, after pressing the button.
    if (answering && unanswered(e)) {
      const what =
        e.code === ERRORS.TIMEOUT
          ? 'the host timed out'
          : `the helper ${e.code === 'HELPER_TIMEOUT' ? 'timed out' : 'stopped'}`
      throw failure(
        `${what} while answering the dialog (${e.message}). The button may have been pressed. Check the page before retrying.`,
        e.code,
      )
    }
    throw failure(e.typed ? e.message : `the dialog wasn't answered: ${e.message}`, e.code)
  }
  const notes = [
    !r.closed && 'The dialog was still open 1.5 s after its button was pressed.',
    text !== undefined && !accept && "promptText wasn't typed: the prompt was dismissed.",
  ].filter(Boolean)
  const result = {
    tabId,
    dialog: view(d),
    done: `pressed ${JSON.stringify(r.button)} (${accept ? 'accept' : 'dismiss'})${typing ? `, after typing ${text.length} character${text.length === 1 ? '' : 's'} into its field, which read back exactly that` : ''}`,
    dialogClosed: r.closed === true,
    ...(notes.length ? { note: notes.join(' ') } : {}),
    ...(front?.brought.length
      ? {
          broughtForward: `to type into it, tab ${tabId} was brought to the front: ${front.brought.join('; ')}`,
        }
      : {}),
  }
  if (!r.closed) return { ...result, ...(await where(tabId, userOn)) }
  // The page may go on to its next dialog.
  return dialogs.acting(tabId, async () => ({ ...result, ...(await where(tabId, userOn)) }), {
    where,
    before: false,
  })
}

// A prompt's text, typed: the field's text selected (Control+A), then the
// new text typed over it (Backspace for none), each key sent only while the
// tab is still its window's selected tab and the field has the focus, and
// checked again after; then OK, once the field reads back exactly the text.
async function typeIntoPrompt(tabId, d, text, activate, answer, signal) {
  const front = await toFront(tabId, activate, 'nothing was typed or pressed')
  const stop = (message, code) => Object.assign(failure(message, code), { typed: true })
  try {
    signal?.throwIfAborted()
    await host('focusField', { dialog: d.id })
    const send = async (op, args, what) => {
      const before = await moved(front)
      if (before)
        throw stop(
          `${before.why} before ${what} was typed, so it wasn't, and nothing was pressed.`,
          ERRORS.TAB_CHANGED,
        )
      if (!(await host('fieldFocused', { dialog: d.id })).focused)
        throw stop(
          `the prompt's field lost the keyboard focus before ${what} was typed, so it wasn't, and nothing was pressed.`,
          ERRORS.FOCUS_ELSEWHERE,
        )
      signal?.throwIfAborted()
      const sent = await host(op, { mark: front.mark, ...args })
      if (sent.focused === false)
        throw stop(
          `the browser's window lost the desktop's keyboard focus while ${what} was being typed; it was sent to the browser's window all the same, and whether the field took it isn't known. Nothing more was typed, and nothing was pressed.`,
          ERRORS.KEYBOARD_ELSEWHERE,
        )
      const after = await moved(front)
      if (after)
        throw stop(
          `${after.why} while ${what} was being typed${after.selected ? `: tab ${after.selected} was selected then, and may have got it` : ''}. Nothing more was typed, and nothing was pressed.`,
          ERRORS.TAB_CHANGED,
        )
    }
    await send('sendKey', { key: 'Control+A' }, "Control+A (selecting the field's text)")
    try {
      if (text) await send('typeText', { text }, 'the text')
      else await send('sendKey', { key: 'Backspace' }, 'Backspace (clearing the field)')
    } catch (e) {
      const maybe = unanswered(e) ? ': it may have been typed all the same' : ''
      const detail = e.typed
        ? e.message
        : `${e.message}${maybe}. Nothing more was typed, and nothing was pressed.`
      throw stop(`Control+A was already sent to select the field's text; ${detail}`, e.code)
    }
    signal?.throwIfAborted()
    front.answered = await answer()
    return front
  } finally {
    await unmark(front)
  }
}
