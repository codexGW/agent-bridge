import assert from 'node:assert/strict'
import { test } from 'node:test'
import fs from 'node:fs'
import path from 'node:path'
import { setImmediate as tick } from 'node:timers/promises'
import { gestureOf, editableMatches, replacedExactly, createActions } from '../../extension/actions.js'
import { createDialogs } from '../../extension/dialogs.js'
import { createFollow } from '../../extension/settle.js'
import { fixture, handshake } from './transport.mjs'

test('editableMatches: what an editable area should read after typing, as rendered', () => {
  assert.equal(editableMatches('old', 'new text', 'new text', true), true)
  assert.equal(editableMatches('old', 'new', 'new text', true), false)
  assert.equal(editableMatches('old', 'old text', ' text', true), false)
  // Inserted at a caret, or typed over a selection, anywhere.
  assert.equal(editableMatches('abc', 'aXbc', 'X', false), true)
  assert.equal(editableMatches('abc', 'aXc', 'X', false), true)
  assert.equal(editableMatches('abc', 'Xabc', 'X', false), true)
  assert.equal(editableMatches('abc', 'abcX', 'X', false), true)
  assert.equal(editableMatches('aaa', 'aaaa', 'a', false), true)
  assert.equal(editableMatches('a', 'aaa', 'a', false), false)
  assert.equal(editableMatches('abc', 'aXcd', 'X', false), false)
  assert.equal(editableMatches('abc', 'ABC', 'X', false), false)
  // Line breaks as rendered: one or several for a line, none at the ends.
  assert.equal(editableMatches('', 'one\n\ntwo\n', 'one\ntwo', true), true)
  assert.equal(editableMatches('x', 'one two', 'one\ntwo', true), false)
  assert.equal(editableMatches('', 'one\ntwo', 'one\r\ntwo', true), true)
  // Each that was typed has to be there, at the end too, and there are no others inside.
  for (const [after, text, right] of [
    ['hello', 'hello\n\n', false],
    ['hello\n', 'hello\n\n', false],
    ['hello\n\n', 'hello\n\n', true],
    ['one\ntwo', 'one\n\ntwo', false],
    ['one\n\n\n\ntwo', 'one\n\ntwo', true],
    ['one\n\ufeff\n\u200btwo', 'one\n\ntwo', true],
    ['one\n\ufefftwo', 'one\n\ntwo', false],
    ['one\ntwo', 'onetwo', false],
    ['\n\none', 'one', true],
    ['one', '\none', false],
    ['', '', true],
    ['\n', '', true],
    ['x', '', false],
  ])
    assert.equal(editableMatches('old', after, text, true), right, JSON.stringify([after, text]))
  // Those of the text around it as well, wherever it is put.
  for (const [before, after, text, right] of [
    ['one\ntwo', 'one\ntwoX', 'X', true],
    ['one\ntwo', 'onetwoX', 'X', false],
    ['one\n\ntwo', 'one\nXtwo', 'X', true],
    ['onetwo', 'one\ntwoX', 'X', false],
    ['one\ntwo', 'X', 'X', true],
    ['one\ntwo', 'oXo', 'X', true],
    ['ab', 'a\nb', '\n', true],
    ['ab', 'ab', '\n', false],
    ['a', '\na', 'a\n', false],
    ['ab', 'aXY\nb', 'XY', false],
    ['aa', 'aa\na', 'a', false],
    ['aa', 'aa\na', '\na', true],
    ['aa\n', 'aa\na', 'a', true],
    ['a\nb', 'aX\nb', 'X', true],
    ['ab', 'ab', '', true],
  ])
    assert.equal(editableMatches(before, after, text, false), right, JSON.stringify([before, after, text]))
  assert.equal(editableMatches('a\u00a0b', 'a b!', '!', false), true)
  // With the text put within a line, all of those that were there come besides its own.
  for (const [before, after, text, right] of [
    ['a\nb', 'a\nb', '\n', false],
    ['a\nb', 'a\n\nb', '\n', true],
    ['a\nb', 'a\nb', '\n\n', false],
    ['a\nb', '\na\nb', '\n', true],
    ['a\nb', 'aX\nb', 'X\n', false],
    ['a\nb', 'aX\n\nb', 'X\n', true],
    ['a\nb', 'a\nX\nb', 'X\n', true],
    ['a\nb', 'a\nXb', '\nX', false],
    ['a\nb', 'aXb', 'X', false],
    ['a\nb', 'a\n\nXb', 'X', true],
    ['a\nword\nb', 'a\nX\nb', 'X\n', false],
    ['a\nword\nb', 'a\nX\n\nb', 'X\n', true],
    ['a\n', 'a\n', '\n', false],
    ['a\n', 'a\n\n', '\n', true],
    ['', 'a\nb', 'a\nb', true],
  ])
    assert.equal(
      editableMatches(before, after, text, false, true),
      right,
      JSON.stringify([before, after, text]),
    )
  // Of what was selected there, some may have been a part.
  assert.equal(editableMatches('a\nb', 'a\nb', '\n', false), true)
})

