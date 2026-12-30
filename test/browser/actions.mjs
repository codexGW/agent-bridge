// Acting on pages, end to end, for run.mjs: click, type, select_option,
// set_checked, upload_file and evaluate through the real MCP server. Every
// effect is checked independently of what the tool reports: in the page
// itself (through the harness) or in what the fixture site received.
import { PROTOCOL_VERSION as protocol } from '../../extension/protocol.js'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { sleep, until } from '../harness.mjs'

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const refOf = (text, role, name) =>
  text.match(new RegExp(`- ${role} "${esc(name)}"[^\\n]*?\\[ref=(e\\d+)\\]`))?.[1]
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex')

export async function actions({ t, m, site, ok, snap }) {
  let n = 0
  // A fixture page opened as the user would, its BiDi context and tab id.
  const open = async (name, { host } = {}) => {
    let url = site.url(`/pages/${name}${name.includes('?') ? '&' : '?'}n=${++n}`)
    if (host) url = url.replace('127.0.0.1', host)
    const context = await t.open(url)
    return { context, url, tabId: await m.tabIdFor(url) }
  }
  // A snapshot of a tab, and a ref finder for it.
  const look = async (tabId) => {
    const s = (await snap({ tabId })).text
    return { s, R: (role, name) => refOf(s, role, name) }
  }
  const inPage = (p, expr) => t.evaluate(p.context, expr)
  let r

  // ---------- typing, choosing and checking ----------
  const f = await open('forms.html')
  let { R } = await look(f.tabId)
  const value = (id) => inPage(f, `document.getElementById(${JSON.stringify(id)}).value`)
  const ev = () => inPage(f, 'JSON.stringify(window.ev)').then(JSON.parse)
  r = await m.call('type', { ref: R('textbox', 'Full name'), text: 'Ada Lovelace' })
  const log = (await ev()).log.filter((l) => l.includes(':name:'))
  ok(
    'type: a text field, verified, with where the user is',
    !r.isError &&
      r.json.verified === true &&
      r.json.tabId === f.tabId &&
      r.json.user === 'is on this tab now' &&
      (await value('name')) === 'Ada Lovelace',
    r.text,
  )
  ok(
    'type: beforeinput, input and change reach the page, synthetic',
    ['beforeinput', 'input', 'change'].every((k) => log.includes(`${k}:name:false`)),
    JSON.stringify(log),
  )
  r = await m.call('type', { ref: R('textbox', 'Password'), text: 's3cret-pw' })
  ok(
    'type: a password is verified and its text appears nowhere in the result',
    r.json?.verified === true && !r.text.includes('s3cret') && (await value('pw')) === 's3cret-pw',
    r.text,
  )
  for (const [role, name, text, id, want] of [
    ['spinbutton', 'Quantity', '4', 'qty', '4'],
    ['Date', 'Date', '2026-11-02', 'date', '2026-11-02'],
    ['InputTime', 'Time', '14:30', 'time', '14:30'],
    ['slider', 'Volume', '7', 'range', '7'],
  ]) {
    r = await m.call('type', { ref: R(role, name), text })
    ok(
      `type: a ${id} input, in its value format, verified`,
      r.json?.verified === true && (await value(id)) === want,
      r.text,
    )
  }
  r = await m.call('type', { ref: R('ColorWell', 'Color'), text: '#FF0000' })
  ok(
    'type: a colour input keeps it in its own form, verified, and says so',
    r.json?.verified === true && /#ff0000/.test(r.json.note) && (await value('color')) === '#ff0000',
    r.text,
  )
  await inPage(
    f,
    "(() => { const n = document.getElementById('notes'); n.focus(); n.setSelectionRange(1, 1); })()",
  )
  r = await m.call('type', { ref: R('textbox', 'Notes'), text: 'XY', clear: false })
  ok(
    'type: clear: false inserts at the caret',
    r.json?.verified === true &&
      /inserted at the caret/.test(r.json.done) &&
      (await value('notes')) === 'aXYbc',
    `${r.text} ${await value('notes')}`,
  )
  r = await m.call('type', { ref: R('textbox', 'Shout'), text: 'quiet' })
  ok(
    'type: a page that rewrites the value: not verified, with what the field holds',
    !r.isError &&
      r.json.verified === false &&
      r.json.value === 'QUIET' &&
      /use real: true/.test(r.json.note) &&
      (await value('shout')) === 'QUIET',
    r.text,
  )
  r = await m.call('type', { ref: R('generic', 'Editable note'), text: 'Hello note' })
  ok(
    'type: a content-editable area, replaced and verified',
    r.json?.verified === true &&
      (await inPage(f, "document.getElementById('ce').textContent")) === 'Hello note',
    r.text,
  )
  r = await m.call('type', { ref: R('generic', 'Editable note'), text: ' more', clear: false })
  ok(
    'type: clear: false adds to an editable area at the caret',
    r.json?.verified === true &&
      (await inPage(f, "document.getElementById('ce').textContent")) === 'Hello note more',
    r.text,
  )
  r = await m.call('type', { ref: R('generic', 'Rich editor'), text: 'Rich text' })
  ok(
    "type: an editor that keeps its own model gets the browser's beforeinput",
    r.json?.verified === true && (await inPage(f, 'window.richModel')) === 'Rich text',
    `${r.text} ${await inPage(f, 'window.richModel')}`,
  )

  // Refused before anything happens: nothing in the page changes.
  const fields = () =>
    inPage(
      f,
      "JSON.stringify([...document.querySelectorAll('input,textarea,select')].map((e) => e.type === 'checkbox' || e.type === 'radio' ? e.checked : e.type === 'file' ? e.files.length : e.value))",
    )
  for (const [tool, args, why, label] of [
    ['type', { ref: R('textbox', 'Read only'), text: 'x' }, /read-only/, 'type: a read-only field'],
    ['type', { ref: R('textbox', 'Locked field'), text: 'x' }, /disabled/, 'type: a disabled field'],
    [
      'type',
      { ref: R('spinbutton', 'Quantity'), text: 'lots' },
      /would turn that into/,
      'type: text a number field would drop',
    ],
    [
      'type',
      { ref: R('Date', 'Date'), text: '11/02/2026' },
      /value format/,
      'type: a date in the wrong format',
    ],
    [
      'type',
      { ref: R('textbox', 'Short'), text: 'abcd' },
      /longer than the field allows/,
      'type: longer than maxlength',
    ],
    ['click', { ref: R('button', 'Receipt file') }, /use upload_file/, 'click: a file input'],
    [
      'select_option',
      { ref: R('combobox', 'Fruit'), option: 'Cherry' },
      /disabled/,
      'select_option: a disabled option',
    ],
    [
      'select_option',
      { ref: R('combobox', 'Fruit'), option: 'Elder Berry' },
      /matches more than one option/,
      'select_option: a label two options share',
    ],
    [
      'select_option',
      { ref: R('combobox', 'Fruit'), options: ['a', 'b'] },
      /takes one option/,
      'select_option: two options in a single select',
    ],
    [
      'select_option',
      { ref: R('textbox', 'Full name'), option: 'a' },
      /isn't a native <select>/,
      'select_option: not a select',
    ],
    [
      'set_checked',
      { ref: R('radio', 'Large'), checked: false },
      /can't be unchecked/,
      'set_checked: unchecking a radio button',
    ],
    [
      'set_checked',
      { ref: R('textbox', 'Full name'), checked: true },
      /isn't a checkbox/,
      'set_checked: not a checkbox',
    ],
  ]) {
    const [e0, v0] = [await ev(), await fields()]
    r = await m.call(tool, args)
    const [e1, v1] = [await ev(), await fields()]
    ok(
      `refused, with nothing done: ${label}`,
      r.isError &&
        why.test(r.text) &&
        /Nothing was done\.$/.test(r.text) &&
        e1.log.length === e0.log.length &&
        v1 === v0,
      `${r.text}\nevents +${e1.log.length - e0.log.length}`,
    )
  }
  r = await m.call('type', { ref: R('textbox', 'Cancels beforeinput'), text: 'nope' })
  ok(
    'type: a page that cancels beforeinput: nothing set, said so',
    r.isError && /cancelled the input/.test(r.text) && (await value('cancelBI')) === '',
    r.text,
  )

  r = await m.call('select_option', { ref: R('combobox', 'Fruit'), option: 'Banana' })
  ok(
    'select_option: by label, verified',
    r.json?.verified === true && /"Banana"/.test(r.json.done) && (await value('fruit')) === 'b',
    r.text,
  )
  r = await m.call('select_option', { ref: R('combobox', 'Fruit'), option: 'e1' })
  ok('select_option: by value', r.json?.verified === true && (await value('fruit')) === 'e1', r.text)
  let e0 = await ev()
  r = await m.call('select_option', { ref: R('combobox', 'Fruit'), option: 'e1' })
  ok(
    'select_option: already selected: nothing done, verified',
    r.json?.verified === true && /^nothing: /.test(r.json.done) && (await ev()).log.length === e0.log.length,
    r.text,
  )
  r = await m.call('select_option', { ref: R('listbox', 'Toppings'), options: ['Cheese', 'Olives'] })
  ok(
    'select_option: several in a multi-select',
    r.json?.verified === true &&
      (await inPage(f, "[...document.getElementById('tops').selectedOptions].map((o) => o.value).join()")) ===
        'x,z',
    r.text,
  )
  r = await m.call('set_checked', { ref: R('checkbox', 'I agree'), checked: true })
  ok(
    'set_checked: a checkbox, by a click, verified',
    r.json?.verified === true && (await inPage(f, "document.getElementById('agree').checked")) === true,
    r.text,
  )
  e0 = await ev()
  r = await m.call('set_checked', { ref: R('checkbox', 'I agree'), checked: true })
  ok(
    'set_checked: already checked: nothing done',
    r.json?.verified === true && /^nothing: /.test(r.json.done) && (await ev()).log.length === e0.log.length,
    r.text,
  )
  r = await m.call('set_checked', { ref: R('radio', 'Small'), checked: true })
  ok(
    'set_checked: a radio button',
    r.json?.verified === true &&
      (await inPage(f, "document.getElementById('rs').checked && !document.getElementById('rl').checked")) ===
        true,
    r.text,
  )
  r = await m.call('set_checked', { ref: R('checkbox', 'Gift wrap'), checked: true })
  ok(
    'set_checked: an ARIA checkbox',
    r.json?.verified === true &&
      (await inPage(f, "document.getElementById('ariaBox').getAttribute('aria-checked')")) === 'true',
    r.text,
  )
  r = await m.call('set_checked', { ref: R('radio', 'Express delivery'), checked: true })
  ok(
    'set_checked: an ARIA radio button',
    r.json?.verified === true &&
      (await inPage(f, "document.getElementById('ariaRadio').getAttribute('aria-checked')")) === 'true',
    r.text,
  )

  // ---------- lines that only moved, and a box left mixed ----------
  const mv = await open('moves.html')
  await snap({ tabId: mv.tabId, diff: true })
  r = await snap({ tabId: mv.tabId, diff: true })
  ok(
    'diff: an unchanged page has no changes',
    r.text.endsWith('\n\nNo changes since the last snapshot of this tab.'),
    r.text,
  )
  const MOVED =
    '\n\nNo lines added or gone since the last snapshot of this tab, but they changed places: the same lines are there, in another order or nesting. A snapshot without diff (or of one part, with ref) shows them.'
  const placed = () =>
    inPage(
      mv,
      "[...document.querySelectorAll('button')].map((b) => b.id).join() + '|' + document.getElementById('card').parentNode.id",
    )
  await inPage(mv, "document.getElementById('second').after(document.getElementById('first'))")
  r = await snap({ tabId: mv.tabId, diff: true })
  ok(
    'diff: two controls swapped are reported as moved, not as no changes',
    (await placed()) === 'second,first|todo' && r.text.endsWith(MOVED) && !/^[+-] /m.test(r.text),
    r.text,
  )
  await inPage(mv, "document.getElementById('done').append(document.getElementById('card'))")
  r = await snap({ tabId: mv.tabId, diff: true })
  ok(
    'diff: an item moved from one list to another is reported as moved, not as no changes',
    (await placed()) === 'second,first|done' && r.text.endsWith(MOVED) && !/^[+-] /m.test(r.text),
    r.text,
  )
  r = await snap({ tabId: mv.tabId, diff: true })
  ok(
    'diff: after that, the moved page is the baseline: no changes',
    r.text.endsWith('\n\nNo changes since the last snapshot of this tab.'),
    r.text,
  )
  r = await m.call('set_checked', { ref: (await look(mv.tabId)).R('checkbox', 'Select all'), checked: true })
  const mixedNow = await inPage(
    mv,
    "(() => { const b = document.getElementById('all'); return b.indeterminate && window.changes === 1; })()",
  )
  const mixedLine = (await snap({ tabId: mv.tabId })).text.match(/- checkbox "Select all"[^\n]*/)?.[0] ?? ''
  ok(
    "set_checked: a checkbox its handler leaves indeterminate isn't verified, the note says it's mixed, and the next snapshot shows it mixed",
    r.json?.verified === false &&
      /left it mixed/.test(r.json.note) &&
      mixedNow === true &&
      /\(checked=mixed\)$/.test(mixedLine),
    `${r.text}\n${mixedLine}`,
  )

  // ---------- covered, and force ----------
  const coveredClicks = () => ev().then((e) => e.log.filter((l) => l === 'click:covered:false').length)
  r = await m.call('click', { ref: R('button', 'Covered button') })
  ok(
    'click: a covered element is refused, and not clicked',
    r.isError &&
      /something else covers it/.test(r.text) &&
      /force: true/.test(r.text) &&
      (await coveredClicks()) === 0,
    r.text,
  )
  r = await m.call('click', { ref: R('button', 'Covered button'), force: true })
  ok(
    'click: force clicks it anyway, sending the events to it',
    !r.isError && /force/.test(r.json.done) && (await coveredClicks()) === 1,
    r.text,
  )

  // ---------- submit ----------
  const receiptsBefore = site.receipts.length
  r = await m.call('type', { ref: R('textbox', 'Cancelled search'), text: 'kept', submit: true })
  ok(
    'type submit: a form whose submit handler cancels: not submitted, said so',
    r.json?.verified === true &&
      /^no: the page's submit handler cancelled/.test(r.json.submitted) &&
      (await inPage(f, 'window.ev.cancelled')) === 1 &&
      site.receipts.length === receiptsBefore,
    r.text,
  )
  r = await m.call('type', { ref: R('textbox', 'No form field'), text: 'alone', submit: true })
  const keys = (await ev()).keys.filter((k) => k.includes(':loose:'))
  ok(
    "type submit: a field with no form gets Enter's key events only, and says so",
    /^no: the field isn't in a form/.test(r.json?.submitted) &&
      keys.join() === 'keydown:loose:Enter:13,keypress:loose:Enter:13,keyup:loose:Enter:13' &&
      site.receipts.length === receiptsBefore,
    `${r.text}\n${keys}`,
  )
  r = await m.call('type', { ref: R('textbox', 'Enter refused'), text: 'held', submit: true })
  ok(
    'type submit: a page that cancels the key: not submitted, said so',
    /^no: the page cancelled the Enter key/.test(r.json?.submitted) &&
      site.receipts.length === receiptsBefore,
    r.text,
  )
  r = await m.call('type', { ref: R('textbox', 'Digits only'), text: 'abc', submit: true })
  ok(
    "type submit: a form whose validation fails isn't submitted, and the result names the field",
    /^no: a field failed the form's validation \(v: /.test(r.json?.submitted) &&
      site.receipts.length === receiptsBefore,
    r.text,
  )
  r = await m.call('type', { ref: R('textbox', 'Search'), text: 'needle', submit: true })
  const searched = await until(() => site.receipts.find((x) => x.query === '?q=needle'), 5000)
  ok(
    'type submit: a search box with no button is submitted as Enter would, and the server got it',
    /^yes, through the form itself/.test(r.json?.submitted) &&
      r.json.observed?.navigated === true &&
      searched?.method === 'GET',
    `${r.text}\n${JSON.stringify(site.receipts.slice(-2))}`,
  )

  // How Enter picks the default button, and fields whose Enter submits nothing.
  const fe = await open('forms.html')
  ;({ R } = await look(fe.tabId))
  const sinceEnter = site.receipts.length
  r = await m.call('type', { ref: R('textbox', 'Behind a disabled image'), text: 'x', submit: true })
  ok(
    'type submit: a disabled image button that comes first is the default button, so nothing is submitted',
    /^no: the form's default button is disabled/.test(r.json?.submitted) &&
      site.receipts.length === sinceEnter,
    r.text,
  )
  r = await m.call('type', { ref: R('ColorWell', 'Colour in form'), text: '#ff0000', submit: true })
  const rRange = await m.call('type', { ref: R('slider', 'Range in form'), text: '7', submit: true })
  ok(
    'type submit: Enter in a colour or a range input submits nothing',
    /^no: Enter in a color input doesn't submit/.test(r.json?.submitted) &&
      /^no: Enter in a range input doesn't submit/.test(rRange.json?.submitted) &&
      site.receipts.length === sinceEnter,
    `${r.text}\n${rRange.text}`,
  )
  r = await m.call('type', { ref: R('textbox', 'Two fields one'), text: 'two', submit: true })
  const viaImage = await until(() => site.receipts.find((x) => x.query.startsWith('?i2=two')), 5000)
  ok(
    'type submit: two fields and only an image button: submitted through the image button, as Enter does',
    /^yes, through its default button/.test(r.json?.submitted) &&
      viaImage?.query === '?i2=two&i3=&go.x=0&go.y=0',
    `${r.text}\n${JSON.stringify(viaImage)}`,
  )
  const fo = await open('forms.html')
  ;({ R } = await look(fo.tabId))
  r = await m.call('type', { ref: R('textbox', 'Button outside'), text: 'out', submit: true })
  const viaOutside = await until(() => site.receipts.find((x) => x.query.startsWith('?o=out')), 5000)
  ok(
    'type submit: a submit button tied to the form from outside it is its default button',
    /^yes, through its default button/.test(r.json?.submitted) && viaOutside?.query === '?o=out&ob=yes',
    `${r.text}\n${JSON.stringify(viaOutside)}`,
  )
  const fs2 = await open('forms.html')
  ;({ R } = await look(fs2.tabId))
  r = await m.call('type', { ref: R('textbox', 'Submits itself'), text: 'self', submit: true })
  const selfSent = await until(() => site.receipts.find((x) => x.query === '?s=self'), 5000)
  ok(
    'type submit: a key handler that cancels the key and submits the form itself is reported as such',
    /^not by Enter: the page cancelled the Enter key, and submitted the form itself/.test(
      r.json?.submitted,
    ) && !!selfSent,
    `${r.text}\n${JSON.stringify(site.receipts.slice(-2))}`,
  )

  const fm = await open('forms.html')
  ;({ R } = await look(fm.tabId))
  r = await m.call('type', { ref: R('textbox', 'Shadow field'), text: 'shade', submit: true })
  ok(
    'type submit: a form inside a shadow root whose submit handler cancels: said so',
    /^no: the page's submit handler cancelled the submission/.test(r.json?.submitted) &&
      (await inPage(fm, 'window.ev.shadowCancelled')) === 1 &&
      !site.receipts.some((x) => x.query.includes('sh=shade')),
    r.text,
  )
  r = await m.call('type', { ref: R('textbox', 'Moves to another form'), text: 'moved', submit: true })
  const movedTo = await until(() => site.receipts.find((x) => x.query.startsWith('?mv=moved')), 5000)
  ok(
    'type submit: a key handler that moves the field to another form: that form is submitted, as Enter does',
    /^yes, through its default button/.test(r.json?.submitted) && movedTo?.query === '?mv=moved&which=G',
    `${r.text}\n${JSON.stringify(movedTo)}`,
  )

  // ---------- a framework-controlled form ----------
  const fw = await open('framework-form.html')
  ;({ R } = await look(fw.tabId))
  const state = () => inPage(fw, 'JSON.stringify(window.state)').then(JSON.parse)
  r = await m.call('type', { ref: R('textbox', 'Your name'), text: 'Grace' })
  ok(
    "framework: a controlled input takes the text, and so does the framework's state",
    r.json?.verified === true && (await state()).name === 'Grace',
    `${r.text} ${JSON.stringify(await state())}`,
  )
  r = await m.call('type', { ref: R('textbox', 'Bio'), text: 'Mathematician' })
  ok(
    'framework: a controlled textarea',
    r.json?.verified === true && (await state()).bio === 'Mathematician',
    r.text,
  )
  r = await m.call('type', { ref: R('textbox', 'Shout'), text: 'quiet' })
  ok(
    'framework: a field it rewrites: not verified, with the value it holds',
    r.json?.verified === false && r.json.value === 'QUIET' && (await state()).shout === 'QUIET',
    r.text,
  )
  r = await m.call('select_option', { ref: R('combobox', 'Plan'), option: 'Pro' })
  ok('framework: a select', r.json?.verified === true && (await state()).plan === 'pro', r.text)
  r = await m.call('set_checked', { ref: R('checkbox', 'Accept terms'), checked: true })
  ok('framework: a checkbox', r.json?.verified === true && (await state()).terms === true, r.text)
  await m.call('click', { ref: R('button', 'Create account') })
  const sent = await until(() => site.receipts.find((x) => x.query === '?form=framework'), 5000)
  ok(
    'framework: its own submission sends what was typed and chosen',
    JSON.stringify(sent?.fields) ===
      JSON.stringify({
        name: ['Grace'],
        bio: ['Mathematician'],
        shout: ['QUIET'],
        plan: ['pro'],
        terms: ['true'],
      }),
    JSON.stringify(sent),
  )

  // ---------- the click table ----------
  // Pages that remove, re-add, move, disable or cover the element at each
  // point of a click, checked against the events the page recorded.
  const c = await open('clicks.html')
  const counts = () => inPage(c, 'JSON.stringify(window.c)').then(JSON.parse)
  const cl = async (label, role = 'button', more = {}) =>
    m.call('click', { ref: refOf((await snap({ tabId: c.tabId })).text, role, label), ...more })
  r = await cl('Far button')
  ok(
    'click: a far element is scrolled to and clicked once',
    (await counts()).far === 1 &&
      !r.isError &&
      r.json.verified === false &&
      /can't be confirmed/.test(r.json.note),
    r.text,
  )
  r = await cl('Menu (opens on mousedown)')
  ok(
    'click: a menu that opens on mousedown opens',
    (await counts()).md === 1 && r.json?.observed?.domChanged === true,
    r.text,
  )
  r = await cl('Trash')
  let cc = await counts()
  ok(
    "click: a toolbar button that acts on mousedown then mouseup acts once, in a real click's order, on the element at its centre",
    cc.pair === 1 &&
      cc.pairTarget === 'pairIcon' &&
      cc.order.join(',') === 'pointerdown,mousedown,focus,pointerup,mouseup,click',
    `${r.text} ${JSON.stringify(cc)}`,
  )
  r = await cl('Focus field (mousedown)')
  ok(
    'click: a mousedown handler that cancels it and moves the focus keeps its focus',
    (await counts()).fmd === 1 && (await inPage(c, 'document.activeElement.id')) === 'fmd',
    r.text,
  )
  r = await cl('Pointer cancels')
  cc = await counts()
  ok(
    'click: a cancelled pointerdown suppresses mousedown, not the click, and the result says so',
    cc.ptrMouse === 0 && cc.ptrClick === 1 && /cancelled the press/.test(r.json?.pressCancelled),
    `${r.text} ${JSON.stringify(cc)}`,
  )
  await inPage(c, "document.getElementById('before').focus()")
  r = await cl('Plain div button')
  ok(
    'click: pressing something with nothing focusable around it takes the focus off the field that had it',
    (await inPage(c, 'document.activeElement.id')) !== 'before',
    r.text,
  )
  let b4 = await counts()
  r = await cl('Removed on press')
  cc = await counts()
  const newUps = cc.ups.slice(b4.ups.length)
  ok(
    "click: a button its mousedown handler removes gets no click; the release goes to what's under the pointer",
    cc.goneClick === 0 &&
      /removed, moved or disabled/.test(r.json?.clickSkipped ?? '') &&
      newUps.length === 1 &&
      newUps[0] !== 'gone' &&
      cc.mouseups.length === b4.mouseups.length + 1,
    `${r.text} ${JSON.stringify(cc)}`,
  )
  b4 = cc
  r = await cl('Disabled on press')
  cc = await counts()
  ok(
    'click: a button its mousedown handler disables gets no click, its pointerup but no mouseup',
    cc.offClick === 0 &&
      !!r.json?.clickSkipped &&
      cc.ups.length === b4.ups.length + 1 &&
      cc.ups.at(-1) === 'off' &&
      cc.mouseups.length === b4.mouseups.length,
    `${r.text} ${JSON.stringify(cc)}`,
  )
  r = await cl('Moves on press')
  cc = await counts()
  ok(
    "click: a button that moves away on press isn't clicked, and the result says so",
    cc.moverClick === 0 && !!(r.json?.clickedElsewhere || r.json?.clickSkipped),
    `${r.text} ${JSON.stringify(cc)}`,
  )
  r = await cl('Swaps on release')
  ok(
    'click: a button whose inner node is replaced on pointerup still gets its mouseup',
    (await counts()).swapUp === 1,
    r.text,
  )
  r = await cl('Disabled on pointerover')
  ok(
    "click: hover events reach a control disabled on pointerover (re-enabled on mouseover), then it's clicked",
    (await counts()).hoverClick === 1,
    r.text,
  )
  r = await cl('Replaced on release')
  cc = await counts()
  ok(
    "click: a node put under the pointer by a pointerup handler doesn't get the mouseup; the surviving parent does",
    cc.repNewUp === 0 && cc.repUp === 1,
    `${r.text} ${JSON.stringify(cc)}`,
  )
  r = await cl('Moves on hover')
  cc = await counts()
  ok(
    "click: a button that moves out of view on hover isn't pressed, nor is what is there then, and the error says so",
    cc.hmoveDown === 0 &&
      r.isError &&
      /wasn't clicked: as the pointer came over it, .*: it's outside the visible area\./.test(r.text),
    `${r.text} ${JSON.stringify(cc)}`,
  )
  r = await cl('Leaves on hover')
  ok(
    'click: a button removed on hover gets no pointerdown, and the error says that it has left',
    (await counts()).hgoneDown === 0 &&
      /as the pointer came over it, it left the page\. .*Nothing was pressed\./.test(r.text),
    r.text,
  )
  r = await cl('Inner removed on pointerdown')
  cc = await counts()
  ok(
    'click: when a pointerdown handler removes the inner node, the button still gets mousedown and the click',
    cc.pdrmDown === 1 && cc.pdrmClick === 1,
    `${r.text} ${JSON.stringify(cc)}`,
  )
  r = await cl('Reinserted on release')
  cc = await counts()
  ok(
    "click: a button removed and put back by a pointerup handler isn't activated; the click goes to its surviving parent",
    cc.reBtnClick === 0 && cc.reHostClick === 1,
    `${r.text} ${JSON.stringify(cc)}`,
  )
  r = await cl('Inner moved away on release')
  cc = await counts()
  ok(
    'click: an inner node moved into another button on pointerup activates neither button',
    cc.mvBClick === 0 && cc.mvAClick === 0 && !!r.json?.clickedElsewhere,
    `${r.text} ${JSON.stringify(cc)}`,
  )
  r = await cl('Re-added on mousedown')
  ok(
    'click: a submit button removed and re-added by its mousedown handler still submits once',
    (await counts()).submits.mdRe === 1,
    r.text,
  )
  r = await cl('Re-added on mouseup')
  ok(
    'click: a submit button removed and re-added by its mouseup handler still submits once',
    (await counts()).submits.muRe === 1,
    r.text,
  )
  r = await cl('Removed in a microtask on release')
  ok(
    "click: a button its pointerup handler removes in a queued microtask doesn't submit",
    !(await counts()).submits.qRm,
    r.text,
  )
  r = await cl('Inert on release')
  ok(
    'click: a button made inert during the release still submits',
    (await counts()).submits.inertUp === 1,
    r.text,
  )
  r = await cl('Inner restored on mouseup')
  ok(
    'click: an inner node removed on pointerup and put back on mouseup: no click',
    !(await counts()).submits.muRestore,
    r.text,
  )
  r = await cl('Pointer-typed click')
  ok('click: the click is a PointerEvent with pointerType mouse', (await counts()).typed === 1, r.text)
  r = await cl('Legend button')
  ok(
    "click: a button in a disabled fieldset's first legend is clicked",
    (await counts()).legClick === 1,
    r.text,
  )
  r = await cl('Plain button')
  ok('click: a plain onclick button is clicked once', (await counts()).plain === 1, r.text)
  r = await cl('Label toggles', 'LabelText')
  ok(
    'click: a label toggles its checkbox',
    (await inPage(c, "document.getElementById('cb').checked")) === true,
    r.text,
  )
  r = await cl('Open shadow button')
  ok(
    'click: a button in an open shadow root, and the change it makes inside the shadow root is seen',
    (await counts()).openClick === 1 && r.json?.observed?.domChanged === true,
    r.text,
  )
  r = await cl('Closed slotted')
  ok(
    'click: a button in a closed shadow root, hit through the slotted text it shows, and its change inside the root is seen',
    !r.isError && (await counts()).closedClick === 1 && r.json.observed.domChanged === true,
    r.text,
  )
  r = await cl('Grows a shadow root')
  ok(
    'click: a click that attaches a shadow root and fills it is seen to change the DOM',
    !r.isError && r.json.observed.domChanged === true,
    r.text,
  )
  r = await cl('Svg button')
  ok(
    'click: an SVG element with a button role is clicked, with a pointer click',
    !r.isError && (await counts()).svg === 1,
    r.text,
  )
  r = await cl('Plain div button')
  ok(
    "click: a click that changes nothing says the DOM didn't change",
    !r.isError && r.json.observed.domChanged === false,
    r.text,
  )
  r = await cl('Under an overlay')
  ok(
    'click: an element under an overlay is refused',
    r.isError && /covers it/.test(r.text) && (await counts()).under === 0,
    r.text,
  )
  r = await cl('Under an overlay', 'button', { force: true })
  ok('click: with force, it gets the click', !r.isError && (await counts()).under === 1, r.text)
  // A label over its own checkbox passes a click on to it, but not one on a link in the label.
  for (const [name, id, what] of [
    ['Get news', 'news', 'its label is checked'],
    ['Accept terms', 'terms', 'a link of its label is checked by a click beside that'],
    ['Accept rules', 'rules', 'a link of its label, in a drawing, is checked by a click beside that'],
    ['Accept link', 'linked', 'a link that is all of its label is refused'],
  ]) {
    const checked = id !== 'linked'
    r = await cl(name, 'checkbox')
    ok(
      `click: a checkbox under ${what}`,
      (checked ? / on its label, /.test(r.json?.done) : /something else covers it \(a <a>\)/.test(r.text)) &&
        (await inPage(c, `document.getElementById('${id}').checked`)) === checked &&
        (await inPage(c, 'location.hash')) !== '#terms',
      r.text,
    )
  }
  const hiddenRef = refOf((await snap({ tabId: c.tabId })).text, 'button', 'Hidden later')
  await inPage(c, "document.getElementById('toHide').style.display = 'none'")
  r = await m.call('click', { ref: hiddenRef })
  ok(
    'click: an element the page has hidden is refused',
    r.isError && /it's hidden/.test(r.text) && (await counts()).hidden === 0,
    r.text,
  )
  r = await m.call('click', { ref: hiddenRef, force: true })
  ok(
    'click: with force, the hidden element gets the click',
    !r.isError && (await counts()).hidden === 1,
    r.text,
  )
  await cl('Becomes a password on mouseup', 'textbox')
  await sleep(200)
  r = await m.call('type', {
    ref: refOf((await snap({ tabId: c.tabId })).text, 'textbox', 'Becomes a password on mouseup'),
    text: 'fixture-secret',
  })
  ok(
    'click: a field that became a password during a click is remembered as one: its text never appears',
    !/FIXTURE-SECRET|fixture-secret/.test(r.text),
    r.text,
  )
  r = await cl('Jump', 'link')
  ok(
    'click: a #fragment link changes the address in place, and the result says so',
    r.json?.observed?.addressChanged === true &&
      r.json.observed.navigated === false &&
      /#section2$/.test(r.json.url),
    r.text,
  )
  r = await cl('Route')
  ok(
    'click: a pushState route change is reported',
    r.json?.observed?.addressChanged === true && /route=2$/.test(r.json.url),
    r.text,
  )
  r = await cl('window.open')
  ok(
    'click: a tab it opens with window.open is reported, and is really there',
    r.json?.observed?.newTabs?.length === 1 &&
      /title=Popup/.test(r.json.observed.newTabs[0].url) &&
      (await t.windows()).flat().some((u) => /title=Popup/.test(u)),
    r.text,
  )
  r = await cl('Open in new tab', 'link')
  ok(
    "click: a target=_blank link's new tab is reported",
    r.json?.observed?.newTabs?.length === 1 && /title=Opened/.test(r.json.observed.newTabs[0].url),
    r.text,
  )
  r = await cl('Go next', 'link')
  ok(
    'click: a link that navigates is reported, with the page the tab is on',
    r.json?.observed?.navigated === true &&
      site.hits.includes('/page?title=Next&h=Next') &&
      (r.json.url.endsWith('/page?title=Next&h=Next') || r.json.loading === true),
    r.text,
  )
  // A tab the agent opened (one page in its history, so its script may close it).
  const closing = (await m.call('open_tab', { url: site.url('/pages/clicks.html?n=closing') })).json.tabId
  r = await m.call('click', { ref: refOf((await snap({ tabId: closing })).text, 'button', 'Close window') })
  ok(
    'click: a click that closes its own tab is reported, and the tab is gone',
    r.json?.observed?.closed === true &&
      r.json.closed === true &&
      !(await t.windows()).flat().some((u) => u.includes('n=closing')),
    r.text,
  )

  // ---------- a click's watch, in a background tab ----------
  // Firefox holds a background tab's timers to a second or more; the half
  // second the click is watched for mustn't be held with them.
  const bgc = await open('clicks.html')
  const fgc = await open('clicks.html') // opened last: the selected tab
  ok(
    'watch: one tab is in the background and the other in front',
    (await inPage(bgc, 'document.visibilityState')) === 'hidden' &&
      (await inPage(fgc, 'document.visibilityState')) === 'visible',
  )
  const plainRef = async (p) => refOf((await snap({ tabId: p.tabId })).text, 'button', 'Plain button')
  const [bgRef, fgRef] = [await plainRef(bgc), await plainRef(fgc)]
  const times = { bg: [], fg: [] }
  const bgResults = []
  for (let i = 0; i < 5; i++) {
    for (const [k, ref] of [
      ['bg', bgRef],
      ['fg', fgRef],
    ]) {
      const t0 = Date.now()
      const x = await m.call('click', { ref })
      times[k].push(Date.now() - t0)
      if (k === 'bg') bgResults.push(x)
    }
  }
  const median = (a) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)]
  console.log(
    `     click times: background ${times.bg.join(', ')} ms (median ${median(times.bg)}); selected ${times.fg.join(', ')} ms (median ${median(times.fg)})`,
  )
  ok(
    'watch: a click in a background tab takes about as long as one in the selected tab (medians of 5)',
    median(times.bg) - median(times.fg) < 250,
    `background ${times.bg.join(', ')} ms (median ${median(times.bg)}); selected ${times.fg.join(', ')} ms (median ${median(times.fg)})`,
  )
  ok(
    'watch: in the background tab, each click whose handler changes the DOM still reports domChanged: true',
    bgResults.every(
      (x) => !x.isError && x.json.observed.domChanged === true && x.json.user !== 'is on this tab now',
    ) &&
      (await inPage(bgc, 'window.c.plain')) === 5 &&
      (await inPage(bgc, 'document.visibilityState')) === 'hidden',
    bgResults.map((x) => x.text).join('\n'),
  )
  r = await m.call('click', {
    ref: refOf((await snap({ tabId: bgc.tabId })).text, 'button', 'Plain div button'),
  })
  ok(
    "watch: in the background tab, a click that changes nothing still says the DOM didn't change",
    !r.isError && r.json.observed.domChanged === false,
    r.text,
  )

  // ---------- frames ----------
  const fa = await open('frame-actions.html')
  await until(
    async () =>
      (await t.bidi.send('browsingContext.getTree', { root: fa.context })).contexts[0]?.children?.length ===
      2,
  )
  const [sameCtx, crossCtx] = (
    await t.bidi.send('browsingContext.getTree', { root: fa.context })
  ).contexts[0].children.map((x) => x.context)
  const fas = (await look(fa.tabId)).s
  const inFrames = [...fas.matchAll(/- button "Frame button" \[ref=(e\d+)\]/g)].map((x) => x[1])
  r = await m.call('click', { ref: inFrames[0] })
  const r2 = await m.call('click', { ref: inFrames[1] })
  ok(
    'frames: a click in a same-site frame and in a cross-site frame lands there',
    !r.isError &&
      !r2.isError &&
      (await t.evaluate(sameCtx, 'window.pressed')) === 1 &&
      (await t.evaluate(crossCtx, 'window.pressed')) === 1,
    `${r.text}\n${r2.text}`,
  )
  r = await m.call('type', {
    ref: [...fas.matchAll(/- textbox "Frame name" \[ref=(e\d+)\]/g)][1]?.[1],
    text: 'Inside the frame',
  })
  ok(
    'frames: typing into a field in a cross-site frame, verified',
    r.json?.verified === true &&
      (await t.evaluate(crossCtx, "document.getElementById('fname').value")) === 'Inside the frame',
    r.text,
  )
  await inPage(fa, "document.getElementById('top').focus()")
  r = await m.call('click', { ref: [...fas.matchAll(/- button "Frame plain" \[ref=(e\d+)\]/g)][1]?.[1] })
  ok(
    "frames: pressing plain content in a frame takes the focus off the page's field",
    !r.isError && (await inPage(fa, 'document.activeElement.id')) !== 'top',
    r.text,
  )

  // ---------- focus events, in a background tab ----------
  // Firefox fires none in a document without the focus; the actions send them.
  const fcUrl = site.url(`/pages/focus.html?n=${++n}`)
  const fc = (await m.call('open_tab', { url: fcUrl })).json.tabId
  const fcCtx = (await t.bidi.send('browsingContext.getTree', {})).contexts.find(
    (x) => x.url === fcUrl,
  )?.context
  ;({ R } = await look(fc))
  const focusLog = async () =>
    JSON.parse(await t.evaluate(fcCtx, 'JSON.stringify(window.focusLog.splice(0))'))
  ok(
    "focus: the tab is in the background, and its document doesn't have the focus",
    (await t.evaluate(fcCtx, 'document.hasFocus()')) === false,
  )
  r = await m.call('click', { ref: R('textbox', 'First') })
  let fl = await focusLog()
  ok(
    'focus: a click on a field gives it focus and focusin',
    fl.join() === 'focus:first:@first,focusin:first:@first',
    `${r.text}\n${fl}`,
  )
  r = await m.call('type', { ref: R('textbox', 'Second'), text: 'two' })
  fl = await focusLog()
  ok(
    'focus: typing into another field moves the focus with blur, focusout, focus and focusin, each with the other as relatedTarget',
    fl.join() ===
      'blur:first:second@second,focusout:first:second@second,focus:second:first@second,focusin:second:first@second',
    `${r.text}\n${fl}`,
  )
  r = await m.call('click', { ref: R('button', 'Go') })
  fl = await focusLog()
  ok(
    'focus: a click on a button takes the focus to it, with its events',
    fl.join() === 'blur:second:go@go,focusout:second:go@go,focus:go:second@go,focusin:go:second@go',
    `${r.text}\n${fl}`,
  )
  r = await m.call('click', { ref: R('button', 'Plain content') })
  fl = await focusLog()
  ok(
    'focus: a press on plain content takes the focus off, with blur and focusout',
    fl.join() === 'blur:go:@,focusout:go:@' &&
      (await t.evaluate(fcCtx, 'document.activeElement === document.body')) === true,
    `${r.text}\n${fl}`,
  )

  // Handlers that move the focus again: only the transitions that hold are
  // told, in Firefox's order (what a focused tab gets from Firefox itself).
  const focusFirst = () =>
    t.evaluate(fcCtx, "document.getElementById('first').focus(), focusLog.length = 0, true")
  ;({ R } = await look(fc))
  await focusFirst()
  r = await m.call('click', { ref: R('textbox', 'Passes it on') })
  fl = await focusLog()
  ok(
    'focus: a focus handler that passes the focus on: its element gets focus, then blur and focusout, and no focusin; the next one gets focus and focusin',
    fl.join() ===
      'blur:first:passer@passer,focusout:first:passer@passer,focus:passer:first@passer,blur:passer:target@target,focusout:passer:target@target,focus:target:passer@target,focusin:target:passer@target',
    `${r.text}\n${fl}`,
  )
  await focusFirst()
  await t.evaluate(fcCtx, 'window.bounce = true')
  r = await m.call('click', { ref: R('textbox', 'Second') })
  fl = await focusLog()
  ok(
    'focus: a blur handler that takes the focus elsewhere: that element gets focus and focusin with no relatedTarget, then the focusout owed; the field asked for gets nothing',
    fl.join() ===
      'blur:first:second@second,focus:target:@target,focusin:target:@target,focusout:first:second@target',
    `${r.text}\n${fl}`,
  )
  await focusFirst()
  r = await m.call('type', { ref: R('textbox', 'Moves it later'), text: 'x' })
  fl = await focusLog()
  ok(
    'focus: a focus moved from a microtask an input handler queued gets its events',
    fl.join() ===
      'blur:first:later@later,focusout:first:later@later,focus:later:first@later,focusin:later:first@later,blur:later:target@target,focusout:later:target@target,focus:target:later@target,focusin:target:later@target',
    `${r.text}\n${fl}`,
  )
  await focusFirst()
  r = await m.call('type', { ref: R('textbox', 'Moves it into the frame'), text: 'x' })
  fl = await focusLog()
  ok(
    'focus: a focus moved into a frame: the field that lost it gets blur and focusout with no relatedTarget, the frame element nothing',
    fl.join() ===
      'blur:first:toFrame@toFrame,focusout:first:toFrame@toFrame,focus:toFrame:first@toFrame,focusin:toFrame:first@toFrame,blur:toFrame:@fr,focusout:toFrame:@fr' &&
      (await t.evaluate(fcCtx, 'document.activeElement.id')) === 'fr',
    `${r.text}\n${fl}`,
  )

  // ---------- dropdowns, in a background tab ----------
  // Opened with a click, and an option picked by its ref from an interactive snapshot.
  const ddUrl = site.url(`/pages/dropdowns.html?n=${++n}`)
  const dd = (await m.call('open_tab', { url: ddUrl })).json.tabId
  const ddCtx = (await t.bidi.send('browsingContext.getTree', {})).contexts.find(
    (x) => x.url === ddUrl,
  )?.context
  const picked = async () => JSON.parse(await t.evaluate(ddCtx, 'JSON.stringify(window.picked)'))
  let ds = (await snap({ tabId: dd, interactive: true })).text
  await m.call('click', { ref: refOf(ds, 'combobox', 'Flavour') })
  ds = (await snap({ tabId: dd, interactive: true })).text
  const choc = refOf(ds, 'option', 'Chocolate')
  r = await m.call('click', { ref: choc })
  let pk = await picked()
  ok(
    'dropdowns: a menu that opens when its input gets focus after a press opens, and its option is picked from an interactive snapshot',
    pk.flavourOpens === 1 && !!choc && pk.flavour === 'Chocolate',
    `${JSON.stringify(pk)}\n${ds}\n${r.text}`,
  )
  ds = (await snap({ tabId: dd, interactive: true })).text
  await m.call('click', { ref: refOf(ds, 'combobox', 'Size') })
  ds = (await snap({ tabId: dd, interactive: true })).text
  const large = refOf(ds, 'option', 'Large')
  const stillOpen = (await t.evaluate(ddCtx, "!!document.getElementById('sizeList')")) === true
  r = await m.call('click', { ref: large })
  pk = await picked()
  ok(
    'dropdowns: a list that opens on mousedown with a backdrop under the pointer stays open, and its option is picked from an interactive snapshot',
    stillOpen &&
      !!large &&
      pk.size === 'Large' &&
      (await t.evaluate(ddCtx, "document.getElementById('size').textContent")) === 'Large',
    `${JSON.stringify(pk)}\n${ds}\n${r.text}`,
  )
  ds = (await snap({ tabId: dd, interactive: true })).text
  ok(
    "interactive snapshot: shows the options in a custom listbox and a combobox, and the items nested in a tree item, but not a native select's options",
    ['Red', 'Blue', 'Paris', 'Rome'].every((o) => refOf(ds, 'option', o)) &&
      refOf(ds, 'textbox', 'City') &&
      refOf(ds, 'treeitem', 'main.js') &&
      refOf(ds, 'treeitem', 'util.js') &&
      refOf(ds, 'combobox', 'Native pick') &&
      !/option "Native (one|two)"/.test(ds),
    ds,
  )

  // ---------- editable areas ----------
  const ed = await open('editors.html')
  ;({ R } = await look(ed.tabId))
  const edText = (id) => inPage(ed, `document.getElementById(${JSON.stringify(id)}).innerText`)
  // Nothing typed over a selection, in an editor that then rewrites its text:
  // the check must finish (its time limit fails the test if it doesn't).
  await inPage(
    ed,
    "(() => { const t = document.getElementById('rewrite').firstChild; getSelection().setBaseAndExtent(t, 1, t, 2); })()",
  )
  r = await m.call('type', { ref: R('generic', 'Rewriting editor'), text: '', clear: false }, { ms: 15_000 })
  ok(
    'editors: typing nothing over a selection in an editor that rewrites itself finishes, not verified, with what it holds',
    r.json?.verified === false &&
      r.json.value === 'AC!' &&
      /use real: true/.test(r.json.note) &&
      (await edText('rewrite')) === 'AC!',
    r.text,
  )
  r = await m.call('list_tabs', {}, { ms: 15_000 })
  ok('editors: the add-on still answers afterwards', !r.isError, r.text)
  r = await m.call('type', { ref: R('generic', 'Plain editor'), text: 'one\ntwo' })
  ok(
    'editors: several lines in a content-editable area, verified',
    r.json?.verified === true && /^one\n+two$/.test(await edText('plain')),
    `${r.text}\n${JSON.stringify(await edText('plain'))}`,
  )
  r = await m.call('type', { ref: R('generic', 'Paragraph editor'), text: 'first\nsecond' })
  ok(
    'editors: several lines in an editor that keeps a paragraph per line, verified',
    r.json?.verified === true && /^first\n+second$/.test(await edText('paras')),
    `${r.text}\n${await inPage(ed, "document.getElementById('paras').innerHTML")}`,
  )
  r = await m.call('type', { ref: R('generic', 'Paragraph editor'), text: 'first\n\nsecond\n' })
  ok(
    'editors: ...and with empty lines among them',
    r.json?.verified === true,
    `${r.text}\n${await inPage(ed, "document.getElementById('paras').innerHTML")}`,
  )
  // innerText has an empty line between two paragraphs, whether there is one or not.
  r = await m.call('type', { ref: R('generic', 'Tidy editor'), text: 'first\n\nsecond' })
  ok(
    "editors: one that drops an empty line isn't verified, and the lines are given as they are",
    r.json?.verified === false &&
      r.json.value === 'first\nsecond' &&
      (await edText('tidy')) === 'first\n\nsecond',
    `${r.text}\n${await inPage(ed, "document.getElementById('tidy').innerHTML")}`,
  )
  // Of each text, whether its lines are there, or if not, those that are.
  for (const [what, text, html, right] of [
    ['an empty one between paragraphs', 'a\n\nb', '<p>a</p><p><br></p><p>b</p>', true],
    ['one that a picture holds open', 'a\n\nb', '<p>a</p><p><img></p><p>b</p>', true],
    ['space between paragraphs', 'a\n\nb', '<p>a</p>\n  <p>b</p>', 'a\nb'],
    ['a paragraph that is not displayed', 'a\n\nb', '<p>a</p><p hidden>Gone</p><p>b</p>', 'a\nb'],
    ['a line of several elements', 'a b\n\nc', '<p><b>a</b> <i>b</i></p><p>c</p>', 'a b\nc'],
    ['a line break in the source alone', 'a b\n\nc', '<p>a\nb</p><p>c</p>', 'a b\nc'],
    ['...or one that shows', 'a\nb\n\nc', '<p style="white-space: pre-line">a\nb</p><p>c</p>', 'a\nb\nc'],
    ['a <br> in a line', 'a\nb\n\nc', '<p>a<br>b</p><p>c</p>', 'a\nb\nc'],
    [
      'a hint that is hidden, with which all are given as innerText has them',
      'a\n\nb',
      '<p style="visibility: hidden">Hint</p><p>a</p><p><br></p><p>b</p>',
      'a\n\n\n\n\nb',
    ],
  ]) {
    await inPage(ed, `window.shown = ${JSON.stringify(html)}`)
    r = await m.call('type', { ref: R('generic', 'Own editor'), text })
    ok(
      `editors: the lines that it shows are what counts: ${what}`,
      r.json?.verified === (right === true) && (right === true || r.json.value === right),
      `${r.text}\n${JSON.stringify(await edText('own'))}`,
    )
  }
  // At the caret, or in place of a word: one that is there already is none of the text's. It may
  // be if it was selected as well.
  const [line, both] = ['<p>a</p><p>b</p>', '<p>c</p><p>b</p>']
  const [word, wide, broken] = ['own.firstChild.firstChild', 'own.lastChild.firstChild', 'own.firstChild']
  const lines = '<pre>a\nb</pre>'
  for (const [text, had, selected, html, right] of [
    ['\n', line, [word, 1, word, 1], line, 'a\nb'],
    ['\n', line, [word, 1, word, 1], '<p>a</p><p><br></p><p>b</p>', true],
    ['c\n', line, [word, 0, word, 1], both, 'c\nb'],
    ['c\n', line, [word, 0, word, 1], '<p>c</p><p><br></p><p>b</p>', true],
    ['c', line, [word, 0, wide, 1], '<p>c</p>', true],
    ['c', line, [word, 1, wide, 1], '<p>ac</p>', true],
    ['\n', '<p>a<br>b</p>', [broken, 1, broken, 2], '<p>a<br>b</p>', true],
    ['\n', lines, [word, 1, word, 2], lines, true],
  ]) {
    await inPage(
      ed,
      `(() => { own.innerHTML = ${JSON.stringify(had)}; window.shown = ${JSON.stringify(html)}; getSelection().setBaseAndExtent(${selected}) })()`,
    )
    r = await m.call('type', { ref: R('generic', 'Own editor'), text, clear: false })
    ok(
      `editors: a line break is told from the one after it: ${JSON.stringify([text, had, html])}`,
      r.json?.verified === (right === true) && (right === true || r.json.value === right),
      `${r.text}\n${JSON.stringify(await edText('own'))}`,
    )
  }
  await inPage(
    ed,
    "(() => { const t = document.getElementById('sel').firstChild; getSelection().setBaseAndExtent(t, 1, t, 2); })()",
  )
  r = await m.call('type', { ref: R('generic', 'Selection editor'), text: 'X', clear: false })
  ok(
    'editors: typing over a selection replaces it, verified',
    r.json?.verified === true && (await edText('sel')) === 'aXc',
    `${r.text}\n${await edText('sel')}`,
  )
  // An editor that loses everything but what was typed: not verified, at
  // the caret or over a selection.
  await inPage(
    ed,
    "(() => { const t = document.getElementById('dropper').firstChild; getSelection().collapse(t, 3); })()",
  )
  r = await m.call('type', { ref: R('generic', 'Dropping editor'), text: 'X', clear: false })
  ok(
    "editors: an editor that drops the text around what was typed at the caret isn't verified",
    r.json?.verified === false && r.json.value === 'X' && (await edText('dropper')) === 'X',
    r.text,
  )
  await inPage(
    ed,
    "(() => { const d = document.getElementById('dropper'); d.textContent = 'abc'; const t = d.firstChild; getSelection().setBaseAndExtent(t, 1, t, 2); })()",
  )
  r = await m.call('type', { ref: R('generic', 'Dropping editor'), text: 'X', clear: false })
  ok(
    "editors: an editor that drops the text around what was typed over a selection isn't verified",
    r.json?.verified === false && (await edText('dropper')) === 'X',
    r.text,
  )

  // ---------- upload_file ----------
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-bridge-upload-'))
  try {
    const files = {
      'notes.txt': Buffer.from('hello from the disk\n'),
      'photo.png': crypto.randomBytes(1_300_000),
      'report.pdf': crypto.randomBytes(2048),
      'big.bin': crypto.randomBytes(64 << 20),
    }
    for (const [name, bytes] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), bytes)
    const when = new Date('2026-01-02T03:04:05Z')
    fs.utimesSync(path.join(dir, 'notes.txt'), when, when)
    fs.mkdirSync(path.join(dir, 'folder'))
    const at = (name) => path.join(dir, name)
    const u = await open('uploads.html')
    ;({ R } = await look(u.tabId))
    const page = () =>
      inPage(
        u,
        "JSON.stringify({ events: window.events, inputs: Object.fromEntries([...document.querySelectorAll('input[type=file]')].map((i) => [i.id, [...i.files].map((f) => f.name)])) })",
      ).then(JSON.parse)
    r = await m.call('upload_file', { ref: R('button', 'Single'), paths: [at('notes.txt')] })
    let p = await page()
    ok(
      'upload_file: a file input gets the file, verified, with input then change',
      r.json?.verified === true &&
        /notes\.txt \(20 bytes\)/.test(r.json.done) &&
        JSON.stringify(p.inputs.single) === '["notes.txt"]' &&
        JSON.stringify(p.events.filter((e) => e[1] === 'single')) ===
          '[["input","single"],["change","single"]]',
      `${r.text}\n${JSON.stringify(p)}`,
    )
    r = await m.call('upload_file', {
      ref: R('button', 'Several'),
      paths: [at('photo.png'), at('report.pdf')],
    })
    ok(
      'upload_file: several files on a multiple input',
      r.json?.verified === true &&
        JSON.stringify((await page()).inputs.several) === '["photo.png","report.pdf"]',
      r.text,
    )
    const quiet = JSON.stringify(await page())
    for (const [args, why, label] of [
      [
        { ref: R('button', 'Single'), paths: [at('notes.txt'), at('photo.png')] },
        /takes one file, not 2/,
        'two files for a single input',
      ],
      [
        { ref: R('button', 'Add attachment'), paths: [at('notes.txt')] },
        /several file inputs around it/,
        'a button with several file inputs around it',
      ],
      [{ ref: R('button', 'Disabled'), paths: [at('notes.txt')] }, /disabled/, 'a disabled file input'],
      [{ ref: R('textbox', 'Name'), paths: [at('notes.txt')] }, /not a file input/, 'a text field'],
      [
        { ref: R('button', 'Single'), paths: [at('missing.txt')] },
        /^INVALID_REQUEST: there is no file at .*missing\.txt; nothing was uploaded$/,
        'a missing file',
      ],
      [
        { ref: R('button', 'Single'), paths: [at('folder')] },
        /is a folder, not a file; nothing was uploaded$/,
        'a folder',
      ],
      [{ ref: R('button', 'Single'), paths: ['notes.txt'] }, /isn't an absolute path/, 'a relative path'],
    ]) {
      r = await m.call('upload_file', args)
      ok(`upload_file: refused, nothing put on the page: ${label}`, r.isError && why.test(r.text), r.text)
    }
    ok(
      'upload_file: none of the refusals changed the page',
      JSON.stringify(await page()) === quiet,
      JSON.stringify(await page()),
    )
    r = await m.call('upload_file', {
      ref: refOf((await look(u.tabId)).s, 'LabelText', 'Choose a photo'),
      paths: [at('photo.png')],
    })
    ok(
      "upload_file: through a label, the files go on the input it's for",
      r.json?.verified === true &&
        /this label is for/.test(r.json.done) &&
        JSON.stringify((await page()).inputs.hidden1) === '["photo.png"]',
      r.text,
    )
    r = await m.call('upload_file', { ref: R('button', 'Attach file'), paths: [at('report.pdf')] })
    p = await page()
    ok(
      "upload_file: through the button next to a hidden input, which isn't clicked",
      r.json?.verified === true &&
        /only file input next to it/.test(r.json.done) &&
        JSON.stringify(p.inputs.hidden2) === '["report.pdf"]' &&
        !p.events.some((e) => e[1] === 'pickButton'),
      `${r.text}\n${JSON.stringify(p)}`,
    )
    const t0 = Date.now()
    r = await m.call('upload_file', { ref: R('button', 'Single'), paths: [at('big.bin')] })
    ok(
      `upload_file: a 64 MB file (${Date.now() - t0} ms)`,
      r.json?.verified === true && /big\.bin \(64\.0 MB\)/.test(r.json.done),
      r.text,
    )
    // Sent to the server: the bytes, names, types and the times the page saw.
    r = await m.call('upload_file', { ref: R('button', 'Single'), paths: [at('notes.txt')] })
    await m.call('click', { ref: R('button', 'Send files') })
    const got = await until(() => site.receipts.find((x) => x.query === '?form=upload'), 10_000)
    const file = (field) => got?.files.filter((x) => x.field === field) ?? []
    const times = JSON.parse(got?.fields.times?.[0] ?? '{}')
    ok(
      "upload_file: the server gets each file's bytes, name and type, and the page saw its modification time",
      file('single').length === 1 &&
        file('single')[0].name === 'notes.txt' &&
        file('single')[0].type === 'text/plain' &&
        sha(file('single')[0].bytes) === sha(files['notes.txt']) &&
        file('several')
          .map((x) => `${x.name} ${x.type} ${sha(x.bytes) === sha(files[x.name])}`)
          .join() === 'photo.png image/png true,report.pdf application/pdf true' &&
        times['notes.txt'] === when.getTime(),
      JSON.stringify({
        fields: got?.fields,
        files: got?.files.map((x) => [x.field, x.name, x.type, x.bytes.length]),
      }),
    )
    // A file dated 0 (1970) keeps its date; 33 files go on one input.
    const epoch = at('epoch.txt')
    fs.writeFileSync(epoch, 'old')
    fs.utimesSync(epoch, 0, 0)
    const many = Array.from({ length: 41 }, (_, i) => at(`many-${i}.txt`))
    for (const x of many) fs.writeFileSync(x, x)
    const u3 = await open('uploads.html')
    ;({ R } = await look(u3.tabId))
    r = await m.call('upload_file', { ref: R('button', 'Single'), paths: [epoch] })
    const r33 = await m.call('upload_file', { ref: R('button', 'Several'), paths: many })
    ok(
      'upload_file: a file dated 0 keeps its date, and 41 files go on one input, verified',
      r.json?.verified === true &&
        (await inPage(u3, "document.getElementById('single').files[0].lastModified")) === 0 &&
        r33.json?.verified === true &&
        (await inPage(u3, "document.getElementById('several').files.length")) === 41,
      `${r.text}\n${r33.text.slice(0, 300)}`,
    )
    // A read that would outlast its call: with 3.5 s left, reading stops
    // 3 s before the deadline, long before a 512 MB file is read, and
    // nothing is uploaded.
    const huge = at('huge.bin')
    fs.writeFileSync(huge, '')
    fs.truncateSync(huge, 512 << 20)
    const u2 = await open('uploads.html')
    const raw = await t.raw({
      protocol,
      id: 9,
      method: 'upload_file',
      params: { ref: refOf((await look(u2.tabId)).s, 'button', 'Single'), paths: [huge] },
      deadline: Date.now() + 3500,
    })
    ok(
      'upload_file: reading that would outlast the call stops, and nothing is uploaded',
      /took longer than one call allows.*nothing was uploaded$/.test(raw.error?.message ?? '') &&
        (await inPage(u2, "document.getElementById('single').files.length")) === 0,
      JSON.stringify(raw),
    )
    // A file input in a cross-site frame.
    const uf = await open('upload-frames.html')
    await until(
      async () =>
        (await t.bidi.send('browsingContext.getTree', { root: uf.context })).contexts[0]?.children?.length ===
        1,
    )
    const ufCtx = (await t.bidi.send('browsingContext.getTree', { root: uf.context })).contexts[0].children[0]
      .context
    r = await m.call('upload_file', {
      ref: refOf((await look(uf.tabId)).s, 'button', 'Frame file'),
      paths: [at('notes.txt')],
    })
    ok(
      'upload_file: a file input in a cross-site frame',
      r.json?.verified === true &&
        (await t.evaluate(ufCtx, "document.getElementById('ffile').files[0]?.name")) === 'notes.txt',
      r.text,
    )
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }

  // ---------- refs that went stale ----------
  const st = await open('forms.html')
  ;({ R } = await look(st.tabId))
  const old = {
    name: R('textbox', 'Full name'),
    fruit: R('combobox', 'Fruit'),
    agree: R('checkbox', 'I agree'),
    order: R('button', 'Place order'),
    file: R('button', 'Receipt file'),
  }
  await t.bidi.send('browsingContext.navigate', {
    context: st.context,
    url: site.url('/page?title=Elsewhere'),
    wait: 'complete',
  })
  for (const [tool, args] of [
    ['click', { ref: old.order }],
    ['type', { ref: old.name, text: 'x' }],
    ['select_option', { ref: old.fruit, option: 'Apple' }],
    ['set_checked', { ref: old.agree, checked: true }],
    ['upload_file', { ref: old.file, paths: ['/etc/hostname'] }],
    ['evaluate', { ref: old.name, expression: '1' }],
  ]) {
    r = await m.call(tool, args)
    ok(
      `${tool}: a ref from before its page navigated is stale`,
      r.isError && /^STALE_REF: /.test(r.text),
      r.text,
    )
  }

  // ---------- pages that stop answering ----------
  // A page busy running a script (on a site of its own, so its process is its own).
  const busy = await open('alert.html', { host: 'busy.test' })
  ;({ R } = await look(busy.tabId))
  await t.bidi.send('script.evaluate', {
    expression: 'setTimeout(() => { const end = Date.now() + 7000; while (Date.now() < end); }, 0), true',
    target: { context: busy.context },
    awaitPromise: false,
  })
  await sleep(300)
  let t1 = Date.now()
  r = await m.call('click', { ref: R('button', 'Count') })
  const busyMs = Date.now() - t1
  await sleep(Math.max(0, 7500 - busyMs))
  ok(
    'busy page: an action gets the time-out after 5 s, saying nothing was done, and nothing is',
    r.isError &&
      /^PAGE_TIMEOUT: the page didn't answer within 5 s.*Nothing was done/.test(r.text) &&
      busyMs < 6500 &&
      (await inPage(busy, 'window.counts')) === 0,
    `${busyMs} ms\n${r.text}`,
  )
  // A click that opens a dialog: the page stops answering mid-click. This
  // browser has no accessibility service, so the dialog can't be seen.
  t1 = Date.now()
  r = await m.call('click', { ref: R('button', 'Alert me') })
  const alertMs = Date.now() - t1
  await t.bidi.send('browsingContext.handleUserPrompt', { context: busy.context, accept: true })
  ok(
    'a click that opens an alert: the time-out says the click was sent and may have taken effect, and it did, once',
    r.isError &&
      /^PAGE_TIMEOUT: the page stopped answering during the click: its pointerClick step was sent/.test(
        r.text,
      ) &&
      /it may be busy running a script or waiting for a dialog \([^\n]*(?:accessibility|AT-SPI|atspi)[^\n]*\)/.test(
        r.text,
      ) &&
      /may have taken effect/.test(r.text) &&
      alertMs < 6500 &&
      (await inPage(busy, 'window.alerts')) === 1,
    `${alertMs} ms\n${r.text}`,
  )

  // A type cancelled while the page handles its beforeinput goes no further.
  const slow = await open('forms.html')
  ;({ R } = await look(slow.tabId))
  await inPage(
    slow,
    `document.querySelector('#search input').addEventListener('beforeinput', () => {
      fetch('/handling');
      for (const end = Date.now() + 1500; Date.now() < end; );
    }), true`,
  )
  const searching = { ref: R('textbox', 'Search'), text: 'cancelled', submit: true }
  m.call('type', searching, { ms: 5000 }).catch(() => {})
  const handling = await until(() => site.hits.includes('/handling'))
  m.cancelLast()
  await look(slow.tabId) // its turn comes once the cancelled call has ended
  ok(
    "type: cancelled while the page handles its beforeinput: the text isn't set, and the form isn't sent",
    handling &&
      !site.receipts.some((x) => x.query === '?q=cancelled') &&
      (await inPage(slow, `document.querySelector('#search input').value`)) === '',
    JSON.stringify({ handling, receipts: site.receipts.map((x) => x.query) }),
  )

  // ---------- the acceptance case ----------
  // In a background tab, the order form filled with every tool and sent.
  const selectedBefore = await t.selectedUrl()
  const bgUrl = site.url('/pages/forms.html?n=background')
  const bg = (await m.call('open_tab', { url: bgUrl })).json.tabId
  ;({ R } = await look(bg))
  const doc = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-bridge-upload-')), 'invoice.pdf')
  const docBytes = crypto.randomBytes(300_000)
  fs.writeFileSync(doc, docBytes)
  const steps = [
    await m.call('type', { ref: R('textbox', 'Full name'), text: 'Grace Hopper' }),
    await m.call('type', { ref: R('textbox', 'Password'), text: 'cobol-1959' }),
    await m.call('type', { ref: R('spinbutton', 'Quantity'), text: '3' }),
    await m.call('type', { ref: R('textbox', 'Notes'), text: 'Leave at the door' }),
    await m.call('type', { ref: R('Date', 'Date'), text: '2026-12-24' }),
    await m.call('type', { ref: R('InputTime', 'Time'), text: '09:15' }),
    await m.call('select_option', { ref: R('combobox', 'Fruit'), option: 'Apple' }),
    await m.call('select_option', { ref: R('listbox', 'Toppings'), options: ['Ham'] }),
    await m.call('set_checked', { ref: R('checkbox', 'I agree'), checked: true }),
    await m.call('set_checked', { ref: R('radio', 'Small'), checked: true }),
    await m.call('upload_file', { ref: R('button', 'Receipt file'), paths: [doc] }),
    await m.call('click', { ref: R('checkbox', 'Gift wrap') }),
    // The last field, then Enter: the form's default button sends it.
    await m.call('type', { ref: R('textbox', 'Email'), text: 'grace@example.com', submit: true }),
  ]
  fs.rmSync(path.dirname(doc), { recursive: true, force: true })
  const order = await until(() => site.receipts.find((x) => x.query === '?form=order'), 10_000)
  const want = {
    name: 'Grace Hopper',
    email: 'grace@example.com',
    pw: 'cobol-1959',
    qty: '3',
    notes: 'Leave at the door',
    date: '2026-12-24',
    time: '09:15',
    fruit: 'a',
    tops: 'y',
    agree: 'on',
    size: 's',
    gift: 'true',
  }
  const gotFields = Object.fromEntries(Object.keys(want).map((k) => [k, order?.fields[k]?.join()]))
  const receiptFile = order?.files.find((x) => x.field === 'receipt')
  ok(
    'acceptance: in a background tab, the form is filled with every tool and sent, and the server got exactly those values and the file',
    steps.every((x) => !x.isError && x.json.user !== 'is on this tab now') &&
      steps.filter((x) => !/^clicked e\d+:/.test(x.json.done)).every((x) => x.json.verified === true) &&
      /^yes, through its default button/.test(steps.at(-1).json.submitted) &&
      JSON.stringify(gotFields) === JSON.stringify(want) &&
      receiptFile?.name === 'invoice.pdf' &&
      receiptFile.type === 'application/pdf' &&
      sha(receiptFile.bytes) === sha(docBytes) &&
      (await t.selectedUrl()) === selectedBefore,
    `${steps
      .filter((x) => x.isError || x.json.verified === false)
      .map((x) => x.text)
      .join('\n')}\n${JSON.stringify(gotFields)}`,
  )

  // ---------- evaluate ----------
  const ex = await open('frame-actions.html')
  r = await m.call('evaluate', { tabId: ex.tabId, expression: 'document.title' })
  ok(
    'evaluate: without the permission, a plain error says how the user turns it on',
    r.isError && /^NO_PERMISSION: evaluate needs .*about:addons > Agent Bridge > Permissions/.test(r.text),
    r.text,
  )
  r = await m.call('evaluate', { expression: '1' })
  ok(
    'evaluate: needs a tabId or a ref',
    r.isError && /pass tabId \(from list_tabs\) or ref/.test(r.text),
    r.text,
  )
  // The user turns it on, and it works at once, with no restart: a ref from
  // before still works.
  const before = refOf((await look(ex.tabId)).s, 'textbox', 'Top field')
  await t.allowUserScripts()
  r = await until(
    async () => {
      const x = await m.call('evaluate', { tabId: ex.tabId, expression: 'document.title' })
      return !x.isError && x
    },
    10_000,
    200,
  )
  const sameRef = await m.call('type', { ref: before, text: 'after' })
  ok(
    'evaluate: once the user allows it, evaluate works, without the add-on restarting',
    r?.json?.value === 'Frame actions' &&
      r.json.tabId === ex.tabId &&
      sameRef.json?.verified === true &&
      (await inPage(ex, "document.getElementById('top').value")) === 'after',
    `${r?.text}\n${sameRef.text}`,
  )
  for (const [label, expression, check] of [
    ["a script gives its last expression's value", 'let a = 2; a * 3', (x) => x.json?.value === 6],
    [
      'a promise is awaited',
      'new Promise((r) => setTimeout(() => r(41 + 1), 50))',
      (x) => x.json?.value === 42,
    ],
    [
      "it runs in the page's own world",
      "window.wasHere = 'yes'; typeof document.getElementById('top').value",
      (x) => x.json?.value === 'string',
    ],
    [
      "a thrown error is the page's error",
      "throw new TypeError('boom')",
      (x) => x.isError && x.text === 'INTERNAL_ERROR: the code threw in the page: TypeError: boom',
    ],
    [
      "a value that can't be copied gets a plain message",
      'document.body',
      (x) => x.isError && /can't be copied out of the page.*return plain data instead/.test(x.text),
    ],
  ]) {
    r = await m.call('evaluate', { tabId: ex.tabId, expression })
    ok(`evaluate: ${label}`, check(r), r.text)
  }
  ok('evaluate: the page itself sees what the code did', (await inPage(ex, 'window.wasHere')) === 'yes')
  const strict = await open('strict.html')
  r = await m.call('evaluate', { tabId: strict.tabId, expression: "document.title + ' ' + (1 + 2)" })
  ok(
    'evaluate: works on a page whose security policy forbids scripts',
    r.json?.value === 'Strict page 3',
    r.text,
  )
  const exs = (await look(ex.tabId)).s
  r = await m.call('evaluate', {
    ref: [...exs.matchAll(/- textbox "Frame name" \[ref=(e\d+)\]/g)][1]?.[1],
    expression: "location.host + ' ' + document.title",
  })
  ok(
    "evaluate: with ref, runs in that element's frame (a cross-site one)",
    r.json?.value === `${new URL(site.cross('/')).host} Frame form` &&
      r.json.tabId === ex.tabId &&
      /frame/.test(r.json.done),
    r.text,
  )
  r = await m.call('evaluate', {
    tabId: ex.tabId,
    expression: "window.open('/page?title=From%20code'); 'opened'",
  })
  ok(
    'evaluate: a tab the code opens is reported',
    r.json?.value === 'opened' &&
      r.json.newTabs?.length === 1 &&
      /title=From%20code/.test(r.json.newTabs[0].url) &&
      (await t.windows()).flat().some((x) => /title=From%20code/.test(x)),
    r.text,
  )
  r = await m.call('evaluate', {
    tabId: ex.tabId,
    expression: "({ title: document.title, list: [1, 'two', null], yes: true })",
  })
  ok(
    'evaluate: the value comes back itself, not as a string of JSON',
    JSON.stringify(r.json?.value) === '{"title":"Frame actions","list":[1,"two",null],"yes":true}',
    r.text,
  )
  r = await m.call('evaluate', { tabId: ex.tabId, expression: 'undefined' })
  const rNull = await m.call('evaluate', { tabId: ex.tabId, expression: 'null' })
  ok(
    'evaluate: undefined gives no value and says so; null is null',
    !('value' in r.json) && /its value is undefined$/.test(r.json.done) && rNull.json?.value === null,
    `${r.text}\n${rNull.text}`,
  )
  r = await m.call('evaluate', { tabId: ex.tabId, expression: "'x'.repeat(60000)" })
  ok(
    'evaluate: a value too long is cut, as a string, and says so',
    r.json?.value?.length === 50_000 && /JSON is 60002 characters/.test(r.json.cut),
    r.text.slice(0, 300),
  )
  await t.open('about:robots')
  const robots = await m.tabIdFor('about:robots')
  r = await m.call('evaluate', { tabId: robots, expression: '1' })
  ok(
    'evaluate: on a page Firefox keeps add-ons out of, where it runs nothing, the plain NO_ACCESS error',
    r.isError &&
      /^NO_ACCESS: Firefox doesn't let add-ons into the page in tab \d+ \(about:robots\): "Firefox ran nothing in it and gave no reason"/.test(
        r.text,
      ),
    r.text,
  )
  const jsonUrl = site.url(`/data.json?n=${++n}`)
  await t.open(jsonUrl)
  const jsonTab = await m.tabIdFor(jsonUrl)
  r = await m.call('evaluate', { tabId: jsonTab, expression: '1' })
  ok(
    "evaluate: in Firefox's JSON viewer, the plain NO_ACCESS error with Firefox's reason",
    r.isError &&
      /^NO_ACCESS: Firefox doesn't let add-ons into the page in tab \d+ .*"Missing host permission for the tab or frames"/.test(
        r.text,
      ),
    r.text,
  )
}

