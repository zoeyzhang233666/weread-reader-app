import { basename, dirname, join, normalize } from 'node:path/posix'
import { buildZip } from '../zip.js'
import { XHTML, attribute, elements, inspectXml, parseChapter, renderChapter, xmlEscape } from './epubMarkup.js'
import { createResources, parseSrcset } from './epubResources.js'

const TOC_HEAD = '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE html>'
const CONTAINER = `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>
`

function toc(chapters) {
  const root = { children: [] }
  const stack = [root]
  const base = Number(chapters[0].level) || 0
  for (const chapter of chapters) {
    const level = Math.max(1, (Number(chapter.level) || base) - base + 1)
    stack.length = Math.min(stack.length, level)
    const item = { ...chapter, children: [] }
    stack.at(-1).children.push(item)
    stack.push(item)
  }
  function list(items) {
    return '<ol>' + items.map(({ href, title, children }) =>
      '<li><a href="' + href + '">' + xmlEscape(title) + '</a>' +
      (children.length ? list(children) : '') + '</li>').join('\n') + '</ol>'
  }
  return list(root.children)
}

function anchorIds(root) {
  return new Set([...elements(root)].flatMap((element) =>
    [attribute(element, 'id'), attribute(element, 'xml:id')].filter(Boolean)))
}

