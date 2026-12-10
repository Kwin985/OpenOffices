// v0.301 守卫：PDF 标注类型筛选与类型计数。
//
// 类型只收窄侧栏列表，与正文/页码搜索取交集；页面覆盖层仍吃完整 annosByPage。
// 计数按全部标注算，未知 kind 只进“全部”，不污染八种类型选项。

import fs from 'node:fs'
import {
  filterPdfAnnos,
  pdfAnnoKindCounts,
  pdfAnnoSearchText,
  PDF_ANNO_FILTER_KINDS,
  PDF_ANNO_KIND_LABEL,
} from '../src/lib/pdf-anno-filter.ts'

const ok = []
const bad = []
const check = (name, cond, extra = '') => (cond ? ok : bad).push(name + (extra ? ` — ${extra}` : ''))
const eq = (name, got, want) => check(name, JSON.stringify(got) === JSON.stringify(want), `得到 ${JSON.stringify(got)} / 期望 ${JSON.stringify(want)}`)
const read = (p) => fs.readFileSync(new URL(p, import.meta.url), 'utf8')

const annos = [
  { id: 'h1', kind: 'highlight', page: 1, text: '预算表' },
  { id: 'h2', kind: 'highlight', page: 2, text: '附件' },
  { id: 'n1', kind: 'note', page: 3, content: '请核对预算' },
  { id: 'r1', kind: 'rect', page: 4, text: '框住这段' },
  { id: 'e1', kind: 'ellipse', page: 5 },
  { id: 'l1', kind: 'line', page: 6 },
  { id: 'i1', kind: 'ink', page: 7 },
  { id: 's1', kind: 'stamp', page: 8, text: 'Approved' },
  { id: 't1', kind: 'textbox', page: 9, text: '加字' },
  { id: 'x1', kind: 'freetext2', page: 10, text: '未知类型' },
]
const ids = (list) => list.map((a) => a.id)

// ---- 1. 默认全部 / 空条件 ----------------------------------------------
{
  check('空数组空查询引用自身', (() => { const a = []; return filterPdfAnnos(a, '', 'all') === a })())
  check('非空数组空查询全部原引用', filterPdfAnnos(annos, '', 'all') === annos)
  check('省略 kind 等同 all', filterPdfAnnos(annos, '') === annos)
  check('纯空白查询全部原引用', filterPdfAnnos(annos, '  ', 'all') === annos)
  check('类型筛选即使空查询也返回新数组', filterPdfAnnos(annos, '', 'highlight') !== annos)
}

// ---- 2. 类型单选 -------------------------------------------------------
{
  eq('高亮两条', ids(filterPdfAnnos(annos, '', 'highlight')), ['h1', 'h2'])
  eq('便签一条', ids(filterPdfAnnos(annos, '', 'note')), ['n1'])
  eq('矩形一条', ids(filterPdfAnnos(annos, '', 'rect')), ['r1'])
  eq('椭圆一条', ids(filterPdfAnnos(annos, '', 'ellipse')), ['e1'])
  eq('直线一条', ids(filterPdfAnnos(annos, '', 'line')), ['l1'])
  eq('手绘一条', ids(filterPdfAnnos(annos, '', 'ink')), ['i1'])
  eq('图章一条', ids(filterPdfAnnos(annos, '', 'stamp')), ['s1'])
  eq('文本框一条', ids(filterPdfAnnos(annos, '', 'textbox')), ['t1'])
  eq('类型无命中搜索', ids(filterPdfAnnos(annos, '不存在', 'highlight')), [])
}

// ---- 3. 类型 + 搜索取交集 ----------------------------------------------
{
  eq('高亮 + 预算', ids(filterPdfAnnos(annos, '预算', 'highlight')), ['h1'])
  eq('便签 + 预算', ids(filterPdfAnnos(annos, '预算', 'note')), ['n1'])
  eq('高亮 + 附件', ids(filterPdfAnnos(annos, '附件', 'highlight')), ['h2'])
  eq('高亮 + 便签文本无交集', ids(filterPdfAnnos(annos, '核对', 'highlight')), [])
  eq('类型 + 类型中文名搜索', ids(filterPdfAnnos(annos, '矩形', 'rect')), ['r1'])
  eq('图章 + 原文', ids(filterPdfAnnos(annos, 'approved', 'stamp')), ['s1'])
}

// ---- 4. 计数 -----------------------------------------------------------
{
  const counts = pdfAnnoKindCounts(annos)
  eq('全部计数含未知类型', counts.all, 10)
  eq('高亮计数', counts.highlight, 2)
  eq('便签计数', counts.note, 1)
  eq('矩形计数', counts.rect, 1)
  eq('椭圆计数', counts.ellipse, 1)
  eq('直线计数', counts.line, 1)
  eq('手绘计数', counts.ink, 1)
  eq('图章计数', counts.stamp, 1)
  eq('文本框计数', counts.textbox, 1)
  eq('未知类型不长选项', counts.freetext2, undefined)
  eq('空数组计数全零', Object.values(pdfAnnoKindCounts([])).reduce((a, b) => a + b, 0), 0)
  check('类型清单固定九项', PDF_ANNO_FILTER_KINDS.join(',') === 'all,highlight,note,rect,ellipse,line,ink,stamp,textbox')
}