// Buttons, modifiers and double clicks on the synthetic click, checked
// against what the page recorded of each event and what the browser shows.
export async function gestures({ t, m, site, ok, snap }) {
  let n = 0
  const open = async () => {
    const url = site.url(`/pages/gestures.html?g=${++n}`)
    const context = await t.open(url)
    return { context, url, tabId: await m.tabIdFor(url) }
  }
  let g = await open()
  const inPage = (expr, p = g) => t.evaluate(p.context, expr)
  const refIn = async (p, role, name) => refOf((await snap({ tabId: p.tabId })).text, role, name)
  // The events the page recorded since the last call, and its counters.
  let seen = 0
  const events = async (p = g) => {
    const all = JSON.parse(await inPage('JSON.stringify(window.log)', p))
    const out = all.slice(seen)
    seen = all.length
    return out
  }
  const counts = async (p = g) => JSON.parse(await inPage('JSON.stringify(window.c)', p))
  const HOVER = new Set([
    'pointerover',
    'pointerenter',
    'mouseover',
    'mouseenter',
    'pointermove',
    'mousemove',
  ])
  const pressed = (list) => list.filter((e) => !HOVER.has(e.type))
  // type/button/buttons/detail, for the events after the hover.
  const shape = (list) =>
    pressed(list)
      .map((e) => `${e.type}/${e.button}/${e.buttons}/${e.detail}`)
      .join(' ')
  const flags = (e) => ['alt', 'ctrl', 'meta', 'shift'].filter((k) => e[k]).join('+')
  const click = async (name, more = {}, role = 'button', p = g) => {
    if (p === g) await events(p) // the record starts here
    return m.call('click', { ref: await refIn(p, role, name), ...more })
  }
  const browserMenu = () =>
    t.chromeEval(
      `Services.wm.getMostRecentWindow("navigator:browser").document.getElementById("contentAreaContextMenu").state`,
    )
  let r, ev

  // ---------- right and middle ----------
  r = await click('Gesture button', { button: 'right' })
  ev = await events()
  ok(
    "right click: the page gets pointerdown, mousedown, contextmenu, pointerup, mouseup and auxclick, with the right button's values, synthetic, and no click",
    shape(ev) ===
      'pointerdown/2/2/0 mousedown/2/2/1 contextmenu/2/2/1 pointerup/2/0/0 mouseup/2/0/1 auxclick/2/0/1' &&
      pressed(ev).every((e) => e.target === 'btn' && e.trusted === false && !flags(e)),
    JSON.stringify(ev),
  )
  ok(
    "right click: contextmenu and auxclick are PointerEvents, as Firefox's are",
    pressed(ev)
      .map((e) => e.cls)
      .join() === 'PointerEvent,MouseEvent,PointerEvent,PointerEvent,MouseEvent,PointerEvent',
    JSON.stringify(pressed(ev).map((e) => e.cls)),
  )
  ok(
    "right click: the result says the page didn't cancel contextmenu and that it can't open the browser's own menu, which isn't open",
    !r.isError &&
      /^right-clicked e\d+: /.test(r.json.done) &&
      r.json.contextMenu ===
        "the page didn't cancel contextmenu; a synthetic right click can't open the browser's own menu" &&
      (await browserMenu()) === 'closed',
    `${r.text}\n${await browserMenu()}`,
  )
  r = await click('Own menu button', { button: 'right' })
  const ownShown = await inPage("getComputedStyle(document.getElementById('ownMenu')).display")
  ok(
    'right click: a page that cancels contextmenu shows its own menu, and the result says the page cancelled it',
    !r.isError &&
      r.json.contextMenu === 'the page cancelled contextmenu: it probably showed a menu of its own' &&
      ownShown === 'block',
    `${ownShown}\n${r.text}`,
  )
  r = await click('Own menu item', {}, 'menuitem')
  ok(
    "right click: the page's own menu item can then be clicked",
    !r.isError && (await counts()).ownItem === 1,
    r.text,
  )
  r = await click('Gesture button', { button: 'right', modifiers: ['Shift'] })
  ev = await events()
  ok(
    'right click with Shift: no contextmenu reaches the page, and the result says none was sent',
    !r.isError &&
      !ev.some((e) => e.type === 'contextmenu') &&
      shape(ev) === 'pointerdown/2/2/0 mousedown/2/2/1 pointerup/2/0/0 mouseup/2/0/1 auxclick/2/0/1' &&
      r.json.contextMenu ===
        "no contextmenu was sent: with Shift held, the browser doesn't send it to the page",
    `${r.text}\n${JSON.stringify(ev)}`,
  )
  r = await click('Gesture button', { button: 'middle' })
  ev = await events()
  ok(
    "middle click: pointerdown, mousedown, pointerup, mouseup and auxclick, with the middle button's values, and no click",
    !r.isError &&
      /^middle-clicked e\d+: /.test(r.json.done) &&
      !('contextMenu' in r.json) &&
      shape(ev) === 'pointerdown/1/4/0 mousedown/1/4/1 pointerup/1/0/0 mouseup/1/0/1 auxclick/1/0/1' &&
      pressed(ev).every((e) => e.target === 'btn' && !e.trusted),
    `${r.text}\n${JSON.stringify(ev)}`,
  )

  // ---------- modifiers ----------
  for (const [k, flag] of [
    ['Alt', 'alt'],
    ['Control', 'ctrl'],
    ['Meta', 'meta'],
    ['Shift', 'shift'],
  ]) {
    r = await click('Gesture button', { modifiers: [k] })
    ev = await events()
    ok(
      `modifiers ${k}: the press, release and click carry ${flag}Key and no other flag; the hover before them none`,
      !r.isError &&
        pressed(ev).length === 5 &&
        pressed(ev).every((e) => flags(e) === flag) &&
        ev.filter((e) => HOVER.has(e.type)).every((e) => !flags(e)) &&
        new RegExp(`with ${k} held`).test(r.json.done),
      `${r.text}\n${JSON.stringify(ev)}`,
    )
  }
  r = await click('Gesture button', { modifiers: ['Shift', 'Control'] })
  ev = await events()
  ok(
    'modifiers Control and Shift together: both flags, on every press, release and click event',
    !r.isError &&
      pressed(ev).length === 5 &&
      pressed(ev).every((e) => flags(e) === 'ctrl+shift') &&
      /with Control and Shift held/.test(r.json.done),
    `${r.text}\n${JSON.stringify(ev)}`,
  )
  r = await click('Gesture button', { modifiers: ['Shift', 'Shift'] })
  ev = await events()
  ok(
    'modifiers: one named twice is held once',
    !r.isError &&
      pressed(ev).length === 5 &&
      pressed(ev).every((e) => flags(e) === 'shift') &&
      /with Shift held \(/.test(r.json.done),
    `${r.text}\n${JSON.stringify(ev)}`,
  )
  ok('modifiers: no key event is sent', !ev.some((e) => e.type.startsWith('key')), JSON.stringify(ev))
  r = await click('Gesture button', { button: 'right', modifiers: ['Control'] })
  ev = await events()
  ok(
    'modifiers: with the right button, contextmenu and auxclick carry them too',
    !r.isError && pressed(ev).length === 6 && pressed(ev).every((e) => flags(e) === 'ctrl'),
    JSON.stringify(ev),
  )
  r = await click('Gesture button')
  ev = await events()
  ok(
    'modifiers: the next plain click carries none',
    !r.isError && pressed(ev).length === 5 && ev.every((e) => !flags(e)),
    JSON.stringify(ev),
  )

  // Links. Firefox leaves a modified or middle click on a link to the
  // browser itself, which acts only on trusted events: what happens is
  // whatever the page and the browser show.
  const linkTo = async (title) => {
    const href = `/page?title=${encodeURIComponent(title)}`
    await inPage(`document.getElementById("link").setAttribute("href", ${JSON.stringify(href)}), true`)
    return href.replace(/%20/g, '%20')
  }
  for (const [label, more] of [
    ['Control', { modifiers: ['Control'] }],
    ['Shift', { modifiers: ['Shift'] }],
    ['Alt', { modifiers: ['Alt'] }],
    ['Meta', { modifiers: ['Meta'] }],
    ['middle', { button: 'middle' }],
  ]) {
    const title = `Gesture ${label} link`
    await linkTo(title)
    const tabsBefore = (await t.windows()).flat().length
    r = await click('Gesture link', more, 'link')
    await sleep(500)
    ev = pressed(await events())
    const want =
      label === 'middle' ? 'auxclick/1/' : `click/0/${label.toLowerCase().replace('control', 'ctrl')}`
    const got =
      ev.length === 5 &&
      ev.every((e) => e.target === 'link') &&
      `${ev.at(-1).type}/${ev.at(-1).button}/${flags(ev.at(-1))}` === want
    const hit = site.hits.some((h) => h.includes(encodeURIComponent(title)))
    const tabsAfter = (await t.windows()).flat().length
    const still = await inPage('location.pathname')
    ok(
      `${label} click on a link: the page gets the click's events and nothing follows (no navigation, no tab, no window, no request), and the result says nothing was seen`,
      !r.isError &&
        got &&
        !hit &&
        tabsAfter === tabsBefore &&
        still === '/pages/gestures.html' &&
        r.json.observed.navigated === false &&
        r.json.observed.newTabs.length === 0,
      `${r.text}\n${JSON.stringify(ev)}\nhit ${hit} tabs ${tabsBefore}->${tabsAfter} ${still}`,
    )
  }

  // ---------- double clicks ----------
  r = await click('Gesture button', { count: 2 })
  ev = await events()
  const hoverAt = ev.map((e, i) => (HOVER.has(e.type) ? i : -1)).filter((i) => i >= 0)
  ok(
    "double click: the click's sequence, then the second without hover, with detail 2 on the mouse events and the dblclick, and the page's dblclick handler runs",
    !r.isError &&
      /^double-clicked e\d+: /.test(r.json.done) &&
      shape(ev) ===
        'pointerdown/0/1/0 mousedown/0/1/1 pointerup/0/0/0 mouseup/0/0/1 click/0/0/1 pointerdown/0/1/0 mousedown/0/1/2 pointerup/0/0/0 mouseup/0/0/2 click/0/0/2 dblclick/0/0/2' &&
      hoverAt.length === 6 &&
      hoverAt.at(-1) === 5 &&
      (await counts()).dbl === 1,
    `${r.text}\n${JSON.stringify(ev)}`,
  )
  ok(
    "double click: its dblclick is a MouseEvent, as Firefox's is",
    ev.at(-1)?.type === 'dblclick' && ev.at(-1).cls === 'MouseEvent' && ev.at(-1).target === 'btn',
    JSON.stringify(ev.at(-1)),
  )
  r = await click('Gesture button', { count: 2, modifiers: ['Control'] })
  ev = await events()
  ok(
    'double click with Control: every press, release, click and the dblclick carry it',
    !r.isError && pressed(ev).length === 11 && pressed(ev).every((e) => flags(e) === 'ctrl'),
    JSON.stringify(ev),
  )
  r = await click('Redrawn cell', { count: 2 })
  ev = await events()
  ok(
    "double click on a cell its page redraws on the first click: the new cell gets the second click, with detail 2, and the dblclick, and the result doesn't claim a double click on the ref",
    !r.isError &&
      /^asked for a double click on e\d+; sent two presses and releases, /.test(r.json.done) &&
      /the first click went to e\d+; the second click went to something else/.test(r.json.done) &&
      /dblclick went where the second click went/.test(r.json.done) &&
      /something else was at the point/.test(r.json.secondClick?.clickedElsewhere) &&
      pressed(ev)
        .slice(5)
        .map((e) => `${e.type}:${e.target}:${e.detail}`)
        .join() ===
        'pointerdown:cellNew:0,mousedown:cellNew:2,pointerup:cellNew:0,mouseup:cellNew:2,click:cellNew:2,dblclick:cellNew:2' &&
      (await counts()).cellNewDbl === 1,
    `${r.text}\n${JSON.stringify(pressed(ev))}`,
  )
  r = await click('Gesture under an overlay', { count: 2, force: true })
  ev = await events()
  ok(
    'double click with force: both clicks and the dblclick go to the covered element itself',
    !r.isError &&
      /^double-clicked e\d+: .*force/.test(r.json.done) &&
      pressed(ev).length === 11 &&
      pressed(ev).every((e) => e.target === 'under') &&
      (await counts()).underDbl === 1,
    `${r.text}\n${JSON.stringify(pressed(ev))}`,
  )
  r = await click('Leaves on click', { count: 2, force: true })
  ev = await events()
  ok(
    'double click with force on an element its click removes: stops after one click, saying so',
    !r.isError &&
      /sent one press and release of the two/.test(r.json.done) &&
      /element left the page after the first click/.test(r.json.done) &&
      pressed(ev)
        .map((e) => e.type)
        .join() === 'pointerdown,mousedown,pointerup,mouseup,click',
    `${r.text}\n${JSON.stringify(pressed(ev))}`,
  )
  // What replaces the page or opens a tab stops it after one.
  r = await click('Gesture window.open', { count: 2 })
  await sleep(300)
  ok(
    'double click on a button that opens a tab: stops after one click, one tab opened',
    !r.isError &&
      /sent one press and release of the two/.test(r.json.done) &&
      /tab \d+ opened since the first click began$/.test(r.json.done) &&
      (await counts()).winOpen === 1 &&
      r.json.observed.newTabs.length === 1 &&
      (await t.windows()).flat().filter((u) => u.includes('Gesture+popup')).length === 1,
    r.text,
  )
  r = await click('Gesture blank link', { count: 2 }, 'link')
  await sleep(300)
  ok(
    'double click on a target=_blank link: stops after one click, one tab opened',
    !r.isError &&
      /sent one press and release of the two/.test(r.json.done) &&
      /tab \d+ opened since the first click began$/.test(r.json.done) &&
      (await inPage('+sessionStorage.blank')) === 1 &&
      r.json.observed.newTabs.length === 1 &&
      site.hits.filter((h) => h.includes('Gesture+blank')).length === 1,
    r.text,
  )
  await linkTo('Gesture double link')
  await inPage('sessionStorage.link = 0, true') // the clicks above counted too
  r = await click('Gesture link', { count: 2 }, 'link')
  await until(async () => (await inPage('location.pathname').catch(() => '')) === '/page', 5000)
  ok(
    'double click on a link: stops after one click, saying a navigation began; the site got one request and the page one click',
    !r.isError &&
      /sent one press and release of the two/.test(r.json.done) &&
      /a navigation of the tab began/.test(r.json.done) &&
      site.hits.filter((h) => h.includes('Gesture%20double%20link')).length === 1 &&
      (await inPage('+sessionStorage.link')) === 1,
    `${r.text}\n${JSON.stringify(site.hits.slice(-4))}`,
  )
  // What pages do on a click, each on a page of its own: body is the page's
  // own script, with btn the button the click goes to.
  const fresh = async (body) => {
    g = await open()
    seen = 0
    await inPage(`(() => { const btn = document.getElementById("btn"); ${body} })(), true`)
  }
  const tabsWith = async (text) => (await t.windows()).flat().filter((u) => u.includes(text)).length
  for (const [label, features, title] of [
    ['with noopener, which names no opener', 'noopener', 'Gesture+noopener'],
    ['as a window of its own', 'popup,width=300,height=300', 'Gesture+ownwindow'],
  ]) {
    await fresh(
      `btn.onclick = () => window.open("/page?title=${title}", "_blank", ${JSON.stringify(features)});`,
    )
    r = await click('Gesture button', { count: 2 })
    await sleep(500)
    ok(
      `double click on a button that opens a tab ${label}: stops after one click, one opened, one request`,
      !r.isError &&
        /sent one press and release of the two/.test(r.json.done) &&
        /tab \d+ opened since the first click began$/.test(r.json.done) &&
        pressed(await events()).length === 5 &&
        (await tabsWith(title)) === 1 &&
        site.hits.filter((h) => h.includes(title)).length === 1,
      `${r.text}\n${await tabsWith(title)} ${JSON.stringify(site.hits.slice(-3))}`,
    )
    // Closed again: left open, a window of its own is where the next pages would open.
    const openedTab = Number(/tab (\d+) opened/.exec(r.json?.done ?? '')?.[1])
    if (Number.isInteger(openedTab)) await m.call('close_tab', { tabId: openedTab })
  }
  // A button that redraws what is inside it on a click was still the one clicked.
  await fresh(
    `btn.innerHTML = "<span id=icon>Gesture button</span>"; btn.onclick = () => (btn.innerHTML = "<span id=icon>Gesture button</span>");`,
  )
  r = await click('Gesture button')
  ok(
    "click: a button that redraws its contents on the click was clicked, and the result doesn't say the click went elsewhere",
    !r.isError &&
      !('clickedElsewhere' in r.json) &&
      !('clickSkipped' in r.json) &&
      pressed(await events()).at(-1)?.type === 'click',
    r.text,
  )
  await fresh(
    `btn.innerHTML = "<span id=icon>Gesture button</span>"; btn.onclick = () => { btn.onclick = null; btn.innerHTML = "<span id=newIcon>Gesture button</span>"; };`,
  )
  r = await click('Gesture button', { count: 2 })
  ev = pressed(await events())
  ok(
    'double click on a button that redraws its contents on the first click: both clicks and the dblclick went to it, and the result says double-clicked',
    !r.isError &&
      /^double-clicked e\d+: /.test(r.json.done) &&
      !('clickedElsewhere' in r.json) &&
      !('secondClick' in r.json) &&
      ev.map((e) => e.target).join() ===
        'icon,icon,icon,icon,icon,newIcon,newIcon,newIcon,newIcon,newIcon,newIcon' &&
      (await counts()).dbl === 1,
    `${r.text}\n${JSON.stringify(ev)}`,
  )
  // A button that disables itself on a click gets no second click: Firefox
  // sends a disabled control the pointer events only.
  await fresh(`btn.onclick = () => (btn.disabled = true);`)
  r = await click('Gesture button', { count: 2 })
  ev = pressed(await events())
  ok(
    "double click on a button that disables itself on the first click: the result says the second click wasn't sent, and counts no click the page didn't get",
    !r.isError &&
      /^asked for a double click on e\d+; sent two presses and releases, .*: the first click went to e\d+; the second click wasn't sent \(see clickSkipped in secondClick\); no dblclick was sent$/.test(
        r.json.done,
      ) &&
      !!r.json.secondClick?.clickSkipped &&
      ev.map((e) => e.type).join() ===
        'pointerdown,mousedown,pointerup,mouseup,click,pointerdown,pointerup' &&
      (await counts()).dbl === 0,
    `${r.text}\n${JSON.stringify(ev)}`,
  )
  // The second click's own half second is watched: a first click that keeps
  // the page busy past the first's.
  await fresh(
    `btn.onclick = () => { if (window.begun) return; window.begun = true; const end = performance.now() + 650; while (performance.now() < end); }; btn.ondblclick = () => (document.title = "Double");`,
  )
  r = await click('Gesture button', { count: 2 })
  ok(
    'double click after a slow first click: what the dblclick changed is seen',
    !r.isError &&
      /^double-clicked e\d+: /.test(r.json.done) &&
      r.json.observed.domChanged === true &&
      r.json.title === 'Double',
    r.text,
  )
  // A right click whose contextmenu handler acts without cancelling it.
  await fresh(`btn.oncontextmenu = () => { window.open("/page?title=Gesture+fromright"); };`)
  r = await click('Gesture button', { button: 'right' })
  await sleep(300)
  ok(
    "right click: a page that opens a tab on contextmenu without cancelling it: the result says it wasn't cancelled, lists the tab, and doesn't say nothing happened",
    !r.isError &&
      r.json.contextMenu ===
        "the page didn't cancel contextmenu; a synthetic right click can't open the browser's own menu" &&
      r.json.observed.newTabs.length === 1 &&
      (await tabsWith('Gesture+fromright')) === 1,
    r.text,
  )
  // A press whose element the page replaces: no click follows, and the
  // release's mouseup carries detail 0, as Firefox's does.
  for (const [button, n] of [
    ['left', 0],
    ['right', 2],
  ]) {
    await fresh(
      `btn.onmousedown = () => { const b = document.createElement("button"); b.id = "swapped"; b.textContent = "Swapped"; b.style.width = "300px"; btn.replaceWith(b); };`,
    )
    r = await click('Gesture button', { button })
    ev = pressed(await events())
    const up = ev.find((e) => e.type === 'mouseup')
    ok(
      `${button} click on a button its mousedown handler replaces: the replacement gets a mouseup with detail 0 and no click, and the result says no click was sent`,
      !r.isError &&
        !!r.json.clickSkipped &&
        up?.target === 'swapped' &&
        up.detail === 0 &&
        up.button === n &&
        !ev.some((e) => e.type === 'click' || e.type === 'auxclick'),
      `${r.text}\n${JSON.stringify(ev)}`,
    )
  }
  // An address that changes in place stops it too: a route change that
  // redraws the page puts another control at the point.
  await fresh(
    `btn.onclick = () => { history.pushState({}, "", "?route=2"); const n = document.createElement("button"); n.id = "confirm"; n.textContent = "Confirm"; n.style.width = "300px"; n.onclick = () => (window.c.confirmed = 1); btn.replaceWith(n); };`,
  )
  r = await click('Gesture button', { count: 2 })
  ev = pressed(await events())
  ok(
    'double click on a button whose click changes the address in place and puts a Confirm button there: stops after one click, and Confirm gets nothing',
    !r.isError &&
      /sent one press and release of the two/.test(r.json.done) &&
      /The second wasn't sent: the address changed in place after the first click \(a #fragment or a route change\), so what is at the point may have changed$/.test(
        r.json.done,
      ) &&
      ev.length === 5 &&
      ev.every((e) => e.target === 'btn') &&
      !(await counts()).confirmed,
    `${r.text}\n${JSON.stringify(ev)}`,
  )
  // A page that only keeps its selection in the address: a second call is the double click.
  await fresh(
    `btn.addEventListener("click", () => history.replaceState({}, "", location.pathname + location.search.replace(/&sel=1$/, "") + "&sel=1"));`,
  )
  r = await click('Gesture button', { count: 2 })
  const stoppedFirst = /The second wasn't sent: the address changed in place/.test(r.json?.done ?? '')
  r = await click('Gesture button', { count: 2 })
  ok(
    'double click on a button that keeps its selection in the address: the first call stops after one click, and a second call is the double click',
    stoppedFirst && !r.isError && /^double-clicked e\d+: /.test(r.json.done) && (await counts()).dbl === 1,
    r.text,
  )
  // A link in a frame: its frame starts the navigation, not the tab. The
  // address answers late, so the frame still shows the old page at the check.
  const frameUrl = site.url('/pages/gesture-frame.html?gf=1')
  const frameTop = await t.open(frameUrl)
  await until(
    async () =>
      (await t.bidi.send('browsingContext.getTree', { root: frameTop })).contexts[0]?.children?.length === 1,
  )
  const frameCtx = (await t.bidi.send('browsingContext.getTree', { root: frameTop })).contexts[0].children[0]
    .context
  await t.evaluate(
    frameCtx,
    `document.getElementById("link").setAttribute("href", "/slow?ms=1500&title=Gesture+frame+link"), sessionStorage.link = 0, true`,
  )
  const frameTab = await m.tabIdFor(frameUrl)
  r = await m.call('click', {
    ref: refOf((await snap({ tabId: frameTab })).text, 'link', 'Gesture link'),
    count: 2,
  })
  await until(
    async () =>
      (
        await t.bidi.send('browsingContext.getTree', { root: frameTop })
      ).contexts[0]?.children?.[0]?.url?.includes('/slow'),
    5000,
  )
  ok(
    "double click on a link inside a frame: stops after one click, saying a navigation of the ref's frame began; the site got one request and the frame's page one click",
    !r.isError &&
      /sent one press and release of the two/.test(r.json.done) &&
      /a navigation of the ref's frame began/.test(r.json.done) &&
      r.json.observed.navigated === false &&
      site.hits.filter((h) => h.includes('Gesture+frame+link')).length === 1 &&
      (await t.evaluate(frameTop, '+sessionStorage.link')) === 1 &&
      (await t.evaluate(frameTop, 'location.pathname')) === '/pages/gesture-frame.html',
    `${r.text}\n${JSON.stringify(site.hits.slice(-4))}`,
  )
  // Two frames down, with a link that loads in the frame between: neither
  // the tab nor the ref's own frame starts the navigation.
  const deepUrl = site.url('/pages/gesture-frame.html?gf=2')
  const deepTop = await t.open(deepUrl)
  await t.evaluate(deepTop, `document.getElementById("inner").src = "/pages/gesture-frame.html?gf=3", true`)
  const deepTree = async () => (await t.bidi.send('browsingContext.getTree', { root: deepTop })).contexts[0]
  const deepCtx = await until(async () => {
    const mid = (await deepTree()).children?.[0]
    return (
      mid?.url?.includes('gf=3') &&
      mid.children?.[0]?.url?.includes('gestures.html') &&
      mid.children[0].context
    )
  })
  await until(() =>
    t
      .evaluate(deepCtx, `document.readyState === "complete" && !!document.getElementById("link")`)
      .catch(() => false),
  )
  await t.evaluate(
    deepCtx,
    `(() => { const a = document.getElementById("link"); a.target = "_parent"; a.setAttribute("href", "/slow?ms=1500&title=Gesture+deep+link"); sessionStorage.link = 0; })(), true`,
  )
  const deepTab = await m.tabIdFor(deepUrl)
  r = await m.call('click', {
    ref: refOf((await snap({ tabId: deepTab })).text, 'link', 'Gesture link'),
    count: 2,
  })
  await until(async () => (await deepTree()).children?.[0]?.url?.includes('/slow'), 5000)
  ok(
    "double click on a link two frames down that loads in the frame between: stops after one click, saying a navigation of a frame around the ref's began; one request, one click",
    !r.isError &&
      /sent one press and release of the two/.test(r.json.done) &&
      /a navigation of a frame around the ref's began$/.test(r.json.done) &&
      site.hits.filter((h) => h.includes('Gesture+deep+link')).length === 1 &&
      (await t.evaluate(deepTop, '+sessionStorage.link')) === 1,
    `${r.text}\n${JSON.stringify(site.hits.slice(-4))}`,
  )
  // A first click that closes its own tab.
  const closingTab = (await m.call('open_tab', { url: site.url('/pages/clicks.html?n=gesture-closing') }))
    .json.tabId
  r = await m.call('click', {
    ref: refOf((await snap({ tabId: closingTab })).text, 'button', 'Close window'),
    count: 2,
  })
  ok(
    'double click on a button that closes its tab: stops after one click, and the tab is gone',
    !r.isError &&
      /sent one press and release of the two/.test(r.json.done) &&
      /(the first click went to e\d+\. The second wasn't sent: the tab closed|the page went away during the first, before it said how its events went\. The second wasn't sent)$/.test(
        r.json.done,
      ) &&
      r.json.observed.closed === true &&
      r.json.closed === true &&
      !(await t.windows()).flat().some((u) => u.includes('n=gesture-closing')),
    r.text,
  )
  // A first click that opens an alert: its step never answers.
  g = await open()
  seen = 0
  const t1 = Date.now()
  r = await click('Gesture alert', { count: 2 })
  const alertMs = Date.now() - t1
  await t.bidi.send('browsingContext.handleUserPrompt', { context: g.context, accept: true })
  await sleep(300)
  ev = await events()
  ok(
    'double click whose first click opens an alert: the call stops there, saying the step was sent, and the page got one click',
    r.isError &&
      /^PAGE_TIMEOUT: the page stopped answering during the click: its pointerClick step was sent/.test(
        r.text,
      ) &&
      alertMs < 6500 &&
      (await counts()).alerts === 1 &&
      pressed(ev)
        .map((e) => e.type)
        .join() === 'pointerdown,mousedown,pointerup,mouseup,click',
    `${alertMs} ms\n${r.text}\n${JSON.stringify(pressed(ev))}`,
  )

  // ---------- refusals, and what isn't given ----------
  const farRef = await refIn(g, 'button', 'Far gesture button')
  const y0 = await inPage('window.scrollY')
  const untouched = async () => (await inPage('window.scrollY')) === y0 && (await events()).length === 0
  await events()
  for (const [args, want, label] of [
    [
      { button: 'back' },
      /^INVALID_REQUEST: Invalid arguments for click: "button" must be one of "left", "middle", "right"$/,
      'a button outside its list',
    ],
    [
      { modifiers: ['Hyper'] },
      /^INVALID_REQUEST: Invalid arguments for click: "modifiers" must be a list of "Alt", "Control", "Meta", "Shift"$/,
      'a modifier outside its list',
    ],
    [
      { modifiers: 'Shift' },
      /^INVALID_REQUEST: Invalid arguments for click: "modifiers" must be a list of strings$/,
      "modifiers that isn't a list",
    ],
    [
      { count: 3 },
      /^INVALID_REQUEST: Invalid arguments for click: "count" must be one of 1, 2$/,
      'a count outside its list',
    ],
    [
      { count: 2, button: 'right' },
      /^INVALID_REQUEST: count 2 goes with the left button only\. Nothing was done\.$/,
      'count 2 with the right button',
    ],
    [
      { count: 2, button: 'middle' },
      /^INVALID_REQUEST: count 2 goes with the left button only\. Nothing was done\.$/,
      'count 2 with the middle button',
    ],
  ]) {
    r = await m.call('click', { ref: farRef, ...args })
    ok(
      `refused, with nothing recorded by the page and nothing scrolled: ${label}`,
      r.isError && want.test(r.text) && (await untouched()),
      r.text,
    )
  }
  // The add-on holds the same rules for a caller on the socket.
  for (const [params, want] of [
    [{ button: 'back' }, /^button must be "left", "middle" or "right"\. Nothing was done\.$/],
    [
      { modifiers: ['Hyper'] },
      /^modifiers must be a list of "Alt", "Control", "Meta" and "Shift"\. Nothing was done\.$/,
    ],
    [{ modifiers: 'Shift' }, /^modifiers must be a list/],
    [{ count: 3 }, /^count must be 1 or 2\. Nothing was done\.$/],
  ]) {
    const raw = await t.raw({
      protocol,
      id: 1,
      method: 'click',
      params: { ref: farRef, ...params },
      deadline: Date.now() + 30_000,
    })
    ok(
      `refused by the add-on itself, with nothing done: ${JSON.stringify(params)}`,
      want.test(raw.error?.message ?? '') && (await untouched()),
      JSON.stringify(raw),
    )
  }
  // Real clicks cannot bypass a covered target, even with a gesture.
  for (const [args, label] of [
    [{ button: 'right' }, 'button'],
    [{ modifiers: ['Shift'] }, 'modifiers'],
    [{ count: 2 }, 'count'],
  ]) {
    r = await m.call('click', { ref: farRef, real: true, force: true, ...args })
    const raw = await t.raw({
      protocol,
      id: 2,
      method: 'click',
      params: { ref: farRef, real: true, force: true, ...args },
    })
    ok(
      `real with ${label}: refused before scrolling or pressing`,
      r.isError &&
        /^INVALID_REQUEST: .*real and force can't go together/.test(r.text) &&
        raw.error?.code === 'INVALID_REQUEST' &&
        /real and force can't go together/.test(raw.error.message) &&
        (await untouched()),
      r.text + JSON.stringify(raw),
    )
  }
  // None given, null, or at their defaults: the plain click, answering as today.
  const plainDone = (x) =>
    new RegExp(`^clicked ${x.ref}: synthetic pointer and mouse events at its centre, then a click$`)
  for (const [more, label] of [
    [{}, 'none given'],
    [{ button: null, modifiers: null, count: null }, 'null for each'],
    [{ button: 'left', modifiers: [], count: 1 }, 'each at its default'],
  ]) {
    const ref = await refIn(g, 'button', 'Gesture button')
    await events()
    r = await m.call('click', { ref, ...more })
    ev = await events()
    ok(
      `a plain click, ${label}: one left click, answering as today`,
      !r.isError &&
        plainDone({ ref }).test(r.json.done) &&
        /^Dialogs can't be read just now \([^\n]*(?:accessibility|AT-SPI|atspi)[^\n]*\)/.test(
          r.json.dialogCheck,
        ) &&
        Object.keys(r.json)
          .filter((k) => k !== 'dialogCheck')
          .join() === 'tabId,done,verified,note,observed,url,title,user' &&
        shape(ev) === 'pointerdown/0/1/0 mousedown/0/1/1 pointerup/0/0/0 mouseup/0/0/1 click/0/0/1',
      `${r.text}\n${JSON.stringify(ev)}`,
    )
  }
}
