// The pointer over elements, end to end, for run.mjs: hover.html shows things as the pointer
// comes to them, and records what it hears of it.
export async function hovers({ m, site, ok }) {
  const url = site.url('/pages/hover.html')
  const { json, page } = await m.call('open_tab', { url, active: true, snapshot: 'full' })
  const { tabId } = json
  const refIn = (text, role, name) =>
    new RegExp(`- ${role}${name ? ` "${name}"` : ''} \\[ref=(e\\d+)\\]`).exec(text ?? '')?.[1]
  const run = async (expression, of = tabId) =>
    (await m.call('evaluate', { tabId: of, expression })).json?.value
  // What a call with the pointer over it came to, and what the page heard of that.
  async function over(ref, more = {}, tool = 'hover') {
    await run('moves.length = clicks.length = 0')
    const r = await m.call(tool, { ref, snapshot: 'diff', ...more })
    const then = await run('({ moves, clicks, top: scrollY })')
    return { ...r, ...then, show: `${r.text}\n${r.page}\n${JSON.stringify(then)}` }
  }
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)
  const on = (role, name) => refIn(page, role, name)
  let r

  await run('scrollTo(0, 5)')
  r = await over(on('link', 'Scripted menu'))
  const second = refIn(r.page, 'link', 'Second item')
  ok(
    'hover: a menu that the page opens for the pointer is there with the answer',
    /^put the pointer over e\d+: synthetic pointer and mouse events at its centre$/.test(r.json?.done) &&
      !!second &&
      r.json.verified === false &&
      r.json.observed.domChanged === true &&
      r.json.note === "The page's scripts are told of it, but its styles (:hover) don't follow it.",
    r.show,
  )
  r = await over(second, { snapshot: 'full' }, 'click')
  const left = r.moves.filter(([type]) => /leave$/.test(type)).map(([, what]) => what)
  ok(
    'hover: an item of that menu is clicked with the pointer going there inside the menu, which stays open, and nothing scrolled',
    same(r.clicks, [['second', 5]]) &&
      refIn(r.page, 'link', 'Second item') === second &&
      same([...new Set(left)], ['b', 'onelink']),
    r.show,
  )

  // As Firefox tells it of a mouse (the desktop suite has the same for real).
  r = await over(on('link', 'Other menu'))
  const kinds = [
    ['out', 'second', 'a'],
    ...['second', 'div', 'one'].map((n) => ['leave', n, 'a']),
    ['over', 'a', 'second'],
    ...['two', 'a'].map((n) => ['enter', n, 'second']),
    ['move', 'a', null],
  ]
  ok(
    'hover: the page is told what the pointer leaves, comes to and moves on, and the menu it left closes',
    same(
      r.moves.map((e) => e.slice(0, 4)),
      ['pointer', 'mouse'].flatMap((kind) => kinds.map(([what, ...of]) => [kind + what, ...of, false])),
    ) &&
      /^\+.*link "Third item"/m.test(r.page) &&
      /^-.*link "Second item"/m.test(r.page),
    r.show,
  )
  const rest = (type) => r.moves.find((e) => e[0] === type)?.[6]
  const [alone, wide] = [false, true].map((v) => `bubbles ${v}, cancelable ${v}, composed ${v}`)
  const pointer = 'pointerId 0, pointerType mouse, isPrimary true, width 1, height 1'
  ok(
    'hover: ...with the events that a mouse gives',
    rest('pointerenter').startsWith(`${alone}, button -1, buttons 0, detail 0,`) &&
      rest('mouseleave').startsWith(`${alone}, button 0, buttons 0, detail 0,`) &&
      rest('pointermove').startsWith(`${wide}, button -1, buttons 0, detail 0,`) &&
      rest('pointermove').includes(pointer) &&
      r.moves.every((e) => e[6].includes('screen 0,0, view true')),
    r.show,
  )
  r = await over(on('link', 'Other menu'), { at: [3, 4] })
  ok(
    'hover: on the element it is over already, it only moves',
    same(
      r.moves.map((e) => e[0]),
      ['pointermove', 'mousemove'],
    ) && /mouse events at 3, 4 in it$/.test(r.json?.done),
    r.show,
  )

  r = await over(on('generic', 'tip'))
  const shown = /^\+.*tooltip "What it means"/m.test(r.page)
  r = await over(on('canvas'), { at: [10, 20] })
  ok(
    'hover: a tip that hangs on where the pointer comes from and goes to shows, and goes',
    shown && /^-.*tooltip "What it means"/m.test(r.page),
    r.show,
  )
  ok(
    'hover: with at, it is over that point of the element',
    same(r.moves.at(-1).slice(0, 6), ['mousemove', 'canvas', null, false, 7, 17]) &&
      /at 10, 20 in it$/.test(r.json?.done),
    r.show,
  )
  r = await over(on('button', 'Late menu'))
  ok(
    'hover: what shows only a while later is waited for',
    /^\+.*Late item/m.test(r.page) && r.json.observed.watchedMs >= 300 && r.json.observed.watchedMs < 1500,
    r.show,
  )

  r = await over(on('link', 'Styled menu'))
  ok(
    "hover: what only the page's styles show for the pointer doesn't show, and the note says what does that",
    !/First item/.test(r.page) && / If something should show, use real: true\.$/.test(r.json?.note),
    r.show,
  )
  r = await over(on('button', 'Under'))
  ok(
    'hover: over what is covered it is refused, and the page hears nothing',
    r.isError &&
      /the pointer wasn't put over e\d+: something else covers it \(a <div>\)\.$/.test(r.text) &&
      !r.moves.length,
    r.show,
  )
  r = await over(on('button', 'Far away'))
  ok(
    'hover: what is far down the page is scrolled to first',
    /^\+.*Came to it/m.test(r.page) && r.top > 1000,
    r.show,
  )
  // Only the upper edge of the button is in view, then the bar covers a link.
  await run('scrollTo(0, 2505 - innerHeight)')
  r = await over(on('button', 'Far away'))
  await run('scrollTo(0, 30)')
  const link = await over(on('link', 'Other menu'))
  ok(
    'hover: what the pointer gets to only once it is scrolled is: its middle was out of view, or covered',
    /at its centre$/.test(r.json?.done) && /at its centre$/.test(link.json?.done) && link.top === 0,
    `${r.show}\n${link.show}`,
  )
  r = await m.call('hover', { ref: second })
  ok(
    'hover: over what is hidden it is refused',
    r.isError && /can't put the pointer over e\d+: it's hidden\. Nothing was done\.$/.test(r.text),
    r.text,
  )

  // In a frame, with the page around it scrolled away: it is scrolled into view there too.
  const inside = on('button', 'In the frame')
  const heard = `(() => { window.heard = []; for (const type of ['mouseenter', 'pointermove']) addEventListener(type, (e) => heard.push(type + ' ' + e.target.localName), true) })()`
  await m.call('evaluate', { ref: inside, expression: heard })
  r = await over(inside)
  const { value } = (await m.call('evaluate', { ref: inside, expression: 'heard' })).json
  ok(
    'hover: over what is in a frame, which comes into view for it',
    !r.isError && value.includes('mouseenter button') && value.includes('pointermove button') && r.top < 1000,
    `${r.show}\n${value}`,
  )

  // What it is over leaves the page: it comes from what that was in.
  await over(on('link', 'Scripted menu'))
  await run(`(() => {
    const link = document.getElementById('onelink')
    link.onpointerleave = () => moves.push(['left, though it is gone'])
    link.remove()
  })()`)
  r = await over(on('link', 'Other menu'))
  ok(
    'hover: from where something was that has left the page',
    same(
      r.moves.slice(0, 4).map((e) => e.slice(0, 3)),
      [
        ['pointerout', 'one', 'a'],
        ['pointerleave', 'one', 'a'],
        ['pointerover', 'a', 'one'],
        ['pointerenter', 'two', 'one'],
      ],
    ),
    r.show,
  )

  const back = await m.call('open_tab', { url, snapshot: 'full' })
  r = await m.call('hover', { ref: refIn(back.page, 'link', 'Scripted menu'), snapshot: 'diff' })
  const active = (await run('document.visibilityState')) === 'visible'
  ok(
    'hover: works in a tab in the background, which stays there',
    /^\+.*link "Second item"/m.test(r.page) && active && r.json.broughtForward === undefined,
    `${r.text}\n${r.page}`,
  )
  for (const id of [tabId, back.json.tabId]) await m.call('close_tab', { tabId: id })
}
