// Loopback only. Compare actual requests with the outcome reported by Zen.
import { existsSync, readFileSync } from 'node:fs'
import { once } from 'node:events'
import { createServer } from 'node:http'

export async function startSite() {
  const hits = []
  const server = createServer((req, res) => {
    const { pathname, searchParams } = new URL(req.url, 'http://localhost')
    hits.push(req.url)
    res.setHeader('cache-control', 'no-store')
    const file = /^\/pages\/([\w-]+\.html)$/.exec(pathname)?.[1]
    if (file) {
      const path = new URL('./pages/' + file, import.meta.url)
      if (existsSync(path)) {
        if (searchParams.has('cache')) res.removeHeader('cache-control')
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        return res.end(
          readFileSync(path, 'utf8')
            .replaceAll('{{SAME}}', base)
            .replaceAll('{{CROSS}}', base.replace('127.0.0.1', 'localhost'))
            .replaceAll('{{BUSY}}', base.replace('127.0.0.1', 'busy.test')),
        )
      }
    }
    function page() {
      const title = (searchParams.get('title') || 'Fixture').replaceAll('<', '&lt;')
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      const heading = searchParams.get('h')?.replaceAll('<', '&lt;') || title
      res.end(`<!doctype html><title>${title}</title><h1 id="here">${heading}</h1>`)
    }
    switch (pathname) {
      case '/doc.pdf': {
        const pdf =
          '%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj 2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj 3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>endobj 4 0 obj<</Length 39>>stream\nBT /F1 18 Tf 20 100 Td (PDF TEXT) Tj ET\nendstream endobj 5 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF'
        res.writeHead(200, { 'content-type': 'application/pdf', 'cache-control': 'no-store' })
        return res.end(pdf)
      }
      case '/page':
        return page()
      case '/slow': {
        const timer = setTimeout(page, Number(searchParams.get('ms')))
        res.on('close', () => clearTimeout(timer))
        return
      }
      case '/redirect':
        res.writeHead(302, { location: searchParams.get('to') })
        return res.end()
      case '/download':
        res.writeHead(200, {
          'content-type': 'application/octet-stream',
          'content-disposition': 'attachment; filename=file.bin',
        })
        return res.end('file')
      case '/nothing':
        res.writeHead(204)
        return res.end()
      default:
        res.writeHead(404)
        res.end()
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const base = `http://127.0.0.1:${server.address().port}`
  return {
    hits,
    url: (path) => base + path,
    close() {
      server.close()
      server.closeAllConnections()
    },
  }
}
