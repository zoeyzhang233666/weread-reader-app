import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { createDownloadDelivery } from '../src/server/downloadDelivery.js'

const fixture = new URL('./fixtures/weread-upstream.mjs', import.meta.url)
const serverEntry = new URL('../src/server/index.js', import.meta.url)

async function bind(server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return 'http://127.0.0.1:' + server.address().port
}

async function unusedPort() {
  const server = createServer()
  await bind(server)
  const { port } = server.address()
  await new Promise((resolve) => server.close(resolve))
  return port
}

async function startReader(t) {
  const home = await mkdtemp(join(tmpdir(), 'weread-test-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  await mkdir(join(home, '.weread-reader'))
  await writeFile(join(home, '.weread-reader/session.json'), JSON.stringify({ cookie: 'wr_test=fixture', cookieUpdatedAt: Date.now() }))
  const deliveryPort = await unusedPort()
  const privateOrigin = 'https://weread.example.test'
  const child = spawn(process.execPath, ['--import', fixture.href, fileURLToPath(serverEntry)], {
    env: {
      ...process.env, HOME: home, USERPROFILE: home, WEREAD_HOST: '127.0.0.1',
      WEREAD_PORT: '0', WEREAD_DOWNLOAD_PORT: String(deliveryPort), WEREAD_DOWNLOAD_BASE_URL: privateOrigin, WEREAD_EPUBCHECK: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const exited = once(child, 'exit')
  t.after(async () => {
    child.kill()
    await exited
  })
  let stderr = ''
  child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk })
  let stdout = ''
  let appOrigin = ''
  await Promise.race([
    (async () => {
      child.stdout.setEncoding('utf8')
      for await (const chunk of child.stdout) {
        stdout += chunk
        const match = /\[weread-reader\] UI\s+(http:\/\/127\.0\.0\.1:\d+)/.exec(stdout)
        if (match && stdout.includes('Private download proxy target:')) {
          appOrigin = match[1]
          return
        }
      }
      throw new Error(stderr || 'Server exited')
    })(),
    exited.then(() => { throw new Error(stderr || 'Server exited') }),
  ])
  return { home, appOrigin, privateOrigin, deliveryOrigin: 'http://127.0.0.1:' + deliveryPort }
}

async function rpc(base, name, args, extraHeaders = {}) {
  const response = await fetch(base + '/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...extraHeaders },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  })
  if (!response.ok) return { httpStatus: response.status }
  const { result } = await response.json()
  assert.equal(typeof result.content[0].text, 'string')
  if (result.isError) return { error: result.content[0].text }
  return { ...JSON.parse(result.content[0].text), link: result.content[1] }
}

async function waitFor(check) {
  for (let i = 0; i < 150; i++) {
    const status = await check()
    if (status.status !== 'running') return status
    await delay(35)
  }
  throw new Error('Timed out waiting for export')
}

function bearer(ticket) {
  return { authorization: 'Bearer ' + ticket }
}

async function webExport(appOrigin, bookId) {
  const started = await fetch(appOrigin + '/api/book/export/start', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ bookId }),
  }).then((res) => res.json())
  const path = '?jobId=' + started.jobId
  const result = await waitFor(() => fetch(appOrigin + '/api/book/export/status' + path).then((res) => res.json()))
  return { result, download: () => fetch(appOrigin + '/api/book/export/file' + path) }
}

test('real web and MCP entrypoints use the same validated exporter and isolate private delivery', { timeout: 12_000 }, async (t) => {
  const { appOrigin, deliveryOrigin, privateOrigin, home } = await startReader(t)
  const web = await webExport(appOrigin, 'book-good')
  assert.equal(web.result.status, 'done')
  const response = await web.download()
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('content-type'), 'application/epub+zip')
  const webBytes = Buffer.from(await response.arrayBuffer())
  assert.equal(webBytes.readUInt32LE(0), 0x04034b50)

  const shelf = await rpc(appOrigin, 'weread_list_bookshelf', { keyword: '复合材料' })
  assert.equal(shelf.matchedBookCount, 1)
  const bookId = shelf.books[0].bookId
  const pending = await rpc(appOrigin, 'weread_download_book', { bookId }, { 'mcp-protocol-version': '2025-11-25' })
  const legacy = await rpc(appOrigin, 'weread_download_book', { bookId }, { 'mcp-protocol-version': '2025-03-26' })
  assert.equal(legacy.downloadUrl, pending.downloadUrl)
  assert.equal(legacy.link, undefined)
  assert.equal(pending.status, 'running')
  assert.equal(pending.link.type, 'resource_link')
  assert.equal(pending.link.uri, pending.downloadUrl)
  assert.equal(new URL(pending.downloadUrl).origin, privateOrigin)
  const ready = await waitFor(() => rpc(appOrigin, 'weread_download_status', { jobId: pending.jobId }))
  assert.equal(ready.status, 'ready')
  assert.equal(ready.imageCount, 1)
  assert.equal(ready.chapterCount, 2)
  const diskBytes = await readFile(ready.savedPath)
  assert.equal(diskBytes.readUInt32LE(0), 0x04034b50)
  assert.equal(ready.chapterCount, web.result.chapterCount)
  assert.equal(ready.imageCount, web.result.imageCount)
  const file = deliveryOrigin + '/weread-download/file'
  const headers = bearer(pending.jobId)
  const page = await fetch(deliveryOrigin + '/weread-download')
  assert.equal(page.status, 200)
  assert.equal(page.headers.get('referrer-policy'), 'no-referrer')
  assert.equal((await fetch(file + '?ticket=' + pending.jobId)).status, 404)
  assert.equal((await fetch(file, { headers: bearer('not-a-valid-ticket') })).status, 404)
  assert.equal((await fetch(deliveryOrigin + '/api/status', { headers })).status, 404)
  assert.equal((await fetch(deliveryOrigin + '/mcp', { headers })).status, 404)
  assert.equal((await fetch(deliveryOrigin + '/weread-download/../session.json', { headers })).status, 404)
  const metadata = await fetch(deliveryOrigin + '/weread-download/status', { headers }).then((res) => res.json())
  assert.equal(metadata.filename, '复合材料与测试.epub')
  assert.ok(!metadata.savedPath && !metadata.downloadsDir)
  const attachment = await fetch(file, {
    method: 'POST', body: new URLSearchParams({ ticket: pending.jobId }),
  })
  assert.equal(attachment.status, 200)
  assert.equal(attachment.headers.get('content-disposition'), "attachment; filename*=UTF-8''" + encodeURIComponent(metadata.filename))
  assert.deepEqual(Buffer.from(await attachment.arrayBuffer()), diskBytes)

  const foreignOrigin = await rpc(appOrigin, 'weread_download_book', { bookId: 'book-good' }, { origin: 'https://example.test' })
  assert.equal(foreignOrigin.httpStatus, 403)

  const brokenWeb = await webExport(appOrigin, 'book-bad')
  assert.equal(brokenWeb.result.status, 'error')
  assert.match(brokenWeb.result.error, /missing\.png.*HTTP 404/)
  assert.equal((await brokenWeb.download()).status, 502)
  const brokenMcp = await rpc(appOrigin, 'weread_download_book', { bookId: 'book-bad' })
  const failure = await waitFor(() => rpc(appOrigin, 'weread_download_status', { jobId: brokenMcp.jobId }))
  assert.match(failure.error, /missing\.png.*HTTP 404/)
  assert.equal((await fetch(file, { headers: bearer(brokenMcp.jobId) })).status, 422)
  assert.deepEqual(await readdir(join(home, '.weread-reader/downloads')), ['复合材料与测试.epub'])

  await fetch(appOrigin + '/api/auth/logout', { method: 'POST' })
  assert.equal((await fetch(file, { headers })).status, 404)
})

