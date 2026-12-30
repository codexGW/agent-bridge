// MCP calls go through the installed host. BiDi supplies independent observations
// and page changes only in the browser owned by the test harness.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { sleep, until } from '../harness.mjs'
import { decodePng, imageSize } from '../image.mjs'

function ok(label, condition, detail) {
  assert.ok(condition, label + '\n' + String(detail).slice(0, 2000))
  console.log('ok  ' + label)
}

const lineOf = (text, id) => text.split('\n').find((l) => l.startsWith(`${id} `))
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
// The ref on an element's line: refOf(text, "button", "Pay now").
const refOf = (text, role, name) =>
  text.match(new RegExp(`- ${role} "${esc(name)}"[^\\n]*?\\[ref=(e\\d+)\\]`))?.[1]
const refNums = (text) => [...text.matchAll(/\[ref=e(\d+)\]/g)].map((x) => Number(x[1]))
const tabIn = (text) => Number(/^Tab (\d+): /m.exec(text)?.[1])

const UNREAD =
  /\nDialogs can't be read just now \([^\n]*(?:accessibility|AT-SPI|atspi)[^\n]*\), so one over this page wouldn't have been seen; handle_dialog asks afresh\.$/
const note = (s) => s.text.replace(UNREAD, '')

export async function reading(t, m, site) {
  let maxRef = 0
  const page = (title) => site.url(`/page?title=${encodeURIComponent(title)}`)
  const snap = async (args = {}) => {
    const x = await m.call('snapshot', args)
    maxRef = Math.max(maxRef, ...refNums(x.text))
    return x
  }

  const ctx = { t, m, site, snap, page }
  const outlineTab = await outline(ctx)
  await frames(ctx)
  await restricted(ctx)
  await references(ctx, outlineTab)
  await screenshots(ctx)
  await changes(ctx)

  await t.restart()
  const next = await t.mcp()
  const opened = await next.call('open_tab', { url: page('After restart') })
  assert.equal(opened.json.loaded, true)
  const after = await next.call('snapshot', { tabId: opened.json.tabId })
  const numbers = refNums(after.text)
  ok(
    'restart: refs continue above every number seen before restart',
    !after.isError && numbers.length && Math.min(...numbers) > maxRef,
    after.text,
  )
  return next
}

