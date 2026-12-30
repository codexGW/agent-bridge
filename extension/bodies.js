// What requests and their responses hold, for network_requests with bodies: true. Kept only
// for a tab that this was asked for, and only until FOR_MS after the last call that asked: a
// response then passes through this script on its way to the page, piece by piece, at once and
// unchanged. After MAX_BODY bytes of it the browser goes on without us. Scripts, styles,
// pictures, media and fonts never pass here, nor does what isn't text by its type. If a response
// breaks off on its way through here, or turns out to be damaged so that Firefox can't unpack all
// of it, a fetch or an XHR isn't told: Firefox ends it as if whole.
export const MAX_BODY = 1 << 20
export const MAX_KEPT = 16 << 20 // for a tab; the oldest go first
export const FOR_MS = 15 * 60_000
const TYPES = ['main_frame', 'sub_frame', 'xmlhttprequest', 'json', 'other']
const TEXT = /^(text|multipart\/mixed|$)|json|[/+]xml|script|urlencoded|yaml|graphql/i
const REDIRECTS = [301, 302, 303, 307, 308]
// What names a way to sign in that Firefox knows, by status.
const ASKS = { 401: 'www-authenticate', 407: 'proxy-authenticate' }
const SIGN_IN = /(^|[,\n])\s*(basic|digest|ntlm|negotiate)(?![^\s,]|\s*=)/i

const on = new Map() // tabId -> what listen() gives

// Keeps them for this tab from now on. rowOf gives the row of a request in flight, which gets
// what was sent as asked and what comes back as answer. Returns what is kept, and had: whether
// it was on already.
export function keepBodies(tabId, rowOf) {
  const had = on.has(tabId)
  if (!had) on.set(tabId, listen(tabId, rowOf))
  const kept = on.get(tabId)
  clearTimeout(kept.timer)
  kept.timer = setTimeout(dropBodies, FOR_MS, tabId)
  return { ...kept, had }
}

// Keeps no more of them and forgets those kept: for this tab or, without one, for all.
export function dropBodies(tabId) {
  for (const id of tabId === undefined ? [...on.keys()] : [tabId]) {
    const kept = on.get(id)
    if (!kept) continue
    on.delete(id)
    clearTimeout(kept.timer)
    kept.stop()
    kept.bodies.forEach(kept.drop)
  }
}

// Forgets those of a row that leaves the history, and keeps none of what is still to come.
export function dropBodiesOf({ tabId, asked, answer }) {
  for (const body of [asked, answer]) on.get(tabId)?.drop(body)
}