// ---- 5. 标签与搜索文本 -------------------------------------------------
{
  eq('八种中文标签', Object.keys(PDF_ANNO_KIND_LABEL).length, 8)
  eq('高亮标签', PDF_ANNO_KIND_LABEL.highlight, '高亮')
  eq('文本框标签', PDF_ANNO_KIND_LABEL.textbox, '文本框')
  const text = pdfAnnoSearchText(annos[0])
  check('搜索文本含原文', text.includes('预算表'))
  check('搜索文本含类型名', text.includes('高亮'))
  check('搜索文本含页码', text.includes('p1'))
}

// ---- 6. 顺序、引用与不修改输入 ----------------------------------------
{
  const hits = filterPdfAnnos(annos, '', 'highlight')
  eq('命中顺序保持', ids(hits), ['h1', 'h2'])
  check('命中对象引用保留', hits.every((a) => annos.includes(a)))
  const before = ids(annos)
  filterPdfAnnos(annos, '预算', 'note')
  eq('不修改原数组', ids(annos), before)
  const frozen = Object.freeze(annos.map((a) => Object.freeze({ ...a })))
  eq('只读数组可用', ids(filterPdfAnnos(frozen, '', 'textbox')), ['t1'])
  const extra = annos.map((a) => ({ ...a, rects: [{ x: 1, y: 2, w: 3, h: 4 }] }))
  const got = filterPdfAnnos(extra, '', 'rect')[0]
  check('泛型保留额外字段', got && got.rects[0].w === 3)
}

// ---- 7. 接线：PdfViewer -------------------------------------------------
{
  const src = read('../src/components/PdfViewer.tsx')
  check('引入类型筛选与计数', /pdfAnnoKindCounts/.test(src) && /PDF_ANNO_FILTER_KINDS/.test(src) && /PDF_ANNO_KIND_LABEL/.test(src))
  check('有类型状态', /const \[annoKind, setAnnoKind\] = useState<PdfAnnoFilterKind>\('all'\)/.test(src))
  check('筛选标志包含类型', /const annoFiltering = annoQuery\.trim\(\)\.length > 0 \|\| annoKind !== 'all'/.test(src))
  check('shownAnnos 收到类型', /filterPdfAnnos\(annos, annoQuery, annoKind\)/.test(src))
  check('shownAnnos 依赖类型', /\[annos, annoQuery, annoKind\]/.test(src))
  check('类型计数走 memo', /const annoCounts = useMemo\(\(\) => pdfAnnoKindCounts\(annos\), \[annos\]\)/.test(src))
  check('有类型下拉', /className="tb-select pdf-annos-kind"/.test(src) && /aria-label="按标注类型筛选"/.test(src))
  check('下拉按清单生成', /PDF_ANNO_FILTER_KINDS\.map\(\(k\)/.test(src))
  check('下拉显示计数', /\(\{annoCounts\[k\]\}\)/.test(src))
  check('清空按钮同时复位类型', /setAnnoQuery\(''\)[\s\S]{0,80}setAnnoKind\('all'\)/.test(src))
  check('换文档清空类型', /setAnnos\(\[\]\)[\s\S]{0,120}setAnnoKind\('all'\)/.test(src))
  check('删空 effect 复位类型', /if \(annos\.length === 0\)[\s\S]{0,120}setAnnoKind\('all'\)/.test(src))
  check('类型无命中空态', /该类型暂无标注/.test(src))
  check('页面覆盖层仍用完整 annosByPage', /groupByPage\(annos\)/.test(src) && !/groupByPage\(shownAnnos\)/.test(src))
}

// ---- 8. 样式 -----------------------------------------------------------
{
  const css = read('../src/components/PdfViewer.css')
  check('类型下拉不伸缩', /\.pdf-annos-tools \.tb-select \{[^}]*flex: 0 0 auto/.test(css))
  check('类型下拉有最大宽度', /\.pdf-annos-tools \.tb-select \{[^}]*max-width: 112px/.test(css))
  check('类型下拉字号 12', /\.pdf-annos-tools \.tb-select \{[^}]*font-size: 12px/.test(css))
}

const total = ok.length + bad.length
console.log(`\nPDF 标注类型筛选：${ok.length}/${total} 通过`)
if (bad.length) {
  console.log('\n失败：')
  for (const b of bad) console.log(' - ' + b)
  process.exitCode = 1
}
