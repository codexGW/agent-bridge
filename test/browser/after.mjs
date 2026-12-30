// The page an action returns when asked to, end to end, for run.mjs. Each
// control of after.html shows its effect in its own time: at once, from a
// timer, in a frame, or once the server has answered.
import fs from 'node:fs'
import path from 'node:path'
import { until } from '../harness.mjs'

const LOOKS = path.resolve(import.meta.dirname, '../fixtures/addon')
const refOf = (text, role, name) => new RegExp(`- ${role} "${name}"[^\\n]*?\\[ref=(e\\d+)\\]`).exec(text)?.[1]

export async function after({ t, m, site, ok }) {
  const open = () => m.call('open_tab', { url: site.url('/pages/after.html'), snapshot: 'interactive' })

  // One waits in vain for its answer, in a tab of its own while the rest goes on.
  const other = await open()
  const start = Date.now()
  const vain = m
    .call('click', { ref: refOf(other.page, 'button', 'Ask in vain'), snapshot: 'diff' })
    .then((r) => ({ ...r, ms: Date.now() - start }))

  // Pages, and frames, whose end takes its time or never comes.
  const looking = async (tabId) => {
    const start = Date.now()
    const { text } = await m.call('snapshot', { tabId })
    return { got: text.match(/First half|Second half|wasn't done yet/g).join(), ms: Date.now() - start, text }
  }
  const halves = [900, 60_000].map(async (ms) => {
    const url = site.url(`/halves?ms=${ms}`)
    const { id } = (await m.call('browser_api', { method: 'tabs.create', args: [{ url, active: false }] }))
      .json
    const tab = async () => (await m.call('browser_api', { method: 'tabs.get', args: [id] })).json
    await until(async () => (await tab()).url === url)
    return looking(id)
  })
  const frames = (async () => {
    const { tabId } = (await m.call('open_tab', { url: site.url('/page?title=Frames') })).json
    const frame = (ms) => `{ src: '/halves?ms=${ms}' }`
    await m.call('evaluate', {
      tabId,
      expression: `void [${[900, 60_000].map(frame)}].forEach((more) => document.body.append(Object.assign(document.createElement('iframe'), more)))`,
    })
    return [await looking(tabId), await looking(tabId)]
  })()

  const first = await open()
  const { tabId } = first.json
  ok(
    'open_tab: its page comes with it, and only that says where the tab and the user are',
    first.json.loaded === true &&
      !('url' in first.json) &&
      !('user' in first.json) &&
      /^The user is.*\nTab \d+: After\nURL: .*after\.html\nShowing: interactive elements\n/.test(
        first.page,
      ) &&
      /- button "Show now" \[ref=/.test(first.page),
    first.text,
  )

  const file = path.join(t.dirs.root, 'after.txt')
  fs.writeFileSync(file, 'x')
  const R = (role, name) => refOf(first.page, role, name)
  let last
  for (const [name, args, ...changes] of [
    ['click', { ref: R('button', 'Show now') }, 'text: Shown now'],
    ['click', { ref: R('button', 'Ask twice') }, 'text: First answer', 'text: Second answer'],
    ['type', { ref: R('textbox', 'Search'), text: 'abc' }, 'value="abc"', 'text: Found abc'],
    // Enter does nothing there, but the typing before it still does.
    ['type', { ref: R('textbox', 'Search'), text: 'x', submit: true }, 'value="x"', 'text: Found x'],
    ['select_option', { ref: R('combobox', 'Pick'), option: 'One' }, 'text: Picked One'],
    ['set_checked', { ref: R('checkbox', 'Show more'), checked: true }, 'text: More is true'],
    ['set_checked', { ref: R('checkbox', 'Allow all'), checked: true }, 'text: Saving', 'text: Refused'],
    ['set_checked', { ref: R('checkbox', 'Keep all'), checked: true }, 'text: Drawn anew'],
    ['upload_file', { ref: R('button', 'Attachment'), paths: [file] }, 'text: Got after.txt'],
    ['select_option', { ref: R('combobox', 'Format'), option: 'Paper' }, 'text: Format chosen'],
    ['type', { ref: R('textbox', 'One-time code'), text: '123' }, 'text: Code taken'],
    ['evaluate', { tabId, expression: "document.getElementById('now').click()" }, 'text: Shown now'],
    ['click', { ref: R('button', 'Start a stream') }, 'text: Streamed one'],
    ['click', { ref: R('button', 'Draw in frames') }, 'text: Drawn'],
    ['click', { ref: R('button', 'Close the part') }, '-   - region "Part"\n', 'text: The part closed'],
    ['click', { ref: R('button', 'Open the note') }, '- article "A note" [ref=e'],
    ['click', { ref: R('button', 'Go to a route') }, 'after.html?route\n', 'text: Route shown'],
  ]) {
    const r = await m.call(name, { ...args, snapshot: 'diff' })
    ok(
      `${name}: its reply shows what changed since the last one, text included: ${changes.at(-1)}`,
      r.json?.tabId === tabId &&
        /\nChanges since the last snapshot /.test(r.page) &&
        changes.every((text) => r.page.includes(text)) &&
        !r.page.split('\n').some((line) => line.startsWith('+') && line.endsWith(last)),
      r.text,
    )
    last = changes.at(-1)
    if (last === 'text: Refused')
      ok(
        '...and that the page took it back then',
        r.json?.verified === false && /\bdidn't leave it checked\b/.test(r.json.note),
        r.text,
      )
    if (['text: Drawn anew', 'text: Format chosen', 'text: Code taken'].includes(last))
      ok(
        '...and that its element is gone',
        r.json?.verified === false && /^Its element has left the page since/.test(r.json.note),
        r.text,
      )
  }

  await m.call('evaluate', { tabId, expression: "document.getElementById('now').click()" })
  let r = await m.call('snapshot', { tabId, diff: true })
  ok(
    'snapshot: after such a list its diff goes on from that, text included',
    /\nChanges since the last snapshot [^]*\n\+ [^\n]*text: Shown now$/.test(r.text),
    r.text,
  )

  r = await m.call('type', { ref: R('textbox', 'Code'), text: 'code', snapshot: 'diff' })
  ok(
    'type: what the page makes of the text a moment later is told too',
    r.json?.verified === false && r.json.value === 'CODE' && r.page.includes('value="CODE"'),
    r.text,
  )
  r = await m.call('click', { ref: R('button', 'Send') })
  ok(
    'click: what a timer brings after a first change is told too',
    r.json?.observed.addressChanged === true && r.json.observed.domChanged === true,
    r.text,
  )
  r = await m.call('click', { ref: R('button', 'Save and leave'), snapshot: 'diff' })
  ok(
    'click: a page it leads to later is shown whole, as the last snapshot showed the one before',
    !r.isError &&
      /\nTab \d+: Left\nURL: .*title=Left\nShowing: interactive elements\n/.test(r.page) &&
      /\n\(No list of changes: this page is new/.test(r.page) &&
      /- heading "Left"/.test(r.page),
    r.text,
  )
  r = await m.call('navigate', { tabId, url: site.url('/pages/after.html?load=900'), snapshot: 'full' })
  ok(
    'navigate: its page has what that asked for as it loaded',
    r.json?.loaded === true && r.page.includes('text: Asked while loading'),
    r.text,
  )
  // Its own timers aren't waited for, once it has something to show. What they bring is
  // there for the next look.
  const drawn = 'text: Drawn after loading'
  const slowly = await m.call('navigate', {
    tabId,
    url: site.url('/pages/after.html?draw=430'),
    snapshot: 'full',
  })
  const then = async () => (await m.call('snapshot', { tabId })).text.includes(drawn)
  ok(
    'navigate: its page is shown once it is calm, and what its timers bring later is there then',
    /- heading "After an action"/.test(slowly.page) && (await until(then)),
    slowly.text,
  )
  r = await m.call('navigate', { tabId, url: site.url('/pages/after.html?load=900'), snapshot: 'full' })
  r = await m.call('click', { ref: refOf(r.page, 'link', 'Slow page'), snapshot: 'diff' })
  ok(
    "click: a slow page it leads to is shown once it's there",
    r.json?.observed.navigated === true && /\nTab \d+: Slow page\n[^]*- heading "Slow page"/.test(r.page),
    r.text,
  )
  // A selected tab's timers aren't held, so a page can come within the click's watch.
  r = await m.call('open_tab', { url: site.url('/pages/after.html'), active: true, snapshot: 'interactive' })
  const front = r.json.tabId
  const search = refOf(r.page, 'textbox', 'Search')
  await m.call('browser_api', { method: 'tabs.update', args: [front, { url: site.url('/slow?ms=5000') }] })
  r = await m.call('type', { ref: search, text: 'x', snapshot: 'diff' })
  ok(
    'type: on a page that another is about to replace, it is shown at once and its header says so',
    /\nSome of the page, such as pictures, is still loading\.\n/.test(r.page) && r.page.includes('value="x"'),
    r.text,
  )
  r = await m.call('navigate', { tabId: front, url: site.url('/pages/after.html'), snapshot: 'interactive' })
  r = await m.call('click', { ref: refOf(r.page, 'button', 'Leave soon'), snapshot: 'full' })
  ok(
    'click: a page that it leads to within its watch is shown once that has calmed down too',
    r.json?.observed.navigated === true && r.page.includes(drawn),
    r.text,
  )
  r = await m.call('type', { ref: refOf(r.page, 'textbox', 'Coupon'), text: 'x', snapshot: 'full' })
  ok(
    'type: that the page changed the text is told, and that it was read only before the page went on',
    r.json?.verified === false &&
      r.json.value === 'Used' &&
      /^The page changed the value .*\. That is how it was right after: /.test(r.json.note) &&
      /\nTab \d+: Left\n/.test(r.page),
    r.text,
  )
  await m.call('close_tab', { tabId: front })

  // The text around an interactive outline is read too, but takes no refs from it.
  r = await m.call('open_tab', { url: site.url('/pages/after.html?many'), snapshot: 'interactive' })
  const press = refOf(r.page, 'button', 'Press the last')
  const refs = r.page.match(/\[ref=e\d+\]/g).join()
  const many = r.json.tabId
  const again = await m.call('snapshot', { tabId: many, interactive: true })
  const presses = []
  for (let i = 0; i < 2; i++) presses.push(await m.call('click', { ref: press, snapshot: 'diff' }))
  ok(
    'a page with more than 10,000 elements keeps the refs of what can be acted on',
    again.text.match(/\[ref=e\d+\]/g).join() === refs &&
      presses.every((p) => /\nChanges since [^]*\n\+ [^\n]*text: Pressed the last\n/.test(p.page + '\n')),
    [r.text, again.text, ...presses.map((p) => p.text)].join('\n\n').slice(0, 6000),
  )
  await m.call('close_tab', { tabId: many })

  // (In the background its timer would be held for longer than an empty page is waited for.)
  await m.call('browser_api', { method: 'tabs.update', args: [tabId, { active: true }] })
  r = await m.call('navigate', { tabId, url: site.url('/pages/after.html'), snapshot: 'interactive' })
  r = await m.call('click', { ref: refOf(r.page, 'link', 'Late page'), snapshot: 'full' })
  ok(
    'click: what a page that is empty at first does until it is shown is told too',
    r.page.includes('text: Shown late') &&
      /\nURL: .*late\.html#late\n/.test(r.page) &&
      r.json.observed.addressChanged === true,
    r.text,
  )
  r = await m.call('navigate', { tabId, url: site.url('/doc.pdf'), snapshot: 'diff' })
  ok(
    'navigate: to a page closed to add-ons, its result says why that is not shown',
    r.json?.loaded === true &&
      r.json.url === site.url('/doc.pdf') &&
      /^Firefox doesn't let add-ons into the page/.test(r.json.snapshotSkipped) &&
      r.page === undefined,
    r.text,
  )

  // Firefox runs a background tab's timers once a second, and later if the next one due is
  // cancelled again and again.
  const held = await m.call('open_tab', { url: site.url('/pages/after.html'), snapshot: 'interactive' })
  const came = []
  for (let i = 0; i < 3; i++) {
    r = await m.call('click', { ref: refOf(held.page, 'button', 'Show in 450 ms'), snapshot: 'diff' })
    came.push(+/\+ .*text: Came after (\d+) ms/.exec(r.page)?.[1])
  }
  ok(
    "click: looking at a page in the background doesn't put its timers off",
    Math.min(...came) < 1300,
    `${came}\n${r.text}`,
  )
  // Each frame takes a second there.
  r = await m.call('click', { ref: refOf(held.page, 'button', 'Show in steps'), snapshot: 'diff' })
  await m.call('close_tab', { tabId: held.json.tabId })
  ok(
    '...and what takes it two steps is told',
    r.page.includes('text: Step one') && r.page.includes('text: Step two'),
    r.text,
  )

  // The page takes a check back a moment later. It may ask for the timer that does so in any
  // way, whether or not uBlock Origin is there too, which asks for some of its own then.
  const approve = async (by, active) => {
    const { page, json } = await m.call('open_tab', {
      url: site.url(`/pages/works.html?by=${by}`),
      active,
      snapshot: 'interactive',
    })
    const ref = refOf(page, 'checkbox', 'Approve')
    const r = await m.call('set_checked', { ref, checked: true, snapshot: 'diff' })
    await m.call('close_tab', { tabId: json.tabId })
    return { r, what: `${by}, ${active ? 'selected' : 'in the background'}` }
  }
  async function works() {
    const ways = ['itself', 'promise', 'message', 'observer', 'text', 'name', 'shadow', 'answer', 'soon']
    const all = await Promise.all(ways.map((by) => approve(by, false)))
    for (const by of ways) all.push(await approve(by, true))
    const missed = all.filter(({ r }) => r.json?.verified !== false || !r.page.includes('text: Refused'))
    const busy = await approve('busy', true)
    return {
      missed: missed.map(({ r, what }) => `${what}: ${r.text}`),
      busy: busy.r.json?.observed.watchedMs,
    }
  }
  const alone = await works()

  // An add-on that asks for the timers and frames that uBlock Origin asks for. If those
  // counted, a click would take the half second, in the background a whole one.
  const extensionData = { type: 'path', path: LOOKS }
  const { extension } = await t.bidi.send('webExtension.install', { extensionData })
  // In a tab that the bridge hasn't looked at, as it asks for timers of its own then.
  const context = await t.open(site.url('/pages/after.html?theirs'))
  const theirs = await t.evaluate(
    context,
    `(async () => {
    const next = () => {
      const [timer, frame] = [setTimeout(() => {}), requestAnimationFrame(() => {})]
      clearTimeout(timer)
      cancelAnimationFrame(frame)
      return [timer, frame]
    }
    const before = next()
    document.getElementById('list').append(document.createElement('li'))
    await new Promise((over) => setTimeout(over, 20))
    const [timers, frames] = next().map((id, i) => id - before[i] - 1)
    return [timers - 1, frames].join()
  })()`,
  )
  await t.bidi.send('browsingContext.close', { context })
  const others = []
  for (const active of [true, false])
    for (const [name, query = ''] of [['Show now'], ['Change the part'], ['Show now', '?off']]) {
      const url = site.url(`/pages/after.html${query}`)
      r = await m.call('open_tab', { url, active, snapshot: 'interactive' })
      const { tabId } = r.json
      const ref = refOf(r.page, 'button', name)
      const took = []
      for (let i = 0; i < 3; i++) took.push((await m.call('click', { ref })).json.observed.watchedMs)
      const steps = await m.call('click', { ref: refOf(r.page, 'button', 'Show in steps'), snapshot: 'diff' })
      others.push({ active, name, query, took, shown: steps.page.match(/Step \w+/g) })
      await m.call('close_tab', { tabId })
    }
  const together = await works()
  await t.bidi.send('webExtension.uninstall', { extension })
  ok('setup: the add-on asks for as much as uBlock Origin at new elements', theirs === '3,2', theirs)
  // A lone timer is known as its own once that has come, which in the background takes up to
  // a second, but only the first time in a page. Where it is turned off it asks for nothing.
  ok(
    'click: what uBlock Origin asks for as the page changes is not waited for',
    others.every(({ took }) => took.sort((a, b) => a - b)[1] < 400),
    JSON.stringify(others),
  )
  ok(
    '...but what the page itself asks for still is, step by step',
    others.every(({ shown }) => `${shown}` === 'Step one,Step two'),
    JSON.stringify(others),
  )
  ok(
    '...in whatever way it asks, as without uBlock Origin',
    !alone.missed.length && !together.missed.length,
    `alone:\n${alone.missed.join('\n')}\ntogether:\n${together.missed.join('\n')}`,
  )
  ok(
    'a page that changes all the time and asks for timers as it does is watched for half a second',
    [alone, together].every(({ busy }) => busy >= 500 && busy < 1500),
    `${alone.busy} and ${together.busy} ms`,
  )

  r = await vain
  ok(
    'click: a page still waiting for an answer is shown after 10 seconds, and it says so',
    r.ms > 10_000 &&
      r.ms < 14_000 &&
      /\nThe page wasn't done yet, so more may show up\.\n/.test(r.page) &&
      r.page.includes('text: Asking in vain'),
    `${r.ms} ms\n${r.text}`,
  )
  const [soon, late] = await Promise.all(halves)
  ok(
    'snapshot: a page still on its way is read once all of it has come, or after 10 seconds as far as it has',
    soon.got === 'First half,Second half' &&
      soon.ms < 2000 &&
      late.got === "wasn't done yet,First half" &&
      late.ms > 9000 &&
      late.ms < 11_500,
    JSON.stringify([soon, late]),
  )
  const looks = await frames
  ok(
    '...a frame too, but only until it is 3 seconds old, so a second look at the page takes no time',
    looks.every(({ got }) => got === 'First half,Second half,First half') &&
      looks[0].ms < 4000 &&
      looks[1].ms < 500,
    JSON.stringify(looks),
  )
}
