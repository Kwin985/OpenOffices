// 一次性量化探针（v0.244）：docx 写手在大文档下的端到端耗时。
// 跑法：npx vite-node scripts/bench-docx-scale-probe.mjs
import { prosemirrorToDocxBytes } from '../src/lib/docx.ts'

const para = (i) => ({ type: 'paragraph', content: [{ type: 'text', text: `第 ${i} 段：这是一段用于规模基准的中文正文，含一些常见标点，以及 English words 混合排版。` }] })
const docOf = (n) => ({ type: 'doc', content: Array.from({ length: n }, (_, i) => para(i)) })

for (const n of [100, 1000, 5000, 20000]) {
  const doc = docOf(n)
  await prosemirrorToDocxBytes(doc)
  const t0 = performance.now()
  const bytes = await prosemirrorToDocxBytes(doc)
  const ms = performance.now() - t0
  console.log(`段落=${String(n).padStart(5)}  ${ms.toFixed(1).padStart(8)}ms  ${(bytes.length/1024).toFixed(0).padStart(5)}KB  (${(ms/n*1000).toFixed(1)}µs/段)`)
}
