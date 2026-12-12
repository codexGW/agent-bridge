import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as api from '../../extension/api.js'
// A browser object as Firefox gives an add-on: namespaces, methods called
// on their own object, events, plain values, and a namespace the add-on
// may not use (there, but undefined).
const fakeEvent = () => ({ addListener() {}, removeListener() {}, hasListener: () => false })
const roots = {
  browser: {
    cookies: {
      async getAll(details) {
        if (typeof details !== 'object') throw new Error('Incorrect argument types for cookies.getAll.')
        return [{ name: 'a', domain: details.domain, onItsObject: this === roots.browser.cookies }]
      },
      get: async () => null,
      onChanged: fakeEvent(),
      SameSiteStatus: { LAX: 'lax', STRICT: 'strict' },
    },
    runtime: { id: 'agent-bridge@local', reload() {}, PlatformOs: { LINUX: 'linux' } },
    browserSettings: {
      homepageOverride: {
        get: async () => ({ value: 'about:home', levelOfControl: 'controllable_by_this_extension' }),
        set: async () => true,
        clear: async () => true,
      },
    },
    geckoProfiler: undefined,
  },
  navigator: {
    clipboard: {
      text: '',
      async readText() {
        return this.text
      },
      async writeText(s) {
        this.text = s
      },
    },
  },
}
const call = (method, args, maxChars) => api.browserApi({ method, args, maxChars }, roots)

test('browser_api: a method is called on its own object with its args, and what it resolves to comes back as JSON', async () => {
  assert.equal(
    await call('cookies.getAll', [{ domain: 'example.com' }]),
    '[\n{"name":"a","domain":"example.com","onItsObject":true}\n]',
  )
  assert.equal(
    await call('browser.cookies.getAll', [{ domain: 'b.example' }]),
    '[\n{"name":"a","domain":"b.example","onItsObject":true}\n]',
  )
  assert.equal(
    await call('browserSettings.homepageOverride.get', [{}]),
    '{\n  "value": "about:home",\n  "levelOfControl": "controllable_by_this_extension"\n}',
  )
  assert.equal(await call('runtime.reload', []), 'browser.runtime.reload returned nothing (undefined).')
  assert.equal(await call('runtime.reload'), 'browser.runtime.reload returned nothing (undefined).')
})

test("browser_api: navigator. paths reach the clipboard's text", async () => {
  assert.equal(
    await call('navigator.clipboard.writeText', ['copied']),
    'navigator.clipboard.writeText returned nothing (undefined).',
  )
  assert.equal(await call('navigator.clipboard.readText', []), '"copied"')
})

test('browser_api: a namespace or object lists what it holds; a plain value is itself', async () => {
  assert.equal(
    await call('cookies'),
    "browser.cookies holds:\nMethods: get, getAll\nEvents (can't be listened to here): onChanged\nObjects: SameSiteStatus",
  )
  assert.equal(
    await call('cookies.SameSiteStatus'),
    'browser.cookies.SameSiteStatus holds:\nValues: LAX = "lax", STRICT = "strict"',
  )
  assert.equal(
    await call(''),
    'browser holds:\nObjects: browserSettings, cookies, runtime\nnavigator.clipboard holds the clipboard: readText and writeText for its text.',
  )
  assert.equal(await call('browser'), await call(''))
  assert.equal(await call('runtime.id'), '"agent-bridge@local"')
  assert.equal(
    await call('cookies.onChanged'),
    "browser.cookies.onChanged is an event, and events can't be listened to through one call and reply.",
  )
})

test("browser_api: a path that doesn't exist names the nearest that does and what it holds", async () => {
  await assert.rejects(call('cookies.getAl', [{}]), {
    message:
      "browser.cookies.getAl doesn't exist. The nearest that does: browser.cookies holds:\nMethods: get, getAll\nEvents (can't be listened to here): onChanged\nObjects: SameSiteStatus",
  })
  await assert.rejects(call('geckoProfiler.start', []), (e) =>
    e.message.startsWith(
      "browser.geckoProfiler doesn't exist (Firefox has no such namespace, or this add-on holds no permission for it). The nearest that does: browser holds:\nObjects: browserSettings, cookies, runtime\n",
    ),
  )
  await assert.rejects(call('runtime.id.length'), {
    message:
      'browser.runtime.id.length doesn\'t exist. The nearest that does: browser.runtime.id is a value: "agent-bridge@local"',
  })
  await assert.rejects(call('cookies..getAll'), (e) =>
    e.message.startsWith("browser.cookies. doesn't exist."),
  )
})

