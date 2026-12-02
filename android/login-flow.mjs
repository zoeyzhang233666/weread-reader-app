import { pollLoginInfo, finishLoginFromInfo, refreshCookie } from '../src/weread/login.js'
import { getUser } from '../src/weread/client.js'
import { saveSession } from '../src/store.js'

// Only expose a safe transport error code; never return credentials or raw URLs.
export function networkIssue(error) {
  const code = String(error?.cause?.code || error?.code || error?.name || '')
  if (/^(?:UND_ERR_[A-Z_]+|E[A-Z0-9_]+|CERT_[A-Z_]+|UNABLE_TO_[A-Z_]+|SELF_SIGNED_CERT_IN_CHAIN|DEPTH_ZERO_SELF_SIGNED_CERT|AbortError|TimeoutError)$/.test(code)) return code
  if (/fetch failed|network|timeout|aborted/i.test(String(error?.message || ''))) return 'NETWORK_ERROR'
  return ''
}

export function withAndroidLogin(service, {
  poll = pollLoginInfo,
  finish = finishLoginFromInfo,
  verify = getUser,
  refresh = refreshCookie,
  persist = cookie => saveSession({cookie, cookieUpdatedAt:Date.now()}),
  now = Date.now,
} = {}) {
  let active = null
  let generation = 0
  const response = (status, phase, error, confirmed = false) => ({status, phase, error, confirmed})
  async function advance(entry, otp) {
    const current = () => active === entry && generation === entry.generation
    if (entry.done) return {status:'ok', loggedIn:true}
    if (now() > entry.expiresAt) return response('expired','poll','二维码或确认会话已过期，请刷新。')
    if (!entry.info) {
      let result
      try {
        result = await poll(entry.uid, {otp, timeoutMs:60000})
      } catch (error) {
        const code = networkIssue(error)
        return response(code?'retry':'error','poll',code?'扫码确认网络暂时失败（'+code+'），正在重试原二维码。':'扫码确认查询失败，请刷新二维码。')
      }
      if (!current()) return response('expired','poll','登录会话已更换。')
      if (result.status !== 'ok') return {...result, phase:'poll'}
      // The upstream confirmation may be single-use. Keep it in memory until verified.
      entry.info = result.info
      entry.expiresAt = now() + 120000
    }
    try {
      const cookie = await finish(entry.info, {getUser:verify, refresh})
      if (!current()) return response('expired','verify','登录会话已更换。')
      if (!cookie) return response('error','verify','微信读书未返回有效登录凭证。',true)
      persist(cookie)
      service.status() // refresh the shared service's in-memory session
      entry.info = null
      entry.done = true
      return {status:'ok', loggedIn:true}
    } catch (error) {
      const code = networkIssue(error)
      if (code) return response('retry','verify','微信已确认，正在重新验证登录（'+code+'）。',true)
      return response('error','verify','微信已确认，但登录凭证验证失败，请重新扫码。',true)
    }
  }
  return {
    ...service,
    async startQr() {
      const id = ++generation
      active = null
      const qr = await service.startQr()
      if (generation !== id) throw new Error('二维码已刷新')
      active = {uid:String(qr.uid),generation:id,expiresAt:now()+(Number(qr.expiresInSec)||180)*1000,info:null,done:false,inflight:null}
      return qr
    },
    async waitQr({uid, otp=''}={}) {
      const entry=active
      if (!entry || entry.uid !== String(uid)) return response('expired','poll','二维码会话不存在，请刷新。')
      if (entry.inflight) return entry.inflight
      entry.inflight=advance(entry,String(otp||''))
      try { return await entry.inflight } finally { entry.inflight=null }
    },
    async logout() {
      generation++
      active=null
      return service.logout()
    },
  }
}
