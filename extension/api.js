import { ERRORS } from './protocol.js'

// browser_api: one call into Firefox's extension APIs, as this add-on holds
// them. A path is resolved from browser (or, starting with navigator., from
// this script's navigator, for the clipboard's text); a method is called on
// its own object with the arguments given, and what it resolves to comes back
// as JSON. Any other path describes what it names.

export const MAX_CHARS = 30_000 // the default cut
export const MOST_CHARS = 1_000_000 // the most maxChars can be

// What a path names: { name, parent, value }, or an error naming the
// deepest part of it that exists and what that holds.
export function resolve(method, roots = globalThis) {
  const parts = method ? method.split('.') : []
  const top = parts[0] === 'navigator' ? 'navigator' : 'browser'
  if (parts[0] === top) parts.shift()
  let name = top
  let parent = null
  let value = roots[top]
  for (const key of parts) {
    // A namespace this add-on may not use is there, but undefined.
    const holds = value !== null && (typeof value === 'object' || typeof value === 'function')
    if (!holds || !(key in value) || value[key] === undefined) {
      const missing = `${name}.${key}`
      const why =
        name === 'browser'
          ? ` (Firefox has no such namespace, or this add-on holds no permission for it)`
          : ''
      throw new Error(`${missing} doesn't exist${why}. The nearest that does: ${describe(name, value)}`)
    }
    parent = value
    value = value[key]
    name += `.${key}`
  }
  return { name, parent, value }
}

const isEvent = (v) => v !== null && typeof v === 'object' && typeof v.addListener === 'function'

// What a namespace or object holds, by kind; or what a plain value is.
export function describe(name, value) {
  if (value === null || (typeof value !== 'object' && typeof value !== 'function'))
    return `${name} is a value: ${render(value, 2000)}`
  if (isEvent(value))
    return `${name} is an event, and events can't be listened to through one call and reply.`
  if (typeof value === 'function') return `${name} is a method: call it, with args if it takes any.`
  const keys = new Set()
  for (let o = value; o && o !== Object.prototype; o = Object.getPrototypeOf(o))
    for (const k of Object.getOwnPropertyNames(o)) if (k !== 'constructor') keys.add(k)
  const kinds = { Methods: [], Events: [], Objects: [], Values: [] }
  for (const k of [...keys].sort()) {
    let v
    try {
      v = value[k]
    } catch (e) {
      kinds.Values.push(`${k} (can't be read: ${e?.message ?? e})`)
      continue
    }
    if (v === undefined) continue
    if (typeof v === 'function') kinds.Methods.push(k)
    else if (isEvent(v)) kinds.Events.push(k)
    else if (v !== null && typeof v === 'object') kinds.Objects.push(k)
    else kinds.Values.push(`${k} = ${JSON.stringify(toJson(v)).slice(0, 200)}`)
  }
  const lines = Object.entries(kinds)
    .filter(([, list]) => list.length)
    .map(
      ([kind, list]) =>
        `${kind}${kind === 'Events' ? " (can't be listened to here)" : ''}: ${list.join(', ')}`,
    )
  const clipboard =
    name === 'browser'
      ? '\nnavigator.clipboard holds the clipboard: readText and writeText for its text.'
      : ''
  return `${name} holds:\n${lines.join('\n') || 'nothing'}${clipboard}`
}

