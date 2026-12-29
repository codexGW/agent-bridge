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
      ['quiet', { ref: spinner, gone: true }],
      ['chat', { ref: chat }],
      ['value', { text: ['code 4711'] }, /^textbox "Code" \[ref=e\d+\].* value="Code 4711"$/, 1500],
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

  const { tabId } = front.json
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
  await m.call('navigate', { tabId, url: site.url('/doc.pdf') })
  r = await m.call('wait', { tabId, text: ['PDF'] })
  ok(
    'wait: on a page closed to add-ons it says so',
    /^NO_ACCESS: Firefox doesn't let add-ons/.test(r.text),
    r.text,
  )
  for (const { json } of [front, back]) await m.call('close_tab', { tabId: json.tabId })
}