test('replacedExactly: the typed text in place of exactly what was selected, line breaks aside', () => {
  const at = (stored, start, end = start) => ({ stored, start, end })
  assert.equal(replacedExactly(at('abc', 3), 'abcX', 'X'), true)
  assert.equal(replacedExactly(at('abc', 1, 2), 'aXc', 'X'), true)
  assert.equal(replacedExactly(at('abc', 3), 'X', 'X'), false) // the rest was lost
  assert.equal(replacedExactly(at('abc', 1, 2), 'X', 'X'), false)
  assert.equal(replacedExactly(at('abc', 0), 'aXbc', 'X'), false) // not where the caret was
  assert.equal(replacedExactly(at('', 0), 'onetwo', 'one\ntwo'), true)
  assert.equal(replacedExactly(null, 'X', 'X'), false)
})

test('gestures validate combinations and normalize duplicate flags', async () => {
  const plain = { button: 'left', modifiers: [], count: 1, given: false }
  assert.deepEqual(gestureOf({}), plain)
  assert.deepEqual(gestureOf({ button: null, modifiers: null, count: null }), plain)
  assert.deepEqual(gestureOf({ modifiers: ['Shift', 'Alt', 'Shift'], count: 2 }), {
    ...plain,
    modifiers: ['Alt', 'Shift'],
    count: 2,
    given: true,
  })
  for (const button of ['middle', 'right']) {
    assert.deepEqual(gestureOf({ button }), { ...plain, button, given: true })
    assert.throws(() => gestureOf({ button, count: 2 }), /left button only/)
  }
  for (const invalid of [
    { count: 0 },
    { count: '1' },
    { button: 'back' },
    { modifiers: 'Shift' },
    { modifiers: ['Ctrl'] },
  ])
    assert.throws(() => gestureOf(invalid), { code: 'INVALID_REQUEST' })
  const { commands } = createActions({}, {}, {})
  await assert.rejects(
    commands.click({ ref: 'e1', real: true, force: true }),
    /real and force can't go together/,
  )
})

test('evaluate targets the ref document in MAIN, waits for a result and reports tabs, downloads and truncation', async () => {
  const listeners = new Set()
  const event = { addListener: (fn) => listeners.add(fn), removeListener: (fn) => listeners.delete(fn) }
  const browser = {
    webNavigation: {
      onHistoryStateUpdated: event,
      onReferenceFragmentUpdated: event,
    },
    tabs: {
      onRemoved: event,
      onCreated: event,
      get: async (id) => ({ id, url: 'https://example.org/' + id, title: 'Page' }),
    },
    management: {
      get: async () => ({ enabled: false }),
      ...Object.fromEntries(
        ['onInstalled', 'onUninstalled', 'onEnabled', 'onDisabled'].map((name) => [
          name,
          { addListener() {} },
        ]),
      ),
    },
    userScripts: {
      async execute(options) {
        assert.deepEqual(options, {
          target: { tabId: 7, documentIds: ['child'] },
          js: [{ code: 'document.title' }],
          world: 'MAIN',
        })
        for (const fn of listeners) fn({ id: 8, openerTabId: 7 })
        return [{ result: 'x'.repeat(50_000) }]
      },
    },
  }
  const pages = {
    targetOf: async (ref) => {
      assert.equal(ref, 'e1')
      return { b: { frameId: 3, documentId: 'child' } }
    },
  }
  const dialogs = {
    whileWaiting(tabId, promise, { ms }) {
      assert.equal(tabId, 7)
      assert.equal(ms, 30_000)
      return promise
    },
  }
  const file = { id: 3, file: '/tmp/a.csv', state: 'complete' }
  const downloads = { since: () => [file], named: async (downloads) => ({ downloads }) }
  const { commands } = createActions(browser, pages, { userOn: async () => 'on tab 7', downloads }, dialogs)
  const going = createFollow(browser, pages, { downloads }, dialogs)(7)
  const r = await commands.evaluate({ tabId: 7, ref: 'e1', expression: 'document.title' }, { going })
  assert.deepEqual(r.newTabs, [{ tabId: 8, url: 'https://example.org/8', title: 'Page' }])
  assert.deepEqual(r.downloads, [file])
  assert.match(r.done, /frame e1/)
  assert.equal(r.value.length, 50_000)
  assert.match(r.cut, /50002 characters/)
  going.stop()
  assert.equal(listeners.size, 0)
})

