import { setTimeout as sleep } from 'node:timers/promises'
import { SVG, XHTML, attribute, cssReferences, elements, hasStylesheetRules, inspectXml, isStylesheetLink, setAttribute } from './epubMarkup.js'

const LEGACY_IMAGE_MISSING = 'LEGACY_IMAGE_MISSING'
const RELATIVE_ASSET_UNAVAILABLE = 'RELATIVE_ASSET_UNAVAILABLE'
const LEGACY_IMAGE_CDN = 'https://res.weread.qq.com/wrepub/web/'
const LEGACY_STORAGE_HOST = /^wrco-\d+\.[a-z0-9-]+\.gfp\.tencent-cloud\.com$/i
const MAX_ASSET_BYTES = 128 * 1024 * 1024
const CONCURRENCY = 4
const RETRYABLE_STATUS = new Set([408, 429, 500, 502, 503, 504])
const PUBLICATION_CDN = /(?:^|\.)(?:weread\.qq\.com|qqreader\.com)$|^wfqqreader[-\w]*\.(?:image\.myqcloud\.com|gtimg\.com)$|\.image\.myqcloud\.com$/i
const IMAGE_TAGS = new Set(['img', 'image', 'feImage', 'use', 'source', 'track'])
const EMBED_TAGS = new Set(['object', 'embed', 'iframe', 'audio', 'video'])
const BLOCK_TAGS = new Set('address article aside blockquote div figure h1 h2 h3 h4 h5 h6 ol p pre section table ul'.split(' '))
const EMBED_ATTRIBUTES = new Set('id xml:id class style lang xml:lang dir title role aria-label epub:type'.split(' '))

const FORMATS = {
  'image/png': ['images', 'png', (b) => b.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) && b.includes(Buffer.from('IEND'))],
  'image/jpeg': ['images', 'jpg', (b) => b.readUInt16BE(0) === 0xffd8 && b.includes(Buffer.from('ffd9', 'hex'), 2)],
  'image/gif': ['images', 'gif', (b) => /^GIF8[79]a$/.test(b.toString('ascii', 0, 6)) && b.at(-1) === 0x3b],
  'image/webp': ['images', 'webp', (b) => b.length >= 12 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP' && b.readUInt32LE(4) + 8 <= b.length],
  'image/svg+xml': ['images', 'svg', (b) => /^\s*(?:<\?xml[^>]*>\s*)?(?:<!--[\s\S]*?-->\s*)*<svg[\s>]/.test(b.toString('utf8', 0, 8192))],
  'font/woff': ['fonts', 'woff', (b) => b.toString('ascii', 0, 4) === 'wOFF'],
  'font/woff2': ['fonts', 'woff2', (b) => b.toString('ascii', 0, 4) === 'wOF2'],
  'font/otf': ['fonts', 'otf', (b) => b.toString('ascii', 0, 4) === 'OTTO'],
  'font/ttf': ['fonts', 'ttf', (b) => b.readUInt32BE(0) === 0x10000],
}

function approvedUrl(value) {
  try {
    const url = new URL(value)
    if (url.protocol === 'https:' && !url.username && !url.password && !url.port && PUBLICATION_CDN.test(url.hostname)) {
      return url
    }
  } catch {}
  return null
}

