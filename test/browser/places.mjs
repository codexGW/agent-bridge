// Where clicks land, end to end, for run.mjs: places.html records what was under each event
// it got, and where in that.
export async function places({ m, site, ok }) {
  const url = site.url('/pages/places.html')
  const { json, page } = await m.call('open_tab', { url, active: true, snapshot: 'full' })
  const { tabId } = json
  const refOf = (role, name) =>
    new RegExp(`- ${role}${name ? ` "${name}"` : ''} \\[ref=(e\\d+)\\]`).exec(page)?.[1]
  const run = async (expression) => (await m.call('evaluate', { tabId, expression })).json?.value
  const state = `({ got, hash: location.hash, top: scrollY, checked: [...document.querySelectorAll('input:checked')].map((x) => x.id).join() })`
  // What a call came to in the page, which starts afresh.
  async function on(role, name, more = {}, tool = 'click') {
    await run(`got = []; history.replaceState(null, '', location.pathname); scrollTo(0, 0);
      document.getElementById('veil').hidden = true;
      for (const x of document.querySelectorAll('input')) x.checked = false`)
    const r = await m.call(tool, { ref: refOf(role, name), ...more })
    const then = await run(state)
    const of = (type) => then.got.filter((e) => e[0] === type).map((e) => e.slice(1))
    return { ...r, ...then, of, show: `${r.text}\n${JSON.stringify(then)}` }
  }
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)
  let r

  for (const [name, hash, where, what] of [
    [
      'a link that wraps',
      '#wrapped',
      /at \d+(\.\d)?, \d+(\.\d)? in it/,
      'one whose middle is on text around it',
    ],
    ['first link that wraps', '#first', /at \d+(\.\d)?, \d+(\.\d)? in it/, 'one whose middle is on another'],
    ['Floats', '#floats', /at its centre/, 'one that holds only what floats'],
    ['Placed', '#placed', /at its centre/, 'one that holds only what is placed elsewhere'],
    ['No box', '#nobox', /at its centre/, 'one without a box, far down the page'],
  ]) {
    r = await on('link', name)
    ok(
      `places: a link is clicked where it shows: ${what}`,
      r.hash === hash && where.test(r.json?.done),
      r.show,
    )
  }

  for (const [role, name, target, where, what] of [
    [
      'generic',
      'Card',
      'card',
      /at \d+(\.\d)?, \d+(\.\d)? in it,/,
      'a card, not on the button in its middle',
    ],
    ['row', '', 'td', /at \d+(\.\d)?, \d+(\.\d)? in it,/, 'a row, not on the link in its middle'],
    [
      'generic',
      'Custom card',
      'custom',
      /at \d+(\.\d)?, \d+(\.\d)? in it,/,
      "a card, not on the page's own kind of button in its middle",
    ],
    ['button', 'Edge', 'edge', /at 80, 15 in it,/, 'a button of which only the end is in view: there'],
    [
      'generic',
      'Full card',
      'remove',
      /at its centre, on a <button> there,/,
      'a card that only shows a button: there',
    ],
  ]) {
    r = await on(role, name)
    ok(
      `places: a click on ${what}`,
      same(
        r.of('click').map((e) => e[0]),
        [target],
      ) &&
        r.hash === '' &&
        where.test(r.json?.done),
      r.show,
    )
  }

  for (const [role, name, why, what] of [
    [
      'generic',
      'Covered card',
      'something else covers it (a <p>)',
      'a card, and not on a button in it instead',
    ],
    [
      'checkbox',
      'Under another',
      'something else covers it (a <label>)',
      'a checkbox under the label of another',
    ],
    ['link', 'Skip', "it's outside the visible area", 'a link that is never in view'],
    ['link', 'Empty', 'it has no visible size', 'a link that shows nothing'],
  ]) {
    r = await on(role, name)
    ok(
      `places: a click is refused on ${what}`,
      r.isError && r.text.includes(`wasn't clicked: ${why}.`) && !r.got.length && !r.checked,
      r.show,
    )
  }

  // As the pointer comes to it, something else is there.
  for (const [role, name, id, what] of [
    ['generic', 'Shy card', 'shy', 'a button that comes up in a card'],
    ['link', 'Linked card', 'linked', '...in a link'],
    ['generic', 'Menu card', 'menu', "...or an item of the page's own menu, which no key gets to,"],
    ['generic', 'Scroller card', 'scroller', "...or the page's own scrollbar"],
    ['generic', 'Noted card', 'noted', '...or a text to edit'],
    ['generic', 'Dated card', 'dated', '...or a calendar'],
    ['generic', 'Dealt card', 'dealt', '...or a table to unfold'],
    ['generic', 'Split card', 'split', '...or a bar to move'],
    ['checkbox', 'Watched', 'watched', "...or the page's own kind of button in the label of a checkbox"],
  ]) {
    r = await on(role, name)
    const label = role === 'checkbox'
    ok(
      `places: ${what} for the pointer is not clicked instead of it: the text beside it is`,
      same(
        r.of('click').map((e) => e[0]),
        label ? ['label', id] : [id],
      ) &&
        (label ? r.checked === id : r.hash === (role === 'link' ? `#${id}` : '')) &&
        (label ? /on its label, then a click$/ : /at \d+(\.\d)?, \d+(\.\d)? in it, then a click$/).test(
          r.json?.done,
        ),
      r.show,
    )
  }
  r = await on('generic', 'Bare card')
  const byForce = await on('generic', 'Bare card', { force: true })
  ok(
    'places: ...and with nothing beside it, the click is refused, which force does not mind',
    r.isError &&
      /as the pointer came over it, that changed what is there: a <button> in it takes the click now\./.test(
        r.text,
      ) &&
      !r.of('pointerdown').length &&
      byForce.of('click')[0]?.[0] === 'bare',
    `${r.show}\n${byForce.show}`,
  )
  r = await on('generic', 'Ruled card')
  ok(
    'places: ...but a line that comes up there, and does nothing, is no reason to refuse it',
    same(
      r.of('click').map((e) => e[0]),
      ['rule'],
    ) && / at its centre, then a click$/.test(r.json?.done),
    r.show,
  )
  r = await on('canvas', 'Runner', { at: [60, 10] })
  ok(
    'places: a point asked for is clicked where it is once the pointer has come, though it moved for that',
    same(r.of('click'), [['runner', 60, 10]]) && / events at 60, 10 in it, then a click$/.test(r.json?.done),
    r.show,
  )
  r = await on('canvas', 'Dodger', { at: [60, 10] })
  ok(
    'places: ...and not at all if it moves away each time',
    r.isError &&
      /that changed what is there: it moves away each time\./.test(r.text) &&
      !r.of('click').length,
    r.show,
  )
  r = await on('canvas', 'Dodger')
  ok(
    'places: without such a point, it is told which one was clicked in the end',
    r.of('click')[0]?.[0] === 'dodger' &&
      r.json?.done.includes(` events at ${r.of('click')[0].slice(1).join(', ')} in it`),
    r.show,
  )
  for (const [name, more] of [
    ['Goes', {}],
    ['Goes by force', { force: true }],
    ['Goes in there', { count: 2 }],
    ['Flees with its frame', {}],
  ]) {
    r = await on('button', name, more)
    ok(
      `places: what goes as the pointer comes over it isn't pressed, and the answer says so: ${name}`,
      r.isError &&
        /wasn't clicked: as the pointer came over it, (it left the page|its page went away)\. (It was .*view first\. )?Nothing was pressed\. Take a new snapshot\.$/.test(
          r.text,
        ) &&
        !r.of('pointerdown').length &&
        !r.of('click').length,
      r.show,
    )
  }
  // The same in a frame.
  r = await on('generic', 'Filled card')
  ok(
    'places: a click on a card in a frame that only shows a button goes there',
    same(
      r.of('click').map((e) => e[0]),
      ['drop'],
    ) && / events at its centre, on a <button> there,/.test(r.json?.done),
    r.show,
  )
  r = await on('canvas', 'Sketch', { at: [20, 10] })
  ok('places: ...to a point asked for, in it', same(r.of('click'), [['sketch', 20, 10]]), r.show)
  r = await on('button', 'Far', { count: 2 })
  ok(
    'places: ...to the far end of one that is zoomed, twice, though something is right beside that',
    same(
      r.got.map((e) => e.slice(0, 2)),
      ['click', 'click', 'dblclick'].map((type) => [type, 'far']),
    ),
    r.show,
  )
  r = await on('button', 'Swaps', { count: 2 })
  ok(
    'places: ...and the second of a double click to what the first has put there',
    same(
      r.of('click').map((e) => e[0]),
      ['swaps', 'swapped'],
    ),
    r.show,
  )
  // Any time until the press is too early for what comes up.
  const late = []
  for (let i = 0; i < 5; i++) {
    await run("document.querySelector('[title=Zoomed]').contentDocument.getElementById('wipe').hidden = true")
    late.push(await on('generic', 'Late card'))
  }
  ok(
    'places: a button that comes up a moment after the pointer is never clicked instead of the card it is in',
    late.every((r) =>
      r.isError
        ? /as the pointer came over it, that changed what is there: a <button> in it takes the click now\./.test(
            r.text,
          ) && !r.got.length
        : same(
            r.of('click').map((e) => e[0]),
            ['late'],
          ),
    ),
    late.map((r) => r.show).join('\n'),
  )
  const inFrame = (of) =>
    run(`(({ contentWindow: w }) => (${of}, 0))(document.querySelector('[title=Zoomed]'))`)
  const [settled, held, faded] = [[], [], []]
  await inFrame('w.filled.onpointerenter = w.moves')
  for (let i = 0; i < 5; i++) {
    await inFrame(
      `w.settles.style.marginLeft = w.filled.style.marginLeft = '', w.document.body.append(w.fades)`,
    )
    settled.push(await on('canvas', 'Settles', { at: [20, 10] }))
    held.push(await on('generic', 'Filled card', { at: [20, 10] }))
    faded.push(await on('button', 'Fades'))
  }
  ok(
    'places: ...nor is another point pressed of what moves a few times after it',
    settled.every((r) => /^settles,(19|20|21),10$/.test(r.of('pointerdown').join('; '))),
    settled.map((r) => r.show).join('\n'),
  )
  // (On a busy machine they may move, or go, only once the press has begun.)
  ok(
    'places: ...and if a button was there from the start, it may still take the click',
    held.every((r) => !r.isError) && held.some((r) => /^drop,\d+,\d+$/.test(r.of('click').join('; '))),
    held.map((r) => r.show).join('\n'),
  )
  await inFrame('w.sketch.onpointermove = w.roams')
  r = await on('canvas', 'Sketch', { at: [20, 10] })
  ok(
    'places: ...while one that never comes to rest is given up',
    r.isError
      ? /that changed what is there: it moves away each time\./.test(r.text) && !r.got.length
      : /^sketch,(19|20|21),10$/.test(r.of('pointerdown').join('; ')),
    r.show,
  )
  const unpressed = faded.filter((r) => r.isError)
  ok(
    "places: ...and what goes after it isn't pressed, and the answer says so",
    unpressed.length > 0 &&
      unpressed.every(
        (r) =>
          /as the pointer came over it, it left the page\. .*Nothing was pressed\. Take a new snapshot\.$/.test(
            r.text,
          ) && !r.got.length,
      ) &&
      faded.every((r) => r.got.every(([, name]) => name === 'fades')),
    faded.map((r) => r.show).join('\n'),
  )
  // What is around a frame counts as well.
  const veil = 'in the page around its frame, something else covers it (a <p>).'
  let other
  for (const [name, what, more = {}] of [
    ['Veils', 'a frame'],
    ['Veils', 'a frame, for a double click', { count: 2 }],
    ['Deep', 'a frame in it'],
    ['Deep', 'a frame in it, of a tab in the background'],
  ]) {
    if (/background/.test(what))
      other = (await m.call('open_tab', { url: site.url('/page?title=Over+it'), active: true })).json.tabId
    r = await on('button', name, more)
    ok(
      `places: a click is refused if the page around has something over the frame as the pointer comes: on what is in ${what}`,
      r.isError &&
        r.text.includes(`as the pointer came over it, that changed what is there: ${veil}`) &&
        !r.of('click').length,
      r.show,
    )
  }
  await m.call('close_tab', { tabId: other })
  await m.call('browser_api', { method: 'tabs.update', args: [tabId, { active: true }] })
  r = await on('button', 'Veils when clicked', { count: 2 })
  ok(
    'places: ...and if its first click covers it, a double click gets no second one',
    same(r.of('click'), [['Veils when clicked']]) &&
      r.json?.done.endsWith(`The second wasn't sent: ${veil.slice(0, -1)}`),
    r.show,
  )
  for (const [tool, refused] of [
    ['click', "wasn't clicked"],
    ['hover', "the pointer wasn't put over"],
  ]) {
    r = await on('button', 'Behind', {}, tool)
    ok(
      `places: a ${tool} is refused on what is in a frame that something covers`,
      r.isError && r.text.includes(refused) && r.text.includes(veil) && !r.got.length,
      r.show,
    )
  }
  r = await on('checkbox', 'Also behind', { checked: true }, 'set_checked')
  ok(
    'places: ...nor is a checkbox set there',
    r.isError &&
      r.text.includes(veil) &&
      !(await run("document.querySelector('[title=Veiled]').contentDocument.querySelector('input').checked")),
    r.show,
  )
  r = await on('button', 'Behind', {}, 'scroll')
  const forced = await on('button', 'Behind', { force: true })
  ok(
    "places: ...a scroll to it says that it can't be seen, and force clicks it",
    r.json?.verified === false && r.json.note.includes(veil) && same(forced.got, [['click', 'behind']]),
    `${r.show}\n${forced.show}`,
  )

  for (const [name, id, what] of [
    ['Covered', 'covered', 'covers it'],
    ['Beside', 'beside', 'covers it from outside'],
    ['Styled', 'styled', 'is all that shows of it, with a link in it'],
  ]) {
    r = await on('checkbox', name)
    ok(
      `places: a checkbox is clicked through its label, which ${what}`,
      r.checked === id &&
        r.hash === '' &&
        / events on its label, then a click$/.test(r.json?.done) &&
        !r.json.clickedElsewhere,
      r.show,
    )
    r = await on('checkbox', name, { checked: true }, 'set_checked')
    ok(
      `places: ...and set through it: ${name}`,
      r.checked === id && r.json?.verified === true && !r.json.clickedElsewhere,
      r.show,
    )
  }

  r = await on('canvas')
  ok(
    'places: a canvas is listed, without what is in it for other browsers, and clicked at its centre',
    /\n +- canvas \[ref=e\d+\]\n +- text: No canvas here\n/.test(page) &&
      same(r.of('click'), [['canvas', 150, 75]]),
    r.show,
  )
  // Its border is 3 px wide.
  for (const [role, name, at, more, clicks, what] of [
    ['canvas', '', [120, 45], {}, [['canvas', 117, 42]], 'a point of it'],
    ['canvas', '', [120, 45], { count: 2 }, Array(2).fill(['canvas', 117, 42]), 'a point of it, twice'],
    ['canvas', '', [120, 45], { force: true }, [['canvas', 117, 42]], 'a point of it, by force'],
    ['canvas', 'Wide', [850, 40], {}, [['wide', 850, 40]], 'a point that what it is in had to scroll to'],
    ['canvas', 'Tall', [10, 2900], {}, [['tall', 10, 2900]], 'a point that the page had to scroll to'],
    [
      'checkbox',
      'Beside',
      [90, 20],
      {},
      [
        ['LABEL', 90, 20],
        ['beside', 0, 0],
      ],
      'a point of a checkbox, through its label',
    ],
  ]) {
    r = await on(role, name, { at, ...more })
    const got = r.of('click')
    ok(
      `places: a click goes to ${what}`,
      same(
        got.map((e) => e[0].toLowerCase()),
        clicks.map((e) => e[0].toLowerCase()),
      ) &&
        same(got[0].slice(1), clicks[0].slice(1)) &&
        r.of('dblclick').length === (more.count === 2 ? 1 : 0) &&
        r.json.done.includes(name === 'Beside' ? 'events on its label' : `events at ${at.join(', ')} in it`),
      r.show,
    )
  }
  r = await on('canvas', 'Wide', { at: [400, 40] })
  ok(
    'places: what a point is in is scrolled only if that is needed to see it',
    r.of('click')[0]?.[1] === 400 && (await run("document.getElementById('box').scrollLeft")) === 350,
    r.show,
  )
  await run("document.getElementById('box').scrollLeft = 350")
  const shot = (await m.call('screenshot', { ref: refOf('canvas', 'Wide') })).text
  r = await on('canvas', 'Wide', { at: [350 + 60, 40] })
  ok(
    'places: a picture of what shows only in part tells which point of it is where, and a click goes there',
    /; for at, the point \[x, y\] of it is \[350 \+ x, y\]\./.test(shot) &&
      same(r.of('click'), [['wide', 410, 40]]) &&
      (await run("document.getElementById('box').scrollLeft")) === 350,
    `${shot}\n${r.show}`,
  )
  r = await on('canvas', '', { at: [306, 10] })
  ok(
    'places: a point outside of the element is refused, and nothing scrolled for it',
    r.isError &&
      /306, 10 isn't in it: it is 306 by 156 CSS pixels\. Nothing was done/.test(r.text) &&
      !r.got.length &&
      r.top === 0,
    r.show,
  )
  r = await on('link', 'a link that wraps', { at: [100, 30] })
  ok(
    'places: a point of its box that is on something else is refused, and not clicked elsewhere instead',
    r.isError && /something else covers it \(a <p>\)/.test(r.text) && !r.got.length,
    r.show,
  )

  // The areas of an image map have no box, but can be told and clicked by force.
  const listed = (await m.call('snapshot', { tabId, interactive: true })).text
  ok(
    'places: an interactive snapshot lists the areas of an image map, canvases and videos',
    [
      'link "West" [ref=',
      'link "East" [ref=',
      'canvas [ref=',
      'canvas "Wide" [ref=',
      'video "Film" [ref=',
    ].every((x) => listed.includes(`- ${x}`)) &&
      /link "West" \[ref=e\d+\] url=#west/.test(listed) &&
      !listed.includes('No canvas here'),
    listed,
  )
  const area = /- link "West" \[ref=(e\d+)\]/.exec(page)?.[1]
  r = await m.call('click', { ref: area })
  const west = await on('link', 'West', { force: true })
  ok(
    'places: an area of an image map is clicked by force, and the refusal without says so',
    r.isError &&
      /force: true clicks it anyway/.test(r.text) &&
      west.hash === '#west' &&
      same(
        west.got.map((e) => e.slice(0, 2)),
        ['pointerover', 'pointerdown', 'click'].map((type) => [type, 'west']),
      ),
    `${r.text}\n${west.show}`,
  )
  await m.call('close_tab', { tabId })
}
