import { createConnection } from 'node:net'
import { classifyLoginInfo } from '../src/weread/login.js'

// Android-native HTTPS transport for the single long-poll endpoint.
// The process-private token authenticates the local bridge; nothing is exposed to WebView.
export function nativeLoginPoll(port, token) {
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !/^[a-f0-9]{64}$/.test(token)) throw Error('Invalid native login bridge configuration')
  return async (uid, {otp=''}={}) => {
    const result=await new Promise((resolve,reject)=>{
      const socket=createConnection({host:'127.0.0.1',port})
      let raw='',settled=false
      function done(error,value){
        if(settled)return
        settled=true
        socket.destroy()
        if(error)reject(error);else resolve(value)
      }
      socket.setEncoding('utf8')
      socket.setTimeout(65000,()=>done(Object.assign(Error('Native login timeout'),{code:'ETIMEDOUT'})))
      socket.on('connect',()=>socket.write(JSON.stringify({token,uid:String(uid),otp:String(otp)})+'\n'))
      socket.on('data',chunk=>{
        raw+=chunk
        if(raw.length>1048576)return done(Error('Native login response too large'))
        const end=raw.indexOf('\n')
        if(end>=0){try{done(null,JSON.parse(raw.slice(0,end)))}catch(error){done(error)}}
      })
      socket.on('error',error=>done(error))
      socket.on('close',()=>done(Object.assign(Error('Native login connection closed'),{code:'ECONNABORTED'})))
    })
    if(result.error){
      const code=String(result.error)
      if(code==='ETIMEDOUT')return {status:'pending'}
      throw Object.assign(Error('Android native login request failed'),{code})
    }
    if(result.status===401||result.status===403)return {status:'error',error:'微信读书拒绝登录查询（HTTP '+result.status+'），请重新扫码。'}
    if(result.status<200||result.status>=300)return {status:'pending',error:'微信读书 HTTP '+result.status}
    if(!result.data||typeof result.data!=='object')return {status:'pending',error:'微信读书返回了非 JSON 响应'}
    return classifyLoginInfo(result.data)
  }
}
