#!/usr/bin/env node
// Page dialogs and real keys, end to end, in a headed Zen of its own on an X
// display and D-Bus session of its own (see harness.mjs): the real MCP
// server, native host, dialog helper (host/desktop/atspi.py, through the session's
// accessibility service) and add-on. Every result is checked against the
// browser itself and the page's own record of what it got; nothing here
// reaches the user's display or session.
//   ZEN_BIN=/path/to/zen node test/desktop/run.mjs
import { execFileSync, spawn } from 'node:child_process'
import { PROTOCOL_VERSION as protocol } from '../../extension/protocol.js'
import fs from 'node:fs'
import { setup, sleep, until } from '../harness.mjs'
import { startSite } from '../fixtures/server.mjs'
import { realGestures } from './real-gestures.mjs'
import { realTyping } from './real-typing.mjs'

let failed = 0
const ok = (label, cond, detail = '') => {
  if (cond) console.log(`ok   ${label}`)
  else {
    failed++
    console.log(`FAIL ${label}\n     ${String(detail).slice(0, 2000).replaceAll('\n', '\n     ')}`)
  }
}
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const refOf = (text, role, name) =>
  text.match(new RegExp(`- ${role} "${esc(name)}"[^\\n]*?\\[ref=(e\\d+)\\]`))?.[1]
const code = (r) => /^([A-Z_]+): /.exec(r.text)?.[1]