test("browser_api: Firefox's refusals come through unchanged; addListener and args for a non-method are refused", async () => {
  await assert.rejects(
    call('cookies.getAll', ['x']),
    (e) => e.message === 'Incorrect argument types for cookies.getAll.' && e.code === undefined,
  )
  await assert.rejects(call('cookies.onChanged.addListener', []), {
    message:
      "browser.cookies.onChanged.addListener can't be used: an event can't be listened to through one call and reply. Read the state it reports with a method instead (tabs.query, downloads.search and the like).",
  })
  await assert.rejects(call('runtime.id', []), {
    message:
      'browser.runtime.id isn\'t a method, so it takes no args. browser.runtime.id is a value: "agent-bridge@local"',
  })
})

test("browser_api: values JSON can't carry say what they were, wherever they are; an undefined property is left out", () => {
  class Thing {}
  const buf = new Uint8Array([0, 1, 2, 250, 255])
  const loop = { name: 'loop' }
  loop.self = loop
  const shared = { n: 1 }
  const bare = Object.create(null)
  bare.k = 'v'
  const out = api.toJson({
    u: undefined,
    list: [undefined, 1],
    fn: function named() {},
    nan: NaN,
    inf: -Infinity,
    big: 12n,
    sym: Symbol('s'),
  })
  assert.ok(!Object.hasOwn(out, 'u'), 'an undefined property is left out, as JSON leaves it')
  assert.deepEqual(out, {
    list: [{ $type: 'undefined' }, 1],
    fn: { $type: 'function', name: 'named' },
    nan: { $type: 'number', value: 'NaN' },
    inf: { $type: 'number', value: '-Infinity' },
    big: { $type: 'bigint', value: '12' },
    sym: { $type: 'symbol', description: 's' },
  })
  assert.deepEqual(api.toJson(buf.buffer), { $type: 'ArrayBuffer', bytes: 5, base64: 'AAEC+v8=' })
  assert.deepEqual(api.toJson(new Uint8Array(buf.buffer, 1, 2)), {
    $type: 'Uint8Array',
    bytes: 2,
    base64: 'AQI=',
  })
  assert.deepEqual(api.toJson(new Blob(['abc'], { type: 'text/plain' })), {
    $type: 'Blob',
    size: 3,
    type: 'text/plain',
    note: "its contents aren't read",
  })
  assert.deepEqual(api.toJson(new Map([['k', undefined]])), {
    $type: 'Map',
    entries: [['k', { $type: 'undefined' }]],
  })
  assert.deepEqual(api.toJson(new Set([1, NaN])), {
    $type: 'Set',
    values: [1, { $type: 'number', value: 'NaN' }],
  })
  assert.equal(api.toJson(new Date(Date.UTC(2026, 10, 17))), '2026-11-17T00:00:00.000Z')
  assert.deepEqual(api.toJson(new TypeError('bad')), { $type: 'TypeError', message: 'bad' })
  assert.deepEqual(api.toJson(new Thing()), { $type: 'Thing' })
  assert.deepEqual(api.toJson(loop), { name: 'loop', self: { $type: 'circular' } })
  assert.deepEqual(api.toJson([shared, shared]), [{ n: 1 }, { n: 1 }]) // the same object twice isn't a loop
  assert.deepEqual(api.toJson(bare), { k: 'v' })
  // Through a call, too: nothing is dropped.
  roots.browser.runtime.odd = async () => ({
    when: undefined,
    data: new Uint8Array([104, 105]).buffer,
    items: [undefined],
  })
  return call('runtime.odd', []).then((text) =>
    assert.equal(
      text,
      '{\n  "data": {\n    "$type": "ArrayBuffer",\n    "bytes": 2,\n    "base64": "aGk="\n  },\n  "items": [\n    {\n      "$type": "undefined"\n    }\n  ]\n}',
    ),
  )
})

