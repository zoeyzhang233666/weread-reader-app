/**
 * Rebuild a shelf book into a downloadable file.
 *
 * Weread does NOT expose the original uploaded binary. We reconstruct:
 *  - format=txt  → UTF-8 .txt (chapter texts)
 *  - format=epub / pdf → EPUB3 (.epub) from decrypted chapter XHTML + images
 *    (PDF on shelf is also served as HTML shards; true original PDF bytes are unavailable)
 */
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { promisify } from 'node:util'
import { join } from 'node:path'
import { dataDir } from '../store.js'
import { buildEpub } from './epubBook.js'
import { inspectXml, parseChapter, renderChapter } from './epubMarkup.js'
import * as weread from './client.js'

function safeFileBase(title, bookId) {
  const raw = String(title || bookId || 'book')
    .toWellFormed()
    .replace(/[\\/:*?"<>|\x00-\x1f]+/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/, '')
  const base = Array.from(raw).slice(0, 60).join('') || 'book'
  return /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(base) ? '_' + base : base
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export function wrapChapterXhtml({ title, bodyHtml, style = '' }) {
  const xhtml = renderChapter(parseChapter(bodyHtml, style), title)
  inspectXml(xhtml, title)
  return xhtml
}

async function exportTxt(cookie, { bookId, info, chapters, onProgress }) {
  const parts = []
  parts.push(`${info.title || bookId}`)
  if (info.author) parts.push(`作者：${info.author}`)
  parts.push('')
  let done = 0
  const total = chapters.length
  for (const ch of chapters) {
    const content = await weread.getChapterContent(cookie, bookId, ch.chapterUid)
    parts.push(`\n\n# ${ch.title || `章节 ${ch.chapterUid}`}\n`)
    parts.push(content.text || '')
    done += 1
    onProgress?.({
      stage: 'chapters',
      done,
      total,
      title: ch.title,
      percent: Math.min(95, Math.round((done / Math.max(total, 1)) * 95)),
      message: `正在导出章节 ${done}/${total}`,
    })
    await sleep(40)
  }
  onProgress?.({ stage: 'packing', done: total, total, percent: 98, message: '正在打包 TXT…' })
  const buffer = Buffer.from(parts.join('\n'), 'utf8')
  return {
    format: 'txt',
    extension: 'txt',
    mimeType: 'text/plain; charset=utf-8',
    buffer,
    chapterCount: chapters.length,
    note: '由章节正文重建的 TXT（非平台原始上传文件字节）。',
  }
}

async function verifyWithEpubCheck(buffer) {
  const executable = process.env.WEREAD_EPUBCHECK?.trim()
  if (!executable) return
  const dir = await mkdtemp(join(tmpdir(), 'weread-epubcheck-'))
  const file = join(dir, 'book.epub')
  try {
    await writeFile(file, buffer, { mode: 0o600 })
    await promisify(execFile)(executable, [file], { timeout: 180_000, maxBuffer: 2 * 1024 * 1024, windowsHide: true })
  } catch (error) {
    const first = String(error.stderr || error.stdout || '').split(/\r?\n/).find((line) => /^(?:ERROR|FATAL)\(/.test(line))
    const detail = first?.replaceAll(file, 'book.epub').slice(0, 350)
    throw new Error('EPUBCheck 校验失败：' + (detail || (error.killed ? '校验超时' : '检查校验程序是否已正确安装')))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

/**
 * Export one book according to shelf format.
 * @returns {Promise<{
 *   bookId: string, title: string, author: string, shelfFormat: string,
 *   format: string, extension: string, mimeType: string, buffer: Buffer,
 *   filename: string, chapterCount: number, imageCount?: number, note: string
 * }>}
 */
export async function exportBookFile(cookie, bookId, { onProgress, maxChapters = Infinity } = {}) {
  const id = String(bookId || '').trim()
  if (!id) throw new Error('需要 bookId')

  onProgress?.({ stage: 'info', done: 0, total: 0, percent: 1, message: '正在读取书籍信息…' })
  const upstreamInfo = await weread.getBookInfo(cookie, id)
  const info = weread.normalizeBookInfo(upstreamInfo)
  onProgress?.({ stage: 'info', done: 0, total: 0, percent: 3, message: '正在获取章节列表…' })
  const chapters = await weread.getChapters(cookie, id)
  if (!chapters.length) throw new Error('该书没有可导出的章节（可能无权限或需 App 阅读）')
  if (chapters.length > maxChapters) {
    throw new Error(`章节过多（${chapters.length}），当前上限 ${maxChapters}`)
  }

  const shelfFormat = String(info.format || '').toLowerCase() || 'txt'
  onProgress?.({
    stage: 'chapters',
    done: 0,
    total: chapters.length,
    percent: 5,
    message: `共 ${chapters.length} 章，开始导出…`,
  })
  let exported
  if (shelfFormat === 'txt') {
    exported = await exportTxt(cookie, { bookId: id, info, chapters, onProgress })
  } else if (shelfFormat === 'epub' || shelfFormat === 'pdf') {
    exported = await buildEpub({
      cookie, bookId: id, info, chapters, onProgress,
      async readChapter(chapter, position) {
        const content = await weread.getChapterContent(cookie, id, chapter.chapterUid, {
          bookInfo: upstreamInfo,
          verifyShards: true,
          onShardRetry({ shard, attempt, attempts, delay }) {
            onProgress?.({
              stage: 'chapters',
              title: chapter.title,
              message: `第 ${position}/${chapters.length} 章的分片 ${shard} 暂不可用，${Math.ceil(delay / 1000)} 秒后进行第 ${attempt}/${attempts} 次尝试…`,
            })
          },
        })
        await sleep(40)
        return content
      },
    })
    if (process.env.WEREAD_EPUBCHECK?.trim()) {
      onProgress?.({ stage: 'validating', percent: 99, message: '正在运行 EPUBCheck…' })
      await verifyWithEpubCheck(exported.buffer)
    }
    exported.format = exported.extension = 'epub'
    exported.mimeType = 'application/epub+zip'
    const source = shelfFormat === 'pdf' ? '上游只提供章节 HTML，由内容重建 EPUB3。' : '由上游章节及插图重建 EPUB3。'
    exported.note = [source, ...exported.warnings].join(' ')
  } else {
    throw new Error(`暂不支持导出格式：${shelfFormat || '(unknown)'}`)
  }

  const filename = `${safeFileBase(info.title, id)}.${exported.extension}`
  onProgress?.({
    stage: 'done',
    done: chapters.length,
    total: chapters.length,
    percent: 100,
    message: '导出完成',
    filename,
  })
  return {
    bookId: id,
    title: info.title || id,
    author: info.author || '',
    shelfFormat,
    format: exported.format,
    extension: exported.extension,
    mimeType: exported.mimeType,
    buffer: exported.buffer,
    filename,
    chapterCount: exported.chapterCount,
    imageCount: exported.imageCount || 0,
    note: exported.note,
    warnings: exported.warnings || [],
    byteLength: exported.buffer.length,
  }
}

export function saveExportToDownloads(exported) {
  const dir = join(dataDir(), 'downloads')
  mkdirSync(dir, { recursive: true })
  const path = join(dir, exported.filename)
  const temporary = join(dir, `.export-${randomUUID()}.tmp`)
  try {
    writeFileSync(temporary, exported.buffer, { mode: 0o600, flag: 'wx' })
    renameSync(temporary, path)
  } finally {
    rmSync(temporary, { force: true })
  }
  return { path, dir }
}
