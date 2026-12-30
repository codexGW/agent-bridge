// Run on the test machine with ZEN_BIN set to the Zen executable.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { PROTOCOL_VERSION as protocol } from '../../extension/protocol.js'
import { setup, sleep, until } from '../harness.mjs'
import { actions, gestures } from './actions.mjs'
import { after } from './after.mjs'
import { network } from './network.mjs'
import { bodies } from './bodies.mjs'
import { browserApi } from './browser-api.mjs'
import { reading } from './reading.mjs'
import { scrolls } from './scrolls.mjs'
import { downloads } from './downloads.mjs'
import { places } from './places.mjs'
import { hovers } from './hovers.mjs'
import { waits } from './waits.mjs'
import { startSite } from '../fixtures/server.mjs'

const t = await setup()
let site
let m
const page = (title) => site.url('/page?title=' + encodeURIComponent(title))
const tabLines = (text) => text.split('\n').filter((line) => /^\d+ w\d+ /.test(line))
const current = (text) => Number(/^Current tab: (\d+)/.exec(text)?.[1])
const idOf = (line) => Number(line.split(' ')[0])
const windowOf = (line) => Number(line.split(' ')[1].slice(1))
const selected = (windowId) => t.onWindow(windowId, 'return win.gBrowser.selectedBrowser.currentURI.spec')

async function call(name, args) {
  const result = await m.call(name, args)
  assert.equal(result.isError, false, result.text)
  if (name === 'list_tabs') return result.text
  assert.ok(result.json, result.text)
  return result.json
}

async function refused(name, args, pattern) {
  const result = await m.call(name, args)
  assert.ok(result.isError, result.text)
  assert.match(result.text, pattern)
}

