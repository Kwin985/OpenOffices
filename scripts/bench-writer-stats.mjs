// v0.279 Writer 统计面板缓存微基准。
//
// 场景：统计面板打开，光标在长文里连续移动 1000 次，正文 doc 引用不变。
// 旧接线每次重渲染都跑 fullDocStats(doc)；新接线按 doc 引用缓存全文统计。
// 只量全文统计（两次 textBetween + 文本块计数），不含 React 渲染、布局与 FPS。

import { getSchema } from '@tiptap/core'
import { docExtensions } from '../src/lib/doc-schema.ts'
import { fullDocStats } from '../src/lib/doc-stats.ts'

const schema = getSchema(docExtensions())
const heading = (text, level) => schema.node('heading', { level }, [schema.text(text)])
const para = (text) => schema.node('paragraph', null, [schema.text(text)])

// 100 个标题 + 2000 段正文，约 4 千个节点。
const HEADINGS = 100
const PARAS_PER_SECTION = 20
const blocks = []
for (let h = 0; h < HEADINGS; h++) {
  blocks.push(heading(`第 ${h + 1} 节`, (h % 4) + 1))
  for (let p = 0; p < PARAS_PER_SECTION; p++) {
    blocks.push(para(`第 ${h + 1} 节第 ${p + 1} 段正文，用于模拟统计面板的全文扫描。`))
  }
}
const doc = schema.node('doc', null, blocks)
const ITER = 300

function median(xs) {
  const a = [...xs].sort((x, y) => x - y)
  return a[Math.floor(a.length / 2)]
}

function time(fn, rounds = 3) {
  for (let i = 0; i < 3; i++) fn()
  return median(Array.from({ length: rounds }, () => {
    const t0 = performance.now()
    fn()
    return performance.now() - t0
  }))
}

// 旧接线：每次选区移动都重算全文。
const oldMs = time(() => {
  let n = 0
  for (let i = 0; i < ITER; i++) n += fullDocStats(doc).chars
  if (n < 0) throw new Error('unreachable')
})

// 新接线：同一 doc 引用只算一次，后续 999 次直接复用。
const newMs = time(() => {
  let cachedDoc = null
  let cached = null
  let n = 0
  for (let i = 0; i < ITER; i++) {
    if (doc !== cachedDoc) {
      cached = fullDocStats(doc)
      cachedDoc = doc
    }
    n += cached.chars
  }
  if (n < 0) throw new Error('unreachable')
})

const onceMs = time(() => fullDocStats(doc), 7)
const stats = fullDocStats(doc)
const reduction = ((oldMs - newMs) / oldMs) * 100

console.log(`文档：${HEADINGS} 个标题 + ${HEADINGS * PARAS_PER_SECTION} 段正文（约 ${(HEADINGS * PARAS_PER_SECTION * 2 + HEADINGS).toLocaleString('en-US')} 个节点）`)
console.log(`统计结果：${stats.words} 词 / ${stats.chars} 字符 / ${stats.blocks} 个文本块`)
console.log(`单次 fullDocStats：${onceMs.toFixed(3)} ms`)
console.log(`旧接线 · ${ITER} 次选区移动：${oldMs.toFixed(1)} ms（统计 ${ITER} 次）`)
console.log(`新接线 · ${ITER} 次选区移动：${newMs.toFixed(1)} ms（统计 1 次）`)
console.log(`统计耗时下降：${reduction.toFixed(1)}%`)
console.log('说明：只量全文统计；不含 React 渲染、布局与 FPS。')
