import fs from 'node:fs'
import path from 'node:path'
import WebSocket from 'ws'

const pdfSource = process.env.SMOKE_PDF || path.join(process.env.TEMP, 'artsoffice-smoke.pdf')
const pdfBase64 = fs.readFileSync(pdfSource).toString('base64')
const target = await fetch('http://127.0.0.1:9222/json/new?about:blank', { method: 'PUT' }).then((r) => r.json())
const ws = new WebSocket(target.webSocketDebuggerUrl)
let seq = 0
const pending = new Map()
const send = (method, params = {}) => new Promise((resolve, reject) => {
  const id = ++seq
  pending.set(id, { resolve, reject })
  ws.send(JSON.stringify({ id, method, params }))
})
const logs = []
ws.on('message', (raw) => {
  const msg = JSON.parse(raw.toString())
  if (msg.id) {
    const call = pending.get(msg.id)
    if (!call) return
    pending.delete(msg.id)
    if (msg.error) call.reject(new Error(msg.error.message))
    else call.resolve(msg.result)
    return
  }
  if (msg.method === 'Runtime.exceptionThrown') logs.push(`[exception] ${msg.params.exceptionDetails.text} ${msg.params.exceptionDetails.exception?.description ?? ''}`)
  if (msg.method === 'Runtime.consoleAPICalled' && ['error', 'warning'].includes(msg.params.type)) logs.push(`[console.${msg.params.type}] ${msg.params.args.map((a) => a.value ?? a.description ?? '').join(' ')}`)
})
await new Promise((r) => ws.on('open', r))
await send('Runtime.enable')
await send('Page.enable')

const pdfPath = '/imports/startup.xlsx'
const fake = `(() => {
  window.__FAKE_CALLS__ = [];
  const PDF_PATH = ${JSON.stringify(pdfPath)};
  const PDF_B64 = ${JSON.stringify(pdfBase64)};
  const PDF_BYTES = Uint8Array.from(atob(PDF_B64), (c) => c.charCodeAt(0));
  const XLSX_JSON = JSON.stringify({ sheets: [{ name: 'Sheet1', cells: [{ r: 0, c: 0, v: 'Hello from mock xlsx' }] }], warnings: [] });
  const cb = (id, data) => window.__ARTS_RESOLVE__ && window.__ARTS_RESOLVE__(id, JSON.stringify({ ok: true, data }));
  window.__ARTSOFFICE__ = {
    call(command, argsJson, callbackId) {
      let data = null;
      try {
        const args = JSON.parse(argsJson || '{}');
        window.__FAKE_CALLS__.push({ command, args });
        if (command === 'app.version') data = '0.356.0';
        else if (command === 'fs.exists') data = args.path === PDF_PATH ? 'true' : 'false';
        else if (command === 'fs.fileLen') data = args.path === PDF_PATH ? String(PDF_BYTES.length) : '0';
        else if (command === 'fs.readText') data = '';
        else if (command === 'fs.readBase64') {
          if (args.path !== PDF_PATH) data = '';
          else {
            const offset = Math.max(0, Number(args.offset) || 0);
            const length = Math.max(0, Number(args.length) || PDF_BYTES.length - offset);
            const slice = PDF_BYTES.subarray(offset, offset + length);
            let binary = '';
            for (let i = 0; i < slice.length; i += 0x8000) binary += String.fromCharCode(...slice.subarray(i, i + 0x8000));
            data = btoa(binary);
          }
        }
        else if (command === 'fs.writeBase64' || command === 'fs.writeText' || command === 'fs.mkdir' || command === 'fs.remove') data = null;
        else if (command === 'dialog.open') data = args.multiple ? JSON.stringify([PDF_PATH]) : PDF_PATH;
        else if (command === 'dialog.save') data = '/exports/out.pdf';
        else if (command === 'dialog.confirm') data = 'false';
        else if (command === 'window.isMaximized') data = 'false';
        else if (command === 'presenter.exists') data = 'false';
        else if (command === 'invoke') {
          const c = args.cmd;
          if (c === 'take_startup_files') data = JSON.stringify([PDF_PATH]);
          else if (c === 'read_xlsx') data = XLSX_JSON;
          else if (c === 'write_xlsx' || c === 'write_ods') data = JSON.stringify(['mock warning']);
          else if (c === 'file_len') data = String(PDF_BYTES.length);
          else if (c === 'ws_relay_start') data = '0';
          else if (c === 'ws_relay_running') data = 'false';
          else if (c === 'read_range') {
            const start = Math.max(0, Number(args.start) || 0);
            const len = Math.max(0, Number(args.len) || PDF_BYTES.length - start);
            const slice = PDF_BYTES.subarray(start, start + len);
            let binary = '';
            for (let i = 0; i < slice.length; i += 0x8000) binary += String.fromCharCode(...slice.subarray(i, i + 0x8000));
            data = btoa(binary);
          } else data = null;
        }
      } catch (e) { data = null; }
      setTimeout(() => cb(callbackId, data), 1);
    }
  };
})();`
await send('Page.addScriptToEvaluateOnNewDocument', { source: fake })
await send('Page.navigate', { url: 'http://127.0.0.1:8123/' })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const ev = async (expression) => {
  const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.text)
  return r.result.value
}
await sleep(9000)
console.log('home:', JSON.stringify((await ev('document.body.innerText')).slice(0, 400)))
console.log('canvases:', await ev('document.querySelectorAll("canvas").length'))
console.log('pdfPages:', await ev('document.querySelectorAll(".pdf-page, .pdf-canvas").length'))
console.log('fileLenType:', await ev('typeof window.__FAKE_CALLS__?.find(c => c.command === "fs.fileLen")?.args?.path'))
console.log('calls:', JSON.stringify(await ev('window.__FAKE_CALLS__?.slice(0, 18)')))
console.log('--- errors ---')
console.log(logs.slice(-30).join('\n') || '(none)')
ws.close()
