// v0.268 Writer 字数统计面板断言。
//
// 钉三件事：① 统计口径与状态栏/CharacterCount 同源（words 按空白切、chars 含块间占位空格）；
// ② 全文与选区两档都从真实 ProseMirror doc 算，空选区/空文档不抛；
// ③ 组件接线（状态栏可点、Ctrl+Shift+G、模态与 Esc、开着时正文只读）。
//
// 跑法：npx vite-node scripts/test-writer-stats.mjs

import fs from 'node:fs'
import { getSchema } from '@tiptap/core'
import { docExtensions } from '../src/lib/doc-schema.ts'
import { cjkCount, fullDocStats, rangeStats, textStats, wordCount } from '../src/lib/doc-stats.ts'

const ok = []
const bad = []
const check = (name, cond, extra = '') => (cond ? ok : bad).push(name + (extra ? ` — ${extra}` : ''))
const eq = (name, got, want) => check(name, got === want, `得到 ${JSON.stringify(got)} / 期望 ${JSON.stringify(want)}`)
const read = (p) => fs.readFileSync(new URL(p, import.meta.url), 'utf8')

// ---- 1. 文本级口径 -------------------------------------------------------
{
  eq('空串：零字数', wordCount(''), 0)
  eq('单空格：零字数', wordCount(' '), 0)
  eq('三词', wordCount('甲 乙 丙'), 3)
  eq('连续空格不造词', wordCount('甲  乙'), 2)
  eq('中文连写按一段', wordCount('甲乙丙'), 1)
  eq('汉字数只数 CJK', cjkCount('abc中文123甲'), 3)
  eq('没有汉字给 0', cjkCount('hello 123'), 0)

  const s = textStats('hello world')
  eq('英文：两词', s.words, 2)
  eq('英文：字符含空格', s.chars, 11)
  eq('英文：非空白字符', s.nonSpace, 10)
  eq('英文：汉字 0', s.cjk, 0)
  eq('文本级 blocks 为 0', s.blocks, 0)

  const cn = textStats('第一章 总则')
  eq('中文：两段', cn.words, 2)
  eq('中文：字符', cn.chars, 6)
  eq('中文：汉字', cn.cjk, 5)
  eq('中文：非空白', cn.nonSpace, 5)

  eq('空白串：零词', textStats('   ').words, 0)
  eq('空白串：字符仍在', textStats('   ').chars, 3)
  eq('空白串：非空白为 0', textStats('   ').nonSpace, 0)
  eq('换行计入字符', textStats('甲\r\n乙').chars, 4)
  eq('换行不计入非空白', textStats('甲\r\n乙').nonSpace, 2)
}

// ---- 2. 真实 doc：全文与选区 --------------------------------------------
{
  const schema = getSchema(docExtensions())
  const t = (text) => schema.text(text)
  const p = (...kids) => schema.node('paragraph', null, kids)
  const h = (level, text) => schema.node('heading', { level }, [t(text)])
  const doc = schema.node('doc', null, [
    h(1, '第一章'),
    p(t('甲乙丙')),
    p(t('hello world')),
  ])
  const full = fullDocStats(doc)
  eq('全文：字数（块间空格分隔）', full.words, 4)
  eq('全文：字符（块间不额外占位）', full.chars, 17)
  eq('全文：非空白字符', full.nonSpace, 16)
  eq('全文：汉字数', full.cjk, 6)
  eq('全文：文本块数', full.blocks, 3)

  const all = rangeStats(doc, 0, doc.content.size)
  eq('选区=全文：字数', all.words, 4)
  eq('选区=全文：字符', all.chars, 17)
  eq('选区=全文：非空白', all.nonSpace, 16)
  eq('选区=全文：汉字', all.cjk, 6)
  eq('选区不填 blocks', all.blocks, 0)

  const emptySel = rangeStats(doc, 5, 5)
  check('空选区全 0', emptySel.words === 0 && emptySel.chars === 0 && emptySel.nonSpace === 0 && emptySel.cjk === 0)
  const reverse = rangeStats(doc, 12, 5)
  check('反向选区按空处理', reverse.words === 0 && reverse.chars === 0)

  const one = schema.node('doc', null, [p(t('hello world'))])
  const part = rangeStats(one, 1, 12)
  eq('段内选区：两词', part.words, 2)
  eq('段内选区：11 字符', part.chars, 11)
  eq('段内选区：非空白 10', part.nonSpace, 10)

  const emptyDoc = schema.node('doc', null, [p()])
  const zero = fullDocStats(emptyDoc)
  check('空文档：四项计数全 0', zero.words === 0 && zero.chars === 0 && zero.nonSpace === 0 && zero.cjk === 0)
  eq('空文档仍有一个空段', zero.blocks, 1)
}

// ---- 3. 接线：状态栏 / 快捷键 / 模态 ------------------------------------
{
  const bar = read('../src/lib/status-bar.ts')
  const ui = read('../src/components/DocEditor.tsx')
  const css = read('../src/components/DocEditor.css') + read('../src/components/Workspace.css')
  check('状态栏新增 openCounts 动作', /'openCounts'/.test(bar))
  check('counts 条目可点', /id: 'counts'[\s\S]{0,160}action: 'openCounts'/.test(bar))
  check('counts 提示写快捷键', /Ctrl\+Shift\+G/.test(bar))
  check('组件处理 openCounts', /case 'openCounts': setStatsOpen\(true\); break/.test(ui))
  check('Ctrl+Shift+G 打开面板', /event\.shiftKey && !event\.altKey && event\.key\.toLowerCase\(\) === 'g'/.test(ui))
  check('面板统计全文（按 doc 缓存）', /fullDocStats\(revDoc\)/.test(ui))
  check('面板统计选区', /rangeStats\(editor\.state\.doc, sel\.from, sel\.to\)/.test(ui))
  check('有选区才显示选中档', /\{selStats && \(/.test(ui))
  check('面板是模态 dialog', /role="dialog"[\s\S]{0,80}aria-modal="true"/.test(ui))
  check('点遮罩关闭', /className="doc-stats-mask" onClick=\{\(\) => setStatsOpen\(false\)\}/.test(ui))
  check('Esc 捕获阶段关闭', /window\.addEventListener\('keydown', key, true\)/.test(ui))
  check('开着时正文只读', /editor\.setEditable\(!previewOpen && !statsOpen\)/.test(ui))
  check('CSS 有遮罩', /\.doc-stats-mask \{[\s\S]{0,200}position: fixed/.test(css))
  check('CSS 有两列格子', /\.doc-stats-grid \{[\s\S]{0,120}grid-template-columns: repeat\(2/.test(css))
}

console.log(`通过 ${ok.length} 项` + (bad.length ? `，**失败 ${bad.length} 项**` : '，失败 0 项'))
for (const b of bad) console.log(`FAIL ${b}`)
if (bad.length) process.exitCode = 1
