import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { keysym } from '../../host/keys.mjs'
import { newMark, useHost, oneKeyboard } from '../../extension/desktop.js'
import {
  ownDialogs,
  view,
  dialogsOf,
  trackDialogChanges,
  createDialogs,
  handleDialog,
} from '../../extension/dialogs.js'
import { modifierNote, cleanupFailure, createActions } from '../../extension/actions.js'
import { createFollow } from '../../extension/settle.js'

const state = {}
const event = () => {
  const listeners = new Set()
  return {
    addListener: (fn) => listeners.add(fn),
    removeListener: (fn) => listeners.delete(fn),
    fire: (...args) => listeners.forEach((fn) => fn(...args)),
  }
}
const browser = (globalThis.browser = {
  tabs: {
    onActivated: event(),
    onUpdated: event(),
    onCreated: event(),
    onRemoved: event(),
    get: async (id) => state.tabs.find((t) => t.id === id),
    query: async (q = {}) =>
      state.tabs.filter(
        (t) =>
          (q.windowId === undefined || t.windowId === q.windowId) &&
          (q.active === undefined || t.active === q.active),
      ),
  },
  windows: { getAll: async () => state.windows },
  management: {
    get: async () => ({ enabled: false }),
    ...{ onInstalled: event(), onUninstalled: event(), onEnabled: event(), onDisabled: event() },
  },
})
trackDialogChanges(browser.tabs)
// ---------- press_key's key names (host/keys.mjs) ----------
test('keys: names, aliases, characters and combinations, as xdotool takes them', () => {
  const cases = [
    ['Enter', 'Return'],
    ['Tab', 'Tab'],
    ['Escape', 'Escape'],
    ['Backspace', 'BackSpace'],
    ['Delete', 'Delete'],
    ['Space', 'space'],
    ['Insert', 'Insert'],
    ['ArrowUp', 'Up'],
    ['ArrowDown', 'Down'],
    ['ArrowLeft', 'Left'],
    ['ArrowRight', 'Right'],
    ['PageUp', 'Prior'],
    ['PageDown', 'Next'],
    ['Home', 'Home'],
    ['End', 'End'],
    ...Array.from({ length: 12 }, (_, i) => ['f' + (i + 1), 'F' + (i + 1)]),
    ['a', 'a'],
    ['A', 'A'],
    ['7', '7'],
    ['é', 'U00E9'],
    ['+', 'U002B'],
    ['/', 'U002F'],
    [' ', 'U0020'],
    ['😀', 'U1F600'],
    ['Control+A', 'ctrl+a'],
    ['Shift+Tab', 'shift+Tab'],
    ['Control+Shift+Enter', 'ctrl+shift+Return'],
    ['Meta+F5', 'super+F5'],
    ['Alt+ArrowLeft', 'alt+Left'],
    // Aliases, any case, modifier spellings, the plus key, a newline for Enter, whitespace around a modifier.
    ['Return', 'Return'],
    ['esc', 'Escape'],
    ['Up', 'Up'],
    ['DOWN', 'Down'],
    ['right', 'Right'],
    ['left', 'Left'],
    ['PgDn', 'Next'],
    ['pgup', 'Prior'],
    ['Del', 'Delete'],
    ['ins', 'Insert'],
    ['enter', 'Return'],
    ['ESCAPE', 'Escape'],
    ['f5', 'F5'],
    ['arrowleft', 'Left'],
    ['ctrl+a', 'ctrl+a'],
    ['Ctrl+A', 'ctrl+a'],
    ['CONTROL+SHIFT+ENTER', 'ctrl+shift+Return'],
    ['shift+tab', 'shift+Tab'],
    ['Cmd+K', 'super+k'],
    ['Command+k', 'super+k'],
    ['Win+k', 'super+k'],
    ['Super+k', 'super+k'],
    ['Option+Left', 'alt+Left'],
    ['Control++', 'ctrl+U002B'],
    ['Control +a', 'ctrl+a'],
    ['Control\n+a', 'ctrl+a'],
    ['\n', 'Return'],
    ['Control+\n', 'ctrl+Return'],
  ]
  for (const [k, want] of cases) assert.equal(keysym(k), want, JSON.stringify(k))
})

