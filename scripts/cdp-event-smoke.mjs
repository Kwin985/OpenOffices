import WebSocket from 'ws'

const pages = await fetch('http://127.0.0.1:9222/json/list').then((r) => r.json())
const target = pages.find((p) => p.type === 'page' && p.url.includes('127.0.0.1:8123'))
if (!target) throw new Error('smoke page not found')
const ws = new WebSocket(target.webSocketDebuggerUrl)
let seq = 0
const pending = new Map()
const send = (method, params = {}) => new Promise((resolve, reject) => {
  const id = ++seq
  pending.set(id, { resolve, reject })
  ws.send(JSON.stringify({ id, method, params }))
})
ws.on('message', (raw) => {
  const msg = JSON.parse(raw.toString())
  if (!msg.id) return
  const call = pending.get(msg.id)
  if (!call) return
  pending.delete(msg.id)
  if (msg.error) call.reject(new Error(msg.error.message))
  else call.resolve(msg.result)
})
await new Promise((r) => ws.on('open', r))
await send('Runtime.enable')
const ev = async (expression) => {
  const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.text)
  return r.result.value
}
await ev(`window.__ARTS_EMIT__('oof://open-paths', ['/imports/startup.pdf'])`)
await new Promise((r) => setTimeout(r, 6000))
console.log('tabs:', JSON.stringify((await ev('document.body.innerText')).slice(0, 160)))
console.log('hasPdf:', await ev('document.body.innerText.includes("startup.pdf")'))
console.log('pages:', await ev('document.querySelectorAll(".pdf-page, .pdf-canvas").length'))
ws.close()