function listen(tabId, rowOf) {
  const kept = { since: Date.now(), bodies: new Set(), bytes: 0, dropped: 0 }
  const keep = (more) => {
    const body = { parts: [], size: 0, ...more }
    kept.bodies.add(body)
    return body
  }
  kept.drop = (body) => {
    if (!kept.bodies.delete(body)) return
    kept.bytes -= body.size
    Object.assign(body, { gone: true, parts: [] })
  }
  // Adds a piece to a body, as far as there is room. Whether more may follow.
  const add = (body, piece) => {
    if (body.gone) return false
    const part = piece.slice(0, MAX_BODY - body.size)
    body.parts.push(part)
    body.size += part.byteLength
    kept.bytes += part.byteLength
    if (part.byteLength < piece.byteLength) body.cut = true
    for (const oldest of kept.bodies) {
      if (kept.bytes <= MAX_KEPT) break
      if (!oldest.size) continue
      kept.drop(oldest)
      kept.dropped++
    }
    return !body.cut && !body.gone
  }
  const onAsked = ({ requestId, requestBody }) => {
    const row = requestBody && rowOf(requestId)
    if (!row || row.asked) return // it has it already if Firefox sends it again, to sign in
    const { formData, raw = [], error } = requestBody
    row.asked = keep({ form: !!formData, why: error, ended: true })
    // Of a form Firefox gives the fields, and of a file in it the name. From 1 MiB on a form
    // comes as a stream, in which it finds none.
    if (formData && !Object.keys(formData).length)
      row.asked.why = 'empty, or over 1 MiB, which Firefox does not show'
    else if (formData) add(row.asked, new TextEncoder().encode(JSON.stringify(formData)).buffer)
    for (const { bytes, file, truncated } of raw) {
      if (file) row.asked.why = 'a file, which Firefox does not show'
      if (truncated) row.asked.cut = true
      if (bytes) add(row.asked, bytes)
    }
  }
  const onHeaders = ({ requestId, method, statusCode, responseHeaders }) => {
    const header = (name) =>
      (responseHeaders ?? [])
        .filter((h) => h.name.toLowerCase() === name)
        .map((h) => h.value)
        .join('\n')
    const type = header('content-type')
    const row = rowOf(requestId)
    if (!row) return
    kept.drop(row.answer) // the one before was for Firefox itself
    const moved = REDIRECTS.includes(statusCode) && header('location')
    if (moved || method === 'HEAD' || [204, 205, 304].includes(statusCode)) return
    if (!TEXT.test(type.split(';')[0].trim())) return
    // If Firefox signs in, what comes back then would pass through a filter that is put here.
    if (SIGN_IN.test(header(ASKS[statusCode]).replace(/"(\\.|[^"\\])*("|$)/g, ''))) {
      row.answer = keep({ why: 'not kept, since Firefox may sign in and get the page another answer' })
      return
    }
    const body = (row.answer = keep({ charset: charsetOf(type) }))
    const filter = browser.webRequest.filterResponseData(requestId)
    // It never starts for a response that becomes a download, which goes past us.
    filter.onstart = () => (body.started = true)
    filter.ondata = ({ data }) => {
      filter.write(data)
      if (!add(body, data)) filter.disconnect()
    }
    filter.onstop = () => {
      body.ended = true
      filter.close()
    }
  }
  const { onBeforeRequest, onHeadersReceived } = browser.webRequest
  const where = { urls: ['<all_urls>'], tabId }
  onBeforeRequest.addListener(onAsked, where, ['requestBody'])
  onHeadersReceived.addListener(onHeaders, { ...where, types: TYPES }, ['blocking', 'responseHeaders'])
  kept.stop = () => {
    onBeforeRequest.removeListener(onAsked)
    onHeadersReceived.removeListener(onHeaders)
  }
  return kept
}

// The charset that a Content-Type names. What a quoted string holds is no parameter.
const charsetOf = (type) =>
  [...type.matchAll(/"(?:\\.|[^"\\])*(?:"|$)|;\s*charset=("[^"]*|[^;,]*)/gi)]
    .find((m) => m[1])?.[1]
    .replace(/^"/, '')

// Its text, or undefined if it is none.
function textOf({ parts, charset, ended, cut }) {
  let decoder
  try {
    decoder = new TextDecoder(charset)
  } catch {
    decoder = new TextDecoder()
  }
  const text = parts.map((part) => decoder.decode(part, { stream: true })).join('')
  const rest = ended && !cut ? decoder.decode() : '' // of a character that isn't all there
  return text.includes('\0') ? undefined : text + rest
}

// A line for each body a row has, cut at max characters. Its text may have more lines.
export function bodyLines({ type, sent, asked, answer, end, error }, max) {
  // none: what to say if it is empty. more: what to add to its size.
  const line = (mark, body, none, more) => {
    if (!body || body.gone || !(body.size || none)) return []
    const name = `  ${mark} ${body.form ? 'form' : 'body'}`
    if (!body.size) return [`${name}: ${none}`]
    const text = textOf(body)
    if (text === undefined) return [`${name}: ${body.size} bytes, not text${more}`]
    const all = `${body.cut ? 'the first ' : ''}${text.length} character${text.length === 1 ? '' : 's'}`
    const size = text.length > max ? `${max} of ${all}, see maxChars` : all
    return [`${name} (${size}${more}): ${text.slice(0, max)}`]
  }
  // What a form sent comes as its fields, put down here as JSON, and all else as its bytes.
  if (asked && !asked.form) asked.charset = charsetOf(/^content-type: (.*)/im.exec(sent)?.[1] ?? '')
  const going = end === undefined
  const broke = answer?.ended && type === 'xmlhttprequest' && /^NS_ERROR_NET_/.test(error)
  return [
    ...line('>', asked, asked?.why ?? 'empty', asked?.why ? `, and ${asked.why}` : ''),
    ...line(
      '<',
      answer,
      answer?.why ??
        (answer?.started &&
          !going &&
          !error &&
          'empty, or kept from the page by its CORS or Content-Encoding headers'),
      going
        ? ', more may come'
        : broke
          ? "; it broke off there, which the page isn't told while bodies are kept"
          : '',
    ),
  ]
}
