// What a screenshot really is, from its bytes: a PNG's or JPEG's size, and a
// PNG's pixels.
import zlib from 'node:zlib'

// { type, w, h } of a base64 PNG or JPEG, or null.
export function imageSize(b64) {
  const b = Buffer.from(b64, 'base64')
  if (b.readUInt32BE(0) === 0x89504e47) return { type: 'png', w: b.readUInt32BE(16), h: b.readUInt32BE(20) }
  if (b[0] !== 0xff || b[1] !== 0xd8) return null
  for (let i = 2; i + 9 < b.length; i += 2 + b.readUInt16BE(i + 2)) {
    if (b[i + 1] >= 0xc0 && b[i + 1] <= 0xc2)
      return { type: 'jpeg', w: b.readUInt16BE(i + 7), h: b.readUInt16BE(i + 5) }
  }
  return null
}

// An 8-bit RGB or RGBA PNG (what Firefox makes): { w, h, at(x, y) -> [r, g, b] }.
export function decodePng(b64) {
  const buf = Buffer.from(b64, 'base64')
  const w = buf.readUInt32BE(16)
  const h = buf.readUInt32BE(20)
  const bpp = buf[25] === 6 ? 4 : 3
  const idat = []
  for (let i = 8; i < buf.length; i += 12 + buf.readUInt32BE(i)) {
    if (buf.toString('latin1', i + 4, i + 8) === 'IDAT')
      idat.push(buf.subarray(i + 8, i + 8 + buf.readUInt32BE(i)))
  }
  const raw = zlib.inflateSync(Buffer.concat(idat))
  const stride = w * bpp
  const px = Buffer.alloc(h * stride)
  for (let y = 0; y < h; y++) {
    const filter = raw[y * (stride + 1)]
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? px[y * stride + x - bpp] : 0
      const b = y ? px[(y - 1) * stride + x] : 0
      const c = x >= bpp && y ? px[(y - 1) * stride + x - bpp] : 0
      const p = a + b - c
      const paeth =
        Math.abs(p - a) <= Math.abs(p - b) && Math.abs(p - a) <= Math.abs(p - c)
          ? a
          : Math.abs(p - b) <= Math.abs(p - c)
            ? b
            : c
      px[y * stride + x] = raw[y * (stride + 1) + 1 + x] + [0, a, b, (a + b) >> 1, paeth][filter]
    }
  }
  return { w, h, at: (x, y) => [...px.subarray(y * stride + x * bpp, y * stride + x * bpp + 3)] }
}