test('browser_api: every own key of a result comes back, __proto__ too', async () => {
  const made = Object.fromEntries([
    ['__proto__', { a: 1 }],
    ['normal', 2],
  ])
  assert.equal(JSON.stringify(api.toJson(made)), '{"__proto__":{"a":1},"normal":2}')
  assert.equal(JSON.stringify(api.toJson({ list: [made] })), '{"list":[{"__proto__":{"a":1},"normal":2}]}')
  roots.browser.runtime.stored = async () => JSON.parse('{"__proto__": {"x": true}, "y": 1}')
  assert.equal(await call('runtime.stored', []), '{\n  "__proto__": {\n    "x": true\n  },\n  "y": 1\n}')
})

test("browser_api: a result too deep to turn into JSON says the call was made and returned, and why it can't be shown", async () => {
  let deep = {}
  for (let i = 0; i < 200_000; i++) deep = { deep }
  roots.browser.runtime.deep = async () => deep
  await assert.rejects(
    call('runtime.deep', []),
    (e) =>
      e.code === 'NOT_JSON' &&
      /^browser\.runtime\.deep was called and returned, but what it returned couldn't be turned into JSON: \S/.test(
        e.message,
      ),
  )
})

test('browser_api: a result past maxChars is cut, saying how big the whole is and how to get the rest', () => {
  const items = Array.from({ length: 100 }, (_, i) => ({ i, pad: 'x'.repeat(20) }))
  const whole = api.render(items, 1_000_000)
  assert.ok(whole.startsWith('[\n{') && JSON.parse(whole).length === 100)
  assert.equal(api.render(items, whole.length), whole) // exactly at the limit: whole
  const cut = api.render(items, 1000)
  const m =
    /^Cut: the first (\d+) of 100 items \((\d+) of (\d+) characters\); pass maxChars: (\d+) for all of it, or narrow the call\.\n/.exec(
      cut,
    )
  assert.ok(m, cut.slice(0, 200))
  const kept = JSON.parse(cut.slice(m[0].length))
  assert.equal(kept.length, Number(m[1]))
  assert.deepEqual(kept, items.slice(0, kept.length))
  assert.equal(cut.length - m[0].length, Number(m[2]))
  assert.ok(
    Number(m[2]) <= 1000 && Number(m[2]) + JSON.stringify(items[kept.length]).length + 2 > 1000,
    'as many whole items as fit',
  )
  assert.equal(Number(m[3]), whole.length)
  assert.equal(Number(m[4]), whole.length)
  // Something that isn't a list is cut at the character.
  const obj = { text: 'y'.repeat(5000) }
  const full = JSON.stringify(obj, null, 2)
  assert.equal(
    api.render(obj, 1000),
    `Cut at 1000 of ${full.length} characters, so the JSON below is incomplete; pass maxChars: ${full.length} for all of it, or narrow the call.\n${full.slice(0, 1000)}`,
  )
  // A list whose first item is already too big is cut at the character too.
  assert.ok(
    api
      .render([obj], 1000)
      .startsWith(
        `Cut at 1000 of ${JSON.stringify(obj).length + 4} characters, so the JSON below is incomplete`,
      ),
  )
  // Bigger than maxChars can ever be: the way to the rest is a narrower call.
  assert.match(
    api.render(obj, 1000, 2000),
    /; that is more than maxChars can be \(2000\): narrow the call \(a query, maxResults, a time range\)\.\n/,
  )
  // The default cut is 30000.
  const many = Array.from({ length: 2000 }, (_, i) => ({ i, pad: 'z'.repeat(30) }))
  assert.match(api.render(many), /^Cut: the first \d+ of 2000 items \((\d+) of \d+ characters\)/)
  assert.ok(Number(/\((\d+) of/.exec(api.render(many))[1]) <= api.MAX_CHARS)
})