test('large file is streamed with HEAD, ranges, retries and expiring bearer access', { timeout: 10_000 }, async (t) => {
  const buffer = randomBytes(18 * 1024 * 1024)
  const delivery = createDownloadDelivery({
    status: () => ({ loggedIn: true }),
    downloadBook: async () => ({ buffer, filename: '大文件.epub', mimeType: 'application/epub+zip', byteLength: buffer.length }),
  }, { localOrigin: () => base, ttl: 3000 })
  const server = createServer((req, res) => {
    void delivery.serve(req, res, new URL(req.url, base).pathname)
  })
  const base = await bind(server)
  t.after(() => {
    delivery.revoke()
    server.closeAllConnections()
    return new Promise((resolve) => server.close(resolve))
  })
  const pending = delivery.start('large')
  assert.equal(pending.downloadAccess, 'same_device')
  assert.equal(new URL(pending.downloadUrl).origin, base)
  const ready = await waitFor(() => delivery.status(pending.jobId))
  assert.equal(ready.status, 'ready')
  const path = base + '/weread-download/file'
  const headers = bearer(pending.jobId)
  const head = await fetch(path, { method: 'HEAD', headers })
  assert.equal(head.headers.get('content-length'), String(buffer.length))
  const part = await fetch(path, { headers: { ...headers, range: 'bytes=7-2024' } })
  assert.equal(part.status, 206)
  assert.equal(part.headers.get('content-range'), 'bytes 7-2024/' + buffer.length)
  assert.deepEqual(Buffer.from(await part.arrayBuffer()), buffer.subarray(7, 2025))
  assert.equal((await fetch(path, { headers: { ...headers, range: 'bytes=90000000-' } })).status, 416)
  const full = await fetch(path, { headers })
  assert.equal(full.status, 200)
  assert.deepEqual(Buffer.from(await full.arrayBuffer()), buffer)
  await delay(Math.max(0, Date.parse(ready.expiresAt) - Date.now()) + 30)
  assert.equal((await fetch(path, { headers })).status, 404)
})
