// scroll, end to end, for run.mjs: scrolls.html says which scroll events it got, and loads
// more rows as the end of its feed comes into view.
const refOf = (text, role, name) => new RegExp(`- ${role} "${name}"[^\\n]*?\\[ref=(e\\d+)\\]`).exec(text)?.[1]

export async function scrolls({ t, m, site, ok }) {
  const open = (query, active = true) =>
    m.call('open_tab', { url: site.url('/pages/scrolls.html?' + query), active, snapshot: 'full' })
  const run = async (tabId, expression) => (await m.call('evaluate', { tabId, expression })).json?.value
  async function scroll(args) {
    const start = Date.now()
    const r = await m.call('scroll', args)
    return { ...r, ms: Date.now() - start }
  }
  // What the page got and where it is since that was last asked for.
  const heard = (tabId) => run(tabId, 'heard.splice(0)')
  const show = (r, got) => `${r.ms} ms\n${r.text}\n${JSON.stringify(got)}`
  const tabs = []

  for (const [where, active] of [
    ['in the selected tab', true],
    ['in a background tab', false],
  ]) {
    const page = await open('show=feed', active)
    const { tabId } = page.json
    tabs.push(tabId)
    let r = await scroll({ tabId, to: 'down' })
    let got = await heard(tabId)
    const { up, down } = r.json?.more ?? {}
    ok(
      `scroll: a page goes down by most of a screenful and hears of it, ${where}`,
      r.json?.done === `scrolled the page down by ${up} px` &&
        r.json.verified === true &&
        up > 300 &&
        down > 300 &&
        JSON.stringify(got) === JSON.stringify([['page', true, up]]) &&
        r.json.observed.watchedMs < 400 &&
        r.ms < (active ? 600 : 1600),
      show(r, got),
    )
    r = await scroll({ tabId, to: 'bottom', snapshot: 'diff' })
    got = await heard(tabId)
    ok(
      `scroll: what a feed loads at its end comes back with that, ${where}`,
      r.json?.verified === true &&
        r.json.observed.domChanged === true &&
        r.json.more.down > 300 &&
        /\n\+ +- text: Row 61\n[^]*\n\+ +- text: Row 90\b/.test(r.page),
      show(r, got),
    )
    r = await scroll({ tabId, to: 'up' })
    ok(
      `scroll: a page goes up again, ${where}`,
      /^scrolled the page up by \d+ px$/.test(r.json?.done) && r.json.more.up > 300 && r.json.more.down > 300,
      show(r),
    )
    r = await scroll({ tabId, to: 'top' })
    const again = await scroll({ tabId, to: 'up' })
    ok(
      `scroll: at its top it says that there is no more, ${where}`,
      r.json?.more.up === 0 &&
        again.json?.done === 'nothing: the page is as far up as it goes' &&
        again.json.verified === true &&
        again.ms < 300,
      show(r) + show(again),
    )
  }

  // Two frames a second, as on a busy computer. The last one has just been.
  const slow = (await open('show=feed')).json.tabId
  tabs.push(slow)
  await t.chromeEval("(Services.prefs.setIntPref('layout.frame_rate', 2), true)")
  await run(slow, 'new Promise(requestAnimationFrame)')
  const late = await scroll({ tabId: slow, to: 'bottom', snapshot: 'diff' })
  await t.chromeEval("(Services.prefs.clearUserPref('layout.frame_rate'), true)")
  const then = await heard(slow)
  ok(
    "scroll: the page's next frame is waited for, however long it takes to come",
    late.json?.verified === true &&
      late.json.note === undefined &&
      late.ms > 250 &&
      late.ms < 1500 &&
      then[0]?.[1] === true &&
      /\n\+ +- text: Row 90\b/.test(late.page),
    show(late, then),
  )

  // Areas within a page, by the ref of something in them or of themselves.
  const page = await open('show=boxes+last')
  const { tabId } = page.json
  tabs.push(tabId)
  await run(tabId, 'heard.splice(0)')
  const list = refOf(page.page, 'list', 'List')
  let r = await scroll({ ref: list, to: 'down' })
  let got = await heard(tabId)
  ok(
    'scroll: an area scrolls by itself',
    r.json?.done === `scrolled ${list} down by 108 px` && JSON.stringify(got) === '[["list",true,108]]',
    show(r, got),
  )
  r = await scroll({ ref: refOf(page.page, 'list', 'Deaf'), to: 'down' })
  ok(
    'scroll: one whose events the page keeps to itself is over as soon',
    r.json?.verified === true && r.json.note === undefined && r.json.more.up === 108 && r.ms < 600,
    show(r),
  )
  r = await scroll({ ref: refOf(page.page, 'group', 'Huge'), to: 'bottom' })
  ok(
    'scroll: one of 16 million pixels goes to its end at once',
    r.json?.more.down === 0 && r.json.more.up > 15_990_000,
    show(r),
  )
  const chat = refOf(page.page, 'log', 'Chat')
  r = await scroll({ ref: chat, to: 'down' })
  const top = await scroll({ ref: chat, to: 'top' })
  got = await heard(tabId)
  ok(
    'scroll: one that counts from its bottom goes to its top',
    r.json?.done === `nothing: ${chat} is as far down as it goes` &&
      top.json?.more.up === 0 &&
      top.json.more.down === 480 &&
      JSON.stringify(got) === '[["chat",true,-480]]',
    show(r) + show(top, got),
  )
  const wide = refOf(page.page, 'button', 'Stretched')
  r = await scroll({ ref: wide, to: 'left' })
  const right = await scroll({ ref: wide, to: 'right' })
  ok(
    'scroll: the area around an element, one from right to left',
    r.json?.done === `scrolled the area around ${wide} left by 270 px` &&
      r.json.more.left === 1430 &&
      r.json.more.right === 270 &&
      right.json?.more.right === 0,
    show(r) + show(right),
  )
  await heard(tabId)
  const shadow = refOf(page.page, 'list', 'In the shadow')
  r = await scroll({ ref: shadow, to: 'bottom' })
  got = await heard(tabId)
  ok(
    'scroll: an area in a shadow tree hears of it',
    r.json?.more.down === 0 &&
      r.json.note === undefined &&
      r.ms < 600 &&
      JSON.stringify(got) === JSON.stringify([['shadow', true, r.json.more.up]]),
    show(r, got),
  )
  // What the user can't scroll stays, and the page around it goes.
  for (const [what, name] of [
    ['what only cuts off', 'In a cut box'],
    ['what shows all it holds', 'In a box that fits'],
    ['a shadow tree', 'Beside it'],
  ]) {
    await scroll({ tabId, to: 'top' })
    await heard(tabId)
    r = await scroll({ ref: refOf(page.page, 'button', name), to: 'down' })
    got = await heard(tabId)
    ok(
      `scroll: ${what} is no such area, but the page around it is`,
      /^scrolled the page down by/.test(r.json?.done) && got.length === 1 && got[0][0] === 'page',
      show(r, got),
    )
  }

  // Into view.
  const seen = (name) =>
    run(
      tabId,
      `(() => { const r = [...document.querySelectorAll('button')].find((b) => b.textContent === '${name}').getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight })()`,
    )
  await scroll({ tabId, to: 'top' })
  await heard(tabId)
  const before = await seen('Far down')
  r = await scroll({ ref: refOf(page.page, 'button', 'Far down') })
  got = await heard(tabId)
  ok(
    'scroll: an element comes into view',
    before === false &&
      (await seen('Far down')) === true &&
      r.json?.verified === true &&
      got.length === 1 &&
      got[0][1] === true,
    show(r, got),
  )
  r = await scroll({ ref: refOf(page.page, 'button', 'Covered') })
  ok(
    'scroll: one that is covered there is told',
    r.json?.verified === false && /something else covers it/.test(r.json.note),
    show(r),
  )
  await run(
    tabId,
    "document.querySelectorAll('button').forEach((b) => (b.hidden = b.textContent === 'Covered'))",
  )
  r = await scroll({ ref: refOf(page.page, 'button', 'Covered') })
  ok("scroll: a hidden one can't be", /can't scroll to e\d+: it's hidden/.test(r.text), show(r))

  // What loads as the end comes into view pushes what is after it out again.
  const last = await open('show=feed+last')
  tabs.push(last.json.tabId)
  r = await scroll({ ref: refOf(last.page, 'button', 'Far down') })
  ok(
    'scroll: an element that is out of view again by the end is told',
    r.json?.verified === false && /it's outside the visible area/.test(r.json.note),
    show(r),
  )

  // In a minimized window nothing is drawn.
  const apart = await m.call('open_tab', {
    url: site.url('/pages/scrolls.html?show=feed+last'),
    agentsWindow: true,
    snapshot: 'interactive',
  })
  r = await scroll({ tabId: apart.json.tabId, to: 'down' })
  got = await heard(apart.json.tabId)
  ok(
    'scroll: a page that is not drawn is told all the same, and at once',
    r.json?.verified === true &&
      /only by a scroll event sent from here.* window is minimized/.test(r.json.note) &&
      JSON.stringify(got[0]) === JSON.stringify(['page', false, r.json.more.up]) &&
      r.ms < 600,
    show(r, got),
  )
  r = await scroll({ ref: refOf(apart.page, 'button', 'Far down') })
  got = await heard(apart.json.tabId)
  ok(
    '...as one is in which an element comes into view',
    r.json?.verified === true &&
      /window is minimized/.test(r.json.note) &&
      got[0]?.[1] === false &&
      r.ms < 600,
    show(r, got),
  )
  // (Zen would keep it open without its tab, and new ones would go there.)
  await m.call('browser_api', { method: 'windows.remove', args: [apart.json.windowId] })

  // What scrolls without a ref.
  const middle = 'the area in the middle of the page'
  for (const [what, query, done] of [
    ['the page, whatever else does', 'show=pane+last', 'the page'],
    ["the area in its middle, if the page isn't to be scrolled", 'app&show=pane+last', middle],
    ['such an area in a shadow tree', 'app&show=deep', middle],
    ['the page in a frame there', 'app&show=frame', 'the page in a frame'],
    ["the area around such a frame, if that page doesn't", 'app&show=around', middle],
  ]) {
    const { tabId } = (await open(query)).json
    tabs.push(tabId)
    r = await scroll({ tabId, to: 'down', snapshot: 'diff' })
    ok(
      `scroll: ${what}`,
      new RegExp(`^scrolled ${done} down by \\d+ px$`).test(r.json?.done) && r.json.more.up > 50,
      show(r),
    )
  }
  const { tabId: still } = (await open('app&show=boxes')).json
  tabs.push(still)
  await run(still, "document.body.replaceChildren('Nothing')")
  r = await scroll({ tabId: still, to: 'down' })
  ok(
    'scroll: where nothing does, it says so',
    /neither the page nor what is in the middle of it scrolls down/.test(r.text),
    show(r),
  )
  for (const tabId of tabs) await m.call('close_tab', { tabId })
}
