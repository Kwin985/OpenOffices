// v0.313 守卫：未标记 PDF 版面块的语义标签。
//
// Weavon 的 PDF 输入侧会从未标记页面的版面给出 headings / paragraphs / lists /
// tables；这里借“标题/列表/表格/正文”的保守启发式，不生成结构树、不做 OCR。

import fs from 'node:fs'
import {
  classifyPdfLayoutBlocks,
  pdfLayoutBodySize,
  pdfLayoutKindLabel,
  pdfLayoutTableIds,
} from '../src/lib/pdf-layout-kinds.ts'

const ok = []
const bad = []
const check = (name, cond, extra = '') => (cond ? ok : bad).push(name + (extra ? ` — ${extra}` : ''))
const eq = (name, got, want) =>
  check(name, JSON.stringify(got) === JSON.stringify(want), `得到 ${JSON.stringify(got)} / 期望 ${JSON.stringify(want)}`)
const read = (p) => fs.readFileSync(new URL(p, import.meta.url), 'utf8')

const ui = read('../src/components/PdfViewer.tsx')
const panel = read('../src/components/PdfStructPanel.tsx')
const css = read('../src/components/PdfViewer.css')

const block = (id, text, size, o = {}) => {
  const lines = o.lines ?? text.split('\n')
  return {
    id,
    text,
    lines,
    x: o.x ?? 0,
    y: o.y ?? 0,
    w: o.w ?? 100,
    h: o.h ?? size * lines.length,
    itemCount: o.itemCount ?? 1,
    size,
  }
}

const kinds = (result) => result.items.map((item) => item.kind)

// ---- 1. 空输入与正文基准 ------------------------------------------------
{
  eq('空输入无标签', classifyPdfLayoutBlocks([]), {
    items: [],
    counts: { heading: 0, list: 0, table: 0, paragraph: 0 },
    bodySize: 0,
  })
  eq('空输入正文基准为 0', pdfLayoutBodySize([]), 0)
  const one = classifyPdfLayoutBlocks([block('b1', 'Hello', 12)])
  eq('单块正文基准', one.bodySize, 12)
  eq('单块落正文', kinds(one), ['paragraph'])
  eq('单块无标题层级', one.items[0].level, 0)
}

// ---- 2. 标题：字号相对正文基准 ------------------------------------------
{
  const page = classifyPdfLayoutBlocks([
    block('b1', 'Document title', 24),
    block('b2', 'Body text '.repeat(20), 12),
    block('b3', '• item', 12),
  ])
  eq('标题识别', kinds(page), ['heading', 'paragraph', 'list'])
  eq('标题层级 1', page.items[0].level, 1)
  eq('正文基准不被短标题带偏', page.bodySize, 12)
  eq('四类计数', page.counts, { heading: 1, list: 1, table: 0, paragraph: 1 })
}

{
  const page = classifyPdfLayoutBlocks([
    block('b1', 'Page title', 24),
    block('b2', 'Section heading', 18),
    block('b3', 'Body text '.repeat(20), 12),
  ])
  eq('两级标题', kinds(page), ['heading', 'heading', 'paragraph'])
  eq('最大标题 H1', page.items[0].level, 1)
  eq('次级标题 H2', page.items[1].level, 2)
}

{
  const page = classifyPdfLayoutBlocks([
    block('b1', 'A', 12),
    block('b2', 'B', 12),
    block('b3', 'C', 12),
  ])
  eq('同字号不硬造标题', kinds(page), ['paragraph', 'paragraph', 'paragraph'])
}

{
  const page = classifyPdfLayoutBlocks([
    block('b1', 'x'.repeat(161), 24),
    block('b2', 'Body text '.repeat(20), 12),
  ])
  eq('过长大字块不当标题', kinds(page), ['paragraph', 'paragraph'])
}

{
  const page = classifyPdfLayoutBlocks([
    block('b1', 'A\nB\nC\nD', 24),
    block('b2', 'Body text '.repeat(20), 12),
  ])
  eq('超过三行不当标题', kinds(page), ['paragraph', 'paragraph'])
}