test("keys: what isn't a key press_key sends is refused", () => {
  for (const bad of [
    'constructor',
    'toString',
    '__proto__',
    'hasOwnProperty',
    'constructor+a',
    'toString+Enter',
    '',
    'Hyper+a',
    'Control+Control+a',
    'ctrl+Control+a',
    'Cmd+Meta+a',
    'F13',
    'Enterr',
    'ab',
    'Return+a',
    'esc+a',
    '++',
    'a++',
    'Control+',
    ' Enter',
    'Enter ',
    '\u0007',
    '\u007f',
    '\r',
    '\t',
    'Control+\t',
    'a'.repeat(61),
    42,
    null,
    undefined,
  ])
    assert.equal(keysym(bad), null, JSON.stringify(bad))
})

test("dialogs: tied to a tab by its panel, its page's address and its window's title", () => {
  const U = 'https://mail.example/inbox'
  const dlg = (id, more) => ({
    id,
    kind: 'confirm',
    title: 'The page says:',
    message: 'Sure?',
    buttons: [
      { label: 'Cancel', default: false },
      { label: 'OK', default: true },
    ],
    front: false,
    pageUrl: U,
    window: 'Mail — Browser',
    ...more,
  })
  const tab = (id, more) => ({ id, windowId: 1, url: U, active: false, ...more })
  const titles = new Map([
    [1, 'Mail — Browser'],
    [2, 'Other — Browser'],
  ])
  const ids = (r) => [r.dialogs.map((d) => d.id), r.sure]
  // A background tab: a dialog in a background panel at its address.
  assert.deepEqual(
    ids(ownDialogs([dlg('1')], tab(5), [tab(5), tab(6, { url: 'https://x.example/' })], titles)),
    [['1'], true],
  )
  // Not in the panel its window shows, not at another address, not in another window.
  assert.deepEqual(
    ids(
      ownDialogs(
        [
          dlg('1', { front: true }),
          dlg('2', { pageUrl: 'https://x.example/' }),
          dlg('3', { window: 'Other — Browser' }),
        ],
        tab(5),
        [tab(5)],
        titles,
      ),
    ),
    [[], false],
  )
  // The selected tab: the dialog in the shown panel.
  assert.deepEqual(
    ids(
      ownDialogs(
        [dlg('1'), dlg('2', { front: true })],
        tab(5, { active: true }),
        [tab(5, { active: true }), tab(6)],
        titles,
      ),
    ),
    [['2'], true],
  )
  // A window title no window the add-on knows has (a window it isn't let
  // into, or a title that changed): the dialog may be over the tab, but that
  // isn't certain.
  assert.deepEqual(
    ids(ownDialogs([dlg('1', { window: 'Private Mail — Browser' })], tab(5), [tab(5)], titles)),
    [['1'], false],
  )
  assert.deepEqual(ids(ownDialogs([dlg('1', { window: null })], tab(5), [tab(5)], titles)), [['1'], false])
  // A dialog of the browser's own, outside any tab (front null), is no tab's.
  assert.deepEqual(ids(ownDialogs([dlg('1', { front: null })], tab(5), [tab(5)], titles)), [[], false])
  // Another tab looks the same: the dialog could be either's, and stays undecided.
  const twins = [tab(5), tab(6)]
  assert.deepEqual(ids(ownDialogs([dlg('1')], tab(5), twins, titles)), [['1'], false])
  assert.deepEqual(ids(ownDialogs([dlg('1'), dlg('2')], tab(6), twins, titles)), [['1', '2'], false])
  // ...unless the twin is in another window, or unloaded.
  assert.deepEqual(ids(ownDialogs([dlg('1')], tab(5), [tab(5), tab(6, { windowId: 2 })], titles)), [
    ['1'],
    true,
  ])
  assert.deepEqual(ids(ownDialogs([dlg('1')], tab(5), [tab(5), tab(6, { discarded: true })], titles)), [
    ['1'],
    true,
  ])
  // Two over one tab's page (one opened under the other): which waits can't be told.
  assert.deepEqual(ids(ownDialogs([dlg('1'), dlg('2')], tab(5), [tab(5)], titles)), [['1', '2'], false])
})

