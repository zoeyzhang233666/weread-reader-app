import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { inflateRawSync } from 'node:zlib'
import { SaxesParser } from '../src/vendor/epub-parsers.js'
import { buildEpub } from '../src/weread/epubBook.js'
import { wrapChapterXhtml } from '../src/weread/exportBook.js'

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aG1sAAAAASUVORK5CYII=', 'base64')

function inspectStyles(xhtml) {
  const styles = []
  let current = null
  const xml = new SaxesParser({ xmlns: true })
  xml.on('opentag', ({ local }) => { if (local === 'style') current = '' })
  const insert = (text) => { if (current !== null) current += text }
  xml.on('text', insert)
  xml.on('cdata', insert)
  xml.on('closetag', ({ local }) => {
    if (local === 'style') {
      styles.push(current)
      current = null
    }
  })
  xml.write(xhtml).close()
  return styles
}

function zipContents(buffer) {
  const files = new Map()
  let offset = 0
  while (buffer.readUInt32LE(offset) === 0x04034b50) {
    const method = buffer.readUInt16LE(offset + 8)
    const length = buffer.readUInt32LE(offset + 18)
    const filenameLength = buffer.readUInt16LE(offset + 26)
    const extraLength = buffer.readUInt16LE(offset + 28)
    const name = buffer.toString('utf8', offset + 30, offset + 30 + filenameLength)
    const dataStart = offset + 30 + filenameLength + extraLength
    const compressed = buffer.subarray(dataStart, dataStart + length)
    files.set(name, method === 8 ? inflateRawSync(compressed) : compressed)
    offset = dataStart + length
  }
  return files
}

test('CSS heading comments and XML delimiters round-trip through a strict XML parser', () => {
  const fixture = readFileSync(new URL('./fixtures/weread_style_fragment.css', import.meta.url), 'utf8')
  const suffix = '/* <h6>六级标题 & </style> */ .test { content: "a&b <c> ]]>"; background:url("a&b.png") }'
  const source = fixture.replace(/\r\n/g, '\n') + suffix
  const xhtml = wrapChapterXhtml({ title: 'A&B <C>', bodyHtml: '<p>章</p>', style: source })
  assert.ok(inspectStyles(xhtml)[0].endsWith(source))
  assert.match(xhtml, /<title>A&amp;B &lt;C&gt;<\/title>/)
})

test('HTML repair retains body attributes, entities, columns, script notation and namespaces', () => {
  const xhtml = wrapChapterXhtml({
    title: '测试',
    bodyHtml: `<body class=chapter><p>A&nbsp;&copy; & B <em>r</em><sub>2</sub><sup>3</sup><br>
      <img width="50%" active="1" src="image?a=1&b=2"><table><tr><td>值<td>65%</table>
      <math><msub><mi>Si</mi><mn>2</mn></msub></math><svg viewBox="0 0 1 1"><path d="M0 0"/></svg>`,
  })
  inspectStyles(xhtml)
  assert.match(xhtml, /<body class="chapter">/)
  assert.match(xhtml, /A\u00a0© &amp; B/)
  assert.match(xhtml, /<em>r<\/em><sub>2<\/sub><sup>3<\/sup><br \/>/)
  assert.match(xhtml, /data-weread-active="1"/)
  assert.match(xhtml, /width: 50%/)
  assert.match(xhtml, /image\?a=1&amp;b=2/)
  assert.match(xhtml, /<tbody><tr><td>值<\/td><td>65%<\/td><\/tr><\/tbody>/)
  assert.match(xhtml, /<math xmlns="http:\/\/www.w3.org\/1998\/Math\/MathML">/)
  assert.match(xhtml, /<svg xmlns="http:\/\/www.w3.org\/2000\/svg" viewBox=/)
})

