import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { inflateRawSync } from 'node:zlib'
import { SaxesParser } from '../src/vendor/epub-parsers.js'
import { buildEpub } from '../src/weread/epubBook.js'
import { wrapChapterXhtml } from '../src/weread/exportBook.js'
import { getChapters } from '../src/weread/client.js'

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

test('original chapter files disambiguate repeated bibliography anchors and merged XHTML aliases', async (t) => {
  const rows = [
    { chapterUid: 6, title: '1.1 天然产物及其分类', files: ['Text/chapter_03_0001.xhtml'] },
    { chapterUid: 9, title: '参考文献', files: ['Text/chapter_03_0004.xhtml'] },
    { chapterUid: 10, title: '第2章', files: ['Text/chapter_04.xhtml', 'Text/chapter_04_0001.xhtml'] },
    { chapterUid: 14, title: '参考文献', files: ['Text/chapter_04_0005.xhtml'] },
  ]
  t.mock.method(globalThis, 'fetch', async () => Response.json({ data: [{ bookId: 'fixture', updated: rows }] }))
  const chapters = await getChapters('test-session', 'fixture')
  const html = [
    '<a href="../Text/chapter_03_0004.xhtml#B1" id="BT1">[1]</a>',
    '<a href="chapter_03_0001.xhtml#BT1" id="B1">第一章文献</a>',
    '<a href="../Text/chapter_04_0005.xhtml#B1" id="BT1">[1]</a>' +
      '<a href="../Text/chapter_03_0004.xhtml#B1">跨章引用</a>' +
      '<a href="../Text/chapter_04_0005.xhtml">本章文献</a>',
    '<a href="../Text/chapter_04_0001.xhtml#BT1" id="B1">第二章文献</a>',
  ]
  const output = await buildEpub({
    bookId: 'fixture', info: { title: '链接回归' }, chapters,
    readChapter: ({ chapterUid }) => ({ html: html[rows.findIndex((row) => row.chapterUid === chapterUid)] }),
  })
  const files = zipContents(output.buffer)
  const body = (index) => files.get(`OEBPS/chapters/chap_000${index}.xhtml`).toString()
  assert.match(body(1), /href="chap_0002.xhtml#B1"/)
  assert.match(body(2), /href="chap_0001.xhtml#BT1"/)
  assert.match(body(3), /href="chap_0004.xhtml#B1"/)
  assert.match(body(3), /href="chap_0002.xhtml#B1"/)
  assert.match(body(3), /href="chap_0004.xhtml"/)
  assert.match(body(4), /href="chap_0003.xhtml#BT1"/)
})

test('a sourceless object keeps its footnote and the return link between chapters', async () => {
  const chapters = [
    { files: ['Text/chapter.xhtml'], html: `<p>正文<object id="wrapper" class="note">
      <sup><a href="../Text/note.xhtml#note1" id="ref1">[注]</a></sup>
    </object>。</p>` },
    { files: ['Text/note.xhtml'], html: '<p><a href="../Text/chapter.xhtml#ref1" id="note1">[注]</a>注释</p>' },
  ]
  const output = await buildEpub({
    bookId: 'fixture', info: {}, chapters, readChapter: ({ html }) => ({ html }),
  })
  const files = zipContents(output.buffer)
  const body = files.get('OEBPS/chapters/chap_0001.xhtml').toString()
  const notes = files.get('OEBPS/chapters/chap_0002.xhtml').toString()
  assert.match(body, /正文<span id="wrapper" class="note">\s*<sup><a href="chap_0002.xhtml#note1" id="ref1">\[注\]<\/a><\/sup>\s*<\/span>。/)
  assert.match(notes, /href="chap_0001.xhtml#ref1" id="note1"/)
  assert.deepEqual(output.warnings, [])
})

