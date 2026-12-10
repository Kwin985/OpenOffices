// v0.299 守卫：PDF 标注侧栏筛选。
//
// 筛选面与侧栏摘要一致：原文/内容 + 类型中文名/英文 kind + P 页码/裸页码。
// 只影响列表显示；页面覆盖层仍用完整 annosByPage。空查询返回原数组引用。

import fs from 'node:fs'
import { filterPdfAnnos, pdfAnnoSearchText } from '../src/lib/pdf-anno-filter.ts'

const ok = []
const bad = []
const check = (name, cond, extra = '') => (cond ? ok : bad).push(name + (extra ? ` — ${extra}` : ''))
const eq = (name, got, want) => check(name, got === want, `得到 ${JSON.stringify(got)} / 期望 ${JSON.stringify(want)}`)
const read = (p) => fs.readFileSync(new URL(p, import.meta.url), 'utf8')

const annos = [
  { id: 'a1', kind: 'highlight', page: 1, text: 'Chapter One', color: '#ff0' },
  { id: 'a2', kind: 'note', page: 2, content: '请核对预算', color: '#fa0' },
  { id: 'a3', kind: 'rect', page: 12, color: '#0af' },
  { id: 'a4', kind: 'ink', page: 3, color: '#0f0' },
  { id: 'a5', kind: 'stamp', page: 4, text: 'Approved', color: '#f00' },
  { id: 'a6', kind: 'textbox', page: 5, text: '加字内容', color: '#00f' },
]
const ids = (list) => list.map((a) => a.id).join(',')

// ---- 1. 空查询与边界 ---------------------------------------------------
{
  const empty = []
  check('空数组空查询原引用', filterPdfAnnos(empty, '') === empty)
  check('空数组空白查询原引用', filterPdfAnnos(empty, '  \t') === empty)
  check('非空数组空查询原引用', filterPdfAnnos(annos, '') === annos)
  check('非空数组纯空白原引用', filterPdfAnnos(annos, ' \n ') === annos)
  eq('空数组有查询仍空', filterPdfAnnos([], 'x').length, 0)
  check('有查询返回新数组', filterPdfAnnos(annos, 'a') !== annos)
}

// ---- 2. 原文与内容匹配 -------------------------------------------------
{
  eq('原文大小写不敏感', filterPdfAnnos(annos, 'chapter').length, 1)
  eq('原文大写命中', filterPdfAnnos(annos, 'APPROVED').length, 1)
  eq('内容中文命中', filterPdfAnnos(annos, '预算').length, 1)
  eq('内容首尾空白裁掉', filterPdfAnnos(annos, '  核对  ').length, 1)
  eq('中文文本框命中', filterPdfAnnos(annos, '加字').length, 1)
  eq('无命中返回空', filterPdfAnnos(annos, '不存在的标注').length, 0)
  eq('不匹配 color', filterPdfAnnos(annos, '#ff0').length, 0)
  eq('不匹配 id', filterPdfAnnos(annos, 'a1').length, 0)
}

// ---- 3. 类型中文名与英文 kind ------------------------------------------
{
  eq('高亮中文名', filterPdfAnnos(annos, '高亮').length, 1)
  eq('便签中文名', filterPdfAnnos(annos, '便签').length, 1)
  eq('矩形中文名', filterPdfAnnos(annos, '矩形').length, 1)
  eq('手绘中文名', filterPdfAnnos(annos, '手绘').length, 1)
  eq('图章中文名', filterPdfAnnos(annos, '图章').length, 1)
  eq('文本框中文名', filterPdfAnnos(annos, '文本框').length, 1)
  eq('英文 kind highlight', filterPdfAnnos(annos, 'highlight').length, 1)
  eq('英文 kind textbox', filterPdfAnnos(annos, 'textbox').length, 1)
  eq('未知 kind 也能按原名搜', filterPdfAnnos([{ id: 'x', kind: 'freetext2', page: 1 }], 'freetext2').length, 1)
}

// ---- 4. 页码匹配 -------------------------------------------------------
{
  eq('P 页码', filterPdfAnnos(annos, 'P12').length, 1)
  eq('小写 p 页码', filterPdfAnnos(annos, 'p4').length, 1)
  eq('裸页码', filterPdfAnnos(annos, '5').length, 1)
  eq('页码无命中', filterPdfAnnos(annos, 'P99').length, 0)
  eq('页码按整体文本匹配而非数值比较', filterPdfAnnos(annos, '1').length, 2)
}

