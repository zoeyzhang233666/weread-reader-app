import { calcHash, currentTime, sign } from './sign.js'
import { chk, dH, dS, dT } from './decrypt.js'
import { mergeCookieHeader, parseCookieHeader } from './cookie.js'
import { stripHtml } from '../chapterHtml.js'

const BASE = 'https://weread.qq.com'
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36'
const PS = 'a2b325707a19e580g0186a2'
const PC = '430321207a19e581g013ab0'
const SHARD_RETRY_DELAYS = [250, 500, 1000, 4000, 12_000, 30_000]
const RETRYABLE_SHARD_STATUS = new Set([408, 429, 500, 502, 503, 504])
const EMPTY_CHECKSUM = 'd41d8cd98f00b204e9800998ecf8427e'
const SHELF_SYNC_PARAMS = { synckey: 0, teenmode: 0, album: 1, onlyBookid: 0 }

function headers(cookie, extra = {}) {
  return {
    Cookie: cookie,
    'User-Agent': UA,
    Referer: 'https://weread.qq.com/',
    Origin: 'https://weread.qq.com',
    ...extra,
  }
}

function setCookiesOf(res) {
  return typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : []
}

async function getJson(cookie, path, params = {}) {
  const url = new URL(path, BASE)
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null) url.searchParams.set(key, String(value))
  }
  const res = await fetch(url, { headers: headers(cookie) })
  const data = await res.json().catch(() => ({}))
  return { status: res.status, data, setCookies: setCookiesOf(res) }
}

export function userVidFromCookie(cookie) {
  return String(parseCookieHeader(cookie).get('wr_vid') || '').trim()
}

export function assertWereadUser(status, data) {
  if (unauthorized(status, data)) {
    throw new Error('登录已过期，请重新扫码登录。')
  }
  if (status >= 400) throw new Error(`Weread HTTP ${status}`)
  const code = data?.errCode ?? data?.errcode
  if (code != null && code !== 0) {
    throw new Error(data?.errMsg || data?.errmsg || `Weread user error ${code}`)
  }
  if (data?.name == null && data?.userVid == null) {
    throw new Error('微信读书用户信息不完整，请重新扫码登录。')
  }
  return data
}

export function shouldRetryEmptyShelf(shelf) {
  const count = Number(shelf?.bookCount)
  return Array.isArray(shelf?.books) && shelf.books.length === 0 && Number.isFinite(count) && count > 0
}

/** User-imported books (TXT/EPUB/PDF) use CB_/UP_ ids; store books are usually numeric. */
export function isImportedBook(book = {}) {
  const id = String(book?.bookId || '')
  return id.startsWith('CB_') || id.startsWith('UP_') || Boolean(book?.isImport)
}

export function normalizeShelfGroups(data = {}) {
  const archives = Array.isArray(data.archive) ? data.archive : []
  return archives.map((raw, index) => {
    const name = String(raw?.name ?? raw?.title ?? '').trim() || `分组${index + 1}`
    const archiveId = raw?.archiveId ?? raw?.id ?? raw?.archive_id
    const groupId = archiveId != null && archiveId !== ''
      ? String(archiveId)
      : `name:${name}`
    const bookIds = (Array.isArray(raw?.bookIds) ? raw.bookIds : [])
      .map((id) => String(id))
      .filter(Boolean)
    const albumIds = (
      Array.isArray(raw?.albumIds)
        ? raw.albumIds
        : Array.isArray(raw?.lectureBookIds)
          ? raw.lectureBookIds
          : []
    ).map((id) => String(id)).filter(Boolean)
    return {
      groupId,
      archiveId: archiveId != null && archiveId !== '' ? String(archiveId) : null,
      name,
      bookCount: bookIds.length,
      albumCount: albumIds.length,
      bookIds,
      albumIds,
      updateTime: Number(raw?.updateTime || 0) || 0,
    }
  })
}

function buildBookGroupIndex(groups) {
  /** @type {Map<string, Array<{ groupId: string, name: string }>>} */
  const byBookId = new Map()
  for (const group of groups) {
    for (const bookId of group.bookIds) {
      const list = byBookId.get(bookId) || []
      list.push({ groupId: group.groupId, name: group.name })
      byBookId.set(bookId, list)
    }
  }
  return byBookId
}

