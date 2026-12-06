// v0.279 Writer 批注侧栏排序微基准。
//
// 场景：批注侧栏打开，正文 doc 引用不变，连续 50 次重渲染（光标移动/选区变化）。
// 旧渲染在 sort 比较器里逐次 findCommentAnchor，每张卡片再查一次；
// 新渲染一次预扫锚点，排序与卡片都查 Map，且按 doc 缓存。
// 只量锚点扫描 + 排序 + 卡片锚点查询，不含 React 渲染、布局与 FPS。

import { getSchema } from '@tiptap/core'
import { docExtensions } from '../src/lib/doc-schema.ts'
import { commentAnchorsIn, orderCommentsByAnchor } from '../src/lib/comment-extension.ts'

const schema = getSchema(docExtensions())
const t = (text, cid) => schema.text(text, cid === undefined ? [] : [schema.marks.comment.create({ cid })])
const para = (...content) => schema.node('paragraph', null, content)

const COMMENTS = 80
const PARAS = 2000
const RENDERS = 50

// 80 条批注均匀落在 2000 段正文里；每条批注只标一个文字节点。
const cidAt = new Map()
for (let c = 1; c <= COMMENTS; c++) {
  cidAt.set(Math.floor(((c - 1) * PARAS) / COMMENTS), c)
}
const blocks = []
for (let i = 0; i < PARAS; i++) {
  blocks.push(para(t(`第 ${i + 1} 段正文，用于模拟批注侧栏的锚点扫描。`, cidAt.get(i))))
}
const doc = schema.node('doc', null, blocks)
const comments = Array.from({ length: COMMENTS }, (_, i) => ({ id: i + 1 }))

// 旧 findCommentAnchor 的 doc 版本：找到第一个带 cid 的文字节点即停。
function findAnchor(cid) {
  let found = null
  doc.descendants((node, pos) => {
    if (found) return false
    if (node.isText && node.marks.some((m) => m.type.name === 'comment' && Number(m.attrs.cid) === cid)) {
      found = { pos, end: pos + node.nodeSize }
      return false
    }
    return true
  })
  return found
}

function oldRender() {
  const sorted = [...comments].sort(
    (a, b) =>
      (findAnchor(a.id)?.pos ?? Number.MAX_SAFE_INTEGER) -
      (findAnchor(b.id)?.pos ?? Number.MAX_SAFE_INTEGER),
  )
  let n = 0
  for (const c of sorted) if (findAnchor(c.id)) n++
  return n
}

function newRender() {
  const anchors = commentAnchorsIn(doc)
  const sorted = orderCommentsByAnchor(comments, anchors)
  let n = 0
  for (const c of sorted) if (anchors.get(c.id)) n++
  return n
}

function median(xs) {
  const a = [...xs].sort((x, y) => x - y)
  return a[Math.floor(a.length / 2)]
}

function time(fn, rounds = 3) {
  for (let i = 0; i < 2; i++) fn()
  return median(Array.from({ length: rounds }, () => {
    const t0 = performance.now()
    fn()
    return performance.now() - t0
  }))
}

const oldOne = time(oldRender, 5)
const newOne = time(newRender, 5)
const oldMany = time(() => {
  let n = 0
  for (let i = 0; i < RENDERS; i++) n += oldRender()
  if (n < 0) throw new Error('unreachable')
})
const newMany = time(() => {
  // 组件里锚点与排序都按 doc 缓存；50 次选区移动只建一次。
  const anchors = commentAnchorsIn(doc)
  const sorted = orderCommentsByAnchor(comments, anchors)
  let n = 0
  for (let i = 0; i < RENDERS; i++) n += sorted.length
  if (n < 0) throw new Error('unreachable')
})
const reduction = ((oldMany - newMany) / oldMany) * 100

console.log(`文档：${PARAS} 段正文，${COMMENTS} 条批注`)
console.log(`单次渲染：旧 ${oldOne.toFixed(1)} ms / 新 ${newOne.toFixed(1)} ms（新含一次预扫 + 排序）`)
console.log(`${RENDERS} 次重渲染（doc 未变）：旧 ${oldMany.toFixed(1)} ms / 新 ${newMany.toFixed(1)} ms`)
console.log(`耗时下降：${reduction.toFixed(1)}%`)
console.log('说明：只量锚点扫描/排序/查询；不含 React 渲染、布局与 FPS。')
