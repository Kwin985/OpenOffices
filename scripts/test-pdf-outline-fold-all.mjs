// v0.296 PDF 大纲“全折叠 / 全展开”断言。
//
// 只把有子项的父下标放进折叠集合；点“全折叠”收起所有父项，点“全展开”清空集合。
// 不碰叶子、不改原 outline/collapsed；筛选时按钮不出现，避免与命中列表打架。
//
// 跑法：npx vite-node scripts/test-pdf-outline-fold-all.mjs

import fs from 'node:fs'
import {
  allPdfOutlineParentsCollapsed,
  outlineParentIndices,
  toggleAllPdfOutlineCollapsed,
  visiblePdfOutline,
} from '../src/lib/pdf-outline.ts'

const ok = []
const bad = []
const check = (name, cond, extra = '') => (cond ? ok : bad).push(name + (extra ? ` — ${extra}` : ''))
const eq = (name, got, want) => check(name, got === want, `得到 ${JSON.stringify(got)} / 期望 ${JSON.stringify(want)}`)
const read = (p) => fs.readFileSync(new URL(p, import.meta.url), 'utf8')

const tree = [
  { title: 'A', page: 1, depth: 0 },
  { title: 'A1', page: 2, depth: 1 },
  { title: 'A1a', page: 3, depth: 2 },
  { title: 'A2', page: 4, depth: 1 },
  { title: 'B', page: 5, depth: 0 },
  { title: 'B1', page: null, depth: 1 },
]

// ---- 1. 父下标 ---------------------------------------------------------
{
  eq('树形大纲的父下标', outlineParentIndices(tree).join(','), '0,1,4')
  eq('空大纲无父项', outlineParentIndices([]).join(','), '')
  eq('单条无父项', outlineParentIndices([{ title: '单', page: 1, depth: 0 }]).join(','), '')
  eq('平铺同层无父项', outlineParentIndices([
    { title: '一', page: 1, depth: 0 },
    { title: '二', page: 2, depth: 0 },
  ]).join(','), '')
  eq('三层嵌套父下标', outlineParentIndices([
    { title: '根', page: 1, depth: 0 },
    { title: '子', page: 2, depth: 1 },
    { title: '孙', page: 3, depth: 2 },
  ]).join(','), '0,1')
  eq('depth 跳级仍认父项', outlineParentIndices([
    { title: '根', page: 1, depth: 0 },
    { title: '深', page: 2, depth: 3 },
  ]).join(','), '0')
  eq('末枚没有下一项', outlineParentIndices([
    { title: '根', page: 1, depth: 0 },
    { title: '末', page: 2, depth: 1 },
  ]).join(','), '0')
}

// ---- 2. 是否已经全折叠 ------------------------------------------------
{
  eq('空折叠集不是全折叠', allPdfOutlineParentsCollapsed(tree, new Set()), false)
  eq('只折叠部分父项不是全折叠', allPdfOutlineParentsCollapsed(tree, new Set([0, 4])), false)
  eq('全部父项折叠才是全折叠', allPdfOutlineParentsCollapsed(tree, new Set([0, 1, 4])), true)
  eq('携带叶子索引不影响全折叠', allPdfOutlineParentsCollapsed(tree, new Set([0, 1, 4, 5])), true)
  eq('陈旧索引不影响全折叠', allPdfOutlineParentsCollapsed(tree, new Set([0, 1, 4, 99])), true)
  eq('平铺大纲永远不是全折叠', allPdfOutlineParentsCollapsed([
    { title: '一', page: 1, depth: 0 },
    { title: '二', page: 2, depth: 0 },
  ], new Set([0])), false)
}

