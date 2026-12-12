// Dedicated executable: never compare argv[1] with import.meta.url.
import { writeFileSync, renameSync } from 'node:fs'
const [, , token, ready, nativePort] = process.argv
let server
function reportFailure(error) {
  const detail = String(error?.stack || error || 'unknown error')
    .replace(/[a-f0-9]{64}/gi, '[redacted]').slice(0, 4000)
  if (ready) {
    try { writeFileSync(ready + '.error', detail, {mode:0o600}) } catch {}
  }
  console.error('Weread startup failed:', detail)
}
try {
  if (!/^[a-f0-9]{64}$/.test(token || '') || !ready) throw new Error('Missing private launch configuration')
  const {createReaderServer} = await import('./server.mjs')
  const {createService} = await import('../src/service.js')
  const {withAndroidLogin} = await import('./login-flow.mjs')
  const {nativeLoginPoll} = await import('./native-login.mjs')
  const options = nativePort ? {poll:nativeLoginPoll(Number(nativePort),token)} : {}
  server = createReaderServer(withAndroidLogin(createService(), options), token)
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  writeFileSync(ready + '.tmp', JSON.stringify({port:server.address().port}), {mode:0o600})
  renameSync(ready + '.tmp', ready)
  server.on('error', error => { reportFailure(error); process.exitCode=1; server.close() })
} catch (error) {
  reportFailure(error)
  process.exitCode = 1
  if (server?.listening) server.close()
}