function resolveChapterLinks(chapters) {
  const byAnchor = new Map()
  const bySourceFile = new Map()
  const normalizedPath = (path) => normalize(path).replace(/^\/+/, '')
  const sourcePath = (path) => normalizedPath(decodeURIComponent(path.split('?', 1)[0]))
  for (const chapter of chapters) {
    chapter.ids = anchorIds(chapter.markup.body)
    chapter.sourceFiles = (chapter.sourceFiles || []).map(sourcePath)
    for (const file of chapter.sourceFiles) {
      if (!bySourceFile.has(file)) bySourceFile.set(file, new Set())
      bySourceFile.get(file).add(chapter)
    }
    for (const id of chapter.ids) {
      if (!byAnchor.has(id)) byAnchor.set(id, [])
      byAnchor.get(id).push(chapter)
    }
  }
  for (const chapter of chapters) {
    for (const node of elements(chapter.markup.body)) {
      if (node.tagName !== 'a' && node.tagName !== 'area') continue
      const href = node.attrs.find((attr) => attr.name === 'href')
      if (!href || !href.value) continue
      const url = href.value.trim()
      if (/^(?:https?|mailto|tel):/i.test(url)) continue
      if (url.startsWith('//')) {
        href.value = 'https:' + url
        continue
      }
      if (url === '#') continue
      const [path, hash] = url.split(/#(.*)/s, 2)
      const id = hash ? decodeURIComponent(hash) : ''
      const decodedPath = decodeURIComponent(path.split('?', 1)[0])
      // WeRead can combine several original XHTML files into one chapter. Keep
      // every alias so repeated B1/BT1 anchors resolve inside the correct file.
      const paths = decodedPath.startsWith('/') ? [normalizedPath(decodedPath)] :
        chapter.sourceFiles.map((file) => normalizedPath(join(dirname(file), decodedPath)))
      let sourceTargets = new Set(paths.flatMap((file) => [...(bySourceFile.get(file) || [])]))
      if (!sourceTargets.size && path) sourceTargets = bySourceFile.get(normalizedPath(decodedPath)) || new Set()
      const candidates = [...sourceTargets].filter((other) => !id || other.ids.has(id))
      const target = path && (sourceTargets.size ?
        (candidates.length === 1 ? candidates[0] : null) :
        chapters.find((other) => basename(other.href) === basename(decodedPath)))
      if (!path && chapter.ids.has(id)) {
        href.value = '#' + encodeURIComponent(id)
      } else if (path && target && (!id || target.ids.has(id))) {
        href.value = basename(target.href) + (id ? '#' + encodeURIComponent(id) : '')
      } else if (!sourceTargets.size && id && byAnchor.get(id)?.length === 1) {
        href.value = basename(byAnchor.get(id)[0].href) + '#' + encodeURIComponent(id)
      } else {
        throw new Error(`章节「${chapter.title}」中的书内链接无法解析：${url.split('?', 1)[0].slice(0, 100)}`)
      }
    }
  }
}

function verifyDocuments(chapters, assets, nav, opf) {
  const navDocument = inspectXml(nav, '目录')
  inspectXml(opf, '内容清单')
  inspectXml(CONTAINER, '容器清单')
  const documents = new Map(chapters.map((chapter) => [chapter.href, chapter.document]))
  documents.set('nav.xhtml', navDocument)
  const files = new Set([...documents.keys(), ...assets.map(({ href }) => href)])
  if (files.size !== documents.size + assets.length) throw new Error('EPUB 清单有重复文件')
  for (const [from, { tags, ids }] of documents) {
    if (tags[0]?.uri !== XHTML || tags[0]?.local !== 'html') throw new Error(`EPUB 校验失败（${from}）：缺少 XHTML 根元素`)
    for (const tag of tags) {
      for (const attr of Object.values(tag.attributes)) {
        if (!['href', 'src', 'srcset'].includes(attr.local) || !attr.value || attr.value === '#') continue
        const refs = attr.local === 'srcset' ? parseSrcset(attr.value).map(({ src }) => src) : [attr.value]
        for (const ref of refs) {
          if ((tag.local === 'a' || tag.local === 'area') && /^(?:https?|mailto|tel):/i.test(ref)) continue
          const [path, hash] = ref.split(/#(.*)/s, 2)
          const target = path ? join(dirname(from), decodeURIComponent(path)) : from
          const targetIds = path ? documents.get(target)?.ids : ids
          if (!files.has(target) || (hash && targetIds && !targetIds.has(decodeURIComponent(hash)))) {
            throw new Error(`EPUB 校验失败（${from}）：文件或锚点不存在 ${ref}`)
          }
        }
      }
    }
  }
}

async function readValidChapterMarkup(readChapter, source, title, position) {
  for (let attempt = 0; ; attempt++) {
    const content = await readChapter(source, position)
    try {
      if (!content?.html?.trim()) throw new Error('上游返回了空的章节 XHTML')
      const markup = parseChapter(content.html, content.style)
      if (!markup.body.childNodes.some((node) => node.tagName || (node.nodeName === '#text' && node.value.trim()))) {
        throw new Error('解析后的正文为空')
      }
      inspectXml(renderChapter(markup, title), title)
      return markup
    } catch (error) {
      // Shards can pass individual checksums yet still yield malformed chapter markup.
      if (attempt === 1) throw error
    }
  }
}

export async function buildEpub({
  bookId, info, chapters, readChapter, readAsset, cookie, onProgress,
}) {
  const chapterFiles = []
  const resources = createResources({ bookId, cookie, coverUrl: info.cover, readAsset })
  const total = chapters.length
  for (let index = 0; index < total; index++) {
    const source = chapters[index]
    const position = index + 1
    const title = source.title || '章节 ' + position
    try {
      const markup = await readValidChapterMarkup(readChapter, source, title, position)
      const cover = index === 0 && (/封面|^cover$/i.test(title) ||
        [...elements(markup.body)].some((node) => /\bfrontcover\b/i.test(attribute(node, 'class'))))
      await resources.rewrite(markup, cover)
      chapterFiles.push({
        href: `chapters/chap_${String(position).padStart(4, '0')}.xhtml`,
        id: 'chap' + position, title, markup, level: source.level,
        sourceFiles: source.files,
      })
    } catch (error) {
      throw new Error(`导出第 ${position}/${total} 章「${title}」失败：${error.message}`)
    }
    const imageCount = resources.assets.filter(({ mimeType }) => mimeType.startsWith('image/')).length
    onProgress?.({
      stage: 'chapters', done: position, total, title,
      percent: 5 + Math.round(position / total * 87),
      message: `正在导出章节 ${position}/${total}（插图 ${imageCount}）`,
    })
  }
  if (!chapterFiles.length) throw new Error('没有可打包的 EPUB 章节')
  resolveChapterLinks(chapterFiles)
  onProgress?.({ stage: 'validating', done: total, total, percent: 95, message: '正在检查 EPUB 章节和资源…' })
  for (const chapter of chapterFiles) {
    chapter.data = renderChapter(chapter.markup, chapter.title)
    chapter.document = inspectXml(chapter.data, chapter.title)
  }

  const nav = `${TOC_HEAD}
<html xmlns="${XHTML}" xmlns:epub="http://www.idpf.org/2007/ops" lang="zh" xml:lang="zh">
<head><meta charset="utf-8" /><title>目录</title></head>
<body><nav epub:type="toc" id="toc"><h1>目录</h1>
${toc(chapterFiles)}
</nav></body></html>
`
  const assets = resources.assets
  const manifest = chapterFiles.map(({ id, href, document }) =>
    `<item id="${id}" href="${href}" media-type="application/xhtml+xml"${document.properties.length ? ' properties="' + document.properties.join(' ') + '"' : ''}/>`)
  manifest.push(...assets.map(({ href, mimeType }, index) =>
    `<item id="res${index + 1}" href="${href}" media-type="${mimeType}"${href === resources.coverPath ? ' properties="cover-image"' : ''}/>`))
  manifest.push('<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>')
  const opf = `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" unique-identifier="bookid" version="3.0" xml:lang="zh">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="bookid">weread-${xmlEscape(bookId)}</dc:identifier>
    <dc:title>${xmlEscape(info.title || bookId)}</dc:title>
    <dc:creator>${xmlEscape(info.author || 'Unknown')}</dc:creator>
    <dc:language>zh</dc:language>
    <meta property="dcterms:modified">${new Date().toISOString().replace(/\.\d{3}Z$/, 'Z')}</meta>
  </metadata>
  <manifest>${manifest.join('\n')}</manifest>
  <spine>${chapterFiles.map(({ id }) => '<itemref idref="' + id + '"/>').join('\n')}</spine>
</package>
`
  verifyDocuments(chapterFiles, assets, nav, opf)
  onProgress?.({ stage: 'packing', done: total, total, percent: 98, message: '正在打包已校验的 EPUB…' })
  const buffer = buildZip([
    { name: 'mimetype', data: 'application/epub+zip', store: true },
    { name: 'META-INF/container.xml', data: CONTAINER },
    { name: 'OEBPS/content.opf', data: opf },
    { name: 'OEBPS/nav.xhtml', data: nav },
    ...chapterFiles.map(({ href, data }) => ({ name: 'OEBPS/' + href, data })),
    ...assets.map(({ href, data }) => ({ name: 'OEBPS/' + href, data })),
  ])
  return {
    buffer,
    chapterCount: chapterFiles.length,
    imageCount: assets.filter(({ mimeType }) => mimeType.startsWith('image/')).length,
    warnings: [
      ...resources.warnings,
      ...(resources.missingImageCount ? [`微信读书源站缺失 ${resources.missingImageCount} 处插图，已在原位置标记`] : []),
    ],
  }
}