test('nested object fallback keeps local images and drops plugin parameters and active sources', async () => {
  const calls = []
  const html = `<object data="https://example.org/plugin" class="diagram" onclick="run()">
    <param name="movie" value="external.swf">
    <div>图例<object type="image/png" data="figure.png" title="示意图"></object></div>
    <embed src="figure.png" alt="图例">
  </object>`
  const output = await buildEpub({
    bookId: 'fixture', info: {}, chapters: [{}], readChapter: () => ({ html }),
    readAsset(url) { calls.push(url); return { data: PNG } },
  })
  const files = zipContents(output.buffer)
  const body = files.get('OEBPS/chapters/chap_0001.xhtml').toString()
  assert.deepEqual(calls, ['figure.png'])
  assert.equal(output.imageCount, 1)
  assert.match(body, /<div class="diagram">/)
  assert.match(body, /图例<img [^>]*alt="示意图"/)
  assert.equal(body.match(/src="\.\.\/images\/res_0001.png"/g)?.length, 2)
  assert.doesNotMatch(body, /<object|<param|<embed|example.org|external.swf|onclick/)
  assert.match(output.warnings.join(' '), /备用图文/)
})

test('self-closing XHTML embeds keep following paragraphs outside the fallback', async () => {
  const html = `<html><head><title/></head><body>
    <p>前<object data="figure.png" />后</p><iframe title="播放器"/>
    <p>下一段<object data="figure.png">图例</object></p>
    <svg><title/></svg></body></html>`
  const output = await buildEpub({
    bookId: 'fixture', info: {}, chapters: [{}], readChapter: () => ({ html }),
    readAsset() { return { data: PNG } },
  })
  const body = zipContents(output.buffer).get('OEBPS/chapters/chap_0001.xhtml').toString()
  assert.match(body, /<p>前<img src="\.\.\/images\/res_0001.png" alt="" \/>后<\/p>/)
  assert.match(body, /播放器〕<\/span>\s*<p>下一段<img [^>]*alt="图例"/)
  assert.match(body, /<svg [^>]+><title><\/title><\/svg>/)
  assert.equal(output.imageCount, 1)
})

test('untrusted image embeds preserve their description without contacting the host', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', () => { throw new Error('unexpected network request') })
  const html = '<object data="https://example.org/image.png" id="fig">流程图</object>'
  const output = await buildEpub({
    bookId: 'fixture', info: {}, chapters: [{}], readChapter: () => ({ html }),
  })
  const body = zipContents(output.buffer).get('OEBPS/chapters/chap_0001.xhtml').toString()
  assert.equal(fetch.mock.callCount(), 0)
  assert.match(body, /id="fig">〔无法离线显示：流程图〕/)
  assert.doesNotMatch(body, /example.org|<object|<img/)
  assert.match(output.warnings.join(' '), /原位置标记/)
})

test('unavailable media is marked in place without fetching remote players or tracks', async () => {
  const html = `<p>前文<iframe src="https://example.org/player" title="演示"></iframe>后文</p>
    <audio src="music.mp3"><source src="music.ogg"><track src="lyrics.vtt">歌词</audio>
    <video><source src="clip.mp4"></video><object data="doc.pdf" id="appendix"></object>`
  const output = await buildEpub({
    bookId: 'fixture', info: {}, chapters: [{}], readChapter: () => ({ html }),
    readAsset() { assert.fail('unexpected network request') },
  })
  const body = zipContents(output.buffer).get('OEBPS/chapters/chap_0001.xhtml').toString()
  assert.match(body, /前文.*无法离线显示：演示.*后文/)
  assert.match(body, /歌词/)
  assert.match(body, /id="appendix">〔无法离线显示：object〕/)
  assert.doesNotMatch(body, /<(?:object|source|track|audio|video|iframe)|example.org|src=/)
  assert.match(output.warnings.join(' '), /原位置标记/)
})

