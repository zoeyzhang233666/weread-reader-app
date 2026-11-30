import { createServer } from 'node:http'
import { readFileSync, writeFileSync, renameSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { resolve, dirname } from 'node:path'

const web = resolve(dirname(fileURLToPath(import.meta.url)), 'web')
const csp = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'"
export function createReaderServer(service, token) {
  const prefix = '/' + token + '/'
  return createServer(async (req, res) => {
    const send = (code, body, type = 'application/json; charset=utf-8') => {
      res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store', 'content-security-policy': csp, 'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff' })
      res.end(type.startsWith('application/json') ? JSON.stringify(body) : body)
    }
    try {
      const url = new URL(req.url, 'http://127.0.0.1')
      if (!url.pathname.startsWith(prefix)) return send(404, { error: 'Not found' })
      const path = url.pathname.slice(prefix.length), q = url.searchParams
      if (req.headers.origin && req.headers.origin !== 'http://127.0.0.1:' + req.socket.localPort) return send(403, {error:'Forbidden'})
      if (req.method === 'GET') {
        const assets = { '': ['index.html','text/html; charset=utf-8'], 'reader.js': ['reader.js','text/javascript; charset=utf-8'], 'reader.css': ['reader.css','text/css; charset=utf-8'] }
        if (Object.hasOwn(assets,path)) {
          const [file,type] = assets[path]; return send(200, readFileSync(resolve(web,file)),type)
        }
        if (path === 'api/status') return send(200, service.status())
        if (path === 'api/shelf') return send(200, await service.shelf({ patient: true }))
        if (path === 'api/chapters') return send(200, await service.chapters(q.get('bookId')))
        if (path === 'api/chapter') return send(200, await service.chapterRich(q.get('bookId'), q.get('chapterUid'), {includeBlocks:true}))
        if (path === 'api/image') {
          const result = await service.proxyChapterImage(q.get('src'))
          if (!result.ok) return send(result.status || 502,{error:'图片读取失败'})
          if (!/^image\/(png|jpeg|gif|webp|bmp|avif)$/i.test(result.mimeType)) return send(415,{error:'不支持的图片类型'})
          return send(200,result.buffer,result.mimeType)
        }
      }
      if (req.method === 'POST') {
        let raw = ''
        for await (const chunk of req) { raw += chunk; if (raw.length > 16384) return send(413,{error:'请求过大'}) }
        const body = raw ? JSON.parse(raw) : {}
        if (path === 'api/auth/start') return send(200, await service.startQr())
        if (path === 'api/auth/wait') return send(200, await service.waitQr(body))
        if (path === 'api/auth/logout') return send(200, await service.logout())
      }
      return send(404,{error:'Not found'})
    } catch (error) { return send(500,{error:String(error?.message || error)}) }
  })
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [, , token, ready] = process.argv
  if (!/^[a-f0-9]{64}$/.test(token || '') || !ready) throw new Error('Missing private launch configuration')
  const {createService} = await import('../src/service.js')
  const server = createReaderServer(createService(),token)
  server.listen(0,'127.0.0.1',() => {
    writeFileSync(ready+'.tmp',JSON.stringify({port:server.address().port}),{mode:0o600})
    renameSync(ready+'.tmp',ready)
  })
}
