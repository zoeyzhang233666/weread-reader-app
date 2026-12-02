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

import {withAndroidLogin,networkIssue} from './login-flow.mjs'
test('Android login retries transient poll and verification failure without discarding QR confirmation',async()=>{
  let calls=0, verifies=0, saved='', reloaded=0
  const err=()=>new TypeError('fetch failed',{cause:{code:'ECONNRESET'}})
  const service=withAndroidLogin({startQr:async()=>({uid:'test',expiresInSec:180}),status:()=>{reloaded++},logout:async()=>({ok:true})},{
    poll:async()=>{calls++;if(calls===1)throw err();return {status:'ok',info:{vid:'1',skey:'test-only'}}},
    finish:async(info,{getUser})=>{assert.equal(info.vid,'1');return (await getUser()).cookie},
    verify:async()=>{verifies++;if(verifies===1)throw err();return {cookie:'verified-test-cookie'}},
    persist:cookie=>{saved=cookie},
  })
  await service.startQr()
  const poll=await service.waitQr({uid:'test'})
  assert.equal(poll.status,'retry')
  assert.equal(poll.phase,'poll')
  const verify=await service.waitQr({uid:'test'})
  assert.equal(verify.status,'retry')
  assert.equal(verify.confirmed,true)
  assert.equal(saved,'')
  const ok=await service.waitQr({uid:'test'})
  assert.equal(ok.status,'ok')
  assert.equal(calls,2)
  assert.equal(saved,'verified-test-cookie')
  assert.equal(reloaded,1)
  assert.equal((await service.waitQr({uid:'test'})).status,'ok')
  await service.logout()
  assert.equal((await service.waitQr({uid:'test'})).status,'expired')
  assert.equal(networkIssue(err()),'ECONNRESET')
})

import {createServer as createTcpServer} from 'node:net'
import {nativeLoginPoll} from './native-login.mjs'
test('Android native bridge protocol maps successful confirmation and timeout without exposing token',async()=>{
  const token='c'.repeat(64);let calls=0
  const bridge=createTcpServer(socket=>{
    let buffer=''
    socket.on('data',data=>{
      buffer+=data
      if(!buffer.includes('\n'))return
      const req=JSON.parse(buffer.split('\n')[0])
      assert.equal(req.token,token);assert.equal(req.uid,'test-qr')
      calls++
      socket.end(JSON.stringify(calls===1?{error:'ETIMEDOUT'}:{status:200,data:{vid:'1',skey:'test-only'}})+'\n')
    })
  })
  await new Promise(r=>bridge.listen(0,'127.0.0.1',r))
  try{
    const poll=nativeLoginPoll(bridge.address().port,token)
    assert.equal((await poll('test-qr')).status,'pending')
    const result=await poll('test-qr')
    assert.equal(result.status,'ok')
    assert.equal(result.info.vid,'1')
  }finally{await new Promise(r=>bridge.close(r))}
})