test('EPUB preserves nested TOC, image bytes, CSS image reuse and chapter anchors', async () => {
  const src = 'https://weread.qq.com/image/figure.png?a=1&b=2'
  const html = [
    `<body><h1>第一章</h1><p><a href="old.xhtml#reaction">反应式</a></p>
    <picture><source srcset="${src.replace('&', '&amp;')} 2x"><img data-src="${src}" alt="反应图"></picture>
    <table><tr><th colspan="2">性质</th></tr><tr><td>SiO<sub>2</sub></td><td>≥</td></tr></table></body>`,
    '<h2 id="reaction">试验</h2><p>反应式</p>',
    '<h1>第二章</h1><p>结束</p>',
  ]
  const calls = []
  const result = await buildEpub({
    bookId: 'fixture', info: { title: '材料 & 应用', author: '作者' },
    chapters: [{ title: '第一章', level: 1 }, { title: '试验', level: 2 }, { title: '第二章', level: 1 }],
    async readChapter({ title }) {
      const index = ['第一章', '试验', '第二章'].indexOf(title)
      return { html: html[index], style: index === 0 ? `p { background-image: url("${src}") } ` : '' }
    },
    async readAsset(ref) {
      calls.push(ref)
      return { data: PNG }
    },
  })
  const entries = zipContents(result.buffer)
  assert.equal(entries.keys().next().value, 'mimetype')
  assert.equal(result.buffer.readUInt16LE(8), 0)
  assert.equal(entries.get('mimetype').toString(), 'application/epub+zip')
  assert.deepEqual(calls, [src])
  assert.equal(result.imageCount, 1)
  assert.deepEqual(entries.get('OEBPS/images/res_0001.png'), PNG)
  const chapter = entries.get('OEBPS/chapters/chap_0001.xhtml').toString()
  assert.match(chapter, /srcset="\.\.\/images\/res_0001\.png 2x"/)
  assert.match(chapter, /src="\.\.\/images\/res_0001\.png"/)
  assert.match(chapter, /href="chap_0002.xhtml#reaction"/)
  assert.match(chapter, /SiO<sub>2<\/sub>/)
  assert.match(inspectStyles(chapter)[0], /background-image: url\("\.\.\/images\/res_0001\.png"\)/)
  assert.match(entries.get('OEBPS/nav.xhtml').toString(), />第一章<\/a><ol><li><a [^>]*>试验<\/a><\/li><\/ol><\/li>/)
})

test('missing essential images fail, while a missing reading-app icon preserves its note', async () => {
  const options = {
    bookId: 'fixture', info: { title: '测试' }, chapters: [{ title: '正文' }],
    readChapter: () => ({ html: '<p>正文<img src="../Images/diagram.png"></p>' }),
  }
  await assert.rejects(buildEpub(options), /正文.*diagram\.png.*相对资源/)
  const repaired = await buildEpub({
    ...options,
    readChapter: () => ({
      html: '<p>正文<img class="qqreader-footnote" alt="SiO₂" src="../Images/note.png"></p>',
      style: '.list { list-style-image: url(../Images/list.png) }',
    }),
  })
  const chapter = zipContents(repaired.buffer).get('OEBPS/chapters/chap_0001.xhtml').toString()
  assert.match(chapter, /〔SiO₂〕/)
  assert.match(inspectStyles(chapter)[0], /list-style-image: none/)
  assert.equal(repaired.warnings.length, 2)
})

test('a relative stylesheet link reuses the separately supplied WeRead CSS shard', async () => {
  const realStyle = '/* <h6> & */ .cover { margin: 0; }'
  const rebuilt = await buildEpub({
    bookId: 'linked-style', info: { title: '样式校验' },
    chapters: [{ title: '封面' }, { title: '正文' }],
    readChapter: () => ({
      html: `<html><head><style>p { color: green }</style>
        <link rel="stylesheet" href="../Styles/stylesheet.css" type="text/css" media="screen"/>
        <style>p { color: blue }</style></head><body><p>正文</p></body></html>`,
      style: realStyle,
    }),
  })
  const contents = zipContents(rebuilt.buffer)
  assert.deepEqual([...contents.keys()].filter((name) => name.endsWith('.css')), ['OEBPS/styles/res_0001.css'])
  assert.equal(contents.get('OEBPS/styles/res_0001.css').toString(), realStyle)
  assert.match(contents.get('OEBPS/content.opf').toString(), /href="styles\/res_0001\.css" media-type="text\/css"/)
  for (const name of ['OEBPS/chapters/chap_0001.xhtml', 'OEBPS/chapters/chap_0002.xhtml']) {
    const chapter = contents.get(name).toString()
    assert.match(chapter, /color: green[\s\S]*href="\.\.\/styles\/res_0001\.css"[\s\S]*media="screen"[\s\S]*color: blue/)
    assert.ok(!chapter.includes(realStyle))
  }
})

test('relative stylesheets without a usable, unambiguous CSS shard still fail', async () => {
  const link = (path) => `<link rel="stylesheet" href="${path}">`
  const options = {
    bookId: 'missing-style', info: { title: '样式校验' }, chapters: [{ title: '正文' }],
  }
  for (const [head, style] of [
    [link('primary.css'), '/* no style rules */'],
    [link('primary.css') + link('second.css'), 'p { color: blue }'],
  ]) {
    await assert.rejects(buildEpub({
      ...options, readChapter: () => ({ html: `<head>${head}</head><body><p>正文</p></body>`, style }),
    }), /primary\.css.*相对资源/)
  }
})