function legacyImageUrl(value, bookId) {
  const match = /^\.\.\/images\/([^/?#]+)(#.*)?$/i.exec(value)
  if (!match || !/^(?:\d+|(?:CB|UP)_[\w-]+)$/.test(bookId)) return ''
  try {
    const name = decodeURIComponent(match[1])
    if (/[\x00-\x1f/\\]/.test(name) || !/\.(?:png|jpe?g|gif|webp|svg)$/i.test(name)) return ''
    return LEGACY_IMAGE_CDN + bookId + '/' + encodeURIComponent(name) + (match[2] || '')
  } catch {
    return ''
  }
}

function storageRedirect(url, storage) {
  if (!storage) return null
  try {
    const target = new URL(url)
    if (target.protocol !== 'https:' || target.username || target.password || target.port ||
        !LEGACY_STORAGE_HOST.test(target.hostname)) return null
    if (storage.path) return target.pathname === storage.path ? target : null
    if (!target.pathname.startsWith(storage.directory)) return null
    const name = decodeURIComponent(target.pathname.slice(storage.directory.length))
    const extension = /\.([a-z]+)$/i.exec(name)?.[1].toLowerCase().replace('jpeg', 'jpg')
    if (extension === storage.extension && !/[\/\\\x00-\x1f?#]/.test(name)) return target
  } catch {}
  return null
}

function imageStorageLocation(url) {
  const source = approvedUrl(url)
  if (source?.hostname !== 'res.weread.qq.com') return null
  if (source.pathname.startsWith('/wrepub/web/')) {
    return { path: source.pathname.slice('/wrepub/web'.length) }
  }
  const converted = /^\/wrepub\/((?:CB|UP)_\d+)_[\w-]+\.(png|jpe?g|gif|webp|svg)$/i.exec(source.pathname)
  if (!converted) return null
  return { directory: `/${converted[1]}/`, extension: converted[2].toLowerCase().replace('jpeg', 'jpg') }
}

function sourceLabel(value) {
  if (/^data:/i.test(value)) return '内嵌资源'
  return value.split(/[?#]/, 1)[0].split('/').filter(Boolean).at(-1)?.slice(0, 100) || '未知资源'
}

async function fetchAsset(url, cookie, kind) {
  if (/^data:/i.test(url)) {
    const match = /^data:([^;,]+)(?:;charset=[^;,]+)?(;base64)?,([\s\S]+)$/i.exec(url)
    if (!match) throw new Error('无效的 data URL')
    const input = match[3].replace(/\s/g, '')
    if (match[2] && !/^[A-Za-z0-9+/]+={0,2}$/.test(input)) throw new Error('无效的 Base64 图片或字体')
    return {
      mimeType: match[1].toLowerCase(),
      data: match[2] ? Buffer.from(input, 'base64') : Buffer.from(decodeURIComponent(match[3])),
      url,
    }
  }
  for (let attempt = 0; ; attempt++) {
    try {
      return await fetchRemoteAsset(url, cookie, kind)
    } catch (error) {
      const retryable = error instanceof TypeError || error.name === 'TimeoutError' || RETRYABLE_STATUS.has(error.status)
      if (!retryable || attempt === 2) throw error
      await sleep(250 * 2 ** attempt)
    }
  }
}

async function fetchRemoteAsset(url, cookie, kind) {
  const storage = kind === 'image' ? imageStorageLocation(url) : null
  for (let redirects = 0; redirects <= 4; redirects++) {
    const target = approvedUrl(url) || storageRedirect(url, storage)
    if (!target) throw new Error('资源地址不在微信读书 HTTPS 白名单中')
    const headers = { Referer: 'https://weread.qq.com/' }
    if (cookie && target.hostname === 'weread.qq.com') headers.Cookie = cookie
    const response = await fetch(target, { headers, redirect: 'manual', signal: AbortSignal.timeout(30_000) })
    if (response.status >= 300 && response.status < 400 && response.headers.has('location')) {
      await response.body?.cancel()
      url = new URL(response.headers.get('location'), target).href
      continue
    }
    if (!response.ok || !response.body) {
      await response.body?.cancel()
      const imageMissing = storage && response.status === 404
      const error = new Error(imageMissing ? '微信读书图片服务返回 HTTP 404（原图不存在）' : 'HTTP ' + response.status)
      if (imageMissing) error.code = LEGACY_IMAGE_MISSING
      error.status = response.status
      throw error
    }
    const mimeType = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() || ''
    if (kind === 'css' && mimeType !== 'text/css') {
      await response.body.cancel()
      throw new Error('样式表 MIME 类型无效')
    }
    const chunks = []
    let bytes = 0
    for await (const chunk of response.body) {
      bytes += chunk.length
      if (bytes > MAX_ASSET_BYTES) throw new Error('资源超出 128 MiB')
      chunks.push(chunk)
    }
    return { mimeType, data: Buffer.concat(chunks, bytes), url: target.href }
  }
  throw new Error('资源重定向过多')
}

function validateSvg(data) {
  const { tags } = inspectXml(data.toString('utf8'), 'SVG')
  if (tags[0]?.uri !== SVG || tags[0]?.local !== 'svg') throw new Error('SVG 缺少 SVG 根元素')
  for (const tag of tags) {
    if (['script', 'foreignObject', 'style'].includes(tag.local)) throw new Error('独立 SVG 含有无法离线验证的内容')
    for (const attribute of Object.values(tag.attributes)) {
      if (/^on/i.test(attribute.local) ||
          (['href', 'src'].includes(attribute.local) && !attribute.value.startsWith('#')) ||
          (/url\(/i.test(attribute.value) && cssReferences('x:' + attribute.value, 'declarationList').some((ref) => !ref.value.startsWith('#')))) {
        throw new Error('独立 SVG 含有活动内容或外部资源')
      }
    }
  }
}

function normalizedAsset(file, kind) {
  const data = file.data
  if (!Buffer.isBuffer(data) || data.length < 4 || data.length > MAX_ASSET_BYTES) throw new Error('资源大小无效')
  if (kind === 'css') {
    if (file.mimeType !== 'text/css') throw new Error('样式表 MIME 类型无效')
    return { mimeType: 'text/css', folder: 'styles', extension: 'css' }
  }
  const mimeType = Object.keys(FORMATS).find((type) => type.startsWith(kind + '/') && FORMATS[type][2](data))
  if (!mimeType) throw new Error('资源损坏或不是支持的 EPUB ' + (kind === 'font' ? '字体' : '图片'))
  if (mimeType === 'image/svg+xml') validateSvg(data)
  const [folder, extension] = FORMATS[mimeType]
  return { mimeType, folder, extension }
}

function limitedReader(read) {
  let active = 0
  const waiting = []
  return async (...args) => {
    if (active >= CONCURRENCY) await new Promise((resolve) => waiting.push(resolve))
    else active++
    try {
      return await read(...args)
    } finally {
      const next = waiting.shift()
      if (next) next()
      else active--
    }
  }
}

function isRelative(value) {
  return !/^([a-z][a-z0-9+.-]*:|\/\/)/i.test(value)
}

function webUrl(value, base) {
  if (value.startsWith('//')) return 'https:' + value
  if (/^http:\/\//i.test(value) && approvedUrl(value.replace(/^http:/i, 'https:'))) return value.replace(/^http:/i, 'https:')
  if (base && isRelative(value)) return new URL(value, base).href
  return value
}

export function createResources({ bookId = '', cookie = '', coverUrl = '', readAsset } = {}) {
  const load = limitedReader(readAsset || ((url, kind) => fetchAsset(url, cookie, kind)))
  const pending = new Map()
  const packedStyles = new Map()
  const assets = []
  const warnings = new Set()
  const embeddedImages = new WeakSet()
  let sequence = 0
  let coverPath = ''
  let missingImageCount = 0

  async function localize(value, kind, { base, cover, ancestors = new Set() } = {}) {
    const original = value.trim()
    if (!original) throw new Error('资源地址为空')
    if (original.startsWith('#')) return original
    const legacy = !readAsset && !base && kind === 'image' ? legacyImageUrl(original, bookId) : ''
    const source = legacy || webUrl(original, base)
    let url = source
    let fragment = ''
    if (!/^data:/i.test(source)) {
      const hash = url.indexOf('#')
      if (hash >= 0) {
        fragment = url.slice(hash)
        url = url.slice(0, hash)
      }
    }
    const key = kind + '\0' + url
    if (ancestors.has(key)) throw new Error('样式表循环引用')
    if (!pending.has(key)) {
      const number = ++sequence
      pending.set(key, (async () => {
        try {
          if (!readAsset && isRelative(url)) {
            const error = new Error('上游未提供原书的相对资源')
            error.code = RELATIVE_ASSET_UNAVAILABLE
            throw error
          }
          const file = await load(url, kind)
          const { mimeType, folder, extension } = normalizedAsset(file, kind)
          const href = `${folder}/res_${String(number).padStart(4, '0')}.${extension}`
          const data = kind === 'css'
            ? Buffer.from(await rewriteCss(file.data.toString('utf8'), {
              base: approvedUrl(file.url || url)?.href, ancestors: new Set([...ancestors, key]),
            }))
            : file.data
          assets.push({ href, mimeType, data })
          return href
        } catch (error) {
          throw new Error(`资源「${sourceLabel(original)}」: ${error.message}`, { cause: error })
        }
      })())
    }
    const href = await pending.get(key)
    if (cover && kind === 'image' && !coverPath) coverPath = href
    return '../' + href + fragment
  }

  async function localizeImage(src, cover) {
    try {
      return await localize(src, 'image', { cover })
    } catch (error) {
      const missing = error.cause?.status === 404 || error.cause?.code === RELATIVE_ASSET_UNAVAILABLE
      const fallback = cover && coverUrl && approvedUrl(webUrl(coverUrl))
      if (!missing || !fallback || fallback.href === webUrl(src)) throw error
      try {
        const href = await localize(fallback.href, 'image', { cover: true })
        warnings.add('原封面不可用，已使用微信读书书架封面')
        return href
      } catch (fallbackError) {
        if (fallbackError.cause?.status === 404) throw error
        throw fallbackError
      }
    }
  }

  async function rewriteCss(css, { context, base, ancestors } = {}) {
    const refs = cssReferences(css, context).sort((a, b) => a.start - b.start)
    // Process imports in order so circular imports cannot wait on another pending stylesheet.
    for (const ref of refs) {
      if (ref.kind === 'css') ref.local = await localize(ref.value, ref.kind, { base, ancestors })
    }
    await Promise.all(refs.filter((ref) => ref.kind !== 'css').map(async (ref) => {
      if (ref.value.startsWith('#')) return
      if (ref.optional && !base && isRelative(ref.value) && !readAsset) {
        warnings.add('上游未提供的列表项目符号已改用阅读器默认样式')
        ref.local = 'none'
        return
      }
      try {
        ref.local = await localize(ref.value, ref.kind, { base, ancestors })
      } catch (error) {
        if (ref.background && error.cause?.code === LEGACY_IMAGE_MISSING) {
          warnings.add('微信读书源站的部分 CSS 背景图已失效，已移除失效引用')
          ref.local = 'none'
          return
        }
        if (!ref.optional || base || !isRelative(ref.value)) throw error
        warnings.add('上游未提供的列表项目符号已改用阅读器默认样式')
        ref.local = 'none'
      }
    }))
    let result = ''
    let cursor = 0
    for (const ref of refs) {
      if (!ref.local) continue
      const quoted = JSON.stringify(ref.local)
      const replacement = ref.local === 'none' ? 'none' : (ref.quoted ? quoted : 'url(' + quoted + ')')
      result += css.slice(cursor, ref.start) + replacement
      cursor = ref.end
    }
    return result + css.slice(cursor)
  }

  function markUnavailable(node, label) {
    node.tagName = node.nodeName = 'span'
    node.attrs = node.attrs.filter(({ name }) => EMBED_ATTRIBUTES.has(name))
    node.childNodes = [{ nodeName: '#text', value: '〔无法离线显示：' + label + '〕' }]
    warnings.add('部分嵌入内容无法离线显示，已在原位置标记')
  }

  function normalizeEmbed(node) {
    const tag = node.tagName
    const src = attribute(node, tag === 'object' ? 'data' : 'src').trim()
    const label = attribute(node, 'alt') || attribute(node, 'aria-label') || attribute(node, 'title')
    // Some books wrap footnote links in a sourceless object. Keep the actual
    // children so their anchors, styles and images go through the usual passes.
    const children = node.childNodes.filter((child) =>
      !['param', 'source', 'track', 'script', 'template'].includes(child.tagName))
    const text = children.filter((child) => child.nodeName === '#text').map((child) => child.value).join('').trim()
    const hasElements = children.some((child) => child.tagName)
    const image = (tag === 'object' || tag === 'embed') && src && !src.startsWith('#') &&
      (/^image\//i.test(attribute(node, 'type')) || /^data:image\//i.test(src) || /\.(?:png|jpe?g|gif|webp|svg)(?:[?#]|$)/i.test(src))
    node.attrs = node.attrs.filter(({ name }) => EMBED_ATTRIBUTES.has(name))
    if (image && !hasElements) {
      node.tagName = node.nodeName = 'img'
      node.childNodes = []
      setAttribute(node, 'src', src)
      setAttribute(node, 'alt', text || label)
      embeddedImages.add(node)
      return
    }
    if (hasElements || text) {
      node.tagName = node.nodeName = children.some((child) => BLOCK_TAGS.has(child.tagName)) ? 'div' : 'span'
      node.childNodes = children
      if (src || tag !== 'object') warnings.add('部分嵌入内容已使用原书提供的备用图文')
    } else {
      markUnavailable(node, label || tag)
    }
  }

  async function rewriteNode(node, isCover) {
    if (node.tagName === 'style') {
      for (const child of node.childNodes) {
        if (child.nodeName === '#text') child.value = await rewriteCss(child.value)
      }
    }
    if (isStylesheetLink(node)) {
      setAttribute(node, 'href', await localize(attribute(node, 'href'), 'css'))
    }
    const inline = attribute(node, 'style')
    if (inline) setAttribute(node, 'style', await rewriteCss(inline, { context: 'declarationList' }))
    if (!IMAGE_TAGS.has(node.tagName)) return

    if (node.namespaceURI === SVG) {
      for (const attr of node.attrs.filter(({ name }) => name === 'href')) {
        attr.value = await localizeImage(attr.value, isCover && node.tagName === 'image')
      }
      return
    }
    if (node.namespaceURI !== XHTML) return
    if (node.tagName === 'img') {
      const src = attribute(node, 'data-src') || attribute(node, 'src')
      const alt = attribute(node, 'alt')
      const footnote = attribute(node, 'class').split(/\s+/).includes('qqreader-footnote')
      if (src && footnote && isRelative(src) && !readAsset) {
        replaceFootnote(node, alt)
        return
      }
      if (src) {
        try {
          setAttribute(node, 'src', await localizeImage(src, isCover && !footnote))
        } catch (error) {
          if (footnote && isRelative(src)) {
            replaceFootnote(node, alt)
            return
          }
          if (embeddedImages.has(node)) {
            markUnavailable(node, alt || '嵌入图片')
            return
          }
          const hasAlternative = attribute(node, 'srcset') || attribute(node, 'data-srcset') || node.parentNode?.tagName === 'picture'
          if (hasAlternative || error.cause?.code !== LEGACY_IMAGE_MISSING) throw error
          node.tagName = node.nodeName = 'span'
          node.attrs = node.attrs.filter(({ name }) => ['id', 'xml:id', 'lang', 'xml:lang', 'dir'].includes(name))
          const label = alt || sourceLabel(src)
          node.childNodes = [{ nodeName: '#text', value: `〔原图缺失：${label}〕` }]
          missingImageCount++
          return
        }
      }
      if (!src && !attribute(node, 'srcset') && !attribute(node, 'data-srcset')) throw new Error('图片缺少源地址')
      node.attrs = node.attrs.filter(({ name }) => name !== 'data-src')
      if (!node.attrs.some(({ name }) => name === 'alt')) setAttribute(node, 'alt', '')
    } else if (node.tagName !== 'source' || node.parentNode?.tagName !== 'picture') {
      throw new Error('无法离线重建嵌入内容 <' + node.tagName + '>')
    }
    const srcset = attribute(node, 'data-srcset') || attribute(node, 'srcset')
    if (srcset) {
      const candidates = parseSrcset(srcset)
      const localized = await Promise.all(candidates.map(async ({ src, descriptor }) =>
        (await localize(src, 'image')) + (descriptor ? ' ' + descriptor : '')))
      setAttribute(node, 'srcset', localized.join(', '))
      node.attrs = node.attrs.filter(({ name }) => name !== 'data-srcset')
      if (node.tagName === 'img' && !attribute(node, 'src')) {
        setAttribute(node, 'src', localized[0].split(' ', 1)[0])
      }
    }
  }

  async function attachStyleShard(chapter, styleNodes) {
    if (readAsset || !chapter.style.trim()) return new Set()
    const links = new Map()
    for (const node of styleNodes.filter(isStylesheetLink)) {
      const href = attribute(node, 'href').trim()
      const rel = attribute(node, 'rel').toLowerCase().split(/\s+/)
      if (href && !href.startsWith('#') && !href.startsWith('?') && isRelative(href) && !rel.includes('alternate')) {
        links.set(node, href)
      }
    }
    let combinedLink
    const distinct = new Set(links.values())
    if (distinct.size === 2) {
      const relativeLinks = [...links.keys()]
      const index = styleNodes.indexOf(relativeLinks[0])
      const mainHref = [...distinct].find((href) => /(?:^|\/)stylesheets\.css$/i.test(href))
      const backgroundHref = mainHref?.replace(/stylesheets\.css$/i, 'background_styles.css')
      // WeRead links its generated background sheet separately, while the CSS
      // shard already contains it together with the main sheet.
      if (distinct.has(backgroundHref) && chapter.stylesheets.includes(relativeLinks[0]) &&
          relativeLinks.every((node, offset) =>
            styleNodes[index + offset] === node &&
            attribute(node, 'media') === attribute(relativeLinks[0], 'media'))) {
        combinedLink = relativeLinks.find((node) => links.get(node) === mainHref)
      }
    }
    if ((!combinedLink && distinct.size !== 1) || !hasStylesheetRules(chapter.style)) return new Set()
    const css = await rewriteCss(chapter.style)
    if (!packedStyles.has(css)) {
      const href = `styles/res_${String(++sequence).padStart(4, '0')}.css`
      assets.push({ href, mimeType: 'text/css', data: Buffer.from(css) })
      packedStyles.set(css, '../' + href)
    }
    for (const node of links.keys()) {
      if (combinedLink && node !== combinedLink) {
        const headIndex = chapter.stylesheets.indexOf(node)
        if (headIndex >= 0) chapter.stylesheets.splice(headIndex, 1)
        else node.parentNode.childNodes = node.parentNode.childNodes.filter((child) => child !== node)
      } else {
        setAttribute(node, 'href', packedStyles.get(css))
      }
    }
    chapter.style = ''
    return new Set(links.keys())
  }

  function replaceFootnote(node, alt) {
    node.tagName = node.nodeName = 'span'
    node.attrs = node.attrs.filter(({ name }) => !['src', 'data-src', 'srcset', 'data-srcset', 'alt', 'width', 'height'].includes(name))
    node.childNodes = [{ nodeName: '#text', value: alt ? '〔' + alt + '〕' : '†' }]
    warnings.add(alt ? '上游未提供的脚注图标已用原脚注文字替代' : '上游未提供部分脚注文字，已保留脚注标记')
  }

  return {
    assets,
    warnings,
    get coverPath() { return coverPath },
    get missingImageCount() { return missingImageCount },
    async rewrite(chapter, cover) {
      const nodes = []
      for (const node of elements(chapter.body)) {
        if (node.namespaceURI === XHTML && EMBED_TAGS.has(node.tagName)) normalizeEmbed(node)
        nodes.push(node)
      }
      const inlineStyles = nodes.filter((node) => node.tagName === 'style' || isStylesheetLink(node))
      const styles = [...chapter.stylesheets, ...inlineStyles]
      const reattached = await attachStyleShard(chapter, styles)
      chapter.style = await rewriteCss(chapter.style)
      // Keep the linked stylesheet order and avoid competing imports.
      for (const node of styles) {
        if (!reattached.has(node)) await rewriteNode(node, false)
      }
      await Promise.all(nodes.filter((node) => !inlineStyles.includes(node)).map((node) => rewriteNode(node, cover)))
    },
  }
}

export function parseSrcset(input) {
  const candidates = []
  let remaining = input.trim()
  while (remaining) {
    const url = /^\S+/.exec(remaining)[0]
    remaining = remaining.slice(url.length)
    if (url.endsWith(',')) {
      candidates.push({ src: url.slice(0, -1), descriptor: '' })
      remaining = remaining.trimStart()
      continue
    }
    const comma = remaining.indexOf(',')
    const descriptor = (comma < 0 ? remaining : remaining.slice(0, comma)).trim()
    if (descriptor && !/^(?:[1-9][0-9]*w|(?:\d+(?:\.\d+)?|\.\d+)x)$/.test(descriptor)) {
      throw new Error('图片 srcset 描述符无效')
    }
    candidates.push({ src: url, descriptor })
    remaining = comma < 0 ? '' : remaining.slice(comma + 1).trimStart()
  }
  if (!candidates.length) throw new Error('图片 srcset 为空')
  return candidates
}