test('source directories and encoded filenames keep identical basenames distinct', async () => {
  const chapters = [
    { files: ['Text/main.xhtml'], html: '<a href="../Appendix/ref%20%25.xhtml?source=book#B1">引用</a>' },
    { files: ['Text/ref%20%25.xhtml'], html: '<p id="B1">正文文献</p>' },
    { files: ['Appendix/ref%20%25.xhtml'], html: '<p id="B1">附录文献</p>' },
  ]
  const output = await buildEpub({
    bookId: 'fixture', info: {}, chapters, readChapter: ({ html }) => ({ html }),
  })
  assert.match(zipContents(output.buffer).get('OEBPS/chapters/chap_0001.xhtml').toString(), /href="chap_0003.xhtml#B1"/)
})

test('a known source file with a missing anchor never jumps to an unrelated chapter', async () => {
  const chapters = [
    { files: ['Text/main.xhtml'], html: '<a href="refs.xhtml#B1">引用</a>' },
    { files: ['Text/refs.xhtml'], html: '<p id="B2">本章文献</p>' },
    { files: ['Text/other.xhtml'], html: '<p id="B1">其他文献</p>' },
  ]
  await assert.rejects(buildEpub({
    bookId: 'fixture', info: {}, chapters, readChapter: ({ html }) => ({ html }),
  }), /书内链接无法解析/)
})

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

test('a WeRead copyright page keeps its text and uses the combined CSS shard', async () => {
  const style = '.copyright-basemap { margin: 0; }'
  const result = await buildEpub({
    bookId: 'copyright-fixture',
    info: { title: '版权页回归' },
    chapters: [{ title: '版权信息' }, { title: '正文' }],
    readChapter: ({ title }) => ({
      html: title === '版权信息' ? `<html><head><title/>
        <link href="../Styles/stylesheets.css" rel="stylesheet"/>
        <link href="../Styles/background_styles.css" rel="stylesheet"/>
        <style>.newContentCR { margin: 1em; }</style>
        </head><body class="copyright-basemap"><p class="newContentCR">出版信息</p></body></html>` :
        `<html><head><link href="../Styles/stylesheets.css" rel="stylesheet"/>
        <link href="../Styles/background_styles.css" rel="stylesheet"/></head><body>
        <link href="../Styles/stylesheets.css" rel="stylesheet"/><meta name="wr-page-type" content="section"/>
        <meta name="wr-page-type2" content="chapter"/><p>章节内容</p></body></html>`,
      style,
    }),
  })
  const files = zipContents(result.buffer)
  const chapter = files.get('OEBPS/chapters/chap_0001.xhtml').toString()
  assert.match(chapter, /<body class="copyright-basemap"><p class="newContentCR">出版信息<\/p><\/body>/)
  assert.deepEqual(chapter.match(/<link\b[^>]+>/g), ['<link href="../styles/res_0001.css" rel="stylesheet" />'])
  assert.equal(files.get('OEBPS/styles/res_0001.css').toString(), style)
  assert.ok(inspectStyles(chapter).includes('.newContentCR { margin: 1em; }'))
  const body = files.get('OEBPS/chapters/chap_0002.xhtml').toString()
  assert.deepEqual(body.match(/<link\b[^>]+>/g), ['<link href="../styles/res_0001.css" rel="stylesheet" />'])
  assert.doesNotMatch(body, /wr-page-type/)
  assert.match(body, /<p>章节内容<\/p>/)
})