export function normalizeShelfData(data = {}) {
  const progress = {}
  for (const row of data.bookProgress ?? []) {
    if (!row?.bookId) continue
    progress[row.bookId] = {
      bookId: row.bookId,
      chapterUid: row.chapterUid,
      chapterIdx: row.chapterIdx,
      progress: row.progress,
      finished: row.finished,
      updateTime: row.updateTime,
    }
  }
  const groups = normalizeShelfGroups(data)
  const groupIndex = buildBookGroupIndex(groups)
  const books = (Array.isArray(data.books) ? data.books : []).map((book) => {
    const bookId = book.bookId
    const prog = progress[bookId]
    const membership = groupIndex.get(String(bookId)) || []
    const format = book.format ?? book.book?.format ?? ''
    const imported = String(bookId || '').startsWith('CB_')
      || String(bookId || '').startsWith('UP_')
    return {
      bookId,
      title: book.title ?? book.book?.title ?? 'Untitled',
      author: book.author ?? book.book?.author ?? '',
      cover: book.cover ?? book.book?.cover ?? '',
      progress: book.progress ?? prog?.progress,
      finished: book.finished ?? book.finishReading ?? prog?.finished,
      format,
      isImport: imported,
      source: imported ? 'import' : 'store',
      groups: membership,
      groupIds: membership.map((g) => g.groupId),
      groupNames: membership.map((g) => g.name),
      readUpdateTime: Number(book.readUpdateTime || prog?.updateTime || 0) || 0,
    }
  })
  books.sort((a, b) => (b.readUpdateTime || 0) - (a.readUpdateTime || 0))
  return {
    books,
    groups,
    progress,
    bookCount: Number(data.bookCount) || books.length,
  }
}