{
  const page = classifyPdfLayoutBlocks([
    block('b1', 'A\nB\nC', 24),
    block('b2', 'Body text '.repeat(20), 12),
  ])
  eq('三行大字块可为标题', kinds(page), ['heading', 'paragraph'])
}

// ---- 3. 列表：行首标记 --------------------------------------------------
{
  const markers = [
    '• item',
    '•Item',
    '- item',
    '1. item',
    '1) item',
    '(1) item',
    '一、项目',
    '（一）项目',
    'a) item',
  ]
  const page = classifyPdfLayoutBlocks([
    ...markers.map((text, i) => block(`b${i + 1}`, text, 12)),
    block('body', 'Body text '.repeat(20), 12),
  ])
  eq('常见列表标记全识别', kinds(page).slice(0, markers.length), markers.map(() => 'list'))
}

{
  const page = classifyPdfLayoutBlocks([
    block('b1', '2024. 年度报告', 12),
    block('b2', '-5 度', 12),
    block('b3', '第一章 概述', 12),
    block('b4', 'Body text '.repeat(20), 12),
  ])
  eq('日期不是列表', page.items[0].kind, 'paragraph')
  eq('负数不是列表', page.items[1].kind, 'paragraph')
  eq('无标记章节不是列表', page.items[2].kind, 'paragraph')
}

{
  const page = classifyPdfLayoutBlocks([
    block('b1', '• 项目一\n续行文字', 12),
    block('b2', '正文一\n• 中间\n正文三', 12),
    block('b3', 'Body text '.repeat(20), 12),
  ])
  eq('首行列表带续行仍算列表', page.items[0].kind, 'list')
  eq('单条中间标记不硬判列表', page.items[1].kind, 'paragraph')
}

{
  const page = classifyPdfLayoutBlocks([
    block('b1', '1. 一级标题', 18),
    block('b2', 'Body text '.repeat(20), 12),
  ])
  eq('标题优先于列表标记', page.items[0].kind, 'heading')
}

// ---- 4. 表格：并排短块 + 纵向对齐 --------------------------------------
{
  const table = [
    block('a', 'A1\nA2', 12, { x: 0, w: 40, h: 30 }),
    block('b', 'B1\nB2', 12, { x: 60, w: 40, h: 30 }),
  ]
  const ids = pdfLayoutTableIds(table)
  eq('两列表格识别', [...ids], ['a', 'b'])
  const page = classifyPdfLayoutBlocks(table)
  eq('两列表格标签', kinds(page), ['table', 'table'])
  eq('表格计数', page.counts.table, 2)
  eq('表格标签文案', pdfLayoutKindLabel('table'), '表格')
}

{
  const table = [
    block('a', 'A1\nA2\nA3', 12, { x: 0, w: 30, h: 42 }),
    block('b', 'B1\nB2\nB3', 12, { x: 50, w: 30, h: 42 }),
    block('c', 'C1\nC2\nC3', 12, { x: 100, w: 30, h: 42 }),
  ]
  eq('三列表格识别', [...pdfLayoutTableIds(table)], ['a', 'b', 'c'])
  eq('三列标签', kinds(classifyPdfLayoutBlocks(table)), ['table', 'table', 'table'])
}

{
  const long = [
    block('a', 'This is a two-column paragraph that runs long.\nAnd it keeps running.',
      12, { x: 0, w: 80, h: 30 }),
    block('b', 'Another column with long prose text here.\nStill long.', 12, { x: 100, w: 80, h: 30 }),
  ]
  eq('两栏长文不硬判表格', [...pdfLayoutTableIds(long)], [])
  eq('长文落正文', kinds(classifyPdfLayoutBlocks(long)), ['paragraph', 'paragraph'])
}

{
  const oneRow = [
    block('a', 'A1', 12, { x: 0, w: 40 }),
    block('b', 'B1', 12, { x: 60, w: 40 }),
  ]
  eq('单行并排不当表格', [...pdfLayoutTableIds(oneRow)], [])
}

{
  const misaligned = [
    block('a', 'A1\nA2', 12, { x: 0, w: 40, h: 30 }),
    block('b', 'B1\nB2', 12, { x: 60, w: 40, h: 60 }),
  ]
  eq('底边不对齐不当表格', [...pdfLayoutTableIds(misaligned)], [])
}

