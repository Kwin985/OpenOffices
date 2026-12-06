// v0.276 基准：Writer 待裁决修订计数。
//
// 旧口径每次调用都跑两遍 revisionRanges（revIns 一遍、revDel 一遍）并分配两个区间数组；
// 新口径 revisionCountIn 一次 descendants 扫描，只累加计数。
//
// 只量这枚纯计数函数，不冒充 React 重渲染/DOM 成本。另有一条「选区移动、doc 未变」
// 的口径：本轮 DocEditor 用 useMemo 按 doc 引用缓存，旧路径每次 render 都要重扫。

import { performance } from 'node:perf_hooks'
import { getSchema } from '@tiptap/core'
import { docExtensions } from '../src/lib/doc-schema.ts'
import { revisionCountIn, revisionRanges } from '../src/lib/revision-extension.ts'

const ROUNDS = 15
const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]

const schema = getSchema(docExtensions())
const ins = schema.marks.revIns?.create({ author: '甲', date: '2026-01-01' })
const del = schema.marks.revDel?.create({ author: '甲', date: '2026-01-01' })
if (!ins || !del) throw new Error('revIns/revDel mark 未注册')

// 每段 5000 枚文字节点，夹着 revIns/revDel；节点数足够让两次全树扫描显出差别
const PARAS = 8
const PER_PARA = 5000
const blocks = []
for (let r = 0; r < PARAS; r++) {
  const parts = []
  for (let i = 0; i < PER_PARA; i++) {
    const text = `t${r}_${i}`
    if (i % 7 === 0) parts.push(schema.text(text, ins))
    else if (i % 11 === 0) parts.push(schema.text(text, del))
    else parts.push(schema.text(text))
  }
  blocks.push(schema.node('paragraph', null, parts))
}
const doc = schema.node('doc', null, blocks)

const oldCount = () =>
  revisionRanges(doc, 'revIns').length + revisionRanges(doc, 'revDel').length

// 对拍
const a = oldCount()
const b = revisionCountIn(doc)
console.log(`节点 ${PARAS * PER_PARA} 枚，旧两遍计数 ${a} vs 新单遍计数 ${b} ${a === b ? '✓ 一致' : '✗ 不一致'}`)
if (a !== b) process.exitCode = 1

// 预热
oldCount()
revisionCountIn(doc)

const times = [[], []]
for (let r = 0; r < ROUNDS; r++) {
  for (const i of (r % 2 === 0 ? [0, 1, 1, 0] : [1, 0, 0, 1])) {
    const t = performance.now()
    if (i === 0) oldCount()
    else revisionCountIn(doc)
    times[i].push(performance.now() - t)
  }
}
const oldMs = median(times[0])
const newMs = median(times[1])
const drop = oldMs > 0 ? ((oldMs - newMs) / oldMs) * 100 : 0
console.log(`每次计数：改前 ${oldMs.toFixed(3)}ms → 本轮 ${newMs.toFixed(3)}ms，降幅 ${drop.toFixed(1)}%`)
console.log('选区移动、doc 引用未变：改前每次 render 重扫两遍 → 本轮 useMemo 命中 0 遍')
console.log('（只量修订计数本身，不是 React 重渲染或浏览器帧耗时）')