// ---- 3. 全折叠/全展开切换 --------------------------------------------
{
  const folded = toggleAllPdfOutlineCollapsed(tree, new Set())
  eq('从空集全折叠', Array.from(folded).sort((a, b) => a - b).join(','), '0,1,4')
  eq('全折叠不包含叶子', folded.has(2) || folded.has(3) || folded.has(5), false)
  const partial = toggleAllPdfOutlineCollapsed(tree, new Set([4]))
  eq('部分折叠时全折叠补齐', Array.from(partial).sort((a, b) => a - b).join(','), '0,1,4')
  const expanded = toggleAllPdfOutlineCollapsed(tree, folded)
  eq('全折叠时一键全展开', expanded.size, 0)
  const flattened = toggleAllPdfOutlineCollapsed(tree, new Set([0, 1, 4, 2]))
  eq('全展开清掉多余叶子索引', flattened.size, 0)
  const empty = toggleAllPdfOutlineCollapsed([], new Set([0]))
  eq('无父项时返回空集', empty.size, 0)
  const frozen = Object.freeze(tree.map((e) => Object.freeze({ ...e })))
  eq('只读大纲可用', Array.from(toggleAllPdfOutlineCollapsed(frozen, new Set())).join(','), '0,1,4')
}

// ---- 4. 不修改输入，且与单行折叠衔接 ----------------------------------
{
  const base = new Set([4])
  toggleAllPdfOutlineCollapsed(tree, base)
  eq('切换不改原折叠集', Array.from(base).join(','), '4')
  const before = tree.map((e) => e.title).join(',')
  toggleAllPdfOutlineCollapsed(tree, new Set([0]))
  eq('切换不改原大纲', tree.map((e) => e.title).join(','), before)
  const all = toggleAllPdfOutlineCollapsed(tree, new Set())
  eq('全折叠后可见只剩顶层两项', visiblePdfOutline(tree, all).map((r) => r.entry.title).join(','), 'A,B')
  eq('全展开后恢复六项', visiblePdfOutline(tree, new Set()).length, 6)
  const nested = toggleAllPdfOutlineCollapsed(tree, new Set([0]))
  eq('部分折叠后全折叠再收起各级', visiblePdfOutline(tree, nested).map((r) => r.entry.title).join(','), 'A,B')
}

// ---- 5. 接线：PdfViewer 与 CSS ----------------------------------------
{
  const src = read('../src/components/PdfViewer.tsx')
  check('引入全折叠纯函数', /allPdfOutlineParentsCollapsed/.test(src) && /outlineParentIndices/.test(src) && /toggleAllPdfOutlineCollapsed/.test(src))
  check('有 outlineParents memo', /const outlineParents = useMemo\(\(\) => outlineParentIndices\(outline\), \[outline\]\)/.test(src))
  check('有 allCollapsed memo', /const outlineAllCollapsed = useMemo\([\s\S]{0,100}allPdfOutlineParentsCollapsed\(outline, outlineCollapsed\)[\s\S]{0,80}\[outline, outlineCollapsed\]/.test(src))
  check('按钮只在非筛选且有父项时出现', /!outlineFiltering && outlineParents\.length > 0/.test(src))
  check('按钮有全折叠文案', /折叠全部章节/.test(src) && /全折叠/.test(src))
  check('按钮有全展开文案', /展开全部章节/.test(src) && /全展开/.test(src))
  check('点击走全折叠纯函数', /toggleAllPdfOutlineCollapsed\(outline, cur\)/.test(src))
  check('筛选分支仍保留 shownOutline', /shownOutline\.map\(\(o, i\)/.test(src))
  check('单行折叠入口未回退', /togglePdfOutlineCollapsed\(cur, row\.index\)/.test(src))
}

{
  const css = read('../src/components/PdfViewer.css')
  check('有全折叠按钮样式', /\.pdf-outline-fold-all \{/.test(css))
  check('全折叠按钮使用主题边框', /\.pdf-outline-fold-all \{[^}]*var\(--border\)/.test(css))
  check('全折叠按钮有 hover 态', /\.pdf-outline-fold-all:hover \{/.test(css))
}

{
  const old = read('../scripts/test-pdf-outline-collapse.mjs')
  check('上一轮折叠守卫仍存在', /visiblePdfOutline/.test(old) && /togglePdfOutlineCollapsed/.test(old))
  const filter = read('../scripts/test-pdf-outline-filter.mjs')
  check('筛选守卫仍存在', /filterPdfOutline/.test(filter) && /shownOutline/.test(filter))
}

const total = ok.length + bad.length
console.log(`\nPDF 大纲全折叠：${ok.length}/${total} 通过`)
if (bad.length) {
  console.log('\n失败：')
  for (const b of bad) console.log(' - ' + b)
  process.exitCode = 1
}