test('relative WeRead images use the legacy CDN and its same-file storage redirect', async (t) => {
  const requested = []
  let storageStatus = 200
  let redirectPath = '/123456/Figure%201.png'
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const url = new URL(input)
    requested.push(url.origin + url.pathname)
    assert.equal(init.headers.Cookie, undefined)
    assert.equal(init.redirect, 'manual')
    if (url.hostname === 'res.weread.qq.com') {
      return new Response(null, {
        status: 302, headers: { location: 'https://wrco-40036.sh.gfp.tencent-cloud.com' + redirectPath + '?sign=fixture' },
      })
    }
    return new Response(storageStatus === 200 ? PNG : '', { status: storageStatus, headers: { 'content-type': 'image/png' } })
  })
  const options = {
    bookId: '123456', info: { title: '相对图片测试' }, cookie: 'test-sentinel',
    chapters: [{ title: '插图' }],
    readChapter: () => ({ html: '<p><img src="../Images/Figure%201.png" alt="图"></p>' }),
  }
  const epub = await buildEpub(options)
  assert.deepEqual(requested, [
    'https://res.weread.qq.com/wrepub/web/123456/Figure%201.png',
    'https://wrco-40036.sh.gfp.tencent-cloud.com/123456/Figure%201.png',
  ])
  assert.deepEqual(zipContents(epub.buffer).get('OEBPS/images/res_0001.png'), PNG)

  storageStatus = 404
  const missing = await buildEpub(options)
  const chapter = zipContents(missing.buffer).get('OEBPS/chapters/chap_0001.xhtml').toString()
  assert.match(chapter, /<span>〔原图缺失：图〕<\/span>/)
  assert.ok(!chapter.includes('<img'))
  assert.equal(missing.imageCount, 0)
  assert.deepEqual(missing.warnings, ['微信读书源站缺失 1 处插图，已在原位置标记'])

  redirectPath = '/another-book/Figure%201.png'
  requested.length = 0
  await assert.rejects(buildEpub(options), /不在微信读书 HTTPS 白名单/)
  assert.equal(requested.length, 1)
})

test('EPUB re-reads a chapter with malformed markup before packaging', async () => {
  let reads = 0
  const options = {
    bookId: 'markup-retry', info: { title: '测试' }, chapters: [{ title: '正文' }],
    readChapter: () => ({ html: ++reads === 1 ? `<p bad"attr="">损坏</p>` : '<p>完整正文</p>' }),
  }
  const output = await buildEpub(options)
  assert.equal(reads, 2)
  assert.match(zipContents(output.buffer).get('OEBPS/chapters/chap_0001.xhtml').toString(), /<p>完整正文<\/p>/)
  await assert.rejects(buildEpub({
    ...options, readChapter: () => ({ html: `<p bad"attr="">损坏</p>` }),
  }), /EPUB 校验失败/)
})

test('a cover with a UUID filename uses the bookshelf cover only if the original is missing', async (t) => {
  const original = 'https://res.weread.qq.com/wrepub/web/123456/81dfe4e9-a3a2-46f7-ab0f-e4d59cad5322.png'
  const cover = 'https://wfqqreader-123.image.myqcloud.com/shelf-cover.png'
  const requested = []
  let originalStatus = 404
  t.mock.method(globalThis, 'fetch', async (input) => {
    const url = String(input)
    requested.push(url)
    if (url === original && originalStatus === 404) return new Response(null, { status: 404 })
    assert.ok(url === original || url === cover)
    return new Response(PNG, { headers: { 'content-type': 'image/png' } })
  })

  const options = {
    bookId: '123456',
    info: { title: '封面回归', cover },
    chapters: [{ title: '封面' }, { title: '正文' }],
    readChapter: ({ title }) => title === '封面'
      ? { html: '<img alt="封面" src="../Images/81dfe4e9-a3a2-46f7-ab0f-e4d59cad5322.png">' }
      : { html: '<p>正文已导出</p>' },
  }
  const output = await buildEpub(options)
  const files = zipContents(output.buffer)
  assert.deepEqual(requested, [original, cover])
  assert.deepEqual(files.get('OEBPS/images/res_0002.png'), PNG)
  assert.match(files.get('OEBPS/chapters/chap_0001.xhtml').toString(), /src="\.\.\/images\/res_0002\.png"/)
  assert.match(files.get('OEBPS/content.opf').toString(), /href="images\/res_0002\.png"[^>]+properties="cover-image"/)
  assert.match(files.get('OEBPS/chapters/chap_0002.xhtml').toString(), /正文已导出/)
  assert.deepEqual(output.warnings, ['原封面不可用，已使用微信读书书架封面'])

  requested.length = 0
  originalStatus = 200
  assert.deepEqual((await buildEpub(options)).warnings, [])
  assert.deepEqual(requested, [original])
})

