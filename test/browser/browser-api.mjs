// browser_api, end to end, for run.mjs: calls into Firefox's extension APIs
// through the real MCP server, each checked against the browser itself (its
// own windows, preferences and stores), the fixture site or the file it wrote.
import fs from 'node:fs'
import path from 'node:path'
import { ADDON_ID, ROOT, until } from '../harness.mjs'
import { BYTES } from '../fixtures/server.mjs'

export async function browserApi({ t, m, site, ok }) {
  let r
  const api = (method, args, more = {}) =>
    m.call('browser_api', { method, ...(args !== undefined ? { args } : {}), ...more })
  const page = (title, h) =>
    site.url(`/page?title=${encodeURIComponent(title)}${h ? `&h=${encodeURIComponent(h)}` : ''}`)
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'extension/manifest.json'), 'utf8'))

  // ---------- the permissions it holds ----------
  const held = await t.chromeEval(`(() => {
    const policy = WebExtensionPolicy.getByID(${JSON.stringify(ADDON_ID)});
    return { permissions: policy.permissions, optional: [...policy.extension.optionalPermissions] };
  })()`)
  const sorted = (a) => [...a].sort().join(', ')
  // What the user may have turned on in about:addons (the optional ones, and
  // switches such as access to local files) aside.
  const required = (list) =>
    list.filter(
      (p) => p !== '<all_urls>' && !p.startsWith('internal:') && !manifest.optional_permissions.includes(p),
    )
  ok(
    'permissions: the installed add-on holds every permission its manifest asks for, and no other',
    sorted(required(held.permissions)) === sorted(manifest.permissions),
    `held: ${sorted(held.permissions)}\nmanifest: ${sorted(manifest.permissions)}`,
  )
  ok(
    '...and its optional ones are those of the manifest',
    sorted(held.optional) === sorted(manifest.optional_permissions),
    `${sorted(held.optional)}\n${sorted(manifest.optional_permissions)}`,
  )
  // bodies.js uses these two to keep a copy. bodies.mjs compares what pages get with and without.
  ok(
    '...of those that could block or change requests only the two that bodies need',
    sorted(
      held.permissions.filter((p) =>
        /^webRequest(Blocking|AuthProvider|FilterResponse)|^declarativeNetRequest/.test(p),
      ),
    ) === 'webRequestBlocking, webRequestFilterResponse',
    sorted(held.permissions),
  )
  r = await api('permissions.getAll', [])
  ok(
    'permissions.getAll through the tool says the same',
    !r.isError &&
      sorted(required(r.json.permissions)) === sorted(manifest.permissions) &&
      r.json.origins.includes('<all_urls>'),
    r.text,
  )

  // ---------- finding the way ----------
  r = await api('')
  const groups = [
    'cookies',
    'downloads',
    'history',
    'bookmarks',
    'sessions',
    'contextualIdentities',
    'find',
    'search',
    'clipboard',
    'browsingData',
    'management',
    'browserSettings',
    'privacy',
    'tabs',
    'windows',
  ]
  const objects = /\nObjects: (.*)\n/.exec(r.text)?.[1].split(', ') ?? []
  ok(
    'a namespace listed: "" lists every namespace, each group named here among them, and where the clipboard\'s text is',
    r.text.startsWith('browser holds:\n') &&
      groups.every((g) => objects.includes(g)) &&
      r.text.includes('navigator.clipboard holds the clipboard: readText and writeText'),
    r.text,
  )
  ok(
    "...a namespace the add-on can't use isn't listed",
    !objects.includes('geckoProfiler') && !r.text.includes('geckoProfiler'),
    r.text,
  )
  r = await api('cookies')
  ok(
    'a namespace lists its methods, events and objects',
    !r.isError &&
      r.text.startsWith(
        "browser.cookies holds:\nMethods: get, getAll, getAllCookieStores, remove, set\nEvents (can't be listened to here): onChanged\n",
      ),
    r.text,
  )
  r = await api('browserSettings.homepageOverride')
  ok(
    '...as deep as the API goes',
    !r.isError &&
      /^browser\.browserSettings\.homepageOverride holds:\nMethods: clear, get, set$/m.test(r.text),
    r.text,
  )
  r = await api('runtime.id')
  ok('a plain value comes back as itself', !r.isError && r.json === ADDON_ID, r.text)
  r = await api('cookies.getAl', [{}])
  ok(
    "a path that doesn't exist names the nearest that does, and what it holds",
    r.isError &&
      r.text.startsWith(
        "INTERNAL_ERROR: browser.cookies.getAl doesn't exist. The nearest that does: browser.cookies holds:\nMethods: get, getAll,",
      ),
    r.text,
  )
  r = await api('geckoProfiler.start', [])
  ok(
    "...a namespace that isn't there says it may need a permission, and lists the namespaces",
    r.isError &&
      r.text.startsWith(
        "INTERNAL_ERROR: browser.geckoProfiler doesn't exist (Firefox has no such namespace, or this add-on holds no permission for it). The nearest that does: browser holds:\n",
      ),
    r.text,
  )
  r = await api('runtime.id', [])
  ok(
    "args for something that isn't a method are refused, saying what it is",
    r.isError &&
      r.text ===
        `INTERNAL_ERROR: browser.runtime.id isn't a method, so it takes no args. browser.runtime.id is a value: "${ADDON_ID}"`,
    r.text,
  )

  // ---------- refusals and events ----------
  r = await api('tabs.get', [987654])
  ok(
    'a Firefox refusal comes through as it is',
    r.isError && r.text === 'INTERNAL_ERROR: Invalid tab ID: 987654',
    r.text,
  )
  r = await api('cookies.getAll', ['not an object'])
  ok(
    '...also its check of the arguments',
    r.isError && r.text === 'INTERNAL_ERROR: Incorrect argument types for cookies.getAll.',
    r.text,
  )
  r = await api('management.setEnabled', [ADDON_ID, false])
  ok(
    "...and a refusal of a method's own",
    r.isError &&
      r.text ===
        'INTERNAL_ERROR: setEnabled can only be used for themes or by addons installed by enterprise policy',
    r.text,
  )
  r = await api('tabs.onUpdated.addListener', [])
  ok(
    'addListener is refused with a sentence that says why',
    r.isError &&
      r.text.startsWith(
        "INTERNAL_ERROR: browser.tabs.onUpdated.addListener can't be used: an event can't be listened to through one call and reply.",
      ),
    r.text,
  )
  r = await api('tabs.onUpdated')
  ok(
    "...and an event's path says what it is",
    !r.isError &&
      r.text ===
        "browser.tabs.onUpdated is an event, and events can't be listened to through one call and reply.",
    r.text,
  )

  // ---------- downloads ----------
  r = await api('downloads.download', [{ url: site.url('/bytes'), filename: 'api-download.bin' }])
  const downloadId = r.json
  let item = null
  if (Number.isInteger(downloadId)) {
    await until(async () => {
      item = (await api('downloads.search', [{ id: downloadId }])).json?.[0]
      return item?.state === 'complete'
    }, 15_000)
  }
  const saved = path.join(t.dirs.downloads, 'api-download.bin')
  ok(
    "downloads.download saves the file, and downloads.search finds it complete, in the test's folder, byte for byte",
    item?.state === 'complete' &&
      item.filename === saved &&
      fs.existsSync(saved) &&
      fs.readFileSync(saved).equals(BYTES) &&
      item.fileSize === BYTES.length,
    `${r.text}\n${JSON.stringify(item)}`,
  )

  // ---------- cookies ----------
  const cookiePage = await t.open(page('Cookie page'))
  await t.evaluate(cookiePage, `document.cookie = "apitest=hello; path=/"; true`)
  const otherPage = await t.open(site.cross('/page?title=Other+site'))
  await t.evaluate(otherPage, `document.cookie = "kept=yes; path=/"; true`)
  r = await api('cookies.getAll', [{ url: site.url('/') }])
  const ours = Array.isArray(r.json) ? r.json : []
  ok(
    "cookies.getAll lists the site's cookies, the one its page set among them",
    ours.some(
      (c) => c.name === 'apitest' && c.value === 'hello' && c.domain === '127.0.0.1' && c.path === '/',
    ) && ours.every((c) => c.domain === '127.0.0.1'),
    r.text,
  )

  // ---------- browsingData ----------
  r = await api('browsingData.removeCookies', [{ hostnames: ['127.0.0.1'] }])
  const left = await t.chromeEval(`[...Services.cookies.getCookiesFromHost("127.0.0.1", {})].length`)
  const kept = await t.chromeEval(
    `[...Services.cookies.getCookiesFromHost("localhost", {})].map((c) => c.name)`,
  )
  const after = await api('cookies.getAll', [{ url: site.url('/') }])
  ok(
    "browsingData.removeCookies removes that site's cookies, and only those",
    !r.isError && left === 0 && after.json?.length === 0 && kept.includes('kept'),
    `${r.text}\n${left} left; localhost: ${JSON.stringify(kept)}\n${after.text}`,
  )

  // ---------- tabs ----------
  const tab = (await m.call('open_tab', { url: page('Step one') })).json.tabId
  await m.call('navigate', { tabId: tab, url: page('Step two') })
  const at = (url) =>
    until(async () => (await t.onTab(tab, 'return tab.linkedBrowser.currentURI.spec')) === url, 10_000)
  r = await api('tabs.goBack', [tab])
  ok('tabs.goBack: the tab goes back', !r.isError && (await at(page('Step one'))), r.text)
  r = await api('tabs.goForward', [tab])
  ok('tabs.goForward: and forward again', !r.isError && (await at(page('Step two'))), r.text)
  const loads = site.hits.filter((h) => h === '/page?title=Step%20two').length
  r = await api('tabs.reload', [tab])
  ok(
    'tabs.reload: the page is requested again; the result says it returned nothing',
    r.text === 'browser.tabs.reload returned nothing (undefined).' &&
      (await until(() => site.hits.filter((h) => h === '/page?title=Step%20two').length > loads, 10_000)),
    r.text,
  )
  const pinned = (await m.call('open_tab', { url: page('Pinned') })).json.tabId
  r = await api('tabs.update', [pinned, { pinned: true }])
  ok(
    'tabs.update pinned: the tab is pinned',
    !r.isError && r.json.pinned === true && (await t.onTab(pinned, 'return tab.pinned')) === true,
    r.text,
  )
  await m.call('close_tab', { tabId: pinned })
  const other = (await m.call('open_tab', { url: page('Mover') })).json.tabId
  const pos = (id) => t.onTab(id, 'return tab.ownerDocument.defaultView.gBrowser.tabs.indexOf(tab)')
  const before = [await pos(tab), await pos(other)]
  const target = (await api('tabs.get', [tab])).json.index
  r = await api('tabs.move', [other, { index: target }])
  const moved = [await pos(tab), await pos(other)]
  ok(
    "tabs.move: the tab moves to the other's place, and the two swap order",
    !r.isError &&
      r.json[0]?.index === target &&
      Math.sign(before[1] - before[0]) === -Math.sign(moved[1] - moved[0]),
    `${JSON.stringify(before)} -> ${JSON.stringify(moved)}\n${r.text}`,
  )
  r = await api('tabs.update', [other, { active: true }])
  ok(
    'tabs.update active: the tab is brought to the front of its window',
    !r.isError && (await t.onTab(other, 'return tab.selected')) === true,
    r.text,
  )

  // ---------- no tab implied ----------
  const slow = m.call('navigate', { tabId: tab, url: site.url('/slow?ms=3000&title=Slow') })
  const t0 = Date.now()
  r = await api('tabs.get', [tab])
  const took = Date.now() - t0
  await slow
  ok(
    "it waits in no tab's queue: tabs.get answers while that tab's navigate waits",
    !r.isError && r.json.id === tab && took < 2000,
    `${took} ms\n${r.text}`,
  )

  // ---------- history and bookmarks ----------
  // A visit added through the API, checked in Places: Firefox limits the
  // visits it records for one host without user input, so late in a long
  // run a page's own visit may not be recorded.
  const visited = page('Visited by the agent')
  r = await api('history.addUrl', [{ url: visited, title: 'Visited by the agent' }])
  const inHistory = await t.chromeEval(
    `(async () => !!(await PlacesUtils.history.fetch(${JSON.stringify(visited)})))()`,
  )
  ok(
    'history.addUrl adds a visit',
    r.text === 'browser.history.addUrl returned nothing (undefined).' && inHistory === true,
    r.text,
  )
  r = await api('history.search', [{ text: 'Visited by the agent', startTime: 0 }])
  ok(
    'history.search finds it',
    !r.isError &&
      r.json.length === 1 &&
      r.json[0].url === visited &&
      r.json[0].title === 'Visited by the agent',
    r.text,
  )
  r = await api('bookmarks.create', [{ title: 'Agent bookmark', url: page('Marked') }])
  const mark = r.json?.id
  const inPlaces = async () =>
    t.chromeEval(`(async () => !!(await PlacesUtils.bookmarks.fetch(${JSON.stringify(String(mark))})))()`)
  ok(
    'bookmarks.create makes a bookmark',
    !r.isError && typeof mark === 'string' && (await inPlaces()),
    r.text,
  )
  r = await api('bookmarks.search', [{ title: 'Agent bookmark' }])
  ok(
    'bookmarks.search finds it',
    !r.isError && r.json.length === 1 && r.json[0].id === mark && r.json[0].url === page('Marked'),
    r.text,
  )
  r = await api('bookmarks.remove', [mark])
  ok(
    'bookmarks.remove removes it',
    !r.isError &&
      !(await inPlaces()) &&
      (await api('bookmarks.search', [{ title: 'Agent bookmark' }])).json?.length === 0,
    r.text,
  )

  // ---------- sessions ----------
  const closing = (await m.call('open_tab', { url: page('Closed by mistake') })).json.tabId
  await m.call('close_tab', { tabId: closing })
  let closed = null
  await until(async () => {
    closed = (await api('sessions.getRecentlyClosed', [{ maxResults: 10 }])).json?.find(
      (s) => s.tab?.url === page('Closed by mistake'),
    )
    return closed
  }, 5000)
  r = closed ? await api('sessions.restore', [closed.tab.sessionId]) : { text: 'not in getRecentlyClosed' }
  const reopened = r.json?.tab?.id
  ok(
    'sessions: a closed tab is in getRecentlyClosed, and restore reopens it',
    Number.isInteger(reopened) &&
      (await until(
        async () =>
          (await t.onTab(reopened, 'return tab.linkedBrowser.currentURI.spec')) === page('Closed by mistake'),
        10_000,
      )),
    `${JSON.stringify(closed)}\n${r.text}`,
  )

  // ---------- containers, find, search, add-ons, settings ----------
  const made = (
    await api('contextualIdentities.create', [
      { name: 'Agent container', color: 'blue', icon: 'fingerprint' },
    ])
  ).json
  r = await api('contextualIdentities.query', [{}])
  const containers = await t.chromeEval(
    `ContextualIdentityService.getPublicIdentities().map((c) => "firefox-container-" + c.userContextId)`,
  )
  ok(
    "contextualIdentities: one made, query lists the browser's containers, that one among them",
    !r.isError &&
      containers.includes(made?.cookieStoreId) &&
      sorted(r.json.map((c) => c.cookieStoreId)) === sorted(containers),
    `${JSON.stringify(made)}\n${JSON.stringify(containers)}\n${r.text}`,
  )
  await api('contextualIdentities.remove', [made?.cookieStoreId])
  const findTab = (await m.call('open_tab', { url: page('Find', 'needle, then another needle') })).json.tabId
  r = await api('find.find', ['needle', { tabId: findTab }])
  ok('find.find counts a word on a page', !r.isError && r.json.count === 2, r.text)
  r = await api('search.get', [])
  const engines = await t.chromeEval(`(async () => {
    const { SearchService } = ChromeUtils.importESModule("moz-src:///toolkit/components/search/SearchService.sys.mjs");
    return (await SearchService.getVisibleEngines()).map((e) => e.name);
  })()`)
  ok(
    'search.get lists the search engines',
    !r.isError && engines.length > 0 && sorted(r.json.map((e) => e.name)) === sorted(engines),
    `${JSON.stringify(engines)}\n${r.text.slice(0, 500)}`,
  )
  r = await api('management.getAll', [])
  const addons = await t.chromeEval(
    `(async () => { const { AddonManager } = ChromeUtils.importESModule("resource://gre/modules/AddonManager.sys.mjs"); return (await AddonManager.getAddonsByTypes(["extension", "theme"])).filter((a) => !a.hidden).map((a) => a.id); })()`,
  )
  ok(
    'management.getAll lists the add-ons, this one with its permissions',
    !r.isError &&
      sorted(r.json.map((a) => a.id)) === sorted(addons) &&
      sorted(required(r.json.find((a) => a.id === ADDON_ID)?.permissions ?? [])) ===
        sorted(manifest.permissions),
    `${JSON.stringify(addons)}\n${r.text.slice(0, 800)}`,
  )
  r = await api('browserSettings.homepageOverride.get', [{}])
  const home = await t.chromeEval(`Services.prefs.getStringPref("browser.startup.homepage")`)
  ok(
    'browserSettings: a setting is read as the browser has it',
    !r.isError && r.json.value === home && typeof r.json.levelOfControl === 'string',
    `${home}\n${r.text}`,
  )

  // ---------- the clipboard ----------
  const text = `Agent Bridge clipboard ${Date.now()}`
  r = await api('navigator.clipboard.writeText', [text])
  const inClipboard = await t.chromeEval(`navigator.clipboard.readText()`)
  ok(
    "navigator.clipboard.writeText puts text on the browser's clipboard",
    r.text === 'navigator.clipboard.writeText returned nothing (undefined).' && inClipboard === text,
    `${r.text}\n${JSON.stringify(inClipboard)}`,
  )
  await t.chromeEval(`navigator.clipboard.writeText("copied by the user"), true`)
  r = await api('navigator.clipboard.readText', [])
  ok(
    'navigator.clipboard.readText reads what is there',
    !r.isError && r.json === 'copied by the user',
    r.text,
  )

  // ---------- big results and odd values ----------
  r = await api('runtime.getManifest', [], { maxChars: 1000 })
  const whole = await api('runtime.getManifest', [])
  ok(
    'a result past maxChars is cut, saying how big it was and how to get the rest',
    r.text.startsWith(
      `Cut at 1000 of ${whole.text.length} characters, so the JSON below is incomplete; pass maxChars: ${whole.text.length} for all of it, or narrow the call.\n`,
    ) && r.text.endsWith(whole.text.slice(0, 1000)),
    r.text,
  )
  const all = await api('management.getAll', [])
  const fill = all.json.length
  // Just under the whole: the last item is left out.
  r = await api('management.getAll', [], { maxChars: all.text.length - 1 })
  const cut =
    /^Cut: the first (\d+) of (\d+) items \((\d+) of (\d+) characters\); pass maxChars: (\d+) for all of it, or narrow the call\.\n/.exec(
      r.text,
    )
  const list = cut && JSON.parse(r.text.slice(cut[0].length))
  ok(
    '...a list keeps its first whole items, and says how many there were',
    cut &&
      Number(cut[2]) === fill &&
      list.length === Number(cut[1]) &&
      list.length === fill - 1 &&
      Number(cut[3]) < all.text.length &&
      Number(cut[4]) === all.text.length,
    r.text,
  )
  r = cut ? await api('management.getAll', [], { maxChars: Number(cut[5]) }) : r
  ok(
    '...and raised to that size, it comes whole',
    !r.isError && Array.isArray(r.json) && r.json.length === fill,
    r.text.slice(0, 300),
  )
  r = await api('extension.getBackgroundPage', [])
  ok("a value JSON can't carry comes as what it was", !r.isError && r.json?.$type === 'Window', r.text)
  r = await api('tabs.query', [{}], { maxChars: 1_000_000 })
  ok(
    '...but a property Firefox leaves undefined is left out, as JSON does',
    !r.isError &&
      r.json?.length > 1 &&
      !r.text.includes('$type') &&
      r.json.some((x) => !Object.hasOwn(x, 'isArticle')),
    r.text.slice(0, 1500),
  )
  r = await api('constructor.fromEntries', [
    [
      ['__proto__', { a: 1 }],
      ['normal', 2],
    ],
  ])
  ok(
    'every own key of a result comes back, one named __proto__ too',
    r.text === '{\n  "__proto__": {\n    "a": 1\n  },\n  "normal": 2\n}',
    r.text,
  )

  // ---------- ending itself ----------
  // The add-on reloads: the reply, or the host's word that the connection
  // ended after the call was sent, comes at once; then it is back.
  const t1 = Date.now()
  r = await api('runtime.reload', [])
  const ended = Date.now() - t1
  ok(
    'runtime.reload: what comes back is true and comes at once',
    ended < 5000 &&
      (r.text === 'browser.runtime.reload returned nothing (undefined).' ||
        /^DISCONNECTED: The browser connection ended before a reply\. The command may have taken effect\./.test(
          r.text,
        )),
    `${ended} ms\n${r.text}`,
  )
  ok('...and the add-on comes back', await until(async () => !(await m.call('list_tabs')).isError, 30_000))
}