// ---- 5. 顺序、引用与不修改输入 ----------------------------------------
{
  const hits = filterPdfAnnos(annos, '另')
  eq('无命中不扰乱顺序', hits.length, 0)
  const pageHits = filterPdfAnnos(annos, 'p')
  eq('P 前缀命中全部且保持顺序', ids(pageHits), 'a1,a2,a3,a4,a5,a6')
  check('命中对象引用保留', pageHits.every((a) => annos.includes(a)))
  const before = ids(annos)
  filterPdfAnnos(annos, '预算')
  eq('不修改原数组', ids(annos), before)
  const readonly = Object.freeze(annos.map((a) => Object.freeze({ ...a })))
  eq('只读数组可用', filterPdfAnnos(readonly, '矩形').length, 1)
  const extra = annos.map((a) => ({ ...a, rects: [{ x: 1, y: 2, w: 3, h: 4 }] }))
  const got = filterPdfAnnos(extra, 'chapter')[0]
  check('泛型保留额外字段', got && got.rects[0].w === 3)
}

// ---- 6. 元字符与文本面 -------------------------------------------------
{
  const weird = [
    { id: 'w1', kind: 'textbox', page: 1, text: 'A.B' },
    { id: 'w2', kind: 'textbox', page: 1, text: 'AXB' },
    { id: 'w3', kind: 'textbox', page: 1, text: 'A[1]' },
  ]
  eq('点号按字面', filterPdfAnnos(weird, 'A.B').length, 1)
  eq('方括号按字面', filterPdfAnnos(weird, '[1]').length, 1)
  eq('星号没有模式含义', filterPdfAnnos(weird, '*').length, 0)
  const text = pdfAnnoSearchText(annos[0])
  check('搜索文本含原文', text.includes('chapter one'))
  check('搜索文本含类型中文名', text.includes('高亮'))
  check('搜索文本含 P 页码', text.includes('p1'))
}

// ---- 7. 接线：PdfViewer -------------------------------------------------
{
  const src = read('../src/components/PdfViewer.tsx')
  check('引入筛选纯函数', /filterPdfAnnos[\s\S]{0,220}from '\.\.\/lib\/pdf-anno-filter'/.test(src))
  check('有标注查询状态', /const \[annoQuery, setAnnoQuery\] = useState\(''\)/.test(src))
  check('有筛选标志', /const annoFiltering = annoQuery\.trim\(\)\.length > 0 \|\| annoKind !== 'all'/.test(src))
  check('shownAnnos 走 memo', /const shownAnnos = useMemo\([\s\S]{0,100}filterPdfAnnos\(annos, annoQuery, annoKind\)[\s\S]{0,80}\[annos, annoQuery, annoKind\]/.test(src))
  check('筛选条只在有标注时显示', /annos\.length > 0[\s\S]{0,240}pdf-annos-tools/.test(src))
  check('输入框 placeholder', /placeholder="筛选标注文字\/类型\/页码"/.test(src))
  check('输入框 aria 标签', /aria-label="筛选标注"/.test(src))
  check('Esc 先阻止默认再清空', /e\.key === 'Escape'[\s\S]{0,120}preventDefault\(\)[\s\S]{0,120}stopPropagation\(\)[\s\S]{0,120}setAnnoQuery\(''\)/.test(src))
  check('有清空按钮', /title="清空标注筛选"/.test(src) && /setAnnoQuery\(''\)/.test(src))
  check('有命中计数', /命中 \{shownAnnos\.length\} \/ 共 \{annos\.length\} 条标注/.test(src))
  check('列表改用 shownAnnos', /shownAnnos\.map\(\(a\)/.test(src))
  check('无匹配空态', /没有匹配/.test(src) && /该类型暂无标注/.test(src))
  check('无标注旧空态保留', /选中文字后可加高亮或便签/.test(src))
  check('换文档清空查询', /setAnnos\(\[\]\)[\s\S]{0,80}setAnnoQuery\(''\)/.test(src))
  check('标注删空后查询复位', /if \(annos\.length === 0\)[\s\S]{0,80}setAnnoQuery\(''\)/.test(src))
  check('页面覆盖层仍用完整 annosByPage', /groupByPage\(annos\)/.test(src) && !/groupByPage\(shownAnnos\)/.test(src))
  check('跳转与删除入口未回退', /setSelAnno\(a\.id\)[\s\S]{0,80}gotoPage\(a\.page\)/.test(src) && /removeAnno\(a\.id\)/.test(src))
}

// ---- 8. 样式 -----------------------------------------------------------
{
  const css = read('../src/components/PdfViewer.css')
  check('标注筛选行样式', /\.pdf-annos-tools \{/.test(css))
  check('筛选行不随列表滚动', /\.pdf-annos-tools \{[^}]*flex: 0 0 auto/.test(css))
  check('筛选行有底部分隔线', /\.pdf-annos-tools \{[^}]*border-bottom: 1px solid var\(--border\)/.test(css))
}

const total = ok.length + bad.length
console.log(`\nPDF 标注筛选：${ok.length}/${total} 通过`)
if (bad.length) {
  console.log('\n失败：')
  for (const b of bad) console.log(' - ' + b)
  process.exitCode = 1
}