const t = await setup({ desktop: true })
let site
const started = Date.now()
try {
  site = await startSite()
  await t.launch()
  console.log(`headed on ${t.xvfb.display} with Metacity`)
  let m = await t.mcp()

  // ---------- what the browser itself shows ----------
  // The BiDi context of the tab at this address (one tab only).
  const ctxOf = async (url) =>
    (await t.bidi.send('browsingContext.getTree', { maxDepth: 0 })).contexts
      .filter((c) => c.url === url)
      .map((c) => c.context)
  const one = async (url) => {
    const c = await ctxOf(url)
    if (c.length !== 1) throw new Error(`${c.length} tabs at ${url}`)
    return c[0]
  }
  const inPage = (ctx, expr) => t.evaluate(ctx, expr)
  const results = async (ctx) => JSON.parse(await inPage(ctx, 'JSON.stringify(window.results)'))
  // The dialogs the browser has open, by the address of their tab's page.
  const openDialogs = () =>
    t.chromeEval(`[...Services.wm.getEnumerator("navigator:browser")].flatMap((w) => [...w.gBrowser.tabs].map((tab) => {
      const panel = tab.linkedBrowser?.closest(".browserSidebarContainer");
      const n = panel ? [...panel.querySelectorAll(".dialogFrame")].filter((f) => /commonDialog/.test(f.contentDocument?.documentURI ?? "")).length : 0;
      return n ? tab.linkedBrowser.currentURI.spec : null;
    })).filter(Boolean)`)
  const allUrls = async () => (await t.windows()).flat()
  const dialogsUrl = (q) => site.url(`/pages/dialogs.html?${q}`)
  // A dialogs page in a new tab, with its snapshot's refs.
  async function dialogsTab(q, active = false) {
    const url = dialogsUrl(q)
    const r = await m.call('open_tab', { url, active })
    const tabId = r.json.tabId
    const s = (await m.call('snapshot', { tabId })).text
    return { url, tabId, ctx: await one(url), R: (name) => refOf(s, 'button', name), s }
  }

  // ---------- dialogs opened by a click, in the tab the user is on ----------
  let d = await dialogsTab('front', true)
  let r = await m.call('click', { ref: d.R('Ask confirm') })
  ok(
    'click: a confirm it opens comes back in its result (not an error), with what was done so far',
    !r.isError &&
      r.json.dialog?.kind === 'confirm' &&
      r.json.dialog.message === 'Delete it?' &&
      r.json.dialog.accept === 'OK' &&
      r.json.dialog.dismiss === 'Cancel' &&
      /pointerClick step was sent/.test(r.json.done) &&
      /handle_dialog/.test(r.json.next),
    r.text,
  )
  ok(
    '...the browser really shows it, and the page is still waiting for it',
    (await openDialogs()).includes(d.url) && JSON.stringify(await results(d.ctx)) === '[]',
    JSON.stringify(await openDialogs()),
  )
  r = await m.call('click', { ref: d.R('Show alert') })
  ok(
    'an action on a page waiting for a dialog does nothing, and says why, with the dialog',
    !r.isError &&
      /^nothing: the page is waiting for a dialog/.test(r.json.done) &&
      r.json.dialog?.message === 'Delete it?' &&
      (await openDialogs()).filter((u) => u === d.url).length === 1,
    r.text,
  )
  const confirmId = r.json?.dialog?.id
  r = await m.call('handle_dialog', { tabId: d.tabId, accept: false })
  ok(
    'handle_dialog false: presses Cancel and sees the dialog close',
    !r.isError &&
      r.json.done === 'pressed "Cancel" (dismiss)' &&
      r.json.dialogClosed === true &&
      r.json.dialog.id === confirmId,
    r.text,
  )
  ok(
    '...the page got false, and the browser shows no dialog',
    JSON.stringify(await results(d.ctx)) === '[["confirm",false]]' && !(await openDialogs()).includes(d.url),
    JSON.stringify(await openDialogs()),
  )
  r = await m.call('handle_dialog', { tabId: d.tabId, accept: true })
  ok(
    'handle_dialog with no dialog open says so',
    r.isError && code(r) === 'NO_DIALOG' && /shows no dialog/.test(r.text),
    r.text,
  )
  await m.call('click', { ref: d.R('Ask confirm') })
  r = await m.call('handle_dialog', { tabId: d.tabId, accept: true })
  ok(
    'handle_dialog true: presses OK, and the page got true',
    !r.isError &&
      r.json.done === 'pressed "OK" (accept)' &&
      r.json.dialogClosed &&
      JSON.stringify((await results(d.ctx)).at(-1)) === '["confirm",true]',
    r.text,
  )
  r = await m.call('click', { ref: d.R('Show alert') })
  ok(
    'an alert is reported',
    r.json?.dialog?.kind === 'alert' && r.json.dialog.message === 'Saved.' && r.json.dialog.accept === 'OK',
    r.text,
  )
  r = await m.call('handle_dialog', { tabId: d.tabId, accept: true })
  ok(
    '...and closed',
    r.json?.dialogClosed === true && JSON.stringify((await results(d.ctx)).at(-1)) === '["alert","closed"]',
    r.text,
  )

  // ---------- the page asked for with an action ----------
  r = await m.call('click', { ref: d.R('Ask confirm'), snapshot: 'diff' })
  ok(
    'click, asked for its page: the dialog it opens is reported, and that the page is not shown',
    r.json?.dialog?.message === 'Delete it?' &&
      /^a dialog is open/.test(r.json.snapshotSkipped) &&
      r.page === undefined,
    r.text,
  )
  r = await m.call('handle_dialog', { tabId: d.tabId, accept: true, snapshot: 'diff' })
  ok(
    'handle_dialog, asked for its page: that shows what the answer changed',
    r.json?.dialogClosed === true && /\+ .*- text: confirm: true/.test(r.page),
    r.text,
  )

  // ---------- prompt ----------
  r = await m.call('click', { ref: d.R('Ask prompt') })
  ok(
    'a prompt is reported with its text',
    r.json?.dialog?.kind === 'prompt' &&
      r.json.dialog.message === 'Your name?' &&
      r.json.dialog.value === 'nobody',
    r.text,
  )
  const typed = "Zoë O'Brien & co ✓"
  r = await m.call('handle_dialog', { tabId: d.tabId, accept: true, promptText: typed })
  ok(
    'promptText is typed, read back, and OK pressed: the page got exactly that text',
    !r.isError &&
      /after typing 18 characters into its field, which read back exactly that/.test(r.json.done) &&
      JSON.stringify((await results(d.ctx)).at(-1)) === JSON.stringify(['prompt', typed]),
    `${r.text}\n${JSON.stringify(await results(d.ctx))}`,
  )
  await m.call('click', { ref: d.R('Ask prompt') })
  r = await m.call('handle_dialog', { tabId: d.tabId, accept: true })
  ok(
    'a prompt accepted without text gives the page its default text',
    r.json?.dialogClosed && JSON.stringify((await results(d.ctx)).at(-1)) === '["prompt","nobody"]',
    r.text,
  )
  await m.call('click', { ref: d.R('Ask prompt') })
  r = await m.call('handle_dialog', { tabId: d.tabId, accept: false, promptText: 'not typed' })
  ok(
    "a prompt dismissed gives the page null, and promptText isn't typed",
    r.json?.dialogClosed &&
      /wasn't typed/.test(r.json.note) &&
      JSON.stringify((await results(d.ctx)).at(-1)) === '["prompt",null]',
    r.text,
  )
  await m.call('click', { ref: d.R('Ask confirm') })
  r = await m.call('handle_dialog', { tabId: d.tabId, accept: true, promptText: 'x' })
  ok(
    'promptText for a confirm is refused, and nothing is pressed',
    r.isError && code(r) === 'NO_FIELD' && (await openDialogs()).includes(d.url),
    r.text,
  )
  await m.call('handle_dialog', { tabId: d.tabId, accept: true })

  // ---------- a dialog in a frame ----------
  r = await m.call('snapshot', { tabId: d.tabId })
  r = await m.call('click', { ref: refOf(r.text, 'button', 'Confirm in frame') })
  ok(
    "a dialog a cross-site frame opens is the tab's, naming the frame's site",
    r.json?.dialog?.kind === 'confirm' &&
      r.json.dialog.message === 'From the frame' &&
      /localhost/.test(r.json.dialog.title),
    r.text,
  )
  r = await m.call('handle_dialog', { tabId: d.tabId, accept: true })
  ok(
    '...and answered: the frame got true',
    r.json?.dialogClosed && JSON.stringify((await results(d.ctx)).at(-1)) === '["frame",true]',
    `${r.text}\n${JSON.stringify(await results(d.ctx))}`,
  )

  // ---------- a dialog in a background tab ----------
  const userUrl = await t.selectedUrl()
  const bg = await dialogsTab('background')
  r = await m.call('click', { ref: bg.R('Ask confirm') })
  ok(
    "a background tab's dialog is reported, and the user's tab stays in front",
    r.json?.dialog?.kind === 'confirm' &&
      /isn't on|is on tab \d+ now, not this one/.test(r.json.user) &&
      (await t.selectedUrl()) === userUrl,
    r.text,
  )
  r = await m.call('handle_dialog', { tabId: bg.tabId, accept: true })
  ok(
    "...answered in the background: the page got true, the user's tab unchanged",
    r.json?.dialogClosed &&
      JSON.stringify(await results(bg.ctx)) === '[["confirm",true]]' &&
      (await t.selectedUrl()) === userUrl &&
      !r.json.broughtForward,
    r.text,
  )
  await m.call('click', { ref: bg.R('Ask prompt') })
  r = await m.call('handle_dialog', { tabId: bg.tabId, accept: true, promptText: 'From behind' })
  ok(
    "a background tab's prompt with text: the tab is brought forward to type it, and the page got the text",
    r.json?.dialogClosed &&
      /brought to the front/.test(r.json.broughtForward) &&
      JSON.stringify((await results(bg.ctx)).at(-1)) === '["prompt","From behind"]' &&
      (await t.selectedUrl()) === bg.url,
    r.text,
  )

  // With many tabs Firefox can omit DocURL from background tab panels.
  const selectedBefore = await t.selectedUrl()
  const extras = []
  for (let i = 0; i < 35; i++) {
    const tab = await m.call('open_tab', { url: site.url('/page?title=Extra-' + i) })
    if (!tab.json?.loaded) throw Error(tab.text)
    extras.push(tab.json.tabId)
  }
  const crowded = await dialogsTab('crowded')
  const windowUrls = (await t.windows()).find((urls) => urls.includes(crowded.url))
  if (
    windowUrls?.filter((url) => url.startsWith(site.url('/page?title=Extra-'))).length !== 35 ||
    (await t.selectedUrl()) !== selectedBefore
  )
    throw Error('Expected 35 extra tabs in the dialog window with the original tab still selected')
  r = await m.call('click', { ref: crowded.R('Ask confirm') })
  const candidate = r.json?.dialog ?? r.json?.dialogs?.find((d) => d.message === 'Delete it?')
  ok(
    '35+ background tabs: a blocked click reports the actual dialog with its id',
    !r.isError &&
      candidate?.id &&
      candidate.kind === 'confirm' &&
      candidate.message === 'Delete it?' &&
      !/no dialog is open/i.test(r.text) &&
      (await openDialogs()).includes(crowded.url) &&
      (await t.selectedUrl()) === selectedBefore,
    r.text,
  )
  const answered = await m.call('handle_dialog', {
    tabId: crowded.tabId,
    dialogId: candidate?.id,
    accept: true,
  })
  ok(
    '35+ background tabs: the listed id answers the confirm in place',
    answered.json?.dialogClosed &&
      answered.json.dialog.id === candidate?.id &&
      !(await openDialogs()).includes(crowded.url) &&
      JSON.stringify(await results(crowded.ctx)) === '[["confirm",true]]' &&
      (await t.selectedUrl()) === selectedBefore,
    answered.text,
  )
  for (const tabId of [...extras, crowded.tabId]) {
    const closed = await m.call('close_tab', { tabId })
    if (!closed.json?.gone) throw Error(closed.text)
  }

  // ---------- a dialog opened later, by a timer ----------
  const timed = await dialogsTab('timer=400')
  ok(
    "setup: the timer's confirm is open in the browser",
    await until(async () => (await openDialogs()).includes(timed.url), 5000),
    JSON.stringify(await openDialogs()),
  )
  let t0 = Date.now()
  r = await m.call('snapshot', { tabId: timed.tabId })
  const snapMs = Date.now() - t0
  ok(
    'snapshot of a tab whose page waits for a dialog (opened by a timer): answers at once with the dialog',
    r.isError &&
      code(r) === 'DIALOG_OPEN' &&
      /"message":"From a timer"/.test(r.text) &&
      /handle_dialog/.test(r.text) &&
      snapMs < 3000,
    `${snapMs} ms\n${r.text}`,
  )
  r = await m.call('screenshot', { tabId: timed.tabId })
  ok('...and so does screenshot', r.isError && code(r) === 'DIALOG_OPEN', r.text)
  r = await m.call('network_requests', { tabId: timed.tabId })
  ok(
    'network_requests answers while the page waits for its dialog, with what the page sent before it',
    !r.isError &&
      r.text
        .split('\n')
        .some((l) => / GET 200 main_frame text\/html /.test(l) && l.endsWith(` ${timed.url}`)),
    r.text,
  )
  ok(
    '...and the dialog is still open',
    (await openDialogs()).includes(timed.url),
    JSON.stringify(await openDialogs()),
  )
  r = await m.call('handle_dialog', { tabId: timed.tabId, accept: false })
  ok(
    '...answered, the page got false',
    r.json?.dialogClosed && JSON.stringify(await results(timed.ctx)) === '[["timer",false]]',
    r.text,
  )
  // A click whose page opens a dialog from a timer just after it, which takes about a
  // second in a background tab. The page goes on answering under the dialog, but its
  // timers stand still, so only the dialog can end the watch. The click itself asks for
  // that timer, or an observer that hears of what it changed.
  const soon = await dialogsTab('later', true)
  for (const [tab, where] of [
    [soon, 'the selected tab'],
    [timed, 'a background tab'],
  ])
    for (const [button, message, kind] of [
      ['Ask later', 'Later?', 'later'],
      ['Show, then ask', 'Shown?', 'shown'],
    ])
      for (const more of [{}, { snapshot: 'diff' }]) {
        t0 = Date.now()
        r = await m.call('click', { ref: tab.R(button), ...more })
        const ms = Date.now() - t0
        const answered = await m.call('handle_dialog', { tabId: tab.tabId, accept: true })
        ok(
          `a click whose page opens a dialog just after it, in ${where} (${button}): reported in the click's result${more.snapshot ? ', which leaves out the page' : ''}`,
          !r.isError &&
            r.json.dialog?.message === message &&
            r.json.observed &&
            !!r.json.snapshotSkipped === !!more.snapshot &&
            ms < 3000 &&
            answered.json?.dialogClosed &&
            JSON.stringify((await results(tab.ctx)).at(-1)) === `["${kind}",true]`,
          `${ms} ms\n${r.text}\n${answered.text}`,
        )
      }

  // One that the page opens later still is waited for only with the page.
  for (const [tab, where] of [
    [soon, 'the selected tab'],
    [timed, 'a background tab'],
  ]) {
    r = await m.call('click', { ref: tab.R('Save, then ask'), snapshot: 'diff' })
    const answered = await m.call('handle_dialog', { tabId: tab.tabId, accept: true })
    ok(
      `a click whose page opens a dialog once its server has answered, in ${where}: the result says how to answer it instead of showing the page`,
      !r.isError &&
        r.json.dialog?.message === 'Saved?' &&
        /call handle_dialog/.test(r.json.next) &&
        r.json.observed.domChanged === true &&
        /^a dialog is open/.test(r.json.snapshotSkipped) &&
        answered.json?.dialogClosed,
      `${r.text}\n${answered.text}`,
    )
  }
  const loading = await m.call('open_tab', { url: dialogsUrl('picture') })
  t0 = Date.now()
  r = await m.call('screenshot', { tabId: loading.json.tabId })
  ok(
    'screenshot of a page that is still loading, under a dialog: answers with that, not once it has loaded',
    code(r) === 'DIALOG_OPEN' && /"message":"Still loading"/.test(r.text) && Date.now() - t0 < 3000,
    `${Date.now() - t0} ms\n${loading.text}\n${r.text}`,
  )
  await m.call('handle_dialog', { tabId: loading.json.tabId, accept: true })
  await m.call('close_tab', { tabId: loading.json.tabId })

  // ---------- a navigation that only changes the fragment ----------
  const hashTab = await dialogsTab('hashalert', true)
  // The handler runs a moment after the address changed: its alert is in
  // navigate's result, or the next command on the tab reports it.
  for (const to of ['#one', '#two']) {
    r = await m.call('navigate', { tabId: hashTab.tabId, url: `${hashTab.url}${to}` })
    let next = null
    if (!r.isError && !r.json.dialog) {
      next = await until(async () => {
        const s = await m.call('snapshot', { tabId: hashTab.tabId })
        return s.isError && s
      }, 5000)
    }
    const reported =
      r.json?.dialog?.message === 'The fragment changed' ||
      (next && code(next) === 'DIALOG_OPEN' && /"message":"The fragment changed"/.test(next.text))
    ok(
      `navigate to the same address with another fragment (${to}): its hashchange handler's alert is reported, in its result or by the next command`,
      !r.isError && r.json.url === `${hashTab.url}${to}` && reported,
      `${r.text}\n${next?.text ?? ''}`,
    )
    await m.call('handle_dialog', { tabId: hashTab.tabId, accept: true })
  }

  // ---------- evaluate ----------
  await t.allowUserScripts()
  r = await m.call('evaluate', {
    tabId: timed.tabId,
    expression: "window.results.push(['eval', confirm('From evaluate')]); 'done'",
  })
  ok(
    'evaluate: code that opens a dialog comes back with it',
    !r.isError && r.json.dialog?.message === 'From evaluate' && /value isn't known yet/.test(r.json.done),
    r.text,
  )
  await m.call('handle_dialog', { tabId: timed.tabId, accept: true })
  ok(
    '...answered: the code went on with true',
    JSON.stringify((await results(timed.ctx)).at(-1)) === '["eval",true]',
    JSON.stringify(await results(timed.ctx)),
  )

  // ---------- a tab never read, under a dialog ----------
  const unread = site.url('/pages/dialogs.html?unread')
  const uctx = await t.open(unread)
  await inPage(uctx, "setTimeout(() => note('unread', confirm('Never read')), 0), true")
  await until(async () => (await openDialogs()).includes(unread), 5000)
  const utab = Number(
    /^(\d+) /m.exec(
      (await m.call('list_tabs', { query: '?unread' })).text.split('\n').slice(3).join('\n'),
    )?.[1],
  )
  r = await m.call('snapshot', { tabId: utab })
  ok(
    'the first snapshot of a tab never read before, under a dialog, is refused with the dialog',
    r.isError && code(r) === 'DIALOG_OPEN' && /"message":"Never read"/.test(r.text),
    r.text,
  )
  await m.call('handle_dialog', { tabId: utab, accept: true })

  // ---------- two tabs at one address: a dialog that fits both ----------
  // A's dialog fits B as well (same address, both in the background), so it
  // can't be tied to either: it is listed, and nothing is done on a guess.
  const twinUrl = dialogsUrl('twin')
  const a = await dialogsTab('twin')
  const b = { tabId: (await m.call('open_tab', { url: twinUrl })).json.tabId }
  await m.call('evaluate', { tabId: a.tabId, expression: "window.who = 'a'" })
  const [aCtx, bCtx] = await (async () => {
    const both = await ctxOf(twinUrl)
    const first = await inPage(both[0], 'window.who ?? null')
    return first === 'a' ? both : [both[1], both[0]]
  })()
  const ra = await m.call('click', { ref: a.R('Ask confirm') })
  const twinId = ra.json?.dialogs?.[0]?.id
  ok(
    'a click that opens a dialog which fits another tab too: the result lists it as one that may be over the tab',
    !ra.isError &&
      !ra.json.dialog &&
      ra.json.dialogs?.length === 1 &&
      /may be over/.test(ra.json.next) &&
      /pointerClick step was sent/.test(ra.json.done),
    ra.text,
  )
  // B is busy running a script, A's page waits for its confirm.
  await inPage(
    bCtx,
    'setTimeout(() => { const end = Date.now() + 4000; while (Date.now() < end); }, 0), true',
  )
  r = await m.call('handle_dialog', { tabId: b.tabId, accept: true })
  ok(
    'handle_dialog for the busy twin presses nothing: it lists the dialog that may be over it',
    r.isError &&
      code(r) === 'WHICH_DIALOG' &&
      r.text.includes(`"id":"${twinId}"`) &&
      JSON.stringify(await results(aCtx)) === '[]' &&
      (await openDialogs()).includes(twinUrl),
    r.text,
  )
  r = await m.call('snapshot', { tabId: a.tabId })
  ok(
    'a snapshot of a tab a dialog may be over goes ahead, and says so in its header',
    !r.isError &&
      /\nDialogs that may be over this tab \(/.test(r.text) &&
      r.text.includes(`"id":"${twinId}"`) &&
      /button "Ask confirm"/.test(r.text),
    r.text.slice(0, 1200),
  )
  r = await m.call('click', { ref: a.R('Show alert') })
  ok(
    'an action on it does nothing, and lists the dialog',
    !r.isError &&
      /^nothing: a dialog that may be over this tab is open/.test(r.json.done) &&
      r.json.dialogs?.[0]?.id === twinId &&
      (await openDialogs()).filter((u) => u === twinUrl).length === 1,
    r.text,
  )
  r = await m.call('handle_dialog', { tabId: b.tabId, accept: true, dialogId: twinId })
  ok(
    '...dialogId answers the one picked',
    r.json?.dialogClosed && JSON.stringify(await results(aCtx)) === '[["confirm",true]]',
    `${r.text}\n${JSON.stringify(await results(aCtx))}`,
  )

  // ---------- a dialog in a window the add-on isn't let into ----------
  // The add-on isn't allowed in private windows here: a private tab's
  // dialog at a public tab's address may be over the public tab, never
  // certainly.
  const pub = await dialogsTab('private-twin', true)
  await t.openWindow(pub.url, { private: true })
  const privCtx = await until(async () => (await ctxOf(pub.url)).find((c) => c !== pub.ctx), 10_000)
  await until(async () => (await inPage(privCtx, 'document.readyState')) === 'complete', 10_000)
  await inPage(privCtx, "setTimeout(() => note('private', confirm('In private')), 0), true")
  ok(
    'setup: a confirm is open in the private window',
    await until(async () => (await openDialogs()).includes(pub.url), 5000),
  )
  r = await m.call('snapshot', { tabId: pub.tabId })
  ok(
    "the public tab's snapshot doesn't take the private window's dialog for its own: it may be over it",
    !r.isError && /\nDialogs that may be over this tab \(/.test(r.text) && /In private/.test(r.text),
    r.text.slice(0, 900),
  )
  r = await m.call('handle_dialog', { tabId: pub.tabId, accept: true })
  ok(
    '...and handle_dialog presses nothing without dialogId',
    r.isError &&
      code(r) === 'WHICH_DIALOG' &&
      JSON.stringify(await results(privCtx)) === '[]' &&
      JSON.stringify(await results(pub.ctx)) === '[]',
    r.text,
  )
  await t.bidi.send('browsingContext.handleUserPrompt', { context: privCtx, accept: false })
  await t.bidi.send('browsingContext.close', { context: privCtx, promptUnload: false })

  // ---------- the print dialog ----------
  const printing = await dialogsTab('print', true)
  const printOpen = () =>
    t.chromeEval(
      `[...Services.wm.getEnumerator("navigator:browser")].some((w) => [...w.document.querySelectorAll(".printSettingsBrowser")].some((f) => /print\\.html/.test(f.contentDocument?.documentURI ?? "")))`,
    )
  await inPage(printing.ctx, 'setTimeout(() => print(), 0), true')
  ok('setup: the print dialog is open', await until(printOpen, 10_000))
  r = await m.call('snapshot', { tabId: printing.tabId })
  ok(
    'the print dialog is seen: a snapshot is refused with it',
    r.isError &&
      code(r) === 'DIALOG_OPEN' &&
      /"kind":"print"/.test(r.text) &&
      /"dismiss":"Cancel"/.test(r.text),
    r.text,
  )
  r = await m.call('handle_dialog', { tabId: printing.tabId, accept: false })
  ok(
    '...and dismissed with its Cancel',
    r.json?.dialogClosed &&
      r.json.dialog.kind === 'print' &&
      r.json.done === 'pressed "Cancel" (dismiss)' &&
      (await until(async () => !(await printOpen()), 5000)),
    r.text,
  )

  // ---------- "leave page?" ----------
  // Firefox asks only on a page the user has interacted with: a real key
  // (other than Escape) gives that.
  const leave = await dialogsTab('leave')
  await m.call('click', { ref: leave.R('Arm leave check') })
  await m.call('press_key', { tabId: leave.tabId, key: 'x' })
  r = await m.call('navigate', { tabId: leave.tabId, url: site.url('/page?title=Next') })
  ok(
    'navigate: a page that asks before leaving is reported with its dialog, at once',
    !r.isError && r.json.dialog?.kind === 'beforeunload' && r.json.dialog.accept && r.json.dialog.dismiss,
    r.text,
  )
  r = await m.call('handle_dialog', { tabId: leave.tabId, accept: false })
  ok(
    '...dismissed: the tab stays on its page',
    r.json?.dialogClosed &&
      (await allUrls()).includes(leave.url) &&
      !(await allUrls()).includes(site.url('/page?title=Next')),
    r.text,
  )
  r = await m.call('navigate', { tabId: leave.tabId, url: site.url('/page?title=Next') })
  r = await m.call('handle_dialog', { tabId: leave.tabId, accept: true })
  ok(
    '...accepted: the tab leaves for the new page',
    r.json?.dialogClosed &&
      (await until(async () => (await allUrls()).includes(site.url('/page?title=Next')), 10_000)) &&
      !(await allUrls()).includes(leave.url),
    r.text,
  )
  const closing = await dialogsTab('closing')
  await m.call('click', { ref: closing.R('Arm leave check') })
  await m.call('press_key', { tabId: closing.tabId, key: 'x' })
  r = await m.call('close_tab', { tabId: closing.tabId })
  ok(
    'close_tab: a page that asks before leaving stays open, with its dialog in the result',
    !r.isError &&
      r.json.gone === false &&
      r.json.dialog?.kind === 'beforeunload' &&
      (await allUrls()).includes(closing.url),
    r.text,
  )
  r = await m.call('handle_dialog', { tabId: closing.tabId, accept: true })
  ok(
    '...accepted: the tab is closed',
    r.json?.dialogClosed && (await until(async () => !(await allUrls()).includes(closing.url), 10_000)),
    r.text,
  )

  // ---------- the browser's own sign-in prompt ----------
  const signIn = await dialogsTab('signin', true)
  r = await m.call('navigate', { tabId: signIn.tabId, url: site.url('/auth') })
  ok(
    "navigate to a page that asks for HTTP sign-in: the browser's prompt is reported",
    !r.isError && r.json.dialog?.kind === 'auth',
    r.text,
  )
  r = await m.call('handle_dialog', { tabId: signIn.tabId, accept: false })
  ok(
    "...dismissed with Cancel: the page is the server's refusal",
    r.json?.dialogClosed &&
      (await until(
        async () => (await m.call('list_tabs', { query: 'Not signed in' })).text.includes(`${signIn.tabId} `),
        10_000,
      )),
    r.text,
  )

  // ---------- the helper hanging or dying mid-request ----------
  // The helper: the child of the host, which is the child of this Zen.
  const childOf = (pid, pattern) =>
    execFileSync('ps', ['-o', 'pid=,args=', '--ppid', String(pid)], {
      env: { PATH: process.env.PATH },
      encoding: 'utf8',
    })
      .split('\n')
      .map((l) => l.trim().match(/^(\d+) (.*)$/))
      .filter((x) => x && pattern.test(x[2]))
      .map((x) => Number(x[1]))
  const helperPid = () =>
    childOf(childOf(t.proc.pid, /host\/host\.mjs/)[0], /host\/desktop\/helper\.py --role atspi/)[0]
  // Bytes waiting unread on a process's stdin (a socket: what ss shows as its Recv-Q).
  const pending = (pid) => {
    const inode = /socket:\[(\d+)\]/.exec(fs.readlinkSync(`/proc/${pid}/fd/0`))?.[1]
    const row = execFileSync('ss', ['-xanH'], { env: { PATH: process.env.PATH }, encoding: 'utf8' })
      .split('\n')
      .map((l) => l.trim().split(/\s+/))
      .find((c) => c[5] === inode)
    return Number(row?.[2] ?? 0)
  }
  const stuck = await dialogsTab('stuck')
  await m.call('click', { ref: stuck.R('Ask confirm') })
  const x11Pid = () =>
    childOf(childOf(t.proc.pid, /host\/host\.mjs/)[0], /host\/desktop\/helper\.py --role x11/)[0]
  const originalX11 = x11Pid()
  let hp = helperPid()
  process.kill(hp, 'SIGSTOP')
  t0 = Date.now()
  r = await m.call('handle_dialog', { tabId: stuck.tabId, accept: true })
  ok(
    "a helper that hangs: handle_dialog says plainly that the dialogs can't be read, and why",
    r.isError &&
      code(r) === 'NO_ACCESSIBILITY' &&
      /can't be read here/.test(r.text) &&
      /didn't answer within 6 s/.test(r.text) &&
      Date.now() - t0 < 15_000 &&
      (await openDialogs()).includes(stuck.url),
    `${Date.now() - t0} ms\n${r.text}`,
  )
  ok(
    '...and the host stopped it',
    await until(
      () =>
        !fs.existsSync(`/proc/${hp}`) ||
        /^Z/.test(fs.readFileSync(`/proc/${hp}/stat`, 'utf8').split(') ')[1]),
      5000,
    ),
  )
  r = await m.call('handle_dialog', { tabId: stuck.tabId, accept: false })
  ok(
    '...the next call starts a new helper and works',
    r.json?.dialogClosed && JSON.stringify(await results(stuck.ctx)) === '[["confirm",false]]',
    r.text,
  )
  await m.call('click', { ref: stuck.R('Ask confirm') })
  ok('AT-SPI timeout leaves the same X11 helper running', originalX11 > 0 && x11Pid() === originalX11)
  hp = helperPid()
  process.kill(hp, 'SIGSTOP')
  const call = m.call('handle_dialog', { tabId: stuck.tabId, accept: true })
  ok('setup: the request reached the stopped helper', await until(() => pending(hp) > 0, 10_000))
  process.kill(hp, 'SIGKILL')
  r = await call
  ok(
    'a helper that dies mid-request: the call says so plainly',
    r.isError &&
      code(r) === 'NO_ACCESSIBILITY' &&
      /the dialog helper stopped \(SIGKILL\) before it answered/.test(r.text) &&
      (await openDialogs()).includes(stuck.url),
    r.text,
  )
  r = await m.call('handle_dialog', { tabId: stuck.tabId, accept: true })
  ok(
    '...and the next call works',
    r.json?.dialogClosed && JSON.stringify((await results(stuck.ctx)).at(-1)) === '["confirm",true]',
    r.text,
  )
  // A helper finds the browser through the session's accessibility registry, and
  // asks only the browser from then on. While the dialogs can't be listed, the
  // check around commands leaves them for a while: with the registry stopped and
  // a new helper, one command waits for that, the next doesn't.
  // (The registry detaches from the session that starts it: it is told by its
  // environment, which names this test's session bus or runtime folder.)
  const ours = (pid) => {
    try {
      const env = fs.readFileSync(`/proc/${pid}/environ`, 'utf8')
      return env.includes(t.bus.address) || env.includes(t.dirs.runtime)
    } catch {
      return false
    }
  }
  const registries = execFileSync('ps', ['-eo', 'pid=,comm='], {
    env: { PATH: process.env.PATH },
    encoding: 'utf8',
  })
    .split('\n')
    .map((l) => l.trim().split(/\s+/))
    .filter((x) => /^at-spi2-registr/.test(x[1] ?? ''))
    .map((x) => Number(x[0]))
  const registry = registries.filter(ours).length === 1 ? registries.find(ours) : null
  ok("setup: the test session's accessibility registry", Number.isInteger(registry) && registry > 0)
  if (!registry) throw Error('No unique registry in the test session')
  process.kill(registry, 'SIGSTOP')
  try {
    r = await m.call('handle_dialog', { tabId: stuck.tabId, accept: true })
    ok('a helper that has found the browser needs no registry', code(r) === 'NO_DIALOG', r.text)
    hp = helperPid()
    process.kill(hp, 'SIGKILL')
    ok('setup: that helper is gone', await until(() => !fs.existsSync(`/proc/${hp}`), 5000))
    t0 = Date.now()
    r = await m.call('snapshot', { tabId: stuck.tabId })
    const firstMs = Date.now() - t0
    t0 = Date.now()
    const again = await m.call('snapshot', { tabId: stuck.tabId })
    const secondMs = Date.now() - t0
    ok(
      'a hung accessibility service costs one command its wait, not every one',
      !r.isError &&
        !again.isError &&
        firstMs >= 1500 &&
        firstMs < 10000 &&
        secondMs < 2000 &&
        /Dialogs can't be read/.test(r.text) &&
        /Dialogs can't be read/.test(again.text),
      `${firstMs} ms, then ${secondMs} ms`,
    )
    r = await m.call('handle_dialog', { tabId: stuck.tabId, accept: true })
    ok(
      "...meanwhile handle_dialog asks afresh, and says the dialogs can't be read, and why",
      r.isError &&
        code(r) === 'NO_ACCESSIBILITY' &&
        /didn't answer within 6 s|accessibility service|timed out/i.test(r.text),
      r.text,
    )
  } finally {
    process.kill(registry, 'SIGCONT')
  }
  r = await m.call('handle_dialog', { tabId: stuck.tabId, accept: true })
  ok('...and once it answers again, so does handle_dialog', r.isError && code(r) === 'NO_DIALOG', r.text)
  // After one helper time-out on a healthy session, results that couldn't
  // check for dialogs say so, also over a page with a dialog open.
  hp = helperPid()
  process.kill(hp, 'SIGSTOP')
  r = await m.call('snapshot', { tabId: stuck.tabId })
  const UNCHECKED =
    /Dialogs can't be read just now \(.*didn't answer within 6 s.*\), so one over this page wouldn't have been seen; handle_dialog asks afresh\./
  ok(
    'a snapshot whose dialog check timed out says so',
    !r.isError && UNCHECKED.test(r.text),
    r.text.slice(0, 900),
  )
  await inPage(stuck.ctx, "setTimeout(() => note('paused', confirm('While paused')), 0), true")
  await until(async () => (await openDialogs()).includes(stuck.url), 5000)
  r = await m.call('snapshot', { tabId: stuck.tabId })
  ok(
    "...a snapshot of a page under a dialog, while the check is paused, says dialogs weren't read",
    !r.isError && UNCHECKED.test(r.text),
    r.text.slice(0, 900),
  )
  r = await m.call('evaluate', { tabId: stuck.tabId, expression: 'document.title' })
  ok('...and so does an action', !r.isError && UNCHECKED.test(r.json.dialogCheck ?? ''), r.text)
  r = await m.call('handle_dialog', { tabId: stuck.tabId, accept: false })
  ok(
    '...while handle_dialog asks afresh and answers it',
    r.json?.dialogClosed && JSON.stringify((await results(stuck.ctx)).at(-1)) === '["paused",false]',
    r.text,
  )

  // ---------- real keys ----------
  const keysUrl = (q) => site.url(`/pages/keys.html?${q}`)
  const keys = (ctx) => inPage(ctx, 'JSON.stringify(window.keys)').then(JSON.parse)
  const value = (ctx, id) => inPage(ctx, `document.getElementById(${JSON.stringify(id)}).value`)
  async function keysTab(q, active = false, url = keysUrl(q)) {
    const tabId = (await m.call('open_tab', { url, active })).json.tabId
    const s = (await m.call('snapshot', { tabId })).text
    return { tabId, url, s, ctx: await one(url), field: (name) => refOf(s, 'textbox', name) }
  }
  // A tab that starts in the background: brought forward, then Enter submits its form.
  const userBefore = await t.selectedUrl()
  let k = await keysTab('enter')
  await m.call('type', { ref: k.field('Query'), text: 'hello keys' })
  ok(
    'setup: the keys tab is in the background',
    (await t.selectedUrl()) === userBefore && userBefore !== k.url,
  )
  r = await m.call('press_key', { tabId: k.tabId, key: 'Enter' })
  const receipt = site.receipts.at(-1)
  ok(
    'press_key Enter, in a tab that started in the background: brought forward, and the form was submitted (the server got it)',
    !r.isError &&
      /selected tab of its window/.test(r.json.broughtForward) &&
      receipt?.query === '?q=hello+keys' &&
      r.json.observed?.navigated === true &&
      r.json.title === 'Received',
    `${r.text}\n${JSON.stringify(site.receipts)}`,
  )
  ok(
    '...the tab is now the one in front',
    (await t.selectedUrl()) === site.url('/receipt?q=hello+keys'),
    await t.selectedUrl(),
  )
  k = await keysTab('focus', true)
  await m.call('type', { ref: k.field('Query'), text: 'abc' })
  r = await m.call('press_key', { tabId: k.tabId, key: 'Tab' })
  ok(
    'press_key Tab moves the focus, as a trusted key',
    !r.isError &&
      (await inPage(k.ctx, 'document.activeElement.id')) === 'go' &&
      JSON.stringify((await keys(k.ctx)).at(-1)) === '["Tab",true,"q"]',
    `${r.text}\n${JSON.stringify(await keys(k.ctx))}`,
  )
  r = await m.call('press_key', { tabId: k.tabId, key: 'Shift+Tab' })
  ok(
    'press_key Shift+Tab moves it back',
    !r.isError && (await inPage(k.ctx, 'document.activeElement.id')) === 'q',
    r.text,
  )
  await m.call('type', { ref: k.field('Notes'), text: 'abc' })
  r = await m.call('press_key', { tabId: k.tabId, key: 'x' })
  ok(
    'press_key with a character types it into the focused field',
    !r.isError && (await value(k.ctx, 'notes')) === 'abcx',
    `${r.text}\n${await value(k.ctx, 'notes')}`,
  )
  await m.call('press_key', { tabId: k.tabId, key: 'Control+A' })
  r = await m.call('press_key', { tabId: k.tabId, key: 'y', snapshot: 'diff' })
  ok(
    'press_key Control+A, then a character: the text is replaced',
    !r.isError && (await value(k.ctx, 'notes')) === 'y',
    `${r.text}\n${await value(k.ctx, 'notes')}`,
  )
  ok(
    '...and its page, asked for with it, shows that',
    /\+ .*- textbox "Notes" \[ref=e\d+\] value="y" \(focused\)/.test(r.page),
    r.text,
  )

  // The address bar has the keyboard focus: the page is given it (F6) and
  // gets the key. Dialogs left open in background tabs are in F6's cycle too.
  const leftOpen = await dialogsTab('left-open')
  await m.call('click', { ref: leftOpen.R('Ask confirm') })
  const leftOpen2 = await dialogsTab('left-open-2')
  await m.call('click', { ref: leftOpen2.R('Ask confirm') })
  await t.chromeEval(
    `(() => { const w = Services.wm.getMostRecentWindow("navigator:browser"); w.gURLBar.focus(); return true; })()`,
  )
  ok(
    'setup: the address bar has the focus, not the page',
    (await t.chromeEval(`Services.focus.focusedElement?.id ?? ""`)) === 'urlbar-input' &&
      (await inPage(k.ctx, 'document.hasFocus()')) === false,
  )
  r = await m.call('press_key', { tabId: k.tabId, key: 'z' })
  ok(
    'the address bar holding the focus: F6 gives it to the page, and only the page gets the key',
    !r.isError &&
      /F6 was pressed first/.test(r.json.focus) &&
      (await value(k.ctx, 'notes')) === 'yz' &&
      !(await t.chromeEval(`Services.wm.getMostRecentWindow("navigator:browser").gURLBar.value`)).includes(
        'z',
      ) &&
      JSON.stringify(await results(leftOpen.ctx)) === '[]' &&
      JSON.stringify(await results(leftOpen2.ctx)) === '[]',
    `notes: ${await value(k.ctx, 'notes')}, focus: ${await inPage(k.ctx, 'document.activeElement.id')}, keys: ${JSON.stringify((await keys(k.ctx)).slice(-3))}\n${r.text}`,
  )
  await m.call('handle_dialog', { tabId: leftOpen.tabId, accept: false })
  await m.call('handle_dialog', { tabId: leftOpen2.tabId, accept: false })

  // A bad key name: refused before anything is brought forward.
  const front = await t.selectedUrl()
  const other = await keysTab('other')
  r = await m.call('press_key', { tabId: other.tabId, key: 'Hyper+x' })
  ok(
    'a bad key name is refused, and nothing is brought forward',
    r.isError && code(r) === 'BAD_KEY' && (await t.selectedUrl()) === front,
    r.text,
  )

  // --no-activate: a background tab is refused; the tab in front works.
  const still = await t.mcp(['--no-activate'])
  await m.call('type', { ref: other.field('Notes'), text: '' })
  r = await still.call('press_key', { tabId: other.tabId, key: 'q' })
  ok(
    '--no-activate: a key for a background tab is refused, nothing typed, nothing brought forward',
    r.isError &&
      code(r) === 'NOT_IN_FRONT' &&
      /--no-activate/.test(r.text) &&
      (await t.selectedUrl()) === front &&
      (await keys(other.ctx)).length === 0,
    r.text,
  )
  r = await still.call('press_key', { tabId: k.tabId, key: 'w' })
  ok(
    '--no-activate: the tab in front gets its key',
    !r.isError && !r.json.broughtForward && (await value(k.ctx, 'notes')) === 'yzw',
    `${r.text}\n${await value(k.ctx, 'notes')}`,
  )
  still.close()

  // Two windows showing pages with the same title: the key goes to the tab's window only.
  const w1 = await keysTab('w1')
  await m.call('type', { ref: w1.field('Notes'), text: '' })
  await t.openWindow(keysUrl('w2'))
  const w2ctx = await until(async () => (await ctxOf(keysUrl('w2')))[0], 10_000)
  await until(async () => (await inPage(w2ctx, 'document.readyState')) === 'complete', 10_000)
  await inPage(w2ctx, "document.getElementById('notes').focus(), true")
  ok(
    'setup: the second window is the one in front',
    (await t.selectedUrl()) === keysUrl('w2'),
    await t.selectedUrl(),
  )
  r = await m.call('press_key', { tabId: w1.tabId, key: 'm' })
  ok(
    "two windows: the key reaches the tab's own window (brought to the front) and no other",
    !r.isError &&
      /window was brought to the front/.test(r.json.broughtForward) &&
      (await value(w1.ctx, 'notes')) === 'm' &&
      (await keys(w2ctx)).length === 0 &&
      (await t.selectedUrl()) === keysUrl('w1'),
    `${r.text}\n${JSON.stringify(await keys(w2ctx))}`,
  )
  const w2tab = Number(
    /^(\d+) /m.exec(
      (await m.call('list_tabs', { query: keysUrl('w2') })).text.split('\n').slice(3).join('\n'),
    )?.[1],
  )
  r = await m.call('press_key', { tabId: w2tab, key: 'n' })
  ok(
    "...and a key for the other window's tab reaches that window only",
    !r.isError &&
      (await value(w2ctx, 'notes')) === 'n' &&
      (await value(w1.ctx, 'notes')) === 'm' &&
      (await t.selectedUrl()) === keysUrl('w2'),
    `${r.text}\n${await value(w1.ctx, 'notes')}`,
  )
  r = await m.call('press_key', { tabId: w1.tabId, key: 'o' })
  ok(
    '...and back again',
    !r.isError && (await value(w1.ctx, 'notes')) === 'mo' && (await value(w2ctx, 'notes')) === 'n',
    r.text,
  )

  // ---------- around the key: the tab must stay in front ----------
  // The test's xdotool holds one call, and the test changes the browser then.
  // The browser window holding a tab, as the user would use it.
  const inWindowOf = (tabId, body) =>
    t.onTab(
      tabId,
      `for (const w of Services.wm.getEnumerator("navigator:browser")) if ([...w.gBrowser.tabs].includes(tab)) { ${body} } return true;`,
    )
  const select = (tabId) => inWindowOf(tabId, 'w.gBrowser.selectedTab = tab;')
  const kA = await keysTab('hold-a', true)
  const kB = await keysTab('hold-b')
  await m.call('type', { ref: kA.field('Notes'), text: '' })
  await m.call('type', { ref: kB.field('Notes'), text: 'KEEP' })
  const noKey = async (ctx, k) => !(await keys(ctx)).some((x) => x[0] === k)
  t.hold('getwindowfocus')
  let held = m.call('press_key', { tabId: kA.tabId, key: 'r' })
  ok('setup: held while the tab is brought to the front', await t.held())
  await select(kB.tabId)
  t.release()
  r = await held
  ok(
    'another tab selected before the key is sent: nothing is sent',
    r.isError &&
      code(r) === 'TAB_CHANGED' &&
      (await noKey(kA.ctx, 'r')) &&
      (await noKey(kB.ctx, 'r')) &&
      (await value(kB.ctx, 'notes')) === 'KEEP',
    r.text,
  )
  t.hold(' r ')
  held = m.call('press_key', { tabId: kA.tabId, key: 'r' })
  ok('setup: held as the key is sent', await t.held())
  await select(kB.tabId)
  t.release()
  r = await held
  ok(
    "another tab selected while the key is sent: the result doesn't say the tab got it, and names the tab selected then",
    !r.isError &&
      !/^pressed/.test(r.json.done) &&
      /may have reached it instead/.test(r.json.done) &&
      r.json.mayHaveReached === kB.tabId &&
      (await noKey(kA.ctx, 'r')),
    r.text,
  )
  t.hold(' s ')
  held = m.call('press_key', { tabId: kA.tabId, key: 's' })
  ok('setup: held as the key is sent (2)', await t.held())
  await inWindowOf(kA.tabId, 'w.gBrowser.removeTab(tab);')
  t.release()
  r = await held
  ok(
    'the tab closed while the key is sent: the result says so, and names the tab selected then',
    !r.isError &&
      /tab \d+ was closed/.test(r.json.done) &&
      Number.isInteger(r.json.mayHaveReached) &&
      r.json.mayHaveReached !== kA.tabId &&
      r.json.closed === true,
    r.text,
  )
  const pq = await dialogsTab('hold-prompt', true)
  await m.call('click', { ref: pq.R('Ask prompt') })
  const kept = await value(kB.ctx, 'notes')
  t.hold('ctrl+a')
  held = m.call('handle_dialog', { tabId: pq.tabId, accept: true, promptText: 'typed' })
  ok("setup: held as the prompt's text is selected", await t.held())
  await select(kB.tabId)
  t.release()
  r = await held
  ok(
    "another tab selected while a prompt's text is being typed: nothing is typed or pressed, the other tab's field keeps its text",
    r.isError &&
      code(r) === 'TAB_CHANGED' &&
      (await value(kB.ctx, 'notes')) === kept &&
      (await noKey(kB.ctx, 't')) &&
      JSON.stringify(await results(pq.ctx)) === '[]' &&
      (await openDialogs()).includes(pq.url),
    r.text,
  )
  await m.call('handle_dialog', { tabId: pq.tabId, accept: false })
  const pc = await dialogsTab('cancelled-prompt', true)
  await m.call('click', { ref: pc.R('Ask prompt') })
  t.hold('ctrl+a')
  const answer = { tabId: pc.tabId, accept: true, promptText: 'cancelled' }
  m.call('handle_dialog', answer, { ms: 5000 }).catch(() => {})
  ok("setup: held as the prompt's text is selected (2)", await t.held())
  m.cancelLast()
  await sleep(300)
  t.release()
  r = await m.call('handle_dialog', { ...answer, promptText: 'next' })
  ok(
    "a prompt's answer cancelled while its text is being typed: the prompt stays open, and the page gets the next answer",
    r.json?.dialogClosed === true && JSON.stringify(await results(pc.ctx)) === '[["prompt","next"]]',
    `${r.text}\n${JSON.stringify(await results(pc.ctx))}`,
  )

  // Another window takes the X keyboard while F6, then the key, is sent.
  const kx = await keysTab('keyboard', true)
  await m.call('type', { ref: kx.field('Notes'), text: '' })
  const grabber = spawn('xmessage', ['-title', 'Takes the keyboard', '-geometry', '+0+0', 'keyboard'], {
    env: { PATH: process.env.PATH, DISPLAY: t.xvfb.display },
    stdio: 'ignore',
  })
  const grabberWid = await until(() => {
    try {
      return t.xdo(['search', '--name', '^Takes the keyboard$']).split('\n')[0]
    } catch {
      return null
    }
  }, 10_000)
  const takeKeyboard = () => t.xdo(['windowactivate', '--sync', grabberWid])
  await t.chromeEval(
    `(() => { Services.wm.getMostRecentWindow("navigator:browser").gURLBar.focus(); return true; })()`,
  )
  t.hold(' F6')
  held = m.call('press_key', { tabId: kx.tabId, key: 'q' })
  ok('setup: held as F6 is sent', await t.held())
  takeKeyboard()
  ok('setup: the other window has the X keyboard', t.xdo(['getwindowfocus']) === grabberWid)
  t.release()
  r = await held
  ok(
    "the browser's window lost the keyboard while F6 was sent: the key isn't sent, and the error says why",
    r.isError &&
      code(r) === 'KEYBOARD_ELSEWHERE' &&
      /the browser's window lost the desktop's keyboard focus while F6 was being sent; F6 was sent to the browser's window all the same/.test(
        r.text,
      ) &&
      (await noKey(kx.ctx, 'q')),
    r.text,
  )
  t.hold(' w ')
  held = m.call('press_key', { tabId: kx.tabId, key: 'w' })
  ok('setup: held as the key is sent', await t.held())
  takeKeyboard()
  t.release()
  r = await held
  ok(
    '...while the key itself was sent: the result says the window lost the keyboard and the key went to it all the same, not that the page got it',
    !r.isError &&
      !/^pressed/.test(r.json.done) &&
      /the browser's window lost the desktop's keyboard focus while it was being sent \(the key was sent to the browser's window all the same\)\. Whether tab \d+ got it isn't known\./.test(
        r.json.done,
      ),
    r.text,
  )
  await m.call('type', { ref: kx.field('Notes'), text: '' })
  takeKeyboard()
  r = await m.call('press_key', { tabId: kx.tabId, key: 'e' })
  ok(
    "...and one that has the keyboard before the key: the browser's window is given it back first",
    !r.isError && /^pressed/.test(r.json.done) && (await value(kx.ctx, 'notes')) === 'e',
    r.text,
  )
  grabber.kill()

  // A prompt's text takes its turn with keys: a key asked for meanwhile
  // waits until the prompt is answered.
  const turn = await dialogsTab('turn', true)
  const kt = await keysTab('turn-key')
  await m.call('type', { ref: kt.field('Notes'), text: '' })
  await m.call('click', { ref: turn.R('Ask prompt') })
  t.hold('type --window')
  const prompting = m.call('handle_dialog', { tabId: turn.tabId, accept: true, promptText: 'Turn' })
  ok("setup: held as the prompt's text is typed", await t.held())
  const callsThen = t.xdotoolCalls().length
  const keying = m.call('press_key', { tabId: kt.tabId, key: 'v' })
  await sleep(1500)
  ok(
    "a key asked for while a prompt's text is typed doesn't start: no tab switch, no xdotool call",
    (await t.selectedUrl()) === turn.url && t.xdotoolCalls().length === callsThen,
    JSON.stringify(t.xdotoolCalls().slice(callsThen)),
  )
  t.release()
  const [pr, kr] = [await prompting, await keying]
  const calls = t.xdotoolCalls()
  const typedAt = calls.findIndex((c) => c.startsWith('type --window'))
  const keyAt = calls.findIndex((c, i) => i > typedAt && / v$/.test(c))
  ok(
    '...it goes once the prompt is answered with exactly its text',
    pr.json?.dialogClosed &&
      JSON.stringify(await results(turn.ctx)) === '[["prompt","Turn"]]' &&
      !kr.isError &&
      (await value(kt.ctx, 'notes')) === 'v' &&
      typedAt >= 0 &&
      keyAt > typedAt,
    `${pr.text}\n${kr.text}\n${JSON.stringify(calls.slice(-12))}`,
  )

  // A key for another tab whose deadline passes while it waits for the
  // keyboard: when its turn comes, nothing is done.
  const late = await keysTab('late-key')
  await m.call('type', { ref: late.field('Notes'), text: '' })
  await m.call('type', { ref: kt.field('Notes'), text: '' })
  t.hold(' h ')
  const first = m.call('press_key', { tabId: kt.tabId, key: 'h' })
  ok('setup: a key for one tab held as it is sent', await t.held())
  const lateCallsFrom = t.xdotoolCalls().length
  const lateKey = t.raw({
    protocol,
    id: 7,
    method: 'press_key',
    params: { tabId: late.tabId, key: 'j' },
    deadline: Date.now() + 1000,
  })
  await sleep(2000)
  t.release()
  const [fr, lr] = [await first, await lateKey]
  await sleep(500)
  ok(
    'a key for another tab whose deadline passed while it waited for the keyboard is refused when its turn comes: no xdotool call for it, the page never got it, its tab not brought forward',
    !fr.isError &&
      (await value(kt.ctx, 'notes')) === 'h' &&
      lr.error?.code === 'EXPIRED' &&
      /nothing was done/i.test(lr.error.message) &&
      !t
        .xdotoolCalls()
        .slice(lateCallsFrom)
        .some((c) => / j$/.test(c)) &&
      (await noKey(late.ctx, 'j')) &&
      (await value(late.ctx, 'notes')) === '' &&
      (await t.selectedUrl()) === kt.url,
    `${fr.text}\n${JSON.stringify(lr)}\n${JSON.stringify(t.xdotoolCalls().slice(lateCallsFrom))}\n${await t.selectedUrl()}`,
  )

  // A prompt's text waiting for the keyboard when the add-on is turned off:
  // when its turn comes, its tab isn't brought forward and nothing is typed.
  const offPrompt = await dialogsTab('off-prompt')
  const promptResult = await m.call('click', { ref: offPrompt.R('Ask prompt') })
  const promptId = (promptResult.json?.dialog ?? promptResult.json?.dialogs?.find((d) => d.kind === 'prompt'))
    ?.id
  if (!promptId) throw Error(promptResult.text)
  ok(
    "setup: the background tab's prompt is open",
    await until(async () => (await openDialogs()).includes(offPrompt.url), 5000),
    JSON.stringify(await openDialogs()),
  )
  t.hold(' g ')
  const holding = m.call('press_key', { tabId: kt.tabId, key: 'g' })
  ok('setup: a key for another tab held as it is sent', await t.held())
  const heldAt = Date.now()
  const offTyping = m.call('handle_dialog', {
    tabId: offPrompt.tabId,
    dialogId: promptId,
    accept: true,
    promptText: 'Never',
  })
  await sleep(1000)
  await t.clickButton() // the add-on off
  ok('setup: off, the host stops', await until(async () => !(await t.connectable()), 5000))
  t.release()
  await Promise.all([holding, offTyping])
  // Wait past the host RPC deadline to catch any late activation.
  await sleep(Math.max(0, heldAt + 13_000 - Date.now()))
  ok(
    "a prompt's text waiting for the keyboard when the add-on is turned off: its tab isn't brought forward, nothing is typed, the prompt is still open",
    (await t.selectedUrl()) === kt.url &&
      (await openDialogs()).includes(offPrompt.url) &&
      JSON.stringify(await results(offPrompt.ctx)) === '[]',
    `${await t.selectedUrl()}\n${JSON.stringify(await openDialogs())}`,
  )
  await t.clickButton()
  ok('setup: the add-on is on again', await until(() => t.connectable(), 15_000))
  r = await until(async () => {
    const x = await m.call('handle_dialog', { tabId: offPrompt.tabId, dialogId: promptId, accept: false })
    return !x.isError && x
  }, 15_000)
  ok(
    '...and the prompt can be answered then',
    r?.json?.dialogClosed === true && JSON.stringify(await results(offPrompt.ctx)) === '[["prompt",null]]',
    r?.text,
  )

  // Another program's window whose title starts with the mark isn't the browser's.
  const kd = await keysTab('decoy', true)
  await m.call('type', { ref: kd.field('Notes'), text: '' })
  t.hold('search')
  held = m.call('press_key', { tabId: kd.tabId, key: 'd' })
  const markId = /\\\[([a-z0-9]{12})\\\]/.exec((await t.held()) || '')?.[1]
  const decoy = spawn('xmessage', ['-title', `[${markId}] decoy`, '-geometry', '+0+0', 'decoy'], {
    env: { PATH: process.env.PATH, DISPLAY: t.xvfb.display },
    stdio: 'ignore',
  })
  const decoyWid = await until(() => {
    try {
      return t.xdo(['search', '--name', 'decoy$']).split('\n')[0]
    } catch {
      return null
    }
  }, 10_000)
  ok("setup: another program's window titled with the mark", markId && decoyWid)
  t.release()
  r = await held
  ok(
    "...isn't taken for the browser's window: the key reaches the page",
    !r.isError && (await value(kd.ctx, 'notes')) === 'd' && t.xdo(['getwindowfocus']) !== decoyWid,
    r.text,
  )
  decoy.kill()

  // Keys put on spare keycodes are taken off when the host stops.
  const xenv = { PATH: process.env.PATH, DISPLAY: t.xvfb.display }
  const unicorn = () =>
    /\bU0*1F984\b/.test(execFileSync('xmodmap', ['-pke'], { env: xenv, encoding: 'utf8' }))
  const ku = await keysTab('unbind', true)
  await m.call('type', { ref: ku.field('Notes'), text: '' })
  ok('setup: no key has 🦄', !unicorn())
  t.hold('U1F984')
  held = m.call('press_key', { tabId: ku.tabId, key: '🦄' })
  await t.held()
  ok("a character the keyboard lacks is put on a spare keycode while it's sent", unicorn())
  const gone = (pid) => () =>
    !fs.existsSync(`/proc/${pid}`) || /^Z/.test(fs.readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1])
  let hostPid = childOf(t.proc.pid, /host\/host\.mjs/)[0]
  await t.clickButton() // the add-on off: the host stops
  ok('setup: the host stopped', await until(gone(hostPid), 10_000))
  t.release()
  await held
  ok('...and the host stopping takes it off again', !unicorn())
  await t.clickButton()
  ok(
    'setup: the add-on is on again',
    await until(async () => (await t.connectable()) && childOf(t.proc.pid, /host\/host\.mjs/).length, 15_000),
  )

  // A host killed outright takes its helper with it.
  await m.call('handle_dialog', { tabId: ku.tabId, accept: true }) // starts a helper
  hostPid = childOf(t.proc.pid, /host\/host\.mjs/)[0]
  hp = helperPid()
  process.kill(hp, 'SIGSTOP')
  held = m.call('handle_dialog', { tabId: ku.tabId, accept: true })
  ok('setup: a request reached the stopped helper', await until(() => pending(hp) > 0, 10_000))
  process.kill(hostPid, 'SIGKILL')
  ok('a host killed outright: its helper (stopped mid-request) is gone too', await until(gone(hp), 10_000))
  await held
  ok(
    'setup: the add-on connected a new host',
    await until(async () => (await t.connectable()) && childOf(t.proc.pid, /host\/host\.mjs/).length, 30_000),
  )

  // ---------- real clicks ----------
  // Checked against the page's own record (window.events: [element, event,
  // isTrusted, more]), the browser and the X server, not the tool's word.
  const realUrl = (q) => site.url(`/pages/real.html?${q}`)
  async function realTab(q, active = false) {
    const url = realUrl(q)
    const tabId = (await m.call('open_tab', { url, active })).json.tabId
    const s = (await m.call('snapshot', { tabId })).text
    const ctx = await one(url)
    return {
      tabId,
      url,
      s,
      ctx,
      R: (name) => refOf(s, 'button', name),
      events: async () => JSON.parse(await inPage(ctx, 'JSON.stringify(window.events)')),
    }
  }
  // What an element (or a frame, by its name) got, trusted or not: [event, isTrusted, more].
  const got = (evs, id) => evs.filter((e) => e[0] === id).map((e) => e.slice(1))
  const trustedOf = (evs, id) =>
    got(evs, id)
      .filter((e) => e[1] === true)
      .map((e) => e[0])
  const PRESS = ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']
  const pressed = (evs, id) => PRESS.every((x) => trustedOf(evs, id).includes(x))
  // Nothing pressed or clicked anywhere in the page (the real pointer's own hover may come and go).
  const nothingPressed = (evs) => !evs.some((e) => PRESS.includes(e[1]) || e[1] === 'activation')
  const pointerNow = () => t.xdo(['getmouselocation']).replace(/ window:\d+$/, '')
  const innerRef = (s, frame) =>
    /button "Inner" \[ref=(e\d+)\]/.exec(s.split(`Iframe "${frame}"`)[1] ?? '')?.[1]
  const clipboard = async () => (await m.call('browser_api', { method: 'navigator.clipboard.readText' })).json
  // An element's middle on the screen, as the page itself places it.
  const screenOf = (ctx, id) =>
    inPage(
      ctx,
      `(() => { const r = document.getElementById(${JSON.stringify(id)}).getBoundingClientRect(); return [Math.round((mozInnerScreenX + r.left + r.width / 2) * devicePixelRatio), Math.round((mozInnerScreenY + r.top + r.height / 2) * devicePixelRatio)]; })()`,
    )
  const hovered = (ctx, id) => inPage(ctx, `document.getElementById(${JSON.stringify(id)}).matches(":hover")`)
  // A box of the browser's own over the page, in each of its windows (fixed,
  // in the window's CSS pixels; by default all of it), recording the trusted
  // presses and clicks it gets; what it got, and taking it off.
  const chromeBox = (css = 'inset: 0') =>
    t.chromeEval(
      `(() => { window.__boxGot = []; for (const w of Services.wm.getEnumerator("navigator:browser")) { const d = w.document.createElement("div"); d.id = "test-veil"; d.style.cssText = "position: fixed; z-index: 2147483647; background: rgba(255, 0, 0, 0.2); " + ${JSON.stringify(css)}; for (const ty of ["mousedown", "click"]) d.addEventListener(ty, (e) => e.isTrusted && window.__boxGot.push(ty)); w.document.documentElement.appendChild(d); } return true; })()`,
    )
  const chromeBoxGot = () => t.chromeEval('window.__boxGot')
  const chromeBoxOff = () =>
    t.chromeEval(
      `(() => { for (const w of Services.wm.getEnumerator("navigator:browser")) w.document.getElementById("test-veil")?.remove(); return true; })()`,
    )

  let rc = await realTab('copy', true)
  // The host was stopped just before: dialog checks wait a minute, unless asked afresh.
  r = await m.call('handle_dialog', { tabId: rc.tabId, accept: true })
  ok(
    'setup: the dialogs can be read again (no dialog over the tab)',
    r.isError && code(r) === 'NO_DIALOG',
    r.text,
  )
  await m.call('browser_api', { method: 'navigator.clipboard.writeText', args: ['before'] })
  r = await m.call('click', { ref: rc.R('Copy') })
  await sleep(300)
  let evs = await rc.events()
  ok(
    'a synthetic click on a Copy button: no trusted events, no user activation, and the clipboard write is refused',
    !r.isError &&
      trustedOf(evs, 'copy').length === 0 &&
      JSON.stringify(got(evs, 'copy').find((e) => e[0] === 'activation')) === '["activation",false]' &&
      (await until(
        async () => got(await rc.events(), 'copy').some((e) => e[0] === 'clipboard' && e[1] !== 'written'),
        3000,
      )) &&
      (await clipboard()) === 'before',
    `${r.text}\n${JSON.stringify(await rc.events())}`,
  )
  // The real pointer over another element of the page, inside the window.
  const [ox, oy] = await screenOf(rc.ctx, 'other')
  t.xdo(['mousemove', String(ox), String(oy)])
  let pointerBefore = pointerNow()
  await inPage(rc.ctx, 'window.events = [], true')
  r = await m.call('click', { ref: rc.R('Copy'), real: true })
  ok(
    'click real: true: the result says it was a real click, and lists the trusted events the element got',
    !r.isError &&
      /^clicked e\d+ with a real click/.test(r.json.done) &&
      JSON.stringify(r.json.received) === JSON.stringify(PRESS) &&
      r.json.verified === false &&
      r.json.observed &&
      !r.json.broughtForward,
    r.text,
  )
  evs = await rc.events()
  ok(
    '...the page got trusted pointerdown, mousedown, pointerup, mouseup and click on the button, a single click',
    pressed(evs, 'copy') &&
      got(evs, 'copy')
        .filter((e) => e[0] === 'click')
        .every((e) => e[2] === 1),
    JSON.stringify(evs),
  )
  ok(
    "...with user activation in its click handler, and the clipboard write went through: the browser's clipboard has the text",
    JSON.stringify(got(evs, 'copy').find((e) => e[0] === 'activation')) === '["activation",true]' &&
      (await until(
        async () => got(await rc.events(), 'copy').some((e) => e[0] === 'clipboard' && e[1] === 'written'),
        3000,
      )) &&
      (await clipboard()) === 'copied for real',
    JSON.stringify(await rc.events()),
  )
  ok("...the real pointer didn't move", pointerNow() === pointerBefore, `${pointerBefore} -> ${pointerNow()}`)
  ok(
    '...and the page counts the pointer where the real one is again (over the other element), not on the button',
    (await until(() => hovered(rc.ctx, 'other'), 2000)) && !(await hovered(rc.ctx, 'copy')),
  )
  r = await m.call('click', { ref: rc.R('Copy'), real: true })
  evs = await rc.events()
  ok(
    "a second real click a moment later is a single click too (the events carry the X server's time)",
    !r.isError &&
      got(evs, 'copy')
        .filter((e) => e[0] === 'click')
        .map((e) => e[2])
        .join() === '1,1',
    JSON.stringify(evs),
  )
  const [hx, hy] = await screenOf(rc.ctx, 'hover')
  t.xdo(['mousemove', String(hx), String(hy)])
  ok(
    '...afterwards the page still follows the real pointer: moved onto another element, it gets a trusted mouseover',
    await until(async () => trustedOf(await rc.events(), 'hover').includes('mouseover'), 3000),
    JSON.stringify(await rc.events()),
  )

  // In frames, scrolled, zoomed.
  for (const [frame, name] of [
    ['Same-site frame', 'same'],
    ['Cross-site frame', 'cross'],
  ]) {
    r = await m.call('click', { ref: innerRef(rc.s, frame), real: true })
    ok(
      `a real click in a ${name === 'same' ? 'same-site' : 'cross-site'} frame reaches its button, with user activation`,
      !r.isError &&
        r.json.received.includes('click') &&
        (await until(
          async () =>
            got(await rc.events(), name).some((e) => e[0] === 'click' && e[1] === true && e[2] === true),
          3000,
        )),
      `${r.text}\n${JSON.stringify(await rc.events())}`,
    )
  }
  r = await m.call('click', { ref: rc.R('Far'), real: true })
  ok(
    'a real click on a button far down the page: scrolled into view, and the button got it',
    !r.isError && pressed(await rc.events(), 'far') && (await inPage(rc.ctx, 'scrollY')) > 500,
    `${r.text}\n${JSON.stringify(await rc.events())}`,
  )
  ok(
    "...it isn't held up by the timer that Firefox itself asks for on any real click",
    r.json.observed.watchedMs < 450,
    `${r.json.observed.watchedMs} ms`,
  )
  for (const zoom of [1.5, 0.67]) {
    await m.call('browser_api', { method: 'tabs.setZoom', args: [rc.tabId, zoom] })
    await inPage(rc.ctx, 'scrollTo(0, 0), window.events = [], true')
    const s = (await m.call('snapshot', { tabId: rc.tabId })).text
    const results = []
    for (const ref of [
      refOf(s, 'button', 'Copy'),
      innerRef(s, 'Cross-site frame'),
      refOf(s, 'button', 'Far'),
    ])
      results.push(await m.call('click', { ref, real: true }))
    evs = await until(async () => {
      const e = await rc.events()
      return got(e, 'cross').some((x) => x[0] === 'click') && e
    }, 3000)
    ok(
      `the tab zoomed to ${zoom * 100}%: real clicks reach a button, a button in a cross-site frame, and one far down the page`,
      results.every((x) => !x.isError) &&
        pressed(evs, 'copy') &&
        pressed(evs, 'far') &&
        got(evs, 'cross').some((e) => e[0] === 'click' && e[1] === true),
      `${results.map((x) => x.text).join('\n')}\n${JSON.stringify(evs)}`,
    )
  }
  await m.call('browser_api', { method: 'tabs.setZoom', args: [rc.tabId, 1] })
  await inPage(rc.ctx, 'scrollTo(0, 0), window.events = [], true')

  // Refused before anything is sent.
  r = await m.call('click', { ref: rc.R('Covered'), real: true })
  await sleep(300)
  ok(
    'a real click on an element the page covers is refused, and nothing is sent: the element gets nothing, nothing is pressed anywhere in the page',
    r.isError &&
      /something else covers it/.test(r.text) &&
      /Nothing was sent/.test(r.text) &&
      got(await rc.events(), 'covered').length === 0 &&
      nothingPressed(await rc.events()),
    `${r.text}\n${JSON.stringify(await rc.events())}`,
  )
  r = await m.call('click', { ref: rc.R('Covered'), real: true, force: true })
  ok(
    'real with force is refused, and nothing is done',
    r.isError &&
      /real and force can't go together/.test(r.text) &&
      got(await rc.events(), 'covered').length === 0 &&
      nothingPressed(await rc.events()),
    r.text,
  )
  // Something of the browser's own over the page: the hover doesn't reach
  // the element, so nothing is pressed.
  await chromeBox()
  r = await m.call('click', { ref: rc.R('Copy'), real: true })
  await sleep(300)
  ok(
    "something of the browser's own over the element: the hover doesn't reach it, nothing is pressed (in the page or on the browser's box), and the error says so",
    r.isError &&
      code(r) === 'NOT_REACHED' &&
      /doesn't see it at its point/.test(r.text) &&
      /Nothing was pressed or clicked/.test(r.text) &&
      !trustedOf(await rc.events(), 'copy').length &&
      nothingPressed(await rc.events()) &&
      JSON.stringify(await chromeBoxGot()) === '[]',
    `${r.text}\n${JSON.stringify(await rc.events())}\nbox: ${JSON.stringify(await chromeBoxGot())}`,
  )
  await chromeBoxOff()
  // The same over the left of the element, its middle included, while the
  // real pointer moves over the uncovered right of it: the element gets
  // the real pointer's hover, but not at the click's point.
  {
    const [bl, bt] = await t.chromeEval(
      `(() => { const b = gBrowser.selectedBrowser.getBoundingClientRect(); return [b.left, b.top]; })()`,
    )
    const [left, top, width, height, sx, sy, ratio] = await inPage(
      rc.ctx,
      `(() => { const r = document.getElementById("copy").getBoundingClientRect(); return [r.left, r.top, r.width, r.height, mozInnerScreenX, mozInnerScreenY, devicePixelRatio]; })()`,
    )
    await chromeBox(`left: ${bl + left}px; top: ${bt + top}px; width: ${width * 0.7}px; height: ${height}px`)
    const ys = String(Math.round((sy + top + height / 2) * ratio))
    const xs = [0.78, 0.84, 0.9, 0.84].map((f) => String(Math.round((sx + left + width * f) * ratio)))
    let i = 0
    t.xdo(['mousemove', xs[0], ys])
    await sleep(300)
    await inPage(rc.ctx, 'window.events = [], true')
    const moving = setInterval(() => t.xdo(['mousemove', xs[++i % xs.length], ys]), 60)
    r = await m.call('click', { ref: rc.R('Copy'), real: true })
    clearInterval(moving)
    await sleep(300)
    ok(
      "the browser's box over the element's middle, the real pointer moving over the rest of it: its hover doesn't count, nothing is pressed (in the page or on the box), and the error says so",
      r.isError &&
        code(r) === 'NOT_REACHED' &&
        trustedOf(await rc.events(), 'copy').includes('mouseover') &&
        nothingPressed(await rc.events()) &&
        JSON.stringify(await chromeBoxGot()) === '[]',
      `${r.text}\n${JSON.stringify(await rc.events())}\nbox: ${JSON.stringify(await chromeBoxGot())}`,
    )
    await chromeBoxOff()
    t.xdo(['mousemove', String(ox), String(oy)])
  }

  // A real click whose handler opens an alert.
  r = await m.call('click', { ref: rc.R('Alert'), real: true })
  ok(
    'a real click whose handler opens an alert comes back with the dialog',
    !r.isError &&
      r.json.dialog?.kind === 'alert' &&
      r.json.dialog.message === 'Clicked for real' &&
      JSON.stringify(got(await rc.events(), 'alert')) === '[["click",true]]',
    `${r.text}\n${JSON.stringify(await rc.events())}`,
  )
  r = await m.call('handle_dialog', { tabId: rc.tabId, accept: true })
  ok(
    '...answered',
    r.json?.dialogClosed && JSON.stringify(got(await rc.events(), 'alert').at(-1)) === '["closed"]',
    r.text,
  )
  // A link: the tab navigates.
  r = await m.call('click', { ref: refOf(rc.s, 'link', 'Next page'), real: true })
  ok(
    'a real click on a link: the tab navigates, and the result says so, with the click the link got',
    !r.isError &&
      /^clicked e\d+ with a real click/.test(r.json.done) &&
      JSON.stringify(r.json.received) === JSON.stringify(PRESS) &&
      r.json.observed?.navigated === true &&
      (await until(async () => (await allUrls()).includes(site.url('/page?title=Next')), 10_000)),
    r.text,
  )
  // A click handler that leaves the page at once, or closes its tab: the
  // result doesn't deny the click that did it.
  const denies = (x) =>
    /got no press|something else may have got the click|but no click|may have reached it instead/.test(x.text)
  const rr = await realTab('replace', true)
  r = await m.call('click', { ref: rr.R('Replace page'), real: true })
  ok(
    "a real click whose handler replaces the page at once: the page is replaced, and the result doesn't deny the click",
    !r.isError &&
      !denies(r) &&
      (r.json.received.includes('click') ||
        /page went away \(the tab navigated or closed\) before it could be asked for the rest/.test(
          r.json.done,
        )) &&
      (await until(async () => (await allUrls()).includes(site.url('/page?title=Replaced')), 10_000)),
    r.text,
  )
  const rx = await realTab('close', true)
  r = await m.call('click', { ref: rx.R('Close tab'), real: true })
  ok(
    "a real click whose handler closes its tab: the tab is closed, and the result doesn't deny the click",
    !r.isError &&
      !denies(r) &&
      (r.json.received.includes('click') ||
        /page went away \(the tab navigated or closed\) before it could be asked for the rest/.test(
          r.json.done,
        )) &&
      r.json.closed === true &&
      !(await allUrls()).includes(rx.url),
    r.text,
  )

  // Another window holding the keyboard focus, over the page; then the browser's window minimized.
  rc = await realTab('focus', true)
  const thief = spawn('xmessage', ['-title', 'Has the focus', '-geometry', '1000x600+0+0', 'focus'], {
    env: { PATH: process.env.PATH, DISPLAY: t.xvfb.display },
    stdio: 'ignore',
  })
  const thiefWid = await until(() => {
    try {
      return t.xdo(['search', '--name', '^Has the focus$']).split('\n')[0]
    } catch {
      return null
    }
  }, 10_000)
  t.xdo(['windowactivate', '--sync', thiefWid])
  const [cx, cy] = await screenOf(rc.ctx, 'copy')
  t.xdo(['mousemove', String(cx), String(cy)])
  ok(
    'setup: another window has the keyboard focus, and covers the button, with the real pointer over it there',
    t.xdo(['getwindowfocus']) === thiefWid,
  )
  pointerBefore = pointerNow()
  r = await m.call('click', { ref: rc.R('Copy'), real: true })
  evs = await rc.events()
  ok(
    'with another window focused and over the page: the real click reaches the button, with user activation',
    !r.isError &&
      pressed(evs, 'copy') &&
      JSON.stringify(got(evs, 'copy').find((e) => e[0] === 'activation')) === '["activation",true]',
    `${r.text}\n${JSON.stringify(evs)}`,
  )
  ok(
    '...the keyboard focus stays with the other window, the pointer where it was, and the page no longer counts the pointer as over the button',
    t.xdo(['getwindowfocus']) === thiefWid &&
      pointerNow() === pointerBefore &&
      !(await hovered(rc.ctx, 'copy')),
    `${t.xdo(['getwindowfocus'])} ${pointerNow()}`,
  )
  const zenWid = t.xdo(['search', '--onlyvisible', '--name', '^Real clicks']).split('\n')[0]
  t.xdo(['windowminimize', '--sync', zenWid])
  const shown = () => {
    try {
      return t.xdo(['search', '--onlyvisible', '--name', '^Real clicks']).split('\n').includes(zenWid)
    } catch {
      return false
    }
  }
  ok("setup: the browser's window is minimized", !shown())
  await inPage(rc.ctx, 'window.events = [], true')
  r = await m.call('click', { ref: rc.R('Copy'), real: true })
  evs = await rc.events()
  ok(
    "with the browser's window minimized: the real click reaches the button, with user activation",
    !r.isError &&
      pressed(evs, 'copy') &&
      JSON.stringify(got(evs, 'copy').find((e) => e[0] === 'activation')) === '["activation",true]',
    `${r.text}\n${JSON.stringify(evs)}`,
  )
  ok(
    '...the window stays minimized, and the keyboard focus with the other window',
    !shown() && t.xdo(['getwindowfocus']) === thiefWid,
    t.xdo(['getwindowfocus']),
  )
  thief.kill()
  t.xdo(['windowactivate', '--sync', zenWid])

  // A tab that isn't its window's selected tab.
  const userTab = await t.selectedUrl()
  const rn = await realTab('refused')
  await chromeBox()
  r = await m.call('click', { ref: rn.R('Copy'), real: true })
  await chromeBoxOff()
  ok(
    'a real click in a background tab that is refused: the tab selected before is selected again, and the error says so',
    r.isError &&
      code(r) === 'NOT_REACHED' &&
      /was selected again/.test(r.text) &&
      (await t.selectedUrl()) === userTab &&
      nothingPressed(await rn.events()),
    `${r.text}\n${await t.selectedUrl()}`,
  )
  const rb = await realTab('background')
  r = await m.call('click', { ref: rb.R('Copy'), real: true })
  ok(
    "a real click in a background tab: the tab is made its window's selected tab first, the result says so, and the button got the click",
    !r.isError &&
      /selected tab of its window/.test(r.json.broughtForward) &&
      (await t.selectedUrl()) === rb.url &&
      pressed(await rb.events(), 'copy'),
    `${r.text}\n${JSON.stringify(await rb.events())}`,
  )
  // Zen puts a bar of its own over a local page, but only as its tab is first shown: that
  // moves the page as the click is on its way.
  const lost = []
  for (let i = 0; i < 12; i++) {
    const { tabId } = (await m.call('open_tab', { url: site.url(`/pages/real.html?first${i}`) })).json
    const ref = refOf((await m.call('snapshot', { tabId })).text, 'button', 'Copy')
    r = await m.call('click', { ref, real: true })
    if (!r.json?.received?.includes('click')) lost.push(r.text)
    await m.call('browser_api', { method: 'tabs.update', args: [rb.tabId, { active: true }] })
    await m.call('close_tab', { tabId })
  }
  ok(
    '...and so did the same button in each of 12 more tabs, clicked as soon as it was opened',
    !lost.length,
    lost.join('\n'),
  )
  // What a page does as the pointer comes over an element, before its press.
  {
    t.xdo(['mousemove', '1', '1']) // the real one is over none
    const { page, json } = await m.call('open_tab', {
      url: site.url('/pages/pointer.html'),
      active: true,
      snapshot: 'full',
    })
    const realOn = (name, role = 'button') =>
      m.call('click', { ref: refOf(page, role, name), real: true, snapshot: 'diff' })
    for (const [name, shows, what] of [
      [
        'Covered for a moment',
        'Clicked Covered for a moment',
        'covers it for a moment: it is clicked after that',
      ],
      ['Moves away', 'Clicked Moves away', 'moves it away: it is clicked where it is by then'],
      ['Works on the hover', 'Hovered', 'does something a moment later: its page shows that too'],
      ['Works on the release', 'Released', 'listens for the release only once it is pressed: that shows too'],
    ]) {
      r = await realOn(name)
      ok(
        `a real click on an element whose page then ${what}`,
        /^clicked/.test(r.json?.done) &&
          r.page.includes(`text: ${shows}\n`) &&
          !r.page.includes('text: Clicked Over'),
        r.text,
      )
    }
    for (const name of ['Covered for good', 'Half covered']) {
      r = await realOn(name)
      const after = (await m.call('snapshot', { tabId: json.tabId })).text
      ok(
        `a real click on an element that its page then covers for good is refused, and what covers it gets no press: ${name}`,
        r.isError &&
          code(r) === 'NOT_REACHED' &&
          /as the pointer came over it, that changed what is there: something else covers it \(a <button>\)/.test(
            r.text,
          ) &&
          !after.includes('text: Clicked Over'),
        `${r.text}\n${after}`,
      )
    }
    await realOn('Inside', 'textbox')
    r = await m.call('press_key', { tabId: json.tabId, key: 'a', snapshot: 'diff' })
    ok(
      'press_key: what a frame that has the focus does a moment later shows in the page too',
      r.json?.observed.domChanged === true && r.page.includes('text: Got a'),
      r.text,
    )
    // The page around the element's frame does it.
    r = await realOn('Moves its frame')
    ok(
      'a real click on an element whose frame is then moved: it is clicked where it is by then',
      /^clicked/.test(r.json?.done) && r.page.includes('Clicked Moves its frame'),
      r.text,
    )
    r = await realOn('Slides its frame')
    const slid = (await m.call('snapshot', { tabId: json.tabId })).text
    ok(
      'a real click on an element whose frame is then moved by less than a pixel, from under what covers the one it had: it is clicked where it is by then, and what covers that gets no press',
      /^clicked/.test(r.json?.done) &&
        slid.includes('Clicked in the frame') &&
        !slid.includes('Clicked Over its middle'),
      `${r.text}\n${slid}`,
    )
    for (const [name, what] of [
      ['Slides and shows another', 'is moved by less than a pixel, and is not a whole number of them wide'],
      ['Shows another', 'is of another site, which has the pointer at whole pixels only'],
    ]) {
      r = await realOn(name)
      const after = (await m.call('snapshot', { tabId: json.tabId })).text
      ok(
        `a real click is refused if something else then is within a pixel of its point, and that gets no press, in a frame that ${what}`,
        r.isError &&
          code(r) === 'NOT_REACHED' &&
          /that changed what is there: something else covers it \(a <button>\)/.test(r.text) &&
          !/Clicked (Over|Shows)/.test(after),
        `${r.text}\n${after}`,
      )
    }
    r = await realOn('Far right')
    ok(
      'a real click gets to the far end of a frame that CSS zooms',
      /^clicked/.test(r.json?.done) && r.page.includes('Clicked far right'),
      r.text,
    )
    r = await realOn('Covers its frame')
    const around = (await m.call('snapshot', { tabId: json.tabId })).text
    ok(
      'a real click on an element whose frame is then covered is refused, and what covers it gets no press',
      r.isError &&
        code(r) === 'NOT_REACHED' &&
        /in the page around its frame, something else covers it \(a <button>\)/.test(r.text) &&
        !around.includes('Clicked Over the frame'),
      `${r.text}\n${around}`,
    )
    r = await realOn('Covers its frame')
    ok(
      '...and is refused at once when that is asked for again',
      r.isError && /wasn't clicked: in the page around its frame, something else covers it/.test(r.text),
      r.text,
    )
    await m.call('close_tab', { tabId: json.tabId })
  }
  // Where on an element a real click goes: places.html records what was under it.
  {
    const { page, json } = await m.call('open_tab', {
      url: site.url('/pages/places.html'),
      active: true,
      snapshot: 'full',
    })
    const { tabId } = json
    const evaluate = async (expression) => (await m.call('evaluate', { tabId, expression })).json?.value
    async function realOn(role, name, more = {}) {
      await evaluate(`got = []; history.replaceState(null, '', location.pathname); scrollTo(0, 0);
        for (const x of document.querySelectorAll('input')) x.checked = false`)
      const ref = new RegExp(`- ${role}${name ? ` "${name}"` : ''} \\[ref=(e\\d+)\\]`).exec(page)?.[1]
      const answer = await m.call('click', { ref, real: true, ...more })
      const then = await evaluate(
        `({ hash: location.hash, checked: [...document.querySelectorAll('input:checked')].map((x) => x.id).join(), got })`,
      )
      const of = (type) => then.got.filter((e) => e[0] === type).map((e) => e.slice(1))
      return { ...answer, ...then, of, show: `${answer.text}\n${JSON.stringify(then)}` }
    }
    const sentTo = (where, done) =>
      new RegExp(
        `^clicked e\\d+ with a real click: .* sent to its window ${where} \\(\\d+, \\d+ on the screen\\)`,
      ).test(done)
    for (const [name, hash, where] of [
      ['a link that wraps', '#wrapped', 'at [\\d.]+, [\\d.]+ in it'],
      ['Placed', '#placed', 'at its centre'],
      ['No box', '#nobox', 'at its centre'],
    ]) {
      r = await realOn('link', name)
      ok(
        `a real click on a link goes to where it shows: ${name}`,
        r.hash === hash && sentTo(where, r.json?.done),
        r.show,
      )
    }
    for (const [name, id] of [
      ['Covered', 'covered'],
      ['Beside', 'beside'],
      ['Styled', 'styled'],
    ]) {
      r = await realOn('checkbox', name)
      ok(
        `a real click on a checkbox whose label covers it or shows for it goes to that, and ticks it once: ${name}`,
        !r.isError &&
          r.checked === id &&
          r.hash === '' &&
          sentTo('on its label', r.json.done) &&
          r.json.received?.filter((type) => type === 'click').length === 1 &&
          !r.json.clickedElsewhere,
        r.show,
      )
    }
    r = await realOn('checkbox', 'Styled', { count: 2 })
    ok(
      '...and a double click on it is one: it is ticked and unticked',
      /^double-clicked/.test(r.json?.done) && r.checked === '' && r.of('dblclick').length === 1,
      r.show,
    )
    const near = (a, b) => a?.length === 3 && a[0] === b[0] && [1, 2].every((i) => Math.abs(a[i] - b[i]) <= 1)
    // As the pointer comes to it, something else is there.
    for (const [role, name, id, what] of [
      ['generic', 'Shy card', 'shy', 'a card in which a button comes up'],
      ['link', 'Linked card', 'linked', '...a link in which one does'],
      [
        'generic',
        'Menu card',
        'menu',
        "...a card with an item of the page's own menu, which no key gets to,",
      ],
      ['checkbox', 'Watched', 'watched', "...a checkbox with the page's own kind of button in its label"],
    ]) {
      r = await realOn(role, name)
      const label = role === 'checkbox'
      ok(
        `a real click on ${what} for the pointer goes to the text beside that`,
        r.of('click')[0]?.[0] === (label ? 'label' : id) &&
          r.of('click').length === (label ? 2 : 1) &&
          (label ? r.checked === id : r.hash === (role === 'link' ? `#${id}` : '')) &&
          sentTo(label ? 'on its label' : 'at [\\d.]+, [\\d.]+ in it', r.json?.done),
        r.show,
      )
    }
    for (const name of ['Goes', 'Goes in there']) {
      r = await realOn('button', name)
      ok(
        `...and what goes as the pointer comes over it isn't pressed, which the answer says: ${name}`,
        r.isError &&
          /wasn't clicked: as the pointer came over it, it left the page\. Nothing was pressed or clicked\. Take a new snapshot\./.test(
            r.text,
          ) &&
          !r.of('pointerdown').length &&
          !r.of('click').length,
        r.show,
      )
    }
    r = await realOn('generic', 'Bare card')
    ok(
      '...and with nothing beside it, it is refused, and the button gets no press',
      r.isError &&
        code(r) === 'NOT_REACHED' &&
        /changed what is there: a <button> in it takes the click now\./.test(r.text) &&
        !r.of('pointerdown').length,
      r.show,
    )
    r = await realOn('generic', 'Full card')
    ok(
      '...but one that shows only a button from the start is clicked there',
      r.of('click')[0]?.[0] === 'remove' && sentTo('at its centre, on a <button> there', r.json?.done),
      r.show,
    )
    r = await realOn('canvas', 'Runner', { at: [60, 10] })
    ok(
      'a real click at a point goes to where that is once the pointer has come, though it moved for that',
      near(r.of('click')[0], ['runner', 60, 10]) && sentTo('at 60, 10 in it', r.json?.done),
      r.show,
    )
    r = await realOn('canvas', 'Dodger', { at: [60, 10] })
    ok(
      '...and not at all if it moves away each time',
      r.isError && /changed what is there: it moves away each time\./.test(r.text) && !r.of('click').length,
      r.show,
    )
    for (const [role, name, at, got] of [
      ['canvas', '', [120, 45], ['canvas', 117, 42]], // its border is 3 px wide
      ['canvas', 'Wide', [850, 40], ['wide', 850, 40]],
      ['canvas', 'Tall', [10, 2900], ['tall', 10, 2900]],
    ]) {
      r = await realOn(role, name, { at })
      ok(
        `a real click goes to the point of a canvas that was asked for, which is scrolled to: ${got[0]}`,
        r.of('click').length === 1 &&
          near(r.of('click')[0], got) &&
          sentTo(`at ${at.join(', ')} in it`, r.json.done),
        r.show,
      )
    }
    r = await realOn('image', 'Picture', { at: [150, 50] })
    ok(
      'a real click at a point of an image map goes to what is there',
      r.hash === '#east' && r.of('click')[0]?.[0] === 'east',
      r.show,
    )
    r = await realOn('canvas', '', { at: [400, 10] })
    ok(
      'a real click at a point outside of the element is refused, and nothing is sent',
      r.isError &&
        /400, 10 isn't in it: it is 306 by 156 CSS pixels\. Nothing was done/.test(r.text) &&
        !r.got.length,
      r.show,
    )
    await m.call('close_tab', { tabId })
  }
  // The pointer over elements: hover.html shows things as it comes, by its styles too.
  {
    const url = site.url('/pages/hover.html')
    const { json, page } = await m.call('open_tab', { url, active: true, snapshot: 'full' })
    const { tabId } = json
    const ctx = await one(url)
    const refIn = (text, role, name) =>
      new RegExp(`- ${role}${name ? ` "${name}"` : ''} \\[ref=(e\\d+)\\]`).exec(text ?? '')?.[1]
    // What a call came to, and what the page heard of the pointer.
    async function over(ref, more = {}, tool = 'hover') {
      await inPage(ctx, 'moves.length = clicks.length = 0')
      const answer = await m.call(tool, { ref, real: true, snapshot: 'diff', ...more })
      const then = JSON.parse(await inPage(ctx, 'JSON.stringify({ moves, clicks })'))
      return { ...answer, ...then, show: `${answer.text}\n${answer.page}\n${JSON.stringify(then)}` }
    }
    pointerBefore = pointerNow()
    r = await over(refIn(page, 'link', 'Styled menu'))
    const first = refIn(r.page, 'link', 'First item')
    ok(
      "a real hover: what the page's styles show for the pointer is there with the answer, and the pointer itself where it was",
      /^put the pointer over e\d+: X11 motion events, sent to its window at its centre \(\d+, \d+ on the screen\), which the element was seen to get; the pointer itself wasn't moved$/.test(
        r.json?.done,
      ) &&
        !!first &&
        r.moves.length > 0 &&
        r.moves.every((e) => e[3]) &&
        r.json.observed.domChanged === false &&
        /a snapshot shows that\.$/.test(r.json.note) &&
        pointerNow() === pointerBefore,
      r.show,
    )
    await sleep(600)
    const stays = await inPage(ctx, `document.querySelector('.styled').matches(':hover')`)
    for (const real of [false, true]) {
      r = await over(first, { real }, 'click')
      ok(
        `...it stays there, so ${real ? 'a real' : 'a synthetic'} click gets to what shows`,
        stays && r.clicks[0]?.[0] === 'first',
        r.show,
      )
    }

    // The synthetic pointer has to tell a page just what the real one does.
    const heard = {}
    for (const real of [false, true]) {
      r = await over(refIn(page, 'link', 'Scripted menu'), { real })
      const second = refIn(r.page, 'link', 'Second item')
      const steps = []
      for (const ref of [
        second,
        refIn(page, 'link', 'Other menu'),
        refIn(page, 'generic', 'tip'),
        refIn(page, 'canvas'),
      ])
        steps.push(await over(ref, { real }))
      heard[real] = steps.map(({ moves }) => moves.map((e) => [...e.slice(0, 3), e[6]].join(' ')))
      ok(
        `the pointer goes into a menu, on to another one, to a tip and away, ${real ? 'for real' : 'by events'}: each shows and goes`,
        /^-.*link "Second item"[^]*^-.*link "Third item"[^]*^-.*tooltip/m.test(
          steps.map((s) => s.page).join('\n'),
        ),
        steps.map((s) => s.show).join('\n'),
      )
    }
    ok(
      '...of which the page hears the same both ways, in the same order',
      heard.false.every((step) => step.length >= 6) &&
        JSON.stringify(heard.false) === JSON.stringify(heard.true),
      JSON.stringify(heard, null, 1),
    )

    r = await over(refIn(page, 'row'))
    const rename = refIn(r.page, 'button', 'Rename')
    r = rename && (await over(rename, {}, 'click'))
    ok(
      'a button that shows only while the pointer is over its row can be clicked for real after a hover',
      r?.json?.received.includes('click') && r.clicks[0]?.[0] === 'rename',
      r?.show,
    )
    r = await over(refIn(page, 'button', 'In the frame'))
    ok("a real hover reaches into a frame, for its page's styles too", /\+.*Frame tip/.test(r.page), r.show)
    await m.call('close_tab', { tabId })

    const userTab = await t.selectedUrl()
    const back = await realTab('hovered')
    await chromeBox()
    r = await m.call('hover', { ref: back.R('Copy'), real: true })
    await chromeBoxOff()
    ok(
      'a real hover that is refused: the tab selected before is selected again, and the page has no pointer over it',
      r.isError &&
        code(r) === 'NOT_REACHED' &&
        /the pointer wasn't put over e\d+: the browser's window doesn't see it .* was selected again/s.test(
          r.text,
        ) &&
        (await t.selectedUrl()) === userTab &&
        !(await hovered(back.ctx, 'copy')),
      `${r.text}\n${await t.selectedUrl()}`,
    )
    r = await m.call('hover', { ref: back.R('Copy'), real: true })
    ok(
      'a real hover in a background tab: the tab is made the selected one, which the result says',
      /selected tab of its window/.test(r.json?.broughtForward) &&
        (await t.selectedUrl()) === back.url &&
        (await hovered(back.ctx, 'copy')) &&
        nothingPressed(await back.events()),
      r.text,
    )
    await m.call('browser_api', { method: 'tabs.update', args: [rb.tabId, { active: true }] })
  }
  const quiet = await t.mcp(['--no-activate'])
  const rq = await realTab('no-activate')
  r = await quiet.call('hover', { ref: rq.R('Copy'), real: true })
  ok(
    '--no-activate: nor is the pointer put over an element in a background tab',
    r.isError && code(r) === 'NOT_IN_FRONT' && /--no-activate/.test(r.text),
    r.text,
  )
  r = await quiet.call('click', { ref: rq.R('Copy'), real: true })
  await sleep(300)
  ok(
    '--no-activate: a real click in a background tab is refused, nothing is sent, and the tab stays in the background',
    r.isError &&
      code(r) === 'NOT_IN_FRONT' &&
      /--no-activate/.test(r.text) &&
      nothingPressed(await rq.events()) &&
      !trustedOf(await rq.events(), 'copy').length &&
      (await t.selectedUrl()) === rb.url &&
      userTab !== rq.url,
    `${r.text}\n${JSON.stringify(await rq.events())}`,
  )
  quiet.close()

  // ---------- real clicks with a button, modifiers or a count (real-gestures.mjs) ----------
  await realGestures({ t, m, site, ok, one, inPage, allUrls, openDialogs, refOf, code, sleep, until })

  // ---------- typing with real keys (real-typing.mjs) ----------
  await realTyping({ t, m, site, ok, one, inPage, openDialogs, refOf, code, select, sleep, until })

  // ---------- the agents' window ----------
  // Another program holds the keyboard throughout; xev counts the keys and
  // focus changes its window gets. Checked against the X server, the
  // browser's own windows and the page's record, not the tool's word.
  {
    const xenv = { PATH: process.env.PATH, DISPLAY: t.xvfb.display }
    const userTab = Number(/^Current tab: (\d+) /.exec((await m.call('list_tabs', { limit: 1 })).text)?.[1])
    const userWindow = (await m.call('browser_api', { method: 'tabs.get', args: [userTab] })).json?.windowId
    const selectedIn = (windowId) =>
      t.onWindow(windowId, 'return win?.gBrowser.selectedBrowser.currentURI.spec ?? null')
    const minimized = (windowId) =>
      t.onWindow(windowId, 'return win ? win.windowState === win.STATE_MINIMIZED : null')
    const userSelected = await selectedIn(userWindow)
    const keeper = spawn(
      'xmessage',
      ['-title', 'Keeps the keyboard', '-geometry', '300x100+0+0', 'keyboard'],
      { env: xenv, stdio: 'ignore' },
    )
    const keeperWid = await until(() => {
      try {
        return t.xdo(['search', '--name', '^Keeps the keyboard$']).split('\n')[0]
      } catch {
        return null
      }
    }, 10_000)
    t.xdo(['windowactivate', '--sync', keeperWid])
    t.xdo(['mousemove', '1000', '600']) // the pointer off its window, so its keys come to its window itself
    const log = `${t.dirs.root}/xev.log`
    const xev = spawn('sh', ['-c', `exec xev -id ${keeperWid} -event focus -event keyboard > "${log}"`], {
      env: xenv,
      stdio: 'ignore',
    })
    await sleep(500)
    const count = (what) =>
      (fs.readFileSync(log, 'utf8').match(new RegExp(`^${what} event`, 'gm')) ?? []).length
    const type = (text) =>
      new Promise((res) =>
        spawn('xdotool', ['type', '--delay', '15', text], { env: xenv, stdio: 'ignore' }).on('exit', res),
      )
    ok('setup: another program has the keyboard focus', t.xdo(['getwindowfocus']) === keeperWid)

    // Made while 120 keys are typed into the other program, 300 ms in.
    const typing = type('abcdefghij'.repeat(12))
    await sleep(300)
    r = await m.call('open_tab', { url: site.url('/page?title=Agents home'), agentsWindow: true })
    await typing
    await sleep(300)
    const during = count('KeyPress')
    const focusOuts = count('FocusOut')
    console.log(
      `note: while the agents' window was made, ${120 - during} of 120 keys typed into the other program were lost (it got ${focusOuts} FocusOut events)`,
    )
    const agents = r.json?.windowId
    ok(
      'agentsWindow in a headed browser: the window is made, and the result says so',
      !r.isError && r.json.loaded === true && /created minimized/.test(r.json.agentsWindow),
      r.text,
    )
    const agentsWid = await until(() => {
      try {
        return t.xdo(['search', '--name', '^Agents home']).split('\n')[0]
      } catch {
        return null
      }
    }, 5000)
    const visible = (wid) => {
      try {
        return t.xdo(['search', '--onlyvisible', '--name', '.']).split('\n').includes(wid)
      } catch {
        return false
      }
    }
    ok(
      '...afterwards the keyboard focus is with the other program, and the new window is minimized, by the X server and the browser',
      t.xdo(['getwindowfocus']) === keeperWid &&
        agentsWid &&
        !visible(agentsWid) &&
        (await minimized(agents)) === true,
      `${t.xdo(['getwindowfocus'])} ${agentsWid}`,
    )
    await type('abcdefghijklmnopqrst')
    await sleep(300)
    ok(
      '...and every key typed after it was made reaches the other program',
      count('KeyPress') === during + 20,
      `${during} then ${count('KeyPress')}`,
    )

    // A real click before the window has been shown.
    const url = realUrl('agents')
    const tabId = (await m.call('open_tab', { url, agentsWindow: true })).json.tabId
    const ra = { tabId, ctx: await one(url), R: (name) => refOf(rs, 'button', name) }
    const rs = (await m.call('snapshot', { tabId })).text
    const events = async () => JSON.parse(await inPage(ra.ctx, 'JSON.stringify(window.events)'))
    const unshown = `Tab ${tabId}'s window is the agents' own, and it is minimized: a window that has never been shown doesn't get real clicks. If the user hasn't shown it since it was made, ask them to show it once; they can minimize it again afterwards.`
    r = await m.call('click', { ref: ra.R('Copy'), real: true })
    await sleep(300)
    ok(
      "a real click in the agents' window before it has been shown: it doesn't arrive, the page records no press, and the answer says why it may not have",
      ((r.isError && code(r) === 'NOT_REACHED') || (!r.isError && /got no press/.test(r.json.done))) &&
        r.text.includes(unshown) &&
        nothingPressed(await events()) &&
        !trustedOf(await events(), 'copy').some((e) => PRESS.includes(e)),
      `${r.text}\n${JSON.stringify(await events())}`,
    )
    ok(
      "...the keyboard focus hasn't moved, the window is still minimized, and the user's window still shows their tab",
      t.xdo(['getwindowfocus']) === keeperWid &&
        !visible(agentsWid) &&
        (await minimized(agents)) === true &&
        (await selectedIn(userWindow)) === userSelected,
      t.xdo(['getwindowfocus']),
    )

    // A dialog in it, still minimized and never shown. In its selected tab:
    // with this many tabs open, a background tab's dialog can't be tied to its
    // tab in any window (accessibility gives no page address for it).
    const durl = dialogsUrl('agents')
    const dtab = (await m.call('open_tab', { url: durl, agentsWindow: true, active: true })).json.tabId
    const dctx = await one(durl)
    r = await m.call('click', {
      ref: refOf((await m.call('snapshot', { tabId: dtab })).text, 'button', 'Ask confirm'),
    })
    ok(
      "a dialog opened in the agents' window is found",
      !r.isError && r.json.dialog?.kind === 'confirm' && r.json.dialog.message === 'Delete it?',
      r.text,
    )
    r = await m.call('handle_dialog', { tabId: dtab, accept: true, snapshot: 'diff' })
    ok(
      "...and answered: the page got true, the keyboard focus hasn't moved, the window is still minimized, and the user's window still shows their tab",
      r.json?.dialogClosed === true &&
        JSON.stringify(await results(dctx)) === '[["confirm",true]]' &&
        t.xdo(['getwindowfocus']) === keeperWid &&
        (await minimized(agents)) === true &&
        (await selectedIn(userWindow)) === userSelected,
      r.text,
    )
    ok(
      '...and its page, asked for with it, shows what the answer changed',
      /\+ .*- text: confirm: true/.test(r.page),
      r.text,
    )

    // Shown once, as the user would, then the other program focused again.
    t.xdo(['windowactivate', '--sync', agentsWid])
    ok("setup: the user showed the agents' window", await until(() => visible(agentsWid), 5000))
    t.xdo(['windowactivate', '--sync', keeperWid])
    ok('setup: and went back to the other program', t.xdo(['getwindowfocus']) === keeperWid)
    await inPage(ra.ctx, 'window.events = [], true')
    r = await m.call('click', { ref: ra.R('Copy'), real: true })
    let evs = await events()
    ok(
      'once the window has been shown, a real click in it reaches the element, with user activation',
      !r.isError &&
        pressed(evs, 'copy') &&
        JSON.stringify(got(evs, 'copy').find((e) => e[0] === 'activation')) === '["activation",true]' &&
        !r.text.includes(unshown),
      `${r.text}\n${JSON.stringify(evs)}`,
    )
    ok(
      "...the user's window still shows their tab, the result says the user is on it, and the keyboard focus stays with the other program",
      (await selectedIn(userWindow)) === userSelected &&
        r.json?.user === `is on tab ${userTab} now, not this one` &&
        t.xdo(['getwindowfocus']) === keeperWid,
      `${await selectedIn(userWindow)} ${t.xdo(['getwindowfocus'])}\n${r.text}`,
    )
    // A right click there: the browser's own menu opens in that window, and
    // is closed here by hand (press_key would take the keyboard).
    const agentsMenu = () =>
      t.onWindow(agents, `return win?.document.getElementById("contentAreaContextMenu")?.state ?? null`)
    await inPage(ra.ctx, 'window.events = [], true')
    r = await m.call('click', { ref: ra.R('Copy'), real: true, button: 'right' })
    evs = await events()
    ok(
      "a real right click in the agents' window, once shown: the button got the press and release and no click, the browser's own menu is open in that window (read in the browser), the result says so, and the keyboard focus stays with the other program",
      !r.isError &&
        r.json.received.join() === 'pointerdown,mousedown,contextmenu,pointerup,mouseup,auxclick' &&
        ['pointerdown', 'mousedown', 'pointerup', 'mouseup'].every((x) =>
          trustedOf(evs, 'copy').includes(x),
        ) &&
        !trustedOf(evs, 'copy').includes('click') &&
        (await until(async () => (await agentsMenu()) === 'open', 2000)) &&
        /^the page didn't cancel contextmenu; a menu of the browser's own is open for this tab/.test(
          r.json.contextMenu,
        ) &&
        t.xdo(['getwindowfocus']) === keeperWid &&
        (await selectedIn(userWindow)) === userSelected,
      `${r.text}\n${JSON.stringify(evs)}\n${await agentsMenu()}`,
    )
    await t.onWindow(
      agents,
      `win.document.getElementById("contentAreaContextMenu").hidePopup(); return true;`,
    )
    t.xdo(['windowminimize', '--sync', agentsWid])
    ok(
      'setup: the user minimized it again',
      await until(async () => !visible(agentsWid) && (await minimized(agents)) === true, 5000),
    )
    await inPage(ra.ctx, 'window.events = [], true')
    r = await m.call('click', { ref: ra.R('Copy'), real: true })
    evs = await events()
    ok(
      'minimized again after being shown: a real click in it reaches the element',
      !r.isError && pressed(evs, 'copy'),
      `${r.text}\n${JSON.stringify(evs)}`,
    )
    ok(
      "...the user's window still shows their tab, the agents' window stays minimized, and the keyboard focus with the other program",
      (await selectedIn(userWindow)) === userSelected &&
        !visible(agentsWid) &&
        t.xdo(['getwindowfocus']) === keeperWid,
      t.xdo(['getwindowfocus']),
    )

    ok(
      "...and the user's own keys all went to the other program meanwhile",
      count('KeyPress') === during + 20,
      `${during + 20} then ${count('KeyPress')}`,
    )

    // A real key in an agents' window never shown: it brings the window
    // forward and takes the keyboard, as in any window, and the result says
    // so. The browser counts such a window as focused already, so only the
    // X server knows it had to be brought forward. A new window, since the
    // first has been shown by now.
    await t.onWindow(agents, 'win.close(); return true;')
    ok(
      "setup: the user closed the agents' window",
      await until(
        async () => !(await m.call('list_tabs', { limit: 1 })).text.includes("agents' window"),
        5000,
      ),
    )
    t.xdo(['windowactivate', '--sync', keeperWid])
    const kr = await m.call('open_tab', { url: site.url('/page?title=Agents keys'), agentsWindow: true })
    const again = kr.json?.windowId
    const againWid = await until(() => {
      try {
        return t.xdo(['search', '--name', '^Agents keys']).split('\n')[0]
      } catch {
        return null
      }
    }, 5000)
    ok(
      "setup: a new agents' window, minimized, with the other program focused",
      !kr.isError &&
        againWid &&
        !visible(againWid) &&
        (await minimized(again)) === true &&
        t.xdo(['getwindowfocus']) === keeperWid,
      kr.text,
    )
    r = await m.call('press_key', { tabId: kr.json?.tabId, key: 'End' })
    ok(
      "press_key in an agents' window never shown: the result says its window was brought to the front, and it was",
      !r.isError &&
        /its window was brought to the front/.test(r.json.broughtForward ?? '') &&
        t.xdo(['getwindowfocus']) === againWid &&
        visible(againWid) &&
        (await minimized(again)) === false,
      `${r.text}\n${t.xdo(['getwindowfocus'])} ${againWid}`,
    )

    // Closed as the user would, so the rest runs as before.
    await t.onWindow(again, 'win.close(); return true;')
    xev.kill()
    keeper.kill()
  }

  // ---------- Zen in compact mode ----------
  t.addPrefs({
    'zen.view.compact.enable-at-startup': true,
    'zen.view.compact.hide-tabbar': true,
    'zen.view.compact.hide-toolbar': true,
  })
  await t.restart()
  m = await t.mcp()
  ok(
    'compact mode: Zen started with its tab strip and toolbar hidden',
    (await t.chromeEval(`document.documentElement.getAttribute("zen-compact-mode")`)) === 'true',
  )
  const cd = await dialogsTab('compact', true)
  r = await m.call('click', { ref: cd.R('Ask confirm') })
  ok('compact mode: a confirm is reported', r.json?.dialog?.kind === 'confirm', r.text)
  r = await m.call('handle_dialog', { tabId: cd.tabId, accept: true })
  ok(
    'compact mode: ...and answered',
    r.json?.dialogClosed && JSON.stringify(await results(cd.ctx)) === '[["confirm",true]]',
    r.text,
  )
  const cbg = await dialogsTab('compact-bg')
  await m.call('click', { ref: cbg.R('Ask prompt') })
  r = await m.call('handle_dialog', { tabId: cbg.tabId, accept: true, promptText: 'Compact' })
  ok(
    "compact mode: a background tab's prompt is filled",
    r.json?.dialogClosed && JSON.stringify(await results(cbg.ctx)) === '[["prompt","Compact"]]',
    r.text,
  )
  const ck = await keysTab('compact')
  await m.call('type', { ref: ck.field('Query'), text: 'compact keys' })
  r = await m.call('press_key', { tabId: ck.tabId, key: 'Enter' })
  ok(
    'compact mode: Enter reaches a field in a tab that started in the background',
    !r.isError &&
      /selected tab/.test(r.json.broughtForward) &&
      site.receipts.at(-1)?.query === '?q=compact+keys',
    `${r.text}\n${JSON.stringify(site.receipts.at(-1))}`,
  )

  // ---------- real clicks at a device pixel ratio of 1.5 ----------
  t.addPrefs({ 'layout.css.devPixelsPerPx': '1.5' })
  await t.restart()
  m = await t.mcp()
  // The real pointer away from the left of the window, where compact mode's
  // sidebar slides out over the page (a real click would then rightly not reach it).
  t.xdo(['mousemove', '1000', '600'])
  const rd = await realTab('ratio', true)
  ok(
    'setup: the page has 1.5 device pixels to the CSS pixel',
    (await inPage(rd.ctx, 'devicePixelRatio')) === 1.5,
  )
  for (const zoom of [1, 1.5]) {
    await m.call('browser_api', { method: 'tabs.setZoom', args: [rd.tabId, zoom] })
    await inPage(rd.ctx, 'scrollTo(0, 0), window.events = [], true')
    const s = (await m.call('snapshot', { tabId: rd.tabId })).text
    const results = []
    for (const ref of [
      refOf(s, 'button', 'Copy'),
      innerRef(s, 'Cross-site frame'),
      refOf(s, 'button', 'Far'),
    ])
      results.push(await m.call('click', { ref, real: true }))
    evs = await until(async () => {
      const e = await rd.events()
      return got(e, 'cross').some((x) => x[0] === 'click') && e
    }, 3000)
    ok(
      `at 1.5 device pixels to the CSS pixel${zoom !== 1 ? `, zoomed to ${zoom * 100}%` : ''}: real clicks reach a button, a button in a cross-site frame, and one far down the page`,
      results.every((x) => !x.isError) &&
        pressed(evs, 'copy') &&
        pressed(evs, 'far') &&
        got(evs, 'cross').some((e) => e[0] === 'click' && e[1] === true),
      `${results.map((x) => x.text).join('\n')}\n${JSON.stringify(evs)}`,
    )
  }
} finally {
  await t.teardown()
  site?.close()
}
console.log(`\n${((Date.now() - started) / 1000).toFixed(0)} s`)
console.log(failed ? `${failed} FAILED` : 'DESKTOP PASSED')
process.exit(failed ? 1 : 0)
