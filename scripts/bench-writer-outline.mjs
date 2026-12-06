// v0.278 Writer 结构图缓存微基准。
//
// 场景：导航窗格打开，光标在长文里连续移动 1000 次，正文 doc 引用不变。
// 旧接线每次重渲染都跑 outlineOf(doc)；新接线按 doc 引用缓存。
// 只量标题清单构建（doc.descendants），不含 React 渲染、布局与 FPS。

import { getSchema } from '@tiptap/core'
import { docExtensions } from '../src/lib/doc-schema.ts'
import { outlineOf } from '../src/lib/outline.ts'

const schema = getSchema(docExtensions())
const heading = (text, level) => schema.node('heading', { level }, [schema.text(text)])
const para = (text) => schema.node('paragraph', null, [schema.text(text)])

// 120 个标题 + 每节 600 段正文，约 14.4 万个节点（段落与文字各算一枚）。
const HEADINGS = 120
const PARAS_PER_SECTION = 600
const blocks = []
for (let h = 0; h < HEADINGS; h++) {
  blocks.push(heading(`第 ${h + 1} 节`, (h % 4) + 1))
  for (let p = 0; p < PARAS_PER_SECTION; p++) {
    blocks.push(para(`第 ${h + 1} 节第 ${p + 1} 段正文，用于模拟长文档的标题扫描成本。`))
  }
}
const doc = schema.node('doc', null, blocks)
const ITER = 1000

function median(xs) {
  const a = [...xs].sort((x, y) => x - y)
  return a[Math.floor(a.length / 2)]
}

function time(fn, rounds = 5) {
  for (let i = 0; i < 3; i++) fn() // 预热 JIT
  return median(Array.from({ length: rounds }, () => {
    const t0 = performance.now()
    fn()
    return performance.now() - t0
  }))
}

// 旧接线：每次选区移动都重建。
const oldMs = time(() => {
  let n = 0
  for (let i = 0; i < ITER; i++) n += outlineOf(doc).length
  if (n < 0) throw new Error('unreachable')
})

// 新接线：同一 doc 引用只建一次，后续 999 次直接复用。
const newMs = time(() => {
  let cachedDoc = null
  let cached = []
  let n = 0
  for (let i = 0; i < ITER; i++) {
    if (doc !== cachedDoc) {
      cached = outlineOf(doc)
      cachedDoc = doc
    }
    n += cached.length
  }
  if (n < 0) throw new Error('unreachable')
})

const onceMs = time(() => outlineOf(doc), 7)
const list = outlineOf(doc)
const reduction = ((oldMs - newMs) / oldMs) * 100

console.log(`文档：${HEADINGS} 个标题 + ${HEADINGS * PARAS_PER_SECTION} 段正文（约 ${(HEADINGS * PARAS_PER_SECTION * 2 + HEADINGS).toLocaleString('en-US')} 个节点）`)
console.log(`标题清单：${list.length} 项`)
console.log(`单次 outlineOf：${onceMs.toFixed(3)} ms`)
console.log(`旧接线 · ${ITER} 次选区移动：${oldMs.toFixed(1)} ms（扫描 ${ITER} 次）`)
console.log(`新接线 · ${ITER} 次选区移动：${newMs.toFixed(1)} ms（扫描 1 次）`)
console.log(`构建耗时下降：${reduction.toFixed(1)}%`)
console.log('说明：只量标题清单构建；不含 React 渲染、布局与 FPS。')
