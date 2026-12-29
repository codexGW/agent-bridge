// Runs the real add-on, native host and MCP server in a Zen of its
// own. Everything lives in throwaway folders: HOME (where scripts/install.sh
// registers the host), XDG folders, the runtime folder (and so the socket) and
// the profile. The add-on is the XPI from scripts/build.sh, put in the
// profile's extensions folder, which installs it for good with signatures off.
// The browser's WebDriver BiDi endpoint, on loopback, is for this harness
// alone: it acts as the user and checks pages independently of the bridge.
import { lines } from '../host/framing.mjs'
import { spawn, execFileSync } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
export const ADDON_ID = 'agent-bridge@local'
export const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const { ZEN_BIN } = process.env

export async function until(fn, ms = 10_000, every = 100) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(every)) {
    const v = await fn()
    if (v) return v
  }
  return null
}

function makeDirs() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-bridge-e2e-'))
  const d = {
    root,
    homeDir: path.join(root, 'home'),
    profile: path.join(root, 'profile'),
    xdg: path.join(root, 'xdg'),
    downloads: path.join(root, 'downloads'),
  }
  for (const p of [d.homeDir, d.profile, d.xdg, d.downloads])
    fs.mkdirSync(p, { recursive: true, mode: 0o700 })
  d.runtime = fs.mkdtempSync('/tmp/abrt-') // short: socket paths are capped near 108 bytes
  d.sock = path.join(d.runtime, 'agent-bridge.sock')
  return d
}

function writePrefs(profile, extra = {}) {
  const prefs = {
    'xpinstall.signatures.required': false,
    'extensions.autoDisableScopes': 0,
    'app.update.auto': false,
    'app.update.enabled': false,
    'app.update.disabledForTesting': true,
    'extensions.update.enabled': false,
    'extensions.getAddons.cache.enabled': false,
    'browser.shell.checkDefaultBrowser': false,
    'browser.startup.homepage_override.mstone': 'ignore',
    'browser.startup.page': 0,
    'browser.aboutwelcome.enabled': false,
    'browser.tabs.warnOnClose': false,
    'datareporting.policy.dataSubmissionEnabled': false,
    'datareporting.healthreport.uploadEnabled': false,
    'toolkit.telemetry.reportingpolicy.firstRun': false,
    'app.normandy.enabled': false,
    'browser.safebrowsing.malware.enabled': false,
    'browser.safebrowsing.phishing.enabled': false,
    'network.captive-portal-service.enabled': false,
    'network.connectivity-service.enabled': false,
    'zen.welcome-screen.seen': true,
    'zen.developer-mode.show-callout': false, // Keep the onboarding bubble off loopback fixtures.
    'zen.glance.activation-modifiers': 'none', // Let Shift+Click open a window instead of a Glance preview.
    'network.dns.localDomains': 'busy.test', // separate site on the loopback fixture server
    'dom.disable_open_during_load': false, // allow the login popup fixture
    ...extra,
  }
  fs.writeFileSync(
    path.join(profile, 'user.js'),
    Object.entries(prefs)
      .map(([k, v]) => `user_pref(${JSON.stringify(k)}, ${JSON.stringify(v)});`)
      .join('\n') + '\n',
  )
}

class Bidi {
  constructor(ws) {
    this.ws = ws
    this.nextId = 1
    this.pending = new Map()
    ws.addEventListener('close', () => {
      for (const item of this.pending.values()) item.reject(Error('BiDi closed'))
      this.pending.clear()
    })
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data)
      const p = msg.id !== undefined && this.pending.get(msg.id)
      if (!p) return
      this.pending.delete(msg.id)
      msg.type === 'error'
        ? p.reject(new Error(`${p.method}: ${msg.error}: ${msg.message}`))
        : p.resolve(msg.result)
    })
  }
  static async connect(url) {
    const ws = new WebSocket(url)
    await new Promise((res, rej) => {
      ws.addEventListener('open', res, { once: true })
      ws.addEventListener('error', () => rej(new Error(`BiDi connect failed: ${url}`)), { once: true })
    })
    return new Bidi(ws)
  }
  send(method, params = {}, timeoutMs = 30_000) {
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const t = setTimeout(
        () => (this.pending.delete(id), reject(new Error(`${method}: BiDi timeout`))),
        timeoutMs,
      )
      this.pending.set(id, {
        method,
        resolve: (v) => (clearTimeout(t), resolve(v)),
        reject: (e) => (clearTimeout(t), reject(e)),
      })
      this.ws.send(JSON.stringify({ id, method, params }))
    })
  }
}