async function currentAt(url) {
  let text
  const line = await until(async () => {
    text = await call('list_tabs')
    const first = tabLines(text)[0]
    return first?.includes(' ' + url + ' ') && current(text) === idOf(first) && first
  })
  assert.ok(line, `Expected current tab at ${url}\n${text}`)
  assert.match(line, /\[current/)
  return line
}

async function installation() {
  assert.deepEqual(await t.addon(), { version: '1.4.2', isActive: true, unsigned: true })
  assert.ok(await until(async () => (await t.button())?.inNavbar))
  const mismatch = await t.raw({ id: 8, protocol: protocol + 1, method: 'list_tabs', params: {} })
  assert.equal(mismatch.id, 8)
  assert.equal(mismatch.error.code, 'VERSION_MISMATCH')
  const unknown = await t.raw({ id: 9, protocol, method: 'unknown', params: {} })
  assert.equal(unknown.error.code, 'UNKNOWN_COMMAND')
  console.log('ok  unsigned add-on, toolbar, protocol mismatch and unknown command')
}

async function tabs() {
  const contexts = {}
  for (const letter of 'ABCD') contexts[letter] = await t.open(page('Recent ' + letter))
  await t.bidi.send('browsingContext.activate', { context: contexts.B })
  const user = await currentAt(page('Recent B'))
  const list = await call('list_tabs', { query: 'rEcEnT ', limit: 2 })
  assert.match(list, /4 of \d+ tabs match .*Showing 2/)
  const order = (text) =>
    tabLines(text)
      .map((line) => /"Recent (.)"/.exec(line)?.[1])
      .join('')
  assert.equal(order(list), 'BD')
  assert.equal(order(await call('list_tabs', { query: 'Recent ' })), 'BDCA')

  const before = (await t.windows()).flat().length
  await refused('open_tab', { url: 'example.org' }, /INVALID_REQUEST: .*full address/)
  assert.equal((await t.windows()).flat().length, before)
  const opened = await call('open_tab', { url: page('Background') })
  assert.equal(opened.loaded, true)
  assert.equal(opened.windowId, windowOf(user))
  assert.equal(opened.user, `is on tab ${idOf(user)} now, not this one`)
  assert.equal(await t.selectedUrl(), page('Recent B'))
  assert.ok((await t.windows()).flat().includes(opened.url))
  const active = await call('open_tab', { url: page('Selected'), active: true, windowId: opened.windowId })
  assert.equal(active.user, 'is on this tab now')
  assert.equal(await t.selectedUrl(), page('Selected'))
  await refused('press_key', { tabId: active.tabId, key: 'Enter' }, /^NO_KEYS: .*X11 display/)
  await refused('handle_dialog', { tabId: active.tabId, accept: true }, /^NO_ACCESSIBILITY: .*accessibility/)
  const closed = await call('close_tab', { tabId: active.tabId })
  const after = await call('list_tabs')
  // With the tab gone, no dialog of it can be left.
  assert.deepEqual(closed, { tabId: active.tabId, gone: true, user: `is on tab ${current(after)} now` })
  assert.ok(!(await t.windows()).flat().includes(page('Selected')))
  assert.ok(tabLines(after)[0].includes(' ' + (await t.selectedUrl()) + ' '))
  console.log('ok  current first, MRU, query, limit, background, active, invalid URL and close')
  return opened.tabId
}

async function navigation(tabId) {
  const navigate = (url) => call('navigate', { tabId, url })
  const url = page('Destination')
  const first = await navigate(url)
  assert.equal(first.title, 'Destination')
  assert.equal(first.loaded, true)
  for (let i = 0; i < 2; i++) {
    const start = Date.now()
    const fragment = await navigate(url + '#here')
    assert.ok(fragment.loaded && Date.now() - start < 5000)
    assert.equal(fragment.url, url + '#here')
    assert.ok((await t.windows()).flat().includes(fragment.url))
  }
  assert.equal(site.hits.filter((path) => path === '/page?title=Destination').length, 1)
  // As a snapshot shows a link of the tab's own page or site.
  for (const [shown, full] of [
    ['#there', url + '#there'],
    ['/page?title=Short', page('Short')],
  ]) {
    const short = await navigate(shown)
    assert.ok(short.loaded)
    assert.equal(short.url, full)
  }
  // On a page whose picture takes long, neither a part of it nor the same one again does.
  const picture = await navigate(site.url('/pages/after.html?picture=6000'))
  for (let i = 0; i < 2; i++) {
    const start = Date.now()
    const part = await navigate('#part')
    assert.deepEqual([part.loaded, part.loading], [true, true])
    assert.equal(part.url, picture.url + '#part')
    assert.ok(Date.now() - start < 1500)
  }
  const end = page('Redirected')
  const redirect = await navigate(site.url('/redirect?to=' + encodeURIComponent(end)))
  assert.equal(redirect.loaded, true)
  assert.equal(redirect.url, end)
  assert.equal(await t.onTab(tabId, 'return tab.linkedBrowser.currentURI.spec'), end)

  // A loopback port with no listener gives Firefox's own connection failure.
  const listener = createServer().listen(0, '127.0.0.1')
  await once(listener, 'listening')
  const dead = `http://127.0.0.1:${listener.address().port}/`
  listener.close()
  await once(listener, 'close')
  for (const failed of [await call('open_tab', { url: dead }), await navigate(dead)]) {
    assert.equal(failed.loaded, false)
    assert.match(failed.error, /^connectionFailure/)
  }
  for (const [path, why, saved] of [
    ['/download', /no new page for this address, but began a download\.$/, 1],
    ['/nothing', /no new page for this address: the server may have sent nothing to show/],
  ]) {
    const result = await call('open_tab', { url: site.url(path) })
    assert.equal(result.loaded, false)
    assert.match(result.note, why)
    assert.equal(result.downloads?.length, saved)
    assert.ok(site.hits.includes(path))
  }
  console.log('ok  navigation, fragments, redirect, error pages, download and 204')

  const before = Date.now()
  const slow = await call('open_tab', { url: site.url('/slow?ms=25000&title=Slow') })
  assert.equal(slow.loaded, false)
  assert.match(slow.note, /still loading after 20 s/)
  assert.ok(Date.now() - before >= 19_900)
  assert.ok(site.hits.includes('/slow?ms=25000&title=Slow'))
  assert.ok((await call('close_tab', { tabId: slow.tabId })).gone)
  const ahead = navigate(site.url('/slow?ms=1500&title=First'))
  assert.ok(await until(() => site.hits.includes('/slow?ms=1500&title=First')))
  const expired = t.raw({
    id: 11,
    protocol,
    method: 'navigate',
    params: { tabId, url: page('Expired') },
    deadline: Date.now() + 300,
  })
  const last = navigate(page('Last'))
  assert.equal((await ahead).title, 'First')
  assert.equal((await expired).error.code, 'EXPIRED')
  assert.equal((await last).title, 'Last')
  assert.ok(!site.hits.includes('/page?title=Expired'))
  console.log('ok  20 second timeout, per-tab serialization and queued expiry')

  // Cancelled while it waits behind a slow page, close_tab never gets its turn.
  const busy = navigate(site.url('/slow?ms=1500&title=Busy'))
  assert.ok(await until(() => site.hits.includes('/slow?ms=1500&title=Busy')))
  const unanswered = assert.rejects(m.call('close_tab', { tabId }, { ms: 3000 }), /no response/)
  await sleep(300)
  m.cancelLast()
  assert.equal((await busy).title, 'Busy')
  assert.equal((await navigate(page('Still open'))).title, 'Still open')
  await unanswered
  console.log('ok  a cancelled call leaves the queue without running')
}

async function popup() {
  const opener = await t.open(page('Sign in'))
  const login = page('Login popup')
  const count = (await t.windows()).length
  assert.ok(
    await t.evaluate(
      opener,
      `!!window.open(${JSON.stringify(login)}, "login", "popup,width=400,height=500")`,
    ),
  )
  const line = await currentAt(login)
  assert.equal((await t.windows()).length, count + 1)
  assert.equal(await t.onWindow(windowOf(line), 'return !win.toolbar.visible'), true)
  assert.equal(await t.selectedUrl(), login)
  await t.onWindow(windowOf(line), 'setTimeout(() => win.close(), 0); return true')
  await currentAt(page('Sign in'))
  console.log('ok  focused login popup and return to the opener')
}

async function windows() {
  const prior = await currentAt(page('Sign in'))
  await t.openWindow(page('Second window'))
  const user = await currentAt(page('Second window'))
  assert.notEqual(windowOf(user), windowOf(prior))
  const count = (await t.windows()).length
  const requests = ['Agent A', 'Agent B'].map((title) =>
    call('open_tab', { url: page(title), agentsWindow: true }),
  )
  const results = await Promise.all(requests)
  const agents = results[0].windowId
  assert.equal((await t.windows()).length, count + 1)
  assert.equal(results.filter((r) => r.agentsWindow.includes('created minimized')).length, 1)
  assert.equal(await t.onWindow(agents, 'return win.windowState === win.STATE_MINIMIZED'), true)
  assert.equal(await selected(windowOf(user)), page('Second window'))
  for (const result of results) {
    assert.equal(result.loaded, true)
    assert.equal(result.windowId, agents)
    assert.equal(result.user, `is on tab ${idOf(user)} now, not this one`)
  }
  const list = await call('list_tabs', { windowId: agents })
  assert.ok(list.includes(`agents' window is w${agents}, minimized`))
  assert.equal(current(list), idOf(user))
  const filtered = tabLines(list)
  assert.ok(filtered.every((line) => windowOf(line) === agents))
  for (const result of results) assert.ok(filtered.some((line) => idOf(line) === result.tabId))
  await refused(
    'open_tab',
    { agentsWindow: true, windowId: agents, url: page('Refused') },
    /agentsWindow and windowId/,
  )
  assert.ok(!site.hits.includes('/page?title=Refused'))

  await t.reloadAddon()
  assert.ok(await until(async () => (await t.connectable()) && !(await m.call('list_tabs')).isError, 15_000))
  assert.equal(idOf(await currentAt(page('Second window'))), idOf(user))
  const reused = await call('open_tab', { url: page('Reused'), agentsWindow: true })
  assert.equal(reused.windowId, agents)
  assert.equal((await t.windows()).length, count + 1)
  assert.equal(current(await call('list_tabs')), idOf(user))
  console.log('ok  window filter, minimized concurrent creation, focus and session marker across reload')
}

async function killSwitch() {
  const { tabId } = await call('open_tab', { url: page('Queue'), active: true })
  const path = '/slow?ms=3000&title=Started'
  const ahead = m.call('navigate', { tabId, url: site.url(path) })
  assert.ok(await until(() => site.hits.includes(path)))
  const behind = m.call('navigate', { tabId, url: page('Never') })
  await sleep(300)
  await t.clickButton()
  assert.ok(await until(async () => !(await t.connectable())))
  for (const result of await Promise.all([ahead, behind])) {
    assert.ok(result.isError)
    assert.match(result.text, /^DISCONNECTED: .*may have taken effect/)
  }
  assert.ok(
    await until(async () => (await t.onTab(tabId, 'return tab.linkedBrowser.contentTitle')) === 'Started'),
  )
  await sleep(500)
  assert.ok(!site.hits.includes('/page?title=Never'))
  assert.equal(await t.onTab(tabId, 'return tab.linkedBrowser.currentURI.spec'), site.url(path))
  await refused('list_tabs', {}, /^NOT_RUNNING:/)
  await t.restart(false)
  m = await t.mcp()
  assert.ok(
    await until(async () => {
      const button = await t.button()
      return button?.icon.includes('off.svg') && button.tooltip.includes('is off')
    }),
  )
  assert.equal(await t.connectable(), false)
  await refused('list_tabs', {}, /^NOT_RUNNING:/)
  console.log('ok  off stops the host, drops queued work and survives browser restart')

  // Simulate a second host occupying the socket, then let backoff reconnect.
  const other = createServer((socket) => socket.destroy()).listen(t.dirs.sock)
  await once(other, 'listening')
  try {
    await t.clickButton()
    assert.ok(
      await until(async () => {
        const button = await t.button()
        return button?.badge === '!' && button.tooltip.includes('already running')
      }),
    )
  } finally {
    other.close()
  }
  assert.ok(
    await until(async () => {
      const button = await t.button()
      return button?.badge === '' && button.icon.includes('on.svg') && (await t.connectable())
    }, 15_000),
  )
  assert.equal((await call('open_tab', { url: page('Back') })).title, 'Back')
  console.log('ok  problem badge, automatic reconnect and working commands after re-enable')
}

try {
  site = await startSite()
  await t.launch()
  m = await t.mcp()
  await installation()
  await navigation(await tabs())
  await popup()
  await windows()
  await killSwitch()
  // The reading suite restarts Zen and returns the new MCP client.
  m = await reading(t, m, site)
  const ok = (label, condition, detail) => {
    assert.ok(condition, label + '\n' + String(detail).slice(0, 2000))
    console.log('ok  ' + label)
  }
  const ctx = { t, m, site, ok, snap: (args) => m.call('snapshot', args) }
  await actions(ctx) // it allows user scripts, for evaluate
  await after(ctx)
  await waits(ctx)
  await scrolls(ctx)
  await downloads(ctx)
  await places(ctx)
  await hovers(ctx)
  await gestures(ctx)
  await network(ctx)
  await bodies(ctx)
  await browserApi(ctx)
} finally {
  site?.close()
  await t.teardown()
}
