// v0.272 守卫：PDF 按页分桶（性能轮）。
//
// ① 纯逻辑：页内顺序不变、没有条目的页不出现、输入不被改写、大数组仍按页归位。
// ② 接线：页面渲染不再「每页 filter 全表」，标注与表单都走一次 useMemo 的 Map；
//    无条目页共用空数组，避免每帧给每页新分配一枚 []。
//
// 跑法：npx vite-node scripts/test-pdf-page-index.mjs

import fs from 'node:fs'
import { groupByPage } from '../src/lib/page-index.ts'

const ok = []
const bad = []
const check = (name, cond, extra = '') => (cond ? ok : bad).push(name + (extra ? ` — ${extra}` : ''))
const eq = (name, got, want) => check(name, got === want, `得到 ${JSON.stringify(got)} / 期望 ${JSON.stringify(want)}`)
const read = (p) => fs.readFileSync(new URL(p, import.meta.url), 'utf8')

// ── ① 纯逻辑 ─────────────────────────────────────────────────────────
{
  const empty = groupByPage([])
  check('空表得到空 Map', empty instanceof Map && empty.size === 0)
}

const a1 = { id: 'a1', page: 3, kind: 'note' }
const a2 = { id: 'a2', page: 1, kind: 'highlight' }
const a3 = { id: 'a3', page: 3, kind: 'rect' }
const a4 = { id: 'a4', page: 2, kind: 'ink' }
const a5 = { id: 'a5', page: 1, kind: 'stamp' }
const list = [a1, a2, a3, a4, a5]
const map = groupByPage(list)
{
  eq('页数（1/2/3）', map.size, 3)
  eq('第 1 页两枚', map.get(1)?.length, 2)
  eq('第 2 页一枚', map.get(2)?.length, 1)
  eq('第 3 页两枚', map.get(3)?.length, 2)
  eq('页内保持输入顺序（第 3 页首枚）', map.get(3)?.[0].id, 'a1')
  eq('页内保持输入顺序（第 3 页次枚）', map.get(3)?.[1].id, 'a3')
  eq('页内保持输入顺序（第 1 页）', map.get(1)?.map((x) => x.id).join(','), 'a2,a5')
  eq('没有条目的第 4 页不建桶', map.has(4), false)
  check('对象引用原样保留', map.get(2)?.[0] === a4)
  eq('输入数组长度不变', list.length, 5)
  eq('输入数组顺序不变', list.map((x) => x.id).join(','), 'a1,a2,a3,a4,a5')
}

// 同一页跨很多条目，验证追加而非覆盖
{
  const many = Array.from({ length: 200 }, (_, i) => ({ id: `p${i}`, page: 7, i }))
  const m = groupByPage(many)
  eq('同页 200 条', m.get(7)?.length, 200)
  eq('首条', m.get(7)?.[0].i, 0)
  eq('末条', m.get(7)?.[199].i, 199)
  check('坏页号也按原值建桶（不丢数据）', groupByPage([{ page: -1 }]).has(-1))
}

// 大数组：页数 × 条数，验证每个桶的总数守恒
{
  const PAGES = 2300
  const big = Array.from({ length: 500 }, (_, i) => ({ id: `b${i}`, page: (i * 37) % PAGES + 1 }))
  const m = groupByPage(big)
  let sum = 0
  for (const arr of m.values()) sum += arr.length
  eq('大数组分桶总数守恒', sum, big.length)
  check('大数组页数不超过页数上限', m.size <= PAGES)
  eq('大数组每桶都在 1..2300', [...m.keys()].every((p) => p >= 1 && p <= PAGES), true)
}

// ── ② 接线 ───────────────────────────────────────────────────────────
const pdf = read('../src/components/PdfViewer.tsx')
{
  check('引入 groupByPage', /import\s*\{\s*groupByPage\s*\}\s*from\s*'\.\.\/lib\/page-index'/.test(pdf))
  check('引入 useMemo', /import\s*\{[^}]*\buseMemo\b[^}]*\}\s*from\s*'react'/.test(pdf))
  check('标注 Map 由 useMemo 只按 annos 重建',
    /const annosByPage = useMemo\(\(\) => groupByPage\(annos\), \[annos\]\)/.test(pdf))
  check('表单 Map 由 useMemo 只按 formWidgets 重建',
    /const formsByPage = useMemo\(\(\) => groupByPage\(formWidgets\), \[formWidgets\]\)/.test(pdf))
  check('改字 Map 由 useMemo 只按 textEdits 重建',
    /const editsByPage = useMemo\(\(\) => groupByPage\(textEdits\), \[textEdits\]\)/.test(pdf))
  check('页面渲染取标注桶',
    /const pageAnnos = annosByPage\.get\(n\) \?\? NO_ANNOS/.test(pdf))
  check('页面渲染取表单桶',
    /const pageForms = formsByPage\.get\(n\) \?\? NO_FORMS/.test(pdf))
  check('页面渲染取改字桶',
    /const pageEdits = editsByPage\.get\(n\) \?\? NO_EDITS/.test(pdf))
  check('不再每页 filter 全部标注', !/annos\.filter\(\(a\) => a\.page === n\)/.test(pdf))
  check('不再每页 filter 全部表单', !/formWidgets\.filter\(\(w\) => w\.page === n\)/.test(pdf))
  check('不再每页 filter 全部改字', !/textEdits\s*\.filter\(\(e\) => e\.page === n\)/.test(pdf))
  check('无标注页共用空数组', /const NO_ANNOS: PdfAnno\[\] = \[\]/.test(pdf))
  check('无表单页共用空数组', /const NO_FORMS: FormWidget\[\] = \[\]/.test(pdf))
  check('无改字页共用空数组', /const NO_EDITS: TextEdit\[\] = \[\]/.test(pdf))
}

const summary = `${ok.length} 通过 / ${bad.length} 失败`
for (const line of bad) console.error(`✗ ${line}`)
console.log(summary)
if (bad.length) process.exitCode = 1