test('dialogs: a tab switch while the dialogs are listed leaves the match undecided', async () => {
  // A (selected, its confirm in front) and B at one address in one window.
  const U = 'https://mail.example/inbox'
  state.windows = [{ id: 1, title: 'Mail — Browser' }]
  state.tabs = [
    { id: 1, windowId: 1, url: U, active: true },
    { id: 2, windowId: 1, url: U, active: false },
  ]
  const confirm = (front) => ({
    id: '7',
    kind: 'confirm',
    title: 'The page says:',
    message: 'Sure?',
    buttons: [
      { label: 'Cancel', default: false },
      { label: 'OK', default: true },
    ],
    front,
    pageUrl: U,
    window: 'Mail — Browser',
  })
  // The listing shows the moment before B is selected; B is selected while
  // the listing is on its way, and later listings show A's panel behind.
  let calls = 0
  useHost(async (op) => {
    assert.equal(op, 'dialogs')
    if (++calls === 1) {
      state.tabs = state.tabs.map((t) => ({ ...t, active: t.id === 2 }))
      browser.tabs.onActivated.fire({ tabId: 2, windowId: 1 })
      return { ok: true, dialogs: [confirm(true)] }
    }
    return { ok: true, dialogs: [confirm(false)] }
  })
  let r = await dialogsOf(2, { fresh: true })
  assert.equal(r.sure, false, JSON.stringify(r))
  assert.deepEqual(r.dialogs, [])
  // Read again with nothing changing: A's dialog, certain, is A's.
  r = await dialogsOf(1, { fresh: true })
  assert.deepEqual([r.dialogs.map((d) => d.id), r.sure], [['7'], true])
  // Tabs that keep changing: after three tries it stays undecided.
  useHost(async () => {
    browser.tabs.onUpdated.fire(1, { title: 'Mail (1)' }, {})
    return { ok: true, dialogs: [confirm(false)] }
  })
  r = await dialogsOf(1, { fresh: true })
  assert.deepEqual([r.dialogs.map((d) => d.id), r.sure], [['7'], false])
  useHost(null)
})

test("dialogs: the add-on's title mark going on during the listing doesn't settle a match", async () => {
  // Two windows titled alike, each showing a tab at one address; A's
  // confirm is in front. The mark goes on A's window while the listing is
  // on its way (no tab changes).
  const U = 'https://mail.example/inbox'
  state.windows = [
    { id: 1, title: 'Mail — Browser' },
    { id: 2, title: 'Mail — Browser' },
  ]
  state.tabs = [
    { id: 1, windowId: 1, url: U, active: true },
    { id: 2, windowId: 2, url: U, active: true },
  ]
  const confirm = {
    id: '8',
    kind: 'confirm',
    title: 'The page says:',
    message: 'Sure?',
    buttons: [{ label: 'OK', default: true }],
    front: true,
    pageUrl: U,
    window: 'Mail — Browser',
  }
  useHost(async () => {
    state.windows[0].title = newMark() + 'Mail — Browser'
    return { ok: true, dialogs: [confirm] }
  })
  const r = await dialogsOf(2, { fresh: true })
  assert.deepEqual([r.dialogs.map((d) => d.id), r.sure], [['8'], false])
  useHost(null)
})