async function outline({ t, m, site, snap }) {
  let r
  // ---------- snapshot: the outline ----------
  const outlineUrl = site.url('/pages/outline.html')
  const outlineCtx = await t.open(outlineUrl)
  r = await snap()
  const outlineTab = tabIn(r.text)
  const currentNow = Number(/^Current tab: (\d+) /.exec((await m.call('list_tabs')).text)?.[1])
  ok(
    "snapshot: without tabId, reads the user's current tab and says the user is on it",
    !r.isError &&
      r.text.startsWith('The user is on this tab now.\n') &&
      outlineTab === currentNow &&
      r.text.includes(`Tab ${outlineTab}: Outline fixture\nURL: ${outlineUrl}\n`),
    r.text.slice(0, 400),
  )
  assert.match(r.text, /Dialogs can't be read just now \([^\n]*(?:accessibility|AT-SPI|atspi)[^\n]*\)/)
  assert.match(r.text, /textbox "Secret field" \[ref=e\d+\] value="••••"/)
  assert.doesNotMatch(r.text, /NEVER-PRINT-THIS/)
  assert.equal(r.text.match(/- banner/g).length, 1) // not the header of an article
  // data-x="role|name" on the fixture marks what the outline must show.
  const expected = await t.evaluate(
    outlineCtx,
    `(() => { const out = []; const visit = (root) => { for (const el of root.querySelectorAll("*")) { if (el.dataset?.x !== undefined) out.push(el.dataset.x); if (el.shadowRoot) visit(el.shadowRoot); } }; visit(document); return out; })()`,
  )
  const outLines = r.text.split('\n').map((l) => l.trim())
  const shows = (role, name) =>
    role === 'text'
      ? outLines.includes(`- text: ${name}`)
      : outLines.some((l) =>
          name
            ? l.startsWith(`- ${role} "${name}" [ref=e`)
            : new RegExp(`^- ${role} \\[ref=e\\d+\\]`).test(l),
        )
  const missing = expected.filter((spec) => !shows(...spec.split('|')))
  ok(
    `snapshot: every role and name the fixture marks is shown, with a ref (${expected.length})`,
    expected.length > 60 && !missing.length,
    JSON.stringify(missing),
  )
  const outlineChecks = [
    `textbox "Full name" \\[ref=e\\d+\\] value="Ada Lovelace" \\(required\\)`,
    `checkbox "Gift wrap" \\[ref=e\\d+\\] \\(checked\\)`,
    `checkbox "Save address" \\[ref=e\\d+\\]$`,
    `button "Options" \\[ref=e\\d+\\] \\(expanded\\)`,
    `textbox "Card number" \\[ref=e\\d+\\] \\(disabled\\)`,
    `combobox "Country" \\[ref=e\\d+\\] value="Norway"`,
    `option "Norway" \\[ref=e\\d+\\] \\(selected\\)`,
    `heading "Shipping" \\[ref=e\\d+\\] \\(level=2\\)`,
    `link "Home" \\[ref=e\\d+\\] url=/a$`,
    `link "To the form" \\[ref=e\\d+\\] url=#street$`,
    `link "Elsewhere" \\[ref=e\\d+\\] url=http://example\\.org/c$`,
    `switch "Dark mode" \\[ref=e\\d+\\] \\(checked\\)`,
    `generic "Notes editor" \\[ref=e\\d+\\] \\(editable\\)`,
    `paragraph "First note" \\[ref=e\\d+\\]$`,
    `slider "Thermostat" \\[ref=e\\d+\\] value="21 °C"`,
    `slider "Volume" \\[ref=e\\d+\\] value="40"`,
    `progressbar "Progress" \\[ref=e\\d+\\] value="30%"`,
    `meter "Battery" \\[ref=e\\d+\\] value="0.6"`,
    `button "Attachment" \\[ref=e\\d+\\] value="notes.txt"`,
    `textbox "Search the site" \\[ref=e\\d+\\]$`,
    `textbox "Formula part" \\[ref=e\\d+\\]$`,
    `meter "Drawing part" \\[ref=e\\d+\\]$`,
    `button "Bold" \\[ref=e\\d+\\] \\(pressed\\)`,
    `button "Later" \\[ref=e\\d+\\] \\(disabled\\)`,
    `textbox "Member number" \\[ref=e\\d+\\] \\(readonly\\)`,
    `textbox "Family name" \\[ref=e\\d+\\] \\(required\\)`,
    `listitem \\[ref=e\\d+\\] \\(checked\\)`,
    `row \\[ref=e\\d+\\] \\(selected\\)`,
    `heading "Third level" \\[ref=e\\d+\\] \\(level=3\\)`,
    `combobox "Size" \\[ref=e\\d+\\] value="Large \\(L\\)"`,
    `heading "Div heading" \\[ref=e\\d+\\] \\(level=2\\)`,
  ].filter((re) => !new RegExp(`^\\s*- ${re}`, 'm').test(r.text))
  ok(
    "snapshot: values and states (value, ARIA and native ranges, chosen file, required, checked, expanded, disabled, selected, level, url, editable), and a name from an element's aria-label",
    !outlineChecks.length,
    outlineChecks.join('\n'),
  )
  ok(
    'snapshot: nothing hidden is shown (hidden, display:none, visibility, aria-hidden, inert, template, noscript, hidden input)',
    !/HIDDEN-/.test(r.text),
    r.text.match(/HIDDEN-\w+/g),
  )
  const closedRef = refOf(r.text, 'button', 'Closed shadow button')
  const closedPart = await snap({ ref: closedRef })
  ok(
    'snapshot: a closed shadow root is read, and its refs work',
    closedRef &&
      new RegExp(`^- button "Closed shadow button" \\[ref=${closedRef}\\]$`, 'm').test(closedPart.text),
    closedPart.text,
  )
  await t.evaluate(outlineCtx, `document.getElementById("street").focus()`)
  const again = await snap({ tabId: outlineTab })
  ok(
    'snapshot: the same element has the same ref in a later snapshot',
    refOf(again.text, 'textbox', 'Street') === refOf(r.text, 'textbox', 'Street') &&
      refNums(again.text).join() === refNums(r.text).join(),
    `${refOf(r.text, 'textbox', 'Street')} ${refOf(again.text, 'textbox', 'Street')}`,
  )
  ok(
    'snapshot: the focused element is marked',
    new RegExp(`textbox "Street" \\[ref=e\\d+\\] \\(focused\\)`).test(again.text),
    again.text,
  )

  r = await snap({ interactive: true })
  ok(
    'interactive: controls with refs, and headings; no text or paragraphs',
    ['Street', 'Phone number', 'Shadow field'].every((n) => refOf(r.text, 'textbox', n)) &&
      refOf(r.text, 'button', 'Pay now') &&
      refOf(r.text, 'video', 'Clip') &&
      refOf(r.text, 'audio', 'Recording') &&
      refOf(r.text, 'heading', 'Shipping') &&
      !/- paragraph|- text:|- LabelText/.test(r.text) &&
      /^Showing: interactive elements$/m.test(r.text),
    r.text,
  )
  ok(
    'interactive: disabled controls kept, with their state',
    /textbox "Card number" \[ref=e\d+\] \(disabled\)/.test(r.text),
    r.text,
  )
  ok(
    'interactive: a <details> summary is there to open it',
    refOf(r.text, 'DisclosureTriangle', 'More') &&
      /- DisclosureTriangle "Open details" \[ref=e\d+\] \(expanded\)/.test(r.text),
    r.text,
  )
  assert.ok(refOf(r.text, 'option', 'Turquoise'))
  assert.ok(refOf(r.text, 'treeitem', 'Child item'))
  assert.doesNotMatch(r.text, /option "Norway"/)
  const formRef = refOf(again.text, 'form', 'Checkout')
  r = await snap({ ref: formRef })
  ok(
    "snapshot: ref shows only the part inside that element, on the ref's own tab",
    !r.isError &&
      tabIn(r.text) === outlineTab &&
      /textbox "Street"/.test(r.text) &&
      !/Company logo|RootWebArea|navigation "Main"/.test(r.text) &&
      r.text.includes(`Showing: inside ${formRef}`),
    r.text,
  )
  r = await snap({ maxChars: 1000 })
  ok(
    'snapshot: maxChars cuts the outline and says so',
    r.text.lastIndexOf('\n… truncated at ') <= 1000 &&
      /\n… truncated at \d+ characters \(pass a larger maxChars[^\n]*$/.test(r.text),
    `${r.text.length}\n${r.text.slice(-200)}`,
  )

  // diff: the first time with these options there is nothing to compare.
  r = await snap({ tabId: outlineTab, interactive: true, diff: true })
  ok(
    'diff: the first call with these options shows everything and says why',
    /\(No earlier snapshot of this page with these options to compare against, so here is all of it\.\)/.test(
      r.text,
    ) && refOf(r.text, 'textbox', 'Street'),
    r.text.slice(0, 600),
  )
  await t.evaluate(
    outlineCtx,
    `document.querySelector("h2").textContent = "Shipping now"; document.querySelector('[aria-label="Help"]').remove(); document.querySelector("main").append(Object.assign(document.createElement("button"), { textContent: "Added later" }))`,
  )
  r = await snap({ tabId: outlineTab, interactive: true, diff: true })
  const changes = r.text.split('\n').filter((l) => /^[+-] /.test(l))
  ok(
    'diff: lists the lines added and gone, and nothing else',
    /^Changes since the last snapshot/m.test(r.text) &&
      changes.length === 4 &&
      changes.some((l) => /^\+ +- heading "Shipping now" \[ref=e\d+\] \(level=2\)$/.test(l)) &&
      changes.some((l) => /^- +- heading "Shipping" \[ref=e\d+\] \(level=2\)$/.test(l)) &&
      changes.some((l) => /^\+ +- button "Added later" \[ref=e\d+\]$/.test(l)) &&
      changes.some((l) => /^- +- button "Help" \[ref=e\d+\]$/.test(l)),
    r.text,
  )
  r = await snap({ tabId: outlineTab, interactive: true, diff: true })
  ok(
    'diff: no changes since then',
    r.text.endsWith('\n\nNo changes since the last snapshot of this tab.'),
    r.text,
  )
  await t.evaluate(outlineCtx, `history.pushState(null, '', '/pages/moved?in=place')`)
  r = await snap({ tabId: outlineTab, interactive: true, diff: true })
  ok(
    'diff: an address that changed in place changes no link of the page',
    r.text.includes(`URL: ${site.url('/pages/moved?in=place')}\n`) &&
      r.text.endsWith('\n\nNo changes since the last snapshot of this tab.'),
    r.text,
  )
  r = await snap({ tabId: outlineTab, urls: false })
  ok(
    'snapshot: urls false leaves out the addresses of links, and says so',
    /^Showing: no link addresses$/m.test(r.text) && refOf(r.text, 'link', 'Home') && !/ url=/.test(r.text),
    r.text,
  )

  await t.open(site.url('/pages/shadow.html'))
  const slots = await snap()
  const realRef = refOf(slots.text, 'button', 'Real action')
  const realPart = await snap({ ref: realRef })
  ok(
    'snapshot: closed shadow roots show what their slots show: slotted content (named, default, assigned by hand), or the fallback when nothing is slotted',
    /- heading "Real title" \[ref=e\d+\] \(level=2\)/.test(slots.text) &&
      refOf(slots.text, 'button', 'Only fallback') &&
      refOf(slots.text, 'button', 'Assigned by hand') &&
      !/Fallback (title|action)|Not assigned/.test(slots.text) &&
      new RegExp(`^- button "Real action" \\[ref=${realRef}\\]$`, 'm').test(realPart.text),
    `${slots.text}\n${realPart.text}`,
  )
  // A mail list: each row's controls on one line, every name shown once.
  await t.open(site.url('/pages/rows.html'))
  r = await snap({ interactive: true })
  const rowLines = r.text.split('\n').filter((l) => /^\s*- row: /.test(l))
  ok(
    "interactive: a table row's controls share one line, a <details> summary in it too",
    rowLines.length === 2 &&
      (rowLines[0].match(/\[ref=e\d+\]/g) ?? []).length === 4 &&
      (rowLines[1]?.match(/\[ref=e\d+\]/g) ?? []).length === 5 &&
      /\| DisclosureTriangle "More actions" \[ref=e\d+\]$/.test(rowLines[1]) &&
      !/Archive/.test(r.text),
    r.text,
  )
  ok(
    'interactive: in a row, the first name is cut at 80 characters and later ones at 40',
    (rowLines[0]?.match(/checkbox "([^"]*)"/)?.[1] ?? '').length === 80 &&
      /\| link "Notes on the Analytical Engine - The en…" \[ref=e\d+\]/.test(rowLines[0]) &&
      /\| button "Not starred" \[ref=e\d+\] \| switch "Not important" \[ref=e\d+\]/.test(rowLines[0]) &&
      /switch "Important according to the filter\." \[ref=e\d+\] \(checked\)/.test(rowLines[1]),
    rowLines.join('\n'),
  )
  ok(
    'interactive: controls outside rows keep their own lines',
    /\n\s*- button "After the table" \[ref=e\d+\]/.test(r.text) &&
      /\n\s*- button "Delete" \[ref=e\d+\]/.test(r.text),
    r.text,
  )
  const rowRef = rowLines[1]?.match(/switch "Important[^\]]*\[ref=(e\d+)\]/)?.[1]
  const rowPart = await snap({ ref: rowRef })
  ok(
    'interactive: a ref from a row line names its control',
    /^- switch "Important according to the filter\." \[ref=e\d+\] \(checked\)$/m.test(rowPart.text),
    rowPart.text,
  )
  r = await snap()
  ok(
    'snapshot: a full snapshot keeps one line per element',
    !/- row: /.test(r.text) && /- checkbox "unread, Ada/.test(r.text),
    r.text,
  )

  // What can be acted on is listed whatever its role: a clickable row, a day in a calendar, an editable page.
  const actionable = await t.open(site.url('/pages/actionable.html'))
  const marked = await t.evaluate(
    actionable,
    `[...document.querySelectorAll('[data-x]')].map((el) => el.dataset.x)`,
  )
  r = await snap({ interactive: true })
  const listed = (mark) => {
    const [role, name] = mark.split('|')
    const before = role === 'row' ? '-' : '[-:|]' // a row has a line of its own
    return new RegExp(`${before} ${role}${name && ` "${esc(name)}"`} \\[ref=(e\\d+)\\]`).exec(r.text)?.[1]
  }
  const bodies = () => ['Editable body', 'Editable page'].map((name) => refOf(r.text, 'generic', name))
  const editors = bodies()
  const refs = r.text.match(/(?<=\[ref=e)\d+/g)
  ok(
    `interactive: lists what can be acted on whatever its role, and nothing else has a ref (${marked.length})`,
    marked.every(listed) &&
      editors.every(Boolean) &&
      refs.length === marked.length + editors.length &&
      refs.at(-1) - refs[0] === refs.length - 1,
    `${JSON.stringify(marked.filter((mark) => !listed(mark)))}, ${editors}, refs ${refs}\n${r.text}`,
  )
  ok(
    "interactive: a clickable row's controls are on one line under it, and a calendar's days on one line",
    /( *)- row "Order 1001 Pending" \[ref=e\d+\]\n\1 {2}- row: link "Pending: /.test(r.text) &&
      /- row: gridcell "14" \[ref=e\d+\] \(selected\) \| gridcell "15" \[ref=e\d+\]$/m.test(r.text),
    r.text,
  )
  const pressed = ['row|Order 1001 Pending', 'gridcell|15', 'listitem|Item with onclick']
  for (const mark of pressed) await m.call('click', { ref: listed(mark) })
  const hits = await t.evaluate(actionable, 'window.hits')
  ok(
    'interactive: refs of those elements can be clicked',
    hits.join() === pressed.join(),
    `${JSON.stringify(hits)}\n${r.text}`,
  )
  r = await snap({})
  ok(
    "snapshot: the full outline has refs for a button that the page calls decoration, one in a control's frame and the bodies of editable pages, and names no article by its text",
    refOf(r.text, 'presentation', 'Button as decoration') &&
      refOf(r.text, 'button', 'Part of the player') &&
      bodies().join() === editors.join() &&
      /- article \[ref=e\d+\]\n *- text: Focusable article/.test(r.text),
    `${editors}\n${r.text}`,
  )
  const typed = []
  for (const ref of editors) typed.push(await m.call('type', { ref, text: 'Typed' }))
  const held = await t.evaluate(
    actionable,
    `[...document.querySelectorAll('iframe[data-x]')].map((f) => f.contentDocument.body.innerText.trim())`,
  )
  ok(
    'interactive: typing into the body of an editable page replaces its text',
    typed.every((x) => x.json?.verified === true) && held.join() === 'Typed,Typed',
    `${JSON.stringify(held)}\n${typed.map((x) => x.text).join('\n')}`,
  )

  await t.open(site.url('/pages/deep.html'))
  const twice = [await snap({ interactive: true }), await snap({ interactive: true })]
  const [had, kept] = twice.map(({ text }) => ['Deep', 'Next'].map((name) => refOf(text, 'button', name)))
  r = await snap()
  ok(
    'interactive: a page too deep for a full outline still has all its buttons, with the same refs each time',
    Number(had[1]?.slice(1)) === Number(had[0]?.slice(1)) + 1 &&
      had.join() === kept.join() &&
      !twice.some(({ text }) => /Incomplete/.test(text)) &&
      /\nIncomplete: the page: deeper than 100/.test(r.text),
    `${had} ${kept}\n${twice[0].text.slice(0, 1000)}\n${r.text.slice(0, 1000)}`,
  )

  return outlineTab
}

async function frames({ t, site, snap }) {
  let r
  await t.open(site.url('/pages/strict.html'))
  const strict = await snap()
  assert.match(strict.text, /- text: A page whose security policy forbids running scripts\./)
  // ---------- snapshot: frames ----------
  await t.open(site.url('/pages/frames.html'))
  r = await until(async () => {
    const s = await snap()
    return /heading "Blob inner"/.test(s.text) && s
  }, 5000)
  const frameKinds = [
    ['Same-site frame', 'Same inner'],
    ['Cross-site frame', 'Cross inner'],
    ['Deep frame', 'Deep inner'],
    ['Srcdoc frame', 'Srcdoc inner'],
    ['Blank frame', 'Blank inner'],
    ['Blob frame', 'Blob inner'],
    ['Data frame', 'Data inner'],
    ['Sandboxed frame', 'Sandboxed inner'],
    ['Presentation frame', 'Presentation inner'],
  ]
  const unread = frameKinds.filter(
    ([frame, inner]) =>
      !new RegExp(
        `\\n( *)- Iframe "${frame}" \\[ref=e\\d+\\]\\n\\1  - heading "${inner}" \\[ref=e\\d+\\]`,
      ).test(r?.text ?? ''),
  )
  ok(
    'frames: same-site, cross-site, nested, srcdoc, about:blank written by the page, blob:, data:, sandboxed and role=presentation frames are read in place, with refs',
    r && !unread.length && !/frame not read|Incomplete/.test(r.text),
    `${JSON.stringify(unread)}\n${r?.text}`,
  )
  ok(
    "frames: a frame's frame sits under it",
    /- Iframe "Nested frames" \[ref=e\d+\]\n {4}- paragraph \[ref=e\d+\]\n {6}- text: Middle frame\n {4}- Iframe "Deep frame" \[ref=e\d+\]\n {6}- heading "Deep inner"/.test(
      r?.text,
    ),
    r?.text,
  )
  const frameRefMisses = []
  for (const [, inner] of frameKinds) {
    const p = await snap({ ref: refOf(r?.text ?? '', 'heading', inner) })
    if (!new RegExp(`^- heading "${inner}" \\[ref=e\\d+\\] \\(level=1\\)$`, 'm').test(p.text))
      frameRefMisses.push(p.text)
  }
  for (const b of ['Srcdoc button', 'Blank button', 'Blob button', 'Pay inside']) {
    const p = await snap({ ref: refOf(r?.text ?? '', 'button', b) })
    if (!new RegExp(`^- button "${b}" \\[ref=e\\d+\\]$`, 'm').test(p.text)) frameRefMisses.push(p.text)
  }
  ok('frames: refs inside every kind of frame work', !frameRefMisses.length, frameRefMisses.join('\n---\n'))
  const framesCtx = (await t.bidi.send('browsingContext.getTree', {})).contexts.find(
    (c) => c.url === site.url('/pages/frames.html'),
  )?.context
  await t.evaluate(framesCtx, `document.querySelector('iframe[title="Same-site frame"]').remove()`)
  const removed = await snap({ ref: refOf(r?.text ?? '', 'heading', 'Same inner') })
  ok(
    'frames: a ref inside a frame that was removed is stale',
    removed.isError && /^STALE_REF: .*take a new snapshot/.test(removed.text),
    removed.text,
  )
  const fi = await snap({ interactive: true })
  ok(
    "frames: interactive includes the frames' controls",
    ['Srcdoc button', 'Blank button', 'Blob button'].every((b) => refOf(fi.text, 'button', b)),
    fi.text,
  )
  // Firefox's PDF viewer in a frame: Firefox keeps add-ons out of it.
  await t.open(site.url('/pages/pdf-frame.html'))
  r = await until(async () => {
    const s = await snap()
    return /frame not read/.test(s.text) && s
  }, 5000)
  ok(
    "frames: a frame Firefox refuses (its PDF viewer) says so on its line, with Firefox's reason, and the rest is read",
    r &&
      new RegExp(
        `- Iframe "PDF document" \\[ref=e\\d+\\]\\n {4}- \\(frame not read: Firefox doesn't let add-ons into ${esc(site.url('/doc.pdf'))}: "Missing host permission for the tab or frames"\\)`,
      ).test(r.text) &&
      /^Incomplete: a frame that couldn't be read\.$/m.test(r.text) &&
      refOf(r.text, 'button', 'After the PDF'),
    r?.text,
  )
}

async function restricted({ t, m, site, snap }) {
  let r
  // ---------- pages add-ons can't read ----------
  // A file: page, opened by the user: refused until the user turns on "Access local files".
  const localFile = path.join(t.dirs.root, 'local page.html')
  fs.writeFileSync(
    localFile,
    '<!doctype html><title>Local file</title><h1>Local heading</h1><button>Local button</button>',
  )
  const localUrl = pathToFileURL(localFile).href
  await t.open(localUrl)
  r = await snap()
  ok(
    "file: refused (Firefox's own refusal) while the add-on may not access local files",
    r.isError &&
      r.text.startsWith(`NO_ACCESS: Firefox doesn't let add-ons into the page in tab `) &&
      r.text.endsWith(
        `(${localUrl}): "Missing host permission for the tab or frames". Firefox lets add-ons into file: pages only once the user turns on "Access local files on your computer" in about:addons > Agent Bridge > Permissions.`,
      ),
    r.text,
  )
  await t.allowLocalFiles()
  r = await snap()
  ok(
    'file: read once the user allows the add-on to access local files',
    !r.isError &&
      refOf(r.text, 'heading', 'Local heading') &&
      refOf(r.text, 'button', 'Local button') &&
      r.text.includes(`URL: ${localUrl}`),
    r.text,
  )
  const pdfCtx = await t.open(site.url('/doc.pdf'))
  r = await snap()
  ok(
    "unreadable: Firefox's PDF viewer gives a plain error with Firefox's message",
    r.isError &&
      /^NO_ACCESS: Firefox doesn't let add-ons into the page in tab \d+ \(.*\/doc\.pdf\): "Missing host permission for the tab or frames"\. Mozilla's own sites, the PDF viewer, about: pages and view-source: are closed to add-ons\.$/.test(
        r.text,
      ) &&
      !/PDF TEXT/.test(r.text),
    r.text,
  )
  let s = await m.call('screenshot', { format: 'png' })
  const pdfView = await t.evaluate(pdfCtx, '[innerWidth, innerHeight]')
  let size = s.image && imageSize(s.image.data)
  ok(
    "unreadable: a screenshot of the PDF viewer is its visible area, at CSS-pixel size, and says the page couldn't be measured",
    !s.isError &&
      size?.type === 'png' &&
      size.w === pdfView[0] &&
      size.h === pdfView[1] &&
      /^Screenshot of the visible area: \d+x\d+ PNG, 1 image pixel = 1 CSS pixel; its size couldn't be measured from the page, so it is what Firefox shows: Firefox doesn't let add-ons into/m.test(
        s.text,
      ),
    `${s.text}\n${JSON.stringify(size)} ${pdfView}`,
  )
  await t.open('about:robots')
  r = await snap()
  ok(
    'unreadable: an about: page gives a plain error',
    r.isError &&
      /^NO_ACCESS: Firefox doesn't let add-ons into the page in tab \d+ \(about:robots\): "Firefox ran nothing in it and gave no reason"\./.test(
        r.text,
      ),
    r.text,
  )
  await t.open('about:preferences')
  s = await m.call('screenshot', { format: 'png' })
  size = s.image && imageSize(s.image.data)
  ok(
    "unreadable: Firefox's own settings page gives only the blurred picture Firefox allows, and the note says so",
    !s.isError &&
      size &&
      Math.max(size.w, size.h) <= 300 &&
      /blurred and shrunk to at most 300 pixels by Firefox/.test(s.text),
    `${s.text}\n${JSON.stringify(size)}`,
  )

  const full = await m.call('screenshot', { fullPage: true })
  assert.ok(full.isError && !full.image)
  assert.match(full.text, /^NO_ACCESS:/)

  // A page whose script keeps it busy for 8 s (on a site of its own, so its process is its own).
  const busyCtx = await t.open(site.url('/page?title=Busy').replace('127.0.0.1', 'busy.test'))
  await t.bidi.send('script.evaluate', {
    expression: 'setTimeout(() => { const end = Date.now() + 8000; while (Date.now() < end); }, 0), true',
    target: { context: busyCtx },
    awaitPromise: false,
  })
  await sleep(300)
  const t1 = Date.now()
  r = await snap()
  const busyMs = Date.now() - t1
  assert.match(r.text, /[^\n]*(?:accessibility|AT-SPI|atspi)[^\n]*/)
  assert.doesNotMatch(r.text, /no dialog is open/i)
  ok(
    'timeout: a page busy running a script gets the time-out error after 5 s',
    r.isError &&
      /^PAGE_TIMEOUT: the page didn't answer within 5 s/.test(r.text) &&
      busyMs >= 4900 &&
      busyMs < 7000,
    `${busyMs} ms\n${r.text}`,
  )
  r = await until(
    async () => {
      const x = await snap()
      return !x.isError && x
    },
    10_000,
    500,
  )
  ok(
    "timeout: the page is read once it's free again",
    r && /heading "Busy" \[ref=e\d+\]/.test(r.text),
    r?.text,
  )
}

async function references({ t, m, site, snap, page }, outlineTab) {
  let r, s
  // ---------- refs ----------
  const lifeTab = (await m.call('open_tab', { url: site.url('/pages/lifecycle.html') })).json.tabId
  r = await snap({ tabId: lifeTab })
  ok(
    "snapshot: on a tab the user isn't on, says where the user is",
    r.text.startsWith(`The user is on tab ${tabIn((await snap()).text)} now, not this one.\n`),
    r.text.slice(0, 200),
  )
  const lifeRef = refOf(r.text, 'button', 'Other')
  r = await snap({ tabId: outlineTab, ref: lifeRef })
  ok(
    "refs: a tabId other than the ref's own tab is an error",
    r.isError &&
      r.text ===
        `INVALID_REQUEST: ref ${lifeRef} belongs to tab ${lifeTab}, not tab ${outlineTab}; leave tabId out, or use a ref from a snapshot of tab ${outlineTab}`,
    r.text,
  )
  // The same page loaded again: its new document has an identical button, already read.
  await m.call('navigate', { tabId: lifeTab, url: site.url('/pages/lifecycle.html?again') })
  const newRef = refOf((await snap({ tabId: lifeTab })).text, 'button', 'Other')
  r = await snap({ ref: lifeRef })
  s = await m.call('screenshot', { ref: lifeRef })
  ok(
    'refs: STALE_REF after the tab navigated, for snapshot and screenshot, even with an identical page there now',
    newRef &&
      newRef !== lifeRef &&
      r.isError &&
      /^STALE_REF: .*take a new snapshot/.test(r.text) &&
      s.isError &&
      /^STALE_REF: /.test(s.text) &&
      !s.image,
    `${newRef}\n${r.text}\n${s.text}`,
  )
  // The back/forward cache: the page is cacheable (no no-store) and comes back as it was.
  const bfUrl = site.url('/pages/lifecycle.html?cache=1')
  const bfCtx = await t.open(bfUrl)
  r = await snap()
  const bfTab = tabIn(r.text)
  const bfRef = refOf(r.text, 'button', 'Other')
  await t.bidi.send('browsingContext.navigate', { context: bfCtx, url: page('Away'), wait: 'complete' })
  const away = await snap({ ref: bfRef })
  const isBack = 'location.href === ' + JSON.stringify(bfUrl) + ' && window.lastPageshowPersisted'
  const returned = () => until(async () => (await t.evaluate(bfCtx, isBack).catch(() => null)) ?? false, 5000)
  await t.bidi.send('browsingContext.traverseHistory', { context: bfCtx, delta: -1 })
  const persisted = await returned()
  const back = await snap({ ref: bfRef })
  const backFull = await snap({ tabId: bfTab })
  ok(
    'back/forward cache: a ref is refused while its page is away',
    away.isError && /^STALE_REF: /.test(away.text),
    away.text,
  )
  ok(
    'back/forward cache: the page came back from the cache, and its refs work again',
    persisted === true &&
      !back.isError &&
      new RegExp(`^- button "Other" \\[ref=${bfRef}\\]$`, 'm').test(back.text) &&
      refOf(backFull.text, 'button', 'Other') === bfRef,
    `persisted: ${persisted}\n${back.text}\n${backFull.text}`,
  )
  // A page may send itself the event of one that leaves.
  await t.evaluate(bfCtx, "dispatchEvent(new PageTransitionEvent('pagehide')) && null")
  r = await snap({ ref: bfRef })
  ok('refs: they hold in a page that only says that it leaves', !r.isError, r.text)
  // Firefox puts a page there in the middle of a click too, and that then never answers.
  const start = Date.now()
  r = await m.call('click', { ref: refOf(backFull.text, 'button', 'Leave'), snapshot: 'full' })
  const ms = Date.now() - start
  ok(
    'back/forward cache: a click whose page leaves in the middle of it is answered with the next page',
    ms < 2000 &&
      /^asked for a click on e\d+; its page went away before it said whether the element got it$/.test(
        r.json?.done,
      ) &&
      r.json.observed.navigated === true &&
      /\nTab \d+: Away\n/.test(r.page),
    `${ms} ms\n${r.text}`,
  )
  // It may be back before its answer has been given up.
  await t.bidi.send('browsingContext.traverseHistory', { context: bfCtx, delta: -1 })
  await returned()
  r = await m.call('click', { ref: refOf(backFull.text, 'button', 'Leave and return') })
  await returned()
  s = await snap({ ref: bfRef })
  ok(
    '...and if the page is back at once, its refs hold',
    r.json?.observed.navigated === true && !s.isError,
    `${r.text}\n${s.text}`,
  )

  // A page that never reloads and keeps making elements: 5 rounds of 3,000
  // buttons, past the 10,000 ids a page keeps at once.
  const manyCtx = await t.open(site.url('/pages/many.html'))
  const names = new Map() // ref number -> the one name it was ever shown with
  const aliases = []
  const record = (text) => {
    for (const mm of text.matchAll(/- button "([^"]*)" \[ref=e(\d+)\]/g)) {
      if (names.has(mm[2]) && names.get(mm[2]) !== mm[1])
        aliases.push(`e${mm[2]}: ${names.get(mm[2])} and ${mm[1]}`)
      names.set(mm[2], mm[1])
    }
  }
  r = await snap({ interactive: true, maxChars: 200000 })
  const manyTab = tabIn(r.text)
  record(r.text)
  const keeper = refOf(r.text, 'button', 'Keeper')
  const firstRound = ['R1-0', 'R1-1500', 'R1-2999'].map((n) => refOf(r.text, 'button', n))
  let noRef = 0
  for (let round = 2; round <= 5; round++) {
    await t.evaluate(manyCtx, 'nextRound(3000)')
    r = await snap({ interactive: true, maxChars: 200000 })
    record(r.text)
    noRef += (r.text.match(/\(no ref:/g) ?? []).length
  }
  const lastRound = ['R5-0', 'R5-1500', 'R5-2999'].map((n) => [n, refOf(r.text, 'button', n)])
  const lastMisses = []
  for (const [n, ref] of [...lastRound, ['Keeper', keeper]]) {
    const p = await snap({ ref })
    if (!new RegExp(`^- button "${n}" \\[ref=${ref}\\]$`, 'm').test(p.text))
      lastMisses.push(`${n} ${ref}: ${p.text}`)
  }
  const oldMisses = []
  for (const ref of firstRound) {
    const p = await snap({ ref })
    if (!(p.isError && /^STALE_REF: unknown ref /.test(p.text))) oldMisses.push(`${ref}: ${p.text}`)
  }
  ok(
    'refs: a page that keeps making elements: every element shown gets a ref, and no ref number ever names two elements',
    noRef === 0 && !aliases.length && names.size === 15_001 && refOf(r.text, 'button', 'Keeper') === keeper,
    `no ref: ${noRef}; ${names.size} refs; ${aliases.slice(0, 5).join('; ')}`,
  )
  ok(
    'refs: ...the current refs, and one shown every time, still work',
    !lastMisses.length,
    lastMisses.join('\n'),
  )
  ok(
    'refs: ...refs of elements long gone are refused as stale, never another element, and forgotten',
    firstRound.every(Boolean) && !oldMisses.length,
    oldMisses.join('\n'),
  )
  await m.call('close_tab', { tabId: manyTab })
  r = await snap({ ref: keeper })
  ok(
    "refs: a closed tab's refs are forgotten",
    r.isError && /^STALE_REF: unknown ref e\d+/.test(r.text),
    r.text,
  )
}

async function screenshots({ t, m, site, snap, page }) {
  let r, s, size
  // ---------- screenshot ----------
  const shotCtx = await t.open(site.url('/pages/screenshot.html'))
  r = await snap()
  const shotTab = tabIn(r.text)
  const [greenRef, farRef, blueRef] = ['Green square', 'Far square', 'Blue square'].map((n) =>
    refOf(r.text, 'image', n),
  )
  const view = await t.evaluate(shotCtx, '[visualViewport.width, visualViewport.height]')
  const isColor = (png, x, y, rgb) => png.at(x, y).every((v, i) => Math.abs(v - rgb[i]) <= 8)
  const GREEN = [0, 255, 0]
  const MAGENTA = [255, 0, 255]
  const BLUE = [0, 0, 255]
  s = await m.call('screenshot', { format: 'png' })
  let png = s.image && decodePng(s.image.data)
  ok(
    "screenshot: without tabId, the user's current tab: the visible area as a PNG at CSS-pixel size",
    !s.isError &&
      s.image.mimeType === 'image/png' &&
      png.w === view[0] &&
      png.h === view[1] &&
      isColor(png, 320, 115, GREEN) &&
      isColor(png, 5, 5, [255, 255, 255]),
    `${s.text}\n${png?.w}x${png?.h} ${view}`,
  )
  ok(
    "screenshot: without an accessibility service, the note says dialogs can't be read",
    UNREAD.test(s.text),
    s.text,
  )
  ok(
    'screenshot: the note says where the user is and what the image is',
    note(s) ===
      `The user is on this tab now.\nTab ${shotTab}: Screenshot markers\nScreenshot of the visible area (${view[0]}x${view[1]} CSS pixels): ${view[0]}x${view[1]} PNG, 1 image pixel = 1 CSS pixel.`,
    s.text,
  )
  s = await m.call('screenshot', {})
  size = s.image && imageSize(s.image.data)
  ok(
    'screenshot: JPEG by default',
    s.image?.mimeType === 'image/jpeg' && size?.type === 'jpeg' && size.w === view[0] && size.h === view[1],
    `${s.text}\n${JSON.stringify(size)}`,
  )
  s = await m.call('screenshot', { maxWidth: 400 })
  size = s.image && imageSize(s.image.data)
  ok(
    'screenshot: maxWidth scales it down, and the note says by how much',
    size?.w === 400 &&
      Math.abs(size.h - (view[1] * 400) / view[0]) <= 1 &&
      s.text.includes(
        `: 400x${size.h} JPEG, scaled to ${Math.round((400 / view[0]) * 1000) / 10}% of the page's CSS pixels.`,
      ),
    `${s.text}\n${JSON.stringify(size)}`,
  )
  s = await m.call('screenshot', { fullPage: true, format: 'png' })
  png = s.image && decodePng(s.image.data)
  ok(
    'screenshot: fullPage is the whole page, beyond the visible area, frames included',
    png?.w === view[0] &&
      png.h === 3000 &&
      isColor(png, 320, 115, GREEN) &&
      isColor(png, 125, 2610, MAGENTA) &&
      isColor(png, 570, 250, BLUE) &&
      s.text.includes(`Screenshot of the whole page (${view[0]}x3000 CSS pixels): ${view[0]}x3000 PNG`),
    `${s.text}\n${png?.w}x${png?.h}`,
  )
  const refShots = []
  for (const [label, ref, w, h, rgb] of [
    ['in view', greenRef, 40, 30, GREEN],
    ['out of view', farRef, 50, 20, MAGENTA],
    ['in a frame', blueRef, 60, 40, BLUE],
  ]) {
    s = await m.call('screenshot', { ref, format: 'png' })
    png = s.image && decodePng(s.image.data)
    const solid =
      png &&
      [
        [0, 0],
        [w - 1, 0],
        [0, h - 1],
        [w - 1, h - 1],
        [w >> 1, h >> 1],
      ].every(([x, y]) => isColor(png, x, y, rgb))
    if (
      !(
        png?.w === w &&
        png.h === h &&
        solid &&
        s.text.includes(`Screenshot of element ${ref} (${w}x${h} CSS pixels): ${w}x${h} PNG`)
      )
    )
      refShots.push(`${label}: ${s.text} ${png?.w}x${png?.h} ${png?.at(w >> 1, h >> 1)}`)
  }
  ok(
    'screenshot: ref captures exactly that element, in view, out of view and in a frame',
    !refShots.length,
    refShots.join('\n'),
  )
  await t.open(page('In front'))
  s = await m.call('screenshot', { tabId: shotTab, format: 'png' })
  png = s.image && decodePng(s.image.data)
  ok(
    'screenshot: a background tab',
    png?.w === view[0] &&
      png.h === view[1] &&
      isColor(png, 320, 115, GREEN) &&
      s.text.startsWith(`The user is on tab ${tabIn((await snap()).text)} now, not this one.\n`),
    s.text,
  )
  await t.onTab(shotTab, 'tab.linkedBrowser.fullZoom = 1.5; return true')
  const zoomed = await until(async () => {
    const v = await t.evaluate(shotCtx, '[visualViewport.width, visualViewport.height]')
    return v[0] < view[0] && v
  })
  s = await m.call('screenshot', { tabId: shotTab, format: 'png' })
  png = s.image && decodePng(s.image.data)
  ok(
    "screenshot: a zoomed tab is captured at the page's CSS-pixel size, and the note gives the zoom",
    zoomed &&
      Math.abs(png?.w - zoomed[0]) <= 1 &&
      Math.abs(png.h - zoomed[1]) <= 1 &&
      isColor(png, 320, 115, GREEN) &&
      note(s).endsWith('; the tab is zoomed to 150%.'),
    `${s.text}\n${png?.w}x${png?.h} ${zoomed}`,
  )
  await t.onTab(shotTab, 'tab.linkedBrowser.fullZoom = 1; return true')
  // A frame drawn at twice its size, and a scrolling area.
  r = await snap({ tabId: shotTab })
  const [scaledRef, cutRef, halfRef, scrolledRef] = [
    ...['Scaled square', 'Cut square', 'Half square', 'Scrolled square'],
  ].map((n) => refOf(r.text, 'image', n))
  const solid = (p, w, h, rgb) =>
    p?.w === w &&
    p.h === h &&
    [
      [0, 0],
      [w - 1, 0],
      [0, h - 1],
      [w - 1, h - 1],
      [w >> 1, h >> 1],
    ].every(([x, y]) => isColor(p, x, y, rgb))
  s = await m.call('screenshot', { ref: scaledRef, format: 'png' })
  png = s.image && decodePng(s.image.data)
  ok(
    'screenshot: ref in a frame drawn at twice its size is that element, as drawn',
    solid(png, 80, 60, GREEN) &&
      s.text.includes(
        `Screenshot of element ${scaledRef} (80x60 CSS pixels): 80x60 PNG, 1 image pixel = 1 CSS pixel; for at, the point [x, y] of it is [0.5 * x, 0.5 * y].`,
      ),
    `${s.text}\n${png?.w}x${png?.h} ${png?.at(40, 30)}`,
  )
  s = await m.call('screenshot', { ref: cutRef, format: 'png' })
  ok(
    '...and of one that such a frame cuts off, the note says where its points are in the element',
    solid(s.image && decodePng(s.image.data), 40, 20, BLUE) &&
      note(s).endsWith('; for at, the point [x, y] of it is [20 + 0.5 * x, 0.5 * y].'),
    s.text,
  )
  const nestedRef = refOf(r.text, 'image', 'Nested marker')
  assert.ok(nestedRef, r.text)
  const nested = await m.call('screenshot', { ref: nestedRef, format: 'png' })
  assert.ok(nested.image && solid(decodePng(nested.image.data), 64, 48, BLUE), nested.text)
  const invalid = await m.call('screenshot', { ref: nestedRef, fullPage: true })
  assert.equal(invalid.text, 'INVALID_REQUEST: pass fullPage or ref, not both')
  const ORANGE = [255, 128, 0]
  const PARTLY =
    'only the part of the element that can be seen: the rest is scrolled out of view, or cut off, by a scrolling area or another box that clips it'
  s = await m.call('screenshot', { ref: halfRef, format: 'png' })
  png = s.image && decodePng(s.image.data)
  ok(
    'screenshot: ref partly scrolled out of view in a scrolling area gives its visible part, and says so',
    solid(png, 40, 20, ORANGE) && note(s).endsWith(`; ${PARTLY}.`),
    `${s.text}\n${png?.w}x${png?.h}`,
  )
  s = await m.call('screenshot', { ref: scrolledRef })
  ok(
    'screenshot: ref wholly scrolled out of view in a scrolling area is a plain error',
    s.isError &&
      !s.image &&
      s.text ===
        `INVALID_REQUEST: ${scrolledRef} can't be seen: it is scrolled out of view, or cut off, by a scrolling area or another box that clips it, so nothing of it can be captured`,
    s.text,
  )
  // Clipping boxes drawn at twice their size, a frame cut off by its page, and
  // fixed and absolute boxes held by a transformed box.
  await t.open(site.url('/pages/clips.html'))
  r = await snap()
  const clipMisses = []
  for (const [name, w, h, rgb, partly] of [
    ['Scaled inner', 160, 160, GREEN, false],
    ['Scaled moved', 80, 80, GREEN, true],
    ['Framed square', 80, 40, BLUE, true],
    ['Fixed in transform', 80, 40, ORANGE, true],
    ['Absolute in transform', 80, 40, ORANGE, true],
  ]) {
    const ref = refOf(r.text, 'image', name)
    s = await m.call('screenshot', { ref, format: 'png' })
    png = s.image && decodePng(s.image.data)
    if (
      !(solid(png, w, h, rgb) && note(s).endsWith(partly ? `; ${PARTLY}.` : '1 image pixel = 1 CSS pixel.'))
    )
      clipMisses.push(
        `${name}: ${png?.w}x${png?.h} ${png?.at(0, 0)} ${png?.at((png?.w ?? 1) - 1, (png?.h ?? 1) - 1)}\n${s.text}`,
      )
  }
  ok(
    'screenshot: ref is cut to a scaled clipping box as drawn, to the box around its frame, and to a transformed box holding fixed and absolute boxes',
    !clipMisses.length,
    clipMisses.join('\n'),
  )
  // A page longer than 8,000 pixels.
  const tallCtx = await t.open(page('Tall'))
  await t.evaluate(
    tallCtx,
    "document.body.style.cssText = 'margin:0;height:30000px;background:linear-gradient(#fff 29000px, #f0f 29000px)'",
  )
  const tallWidth = await t.evaluate(tallCtx, 'visualViewport.width')
  s = await m.call('screenshot', { fullPage: true, format: 'png' })
  png = s.image && decodePng(s.image.data)
  const tallHeight = Number(/\(\d+x(\d+) CSS pixels\)/.exec(s.text)?.[1])
  ok(
    'screenshot: fullPage of a long page is scaled to 8,000 pixels at most, and the note says so and points to ref',
    tallHeight >= 30_000 &&
      png?.h <= 8000 &&
      png.h >= 7990 &&
      Math.abs(png.w - tallWidth * (8000 / tallHeight)) <= 2 &&
      isColor(png, 5, png.h - 30, MAGENTA) &&
      note(s).endsWith(
        ` PNG, scaled to ${Math.round((8000 / tallHeight) * 1000) / 10}% of the page's CSS pixels; scaled down to 8000 pixels on its longer side, the most image-reading models take; a screenshot with ref captures one part, in more detail.`,
      ),
    `${s.text}\n${png?.w}x${png?.h} width ${tallWidth} height ${tallHeight} bottom ${png?.at(5, png.h - 30)}`,
  )
  await t.evaluate(
    tallCtx,
    `document.body.insertAdjacentHTML("beforeend", "<div role=img aria-label=Broad style='width:640px;height:100px'></div>"); true`,
  )
  s = await m.call('screenshot', { ref: refOf((await snap()).text, 'image', 'Broad'), maxWidth: 320 })
  ok(
    'screenshot: ref with maxWidth is scaled down as well, and the note says where its points are in the element',
    note(s).endsWith(
      ": 320x50 JPEG, scaled to 50% of the page's CSS pixels; for at, the point [x, y] of it is [2 * x, 2 * y].",
    ),
    s.text,
  )
}

async function changes({ t, m, site, snap, page }) {
  let r, s, png
  // ---------- pages that change, hide or are unloaded ----------
  const hidCtx = await t.open(page('Hiding'))
  await t.evaluate(
    hidCtx,
    `document.body.insertAdjacentHTML("beforeend", "<div id=w><button>Wrapped</button></div><button>Outside</button>")`,
  )
  const wrappedRef = refOf((await snap()).text, 'button', 'Wrapped')
  for (const [inside, how] of [
    ['something hidden', 'document.getElementById("w").style.display = "none"'],
    [
      'a video, which shows only itself',
      'document.getElementById("w").style.display = ""; document.body.appendChild(document.createElement("video")).append(document.getElementById("w"))',
    ],
  ]) {
    await t.evaluate(hidCtx, `${how}; true`)
    const hiddenPart = await snap({ ref: wrappedRef })
    const hiddenFull = await snap()
    ok(
      `hidden: a ref whose element is now inside ${inside} shows nothing and says so, as the full snapshot leaves it out`,
      wrappedRef &&
        hiddenPart.text.endsWith(
          `\n\n- (${wrappedRef} is hidden now: it, or something around it, is hidden, so nothing of it is shown)`,
        ) &&
        !/Wrapped/.test(hiddenFull.text) &&
        refOf(hiddenFull.text, 'button', 'Outside'),
      `${hiddenPart.text}\n${hiddenFull.text}`,
    )
  }
  await t.evaluate(
    hidCtx,
    `document.documentElement.setAttribute("aria-hidden", "true"); document.body.setAttribute("aria-hidden", "true")`,
  )
  r = await snap()
  ok(
    'hidden: aria-hidden on <html> and <body> hides nothing (browsers ignore it there)',
    refOf(r.text, 'button', 'Outside'),
    r.text,
  )
  await t.evaluate(
    hidCtx,
    `document.documentElement.removeAttribute("aria-hidden"); document.body.removeAttribute("aria-hidden"); document.body.inert = true; const d = document.body.appendChild(document.createElement("dialog")); d.innerHTML = "<button>In the dialog</button>"; d.showModal(); true`,
  )
  r = await snap()
  ok(
    'hidden: an inert <body> with a modal dialog: the dialog is read',
    refOf(r.text, 'button', 'In the dialog') && /- dialog \[ref=e\d+\]/.test(r.text),
    r.text,
  )
  await t.evaluate(
    hidCtx,
    `document.querySelector("dialog").close(); document.body.inert = false; document.body.insertAdjacentHTML("beforeend", "<button id=selfHidden>Self hidden</button><span id=vis><button>Will vanish</button></span>"); true`,
  )
  r = await snap()
  const selfRef = refOf(r.text, 'button', 'Self hidden')
  const vanishRef = refOf(r.text, 'button', 'Will vanish')
  await t.evaluate(
    hidCtx,
    `document.getElementById("selfHidden").hidden = true; document.getElementById("vis").style.visibility = "hidden"; true`,
  )
  const emptyParts = [await snap({ ref: selfRef }), await snap({ ref: vanishRef })]
  ok(
    'hidden: a ref snapshot whose outline comes back empty (the element hidden itself, or made invisible) says it shows nothing',
    selfRef &&
      vanishRef &&
      emptyParts.every(
        (x, k) =>
          !x.isError &&
          x.text.endsWith(`\n\n- (${[selfRef, vanishRef][k]} shows nothing now: it is hidden, or empty)`),
      ),
    emptyParts.map((x) => x.text).join('\n'),
  )
  await t.evaluate(hidCtx, `document.body.style.display = "none"`)
  r = await snap()
  ok(
    'hidden: a body that is display:none shows nothing',
    !/button/.test(r.text) && r.text.endsWith(`\n\n- RootWebArea "Hiding"`),
    r.text,
  )

  // A snapshot cut by maxChars, then diff with the same options.
  const btnCtx = await t.open(page('Buttons'))
  await t.evaluate(
    btnCtx,
    `for (let i = 1; i <= 90; i++) document.body.append(Object.assign(document.createElement("button"), { textContent: "Button " + i }))`,
  )
  r = await snap({ maxChars: 1000 })
  const wasCut = /\n… truncated at/.test(r.text) && !/"Button 80"/.test(r.text)
  r = await snap({ maxChars: 1000, diff: true })
  ok(
    'diff: after a snapshot cut by maxChars, an unchanged page has no changes',
    wasCut && r.text.endsWith('\n\nNo changes since the last snapshot of this tab.'),
    r.text.slice(-300),
  )
  await t.evaluate(btnCtx, `document.querySelectorAll("button")[79].textContent = "Button eighty"`)
  r = await snap({ maxChars: 1000, diff: true })
  let changed = r.text.split('\n').filter((l) => /^[+-] /.test(l))
  ok(
    'diff: ...and a change past the cut is the only change listed',
    changed.length === 2 &&
      /^\+ +- button "Button eighty" \[ref=e\d+\]$/.test(changed[0]) &&
      /^- +- button "Button 80" \[ref=e\d+\]$/.test(changed[1]),
    r.text,
  )

  await t.evaluate(btnCtx, 'document.body.append(document.querySelector("button"))')
  r = await snap({ diff: true })
  assert.match(r.text, /No lines added or gone .*changed places/)
  await t.evaluate(btnCtx, 'document.querySelectorAll("button").forEach(b => b.remove())')
  r = await snap({ diff: true, maxChars: 1000 })
  assert.match(r.text, /truncated at .*too many changes to list/)
  assert.match(r.text, /next snapshot with diff=true will show the whole page/)
  r = await snap({ diff: true })
  assert.match(r.text, /No earlier snapshot/)
  assert.ok(refOf(r.text, 'heading', 'Buttons'))

  // A page of more than 30,000 nodes.
  const bigCtx = await t.open(site.url('/pages/big.html'))
  const bigNodes = await t.evaluate(
    bigCtx,
    '(() => { let n = 0; const w = document.createTreeWalker(document.documentElement); while (w.nextNode()) n++; return n; })()',
  )
  const t1 = Date.now()
  r = await snap()
  const bigMs = Date.now() - t1
  ok(
    `budgets: a page of ${bigNodes} nodes is read completely (${bigMs} ms)`,
    bigNodes >= 30_000 &&
      !r.isError &&
      !/^Incomplete/m.test(r.text) &&
      /\n… truncated at \d+ characters/.test(r.text),
    r.text.slice(0, 600),
  )
  await t.evaluate(bigCtx, `document.querySelectorAll("p")[2499].firstChild.textContent = "changed"`)
  r = await snap({ diff: true })
  changed = r.text.split('\n').filter((l) => /^[+-] /.test(l))
  ok(
    'budgets: ...so diff works on it, down to its last paragraph',
    changed.length === 2 &&
      /^\+ +- text: changed$/.test(changed[0]) &&
      /^- +- text: w2499-0$/.test(changed[1]),
    r.text.slice(0, 800),
  )

  // The page is navigated while a snapshot waits for its busy frame.
  const busyTopCtx = await t.open(site.url('/pages/busy-frame.html'))
  r = await until(async () => {
    const x = await snap()
    return /heading "Busy inner"/.test(x.text) && x
  }, 5000)
  assert.ok(r, 'Expected the busy frame to be readable before the test')
  const busyTopTab = tabIn(r.text)
  const innerCtx = (await t.bidi.send('browsingContext.getTree', { root: busyTopCtx })).contexts[0]
    ?.children?.[0]?.context
  // A read rooted in a busy child must time out with the same uncertainty.
  const innerRef = refOf(r.text, 'heading', 'Busy inner')
  assert.ok(innerRef)
  await t.bidi.send('script.evaluate', {
    expression: 'setTimeout(() => { const end = Date.now() + 7000; while (Date.now() < end); }, 0), true',
    target: { context: innerCtx },
    awaitPromise: false,
  })
  await sleep(200)
  const timed = await snap({ ref: innerRef })
  assert.ok(timed.isError)
  assert.match(timed.text, /^PAGE_TIMEOUT: .*[^\n]*(?:accessibility|AT-SPI|atspi)[^\n]*/)
  assert.doesNotMatch(timed.text, /no dialog is open/i)
  const recovered = await snap({ ref: innerRef })
  assert.equal(refOf(recovered.text, 'heading', 'Busy inner'), innerRef)
  await t.bidi.send('script.evaluate', {
    expression: 'setTimeout(() => { const end = Date.now() + 2500; while (Date.now() < end); }, 0), true',
    target: { context: innerCtx },
    awaitPromise: false,
  })
  await sleep(200)
  const during = snap()
  await sleep(500)
  await t.bidi.send('browsingContext.navigate', {
    context: busyTopCtx,
    url: page('Changed meanwhile'),
    wait: 'none',
  })
  r = await during
  ok(
    "snapshot: a page navigated while it is read gives a plain error, never one page's header on another's outline",
    r.isError &&
      r.text ===
        `INTERNAL_ERROR: the page in tab ${busyTopTab} changed while it was read, so nothing is shown; take a new snapshot`,
    r.text.slice(0, 600),
  )
  await sleep(2500) // the frame's script is done

  // A tab the browser has unloaded (discarded), with two pages in its history.
  const unloadTab = (await m.call('open_tab', { url: page('Unload first') })).json.tabId
  await m.call('navigate', { tabId: unloadTab, url: page('Unload second') })
  const unloadedLine = async () => {
    await t.onTab(unloadTab, 'tab.ownerDocument.defaultView.gBrowser.discardBrowser(tab, true); return true;')
    return /\[.*discarded.*\]$/.test(
      lineOf((await m.call('list_tabs', { query: 'Unload second' })).text, unloadTab) ?? '',
    )
  }
  const selectedBefore = await t.selectedUrl()
  let wasUnloaded = await unloadedLine()
  r = await snap({ tabId: unloadTab })
  const state = await t.onTab(
    unloadTab,
    'return { url: tab.linkedBrowser.currentURI.spec, history: tab.linkedBrowser.browsingContext?.sessionHistory?.count, selected: tab.selected }',
  )
  ok(
    'unloaded tab: snapshot loads it in the background, with its history, says so, and reads it',
    wasUnloaded &&
      !r.isError &&
      r.text.includes(
        `\nTab ${unloadTab} was unloaded; it was loaded again, in the background, for this.\nTab ${unloadTab}: Unload second\n`,
      ) &&
      refOf(r.text, 'heading', 'Unload second') &&
      state.url === page('Unload second') &&
      state.history === 2 &&
      !state.selected &&
      (await t.selectedUrl()) === selectedBefore,
    `${wasUnloaded} ${JSON.stringify(state)}\n${r.text}`,
  )
  wasUnloaded = await unloadedLine()
  s = await m.call('screenshot', { tabId: unloadTab, format: 'png' })
  png = s.image && decodePng(s.image.data)
  ok(
    'unloaded tab: screenshot loads it the same way and says so',
    wasUnloaded &&
      png?.w > 300 &&
      s.text.includes(
        `\nTab ${unloadTab} was unloaded; it was loaded again, in the background, for this.\n`,
      ) &&
      (await t.selectedUrl()) === selectedBefore,
    s.text,
  )
}