test('a page is told whether uBlock Origin and Bitwarden are on, from the start and as that changes', async () => {
  const heard = {}
  const event = (name) => ({ addListener: (fn) => (heard[name] = fn), removeListener() {} })
  const events = (more = {}) => new Proxy(more, { get: (has, name) => has[name] ?? event(name) })
  const ids = { blocker: 'uBlock0@raymondhill.net', vault: '{446900e4-71c2-419f-a6a7-df9c091e268b}' }
  for (const [its, other] of [
    ['blocker', 'vault'],
    ['vault', 'blocker'],
  ]) {
    let addon = { enabled: true }
    const management = events({
      async get(id) {
        assert.ok(Object.values(ids).includes(id), id)
        if (id !== ids[its] || !addon) throw Error(`No such addon ${id}`)
        return addon
      },
    })
    let told
    const pages = { ask: async (_rec, _op, args) => ((told = args), {}) }
    const going = createFollow({ webNavigation: events(), tabs: events(), management }, pages, {}, {})(7)
    for (const [name, now, on] of [
      [null, addon, true],
      ['onDisabled', { enabled: false }, false],
      ['onEnabled', { enabled: true }, true],
      ['onUninstalled', null, false],
      ['onInstalled', { enabled: true }, true],
    ]) {
      addon = now
      if (name) heard[name]()
      await tick()
      await going.start({ recs: [{}] })
      assert.deepEqual([told[its], told[other]], [on, false], `${its} ${name}`)
    }
  }
})

const where = async (tabId) => ({ user: 'on ' + tabId })
const prompt = { id: 1, kind: 'prompt', message: 'Continue?' }
const definite = { sure: true, dialogs: [prompt] }
const ambiguous = { sure: false, dialogs: [prompt, { id: 2 }] }
test('an unavailable check proceeds and reports the gap, even if the next probe succeeds', async () => {
  for (const probes of [
    [{ unavailable: 'offline' }, {}],
    [{}, { unavailable: 'offline' }],
  ]) {
    const d = createDialogs({ probe: () => probes.shift() })
    const out = await d.acting(2, async () => ({ verified: true }), { where })
    assert.equal(out.verified, true)
    assert.match(out.dialogCheck, /offline/)
    assert.equal(probes.length, 0)
  }
})
test('definite and ambiguous dialogs prevent actions and are reported after actions too', async () => {
  for (const [found, fields] of [
    [definite, { dialog: prompt }],
    [ambiguous, { dialogs: ambiguous.dialogs }],
  ]) {
    const d = createDialogs({ probe: () => found })
    const blocked = await d.acting(2, () => assert.fail('ran under a dialog'), { where })
    assert.match(blocked.done, /^nothing/)
    assert.match(blocked.next, /handle_dialog/)
    assert.deepEqual(blocked, { next: blocked.next, tabId: 2, user: 'on 2', done: blocked.done, ...fields })
    const result = await d.acting(2, () => ({ done: 'sent' }), { where, before: false })
    assert.deepEqual(result, { next: blocked.next, done: 'sent', ...fields })
  }
})
test('an interrupted action keeps progress and dialog evidence and propagates unrelated errors', async () => {
  const d = createDialogs({ probe: () => ({ dialogs: [] }) })
  const interrupted = Object.assign(Error('paused'), {
    code: 'DIALOG_OPEN',
    found: definite,
    done: 'pressed',
    more: { verified: false },
  })
  const result = await d.acting(
    4,
    () => {
      throw interrupted
    },
    { where },
  )
  assert.match(result.next, /handle_dialog/)
  assert.deepEqual(result, {
    next: result.next,
    tabId: 4,
    user: 'on 4',
    done: 'pressed',
    verified: false,
    dialog: prompt,
  })
  await assert.rejects(
    d.acting(
      4,
      () => {
        throw Error('other')
      },
      { where },
    ),
    /other/,
  )
})

