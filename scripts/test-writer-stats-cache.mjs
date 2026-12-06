// v0.279 Writer 统计面板缓存断言：全文统计按 doc 引用复用，选区档仍随 selection。
//
// 统计面板打开时 tick 仍会因 selectionUpdate 重渲染；全文统计只依赖 doc，
// 旧写法每次重渲染都跑 fullDocStats(editor.state.doc)，光标每动一次就重扫全文。
// 这里锁住统计口径不变与 DocEditor 的 useMemo 接线。

import fs from 'node:fs'
import { getSchema } from '@tiptap/core'
import { docExtensions } from '../src/lib/doc-schema.ts'
import { fullDocStats } from '../src/lib/doc-stats.ts'

const ok = []
const bad = []
const check = (name, cond, extra = '') => (cond ? ok : bad).push(name + (extra ? ` — ${extra}` : ''))
const eq = (name, got, want) => check(name, got === want, `得到 ${JSON.stringify(got)} / 期望 ${JSON.stringify(want)}`)
const read = (p) => fs.readFileSync(new URL(p, import.meta.url), 'utf8')

const schema = getSchema(docExtensions())
const t = (text) => schema.text(text)
const p = (...content) => schema.node('paragraph', null, content)
const h = (text) => schema.node('heading', { level: 2 }, [t(text)])
const docOf = (...blocks) => schema.node('doc', null, blocks)

// ---- 1. 全文统计口径不变 ------------------------------------------------
{
  const d = docOf(h('标题'), p(t('hello world')), p(t('第二段')))
  const full = fullDocStats(d)
  eq('全文：字数', full.words, 4)
  eq('全文：字符', full.chars, 16)
  eq('全文：非空白字符', full.nonSpace, 15)
  eq('全文：汉字', full.cjk, 5)
  eq('全文：文本块数（标题 + 两段）', full.blocks, 3)
  check('同一 doc 重复统计结果一致', JSON.stringify(fullDocStats(d)) === JSON.stringify(full), JSON.stringify(full))
}

// ---- 2. 空文档仍按一个空段计 --------------------------------------------
{
  const zero = fullDocStats(docOf(p()))
  eq('空文档字数 0', zero.words, 0)
  eq('空文档字符 0', zero.chars, 0)
  eq('空文档仍有一个空段', zero.blocks, 1)
}

// ---- 3. DocEditor 接线：全文统计按 doc 缓存 ------------------------------
{
  const ui = read('../src/components/DocEditor.tsx')
  check('全文统计收进 useMemo',
    /const fullStats = useMemo\(\(\) => \(statsOpen && revDoc \? fullDocStats\(revDoc\) : null\), \[statsOpen, revDoc\]\)/.test(ui))
  check('依赖只有 statsOpen 与 revDoc',
    /const fullStats = useMemo\([\s\S]{0,180}\[statsOpen, revDoc\]\)/.test(ui))
  check('全文统计只吃 revDoc', /fullDocStats\(revDoc\)/.test(ui))
  check('旧的渲染期 fullDocStats(editor.state.doc) 已移除',
    !/statsOpen \? fullDocStats\(editor\.state\.doc\) : null/.test(ui))
  check('revDoc 仍由 editor.state.doc 提供',
    /const revDoc = editor\?\.state\.doc/.test(ui))
  check('选区统计仍按当前 selection 现算',
    /const selStats = statsOpen && !sel\.empty \? rangeStats\(editor\.state\.doc, sel\.from, sel\.to\) : null/.test(ui))
  check('面板仍用 fullStats 渲染全文格', /\{statsOpen && fullStats && \(/.test(ui))
}

console.log(`通过 ${ok.length} 项` + (bad.length ? `，**失败 ${bad.length} 项**` : '，失败 0 项'))
for (const b of bad) console.log(`FAIL ${b}`)
if (bad.length) process.exitCode = 1
