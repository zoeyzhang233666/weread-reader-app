import { parseHtml, SaxesParser, parseCss, walkCss } from '../vendor/epub-parsers.js'

export const XHTML = 'http://www.w3.org/1999/xhtml'
export const SVG = 'http://www.w3.org/2000/svg'
const MATHML = 'http://www.w3.org/1998/Math/MathML'
const EPUB = 'http://www.idpf.org/2007/ops'
const XLINK = 'http://www.w3.org/1999/xlink'
export const VOID = new Set('area base br col embed hr img input link meta param source track wbr'.split(' '))
const STYLE_DEFAULTS = 'body { font-family: "PingFang SC", "Microsoft YaHei", serif; line-height: 1.7; margin: 1em; }\nimg { max-width: 100%; height: auto; }'
const XML_INVALID = /[^\u0009\u000A\u000D\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu

function xmlChars(value) {
  return String(value ?? '').replace(XML_INVALID, '\uFFFD')
}

export function xmlEscape(value) {
  return xmlChars(value).replace(/[&<>"\r]/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', '\r': '&#13;',
  })[c])
}

function cdata(value) {
  return '<![CDATA[' + xmlChars(value).replaceAll(']]>', ']]]]><![CDATA[>') + ']]>'
}

export function attribute(node, name) {
  return node.attrs?.find((item) => item.name === name && !item.prefix)?.value || ''
}

export function setAttribute(node, name, value) {
  const existing = node.attrs.find((item) => item.name === name && !item.prefix)
  if (existing) existing.value = value
  else node.attrs.push({ name, value })
}

export function* elements(node) {
  if (node.tagName) yield node
  for (const child of node.childNodes || []) yield* elements(child)
}

function unwrapStyle(value) {
  return value
    .replace(/^\s*\/\*<!\[CDATA\[\*\/([\s\S]*?)\/\*\]\]>\*\/\s*$/, '$1')
    .replace(/^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/, '$1')
}

export function isStylesheetLink(node) {
  return node.tagName === 'link' && attribute(node, 'rel').toLowerCase().split(/\s+/).includes('stylesheet')
}

const SELF_CLOSING = /<(title|object|audio|video|iframe)(?=[\s/])[^<>]*\/\s*>/i

function parsePublicationHtml(source, pass = 0) {
  if (!SELF_CLOSING.test(source)) return parseHtml(source)
  // HTML ignores the XHTML closing slash here. Subsequent paragraphs can
  // otherwise become fallback content or disappear inside a title or iframe.
  // Only repair actual HTML tokens, never strings in scripts or SVG elements.
  const repairs = []
  const document = parseHtml(source, {
    onParseError({ code, startOffset, endOffset }) {
      if (code !== 'non-void-html-element-start-tag-with-trailing-solidus') return
      const match = SELF_CLOSING.exec(source.slice(startOffset, endOffset))
      if (match?.index === 0) repairs.push({ endOffset, name: match[1] })
    },
  })
  if (!repairs.length) return document
  let repaired = ''
  let offset = 0
  for (const { endOffset, name } of repairs) {
    repaired += source.slice(offset, endOffset).replace(/\/\s*>$/, '>') + '</' + name + '>'
    offset = endOffset
  }
  // A raw text element can hide the remaining tags on the first pass.
  // Bound reparsing even for malformed input with many consecutive iframes.
  const html = repaired + source.slice(offset)
  return pass < 3 ? parsePublicationHtml(html, pass + 1) : parseHtml(html)
}

export function parseChapter(html, style = '') {
  const document = parsePublicationHtml(xmlChars(html))
  const root = document.childNodes.find((node) => node.tagName === 'html')
  const head = root.childNodes.find((node) => node.tagName === 'head')
  const body = root.childNodes.find((node) => node.tagName === 'body')
  const stylesheets = head.childNodes.filter((node) => node.tagName === 'style' || isStylesheetLink(node))
  const ids = new Set()
  for (const node of [root, ...stylesheets, ...elements(body)]) {
    node.attrs = node.attrs.filter(({ name, prefix, value }) => {
      if (!value || !((name === 'id' && (!prefix || prefix === 'xml')) || name === 'xml:id')) return true
      // Fragment links keep the first target, as in the original HTML.
      if (ids.has(value)) return false
      ids.add(value)
      return true
    })
  }
  for (const node of elements(body)) normalizeHtmlAttributes(node)
  return { root, body, stylesheets, style: unwrapStyle(style) }
}

function normalizeHtmlAttributes(node) {
  if (node.namespaceURI !== XHTML) return
  if (node.tagName === 'img') {
    const active = node.attrs.find(({ name }) => name === 'active')
    if (active) active.name = 'data-weread-active'
  }
  if (!['img', 'video', 'source', 'table', 'col', 'td', 'th'].includes(node.tagName)) return
  const dimensions = []
  for (const attr of node.attrs) {
    if (!['width', 'height'].includes(attr.name)) continue
    const value = attr.value.trim()
    if (/^\d+$/.test(value) && !['table', 'col', 'td', 'th'].includes(node.tagName)) continue
    const cssLength = /^\d+$/.test(value) ? value + 'px' : value
    if (/^(?:\d+(?:\.\d+)?|\.\d+)(?:%|px|em|rem|pt|vh|vw)$/i.test(cssLength)) {
      dimensions.push(attr.name + ': ' + cssLength)
    }
    attr.name = 'data-weread-' + attr.name
  }
  if (dimensions.length) setAttribute(node, 'style', dimensions.join('; ') + '; ' + attribute(node, 'style'))
}

