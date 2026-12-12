// Real clicks with a button, modifiers or a count, through the real MCP
// server, in desktop.mjs's headed browser. Each is checked against the
// page's own record (window.log: every event with its button, detail and
// flags; frames post theirs to it), the browser's own windows and menus,
// and the X server, not the tool's word.
export async function realGestures({
  t,
  m,
  site,
  ok,
  one,
  inPage,
  allUrls,
  openDialogs,
  refOf,
  code,
  sleep,
  until,
}) {
  // The real pointer away from the page's menus.
  t.xdo(['mousemove', '1270', '890'])
  const gUrl = (q) => site.url(`/pages/real-gestures.html?${q}`)
  async function gTab(q, { url = gUrl(q), active = true } = {}) {
    const tabId = (await m.call('open_tab', { url, active })).json.tabId
    const ctx = await one(url)
    let s = ''
    const g = {
      tabId,
      url,
      ctx,
      async snap() {
        s = (await m.call('snapshot', { tabId })).text
        return s
      },
      R: (name, role = 'button') => refOf(s, role, name),
      log: async () => JSON.parse(await inPage(ctx, 'JSON.stringify(window.log)')),
      counts: async () => JSON.parse(await inPage(ctx, 'JSON.stringify(window.c)')),
      clear: () => inPage(ctx, 'window.log = [], true'),
    }
    await g.snap()
    return g
  }
  const HOVERS = new Set([
    'pointerover',
    'pointerenter',
    'mouseover',
    'mouseenter',
    'pointermove',
    'mousemove',
  ])
  // The trusted events after the hover that a document's element got (any element: target undefined).
  const presses = (log, target, doc = 'top') =>
    log.filter(
      (e) =>
        e.doc === doc && e.trusted && !HOVERS.has(e.type) && (target === undefined || e.target === target),
    )
  const types = (list) => list.map((e) => e.type).join()
  const flagsOf = (e) => ['alt', 'ctrl', 'meta', 'shift'].filter((k) => e[k]).join('+')
  const keysIn = (log) => log.filter((e) => e.type === 'keydown' || e.type === 'keyup')
  // The menu takes a key's press (and closes on Escape or Enter); the key's
  // release then goes to what has the focus, the page.
  const keyShape = (log) =>
    keysIn(log)
      .map((e) => `${e.trusted ? '' : 'untrusted '}${e.type}`)
      .join()
  const show = async (r, g) => `${r.text}\n${JSON.stringify(await g.log())}`
  // The browser's own context menu, read in each of its windows.
  const menuStates = () =>
    t.chromeEval(
      `[...Services.wm.getEnumerator("navigator:browser")].map((w) => w.document.getElementById("contentAreaContextMenu")?.state ?? null)`,
    )
  const menuOpen = async () => (await menuStates()).includes('open')
  const closeMenuByHand = () =>
    t.chromeEval(
      `(() => { for (const w of Services.wm.getEnumerator("navigator:browser")) w.document.getElementById("contentAreaContextMenu")?.hidePopup(); return true; })()`,
    )
  const pagePart = (r) => r.json?.contextMenu?.split('; ')[0]
  const tabUrl = async (tabId) =>
    (await m.call('browser_api', { method: 'tabs.get', args: [tabId] })).json?.url ?? ''
  const SIX = 'pointerdown,mousedown,contextmenu,pointerup,mouseup,auxclick'
  const LEFT = 'pointerdown,mousedown,pointerup,mouseup,click'
  let r
  let lg

  // ---------- the right button ----------
  let g = await gTab('right')
  await g.clear()
  r = await m.call('click', { ref: g.R('Own menu button'), real: true, button: 'right' })
  lg = await g.log()
  ok(
    'real right click on a button whose page shows a menu of its own: the button got the six trusted events, with button 2, in order',
    !r.isError &&
      types(presses(lg, 'own')) === SIX &&
      presses(lg, 'own').every((e) => e.button === 2) &&
      r.json.received.join() === SIX,
    await show(r, g),
  )
  ok(
    "...no trusted left click anywhere in the page, the page's menu shows, and no menu of the browser's is open (read in the browser)",
    !lg.some((e) => e.trusted && e.type === 'click') &&
      (await inPage(g.ctx, `getComputedStyle(document.getElementById("ownMenu")).display`)) === 'block' &&
      !(await menuOpen()),
    `${JSON.stringify(await menuStates())}\n${JSON.stringify(lg)}`,
  )
  ok(
    "...and the result says the page cancelled contextmenu, and that no menu of the browser's own was seen open",
    r.json?.contextMenu ===
      "the page cancelled contextmenu; no menu of the browser's own was seen open for this tab",
    r.text,
  )
  const wordings = [pagePart(r)]
  await g.snap()
  r = await m.call('click', { ref: g.R('Own menu item', 'menuitem'), real: true })
  ok('...its item takes a real click', !r.isError && (await g.counts()).ownItem === 1, await show(r, g))

  // The browser's own menu, left open.
  await g.clear()
  r = await m.call('click', { ref: g.R('Plain button'), real: true, button: 'right' })
  lg = await g.log()
  ok(
    "real right click on a plain button: the button got the six events, and the browser's own menu is open (read in the browser)",
    !r.isError && types(presses(lg, 'plain')) === SIX && (await until(menuOpen, 2000)),
    `${await show(r, g)}\n${JSON.stringify(await menuStates())}`,
  )
  ok(
    "...the result says the page didn't cancel contextmenu, that a menu of the browser's own is open for the tab, and how to close it",
    /^the page didn't cancel contextmenu; a menu of the browser's own is open for this tab \(last seen open\); .*press_key with Escape closes it, which brings this window to the front$/.test(
      r.json?.contextMenu ?? '',
    ),
    r.text,
  )
  wordings.push(pagePart(r))
  await sleep(500)
  ok(
    '...nothing was sent to close it: the page got no key, and the menu is still open',
    keysIn(await g.log()).length === 0 && (await menuOpen()),
    JSON.stringify(await g.log()),
  )

  // A real click on an element under the open menu.
  const [ux, uy] = await inPage(
    g.ctx,
    `(() => { const r = document.getElementById("under").getBoundingClientRect(); return [(mozInnerScreenX + r.left + r.width / 2) * devicePixelRatio, (mozInnerScreenY + r.top + r.height / 2) * devicePixelRatio]; })()`,
  )
  const box = await t.chromeEval(
    `(() => { const w = Services.wm.getMostRecentWindow("navigator:browser"); const r = w.document.getElementById("contentAreaContextMenu").getOuterScreenRect(); return [r.left * w.devicePixelRatio, r.top * w.devicePixelRatio, r.right * w.devicePixelRatio, r.bottom * w.devicePixelRatio]; })()`,
  )
  ok(
    'setup: the button Under the menu is under the open menu',
    ux > box[0] && ux < box[2] && uy > box[1] && uy < box[3],
    `${ux},${uy} ${JSON.stringify(box)}`,
  )
  await g.clear()
  r = await m.call('click', { ref: g.R('Under the menu'), real: true })
  await sleep(300)
  ok(
    "a real click on an element under the open menu is refused, saying a menu of the browser's own is open and that press_key with Escape closes it; nothing was pressed, and the menu is still open",
    r.isError &&
      code(r) === 'NOT_REACHED' &&
      /A menu of the browser's own was last seen open for this tab, and it takes the pointer while it is open: press_key with Escape closes it, which brings this window to the front\. Nothing was pressed or clicked\./.test(
        r.text,
      ) &&
      presses(await g.log()).length === 0 &&
      (await menuOpen()),
    `${await show(r, g)}\n${JSON.stringify(await menuStates())}`,
  )

  // press_key while it is open.
  r = await m.call('press_key', { tabId: g.tabId, key: 'Escape' })
  ok(
    "press_key Escape with the menu open: the menu closes, the page gets no keydown (only the key's release, after the menu closed), and the result says the menu was seen open, naming nothing that took the key and not claiming the page had the keyboard focus",
    !r.isError &&
      new RegExp(
        `^pressed Escape \\(\\w+\\): a real key event, sent to tab ${g.tabId}'s window while it was the window's selected tab\\. A menu of the browser's own was seen open in that window during this call, so what in the window took the key isn't known$`,
      ).test(r.json.done) &&
      !/keyboard focus in the page/.test(r.text) &&
      (await until(async () => !(await menuOpen()), 2000)) &&
      keyShape(await g.log()) === 'keyup',
    `${await show(r, g)}\n${JSON.stringify(await menuStates())}`,
  )
  await g.clear()
  r = await m.call('press_key', { tabId: g.tabId, key: 'Escape' })
  ok(
    '...a key pressed after it, with no menu open, answers as before and reaches the page',
    !r.isError &&
      /with the keyboard focus in the page$/.test(r.json.done) &&
      keyShape(await g.log()) === 'keydown,keyup',
    await show(r, g),
  )
  await g.clear()
  const linkBefore = (await allUrls()).filter((u) => u.includes('name=link&k=menu')).length
  await inPage(
    g.ctx,
    `document.getElementById("link").href = "/pages/real-catch.html?name=link&k=menu", true`,
  )
  r = await m.call('click', { ref: g.R('Gesture link', 'link'), real: true, button: 'right' })
  ok(
    "setup: a real right click on a link opens the browser's own menu",
    !r.isError && (await until(menuOpen, 2000)),
    r.text,
  )
  await g.clear()
  const down = await m.call('press_key', { tabId: g.tabId, key: 'ArrowDown' })
  const keysDown = keyShape(await g.log())
  const enter = await m.call('press_key', { tabId: g.tabId, key: 'Enter' })
  ok(
    "press_key ArrowDown, then Enter, choose in it: the link opens in a new tab (the menu's first item), the menu closes, the page got neither key's press (only Enter's release, after the menu closed), and both results say the menu was seen open",
    !down.isError &&
      !enter.isError &&
      [down, enter].every((x) =>
        /A menu of the browser's own was seen open in that window during this call/.test(x.json.done),
      ) &&
      (await until(
        async () => (await allUrls()).filter((u) => u.includes('name=link&k=menu')).length > linkBefore,
        5000,
      )) &&
      !(await menuOpen()) &&
      keysDown === '' &&
      keyShape(await g.log()) === 'keyup',
    `${down.text}\n${enter.text}\n${JSON.stringify(await allUrls())}\n${keysDown}\n${JSON.stringify(keysIn(await g.log()))}\n${JSON.stringify(await menuStates())}`,
  )

  // Shift: the browser doesn't ask the page.
  await m.call('browser_api', { method: 'tabs.update', args: [g.tabId, { active: true }] })
  await g.clear()
  await g.snap()
  r = await m.call('click', {
    ref: g.R('Own menu button'),
    real: true,
    button: 'right',
    modifiers: ['Shift'],
  })
  lg = await g.log()
  const shiftMenu = await until(menuOpen, 1000)
  ok(
    "real right click with Shift on the button whose page cancels contextmenu: the page got no contextmenu, the button got the other five events with Shift only, and the result says the element's record holds none",
    !r.isError &&
      !lg.some((e) => e.type === 'contextmenu') &&
      types(presses(lg, 'own')) === 'pointerdown,mousedown,pointerup,mouseup,auxclick' &&
      presses(lg, 'own').every((e) => flagsOf(e) === 'shift') &&
      /^the element's record is complete and holds no contextmenu \(with Shift held, the browser doesn't send it to the page\); /.test(
        r.json.contextMenu,
      ),
    await show(r, g),
  )
  ok(
    "...and what the result says of the browser's own menu agrees with the browser (it opens even here)",
    shiftMenu === /a menu of the browser's own is open for this tab/.test(r.json?.contextMenu ?? ''),
    `${shiftMenu} ${r.text}`,
  )
  wordings.push(pagePart(r))
  if (await menuOpen()) await m.call('press_key', { tabId: g.tabId, key: 'Escape' })

  // A page that goes away on contextmenu: its frame takes itself out.
  await g.snap()
  r = await m.call('click', { ref: g.R('Inner vanish'), real: true, button: 'right' })
  ok(
    "real right click on a button whose frame takes itself out of the page on contextmenu: the frame is gone, and the result says the page's contextmenu outcome could not be read",
    !r.isError &&
      /^the page's contextmenu outcome could not be read/.test(r.json?.contextMenu ?? '') &&
      (await inPage(g.ctx, `!document.querySelector('iframe[title="Vanishing frame"]')`)),
    await show(r, g),
  )
  wordings.push(pagePart(r))
  if (await menuOpen()) await m.call('press_key', { tabId: g.tabId, key: 'Escape' })
  ok(
    'the four outcomes of contextmenu have four different wordings',
    wordings.every(Boolean) && new Set(wordings).size === 4,
    JSON.stringify(wordings),
  )

  // ---------- the middle button ----------
  g = await gTab('middle')
  await g.clear()
  r = await m.call('click', { ref: g.R('Plain button'), real: true, button: 'middle' })
  lg = await g.log()
  ok(
    'real middle click: the button got five trusted events with button 1, ending in auxclick, and no click; the result says so',
    !r.isError &&
      types(presses(lg, 'plain')) === 'pointerdown,mousedown,pointerup,mouseup,auxclick' &&
      presses(lg, 'plain').every((e) => e.button === 1) &&
      r.json.received.join() === 'pointerdown,mousedown,pointerup,mouseup,auxclick' &&
      /^middle-clicked e\d+ with a real click: X11 button 2 /.test(r.json.done),
    await show(r, g),
  )
  ok(
    '...its observed has newWindowTabs, and none opened',
    Array.isArray(r.json?.observed?.newWindowTabs) && r.json.observed.newWindowTabs.length === 0,
    r.text,
  )
  await inPage(
    g.ctx,
    `document.getElementById("link").href = "/pages/real-catch.html?name=link&k=middle", true`,
  )
  r = await m.call('click', { ref: g.R('Gesture link', 'link'), real: true, button: 'middle' })
  let nt = r.json?.observed?.newTabs ?? []
  ok(
    'real middle click on a link: a background tab opens with it, listed in observed.newTabs; the page stays',
    !r.isError &&
      nt.length === 1 &&
      (await until(async () => (await tabUrl(nt[0].tabId)).includes('k=middle'), 5000)) &&
      (await m.call('browser_api', { method: 'tabs.get', args: [nt[0].tabId] })).json?.active === false &&
      (await t.selectedUrl()) === g.url &&
      r.json.observed.navigated === false,
    r.text,
  )
  // The primary selection, set in the test's own X session (by the test browser's own clipboard service).
  await t.chromeEval(
    `(() => { Cc["@mozilla.org/widget/clipboardhelper;1"].getService(Ci.nsIClipboardHelper).copyStringToClipboard("pasted words", Ci.nsIClipboard.kSelectionClipboard); return true; })()`,
  )
  r = await m.call('click', { ref: g.R('Paste field', 'textbox'), real: true, button: 'middle' })
  ok(
    'real middle click in a text field pastes the primary selection',
    !r.isError &&
      (await until(
        async () => (await inPage(g.ctx, `document.getElementById("field").value`)) === 'pasted words',
        3000,
      )),
    `${r.text}\n${await inPage(g.ctx, `document.getElementById("field").value`)}`,
  )

  // ---------- modifiers ----------
  g = await gTab('modifiers')
  let keys = 0
  for (const mods of [['Alt'], ['Control'], ['Meta'], ['Shift'], ['Control', 'Shift']]) {
    await g.clear()
    r = await m.call('click', { ref: g.R('Plain button'), real: true, modifiers: mods })
    lg = await g.log()
    keys += keysIn(lg).length
    const p = presses(lg, 'plain')
    const want = mods.map((k) => ({ Alt: 'alt', Control: 'ctrl', Meta: 'meta', Shift: 'shift' })[k]).join('+')
    ok(
      `real click with ${mods.join(' and ')}: the press, release and click carry ${want} and no other flag, and the note says nothing of the flags`,
      !r.isError &&
        types(p) === LEFT &&
        p.every((e) => flagsOf(e) === want) &&
        !/modifier flag/.test(r.json.note),
      await show(r, g),
    )
  }
  ok('...and no key event reached the page during them', keys === 0)
  await g.clear()
  r = await m.call('click', { ref: g.R('Plain button'), real: true })
  lg = await g.log()
  ok(
    'the plain real click after them carries no flag, and answers as before (received once each, no newWindowTabs)',
    !r.isError &&
      types(presses(lg, 'plain')) === LEFT &&
      presses(lg).every((e) => flagsOf(e) === '') &&
      r.json.received.join() === LEFT &&
      /^clicked e\d+ with a real click: X11 button press and release events/.test(r.json.done) &&
      !('newWindowTabs' in r.json.observed),
    await show(r, g),
  )
  await inPage(
    g.ctx,
    `document.getElementById("link").href = "/pages/real-catch.html?name=link&k=control", true`,
  )
  r = await m.call('click', { ref: g.R('Gesture link', 'link'), real: true, modifiers: ['Control'] })
  nt = r.json?.observed?.newTabs ?? []
  ok(
    'real Control click on a link: a background tab opens with it, listed in observed.newTabs; the page stays',
    !r.isError &&
      nt.length === 1 &&
      (await until(async () => (await tabUrl(nt[0].tabId)).includes('k=control'), 5000)) &&
      (await t.selectedUrl()) === g.url &&
      r.json.observed.navigated === false,
    r.text,
  )
  await inPage(
    g.ctx,
    `document.getElementById("link").href = "/pages/real-catch.html?name=link&k=shift", true`,
  )
  const windowsBefore = (await t.windows()).length
  r = await m.call('click', { ref: g.R('Gesture link', 'link'), real: true, modifiers: ['Shift'] })
  const nw = r.json?.observed?.newWindowTabs ?? []
  ok(
    'real Shift click on a link: a window opens with it (seen in the browser), listed in observed.newWindowTabs and not in newTabs',
    !r.isError &&
      nw.length === 1 &&
      (r.json.observed.newTabs ?? []).length === 0 &&
      (await until(async () => (await tabUrl(nw[0].tabId)).includes('k=shift'), 5000)) &&
      (await t.windows()).length === windowsBefore + 1,
    `${r.text}\n${JSON.stringify(await t.windows())}`,
  )
  if (nw[0]) {
    const w = (await m.call('browser_api', { method: 'tabs.get', args: [nw[0].tabId] })).json?.windowId
    await m.call('browser_api', { method: 'windows.remove', args: [w] })
    await until(async () => (await t.windows()).length === windowsBefore, 5000)
  }
  // ---------- the double click (two pairs, checked between them by what the browser shows) ----------
  const gaps = []
  const gapOf = (x) => {
    const n = /the second (\d+) ms after the first/.exec(x.json?.done ?? '')?.[1]
    if (n) gaps.push(Number(n))
  }
  // GTK counts a press within twice the double-click time (here 800 ms) of
  // a double click's first press, at the same point, as a third click: so
  // separate double clicks here are a second apart.
  const apart = () => sleep(1000)
  const twoAndDbl = (list) =>
    types(list) === `${LEFT},${LEFT},dblclick` &&
    list
      .filter((e) => e.type === 'click')
      .map((e) => e.detail)
      .join() === '1,2' &&
    list.at(-1).detail === 2
  g = await gTab('double')
  for (let i = 0; i < 3; i++) {
    await g.clear()
    await apart()
    r = await m.call('click', { ref: g.R('Stable button'), real: true, count: 2 })
    lg = await g.log()
    gapOf(r)
    ok(
      `real double click on a stable button (${i + 1} of 3): two trusted clicks (detail 1, 2) and a trusted dblclick with detail 2 on it, its handler ran, and the result says double click`,
      !r.isError &&
        twoAndDbl(presses(lg, 'stable')) &&
        (await g.counts()).stableDbl === i + 1 &&
        /^double-clicked e\d+ with a real double click/.test(r.json.done) &&
        r.json.received.join() === `${LEFT},${LEFT},dblclick`,
      await show(r, g),
    )
  }
  for (const name of ['same', 'cross', 'nested']) {
    await g.clear()
    await apart()
    r = await m.call('click', { ref: g.R(`Inner ${name}`), real: true, count: 2 })
    lg =
      (await until(async () => {
        const l = await g.log()
        return presses(l, 'inner', name).some((e) => e.type === 'dblclick') && l
      }, 3000)) || (await g.log())
    gapOf(r)
    ok(
      `real double click on a button ${name === 'nested' ? 'two frames down' : `in a ${name === 'same' ? 'same-site' : 'cross-site'} frame`}: two trusted clicks and a trusted dblclick with detail 2 there, and the result says double click`,
      !r.isError &&
        twoAndDbl(presses(lg, 'inner', name)) &&
        /^double-clicked e\d+ with a real double click/.test(r.json.done),
      await show(r, g),
    )
  }
  // Two separate real clicks a moment apart are still two single clicks.
  await g.clear()
  await apart()
  for (let i = 0; i < 2; i++) await m.call('click', { ref: g.R('Stable button'), real: true, button: 'left' })
  lg = await g.log()
  ok(
    'two separate real clicks with a button given, a moment apart, are two single clicks (detail 1, 1), and no dblclick',
    presses(lg, 'stable')
      .filter((e) => e.type === 'click')
      .map((e) => e.detail)
      .join() === '1,1' && !lg.some((e) => e.type === 'dblclick'),
    JSON.stringify(presses(lg)),
  )

  // What the first click changes at the point: the second press goes to whatever is there by then.
  await g.clear()
  await apart()
  r = await m.call('click', { ref: g.R('Redrawn cell'), real: true, count: 2 })
  lg = await g.log()
  gapOf(r)
  ok(
    "real double click on a cell its page redraws on the first click: both pairs sent, the page's dblclick handler ran on the new cell, and the result says the ref got one click and claims no double click on it",
    !r.isError &&
      /sent both press and release pairs/.test(r.json.done) &&
      /record shows one click and no dblclick: no double click was observed on it$/.test(r.json.done) &&
      (await g.counts()).cellNewDbl === 1 &&
      presses(lg, 'cellNew').some((e) => e.type === 'dblclick' && e.detail === 2),
    await show(r, g),
  )
  await g.clear()
  await apart()
  r = await m.call('click', { ref: g.R('Swapped button'), real: true, count: 2 })
  lg = await g.log()
  gapOf(r)
  ok(
    'real double click on a button swapped for another on its first click: the other got the second press and the dblclick, and the result claims no double click on the ref',
    !r.isError &&
      presses(lg, 'swapNew').some((e) => e.type === 'mousedown' && e.detail === 2) &&
      (await g.counts()).swapNewDbl === 1 &&
      /no double click was observed on it$/.test(r.json.done) &&
      !/^double-clicked/.test(r.json.done),
    await show(r, g),
  )
  await g.clear()
  await apart()
  r = await m.call('click', { ref: g.R('Framer'), real: true, count: 2 })
  lg =
    (await until(async () => {
      const l = await g.log()
      return presses(l, undefined, 'framer').length && l
    }, 3000)) || (await g.log())
  gapOf(r)
  ok(
    "real double click on a button whose first click shows a frame over it: the frame's document got the second press, and the result claims no double click on the ref",
    !r.isError &&
      presses(lg, undefined, 'framer').some((e) => e.type === 'mousedown') &&
      types(presses(lg, 'framer')) === LEFT &&
      /no double click was observed on it$/.test(r.json.done),
    await show(r, g),
  )

  // Stopped after one pair: the first click leaves the page or opens another.
  const stoppedBy = (x, why) =>
    !x.isError &&
    /sent one of the two press and release pairs/.test(x.json.done) &&
    new RegExp(`The second pair wasn't sent: ${why}$`).test(x.json.done)
  const catchLog = async (url) => JSON.parse(await inPage(await one(url), 'JSON.stringify(window.log)'))
  const k = Date.now()
  g = await gTab('link')
  let target = site.url(`/pages/real-catch.html?name=link&k=${k}`)
  await inPage(g.ctx, `document.getElementById("link").href = ${JSON.stringify(target)}, true`)
  r = await m.call('click', { ref: g.R('Gesture link', 'link'), real: true, count: 2 })
  ok(
    'real double click on a link: stopped after one pair by the navigation, and the page it opened records nothing',
    stoppedBy(r, 'a navigation of the tab began') &&
      (await until(async () => (await allUrls()).includes(target), 5000)) &&
      (await sleep(300), (await catchLog(target)).length === 0),
    r.text,
  )
  const before = site.url(`/pages/real-catch.html?name=before&k=${k}`)
  g = await gTab('back', { url: before })
  await m.call('navigate', { tabId: g.tabId, url: gUrl('back') })
  const gb = { ...g, url: gUrl('back'), ctx: await one(gUrl('back')) }
  const sb = (await m.call('snapshot', { tabId: g.tabId })).text
  r = await m.call('click', { ref: refOf(sb, 'button', 'Go back'), real: true, count: 2 })
  ok(
    'real double click on a button that goes back: stopped after one pair by the navigation, and the page it went back to records nothing',
    stoppedBy(r, 'a navigation of the tab began') &&
      (await until(async () => (await t.selectedUrl()) === before, 5000)) &&
      (await sleep(300), (await catchLog(before)).length === 0),
    `${r.text}\n${gb.url}`,
  )
  g = await gTab('open')
  target = site.url(`/pages/real-catch.html?name=popup&k=${k}`)
  await inPage(
    g.ctx,
    `document.getElementById("winOpen").onclick = () => window.open(${JSON.stringify(target)}), true`,
  )
  r = await m.call('click', { ref: g.R('Open a window'), real: true, count: 2 })
  // The new tab is selected at once, so that is what stops it (the first check made).
  const newTab = (tabId) =>
    `(another tab of tab ${tabId}'s window was selected|tab \\d+ opened since the first click began)`
  ok(
    'real double click on a button that calls window.open: stopped after one pair by the tab that opened (selected at once), and that page records nothing',
    stoppedBy(r, newTab(g.tabId)) &&
      (await until(async () => (await allUrls()).filter((u) => u === target).length === 1, 5000)) &&
      (await sleep(300), (await catchLog(target)).length === 0),
    `${r.text}\n${JSON.stringify(await allUrls())}`,
  )
  g = await gTab('blank')
  target = site.url(`/pages/real-catch.html?name=blank&k=${k}`)
  await inPage(g.ctx, `document.getElementById("blank").href = ${JSON.stringify(target)}, true`)
  r = await m.call('click', { ref: g.R('Gesture blank link', 'link'), real: true, count: 2 })
  ok(
    'real double click on a target=_blank link: stopped after one pair by the tab that opened (selected at once), and that page records nothing',
    stoppedBy(r, newTab(g.tabId)) &&
      (await until(async () => (await allUrls()).filter((u) => u === target).length === 1, 5000)) &&
      (await sleep(300), (await catchLog(target)).length === 0),
    `${r.text}\n${JSON.stringify(await allUrls())}`,
  )

  // An alert whose OK button comes up under the click. Where it comes up:
  // one plain real click opens it, and its OK button is read in the browser.
  g = await gTab('alert-where')
  await m.call('click', { ref: g.R('Alerter'), real: true })
  const okAt = await until(
    () =>
      t.chromeEval(
        `(() => { const w = Services.wm.getMostRecentWindow("navigator:browser"); const f = [...w.gBrowser.selectedBrowser.closest(".browserSidebarContainer").querySelectorAll(".dialogFrame")].find((x) => /commonDialog/.test(x.contentDocument?.documentURI ?? "")); const b = f?.contentDocument.getElementById("commonDialog")?.getButton("accept"); if (!b) return null; const r = b.getBoundingClientRect(); return [b.screenX + r.width / 2, b.screenY + r.height / 2]; })()`,
      ),
    5000,
  )
  await m.call('handle_dialog', { tabId: g.tabId, accept: true })
  const [sx, sy, ratio] = await inPage(g.ctx, '[mozInnerScreenX, mozInnerScreenY, devicePixelRatio]')
  ok("setup: the alert's OK button was found", Array.isArray(okAt), JSON.stringify(okAt))
  if (Array.isArray(okAt)) {
    g = await gTab(`alert&at=${Math.round(okAt[0] - sx)},${Math.round(okAt[1] - sy)}`)
    const [ax, ay] = await inPage(
      g.ctx,
      `(() => { const r = document.getElementById("alerter").getBoundingClientRect(); return [Math.round((mozInnerScreenX + r.left + r.width / 2) * devicePixelRatio), Math.round((mozInnerScreenY + r.top + r.height / 2) * devicePixelRatio)]; })()`,
    )
    ok(
      "setup: the Alerter's middle is where the OK button comes up",
      Math.abs(ax - okAt[0] * ratio) <= 3 && Math.abs(ay - okAt[1] * ratio) <= 3,
      `${ax},${ay} ${JSON.stringify(okAt)}`,
    )
    r = await m.call('click', { ref: g.R('Alerter'), real: true, count: 2 })
    gapOf(r)
    await sleep(1000)
    ok(
      'real double click whose first click opens an alert with its OK button under the click: the alert stays open, and the result carries it',
      r.json?.dialog?.kind === 'alert' && (await openDialogs()).includes(g.url),
      `${r.text}\n${JSON.stringify(await openDialogs())}`,
    )
    await m.call('handle_dialog', { tabId: g.tabId, accept: true })
  }
  // An address that changes in place: a route change that redraws the page
  // puts another control at the point, which the second press would press.
  await sleep(1000)
  g = await gTab('route')
  await inPage(
    g.ctx,
    `document.getElementById("stable").onclick = () => { history.pushState({}, "", "?route=2"); const n = Object.assign(document.createElement("button"), { id: "confirm", textContent: "Confirm" }); n.onclick = () => (c.confirmed = (c.confirmed ?? 0) + 1); document.getElementById("stable").replaceWith(n); }, true`,
  )
  r = await m.call('click', { ref: g.R('Stable button'), real: true, count: 2 })
  await sleep(300)
  lg = await g.log()
  ok(
    'real double click on a button whose click changes the address in place and puts a Confirm button there: stopped after one pair, and Confirm gets nothing',
    stoppedBy(
      r,
      'the address changed in place after the first click \\(a #fragment or a route change\\), so what is at the point may have changed',
    ) &&
      presses(lg, 'confirm').length === 0 &&
      !(await g.counts()).confirmed &&
      types(presses(lg, 'stable')) === LEFT,
    await show(r, g),
  )
  // A page that only keeps its selection in the address: the first call
  // stops, and a second, when the address no longer changes, is the double click.
  await sleep(1000)
  g = await gTab('selection')
  await inPage(
    g.ctx,
    `document.getElementById("stable").addEventListener("click", () => history.replaceState({}, "", "?selection&sel=1")), true`,
  )
  r = await m.call('click', { ref: g.R('Stable button'), real: true, count: 2 })
  const firstCall = stoppedBy(r, 'the address changed in place after the first click .*')
  await sleep(1000)
  await g.snap()
  const r2 = await m.call('click', { ref: g.R('Stable button'), real: true, count: 2 })
  ok(
    'real double click on a button that keeps its selection in the address: the first call stops after one pair, and a second call is the double click',
    firstCall &&
      !r2.isError &&
      /^double-clicked e\d+ with a real double click/.test(r2.json.done) &&
      (await g.counts()).stableDbl === 1,
    `${r.text}\n${r2.text}`,
  )

  // A contextmenu handler that asks in a dialog before it decides.
  g = await gTab('asks')
  await inPage(
    g.ctx,
    `document.getElementById("plain").addEventListener("contextmenu", (e) => { if (confirm("Own menu?")) e.preventDefault(); }), true`,
  )
  r = await m.call('click', { ref: g.R('Plain button'), real: true, button: 'right' })
  ok(
    "real right click whose contextmenu handler waits on a dialog: the result carries the dialog and says the outcome could not be read, not that the page didn't cancel it",
    r.json?.dialog?.kind === 'confirm' &&
      /^the page's contextmenu outcome could not be read \(its handlers were still running/.test(
        r.json?.contextMenu ?? '',
      ),
    r.text,
  )
  await m.call('handle_dialog', { tabId: g.tabId, accept: true })
  await sleep(500)
  ok(
    "...answered with OK, the page cancels it, and no menu of the browser's own opens",
    !(await menuOpen()),
    JSON.stringify(await menuStates()),
  )

  // A press alone is no click: a button that takes itself away on pointerdown.
  g = await gTab('leaves')
  await inPage(
    g.ctx,
    `document.getElementById("plain").addEventListener("pointerdown", (e) => e.target.remove()), true`,
  )
  r = await m.call('click', { ref: g.R('Plain button'), real: true, button: 'middle' })
  ok(
    "real middle click on a button that removes itself on pointerdown: the result says what was sent and that the element got pointerdown but no auxclick, and doesn't say middle-clicked",
    !r.isError &&
      r.json.received.join() === 'pointerdown' &&
      /^a real middle-button press and release \(X11 events\) were sent to e\d+'s window .* the element got pointerdown but no auxclick$/.test(
        r.json.done,
      ) &&
      !/middle-clicked/.test(r.json.done),
    await show(r, g),
  )

  // Under --no-activate the way to close the browser's menu is said with its condition.
  const quiet = await t.mcp(['--no-activate'])
  g = await gTab('quiet')
  r = await quiet.call('click', { ref: g.R('Plain button'), real: true, button: 'right' })
  ok(
    "real right click from a --no-activate server: the browser's menu is open, and the result says Escape closes it only while this window has the keyboard",
    !r.isError &&
      (await until(menuOpen, 2000)) &&
      /press_key with Escape closes it only while this window has the keyboard: this MCP server was started with --no-activate, so it brings no window forward, and otherwise the user has to close it$/.test(
        r.json?.contextMenu ?? '',
      ),
    r.text,
  )
  await closeMenuByHand()

  // A page that stops answering is said to have stopped answering, not to have gone away.
  g = await gTab('busy')
  await inPage(
    g.ctx,
    `document.getElementById("plain").addEventListener("contextmenu", () => { const end = performance.now() + 6500; while (performance.now() < end); }), true`,
  )
  r = await m.call('click', { ref: g.R('Plain button'), real: true, button: 'right' }, { ms: 40_000 })
  ok(
    'real right click whose contextmenu handler keeps the page busy for 6.5 s: the result says the page stopped answering, not that it navigated or closed',
    !r.isError &&
      /its page stopped answering \(it may be busy, or waiting on a dialog\) before it could be asked for the rest/.test(
        r.json.done,
      ) &&
      !/went away|navigated or closed/.test(r.json.done) &&
      /^the page's contextmenu outcome could not be read \(its page stopped answering/.test(
        r.json?.contextMenu ?? '',
      ) &&
      (await inPage(g.ctx, 'location.search')) === '?busy',
    r.text,
  )
  if (await menuOpen()) await closeMenuByHand()

  console.log(
    `note: a real double click's second pair went ${gaps.join(', ')} ms after the first (the add-on's own clock, dispatch to dispatch)`,
  )
  if (await menuOpen()) await closeMenuByHand()
}
