// v0.249 守卫：把两个「底层已实现、UI 够不着」的能力接出来（修订计数 / 批注 cid 去重）。
// 跑法：npx vite-node scripts/test-dead-exports-ui.mjs

import fs from 'node:fs'
import { getSchema } from '@tiptap/core'
import { EditorState } from '@tiptap/pm/state'
import { docExtensions } from '../src/lib/doc-schema.ts'
import { revisionCount } from '../src/lib/revision-extension.ts'
import { usedCommentCids } from '../src/lib/comment-extension.ts'

const ok = []
const bad = []
const check = (n, c, extra = '') => (c ? ok : bad).push(n + (c || !extra ? '' : ` — ${extra}`))

const schema = getSchema(docExtensions())
// 两函数都只读 editor.state，测试里传最小形状即可（不建 DOM）
const asEditor = (state) => ({ state })

// ① revisionCount：造两段 revIns + 一段 revDel 的文档
const ins = schema.marks.revIns?.create({ author: '甲', date: '2026-01-01' })
const del = schema.marks.revDel?.create({ author: '甲', date: '2026-01-01' })
check('revIns/revDel mark 在 schema 里', !!ins && !!del)
let doc = schema.node('doc', null, [
  schema.node('paragraph', null, [
    schema.text('新', ins), schema.text('旧', del), schema.text('新2', ins), schema.text('正常'),
  ]),
])
let state = EditorState.create({ schema, doc })
check('revisionCount 数出 3 处', revisionCount(asEditor(state)) === 3, String(revisionCount(asEditor(state))))
// 无修订文档应为 0
state = EditorState.create({ schema, doc: schema.node('doc', null, [schema.node('paragraph', null, [schema.text('纯文本')])]) })
check('无修订为 0', revisionCount(asEditor(state)) === 0)

// ② usedCommentCids：正文里 1/3/3，应去重成 {1,3}
const cm = (id) => schema.marks.comment.create({ cid: id })
doc = schema.node('doc', null, [
  schema.node('paragraph', null, [schema.text('甲', cm(1)), schema.text('乙', cm(3)), schema.text('丙', cm(3))]),
])
state = EditorState.create({ schema, doc })
const used = usedCommentCids(asEditor(state))
check('usedCommentCids 去重', used.size === 2 && used.has(1) && used.has(3), JSON.stringify([...used]))
check('未用的 cid 不在集合', !used.has(2))

// ③ UI 接线断言
const ui = fs.readFileSync(new URL('../src/components/DocEditor.tsx', import.meta.url), 'utf8')
check('导入 revisionCountIn', ui.includes('revisionCountIn, revModeOnState'))
check('工具条显示待裁决数', ui.includes('接受修订${pendingRevs') && ui.includes('拒绝修订${pendingRevs'))
check('pendingRevs 按 doc 引用缓存', ui.includes('const revDoc = editor?.state.doc') && ui.includes('useMemo(() => (revDoc ? revisionCountIn(revDoc) : 0), [revDoc])'))
check('导入 usedCommentCids', /removeCommentMark,\s*usedCommentCids/.test(ui))
check('nextCid 取两处并集', ui.includes('const used = new Set(comments.map((c) => c.id))') && ui.includes('for (const id of usedCommentCids(editor)) used.add(id)'))
check('nextCid 找最小未用 id', ui.includes('while (used.has(id)) id++'))

for (const n of ok) console.log(`  ✓ ${n}`)
for (const n of bad) console.log(`  ✗ ${n}`)
console.log(`\n死导出接线：${ok.length} 通过 / ${bad.length} 失败`)
if (bad.length) process.exit(1)