function serializeAttributes(node, namespace, parentNamespace) {
  const attributes = node.attrs
    .filter(({ name, prefix }) => name !== 'xmlns' && prefix !== 'xmlns' && !/^on[a-z]+$/i.test(name))
    .filter(({ name }) => !name.startsWith('xmlns:'))
    .map(({ name, prefix, value }) => {
      const key = prefix ? prefix + ':' + name : name
      return ' ' + key + '="' + xmlEscape(value).replaceAll('\t', '&#9;').replaceAll('\n', '&#10;') + '"'
    })
  if (namespace !== parentNamespace) attributes.unshift(' xmlns="' + namespace + '"')
  return attributes.join('')
}

function serialize(node, parentNamespace = XHTML) {
  if (node.nodeName === '#text') return xmlEscape(node.value)
  if (!node.tagName || ['script', 'base', 'template'].includes(node.tagName)) return ''
  const { namespaceURI } = node
  let { tagName } = node
  if (tagName === 'meta' && namespaceURI === XHTML && /^wr-page-type2?$/i.test(attribute(node, 'name'))) return ''
  // Some legacy chapters repeat the document title inside the body.
  if (tagName === 'title' && namespaceURI === XHTML) {
    if (!node.childNodes.some((child) => child.value?.trim())) return ''
    tagName = 'span'
  }
  const start = '<' + tagName + serializeAttributes(node, namespaceURI, parentNamespace)
  if (namespaceURI === XHTML && VOID.has(tagName)) return start + ' />'
  const children = tagName === 'style'
    ? cdata(unwrapStyle(node.childNodes.map((child) => child.value || '').join('')))
    : node.childNodes.map((child) => serialize(child, namespaceURI)).join('')
  return start + '>' + children + '</' + tagName + '>'
}

export function renderChapter(chapter, title) {
  const root = { ...chapter.root, attrs: chapter.root.attrs.filter(({ name }) => !['lang', 'xml:lang'].includes(name)) }
  const lang = attribute(chapter.root, 'lang') || attribute(chapter.root, 'xml:lang') || 'zh'
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="${XHTML}" xmlns:epub="${EPUB}" xmlns:xlink="${XLINK}" lang="${xmlEscape(lang)}" xml:lang="${xmlEscape(lang)}"${serializeAttributes(root, XHTML, XHTML)}>
<head>
  <meta charset="utf-8" />
  <title>${xmlEscape(title)}</title>
  <style type="text/css">${cdata(STYLE_DEFAULTS + '\n' + chapter.style)}</style>
  ${chapter.stylesheets.map((node) => serialize(node)).join('\n  ')}
</head>
${serialize(chapter.body)}
</html>
`
}

export function hasStylesheetRules(css) {
  return parseCss(css).children.some((node) =>
    node.type === 'Rule' || (node.type === 'Atrule' && node.name.toLowerCase() !== 'charset'))
}

export function cssReferences(css, context = 'stylesheet') {
  const references = []
  const imports = []
  const ast = parseCss(css, { context, positions: true, parseCustomProperty: true })
  walkCss(ast, {
    enter(node) {
      if (node.type === 'Atrule' && node.name.toLowerCase() === 'import') imports.push(node)
      const imageSet = /^(?:-webkit-)?image-set$/i.test(this.function?.name || '')
      if (node.type === 'Url' || (node.type === 'String' && (this.atrule?.name?.toLowerCase() === 'import' || imageSet))) {
        const type = this.atrule?.name?.toLowerCase()
        const property = this.declaration?.property.toLowerCase()
        references.push({
          start: node.loc.start.offset, end: node.loc.end.offset, value: node.value,
          kind: type === 'font-face' ? 'font' : type === 'import' ? 'css' : 'image',
          optional: property === 'list-style-image',
          background: !this.function && (property === 'background' || property === 'background-image'),
          quoted: node.type === 'String',
        })
      }
      if (node.type === 'Raw' && /\burl\s*\(|@import\b/i.test(node.value)) {
        throw new Error('CSS 中存在无法解析的资源引用')
      }
    },
  })
  if (imports.length !== references.filter((ref) => ref.kind === 'css').length) {
    throw new Error('CSS 中存在无法解析的 @import')
  }
  return references
}

export function inspectXml(source, label) {
  const parser = new SaxesParser({ xmlns: true })
  const tags = []
  const ids = new Set()
  const properties = new Set()
  parser.on('doctype', (doctype) => {
    if (doctype.trim() !== 'html') throw new Error('不支持外部或自定义 DTD')
  })
  parser.on('opentag', (tag) => {
    tags.push(tag)
    const id = tag.attributes.id?.value || tag.attributes['xml:id']?.value
    if (id) {
      if (ids.has(id)) throw new Error('存在重复 ID ' + id)
      ids.add(id)
    }
    if (tag.uri === SVG) properties.add('svg')
    if (tag.uri === MATHML) properties.add('mathml')
  })
  try {
    parser.write(source).close()
  } catch (error) {
    throw new Error(`EPUB 校验失败（${label}）: ${error.message}`)
  }
  return { tags, ids, properties: [...properties] }
}