// A value as JSON can carry it: what JSON can't (a function, an ArrayBuffer,
// a Blob, NaN, a Map...) becomes an object whose $type says what it was. A
// property whose value is undefined is left out, as JSON does; an undefined
// item of a list is marked, since leaving it out would move the items after it.
export function toJson(v, seen = new Set()) {
  if (v === undefined) return { $type: 'undefined' }
  if (v === null || typeof v === 'string' || typeof v === 'boolean') return v
  if (typeof v === 'number') return Number.isFinite(v) ? v : { $type: 'number', value: String(v) }
  if (typeof v === 'bigint') return { $type: 'bigint', value: String(v) }
  if (typeof v === 'symbol') return { $type: 'symbol', description: v.description ?? null }
  if (typeof v === 'function') return { $type: 'function', name: v.name }
  if (seen.has(v)) return { $type: 'circular' }
  seen.add(v)
  try {
    if (Array.isArray(v)) return Array.from(v, (x) => toJson(x, seen))
    if (v instanceof ArrayBuffer || ArrayBuffer.isView(v)) {
      const bytes =
        v instanceof ArrayBuffer ? new Uint8Array(v) : new Uint8Array(v.buffer, v.byteOffset, v.byteLength)
      let s = ''
      for (let i = 0; i < bytes.length; i += 0x8000)
        s += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
      return { $type: v.constructor.name, bytes: bytes.length, base64: btoa(s) }
    }
    if (typeof Blob !== 'undefined' && v instanceof Blob)
      return {
        $type: v.constructor.name,
        size: v.size,
        type: v.type,
        ...(typeof v.name === 'string' ? { name: v.name } : {}),
        note: "its contents aren't read",
      }
    if (v instanceof Date)
      return Number.isNaN(v.getTime()) ? { $type: 'Date', value: 'Invalid Date' } : v.toJSON()
    if (v instanceof Map)
      return { $type: 'Map', entries: Array.from(v, ([k, x]) => [toJson(k, seen), toJson(x, seen)]) }
    if (v instanceof Set) return { $type: 'Set', values: Array.from(v, (x) => toJson(x, seen)) }
    if (v instanceof Error) return { $type: v.name, message: v.message }
    const proto = Object.getPrototypeOf(v)
    const ctor = proto && Object.getOwnPropertyDescriptor(proto, 'constructor')?.value
    if (proto && ctor?.name !== 'Object')
      return { $type: ctor?.name || Object.prototype.toString.call(v).slice(8, -1) }
    // Defined, not assigned, so a key named __proto__ stays a key.
    const out = {}
    for (const [k, x] of Object.entries(v))
      if (x !== undefined)
        Object.defineProperty(out, k, {
          value: toJson(x, seen),
          enumerable: true,
          writable: true,
          configurable: true,
        })
    return out
  } finally {
    seen.delete(v)
  }
}

// A result as text, cut at maxChars: a list keeps its first whole items. The
// cut says how big the whole is and how to get the rest.
export function render(value, maxChars = MAX_CHARS, most = MOST_CHARS) {
  const v = toJson(value)
  const items = Array.isArray(v) ? v.map((x) => JSON.stringify(x)) : null
  const text = items ? (items.length ? `[\n${items.join(',\n')}\n]` : '[]') : JSON.stringify(v, null, 2)
  if (text.length <= maxChars) return text
  const rest =
    text.length <= most
      ? `pass maxChars: ${text.length} for all of it, or narrow the call`
      : `that is more than maxChars can be (${most}): narrow the call (a query, maxResults, a time range)`
  let n = 0
  let size = 2
  while (items && n < items.length && size + items[n].length + 2 <= maxChars) size += items[n++].length + 2
  if (n)
    return `Cut: the first ${n} of ${items.length} items (${size} of ${text.length} characters); ${rest}.\n[\n${items.slice(0, n).join(',\n')}\n]`
  return `Cut at ${maxChars} of ${text.length} characters, so the JSON below is incomplete; ${rest}.\n${text.slice(0, maxChars)}`
}

export async function browserApi({ method, args, maxChars = MAX_CHARS }, roots = globalThis) {
  const { name, parent, value } = resolve(method, roots)
  if (typeof value !== 'function') {
    if (args !== undefined)
      throw new Error(`${name} isn't a method, so it takes no args. ${describe(name, value)}`)
    return value !== null && typeof value === 'object' ? describe(name, value) : render(value, maxChars)
  }
  if (name.endsWith('.addListener') && isEvent(parent)) {
    throw new Error(
      `${name} can't be used: an event can't be listened to through one call and reply. Read the state it reports with a method instead (tabs.query, downloads.search and the like).`,
    )
  }
  const result = await value.apply(parent, args ?? [])
  if (result === undefined) return `${name} returned nothing (undefined).`
  try {
    return render(result, maxChars)
  } catch (e) {
    throw Object.assign(
      new Error(
        `${name} was called and returned, but what it returned couldn't be turned into JSON: ${e?.message ?? e}`,
      ),
      { code: ERRORS.NOT_JSON },
    )
  }
}