test("dialogs: only the add-on's own marks are taken off a title, not a page's look-alike", async () => {
  // A's page title starts with something shaped like a mark; B's doesn't.
  // A's confirm is listed, then the add-on's mark goes on A's window.
  const U = 'https://site.example/dialogs'
  const pageTitle = '[abcdefghijkl] Dialogs — Browser'
  state.windows = [
    { id: 1, title: pageTitle },
    { id: 2, title: 'Dialogs — Browser' },
  ]
  state.tabs = [
    { id: 1, windowId: 1, url: U, active: true },
    { id: 2, windowId: 2, url: U, active: true },
  ]
  const confirm = {
    id: '9',
    kind: 'confirm',
    title: 'The page says:',
    message: 'Sure?',
    buttons: [{ label: 'OK', default: true }],
    front: true,
    pageUrl: U,
    window: pageTitle,
  }
  useHost(async () => {
    state.windows[0].title = newMark() + pageTitle
    return { ok: true, dialogs: [confirm] }
  })
  let r = await dialogsOf(2, { fresh: true })
  assert.deepEqual([r.dialogs.map((d) => d.id), r.sure], [[], false], 'B')
  r = await dialogsOf(1, { fresh: true })
  assert.deepEqual([r.dialogs.map((d) => d.id), r.sure], [['9'], true], 'A')
  useHost(null)
})

test('dialogs: what an agent sees, with the buttons accept and dismiss press', () => {
  const d = {
    id: '9',
    kind: 'prompt',
    title: 'The page at https://a.example says:',
    message: 'Name?',
    value: 'nobody',
    buttons: [
      { label: 'Cancel', default: false },
      { label: 'OK', default: true },
    ],
  }
  assert.deepEqual(view(d), {
    id: '9',
    kind: 'prompt',
    title: d.title,
    message: 'Name?',
    buttons: ['Cancel', 'OK'],
    accept: 'OK',
    dismiss: 'Cancel',
    value: 'nobody',
  })
  assert.deepEqual(view({ ...d, kind: 'alert', buttons: [{ label: 'OK', default: true }] }), {
    id: '9',
    kind: 'alert',
    title: d.title,
    message: 'Name?',
    buttons: ['OK'],
    accept: 'OK',
    dismiss: 'OK',
  })
  // Met while the tab was being left, a confirm is the page's "leave page?".
  const leave = {
    ...d,
    kind: 'confirm',
    buttons: [
      { label: 'Stay on page', default: false },
      { label: 'Leave page', default: true },
    ],
  }
  assert.equal(view(leave, { leaving: true }).kind, 'beforeunload')
  assert.equal(view(leave).kind, 'confirm')
  // Which button would dismiss three can't be told.
  assert.equal(
    view({
      ...d,
      kind: 'confirm',
      buttons: [
        { label: 'A', default: true },
        { label: 'B', default: false },
        { label: 'C', default: false },
      ],
    }).dismiss,
    undefined,
  )
})

test('missing DocURL retains candidates, with certainty only for a unique non-discarded match', async () => {
  const tab = { id: 2, url: 'https://example.org/b', windowId: 1, active: false }
  const dialog = {
    id: '71',
    kind: 'confirm',
    message: 'Delete it?',
    title: 'Question',
    window: 'Inbox',
    front: false,
    pageUrl: null,
    buttons: [
      { label: 'Yes', default: true },
      { label: 'No', default: false },
    ],
  }
  const titles = new Map([
    [1, 'Inbox'],
    [2, 'Other'],
  ])
  const skipped = [
    { ...tab, id: 3, active: true },
    { ...tab, id: 4, discarded: true },
    { ...tab, id: 5, windowId: 2 },
  ]
  assert.deepEqual(ownDialogs([dialog], tab, [tab, ...skipped], titles), { dialogs: [dialog], sure: true })
  assert.equal(ownDialogs([{ ...dialog, pageUrl: undefined }], tab, [tab], titles).sure, true)
  state.tabs = [
    tab,
    ...skipped,
    ...Array.from({ length: 35 }, (_, i) => ({ ...tab, id: i + 6, url: tab.url + i })),
  ]
  state.windows = [
    { id: 1, title: 'Inbox' },
    { id: 2, title: 'Other' },
  ]
  const found = ownDialogs([dialog], tab, state.tabs, titles)
  assert.deepEqual(found, { dialogs: [dialog], sure: false })
  const checks = createDialogs({ probe: () => found })
  assert.match(await checks.beforeRead(2), /dialogId.*"id":"71".*Delete it/)
  const where = async () => ({ user: 'away' })
  const blocked = await checks.acting(2, () => assert.fail('ran under a candidate'), { where })
  assert.deepEqual(blocked.dialogs, [view(dialog)])
  assert.match(blocked.next, /dialogId/)
  await assert.rejects(
    checks.whileWaiting(2, new Promise(() => {}), { ms: 10 }),
    (e) =>
      e.code === 'DIALOG_OPEN' &&
      /"id":"71".*dialogId/.test(e.message) &&
      !/no dialog is open/.test(e.message),
  )
  let closed = false
  useHost(async (op, args) => {
    if (op === 'dialogs') return { ok: true, dialogs: closed ? [] : [dialog] }
    assert.equal(op, 'answerDialog')
    assert.deepEqual(args, { dialog: '71', accept: true })
    closed = true
    return { ok: true, button: 'Yes', closed }
  })
  await assert.rejects(handleDialog({ tabId: 2, accept: true }, { where }), { code: 'WHICH_DIALOG' })
  assert.equal(closed, false)
  const answered = await handleDialog({ tabId: 2, accept: true, dialogId: '71' }, { where })
  assert.equal(answered.dialogClosed, true)
  assert.equal(answered.dialog.id, '71')
  useHost(null)
})

