// Typing with real keys, through the real MCP server, in the desktop suite's headed browser. Each
// text is checked against the page's own record, not the tool's word: what its fields hold, and
// every key it saw (window.keys: [key, target, trusted, shift, ctrl]).
import { spawn } from 'node:child_process'
export async function realTyping({
  t,
  m,
  site,
  ok,
  one,
  inPage,
  openDialogs,
  refOf,
  code,
  select,
  sleep,
  until,
}) {
  async function typingTab(q, active = true) {
    const url = site.url(`/pages/typing.html?${q}`)
    const tabId = (await m.call('open_tab', { url, active })).json.tabId
    const s = (await m.call('snapshot', { tabId })).text
    const ctx = await one(url)
    return {
      ...{ tabId, url, s, ctx },
      run: (expression) => inPage(ctx, expression),
      value: (id) => inPage(ctx, `document.getElementById(${JSON.stringify(id)}).value`),
      text: (id) => inPage(ctx, `document.getElementById(${JSON.stringify(id)}).innerText`),
      // Those it saw since the last look.
      keys: async () => JSON.parse(await inPage(ctx, 'JSON.stringify(keys.splice(0))')),
      type: (name, text, { role = 'textbox', by = m, ...more } = {}) =>
        by.call('type', { ref: refOf(s, role, name), text, real: true, ...more }),
    }
  }
  const movedOn =
    /^The keyboard focus moved on before it had all of the text, so some of that may have gone elsewhere/
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)
  const written = (keys) =>
    keys
      .filter(([key]) => key !== 'Shift' && key !== 'Control')
      .map(([key, , , shift, ctrl]) => (ctrl ? `<${key}>` : key === 'Enter' && shift ? '\n' : key))
      .join('')
  const userBefore = await t.selectedUrl()
  let p = await typingTab('back', false)
  ok('setup: the page to type in is in the background', (await t.selectedUrl()) === userBefore)

  // ---------- refused before anything is done ----------
  for (const [what, name, text, why, more] of [
    ['a read-only field', 'Locked', 'x', /: the field is read-only\. Nothing was done\./],
    ['a date', 'Day', '2026-01-02', /real keys don't give an input of type date its/, { role: 'Date' }],
    [
      'a button',
      'Press',
      'x',
      /an input of type button can't be typed into\. Nothing was done\./,
      { role: 'button' },
    ],
    ['a line break in a field of one line', 'Name', 'a\nb', /the field takes one line\. Nothing was done\./],
    ['a Tab', 'Name', 'a\tb', /can't hold control characters .* Nothing was done\./],
  ]) {
    const r = await p.type(name, text, more)
    ok(`real typing: ${what} is refused`, r.isError && why.test(r.text), r.text)
  }
  const still = await t.mcp(['--no-activate'])
  let r = await p.type('Name', 'x', { by: still })
  ok(
    'real typing, --no-activate: refused in a tab in the background',
    r.isError && code(r) === 'NOT_IN_FRONT' && /--no-activate/.test(r.text),
    r.text,
  )
  ok(
    '...and none of these brought it forward or sent the page a key',
    (await t.selectedUrl()) === userBefore && (await p.keys()).length === 0,
    await t.selectedUrl(),
  )

  // ---------- into fields ----------
  r = await p.type('Name', 'Ada Lovelace')
  let keys = await p.keys()
  ok(
    'real typing in a tab in the background: it comes to the front, and the field holds the text instead of what it held',
    r.json?.verified === true &&
      /selected tab of its window/.test(r.json.broughtForward) &&
      (await t.selectedUrl()) === p.url &&
      (await p.value('name')) === 'Ada Lovelace',
    `${r.text}\n${await p.value('name')}`,
  )
  ok(
    '...with trusted keys, to that field alone',
    written(keys) === '<a>Ada Lovelace' && keys.every(([, id, trusted]) => id === 'name' && trusted),
    JSON.stringify(keys),
  )
  await p.run(`document.getElementById('name').setSelectionRange(0, 3), true`)
  r = await p.type('Name', 'Grace', { clear: false, by: still })
  ok(
    'real typing, clear: false: in place of what is selected (and with --no-activate, in the tab in front)',
    r.json?.verified === true &&
      !r.json.broughtForward &&
      (await p.value('name')) === 'Grace Lovelace' &&
      written(await p.keys()) === 'Grace',
    `${r.text}\n${await p.value('name')}`,
  )
  still.close()
  r = await p.type('Name', '')
  ok(
    'real typing of no text empties the field',
    r.json?.verified === true && (await p.value('name')) === '',
    r.text,
  )
  const lines = 'One line\nand “another”: é Ü ж 漢 🦄 @ €\n\nlast'
  await p.keys()
  r = await p.type('Notes', lines)
  // (Zen names the key of a character beyond the first 65,536 so.)
  keys = written(await p.keys()).replace('Process', '🦄')
  ok(
    'real typing of line breaks and of characters the keyboard lacks',
    r.json?.verified === true && (await p.value('notes')) === lines && keys === `<a>${lines}`,
    `${r.text}\n${JSON.stringify([await p.value('notes'), keys])}`,
  )
  // More of them than there are spare keys for, and more characters than go at once.
  const from = (first, n) => String.fromCodePoint(...Array.from({ length: n }, (_, i) => first + i))
  const long = `${from(0x3b1, 25)} ${from(0x430, 32)} ${from(0x531, 38)}\n${'Lots of other text. '.repeat(35)}end`
  r = await p.type('Notes', long)
  ok(
    `real typing of ${long.length} characters, 95 of them letters the keyboard lacks`,
    r.json?.verified === true && (await p.value('notes')) === long,
    `${r.text}\n${JSON.stringify(await p.value('notes'))}`,
  )
  r = await p.type('Secret', 'pa55 wörd')
  ok(
    'real typing of a password: verified, and not repeated in the result',
    r.json?.verified === true && (await p.value('secret')) === 'pa55 wörd' && !r.text.includes('pa55'),
    r.text,
  )
  r = await p.type('Amount', '12.5', { role: 'spinbutton' })
  ok('real typing of a number', r.json?.verified === true && (await p.value('amount')) === '12.5', r.text)
  r = await p.type('Slow', 'a'.repeat(20) + 'b')
  ok(
    'real typing into a page that takes 30 ms for a key: the answer comes once it has had them all',
    r.json?.verified === true && (await p.value('slow')) === 'a'.repeat(20) + 'b',
    r.text,
  )
  r = await p.type('Capitals', 'shout')
  ok(
    'real typing that the page changes: not verified, with what the field holds',
    r.json?.verified === false &&
      r.json.value === 'SHOUT' &&
      /doesn't hold exactly that now/.test(r.json.note),
    r.text,
  )
  r = await p.type('Rich', 'new  text\nin two lines')
  ok(
    'real typing into a content-editable area',
    r.json?.verified === true && (await p.text('rich')) === 'new  text\nin two lines',
    `${r.text}\n${JSON.stringify(await p.text('rich'))}`,
  )

  await p.run(
    `document.getElementById('rich').focus(), getSelection().collapse(getSelection().anchorNode, 3), true`,
  )
  r = await p.type('Rich', '-', { clear: false })
  ok(
    '...and at the caret in it',
    r.json?.verified === true && (await p.text('rich')) === 'new  text\nin -two lines',
    `${r.text}\n${JSON.stringify(await p.text('rich'))}`,
  )
  r = await p.type('Boxed', 'and more, ', { role: 'group' })
  const boxed = await p.run(`document.getElementById('boxed').shadowRoot.firstChild.value`)
  ok(
    'real typing into an element that hands the focus to a field in its shadow root',
    !r.isError && boxed === 'and more, held',
    `${r.text}\n${boxed}`,
  )
  r = await p.type('Sealed', 'in there', { role: 'group' })
  ok(
    '...or in one that is closed, which is where the keys are seen to go',
    r.json?.note?.startsWith("What became of the text can't be confirmed") &&
      (await p.run('sealed.firstChild.value')) === 'in there',
    r.text,
  )

  // ---------- where synthetic typing has no effect, or isn't enough ----------
  r = await p.type('Chat', 'hello\nthere', { submit: true })
  ok(
    'real typing, submit: in a chat the line break stays in the text, and Enter sends it',
    r.json?.verified === true &&
      /^Enter was sent/.test(r.json.submitted) &&
      (await p.run('JSON.stringify(sent)')) === '["hello\\nthere"]',
    `${r.text}\n${await p.run('JSON.stringify(sent)')}`,
  )
  r = await p.type('Digit 1', '123456')
  ok(
    'real typing of a code whose boxes hand on the focus fills them all, and the result says the focus moved',
    r.json?.verified === false &&
      movedOn.test(r.json.note) &&
      (await p.run(`[...document.querySelectorAll('#code input')].map((x) => x.value).join()`)) ===
        '1,2,3,4,5,6',
    r.text,
  )
  r = [await p.type('Digit 6', '7'), await p.type('Digit 5', '8')]
  const focused = await p.run(`document.activeElement.ariaLabel`)
  for (const [name, key] of [
    ['Initial', 'G'],
    ['Grade', 'A'],
    ['Mark', 'B'],
  ]) {
    r.push(await p.type(name, key))
    if ((await p.run(`document.activeElement.id`)) !== 'notes') r.push({ text: `${name} kept the focus` })
  }
  ok(
    '...while of one digit, all went to its box, though that hands on the focus as well',
    r.every(({ json }) => json?.verified === true && json.note === undefined) && focused === 'Digit 6',
    r.map(({ text }) => text).join('\n'),
  )
  for (const [city, elsewhere] of [
    ['Paris', 'Paris'],
    ['Lima', 'a'], // even if that is only the last one
  ]) {
    await p.type('Notes', '-')
    r = await p.type('City', city)
    ok(
      `real typing into a field that fills in the rest itself and hands on the focus: it holds the text, and the result says that some keys may have gone elsewhere: ${city}`,
      r.json?.verified === true &&
        movedOn.test(r.json.note) &&
        (await p.value('city')) === city &&
        (await p.value('notes')) === `-${elsewhere}`,
      `${r.text}\n${await p.value('notes')}`,
    )
  }
  r = await p.type('Single', 'one\n\n')
  ok(
    'real typing of line breaks that a page turns down: not verified',
    r.json?.verified === false && r.json.value === 'one' && /doesn't hold exactly that now/.test(r.json.note),
    r.text,
  )
  await p.type('Two lines', 'one\ntwo')
  const atOne = `document.getElementById('couple').focus(), getSelection().collapse(document.getElementById('couple').firstChild, 3), true`
  r = []
  for (const text of ['\n', '!\n', '?']) {
    await p.run(atOne)
    r.push(await p.type('Two lines', text, { clear: false }))
  }
  ok(
    '...nor does one that is there already pass for it, at the caret beside that',
    same(
      r.map(({ json }) => [json?.verified, json?.value]),
      [
        [false, 'one\ntwo'],
        [false, 'one!\ntwo'],
        [true, undefined],
      ],
    ) && (await p.text('couple')) === 'one?!\ntwo',
    `${r.map(({ text }) => text).join('\n')}\n${JSON.stringify(await p.text('couple'))}`,
  )
  r = [await p.type('Two lines', 'one\n'), await p.type('Two lines', 'one\n\n')]
  ok(
    '...nor if it is only the last one, which leaves the area empty lines enough by its innerText',
    r[0].json?.verified === true &&
      r[1].json?.verified === false &&
      r[1].json.value === 'one\n' &&
      (await p.text('couple')) === 'one\n\n',
    `${r[0].text}\n${r[1].text}\n${JSON.stringify(await p.text('couple'))}`,
  )
  await p.run(`document.getElementById('cell').focus(), true`)
  r = await m.call('type', { tabId: p.tabId, text: 'x'.repeat(600), real: true })
  const inCell = await p.run(`document.querySelector('#cell + input').value.length`)
  ok(
    'real typing without a ref into what brings up a field for it: all of a long text goes to that',
    !r.isError && inCell === 600,
    `${r.text}\n${inCell}`,
  )
  await p.type('Notes', '-')
  await p.run(`document.getElementById('reacts').focus(), keys.splice(0), true`)
  r = await m.call('type', { tabId: p.tabId, text: `ab>${'c'.repeat(600)}`, real: true, submit: true })
  keys = await p.keys()
  ok(
    '...but the rest of it does not follow the focus from one field into another, nor does Enter',
    r.isError &&
      code(r) === 'FOCUS_ELSEWHERE' &&
      /500 of 603 characters had/.test(r.text) &&
      (await p.value('notes')).length === 498 &&
      !keys.some(([key]) => key === 'Enter'),
    `${r.text}\n${(await p.value('notes')).length}`,
  )
  // A field that a cell brings up hands on the focus, or an area ends its editing for a field in it.
  for (const [what, into] of [
    ['relay', { tabId: p.tabId }],
    ['brief', { tabId: p.tabId }],
    ['ends', { ref: refOf(p.s, 'textbox', 'Ends') }],
  ]) {
    await p.type('Notes', '-')
    await p.run(`document.getElementById('${what}').focus(), keys.splice(0), true`)
    r = await m.call('type', { ...into, text: `${'a'.repeat(500)}END`, real: true, submit: true })
    keys = await p.keys()
    ok(
      `...even if that is the first one that it gets: ${what}`,
      r.isError &&
        code(r) === 'FOCUS_ELSEWHERE' &&
        /500 of 503 characters had/.test(r.text) &&
        !keys.some(([key]) => key === 'Enter' || key === 'E'),
      `${r.text}\n${JSON.stringify(keys.slice(-3))}`,
    )
  }
  await p.run(`document.getElementById('fickle').focus(), true`)
  r = await m.call('type', { tabId: p.tabId, text: 'abc', real: true })
  ok(
    '...or gives it back for a key to where it came from, which is told as well',
    movedOn.test(r.json?.note),
    r.text,
  )
  await p.type('Notes', '-')
  await p.run(`document.getElementById('subject').focus(), true`)
  r = await m.call('type', { tabId: p.tabId, text: 'ab\ncd', real: true })
  ok(
    '...nor does what comes after a line break go on from one field to the next',
    movedOn.test(r.json?.note) && (await p.value('subject')) === 'ab',
    `${r.text}\n${await p.value('notes')}`,
  )
  for (const [sheet, what] of [
    ['sheet', 'a sheet'],
    ['early', 'one that hears the keys before anyone else'],
  ]) {
    await p.run(`document.querySelector('#${sheet} > div').focus(), true`)
    r = await m.call('type', { tabId: p.tabId, text: 'one\ntwo\nthree', real: true, submit: true })
    ok(
      `real typing into ${what}: each line goes to the next cell, and Enter follows the last`,
      r.json?.verified === false &&
        /^What became of the text can't be confirmed/.test(r.json.note) &&
        /^Enter was sent/.test(r.json.submitted) &&
        (await p.run(`[...document.querySelectorAll('#${sheet} > div')].map((x) => x.innerHTML).join()`)) ===
          'one,two,three,',
      `${r.text}\n${await p.run(`document.getElementById('${sheet}').innerHTML`)}`,
    )
  }
  // The page had the focus elsewhere for a key or two: in the document, in a frame, or only until
  // it had seen the key itself.
  for (const [name, text, value] of [
    ['Town', 'Paris', 'Parisris'],
    ['Visits', 'a>bcd', 'a>cd'],
    ['Region', 'ab', 'ab'],
    ['Country', 'ab', 'ab'],
  ]) {
    await p.keys()
    r = await p.type(name, text, { submit: true })
    ok(
      `the focus moved on and came back as the text was typed: the result says so, and Enter isn't sent: ${name}`,
      movedOn.test(r.json?.note) &&
        r.json.submitted === "no: the keyboard focus moved on, so Enter wasn't sent" &&
        (await p.value(name.toLowerCase())) === value &&
        !(await p.keys()).some(([key]) => key === 'Enter'),
      `${r.text}\n${await p.value(name.toLowerCase())}`,
    )
  }
  await p.keys()
  r = await p.type('Echoes', 'abc', { submit: true })
  keys = await p.keys()
  ok(
    "a key of the page's own on another field is none of the text's",
    r.json?.verified === true &&
      r.json.note === undefined &&
      /^Enter was sent/.test(r.json.submitted) &&
      keys.filter(([, id, trusted]) => id === 'notes' && !trusted).length === 3,
    `${r.text}\n${JSON.stringify(keys)}`,
  )
  r = await p.type('Keeps', 'abc', { submit: true })
  ok(
    '...and a page that keeps its keys to itself is no sign that they went elsewhere',
    r.json?.verified === true && r.json.note === undefined && /^Enter was sent/.test(r.json.submitted),
    r.text,
  )
  const paper = { ref: refOf(p.s, 'application', 'Paper') }
  r = await m.call('type', { ...paper, text: 'x' })
  ok('setup: a page that draws its text itself takes no synthetic typing', r.isError, r.text)
  r = await m.call('type', { ...paper, text: 'On paper', real: true })
  const answered = Date.now()
  ok(
    'real typing into it: drawn, not verified, and the result says that nothing was cleared',
    r.json?.verified === false &&
      /no text field, so nothing was cleared first/.test(r.json.done) &&
      /can't be confirmed/.test(r.json.note) &&
      (await p.text('paper')) === 'On paper' &&
      (await p.run('drawnAt')) <= answered,
    `${r.text}\n${await p.text('paper')} ${(await p.run('drawnAt')) - answered}`,
  )
  r = await m.call('type', { ...paper, text: '!', real: true, clear: false })
  ok(
    '...or with clear: false, just what was typed',
    /with real keys into e\d+$/.test(r.json?.done) && (await p.text('paper')) === 'On paper!',
    `${r.text}\n${await p.text('paper')}`,
  )
  await m.call('click', { ref: refOf(p.s, 'textbox', 'Name'), real: true })
  await m.call('click', { ...paper, real: true })
  r = await m.call('type', { tabId: p.tabId, text: ', and more', real: true })
  ok(
    'real typing without a ref goes where a real click put the focus',
    r.json?.verified === false && (await p.text('paper')) === 'On paper!, and more',
    `${r.text}\n${await p.text('paper')}`,
  )
  r = await p.type('Editor', 'new code')
  ok(
    "real typing into an editor's hidden field replaces the editor's text",
    !r.isError && (await p.text('shown')) === 'new code',
    `${r.text}\n${await p.text('shown')}`,
  )
  await p.keys()
  r = await p.type('Takes no focus', 'x', { role: 'button' })
  ok(
    'real typing into what takes no focus: nothing is sent, and the error says what to do',
    r.isError &&
      code(r) === 'FOCUS_ELSEWHERE' &&
      /so the text wasn't sent\. If a click gives it that, click it with real: true/.test(r.text) &&
      !(await p.keys()).length,
    r.text,
  )
  const [{ children }] = (await t.bidi.send('browsingContext.getTree', { root: p.ctx })).contexts
  const inFrames = [...p.s.matchAll(/- textbox "Frame name" \[ref=(e\d+)\]/g)]
  for (const [i, kind] of ['of its own site', 'of another site'].entries()) {
    r = await m.call('type', { ref: inFrames[i][1], text: `Frame ${i}`, real: true })
    const held = await inPage(children[i].context, `document.getElementById('fname').value`)
    ok(
      `real typing in a frame ${kind}`,
      r.json?.verified === true && held === `Frame ${i}`,
      `${r.text}\n${held}`,
    )
  }

  // ---------- what the text sets off ----------
  r = await p.type('Reacts', 'ab?')
  ok(
    'a dialog that the text opens comes with the result, which says that the page is waiting on it',
    r.json?.dialog?.message === 'Go on?' &&
      /^sent 3 characters as real keys, and then the page opened a dialog/.test(r.json.done) &&
      (await openDialogs()).includes(p.url),
    r.text,
  )
  await m.call('handle_dialog', { tabId: p.tabId, accept: true })
  await p.type('Notes', '-')
  r = await p.type('Reacts', 'ab>cd')
  ok(
    'the focus moved on by the text: the result says so, with what the field holds',
    r.json?.verified === false && r.json.value === 'ab>' && movedOn.test(r.json.note),
    r.text,
  )
  await p.type('Notes', '-')
  r = await p.type('Reacts', `ab>${'c'.repeat(600)}`)
  ok(
    '...and of a long text, what comes after that part is no longer sent',
    r.isError &&
      code(r) === 'FOCUS_ELSEWHERE' &&
      /moved on before the rest of the text was sent, so it wasn't\. Before that, 500 of 603 characters had/.test(
        r.text,
      ) &&
      (await p.value('notes')).length === 498,
    `${r.text}\n${(await p.value('notes')).length}`,
  )
  r = await p.type('Reacts', 'ab~')
  ok(
    'a field that the page replaces as it is typed into: the result says so',
    r.json?.verified === false && /Its element has left the page/.test(r.json.note),
    r.text,
  )
  p = await typingTab('leaves')
  r = await p.type('Reacts', 'ab!', { snapshot: 'diff' })
  ok(
    'a page that leaves as it is typed into: the result says so, and gives the new one',
    r.json?.verified === false &&
      /Its page went away as it was typed into/.test(r.json.note) &&
      r.json.observed.navigated === true &&
      /Received/.test(r.page),
    r.text,
  )
  p = await typingTab('submit')
  r = await p.type('Name', 'Ada & Grace', { submit: true })
  ok(
    'real typing, submit: the form is sent with the text',
    r.json?.verified === true &&
      r.json.observed.navigated === true &&
      site.receipts.at(-1)?.query === '?name=Ada+%26+Grace',
    `${r.text}\n${JSON.stringify(site.receipts.at(-1))}`,
  )

  // ---------- around the keys ----------
  p = await typingTab('focus')
  const inBar = (what) => t.chromeEval(`Services.wm.getMostRecentWindow("navigator:browser").gURLBar.${what}`)
  await inBar('focus(), true')
  r = await p.type('Name', 'Not in the bar')
  ok(
    'the address bar holding the focus: F6 gives it to the page, and only that gets the text',
    r.json?.verified === true &&
      /F6 was pressed first/.test(r.json.focus) &&
      (await p.value('name')) === 'Not in the bar' &&
      !(await inBar('value')).includes('Not'),
    r.text,
  )
  await p.run(`(work = 4), keys.splice(0), true`)
  const cut = p.type('Slow', 'c'.repeat(600))
  await until(() => p.run('keys.length > 100'))
  await inBar('focus(), true')
  r = await cut
  ok(
    'the address bar taking the focus as a long text is typed: the rest is not sent, to neither',
    r.isError &&
      code(r) === 'FOCUS_ELSEWHERE' &&
      /moved on before the rest of the text was sent.* 500 of 600 characters had/.test(r.text) &&
      (await p.value('slow')).length === 500 &&
      !(await inBar('value')).includes('c'.repeat(5)),
    `${r.text}\n${(await p.value('slow')).length} ${await inBar('value')}`,
  )
  await m.call('click', { ref: refOf(p.s, 'button', 'Go'), real: true, button: 'right' })
  await p.keys()
  r = await p.type('Name', 'x')
  ok(
    "a menu of the browser's own is open: nothing is sent, and the error says how to close it",
    r.isError && /a menu of the browser's own is open .*press_key with Escape closes it/.test(r.text),
    r.text,
  )
  await m.call('press_key', { tabId: p.tabId, key: 'Escape' })
  keys = await p.keys()
  ok('...and the page got none of it', !keys.some(([key]) => key === 'x'), JSON.stringify(keys))

  const other = await typingTab('other', false)
  await other.run(`document.getElementById('notes').focus(), true`)
  t.hold('getwindowfocus')
  let held = p.type('Name', 'text')
  ok('setup: held before the text is sent', await t.held())
  await select(other.tabId)
  t.release()
  r = await held
  ok(
    'another tab selected before the text is sent: nothing is sent',
    r.isError && code(r) === 'TAB_CHANGED' && !(await p.keys()).length && !(await other.keys()).length,
    r.text,
  )
  const parted = `${'a'.repeat(500)}SECOND${'b'.repeat(900)}`
  t.hold('SECOND')
  held = p.type('Notes', parted)
  ok('setup: held as the second part of a text is sent', await t.held())
  await select(other.tabId)
  t.release()
  r = await held
  ok(
    'another tab selected while a part is sent: the result names it, and the rest is not sent',
    /^1000 of 1406 characters went to tab \d+'s window .* may have reached it instead\. Whether tab \d+ got them all isn't known\.$/.test(
      r.json?.done,
    ) &&
      r.json.mayHaveReached === other.tabId &&
      (await p.value('notes')) === 'a'.repeat(500) &&
      (await other.value('notes')).length === 'old notes'.length + 500,
    `${r.text}\n${(await p.value('notes')).length} ${(await other.value('notes')).length}`,
  )
  await p.type('Notes', '')
  t.hold('SECOND')
  held = p.type('Notes', parted)
  held.catch(() => {}) // (nothing answers a cancelled call)
  ok('setup: held as the second part of a text is sent (2)', await t.held())
  m.cancelLast()
  await sleep(300)
  t.release()
  await p.type('Name', 'next')
  ok(
    'cancelled while a part is sent: the rest is not sent',
    (await p.value('notes')) === parted.slice(0, 1000) && (await p.value('name')) === 'next',
    `${(await p.value('notes')).length}`,
  )

  const grabber = spawn('xmessage', ['-title', 'Has the keyboard', '-geometry', '+0+0', 'keyboard'], {
    env: { PATH: process.env.PATH, DISPLAY: t.xvfb.display },
    stdio: 'ignore',
  })
  const grabberWid = await until(() => {
    try {
      return t.xdo(['search', '--name', '^Has the keyboard$']).split('\n')[0]
    } catch {
      return null
    }
  })
  t.hold('type --window')
  held = p.type('Name', 'text')
  ok('setup: held as the text is sent', await t.held())
  t.xdo(['windowactivate', '--sync', grabberWid])
  t.release()
  r = await held
  ok(
    'another window takes the keyboard while the text is sent: the result says so, not that the page got it',
    /^4 characters went to tab \d+'s window .*lost the desktop's keyboard focus while it was being sent \(it was sent to the browser's window all the same\)/.test(
      r.json?.done,
    ) && !('verified' in r.json),
    r.text,
  )
  r = await p.type('Name', 'back')
  ok(
    '...and before it: the window gets it back first',
    r.json?.verified === true && /window was brought to the front/.test(r.json.broughtForward),
    r.text,
  )
  grabber.kill()
}
