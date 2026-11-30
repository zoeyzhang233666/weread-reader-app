import {test} from 'node:test'
import assert from 'node:assert/strict'
import {createReaderServer} from './server.mjs'
test('Android reader exposes only token-scoped reader API and serves the mobile UI',async()=>{
  const token='a'.repeat(64)
  const server=createReaderServer({status:()=>({loggedIn:true}),chapterRich:async(id,uid)=>({text:id+':'+uid}),logout:async()=>({ok:true})},token)
  await new Promise(r=>server.listen(0,'127.0.0.1',r))
  const base='http://127.0.0.1:'+server.address().port
  try{
    assert.equal((await fetch(base+'/api/status')).status,404)
    assert.equal((await fetch(base+'/'+token+'/mcp',{method:'POST'})).status,404)
    assert.equal((await fetch(base+'/'+token+'/')).status,200)
    assert.deepEqual(await (await fetch(base+'/'+token+'/api/status')).json(),{loggedIn:true})
    assert.deepEqual(await (await fetch(base+'/'+token+'/api/chapter?bookId=1&chapterUid=2')).json(),{text:'1:2'})
    assert.equal((await fetch(base+'/'+token+'/api/status',{headers:{origin:'https://example.com'}})).status,403)
    assert.equal((await fetch(base+'/'+token+'/reader.js')).status,200)
  }finally{await new Promise(r=>server.close(r))}
})
