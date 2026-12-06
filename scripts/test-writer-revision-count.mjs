// v0.276 Writer 修订计数断言：单遍统计 + 按 doc 引用缓存。
//
// 旧口径 revisionCount = revisionRanges(revIns).length + revisionRanges(revDel).length，
// 每次工具栏重渲染都把整棵文档扫两遍；这里验证单遍统计与旧口径逐项一致，
// 并锁住 DocEditor 只在 doc 引用变化时重算（选区移动不再重扫）。

import fs from 'node:fs'
import { getSchema } from '@tiptap/core'
import { EditorState } from '@tiptap/pm/state'
import { docExtensions } from '../src/lib/doc-schema.ts'
import { revisionCount, revisionCountIn, revisionRanges } from '../src/lib/revision-extension.ts'

const ok = []
const bad = []
const check = (name, cond, extra = '') => (cond ? ok : bad).push(name + (extra ? ` — ${extra}` : ''))
const eq = (name, got, want) => check(name, got === want, `得到 ${JSON.stringify(got)} / 期望 ${JSON.stringify(want)}`)
const read = (p) => fs.readFileSync(new URL(p, import.meta.url), 'utf8')

const schema = getSchema(docExtensions())
const asEditor = (state) => ({ state })
const ins = schema.marks.revIns?.create({ author: '甲', date: '2026-01-01' })
const del = schema.marks.revDel?.create({ author: '甲', date: '2026-01-01' })
check('revIns/revDel mark 在 schema 里', !!ins && !!del)

const p = (...content) => schema.node('paragraph', null, content)
const docOf = (...blocks) => schema.node('doc', null, blocks)
const oldCount = (doc) => revisionRanges(doc, 'revIns').length + revisionRanges(doc, 'revDel').length

// ---- 1. 单遍口径与旧两遍相加逐项一致 --------------------------------
{
  const docs = [
    docOf(p(schema.text('纯文本'))),
    docOf(p(schema.text('新', ins), schema.text('旧', del), schema.text('新2', ins), schema.text('正常'))),
    docOf(
      p(schema.text('甲', ins), schema.text('乙')),
      p(schema.text('丙', del), schema.text('丁', del), schema.text('戊')),
    ),
    docOf(
      p(schema.text('嵌套', ins)),
      schema.node('blockquote', null, [p(schema.text('引文', del), schema.text('正文'))]),
      p(schema.text('尾', ins), schema.text('巴', del)),
    ),
  ]
  docs.forEach((doc, i) => {
    eq(`文档 ${i + 1} 单遍计数`, revisionCountIn(doc), oldCount(doc))
    eq(`文档 ${i + 1} revisionCount 委派`, revisionCount(asEditor(EditorState.create({ schema, doc }))), oldCount(doc))
  })
}

// ---- 2. 一枚文字同时挂两种修订：旧口径各数一次，新口径保持 ----------
{
  const both = docOf(p(schema.text('双', [ins, del]), schema.text('普通')))
  eq('双标记文字旧口径数 2', oldCount(both), 2)
  eq('双标记文字新口径数 2', revisionCountIn(both), 2)
  eq('双标记 revisionCount 仍为 2', revisionCount(asEditor(EditorState.create({ schema, doc: both }))), 2)
}

// ---- 3. 无修订 / 重复读不改变结果 ----------------------------------
{
  const clean = docOf(p(schema.text('甲')), p(schema.text('乙')))
  eq('无修订为 0', revisionCountIn(clean), 0)
  eq('重复读仍为 0', revisionCountIn(clean), 0)

  const marked = docOf(p(schema.text('一', ins), schema.text('二', del)))
  eq('重复读同一 doc 结果稳定', revisionCountIn(marked), 2)
  eq('第二次读仍稳定', revisionCountIn(marked), 2)
}

// ---- 4. 与旧口径对拍：30 份确定性混排文档 ---------------------------
{
  let seed = 0x27600001
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0
    return seed
  }
  let same = true
  let totalMarks = 0
  for (let k = 0; k < 30; k++) {
    const blocks = []
    for (let r = 0; r < 20; r++) {
      const parts = []
      for (let c = 0; c < 8; c++) {
        const pick = rand() % 3
        const mark = pick === 0 ? ins : pick === 1 ? del : undefined
        parts.push(mark ? schema.text(`t${k}_${r}_${c}`, mark) : schema.text(`t${k}_${r}_${c}`))
      }
      blocks.push(p(...parts))
    }
    const doc = docOf(...blocks)
    const want = oldCount(doc)
    const got = revisionCountIn(doc)
    totalMarks += want
    if (got !== want) {
      same = false
      check(`混排文档 ${k + 1} 与旧口径一致`, false, `得到 ${got} / 期望 ${want}`)
    }
  }
  check('30 份混排文档单遍口径全一致', same)
  check('混排样例覆盖到修订', totalMarks > 0, `总修订 ${totalMarks}`)
}

// ---- 5. DocEditor 接线：按 doc 引用缓存，不在每次 render 重扫 --------
{
  const src = read('../src/components/DocEditor.tsx')
  check('引入 revisionCountIn', /revisionCountIn, revModeOnState/.test(src))
  check('从 editor 取当前 doc 作缓存键', /const revDoc = editor\?\.state\.doc/.test(src))
  check('pendingRevs 走 useMemo + revisionCountIn',
    /const pendingRevs = useMemo\(\(\) => \(revDoc \? revisionCountIn\(revDoc\) : 0\), \[revDoc\]\)/.test(src))
  check('旧的每次 render 直接 revisionCount(editor) 已移除',
    !/const pendingRevs = editor \? revisionCount\(editor\) : 0/.test(src))
  check('导入 useMemo', /import \{ memo, useEffect, useMemo, useRef, useState/.test(src))
}

console.log(`通过 ${ok.length} 项` + (bad.length ? `，**失败 ${bad.length} 项**` : '，失败 0 项'))
for (const b of bad) console.log(`FAIL ${b}`)
if (bad.length) process.exitCode = 1
