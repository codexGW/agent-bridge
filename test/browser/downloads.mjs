// Downloads as actions, open_tab, navigate and wait tell of them, for run.mjs: what
// downloads.html saves, against the files on disk.
import fs from 'node:fs'
import path from 'node:path'

const WHOLE = 'x'.repeat(1000)
const refOf = (text, name) =>
  new RegExp(`- (?:link|button) "${name}"[^\\n]*?\\[ref=(e\\d+)\\]`).exec(text)?.[1]

export async function downloads({ t, m, site, ok }) {
  // The files that a result names, with what is on disk by then.
  const onDisk = (list = []) =>
    list.map((d) => ({
      ...d,
      text: d.state === 'complete' && fs.existsSync(d.file) ? fs.readFileSync(d.file, 'utf8') : null,
      inFolder: path.dirname(d.file) === t.dirs.downloads,
    }))
  const whole = (d, name, text = WHOLE) =>
    d?.state === 'complete' &&
    d.text === text &&
    d.inFolder &&
    d.bytes === text.length &&
    path.basename(d.file) === name

  async function all(tab, active) {
    const { json, page } = await m.call('open_tab', {
      url: site.url(`/pages/downloads.html?tab=${tab}`),
      active,
      snapshot: 'full',
    })
    const { tabId } = json
    const click = async (name, args) => {
      const start = Date.now()
      const r = await m.call('click', { ref: refOf(page, name), ...args })
      const ms = Date.now() - start
      const seen = r.json?.observed
      return { ...r, ms, seen, files: onDisk(seen?.downloads) }
    }
    const name = (what) => `${tab}-${what}.csv`
    let slowest = 0
    for (const [control, files, within = 450] of [
      ['Attachment', [name('attachment')]],
      ['Prepared', [name('prepared')], 700],
      ['Attribute', [name('attribute')]],
      ['New tab', [name('blank')]],
      ['Made', [name('made'), 'made here']],
      ['Data', [name('data'), '1,2;'.repeat(200)]],
      ['Export', [name('export')], 650],
      ['In a frame', [name('frame')], 700],
      ['By script', [name('script')]],
      ['Send', ['form.csv']],
    ]) {
      const r = await click(control)
      const [file] = r.files
      ok(
        `downloads: ${control}, ${tab}: the click names the file once it is saved`,
        r.files.length === 1 &&
          (control === 'Send'
            ? /form(\(1\))?\.csv$/.test(file.file) && file.text === WHOLE
            : whole(file, ...files)) &&
          r.seen.navigated === false &&
          r.seen.noPage === undefined &&
          r.ms < within,
        `${r.ms} ms\n${r.text}`,
      )
      if (within === 450) slowest = Math.max(slowest, r.ms)
    }
    console.log(`    ${tab}, at most ${slowest} ms`)

    let r = await click('Two')
    ok(
      `downloads: ${tab}: a click names each of several files`,
      r.files.length === 2 && whole(r.files[0], name('one'), 'one') && whole(r.files[1], name('two'), 'two'),
      r.text,
    )
    r = await click('Cut off')
    ok(
      `downloads: ${tab}: one that breaks off is told as interrupted, with the error`,
      r.files.length === 1 && r.files[0].state === 'interrupted' && /^\w+$/.test(r.files[0].error),
      r.text,
    )
    r = await click('Nothing')
    ok(
      `downloads: ${tab}: an address with nothing to show gives no page, and says which`,
      r.seen?.navigated === false &&
        r.seen.noPage?.startsWith(`${site.url('/nothing')}: the server may have sent nothing to show`) &&
        r.seen.downloads === undefined &&
        r.ms < 450,
      `${r.ms} ms\n${r.text}`,
    )

    r = await click('Large')
    const [begun] = r.files
    let w = await m.call('wait', { tabId, download: true })
    let [done] = onDisk(w.json?.downloads)
    ok(
      `downloads: ${tab}: one that takes long is told as still going on, and wait answers once it is saved`,
      begun?.state === 'in_progress' &&
        r.ms < 800 &&
        done?.id === begun.id &&
        whole(done, name('large')) &&
        w.json.verified === true &&
        /^waited [01]\.\d s until the download ended$/.test(w.json.done),
      `${r.ms} ms\n${r.text}\n${w.text}`,
    )

    r = await click('Slow export')
    w = await m.call('wait', { tabId, download: true })
    ;[done] = onDisk(w.json?.downloads)
    ok(
      `downloads: ${tab}: wait answers once a file that the server takes long to make is saved`,
      r.files.length === 0 && r.ms < 800 && whole(done, name('slow')) && w.json.verified === true,
      `${r.ms} ms\n${r.text}\n${w.text}`,
    )
    // It has ended by now.
    const start = Date.now()
    w = await m.call('wait', { tabId, download: true })
    ok(
      `downloads: ${tab}: wait answers at once if it is saved already`,
      w.json?.done === "didn't have to wait: the download had ended" && Date.now() - start < 300,
      `${Date.now() - start} ms\n${w.text}`,
    )
    r = await click('Slow export', { snapshot: 'diff' })
    ok(
      `downloads: ${tab}: a click that waits for the page's own request names what comes of it`,
      r.files.length === 1 && r.seen.downloads[0].file.includes('slow') && r.ms < 2600,
      `${r.ms} ms\n${r.text}`,
    )
    return tabId
  }
  const front = await all('front', true)
  const back = await all('back', false)

  const { text: listed } = await m.call('snapshot', { tabId: back })
  const format = /- combobox "Format" \[ref=(e\d+)\]/.exec(listed)?.[1]
  let r = await m.call('select_option', { ref: format, option: 'PDF', snapshot: 'full' })
  let [file] = onDisk(r.json?.downloads)
  ok(
    'downloads: select_option with its page names what the choice saved',
    r.json?.verified === true && whole(file, 'back-chosen.csv', 'PDF'),
    r.text,
  )
  for (const [tool, name, args, text] of [
    ['select_option', 'Once', { option: 'PDF' }, 'PDF'],
    ['type', 'Typed', { text: 'some text' }, 'some text'],
    ['upload_file', 'Uploaded', { paths: [file.file] }, 'back-chosen.csv'],
    ['set_checked', 'Ticked', { checked: true }, 'ticked'],
  ]) {
    const ref = new RegExp(` "${name}" \\[ref=(e\\d+)\\]`).exec(listed)?.[1]
    r = await m.call(tool, { ref, ...args, snapshot: 'full' })
    ;[file] = onDisk((r.json?.observed ?? r.json)?.downloads)
    ok(
      `downloads: ${tool} names what it saved, though the page took its element away for that`,
      r.json?.verified === false &&
        r.json.note.startsWith('Its element has left the page since') &&
        whole(file, `back-${name.toLowerCase()}.csv`, text) &&
        !r.page.includes(`"${name}"`),
      r.text,
    )
  }
  r = await m.call('evaluate', { tabId: back, expression: "save(made('by code'), 'code')" })
  ;[file] = onDisk(r.json?.downloads)
  ok('downloads: evaluate names what its code saved', whole(file, 'back-code.csv', 'by code'), r.text)

  const start = Date.now()
  r = await m.call('wait', { tabId: back, download: true, seconds: 1 })
  ok(
    'downloads: wait counts those since the last action, and that is all there are',
    r.json?.downloads.length === 1 && r.json.downloads[0].id === file.id,
    `${Date.now() - start} ms\n${r.text}`,
  )
  await m.call('evaluate', { tabId: back, expression: '1' })
  r = await m.call('wait', { tabId: back, download: true, seconds: 1 })
  ok(
    'downloads: wait says that none began, once its time is over',
    r.json?.done === 'waited 1.0 s, and no download began' && r.json.verified === false,
    r.text,
  )

  for (const [tool, args] of [
    ['open_tab', { url: site.url('/file?name=opened.csv') }],
    ['navigate', { tabId: back, url: site.url('/file?name=gone-to.csv') }],
  ]) {
    r = await m.call(tool, args)
    ;[file] = onDisk(r.json?.downloads)
    ok(
      `downloads: ${tool} to a file says that it was saved instead of shown`,
      whole(file, tool === 'navigate' ? 'gone-to.csv' : 'opened.csv') &&
        r.json.loaded === false &&
        r.json.note === 'Firefox showed no new page for this address, but began a download.' &&
        (tool === 'open_tab' || r.json.title === 'Downloads'),
      r.text,
    )
    if (tool === 'open_tab') await m.call('close_tab', { tabId: r.json.tabId })
  }
  for (const tabId of [front, back]) await m.call('close_tab', { tabId })
}
