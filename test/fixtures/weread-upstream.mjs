import { createHash } from 'node:crypto'
import { calcHash } from '../../src/weread/sign.js'

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aG1sAAAAASUVORK5CYII=', 'base64')
const good = 'book-good'
const bad = 'book-bad'
const style = '/* <h6>六级标题 & ]]> */ table { border-collapse: collapse; }'
let fixtureReads = 0
let styleReads = 0

function encrypted(text) {
  // A zero-valued trailer makes the shard transform swap each position with itself.
  return '!' + Buffer.from(text).toString('base64') + '\0\0\0\0'
}

function signed(text) {
  return createHash('md5').update(text).digest('hex').toUpperCase() + text
}

globalThis.fetch = async (input, init = {}) => {
  const url = new URL(input)
  const data = init.body ? JSON.parse(init.body) : {}
  if (url.hostname !== 'weread.qq.com') throw new Error('Unexpected test host')
  if (url.pathname === '/web/shelf/sync') {
    return Response.json({
      books: [{ bookId: good, title: '复合材料与测试', format: 'epub' }, { bookId: bad, title: '资源缺失回归', format: 'epub' }],
    })
  }
  if (url.pathname === '/web/book/info') {
    const bookId = url.searchParams.get('bookId')
    return Response.json({ bookId, title: bookId === good ? '复合材料与测试' : '资源缺失回归', format: 'epub', author: '测试' })
  }
  if (url.pathname === '/web/book/chapterInfos') {
    return Response.json({ data: [{
      bookId: data.bookIds[0],
      updated: [{ chapterUid: 1, title: '正文', level: 1 }, { chapterUid: 2, title: '附录', level: 2 }],
    }] })
  }
  if (url.pathname.startsWith('/web/book/chapter/e_')) {
    const broken = data.b === calcHash(bad)
    const src = broken ? 'missing.png' : 'fixture.png'
    const html = `<html><head><link rel="stylesheet" href="../Styles/stylesheet.css" type="text/css"></head><body class=test><h2>复合材料</h2><p>SiO<sub>2</sub> &nbsp; 材料</p><table><tr><td>数据<td>70%</table><img width="70%" src="https://weread.qq.com/${src}?a=1&b=2"></body></html>`
    const cipher = encrypted(html)
    const size = Math.ceil(cipher.length / 3)
    const chars = [
      cipher.slice(0, size), cipher.slice(size, 2 * size), encrypted(style), cipher.slice(2 * size),
    ]
    const shard = Number(url.pathname.at(-1))
    const packet = signed(chars[shard])
    if (shard === 2 && !broken && styleReads++ === 0) return new Response(packet + 'corrupted')
    return new Response(packet)
  }
  if (url.pathname === '/fixture.png') {
    if (fixtureReads++ === 0) return new Response('', { status: 503 })
    return new Response(png, { headers: { 'content-type': 'image/png' } })
  }
  if (url.pathname === '/missing.png') return new Response('', { status: 404 })
  throw new Error('Unexpected test request ' + url.pathname)
}