const deserialize = (v) => {
  if (!v || v.type === 'undefined') return undefined
  if (v.type === 'null') return null
  if (['string', 'boolean', 'number'].includes(v.type)) return v.value
  if (v.type === 'array') return v.value.map(deserialize)
  if (v.type === 'object') return Object.fromEntries(v.value.map(([k, x]) => [k, deserialize(x)]))
  return { type: v.type }
}

// The agent's side: the real MCP server over stdio.
export class McpClient {
  constructor(env, args = []) {
    this.proc = spawn(process.execPath, [path.join(ROOT, 'mcp/server.mjs'), ...args], {
      env,
      stdio: ['pipe', 'pipe', 'inherit'],
    })

    this.nextId = 1
    this.pending = new Map()

    this.proc.stdout.on(
      'data',
      lines((line) => {
        const msg = JSON.parse(line)
        this.pending.get(msg.id)?.(msg)
        this.pending.delete(msg.id)
      }),
    )
  }
  // Fails if no response comes in ms.
  request(method, params, ms = 30_000) {
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => (this.pending.delete(id), reject(new Error(`no response to ${method} in ${ms} ms`))),
        ms,
      )
      this.pending.set(id, (msg) => (clearTimeout(timer), resolve(msg)))
      this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
    })
  }

  // Cancels the request sent last, as an agent that stops waiting for it does.
  cancelLast() {
    const params = { requestId: this.nextId - 1 }
    this.proc.stdin.write(
      JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params }) + '\n',
    )
  }

  async call(name, args = {}, { ms } = {}) {
    const r = (await this.request('tools/call', { name, arguments: args }, ms)).result
    // An action's result, then its page if that was asked for.
    const [first, page] = r.content.filter((c) => c.type === 'text').map((c) => c.text)
    let json
    try {
      json = JSON.parse(first)
    } catch {
      /* list_tabs and errors are plain text */
    }
    const text = page === undefined ? first : `${first}\n${page}`
    return { isError: !!r.isError, text, json, page, image: r.content.find((c) => c.type === 'image') }
  }
  // A separate agents' window adds an extra header to list_tabs.
  async tabIdFor(url) {
    const { text } = await this.call('list_tabs', { query: url })
    const match = /^(\d+) w\d+ /m.exec(text)
    if (!match) throw Error(`No tab for ${url} in ${text}`)
    return Number(match[1])
  }
  close() {
    this.proc.kill()
  }
}

const connectable = (sock) =>
  new Promise((res) => {
    const c = net.connect(sock, () => (c.destroy(), res(true)))
    c.on('error', () => res(false))
  })

function unmountFuses(dirs) {
  // The session's document portal or virtual file system may have mounted
  // itself in the runtime or home folder: unmount before removing or leaving.
  const mounts = [
    path.join(dirs.runtime, 'doc'),
    path.join(dirs.runtime, 'gvfs'),
    path.join(dirs.runtime, '.gvfs'),
    path.join(dirs.runtime, '.cache', 'doc'),
    path.join(dirs.homeDir, '.gvfs'),
    path.join(dirs.homeDir, '.cache', 'doc'),
  ]
  for (const mount of mounts) {
    for (const tool of ['fusermount3', 'fusermount']) {
      try {
        execFileSync(tool, ['-uz', mount], { env: { PATH: process.env.PATH }, stdio: 'ignore' })
        break
      } catch {
        /* not mounted or tool unavailable */
      }
    }
  }
}

function cleanup(dirs) {
  unmountFuses(dirs)
  if (process.env.AGENT_BRIDGE_KEEP) {
    console.log('Retained test directories', dirs.root, dirs.runtime)
    return
  }
  for (const dir of [dirs.root, dirs.runtime]) fs.rmSync(dir, { recursive: true, force: true })
}

