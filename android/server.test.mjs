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

import { mkdtemp, symlink, readFile, rm, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'
import { once } from 'node:events'

test('real reader entry starts and stays reachable even via a symlinked Android-style path', { timeout: 20000 }, async () => {
  const dir=await mkdtemp(join(tmpdir(),'weread-start-'))
  let child
  try {
    const home=join(dir,'home')
    await mkdir(home)
    const real=dirname(fileURLToPath(import.meta.url))
    const alias=join(dir,'android-alias')
    await symlink(real,alias,'dir')
    const ready=join(dir,'ready.json')
    const token='b'.repeat(64)
    child=spawn(process.execPath,[join(alias,'start-reader.mjs'),token,ready],{env:{...process.env,HOME:home},stdio:['ignore','ignore','pipe']})
    let stderr=''
    child.stderr.on('data',chunk=>stderr+=chunk)
    let exited=false
    child.once('exit',()=>{exited=true})
    let info
    for(let i=0;i<100;i++){
      if(exited)throw Error('Reader exited before startup: '+stderr)
      try{info=JSON.parse(await readFile(ready,'utf8'));break}catch{}
      await new Promise(r=>setTimeout(r,100))
    }
    assert.ok(info?.port,'Reader did not publish startup port: '+stderr)
    const base='http://127.0.0.1:'+info.port+'/'+token+'/'
    assert.equal((await fetch(base)).status,200)
    assert.equal((await (await fetch(base+'api/status')).json()).loggedIn,false)
    assert.equal(exited,false)
  }finally{
    if(child&&child.exitCode===null&&child.signalCode===null){const done=once(child,'exit');child.kill();await done}
    await rm(dir,{recursive:true,force:true})
  }
})
