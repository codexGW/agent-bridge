// wait, end to end, for run.mjs: waits.html makes one of its changes so many ms after it is
// asked to, and its clock changes all the time.
const refOf = (text, role, name) => new RegExp(`- ${role} "${name}"[^\\n]*?\\[ref=(e\\d+)\\]`).exec(text)?.[1]

export async function waits({ m, site, ok }) {
  const open = (active) =>
    m.call('open_tab', { url: site.url('/pages/waits.html'), active, snapshot: 'full' })
  const run = (tabId, expression) => m.call('evaluate', { tabId, expression })
  const back = await open(false)
  const front = await open(true)

  // A wait for a change that the page makes in a second: what it gives, how long after that
  // change, and how long it took in all.
  async function waitFor(tabId, change, args) {
    if (change) await run(tabId, `later('${change}', 1000)`)
    const start = Date.now()
    const r = await m.call('wait', { tabId, ...args })
    const end = Date.now()
    const changed = (await run(tabId, 'changed')).json?.value
    return { ...r, late: end - changed, ms: end - start }
  }
  const all = async (where, page) => {
    const { tabId } = page.json
    const chat = refOf(page.page, 'region', 'Chat')
    const spinner = refOf(page.page, 'progressbar', 'Working')
    let slowest = 0
    for (const [change, args, found, within = 400] of [
      ['text', { text: ['finished: 3 of 3', 'failed'] }, 'text: Finished:'],
      ['shadow', { text: ['grown in the shadow'] }, 'text: Grown in the shadow'],
      ['log', { text: ['build finished'] }, /^text: \[0\] a line of the log \[1\] /],
      ['frame', { text: ['shown in the frame'] }, 'text: Shown in the frame'],
      ['drawn', { text: ['drawn in a frame'] }, 'text: Drawn in a frame', 1500],
      ['inner', { text: ['processing'], gone: true }],
      ['quiet', { ref: spinner, gone: true }],
      ['chat', { ref: chat }],
      ['value', { text: ['code 4711'] }, /^textbox "Code" \[ref=e\d+\].* value="Code 4711"$/, 1500],
      ['output', { text: ['all done here'] }, /^textbox "Output" \[ref=e\d+\].*… ….* All done here/, 1500],
      ['root', { text: ['a new shadow tree'] }, 'text: A new shadow tree', 1500],
    ]) {
      const r = await waitFor(tabId, change, args)
      const first = r.json?.found?.[0]
      ok(
        `wait: ${change}, ${where}`,
        r.json?.verified === true &&
          /^waited \d\.\d s until /.test(r.json.done) &&
          (found?.test ? found.test(first) : first === found) &&
          r.late < within,
        `${r.late} ms after\n${r.text}`,
      )
      if (within === 400) slowest = Math.max(slowest, r.late)
    }
    console.log(`    ${where}, at most ${slowest} ms after the change`)
  }
  await Promise.all([all('in the selected tab', front), all('in a background tab', back)])

  // Meanwhile the other tab gets a page that shows nothing for longer than it is waited for.
  const blank = (async (tabId) => {
    await run(
      tabId,
      "(document.body.textContent = 'Working'), void setTimeout(() => (location = '/halves?blank&ms=5000'), 300)",
    )
    const waits = [1, 10].map((seconds) => ({ tabId, text: ['working'], gone: true, seconds }))
    return Promise.all(waits.map((args) => m.call('wait', args)))
  })(back.json.tabId)
  const { tabId } = front.json
  const long = [/\n *- text: (\[0\] a line .*)/, /\n *- textbox "Output" .* value="(.*)"/]
  ok(
    'wait: finds in long texts and values what a snapshot leaves out of them',
    long.every((x, i) => x.exec(front.page)?.[1].length === [200, 80][i]),
    front.page,
  )
  let r = await waitFor(tabId, null, { text: ['Idle'], gone: true })
  ok('wait: for what has gone already, it answers at once', r.json?.verified === true && r.ms < 500, r.text)
  r = await waitFor(tabId, null, { text: ['never'], seconds: 2, snapshot: 'interactive' })
  ok(
    'wait: for what does not come, it ends in time and says so, with the page',
    r.json?.done === 'waited 2.0 s, and "never" didn\'t show' &&
      r.json.verified === false &&
      r.ms < 3500 &&
      /\n- RootWebArea "Waits"\n/.test(r.page),
    `${r.ms} ms\n${r.text}`,
  )
  // The page that is read at the end of a wait doesn't cut short what is seen of an action.
  const notify = refOf(front.page, 'checkbox', 'Notify')
  const [asked, set] = await Promise.all([
    m.call('wait', { tabId, text: ['sending'], snapshot: 'full' }),
    m.call('set_checked', { ref: notify, checked: true }),
  ])
  ok(
    'wait: beside it, an action still sees that the page takes back what it did',
    asked.json?.verified === true &&
      / text: Rejected\n/.test(asked.page) &&
      set.json?.verified === false &&
      set.json.observed.watchedMs >= 400,
    `${asked.text}\n${set.text}`,
  )
  // Though no snapshot has shown that frame.
  const fresh = (await m.call('open_tab', { url: site.url('/pages/waits.html') })).json.tabId
  r = await m.call('wait', { tabId: fresh, text: ['processing'] })
  const [found, inFrame] = /^button "Processing" \[ref=(e\d+)\]/.exec(r.json?.found?.[0]) ?? []
  const shot = await m.call('screenshot', { ref: inFrame })
  await m.call('close_tab', { tabId: fresh })
  ok(
    'wait: what it finds in a frame in a control has a ref that can be used',
    found && /Screenshot of element/.test(shot.text),
    `${r.text}\n${shot.text}`,
  )
  // The clock's change is one.
  r = await waitFor(tabId, null, { snapshot: 'diff' })
  ok(
    'wait: without a text, it ends as the page changes, and gives what did',
    r.json?.done.includes('the page') && r.json.verified === true && /\n\+ +- text: \d+\n/.test(r.page),
    r.text,
  )

  // The two sent together: the click isn't held up by the wait, which began before it.
  const page = await m.call('navigate', { tabId, url: site.url('/pages/after.html'), snapshot: 'full' })
  const start = Date.now()
  const [wait, click] = await Promise.all([
    m.call('wait', { tabId, text: ['second answer'], snapshot: 'diff' }),
    m
      .call('click', { ref: refOf(page.page, 'button', 'Ask twice') })
      .then((r) => ({ ...r, ms: Date.now() - start })),
  ])
  ok(
    'wait: a click sent after it goes ahead, and brings about what it waits for',
    click.ms < 1200 &&
      wait.json?.verified === true &&
      /\+ +- text: First answer\n/.test(wait.page) &&
      /\+ +- text: Second answer\b/.test(wait.page),
    `${click.ms} ms\n${click.text}\n${wait.text}`,
  )

  // Another page, the second half of which comes later.
  await m.call('navigate', { tabId, url: site.url('/pages/waits.html'), snapshot: 'full' })
  r = await waitFor(tabId, 'leave', { text: ['second half'], snapshot: 'full' })
  ok(
    'wait: it goes on through another page, until that has the text',
    r.json?.verified === true && r.ms < 3000 && /\nTab \d+: Halves\n[^]*- heading "Second half"/.test(r.page),
    `${r.ms} ms\n${r.text}`,
  )
  r = await m.call('wait', { tabId, seconds: 1 })
  ok(
    'wait: what was last shown is still so',
    r.json?.done === "waited 1.0 s, and the page didn't change",
    r.text,
  )
  // Once the last that it shows is gone, there is nothing more to wait for.
  await m.call('navigate', { tabId, url: site.url('/page?title=Last') })
  await run(
    tabId,
    "(document.body.textContent = 'Working'), void setTimeout(() => (document.body.textContent = ''), 600)",
  )
  const gone = await waitFor(tabId, null, { text: ['working'], gone: true, seconds: 5 })
  const already = await waitFor(tabId, null, { text: ['working'], gone: true, seconds: 5 })
  ok(
    'wait: the last that a page shows is gone as soon as it is empty',
    gone.json?.verified === true && gone.ms < 1500 && already.json?.verified === true && already.ms < 300,
    `${gone.ms} ms\n${gone.text}\n${already.ms} ms\n${already.text}`,
  )
  r = await blank
  ok(
    'wait: what is to be gone is not said to be while its page is still loading and shows nothing yet',
    /^waited \d\.\d s, and "working" may still show$/.test(r[0].json?.done) &&
      r[0].json.verified === false &&
      r[0].json.found === undefined &&
      r[0].json.note === 'The page is still loading, and shows nothing yet.' &&
      /^waited \d\.\d s until "working" no longer showed$/.test(r[1].json?.done) &&
      r[1].json.verified === true,
    `${r[0].text}\n${r[1].text}`,
  )
  await m.call('navigate', { tabId, url: site.url('/doc.pdf') })
  r = await m.call('wait', { tabId, text: ['PDF'] })
  ok(
    'wait: on a page closed to add-ons it says so',
    /^NO_ACCESS: Firefox doesn't let add-ons/.test(r.text),
    r.text,
  )
  for (const { json } of [front, back]) await m.call('close_tab', { tabId: json.tabId })
}
