// Loopback only. Compare actual requests with the outcome reported by Zen.
import { once } from 'node:events'
import { createServer } from 'node:http'

export async function startSite() {
  const hits = []
  const server = createServer((req, res) => {
    const { pathname, searchParams } = new URL(req.url, 'http://localhost')
    hits.push(req.url)
    res.setHeader('cache-control', 'no-store')
    function page() {
      const title = (searchParams.get('title') || 'Fixture').replaceAll('<', '&lt;')
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(`<!doctype html><title>${title}</title><h1 id="here">${title}</h1>`)
    }
    switch (pathname) {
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