export function findShelfGroup(groups, { groupId, name } = {}) {
  const list = Array.isArray(groups) ? groups : []
  const id = String(groupId || '').trim()
  const n = String(name || '').trim()
  if (id) {
    const byId = list.find((g) => g.groupId === id || g.archiveId === id)
    if (byId) return byId
  }
  if (n) {
    const exact = list.find((g) => g.name === n)
    if (exact) return exact
    const lower = n.toLowerCase()
    const loose = list.find((g) => String(g.name).toLowerCase() === lower)
    if (loose) return loose
  }
  return null
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function postJson(cookie, path, body) {
  const res = await fetch(new URL(path, BASE), {
    method: 'POST',
    headers: headers(cookie, { 'Content-Type': 'application/json' }),
    body: JSON.stringify(body),
  })
  const data = await res.json().catch(() => ({}))
  return { status: res.status, data }
}

async function postText(cookie, path, body, signal) {
  const res = await fetch(new URL(path, BASE), {
    method: 'POST',
    headers: headers(cookie, { 'Content-Type': 'application/json' }),
    body: JSON.stringify(body),
    signal,
  })
  const raw = await res.text()
  return { status: res.status, raw, retryAfter: res.headers.get('retry-after') }
}

function unauthorized(status, data) {
  if (status === 401 || status === 403) return true
  const code = data?.errCode ?? data?.errcode
  return code === -2012 || code === -2010 || code === -2013 || code === -12013
}

export async function getUser(cookie) {
  const vid = userVidFromCookie(cookie)
  if (!vid) throw new Error('登录已过期，请重新扫码登录。')
  const { status, data, setCookies } = await getJson(cookie, '/web/user', { userVid: vid })
  const user = assertWereadUser(status, data)
  let nextCookie = cookie
  if (setCookies.length) nextCookie = mergeCookieHeader(nextCookie, setCookies)
  if (user.name && !parseCookieHeader(nextCookie).get('wr_name')) {
    nextCookie = mergeCookieHeader(nextCookie, [`wr_name=${encodeURIComponent(String(user.name))}`])
  }
  return { user, cookie: nextCookie, changed: nextCookie !== cookie }
}

export async function getShelf(cookie, { retries = 3, patientEmpty = false } = {}) {
  let attempt = 0
  for (;;) {
    const { status, data } = await getJson(cookie, '/web/shelf/sync', SHELF_SYNC_PARAMS)
    if (unauthorized(status, data)) throw new Error('登录已过期，请重新扫码登录。')
    if (status >= 400) throw new Error(`Weread HTTP ${status}`)
    const shelf = normalizeShelfData(data)
    // After QR login, Weread may briefly return zero books/bookCount. Use patientEmpty
    // only on that path so ordinary refreshes stay snappy for truly empty shelves.
    const emptyList = Array.isArray(shelf.books) && shelf.books.length === 0
    const shouldRetry = attempt < retries && (
      shouldRetryEmptyShelf(shelf) || (patientEmpty && emptyList)
    )
    if (!shouldRetry) {
      return {
        books: shelf.books,
        groups: shelf.groups,
        bookCount: shelf.bookCount,
        groupCount: shelf.groups.length,
      }
    }
    attempt += 1
    await sleep(500 * attempt)
  }
}

export async function getChapters(cookie, bookId) {
  const { status, data } = await postJson(cookie, '/web/book/chapterInfos', {
    bookIds: [bookId],
    synckeys: [0],
  })
  if (unauthorized(status, data)) throw new Error('登录已过期，请重新扫码登录。')
  if (status >= 400) throw new Error(`Weread HTTP ${status}`)
  const entry = (data.data ?? []).find(item => String(item.bookId) === String(bookId))
  return (entry?.updated ?? []).map((chapter, index) => ({
    chapterUid: chapter.chapterUid,
    chapterIdx: chapter.chapterIdx ?? index,
    title: chapter.title ?? `Chapter ${index + 1}`,
    level: chapter.level ?? 1,
    files: Array.isArray(chapter.files) ? chapter.files.filter((file) => typeof file === 'string') : [],
  }))
}

async function requestShard(cookie, shard, bookId, chapterUid, st, signal) {
  const payload = {
    b: calcHash(bookId),
    c: calcHash(chapterUid),
    r: Math.pow(Math.floor(10000 * Math.random()), 2),
    st,
    ct: currentTime(),
    ps: PS,
    pc: PC,
  }
  payload.s = sign(payload)
  return postText(cookie, `/web/book/chapter/${shard}`, payload, signal)
}

function retryAfterMs(value) {
  if (!value) return 0
  if (/^\d+$/.test(value)) return Number(value) * 1000
  return Math.max(0, Date.parse(value) - Date.now()) || 0
}

async function fetchShard(cookie, shard, bookId, chapterUid, st, verify = false, onShardRetry) {
  if (!verify) {
    const { status, raw } = await requestShard(cookie, shard, bookId, chapterUid, st)
    return status >= 200 && status < 300 ? chk(raw) : ''
  }

  const optional = shard === 'e_2'
  const label = optional ? '章节样式分片' : `章节正文分片 ${shard}`
  const attempts = SHARD_RETRY_DELAYS.length + 1
  let failure
  for (let attempt = 1; attempt <= attempts; attempt++) {
    let response
    try {
      response = await requestShard(cookie, shard, bookId, chapterUid, st, AbortSignal.timeout(20_000))
    } catch (error) {
      if (!(error instanceof TypeError) && error.name !== 'TimeoutError') throw error
      failure = error.name === 'TimeoutError' ? '请求超时' : '网络连接异常'
    }

    if (response) {
      const { status, raw } = response
      if (unauthorized(status)) throw new Error('登录已过期，请重新扫码登录。')
      if (status < 200 || status >= 300) {
        failure = `HTTP ${status}`
        if (!RETRYABLE_SHARD_STATUS.has(status)) throw new Error(`${label}获取失败（${failure}）`)
      } else {
        const empty = !raw || (raw.length === 32 && raw.toLowerCase() === EMPTY_CHECKSUM)
        if (optional && empty) return ''
        let errorResponse
        if (raw.trimStart().startsWith('{')) {
          try { errorResponse = JSON.parse(raw) } catch {}
        }
        if (unauthorized(status, errorResponse)) throw new Error('登录已过期，请重新扫码登录。')
        const content = chk(raw)
        if (!empty && !errorResponse && content && raw.length > 32) return content
        const code = errorResponse?.errCode ?? errorResponse?.errcode
        failure = Number.isInteger(code) ? `微信读书返回错误 ${code}` : empty ? '返回为空' : '校验失败'
      }
    }

    if (attempt < attempts) {
      const delay = Math.max(SHARD_RETRY_DELAYS[attempt - 1], retryAfterMs(response?.retryAfter))
      if (delay > 120_000) throw new Error(`${label}暂不可用（${failure}），请稍后重试`)
      if (delay >= 4000) onShardRetry?.({ shard, attempt: attempt + 1, attempts, delay })
      await sleep(delay)
    }
  }
  const reason = failure === '校验失败' ? failure : `获取失败（${failure}）`
  throw new Error(`${label}${reason}，已尝试 ${attempts} 次`)
}

export async function getBookInfo(cookie, bookId) {
  const { status, data } = await getJson(cookie, '/web/book/info', { bookId })
  if (unauthorized(status, data)) throw new Error('登录已过期，请重新扫码登录。')
  if (status >= 400) throw new Error(`Weread HTTP ${status}`)
  const biz = data?.errCode ?? data?.errcode
  if (biz === -2012 || biz === -2010 || biz === -2013 || biz === -12013) {
    throw new Error('登录已过期，请重新扫码登录。')
  }
  if (biz != null && biz !== 0 && !data?.title && !data?.format) {
    throw new Error(data?.errMsg || data?.errmsg || `Weread book info error ${biz}`)
  }
  return data || {}
}

export function normalizeBookInfo(data = {}, { chapterCount } = {}) {
  return {
    bookId: data.bookId,
    title: data.title || '',
    author: data.author || '',
    publisher: data.publisher || '',
    isbn: data.isbn || data.isbn13 || '',
    publishTime: data.publishTime || '',
    category: data.category || '',
    format: data.format || '',
    intro: data.intro || '',
    cover: data.cover || '',
    totalWords: Number(data.totalWords) || 0,
    price: data.price,
    chapterCount: chapterCount ?? data.chapterTotal ?? data.totalChapterCount ?? data.chapterSize ?? null,
    lastChapterIdx: data.lastChapterIdx ?? null,
    maxFreeChapter: data.maxFreeChapter ?? null,
  }
}

export async function getChapterContent(cookie, bookId, chapterUid, { bookInfo, verifyShards, onShardRetry } = {}) {
  const info = bookInfo || await getBookInfo(cookie, bookId)
  const format = info.format || ''
  if (!format) {
    throw new Error('Could not read book format. The chapter may be paid, restricted, or the login is weak.')
  }

  const uid = Number(chapterUid)
  if (format === 'epub' || format === 'pdf') {
    const [r0, r1, r2, r3] = await Promise.all([
      fetchShard(cookie, 'e_0', bookId, uid, 0, verifyShards, onShardRetry),
      fetchShard(cookie, 'e_1', bookId, uid, 0, verifyShards, onShardRetry),
      fetchShard(cookie, 'e_2', bookId, uid, 1, verifyShards, onShardRetry),
      fetchShard(cookie, 'e_3', bookId, uid, 0, verifyShards, onShardRetry),
    ])
    if (!(r0 && r1 && r3)) {
      throw new Error('Chapter shards failed checksum. Try re-login, or the chapter may be paid/trial-only.')
    }
    const html = dH(r0 + r1 + r3)
    return { format, text: stripHtml(html), html, style: r2 ? dS(r2) : '', bookInfo: info }
  }

  if (format === 'txt') {
    const [t0, t1] = await Promise.all([
      fetchShard(cookie, 't_0', bookId, uid, 0),
      fetchShard(cookie, 't_1', bookId, uid, 1),
    ])
    if (!(t0 && t1)) {
      throw new Error('Chapter shards failed checksum. Try re-login, or the chapter may be paid/trial-only.')
    }
    const content = dT(t0 + t1)
    return { format, text: content.trim(), html: '', style: '', bookInfo: info }
  }

  throw new Error(`Unsupported Weread format: ${format}`)
}

export async function reportRead(cookie, { bookId, chapterUid, chapterIdx, rt, pr = 0 }) {
  const payload = {
    appId: 'wereader.dsh',
    b: calcHash(bookId),
    c: calcHash(chapterUid),
    ci: chapterIdx ?? 0,
    co: 0,
    sm: '',
    pr,
    rt: Math.max(1, Math.round(rt || 1)),
    ts: Date.now(),
    rn: Math.floor(Math.random() * 1000),
    ps: PS,
    pc: PC,
    ct: currentTime(),
  }
  payload.s = sign(payload)
  try {
    const { status } = await postJson(cookie, '/web/book/read', payload)
    return status >= 200 && status < 300
  } catch {
    return false
  }
}