test('an unavailable legacy CSS background does not prevent exporting a valid cover and body', async (t) => {
  const assetBase = 'https://res.weread.qq.com/wrepub/web/123456/'
  const cover = 'https://res.weread.qq.com/wrepub/CB_123456_sample.jpg'
  const storageCover = 'https://wrco-40036.sh.gfp.tencent-cloud.com/CB_123456/cover.jpg?sign=fixture'
  const requests = []
  let coverRedirect = storageCover
  const style = '.cover { background: url(../Images/missing.png) center no-repeat; background-image: url(../Images/valid.png); }'
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const url = String(input)
    requests.push(url)
    if (url === assetBase + 'missing.png') return new Response(null, { status: 404 })
    if (url === cover) return new Response(null, { status: 302, headers: { location: coverRedirect } })
    assert.ok(url === storageCover || url === assetBase + 'valid.png')
    assert.equal(init.headers.Cookie, undefined)
    return new Response(PNG, { headers: { 'content-type': 'image/png' } })
  })
  const options = {
    bookId: '123456',
    cookie: 'fixture-session',
    info: { title: '封面样式回归' },
    chapters: [{ title: '封面' }, { title: '正文' }],
    readChapter: ({ title }) => ({
      html: title === '封面' ? `<img src="${cover}" alt="封面">` : '<p>完整正文</p>',
      style,
    }),
  }
  const output = await buildEpub(options)
  const files = zipContents(output.buffer)
  const coverXml = files.get('OEBPS/chapters/chap_0001.xhtml').toString()
  const bodyXml = files.get('OEBPS/chapters/chap_0002.xhtml').toString()
  for (const chapter of [coverXml, bodyXml]) {
    const css = inspectStyles(chapter)[0]
    assert.match(css, /background: none center no-repeat/)
    assert.match(css, /background-image: url\("\.\.\/images\/res_\d+\.png"\)/)
    assert.doesNotMatch(css, /missing\.png/)
  }
  assert.match(coverXml, /<img src="\.\.\/images\/res_\d+\.png"/)
  assert.match(bodyXml, /完整正文/)
  assert.equal(output.imageCount, 2)
  assert.ok(requests.includes(storageCover))
  assert.equal(requests.filter((url) => url === assetBase + 'missing.png').length, 1)
  assert.deepEqual(output.warnings, ['微信读书源站的部分 CSS 背景图已失效，已移除失效引用'])
  coverRedirect = storageCover.replace('/CB_123456/', '/CB_654321/')
  await assert.rejects(buildEpub(options), /不在微信读书 HTTPS 白名单/)
  assert.ok(!requests.includes(coverRedirect))
})

test('stray XHTML body titles are repaired without removing SVG titles', () => {
  const xhtml = wrapChapterXhtml({
    title: '版权信息',
    bodyHtml: '<body><title></title><title>版权说明</title><svg><title>示意图</title></svg></body>',
  })
  assert.match(xhtml, /<body><span>版权说明<\/span><svg [^>]+><title>示意图<\/title><\/svg><\/body>/)
  assert.doesNotMatch(xhtml, /<title><\/title>/)
})

test('duplicate source anchors keep the first target and all chapter text', () => {
  const chapter = wrapChapterXhtml({
    title: '重复锚点',
    bodyHtml: '<h1><span id="first">第1章</span><span id="first">化学</span></h1><a href="#first">返回</a>',
  })
  assert.match(chapter, /<h1><span id="first">第1章<\/span><span>化学<\/span><\/h1><a href="#first">返回<\/a>/)
})
