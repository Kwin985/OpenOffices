// v0.278 Writer 结构图缓存断言：导航开着时按 doc 引用复用标题清单。
//
// 导航窗格打开后，每次 selectionUpdate 都重渲染；旧写法在渲染期直接
// `outlineOf(editor.state.doc)`，光标每动一次都全树扫一遍。这里验证标题清单
// 的既有口径不变，并锁住 DocEditor 的 useMemo 只依赖 navOpen / revDoc。

import fs from 'node:fs'
import { getSchema } from '@tiptap/core'
import { docExtensions } from '../src/lib/doc-schema.ts'
import { outlineOf, activeOutlinePos } from '../src/lib/outline.ts'

const ok = []
const bad = []
const check = (name, cond, extra = '') => (cond ? ok : bad).push(name + (extra ? ` — ${extra}` : ''))
const eq = (name, got, want) => check(name, got === want, `得到 ${JSON.stringify(got)} / 期望 ${JSON.stringify(want)}`)
const read = (p) => fs.readFileSync(new URL(p, import.meta.url), 'utf8')

const schema = getSchema(docExtensions())
const heading = (text, level) => schema.node('heading', { level }, text ? [schema.text(text)] : [])
const para = (...content) => schema.node('paragraph', null, content)
const docOf = (...blocks) => schema.node('doc', null, blocks)

// ---- 1. 标题清单口径不变 ------------------------------------------------
{
  const d = docOf(
    heading('第一章', 1),
    para(schema.text('正文')),
    heading('1.1 小节', 2),
    heading('', 3),
    heading('超档标题', 9),
    heading('   ', 2),
    heading('末章', 4),
  )
  const list = outlineOf(d)
  eq('标题数量（空标题/空白标题不计）', list.length, 4)
  eq('层级 1 保留', list[0].level, 1)
  eq('层级 2 保留', list[1].level, 2)
  eq('层级 9 收到 4', list[2].level, 4)
  eq('层级 4 保留', list[3].level, 4)
  eq('超档标题仍保留文本', list[2].text, '超档标题')
  eq('文本原样', list[0].text, '第一章')
  check('位置按文档顺序递增', list.every((h, i) => i === 0 || h.pos > list[i - 1].pos), JSON.stringify(list.map((h) => h.pos)))
}

// ---- 2. 光标落在哪一节 --------------------------------------------------
{
  const d = docOf(para(schema.text('前言')), heading('甲', 1), para(schema.text('一')), heading('乙', 2), para(schema.text('二')))
  const list = outlineOf(d)
  eq('第一个标题之前为 -1', activeOutlinePos(list, list[0].pos - 1), -1)
  eq('正好在第一个标题上命中甲', activeOutlinePos(list, list[0].pos), list[0].pos)
  eq('两标题之间仍命中甲', activeOutlinePos(list, list[0].pos + 1), list[0].pos)
  eq('第二个标题上命中乙', activeOutlinePos(list, list[1].pos), list[1].pos)
}

// ---- 3. 无标题 / 空文档 ------------------------------------------------
{
  eq('无标题文档为空清单', JSON.stringify(outlineOf(docOf(para(schema.text('正文'))))), '[]')
  eq('空文档为空清单', JSON.stringify(outlineOf(docOf(para()))), '[]')
  eq('空清单的光标位置为 -1', activeOutlinePos([], 10), -1)
}

// ---- 4. DocEditor 接线：按 doc 引用缓存 ---------------------------------
{
  const src = read('../src/components/DocEditor.tsx')
  check('导航关闭 / 无 doc 时直接返回空清单',
    /if \(!navOpen \|\| !revDoc\) return \[\]/.test(src))
  check('缓存工厂只在 doc 上跑 outlineOf',
    /return outlineOf\(revDoc\)/.test(src))
  check('useMemo 依赖 navOpen 与 revDoc',
    /const outline = useMemo\(\(\) => \{[\s\S]{0,220}\}, \[navOpen, revDoc\]\)/.test(src))
  check('activeOutline 复用缓存清单',
    /const activeOutline = navOpen \? activeOutlinePos\(outline, editor\.state\.selection\.from\) : -1/.test(src))
  check('旧的渲染期直接 outlineOf(editor.state.doc) 已移除',
    !/const outline = navOpen \? outlineOf\(editor\.state\.doc\) : \[\]/.test(src))
  check('revDoc 仍由 editor.state.doc 提供',
    /const revDoc = editor\?\.state\.doc/.test(src))
}

console.log(`通过 ${ok.length} 项` + (bad.length ? `，**失败 ${bad.length} 项**` : '，失败 0 项'))
for (const b of bad) console.log(`FAIL ${b}`)
if (bad.length) process.exitCode = 1
