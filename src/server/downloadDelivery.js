import { randomBytes } from 'node:crypto'
import { createReadStream, mkdtempSync, rmSync } from 'node:fs'
import { rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'

const PREFIX = '/weread-download'
const TOKEN = /^[A-Za-z0-9_-]{43}$/
const FILE_TTL = 30 * 60 * 1000
const MAX_ACTIVE = 2
const MAX_TICKETS = 12

const SECURITY_HEADERS = {
  'cache-control': 'no-store, private',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'content-security-policy': "default-src 'none'; script-src 'self'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
}

function send(res, status, type, body, head = false) {
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'content-type': type,
    'content-length': Buffer.byteLength(body),
  })
  res.end(head ? undefined : body)
}

function json(res, status, value, head) {
  send(res, status, 'application/json; charset=utf-8', JSON.stringify(value), head)
}

export function downloadContentDisposition(filename) {
  return "attachment; filename*=UTF-8''" + encodeURIComponent(filename).replace(/['()*]/g,
    (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase())
}

function checkedOrigin(value) {
  const url = new URL(value)
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('WEREAD_DOWNLOAD_BASE_URL 必须是单独下载代理的 HTTPS 源地址')
  }
  return url.origin
}

function rangeFor(value, length) {
  if (!value || !length) return null
  const match = /^bytes=(\d*)-(\d*)$/.exec(value)
  if (!match || (!match[1] && !match[2])) return false
  const start = match[1] ? Number(match[1]) : Math.max(0, length - Number(match[2]))
  const end = match[1] && match[2] ? Math.min(length - 1, Number(match[2])) : length - 1
  return start <= end && start < length ? { start, end } : false
}

const PAGE = `<!doctype html>
<html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>微信读书下载</title><h1>微信读书下载</h1>
<p id="status" role="status">正在检查导出状态…</p><p id="note"></p>
<form id="download" method="post" action="${PREFIX}/file" hidden>
<input type="hidden" name="ticket"><button>保存文件</button></form>
<script src="${PREFIX}/app.js" defer></script></html>`

const BROWSER_SCRIPT = `const status = document.getElementById('status')
const note = document.getElementById('note')
const form = document.getElementById('download')
const ticket = location.hash.slice(1)
async function refresh() {
  if (!/^[A-Za-z0-9_-]{43}$/.test(ticket)) {
    status.textContent = '下载凭证缺失。请复制 MCP 返回的完整链接。'
    return
  }
  try {
    const response = await fetch('${PREFIX}/status', { headers: { Authorization: 'Bearer ' + ticket } })
    const result = await response.json()
    if (!response.ok || result.status === 'error') {
      status.textContent = result.error || '无法读取下载状态。'
    } else if (result.status === 'ready') {
      status.textContent = result.filename + '（' + (result.byteLength / 1048576).toFixed(1) + ' MiB）'
      note.textContent = result.note || ''
      form.elements.ticket.value = ticket
      form.hidden = false
    } else {
      status.textContent = result.message || '正在导出…'
      setTimeout(refresh, 2500)
    }
  } catch {
    status.textContent = '连接已中断。请检查下载设备是否在线并重新加载本页。'
  }
}
refresh()`

export function createDownloadDelivery(service, { localOrigin, privateOrigin, ttl = FILE_TTL }) {
  const privateBase = privateOrigin ? checkedOrigin(privateOrigin) : ''
  const jobs = new Map()
  let temporaryDir = ''
  let active = 0

  function remove(ticket) {
    const job = jobs.get(ticket)
    if (!job) return
    clearTimeout(job.timer)
    jobs.delete(ticket)
    if (job.file) void rm(job.file, { force: true }).catch(() => {})
  }

  function publicStatus(job, forTool) {
    const info = {
      status: job.status,
      bookId: job.bookId,
      message: job.message,
      ...job.metadata,
      ...(job.error ? { error: job.error } : {}),
    }
    if (!forTool || job.status === 'error') return info
    const origin = privateBase || localOrigin()
    return {
      ...info,
      jobId: job.ticket,
      downloadUrl: origin + PREFIX + '#' + job.ticket,
      downloadAccess: privateBase ? 'private_https' : 'same_device',
      expiresAt: job.expiresAt,
      deliveryNote: privateBase
        ? '将完整链接提供给用户，在已获授权的私有网络浏览器中打开。'
        : '将完整链接提供给用户，在运行微信读书服务的电脑上用浏览器打开。若聊天无法点击，可复制完整地址。跨设备访问需要配置私有 HTTPS 下载入口。',
    }
  }

  function start(bookId) {
    if (!bookId) throw new Error('需要 bookId')
    if (!service.status().loggedIn) throw new Error('未登录。请先在 App 中扫码登录微信读书。')
    const existing = [...jobs.values()].find((job) => job.status === 'running' && job.bookId === bookId)
    if (existing) return publicStatus(existing, true)
    if (active >= MAX_ACTIVE || jobs.size >= MAX_TICKETS) throw new Error('下载任务繁忙，请稍后再试')
    const ticket = randomBytes(32).toString('base64url')
    const job = { ticket, bookId, status: 'running', message: '正在准备导出…' }
    jobs.set(ticket, job)
    active++
    void (async () => {
      try {
        const exported = await service.downloadBook(bookId, {
          save: true,
          onProgress(progress) {
            if (progress.stage !== 'done') job.message = progress.message
          },
        })
        if (!jobs.has(ticket)) return
        if (!temporaryDir) {
          temporaryDir = mkdtempSync(join(tmpdir(), 'weread-delivery-'))
          process.once('exit', () => rmSync(temporaryDir, { recursive: true, force: true }))
        }
        const file = join(temporaryDir, ticket)
        try {
          await writeFile(file, exported.buffer, { flag: 'wx', mode: 0o600 })
        } catch (error) {
          await rm(file, { force: true }).catch(() => {})
          throw error
        }
        if (!jobs.has(ticket)) {
          await rm(file, { force: true })
          return
        }
        job.file = file
        job.mimeType = exported.mimeType
        const { filename, title, author, shelfFormat, format, savedPath, downloadsDir, byteLength, chapterCount, imageCount, note } = exported
        job.metadata = { filename, title, author, shelfFormat, exportedFormat: format, savedPath, downloadsDir, byteLength, chapterCount, imageCount, note }
        job.status = 'ready'
        job.message = '导出完成，可下载'
      } catch (error) {
        job.status = 'error'
        job.error = error.message
        job.message = '导出失败'
      } finally {
        active--
        if (jobs.has(ticket)) {
          job.expiresAt = new Date(Date.now() + ttl).toISOString()
          job.timer = setTimeout(() => remove(ticket), ttl)
          job.timer.unref()
        }
      }
    })()
    return publicStatus(job, true)
  }

  function find(ticket) {
    if (!TOKEN.test(ticket || '')) return undefined
    const job = jobs.get(ticket)
    if (job?.expiresAt && Date.parse(job.expiresAt) <= Date.now()) {
      remove(ticket)
      return undefined
    }
    return job
  }

  function status(ticket) {
    const job = find(ticket)
    if (!job) throw new Error('下载凭证无效、已过期，或服务已重启。请重新导出。')
    if (job.status === 'error') throw new Error(job.error)
    return publicStatus(job, true)
  }

  async function serve(req, res, path) {
    const method = req.method
    const head = method === 'HEAD'
    if (path === PREFIX && (method === 'GET' || head)) {
      return send(res, 200, 'text/html; charset=utf-8', PAGE, head)
    }
    if (path === PREFIX + '/app.js' && (method === 'GET' || head)) {
      return send(res, 200, 'text/javascript; charset=utf-8', BROWSER_SCRIPT, head)
    }
    const file = path === PREFIX + '/file'
    const isStatus = path === PREFIX + '/status'
    if ((!file && !isStatus) || (!head && method !== 'GET' && !(file && method === 'POST'))) {
      return json(res, 404, { error: '下载入口不存在' }, head)
    }
    let ticket = /^Bearer ([A-Za-z0-9_-]+)$/i.exec(req.headers.authorization || '')?.[1]
    if (method === 'POST') {
      if (!String(req.headers['content-type']).startsWith('application/x-www-form-urlencoded') ||
          req.headers['sec-fetch-site'] === 'cross-site') {
        return json(res, 400, { error: '下载请求无效' })
      }
      let body = ''
      for await (const chunk of req) {
        body += chunk.toString()
        if (body.length > 128) return json(res, 413, { error: '下载请求过长' })
      }
      ticket = new URLSearchParams(body).get('ticket')
    }
    const job = find(ticket)
    if (!job) return json(res, 404, { error: '下载凭证无效、已过期，或服务已重启。' }, head)
    if (isStatus) {
      const { savedPath, downloadsDir, ...safeStatus } = publicStatus(job, false)
      return json(res, 200, safeStatus, head)
    }
    if (job.status !== 'ready') {
      return json(res, job.status === 'error' ? 422 : 409, { error: job.error || job.message }, head)
    }
    const { byteLength, filename } = job.metadata
    const range = method === 'POST' ? null : rangeFor(req.headers.range, byteLength)
    if (range === false) {
      res.writeHead(416, { ...SECURITY_HEADERS, 'content-range': 'bytes */' + byteLength })
      return res.end()
    }
    const stream = head ? null : createReadStream(job.file, range || {})
    if (stream) {
      try {
        await new Promise((resolve, reject) => {
          stream.once('open', resolve)
          stream.once('error', reject)
        })
      } catch {
        return json(res, 404, { error: '下载文件已过期。' })
      }
    }
    res.writeHead(range ? 206 : 200, {
      ...SECURITY_HEADERS,
      'content-type': job.mimeType,
      'content-length': range ? range.end - range.start + 1 : byteLength,
      'content-disposition': downloadContentDisposition(filename),
      'accept-ranges': 'bytes',
      ...(range ? { 'content-range': `bytes ${range.start}-${range.end}/${byteLength}` } : {}),
    })
    if (head) return res.end()
    await pipeline(stream, res).catch(() => {
      // Interrupted transfers can be retried while the ticket is valid.
    })
  }

  return {
    start,
    status,
    serve,
    matches: (path) => path === PREFIX || path.startsWith(PREFIX + '/'),
    revoke: () => { for (const ticket of jobs.keys()) remove(ticket) },
  }
}