// A D-Bus session of its own, which starts its own accessibility bus on demand.
async function startSessionBus(dir) {
  const file = path.join(dir, 'bus.addr')
  const proc = spawn(
    'dbus-run-session',
    ['--', 'sh', '-c', `echo "$DBUS_SESSION_BUS_ADDRESS" > "${file}"; exec sleep infinity`],
    {
      stdio: 'ignore',
      detached: true,
      env: { PATH: process.env.PATH, HOME: dir, GIO_USE_VFS: 'local', GVFS_DISABLE_FUSE: '1' },
    },
  )
  let error
  proc.once('error', (e) => {
    error = e
  })
  const address = await until(() => fs.existsSync(file) && fs.readFileSync(file, 'utf8').trim(), 5000, 50)
  if (!address) {
    kill(proc)
    throw error ?? new Error("dbus-run-session didn't start")
  }
  // Killed, the bus leaves its socket in /tmp: removed with it.
  const socket = /(?:^|[,:])path=([^,]+)/.exec(address)?.[1]
  const stop = () => {
    kill(proc)
    if (socket?.startsWith('/tmp/dbus-')) fs.rmSync(socket, { force: true })
  }
  return { address, pid: proc.pid, stop }
}

// A window manager on the test display.
async function startWm(env) {
  const bin = (process.env.PATH ?? '')
    .split(':')
    .map((d) => path.join(d, 'metacity'))
    .find((f) => fs.existsSync(f))
  if (!bin) throw Error('Install metacity to run the desktop suite')
  const proc = spawn(bin, ['--replace'], { env, stdio: 'ignore', detached: true })
  let error
  proc.once('error', (e) => {
    error = e
  })
  // It owns the screen's window manager selection once it runs.
  const owns = () => {
    try {
      return execFileSync('xprop', ['-root', '_NET_SUPPORTING_WM_CHECK'], {
        env,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).includes('window id')
    } catch {
      return false
    }
  }
  const up = await until(() => error || proc.exitCode !== null || owns(), 5000, 100)
  if (error || !up || proc.exitCode !== null) {
    kill(proc)
    throw error ?? Error('Metacity did not take ownership of the test display')
  }
  return { stop: () => kill(proc) }
}

// Ends a process this harness started, and its process group.
function kill(proc) {
  if (!proc.pid) return
  try {
    process.kill(-proc.pid, 'SIGKILL')
  } catch {
    try {
      proc.kill('SIGKILL')
    } catch {
      /* already exited */
    }
  }
}

// Xvfb allocates its own free display and reports it on a dedicated pipe.
async function startXvfb() {
  const proc = spawn('Xvfb', ['-displayfd', '3', '-screen', '0', '1280x900x24', '-nolisten', 'tcp'], {
    env: { PATH: process.env.PATH },
    stdio: ['ignore', 'ignore', 'inherit', 'pipe'],
    detached: true,
  })
  let number = '',
    error
  proc.once('error', (e) => {
    error = e
  })
  proc.stdio[3].on('data', (chunk) => {
    number += chunk
  })
  await until(() => error || number.includes('\n') || proc.exitCode !== null, 5000, 50)
  if (error || !/^\d+\n$/.test(number) || proc.exitCode !== null) {
    kill(proc)
    throw error ?? Error('Xvfb did not allocate a display')
  }
  return {
    display: ':' + number.trim(),
    async stop() {
      proc.kill('SIGTERM')
      if (!(await until(() => proc.exitCode !== null || proc.signalCode !== null, 5000, 50))) kill(proc)
    },
  }
}

export async function setup({ desktop = false } = {}) {
  if (!ZEN_BIN) throw Error('Set ZEN_BIN to the actual Zen binary for the isolated browser suite.')
  const dirs = makeDirs()
  const env = {
    PATH: process.env.PATH,
    HOME: dirs.homeDir,
    XDG_CONFIG_HOME: path.join(dirs.xdg, 'config'),
    XDG_CACHE_HOME: path.join(dirs.xdg, 'cache'),
    XDG_DATA_HOME: path.join(dirs.xdg, 'data'),
    XDG_RUNTIME_DIR: dirs.runtime,
    TMPDIR: dirs.runtime,
    MOZ_CRASHREPORTER_DISABLE: '1',
    MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: '1',
  }
  let xvfb = null
  let bus = null
  let wm = null
  async function teardownDesktop() {
    wm?.stop()
    bus?.stop()
    await xvfb?.stop()
  }
  try {
    for (const script of ['build', 'install']) {
      execFileSync('sh', [path.join(ROOT, 'scripts', script + '.sh')], { env })
    }
    writePrefs(dirs.profile, { 'browser.download.dir': dirs.downloads, 'browser.download.folderList': 2 })
    fs.mkdirSync(path.join(dirs.profile, 'extensions'))
    fs.copyFileSync(
      path.join(ROOT, 'dist', `agent-bridge-${VERSION}.xpi`),
      path.join(dirs.profile, 'extensions', `${ADDON_ID}.xpi`),
    )
    if (desktop) {
      xvfb = await startXvfb()
      bus = await startSessionBus(dirs.runtime)
      // The xdotool and Python fixtures share one log and hold one matching call.
      fs.mkdirSync(path.join(dirs.root, 'hold'))
      Object.assign(env, {
        DISPLAY: xvfb.display,
        DBUS_SESSION_BUS_ADDRESS: bus.address,
        GIO_USE_VFS: 'local',
        LANG: 'C.UTF-8',
        PATH: `${path.join(ROOT, 'test/fixtures/bin')}:${process.env.PATH}`,
        XDOTOOL_HOLD_DIR: path.join(dirs.root, 'hold'),
      })
      wm = await startWm(env)
    } else env.MOZ_HEADLESS = '1'
  } catch (error) {
    await teardownDesktop()
    cleanup(dirs)
    throw error
  }
  return {
    dirs,
    xvfb,
    bus,
    wm,
    proc: null,
    bidi: null,
    log: '',
    mcps: [],
    // Starts Zen on the profile and waits for the add-on's host to listen.
    async launch(expectHost = true) {
      const proc = spawn(
        ZEN_BIN,
        [
          '--no-remote',
          '--profile',
          dirs.profile,
          '--remote-debugging-port',
          '0',
          '--remote-allow-system-access',
          'about:blank',
        ],
        { env, stdio: ['ignore', 'ignore', 'pipe'], detached: true },
      )
      this.proc = proc
      this.bidi = null
      this.log = ''
      const url = await new Promise((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error(`Zen didn't open BiDi in time:\n${this.log.slice(-2000)}`)),
          60_000,
        )
        proc.once('error', (error) => {
          clearTimeout(timer)
          reject(error)
        })
        proc.stderr.on('data', (d) => {
          this.log += d
          const m = this.log.match(/WebDriver BiDi listening on (ws:\/\/\S+)/)
          if (m) clearTimeout(timer), resolve(m[1])
        })
        proc.on(
          'exit',
          (c) => (clearTimeout(timer), reject(new Error(`Zen exited (${c}):\n${this.log.slice(-2000)}`))),
        )
      })
      this.bidi = await Bidi.connect(url.replace(/\/$/, '') + '/session')
      this.session = await this.bidi.send('session.new', {
        capabilities: { alwaysMatch: { unhandledPromptBehavior: { default: 'ignore' } } },
      })
      if (expectHost && !(await until(() => connectable(dirs.sock), 20_000)))
        throw new Error(`the native host never listened on ${dirs.sock}:\n${this.log.slice(-2000)}`)
    },
    // Closes Zen (only the process this harness started).
    async quit() {
      for (const m of this.mcps.splice(0)) m.close()
      const proc = this.proc
      if (!proc?.pid) return
      await this.bidi?.send('browser.close', {}, 5000).catch(() => {})
      await until(() => proc.exitCode !== null || proc.signalCode !== null, 10_000)
      try {
        process.kill(-proc.pid, 'SIGKILL') // its process group: content processes too
      } catch {
        /* the process group has exited */
      }
      this.proc = null
    },
    async restart(expectHost = true) {
      await this.quit()
      await this.launch(expectHost)
    },
    // More preferences for the profile, from the next launch on.
    addPrefs(more) {
      fs.appendFileSync(
        path.join(dirs.profile, 'user.js'),
        Object.entries(more)
          .map(([k, v]) => `user_pref(${JSON.stringify(k)}, ${JSON.stringify(v)});`)
          .join('\n') + '\n',
      )
    },
    // args: the MCP server's command-line options.
    async mcp(args = []) {
      const m = new McpClient(env, args)
      this.mcps.push(m)
      await m.request('initialize', {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'e2e', version: '0' },
      })
      return m
    },
    // One raw command on the socket, as an MCP server would send it. Fails if
    // the connection closes without a reply or none comes in ms.
    raw(msg, ms = 30_000) {
      return new Promise((resolve, reject) => {
        const c = net.connect(dirs.sock, () => c.write(JSON.stringify(msg) + '\n'))
        const timer = setTimeout(
          () => (c.destroy(), reject(new Error(`no reply to ${msg.method} in ${ms} ms`))),
          ms,
        )
        c.setEncoding('utf8')
        let b = ''
        c.on('data', (d) => {
          b += d
          const i = b.indexOf('\n')
          if (i >= 0) clearTimeout(timer), c.destroy(), resolve(JSON.parse(b.slice(0, i)))
        })
        c.on(
          'close',
          () => (
            clearTimeout(timer), reject(new Error(`the connection closed without a reply to ${msg.method}`))
          ),
        )
        c.on('error', reject)
      })
    },
    connectable: () => connectable(dirs.sock),
    // Opens a page in a new tab as the user would; returns its BiDi context.
    async open(url) {
      const { context } = await this.bidi.send('browsingContext.create', { type: 'tab' })
      await this.bidi.send('browsingContext.navigate', { context, url, wait: 'complete' })
      return context
    },
    // Runs an expression in a page (a BiDi context), as the page itself would; its value.
    async evaluate(context, expression) {
      const r = await this.bidi.send('script.evaluate', {
        expression,
        target: { context },
        awaitPromise: true,
        resultOwnership: 'none',
      })
      if (r.type === 'exception') throw new Error(`evaluate: ${r.exceptionDetails?.text}`)
      return deserialize(r.result)
    },
    // Opens a page in a new window, private or not, as the user would.
    async openWindow(url, { private: priv = false } = {}) {
      await this.chromeEval(`(async () => {
        const w = OpenBrowserWindow({ private: ${priv} });
        await new Promise((r) => w.addEventListener("load", r, { once: true }));
        await new Promise((r) => setTimeout(r, 500));
        w.openTrustedLinkIn(${JSON.stringify(url)}, "tab");
        return true;
      })()`)
    },
    // Runs body in the browser's own context with tab bound to the browser
    // tab that has this add-on tab id, for what a user or page does to it.
    async onTab(tabId, body) {
      return this.chromeEval(`(() => {
        const { ExtensionParent } = ChromeUtils.importESModule("resource://gre/modules/ExtensionParent.sys.mjs");
        const tab = ExtensionParent.apiManager.global.tabTracker.getTab(${tabId});
        ${body}
      })()`)
    },
    // The same for the browser window that has this add-on window id (win,
    // null if there is none).
    async onWindow(windowId, body) {
      return this.chromeEval(`(() => {
        const { ExtensionParent } = ChromeUtils.importESModule("resource://gre/modules/ExtensionParent.sys.mjs");
        const win = ExtensionParent.apiManager.global.windowTracker.getWindow(${windowId}, null, false) ?? null;
        ${body}
      })()`)
    },
    // The add-on's toolbar button as the browser shows it.
    async button() {
      return this.chromeEval(`(() => {
        const b = document.getElementById("agent-bridge_local-BAP");
        return b && { badge: b.getAttribute("badge") || "", tooltip: b.getAttribute("tooltiptext") || "", icon: getComputedStyle(b).listStyleImage, inNavbar: !!b.closest("#nav-bar") };
      })()`)
    },
    async clickButton() {
      await this.chromeEval(`document.getElementById("agent-bridge_local-BAP").doCommand(), true`)
    },

    async reloadAddon() {
      return this.chromeEval(`(async () => {
        const { AddonManager } = ChromeUtils.importESModule("resource://gre/modules/AddonManager.sys.mjs");
        await (await AddonManager.getAddonByID(${JSON.stringify(ADDON_ID)})).reload();
        return true;
      })()`)
    },
    // What about:addons > Agent Bridge > Permissions > "Access local files on
    // your computer" does.
    async allowLocalFiles() {
      await this.chromeEval(`(async () => {
        const { ExtensionPermissions } = ChromeUtils.importESModule("resource://gre/modules/ExtensionPermissions.sys.mjs");
        await ExtensionPermissions.add(${JSON.stringify(ADDON_ID)}, { permissions: ["internal:fileSchemeAllowed"], origins: [] }, WebExtensionPolicy.getByID(${JSON.stringify(ADDON_ID)}).extension);
        return true;
      })()`)
    },
    // What about:addons > Agent Bridge > Permissions does for the optional
    // user scripts permission (evaluate needs it).
    async allowUserScripts() {
      await this.chromeEval(`(async () => {
        const { ExtensionPermissions } = ChromeUtils.importESModule("resource://gre/modules/ExtensionPermissions.sys.mjs");
        await ExtensionPermissions.add(${JSON.stringify(ADDON_ID)}, { permissions: ["userScripts"], origins: [] }, WebExtensionPolicy.getByID(${JSON.stringify(ADDON_ID)}).extension);
        return true;
      })()`)
    },
    // The add-on as the browser's add-on manager has it.
    async addon() {
      return this.chromeEval(`(async () => {
        const { AddonManager } = ChromeUtils.importESModule("resource://gre/modules/AddonManager.sys.mjs");
        const a = await AddonManager.getAddonByID(${JSON.stringify(ADDON_ID)});
        return a && { version: a.version, isActive: a.isActive, unsigned: a.signedState === AddonManager.SIGNEDSTATE_MISSING };
      })()`)
    },
    // Every page's address, by browser window: [[url, ...], ...], from the
    // browser's own windows rather than from the add-on.
    async windows() {
      return this.chromeEval(
        `[...Services.wm.getEnumerator("navigator:browser")].map((w) => w.gBrowser.browsers.map((b) => b.currentURI.spec))`,
      )
    },
    // The address of the selected tab in the window the user used last.
    async selectedUrl() {
      return this.chromeEval(
        `Services.wm.getMostRecentWindow("navigator:browser").gBrowser.selectedBrowser.currentURI.spec`,
      )
    },
    // Evaluates in the browser window's own (chrome) context, for what a user
    // does in the browser's UI.
    async chromeEval(expression) {
      const [win] = (await this.bidi.send('browsingContext.getTree', { 'moz:scope': 'chrome' })).contexts
      const r = await this.bidi.send('script.evaluate', {
        expression,
        target: { context: win.context },
        awaitPromise: true,
        resultOwnership: 'none',
      })
      if (r.type === 'exception') throw new Error(`chromeEval: ${r.exceptionDetails?.text}`)
      return deserialize(r.result)
    },

    // Holds the next xdotool or X11 key/text call whose arguments contain text,
    // until release(); held() waits until it is held, and gives its arguments.
    hold(text) {
      for (const f of ['held', 'release']) fs.rmSync(path.join(dirs.root, 'hold', f), { force: true })
      fs.writeFileSync(path.join(dirs.root, 'hold', 'hold'), text)
    },
    async held(ms = 15_000) {
      const f = path.join(dirs.root, 'hold', 'held')
      return until(() => fs.existsSync(f) && fs.readFileSync(f, 'utf8').trim(), ms, 20)
    },
    release() {
      fs.writeFileSync(path.join(dirs.root, 'hold', 'release'), '')
    },
    // Window commands and key/text sends in order, in xdotool syntax.
    xdotoolCalls() {
      const f = path.join(dirs.root, 'hold', 'calls')
      return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean) : []
    },
    // Real X11 input and window queries on the test's own display (desktop
    // only): xdotool with these arguments; its output.
    xdo(args) {
      if (!xvfb) throw new Error('xdotool needs setup({ desktop: true })')
      return execFileSync('xdotool', args, {
        env: { PATH: process.env.PATH, DISPLAY: xvfb.display },
        encoding: 'utf8',
        timeout: 10_000,
      }).trim()
    },
    async teardown() {
      try {
        await this.quit()
      } finally {
        await teardownDesktop()
        cleanup(dirs)
      }
    },
  }
}