test(
  'host reads 512 KiB chunks with metadata and refuses invalid paths and offsets',
  { timeout: 8000 },
  async (t) => {
    const f = fixture(t)
    const h = f.host()
    await handshake(h)
    let next = 0
    const askFor = async (args) => {
      const id = ++next
      h.send({ type: 'ask', id, op: 'readFile', ...args })
      const a = await h.read()
      assert.equal(a.type, 'answer')
      assert.equal(a.id, id)
      return a
    }
    const dir = path.join(f.homeDir, 'files')
    fs.mkdirSync(path.join(dir, 'folder'), { recursive: true })
    const small = path.join(dir, 'Notes.TXT')
    fs.writeFileSync(small, 'hello\n')
    const when = new Date('2026-01-02T03:04:05Z')
    fs.utimesSync(small, when, when)
    let a = await askFor({ path: small, offset: 0 })
    assert.deepEqual(a.result, {
      name: 'Notes.TXT',
      type: 'text/plain',
      size: 6,
      mtimeMs: when.getTime(),
      data: Buffer.from('hello\n').toString('base64'),
      eof: true,
    })
    // A file of three chunks, read back whole.
    const big = path.join(dir, 'photo.png')
    const bytes = Buffer.from(Array.from({ length: 1_200_000 }, (_, i) => (i * 7) & 255))
    fs.writeFileSync(big, bytes)
    const parts = []
    for (let offset = 0, eof = false; !eof; ) {
      a = await askFor({ path: big, offset })
      assert.equal(a.result.type, 'image/png')
      assert.equal(a.result.size, bytes.length)
      const chunk = Buffer.from(a.result.data, 'base64')
      assert.equal(chunk.length, Math.min(bytes.length - offset, 512 * 1024))
      assert.ok(
        chunk.length <= 512 * 1024 && JSON.stringify(a).length < 1024 * 1024,
        `a chunk of ${chunk.length} bytes`,
      )
      parts.push(chunk)
      offset += chunk.length
      eof = a.result.eof
    }
    assert.equal(parts.length, 3)
    assert.ok(Buffer.concat(parts).equals(bytes), "the chunks don't add up to the file")
    // The type table: by extension, ignoring case; unknown is "".
    for (const [name, type] of [
      ['a.pdf', 'application/pdf'],
      ['b.JPEG', 'image/jpeg'],
      ['c.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
      ['d.weird', ''],
      ['noextension', ''],
    ]) {
      fs.writeFileSync(path.join(dir, name), 'x')
      assert.equal((await askFor({ path: path.join(dir, name) })).result.type, type, name)
    }
    // What can't be read gets a plain error.
    assert.equal(
      (await askFor({ path: path.join(dir, 'missing.txt') })).error.message,
      `there is no file at ${path.join(dir, 'missing.txt')}`,
    )
    assert.equal(
      (await askFor({ path: path.join(dir, 'folder') })).error.message,
      `${path.join(dir, 'folder')} is a folder, not a file`,
    )
    assert.match(
      (await askFor({ path: 'files/Notes.TXT' })).error.message,
      /^"files\/Notes\.TXT" isn't an absolute path/,
    )
    assert.equal((await askFor({ path: small, offset: 7 })).error.message, 'bad offset')

    assert.match((await askFor({ path: '/dev/null' })).error.message, /regular file/)
    assert.equal((await askFor({ path: small, offset: -1 })).error.message, 'bad offset')
    assert.equal((await askFor({ path: small, offset: 6 })).result.eof, true)
  },
)