function promptFixture(t, fail) {
  state.tabs = [{ id: 2, windowId: 1, active: true }]
  state.windows = [{ id: 1, title: 'Test', focused: true }]
  browser.windows.get = async () => state.windows[0]
  browser.windows.update = async () => {}
  const prompt = {
    id: '8',
    kind: 'prompt',
    front: true,
    window: 'Test',
    buttons: [{ label: 'OK', default: true }],
  }
  const calls = []
  useHost(async (op, args) => {
    calls.push([op, args])
    if (op === 'dialogs') return { ok: true, dialogs: [prompt] }
    return fail(op, args) ?? { ok: true, focused: true }
  })
  t.after(() => useHost(null))
  return calls
}

test('dialog helper failures during the answer can follow a button press', async (t) => {
  let code
  promptFixture(t, (op) => (op === 'answerDialog' ? { ok: false, code, error: 'answer failed' } : null))
  for (const [failure, reason] of [
    ['HELPER_TIMEOUT', 'the helper timed out'],
    ['HELPER_STOPPED', 'the helper stopped'],
    ['TIMEOUT', 'the host timed out'],
  ]) {
    code = failure
    for (const promptText of [undefined, 'hello']) {
      await assert.rejects(handleDialog({ tabId: 2, accept: true, promptText }, {}), (e) => {
        assert.equal(e.code, code)
        assert.ok(e.message.startsWith(reason), e.message)
        assert.match(e.message, /button may have been pressed.*Check the page before retrying/)
        assert.doesNotMatch(e.message, /wasn't answered/)
        return true
      })
    }
  }
  for (code of ['NO_DIALOG', 'TEXT_NOT_SET', 'BAD_REQUEST'])
    await assert.rejects(handleDialog({ tabId: 2, accept: true, promptText: 'hello' }, {}), {
      code,
      message: /the dialog wasn't answered: answer failed/,
    })
})

test('prompt errors after Control+A report the selection and never attempt a button press', async (t) => {
  const calls = promptFixture(t, (op, args) => {
    if (op === 'typeText' || args.key === 'Backspace')
      return { ok: false, code: 'HELPER_STOPPED', error: 'keyboard helper stopped' }
  })
  for (const promptText of ['hello', '']) {
    await assert.rejects(handleDialog({ tabId: 2, accept: true, promptText }, {}), {
      code: 'HELPER_STOPPED',
      message: /Control\+A.*select the field's text.*keyboard helper stopped.*Nothing more was typed.*nothing was pressed/,
    })
  }
  assert.deepEqual(
    calls.filter(([op]) => op === 'sendKey').map(([, args]) => args.key),
    ['Control+A', 'Control+A', 'Backspace'],
  )
  assert.equal(calls.some(([op]) => op === 'answerDialog'), false)
})

test('desktop turns recheck wanted after waiting, even after a rejected turn', async () => {
  let current = true
  const first = oneKeyboard(async () => {
    current = false
    throw Error('failed')
  })
  const second = oneKeyboard(
    () => assert.fail('ran'),
    () => {
      if (!current) throw Error('expired')
    },
  )
  await assert.rejects(first, /failed/)
  await assert.rejects(second, /expired/)
  assert.equal(await oneKeyboard(() => 42), 42)
})

function recorderFixture({ useMap, names = [] } = {}) {
  const world = {}
  runInNewContext(readFileSync(new URL('../../extension/receiver/watch.js', import.meta.url), 'utf8'), world)
  function target() {
    const listeners = new Map()
    return {
      listeners,
      addEventListener(type, fn, capture) {
        assert.equal(capture, true)
        listeners.set(type, fn)
      },
      removeEventListener(type, fn, capture) {
        assert.equal(capture, true)
        assert.equal(fn, listeners.get(type))
        listeners.delete(type)
      },
      fire(type, fields = {}) {
        const ev = { type, isTrusted: true, clientX: 20, clientY: 30, ...fields }
        listeners.get(type)?.(ev)
        return ev
      },
    }
  }
  const page = target(),
    el = target()
  const maps = names.map((name) => Object.assign(target(), { name }))
  Object.assign(el, { useMap, getRootNode: () => ({ querySelectorAll: () => maps }) })
  let timer
  const clock = {
    setTimeout(fn, ms) {
      assert.equal(ms, 15000)
      timer = fn
      return 1
    },
    clearTimeout(id) {
      assert.equal(id, 1)
      timer = null
    },
  }
  const recorder = world.__agentBridgeWatch.createRecorder(page, clock)
  recorder.arm(el, { x: 20, y: 30, tx: 2, ty: 3 })
  return { el, maps, page, recorder, timer: () => timer }
}

for (const trigger of ['pagehide', 'timeout'])
  test('real recorder removes every listener on ' + trigger, () => {
    const { el, page, recorder, timer } = recorderFixture()
    assert.equal(el.listeners.size, 14)
    if (trigger === 'pagehide') page.fire('pagehide')
    else timer()()
    assert.equal(el.listeners.size, 0)
    assert.equal(page.listeners.size, 0)
    assert.equal(timer(), null)
    assert.equal(recorder.seen(), null)
  })
test('recorder ignores unrelated trusted events on the same element and waits for contextmenu handlers', () => {
  const { el, recorder } = recorderFixture()
  el.fire('click', { clientX: 23 })
  el.fire('pointermove', { clientY: 26 })
  el.fire('click', { isTrusted: false })
  assert.equal(recorder.seen().events.length, 0)
  el.fire('click', { clientX: 18, clientY: 33, ctrlKey: true })
  const menu = el.fire('contextmenu', { eventPhase: 1, defaultPrevented: false })
  assert.equal(recorder.seen().menuCancelled, 'pending')
  menu.eventPhase = 0
  assert.equal(recorder.seen().menuCancelled, false)
  menu.defaultPrevented = true
  const result = recorder.disarm()
  assert.equal(result.menuCancelled, true)
  assert.equal(result.events.length, 2)
  assert.equal(result.events[0].ctrl, true)
})

test('the click that a label passes on to its control is not counted as another', () => {
  const { el, recorder } = recorderFixture()
  const press = () => {
    for (const type of ['mousedown', 'mouseup', 'click', 'click']) el.fire(type)
  }
  press()
  press()
  el.fire('dblclick')
  const types = recorder.seen().events.map((e) => e.type)
  assert.equal(types.join(), 'mousedown,mouseup,click,mousedown,mouseup,click,dblclick')
})

test('what an area of an image map gets at the point counts for its image', () => {
  const { maps, recorder } = recorderFixture({ useMap: '#here', names: ['here', 'elsewhere'] })
  const [here, elsewhere] = maps
  here.fire('pointerover')
  here.fire('click', { clientX: 90 })
  assert.equal(recorder.seen().events.map((e) => e.type).join(), 'pointerover')
  assert.equal(elsewhere.listeners.size, 0)
  recorder.disarm()
  assert.equal(here.listeners.size, 0)
})

test('the recorder tells that the page has moved or changed its size since', () => {
  const { el, page, recorder } = recorderFixture()
  for (const key of ['mozInnerScreenX', 'mozInnerScreenY', 'innerWidth', 'innerHeight']) {
    assert.equal(recorder.seen().moved, false)
    page[key] = 40
    assert.equal(recorder.seen().moved, true)
    recorder.disarm()
    recorder.arm(el, { x: 20, y: 30, tx: 2, ty: 3 })
  }
})

test('mismatched press flags are reported separately from the requested modifiers', () => {
  const events = [{ type: 'pointerdown', ctrl: true }]
  assert.match(
    modifierNote(events, { modifiers: ['Shift'] }),
    /carried the modifier flags Control.*asked for Shift/,
  )
  assert.equal(modifierNote(events, { modifiers: ['Control'] }), null)
})

// What a call on tab 9 follows it with. Its page stays, and does nothing.
const still = { changed: false, quiet: 1000, due: false, rested: true }
const { signal } = new AbortController()
const downloads = { since: () => [], named: async () => ({}) }
const following = (pages) =>
  createFollow(
    browser,
    pages,
    {
      pageOf: () => ({ left: -Infinity, parsed: 1 }),
      went: async () => ({ navigated: false }),
      downloads,
    },
    { whileWaiting: (_tabId, task) => task },
  )(9, { signal })

test('a real click failure preserves both the press and unhover errors', async () => {
  assert.match(cleanupFailure('primary', 'secondary'), /primary.*secondary/)
  state.tabs = [{ id: 9, windowId: 1, active: true }]
  browser.windows.update = async () => {}
  browser.webNavigation = {
    onHistoryStateUpdated: event(),
    onReferenceFragmentUpdated: event(),
  }
  const pages = {
    targetOf: async () => ({ b: { tabId: 9, localId: 1 }, rec: { tabId: 9 }, recs: [{ tabId: 9 }] }),
    ask: async (_, op) =>
      ({ realSeen: { events: [{ type: 'pointerover' }] }, realDisarm: null, pulse: still })[op] ?? {
        ok: true,
      },
    screenPoint: async () => ({ x: 10, y: 20, inDoc: {} }),
    stillThere: async () => ({ ok: true }),
  }
  const sent = []
  useHost(async (op, { action }) => {
    assert.equal(op, 'pointer')
    sent.push(action)
    return action === 'hover' ? { ok: true } : { ok: false, code: 'NOT_SENT', error: action + ' failed' }
  })
  const { commands } = createActions(browser, pages, { downloads })
  await assert.rejects(commands.click({ ref: 'e1', real: true }, { going: following(pages) }), {
    code: 'NOT_SENT',
    message: /press failed.*unhover failed/,
  })
  assert.deepEqual(sent, ['hover', 'press', 'unhover'])
  useHost(null)
})

// As a tab is first shown, the browser may put a bar of its own over its page, which knows
// where it is by its second frame. In a minimized window it gets none.
for (const [what, drawn, ...did] of [
  ['once it is drawn', Promise.resolve(), 'hover 40', 'hover 70', 'press 70', 'unhover'],
  ['though it is never drawn', new Promise(() => {}), 'hover 0', 'hover 70', 'press 70', 'unhover'],
])
  test(`a real click in a tab brought forward is aimed ${what}, and again if its page moves`, async () => {
    state.tabs = [
      { id: 8, windowId: 1, active: true },
      { id: 9, windowId: 1, active: false },
    ]
    browser.windows.update = async () => {}
    browser.windows.get = async () => ({ state: 'normal' })
    browser.tabs.warmup = async () => {}
    browser.tabs.update = async (tabId) => {
      for (const tab of state.tabs) tab.active = tab.id === tabId
      browser.tabs.onActivated.fire({ tabId, windowId: 1 })
    }
    browser.webNavigation = {
      onHistoryStateUpdated: event(),
      onReferenceFragmentUpdated: event(),
    }
    let y = 0
    const sent = []
    const pages = {
      targetOf: async () => ({ b: { tabId: 9, localId: 1 }, rec: { tabId: 9 }, recs: [{ tabId: 9 }] }),
      async ask(_, op) {
        if (op === 'pulse') return still
        if (op === 'drawn') return drawn.then(() => (y = 40))
        if (op !== 'realSeen' && op !== 'realDisarm') return { ok: true }
        const moved = y < 70
        y = 70
        return { events: [{ type: 'pointerover' }, { type: 'pointerdown' }, { type: 'click' }], moved }
      },
      screenPoint: async () => ({ x: 10, y, inDoc: {} }),
      stillThere: async () => ({ ok: true }),
    }
    useHost(async (op, { action, y }) => {
      if (op === 'pointer') sent.push(y === undefined ? action : `${action} ${y}`)
      return { ok: true, dialogs: [] }
    })
    const userOn = async () => 'is on this tab now'
    const { commands } = createActions(browser, pages, { userOn, downloads })
    const res = await commands.click({ ref: 'e1', real: true }, { activate: true, going: following(pages) })
    assert.deepEqual(sent, did)
    assert.deepEqual(res.received, ['pointerdown', 'click'])
    useHost(null)
  })

test('a real double click that opens and selects a child tab on the first press does not claim mayHaveReached', async () => {
  state.tabs = [{ id: 9, windowId: 1, active: true, url: 'https://a.test/', title: 'A' }]
  browser.windows.update = async () => {}
  browser.windows.get = async () => ({ state: 'normal' })
  browser.windows.onCreated = event()
  browser.tabs.warmup = async () => {}
  browser.tabs.sendMessage = async () => {}
  browser.webNavigation = {
    onBeforeNavigate: event(),
    onHistoryStateUpdated: event(),
    onReferenceFragmentUpdated: event(),
  }
  let pressed = false
  const pages = {
    framesOf: async () => ({
      byId: new Map([[0, { frameId: 0, parentFrameId: -1, documentId: 'd1', url: 'https://a.test/' }]]),
    }),
    targetOf: async () => ({
      b: { tabId: 9, frameId: 0, documentId: 'd1', localId: 1 },
      rec: { tabId: 9 },
      recs: [{ tabId: 9 }],
    }),
    ask: async (_, op) => {
      if (op === 'realSeen' || op === 'realDisarm')
        return {
          events: pressed
            ? [
                { type: 'pointerover' },
                { type: 'pointerdown' },
                { type: 'mousedown', detail: 1 },
                { type: 'pointerup' },
                { type: 'mouseup' },
                { type: 'click' },
              ]
            : [{ type: 'pointerover' }],
          menuCancelled: null,
        }
      if (op === 'pulse') return still
      return { ok: true }
    },
    screenPoint: async () => ({ x: 10, y: 20, inDoc: {} }),
    stillThere: async () => ({ ok: true }),
  }
  useHost(async (op, { action }) => {
    if (op === 'dialogs') return { ok: true, dialogs: [] }
    assert.equal(op, 'pointer')
    if (action === 'pressButton') {
      pressed = true
      const child = {
        id: 10,
        windowId: 1,
        active: true,
        openerTabId: 9,
        url: 'https://b.test/',
        title: 'B',
      }
      state.tabs[0].active = false
      state.tabs.push(child)
      browser.tabs.onCreated.fire(child)
      browser.tabs.onActivated.fire({ tabId: 10, windowId: 1 })
    }
    return { ok: true }
  })
  const userOn = async () => 'is on tab 10 now, not this one'
  const { commands } = createActions(browser, pages, { userOn, downloads })
  const res = await commands.click({ ref: 'e1', real: true, count: 2 }, { going: following(pages) })
  assert.match(res.done, /The second pair wasn't sent: another tab of tab 9's window was selected$/)
  assert.equal(res.mayHaveReached, undefined)
  assert.deepEqual(res.observed.newTabs, [{ tabId: 10, url: 'https://b.test/', title: 'B' }])
  useHost(null)
})
