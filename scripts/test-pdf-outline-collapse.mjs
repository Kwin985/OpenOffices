// v0.295 PDF 大纲折叠断言。
//
// 扁平大纲只用 depth 表达层级：下一项 depth 更深即视为有子项；折叠父项后隐藏
// 所有更深的后代，遇到同级或更浅恢复。折叠索引始终指原 outline，筛选走另一条
// 完整命中列表，不把折叠套在搜索结果上。
//
// 跑法：npx vite-node scripts/test-pdf-outline-collapse.mjs

import fs from 'node:fs'
import {
  filterPdfOutline,
  togglePdfOutlineCollapsed,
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
const titles = (rows) => rows.map((r) => r.entry.title).join(',')
const idx = (rows) => rows.map((r) => r.index).join(',')

// ---- 1. 不折叠：所有行与子项标记 --------------------------------------
{
  const rows = visiblePdfOutline(tree, new Set())
  eq('空折叠集保留全部行', rows.length, tree.length)
  eq('行顺序保持', titles(rows), 'A,A1,A1a,A2,B,B1')
  eq('索引指原 outline', idx(rows), '0,1,2,3,4,5')
  eq('A 有子项', rows[0].hasChildren, true)
  eq('A1 有子项', rows[1].hasChildren, true)
  eq('A1a 无子项', rows[2].hasChildren, false)
  eq('A2 无子项', rows[3].hasChildren, false)
  eq('B 有子项', rows[4].hasChildren, true)
  eq('B1 无子项', rows[5].hasChildren, false)
  check('未折叠标记为 false', rows.every((r) => !r.collapsed))
  check('entry 引用保留', rows.every((r, i) => r.entry === tree[i]))
}

// ---- 2. 折叠父项：隐藏整棵子树 ----------------------------------------
{
  const rows = visiblePdfOutline(tree, new Set([0]))
  eq('折叠 A 后只剩 A/B/B1', titles(rows), 'A,B,B1')
  eq('折叠 A 的标记', rows[0].collapsed, true)
  eq('折叠 A 后 B 未折叠', rows[1].collapsed, false)
  const a1 = visiblePdfOutline(tree, new Set([1]))
  eq('折叠 A1 隐藏 A1a', titles(a1), 'A,A1,A2,B,B1')
  eq('折叠 A1 保留其本身', a1[1].collapsed, true)
  const both = visiblePdfOutline(tree, new Set([0, 4]))
  eq('同时折叠 A 与 B', titles(both), 'A,B')
  eq('同时折叠的标记', both.map((r) => r.collapsed).join(','), 'true,true')
}

// ---- 3. 嵌套折叠、空项与陈旧索引 --------------------------------------
{
  const nested = visiblePdfOutline(tree, new Set([0, 1]))
  eq('祖先折叠时后代索引不出现', titles(nested), 'A,B,B1')
  const reopened = visiblePdfOutline(tree, new Set([1]))
  eq('祖先展开后后代折叠仍生效', titles(reopened), 'A,A1,A2,B,B1')
  const empty = visiblePdfOutline([], new Set([0]))
  eq('空 outline 返回空', empty.length, 0)
  const flat = [
    { title: '一', page: 1, depth: 0 },
    { title: '二', page: 2, depth: 0 },
  ]
  const flatRows = visiblePdfOutline(flat, new Set([0, 1]))
  eq('平铺项全部保留', titles(flatRows), '一,二')
  check('平铺项没有子项标记', flatRows.every((r) => !r.hasChildren))
  const stale = visiblePdfOutline(tree, new Set([99]))
  eq('陈旧索引不隐藏任何行', titles(stale), 'A,A1,A1a,A2,B,B1')
  const leaf = visiblePdfOutline(tree, new Set([2]))
  eq('折叠叶子不影响可见行', titles(leaf), 'A,A1,A1a,A2,B,B1')
  eq('叶子仍标为未折叠', leaf[2].collapsed, false)
}

// ---- 4. 深度跳级与只读输入 --------------------------------------------
{
  const skip = [
    { title: '根', page: 1, depth: 0 },
    { title: '深', page: 2, depth: 3 },
    { title: '更深', page: 3, depth: 3 },
    { title: '根二', page: 4, depth: 0 },
  ]
  const skipRows = visiblePdfOutline(skip, new Set([0]))
  eq('depth 跳级仍按更深隐藏', titles(skipRows), '根,根二')
  const frozenEntries = Object.freeze(tree.map((e) => Object.freeze({ ...e })))
  const frozenCollapsed = new Set([0])
  eq('只读数组与折叠集可用', titles(visiblePdfOutline(frozenEntries, frozenCollapsed)), 'A,B,B1')
  eq('折叠集未被改写', Array.from(frozenCollapsed).join(','), '0')
  const before = tree.map((e) => e.title).join(',')
  visiblePdfOutline(tree, new Set([0, 1]))
  eq('不修改输入 outline', tree.map((e) => e.title).join(','), before)
}

// ---- 5. 折叠集切换是纯函数 --------------------------------------------
{
  const base = new Set([1])
  const added = togglePdfOutlineCollapsed(base, 0)
  eq('切换新增索引', Array.from(added).sort().join(','), '0,1')
  check('切换返回新 Set', added !== base)
  eq('切换不改原 Set', Array.from(base).join(','), '1')
  const removed = togglePdfOutlineCollapsed(added, 1)
  eq('切换移除索引', Array.from(removed).join(','), '0')
  const empty = togglePdfOutlineCollapsed(new Set(), 3)
  eq('空集切换新增', Array.from(empty).join(','), '3')
  const twice = togglePdfOutlineCollapsed(togglePdfOutlineCollapsed(new Set(), 2), 2)
  eq('连续切换两次回到空', twice.size, 0)
}

// ---- 6. 筛选与折叠互不串线 --------------------------------------------
{
  const hits = filterPdfOutline(tree, 'A1')
  eq('筛选仍返回全部命中', hits.length, 2)
  eq('筛选结果不套折叠', hits.map((e) => e.title).join(','), 'A1,A1a')
  eq('筛选空查询仍原引用', filterPdfOutline(tree, ''), tree)
}

// ---- 7. 接线：PdfViewer 与 CSS ----------------------------------------
{
  const src = read('../src/components/PdfViewer.tsx')
  check('引入折叠纯函数', /filterPdfOutline/.test(src) && /togglePdfOutlineCollapsed/.test(src) && /visiblePdfOutline/.test(src) && /from '\.\.\/lib\/pdf-outline'/.test(src))
  check('有 outlineCollapsed 状态', /const \[outlineCollapsed, setOutlineCollapsed\] = useState<Set<number>>\(\(\) => new Set\(\)\)/.test(src))
  check('visibleOutline 走 memo', /const visibleOutline = useMemo\([\s\S]{0,120}visiblePdfOutline\(outline, outlineCollapsed\)[\s\S]{0,80}\[outline, outlineCollapsed\]/.test(src))
  check('换文档重置折叠', /setOutline\(\[\]\)[\s\S]{0,80}setOutlineCollapsed\(new Set\(\)\)/.test(src))
  check('非筛选列表用 visibleOutline', /visibleOutline\.map\(\(row\)/.test(src))
  check('有折叠按钮', /className="pdf-outline-fold"/.test(src))
  check('折叠按钮带 aria-expanded', /aria-expanded=\{!row\.collapsed\}/.test(src))
  check('点击走 toggle 纯函数', /togglePdfOutlineCollapsed\(cur, row\.index\)/.test(src))
  check('有折叠占位保持缩进', /pdf-outline-fold-spacer/.test(src))
  check('筛选分支仍用 shownOutline', /shownOutline\.map\(\(o, i\)/.test(src))
  check('筛选命中脚注未回退', /命中 \{shownOutline\.length\} \/ 共 \{outline\.length\} 条大纲/.test(src))
  check('无匹配空态未回退', /没有匹配「\{outlineQuery\.trim\(\)\}」的大纲/.test(src))
  check('无大纲空态未回退', /此 PDF 无大纲/.test(src))
}

{
  const css = read('../src/components/PdfViewer.css')
  check('有行布局样式', /\.pdf-outline-row \{/.test(css))
  check('有折叠按钮样式', /\.pdf-outline-fold,/.test(css))
  check('有折叠占位样式', /\.pdf-outline-fold-spacer \{/.test(css))
  check('折叠态使用主题色', /\.pdf-outline-fold \{[^}]*var\(--text-2\)/.test(css))
  check('行内项占满余宽', /\.pdf-outline-row \.pdf-outline-item \{[^}]*flex: 1/.test(css))
}

{
  const old = read('../scripts/test-pdf-outline-filter.mjs')
  check('上一轮筛选守卫仍存在', /filterPdfOutline/.test(old) && /shownOutline/.test(old))
}

const total = ok.length + bad.length
console.log(`\nPDF 大纲折叠：${ok.length}/${total} 通过`)
if (bad.length) {
  console.log('\n失败：')
  for (const b of bad) console.log(' - ' + b)
  process.exitCode = 1
}