{
  const overlap = [
    block('a', 'A1\nA2', 12, { x: 0, w: 60, h: 30 }),
    block('b', 'B1\nB2', 12, { x: 30, w: 60, h: 30 }),
  ]
  eq('横向重叠不当表格', [...pdfLayoutTableIds(overlap)], [])
}

{
  const table = [
    block('a', '• A1\n• A2', 12, { x: 0, w: 40, h: 30 }),
    block('b', '• B1\n• B2', 12, { x: 60, w: 40, h: 30 }),
  ]
  eq('表格优先于列表标记', kinds(classifyPdfLayoutBlocks(table)), ['table', 'table'])
}

// ---- 5. 顺序、不可变与标签 ----------------------------------------------
{
  const input = [
    block('b2', '• later', 12),
    block('b1', 'Earlier', 12),
    block('body', 'Body text '.repeat(20), 12),
  ]
  const before = JSON.stringify(input)
  const page = classifyPdfLayoutBlocks(input)
  eq('输出保持输入顺序', page.items.map((item) => item.id), ['b2', 'b1', 'body'])
  eq('分类不修改输入', JSON.stringify(input), before)
  eq('标签文案-标题', pdfLayoutKindLabel('heading'), '标题')
  eq('标签文案-列表', pdfLayoutKindLabel('list'), '列表')
  eq('标签文案-表格', pdfLayoutKindLabel('table'), '表格')
  eq('标签文案-正文', pdfLayoutKindLabel('paragraph'), '正文')
  eq('未知标签回退正文', pdfLayoutKindLabel('unknown'), '正文')
}

// ---- 6. UI 接线 ---------------------------------------------------------
{
  check('引入语义纯函数', /classifyPdfLayoutBlocks, pdfLayoutKindLabel/.test(panel))
  check(
    '语义分类 useMemo',
    /const layoutKinds = useMemo\(\(\) => classifyPdfLayoutBlocks\(layoutBlocks\), \[layoutBlocks\]\)/.test(panel),
  )
  check('按 id 映射标签', /new Map\(layoutKinds\.items\.map\(\(item\) => \[item\.id, item\]\)\)/.test(panel))
  check('计数行', /启发式标签（当前显示）：标题 \{layoutKinds\.counts\.heading\}/.test(panel))
  check('表格计数', /表格 \{layoutKinds\.counts\.table\}/.test(panel))
  check('块标签 class', /pdf-layout-kind-\$\{tag\.kind\}/.test(panel))
  check('标题层级提示', /按字号推断的标题（第 \$\{tag\.level\} 级）/.test(panel))
  check('表格提示', /按并排短块与纵向对齐推断的疑似表格/.test(panel))
  check('明确不是结构树', /不是结构树/.test(panel))
  check('表格误判边界', /表格可能漏判或误判/.test(panel))
  check('旧摘要保留', /按版面抽到 \{layoutBlocks\.length\} 块/.test(panel))
  check(
    '块文字与项数仍渲染',
    /className="pdf-layout-text" title=\{b\.text\}[\s\S]{0,100}\{b\.text\}[\s\S]{0,160}\{b\.itemCount\} 项/.test(panel),
  )
  check(
    '语义标签不参与写回',
    !/writeAnnosTo[\s\S]{0,3000}layoutKinds/.test(
      ui.slice(ui.indexOf('const writeAnnosTo'), ui.indexOf('const writeAnnosTo') + 3000),
    ),
  )
}

// ---- 7. CSS ------------------------------------------------------------
{
  check('标签胶囊', /\.pdf-layout-kind \{/.test(css))
  check('标题标签色', /\.pdf-layout-kind-heading \{/.test(css))
  check('列表标签色', /\.pdf-layout-kind-list \{/.test(css))
  check('表格标签色', /\.pdf-layout-kind-table \{/.test(css))
  check('计数行样式', /\.pdf-layout-counts \{/.test(css))
}

console.log(`\nPDF 版面语义：${ok.length}/${ok.length + bad.length} 通过`)
if (bad.length) {
  console.log('\n失败：')
  for (const b of bad) console.log(' - ' + b)
  process.exitCode = 1
}
