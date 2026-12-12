import { join } from 'node:path'
import { StringDecoder } from 'node:string_decoder'

export function socketPath() {
  return (
    process.env.AGENT_BRIDGE_SOCKET ||
    join(process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid()}`, 'agent-bridge.sock')
  )
}

// Scan each chunk once, even when a single JSON line spans many megabytes.
export function lines(onLine) {
  const decoder = new StringDecoder('utf8')
  let parts = []
  return (chunk) => {
    const text = decoder.write(chunk)
    let start = 0
    for (let end; (end = text.indexOf('\n', start)) !== -1; start = end + 1) {
      parts.push(text.slice(start, end))
      const line = parts.join('')
      parts = []
      if (line.trim()) onLine(line)
    }
    if (start < text.length) parts.push(text.slice(start))
  }
}

export function encodeNative(obj) {
  const body = Buffer.from(JSON.stringify(obj))
  const header = Buffer.alloc(4)
  header.writeUInt32LE(body.length)
  return Buffer.concat([header, body])
}

// A header or body may straddle chunks. Accumulate only bytes received.
export function createNativeDecoder(
  onMessage,
  onBadJSON = (error) => {
    throw error
  },
) {
  const header = Buffer.alloc(4)
  let have = 0
  let remaining = 0
  let parts = []
  return (chunk) => {
    let offset = 0
    while (offset < chunk.length) {
      if (have < 4) {
        const copied = chunk.copy(header, have, offset)
        offset += copied
        have += copied
        if (have < 4) return
        remaining = header.readUInt32LE()
      }
      const size = Math.min(remaining, chunk.length - offset)
      parts.push(chunk.subarray(offset, offset + size))
      remaining -= size
      offset += size
      if (remaining) return
      const bytes = parts.length === 1 ? parts[0] : Buffer.concat(parts)
      have = 0
      parts = []
      let message
      try {
        message = JSON.parse(bytes.toString('utf8'))
      } catch (error) {
        onBadJSON(error)
        continue
      }
      onMessage(message)
    }
  }
}
