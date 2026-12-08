import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { getChapterContent } from '../src/weread/client.js'

const options = { bookInfo: { format: 'epub' }, verifyShards: true }

function signed(body) {
  return createHash('md5').update(body).digest('hex').toUpperCase() + body
}

function mockShards(t, styleResponse, bodyResponse = (_count, _shard, packet) => new Response(packet)) {
  const html = '<body><p>Recovery fixture.</p></body>'
  const payload = '!' + Buffer.from(html).toString('base64') + '\0\0\0\0'
  const length = Math.ceil(payload.length / 3)
  const bodyShards = [payload.slice(0, length), payload.slice(length, 2 * length), '', payload.slice(2 * length)]
  let styleCalls = 0
  const bodyCalls = []
  t.mock.method(globalThis, 'fetch', async (url) => {
    const shard = Number(new URL(url).pathname.at(-1))
    if (shard === 2) return styleResponse(++styleCalls)
    bodyCalls.push(shard)
    return bodyResponse(bodyCalls.filter((item) => item === shard).length, shard, signed(bodyShards[shard]))
  })
  return { html, styleCalls: () => styleCalls, bodyCalls }
}

function recordRetryDelays(t) {
  const delays = []
  t.mock.method(globalThis, 'setTimeout', (callback, delay) => {
    delays.push(delay)
    queueMicrotask(callback)
  })
  return delays
}

test('EPUB export retries only the stylesheet shard after a checksum mismatch', async (t) => {
  const css = 'body { margin: 0; }'
  const packet = signed('!' + Buffer.from(css).toString('base64') + '\0\0\0\0')
  const fixture = mockShards(t, (calls) => new Response(calls === 1 ? packet + 'corrupt' : packet))
  const chapter = await getChapterContent('fixture-session', 'fixture-book', 250, options)
  assert.equal(chapter.html, fixture.html)
  assert.equal(chapter.style, css)
  assert.equal(fixture.styleCalls(), 2)
  assert.deepEqual(fixture.bodyCalls.sort(), [0, 1, 3])
})

test('a persistently corrupt style shard fails after bounded retries', async (t) => {
  const delays = recordRetryDelays(t)
  const fixture = mockShards(t, () => new Response(signed('invalid') + 'corrupt'))
  await assert.rejects(getChapterContent('fixture-session', 'fixture-book', 250, options), /章节样式分片校验失败，已尝试 7 次/)
  assert.equal(fixture.styleCalls(), 7)
  assert.deepEqual(delays, [250, 500, 1000, 4000, 12000, 30000])
})

test('the export recovers the full chapter after four failed e_3 responses', async (t) => {
  const delays = recordRetryDelays(t)
  const updates = []
  const fixture = mockShards(t, () => new Response(signed('')), (count, shard, packet) => {
    if (shard !== 3 || count >= 5) return new Response(packet)
    if (count === 1) return new Response('unsigned')
    if (count === 4) return new Response(null, { status: 429, headers: { 'retry-after': '5' } })
    return new Response(packet + 'corrupt')
  })

  const result = await getChapterContent('fixture-session', 'fixture-book', 298, {
    ...options,
    onShardRetry: (update) => updates.push(update),
  })
  assert.equal(result.html, fixture.html)
  assert.deepEqual(fixture.bodyCalls, [0, 1, 3, 3, 3, 3, 3])
  assert.equal(fixture.styleCalls(), 1)
  assert.deepEqual(delays, [250, 500, 1000, 5000])
  assert.deepEqual(updates, [{ shard: 'e_3', attempt: 5, attempts: 7, delay: 5000 }])
})

test('an expired login fails immediately and an explicitly empty style packet is valid', async (t) => {
  const fixture = mockShards(t, (calls) =>
    calls === 1 ? Response.json({ errCode: -2012 }) : new Response(signed('')))
  await assert.rejects(getChapterContent('fixture-session', 'fixture-book', 250, options), /重新扫码登录/)
  assert.equal(fixture.styleCalls(), 1)
  const chapter = await getChapterContent('fixture-session', 'fixture-book', 250, options)
  assert.equal(chapter.html, fixture.html)
  assert.equal(chapter.style, '')
  assert.equal(fixture.styleCalls(), 2)
})
