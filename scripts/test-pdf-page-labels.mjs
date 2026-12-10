// v0.319 守卫：PDF /PageLabels 的只读映射。
//
// Weavon 把 /Outlines 当导航；PDF 自己的 PageLabels 是“印刷页码”这一层。
// 这里只把 pdf.js getPageLabels() 的字符串数组映射到 1-based 物理页号，
// 不写 /PageLabels、不改页序。

import fs from 'node:fs'
import {
  pdfPageFromInput,
  pdfPageLabelAt,
  pdfPageLabelBadge,
  pdfPageTargetLabel,
} from '../src/lib/pdf-page-labels.ts'

const ok = []
const bad = []
const check = (name, cond, extra = '') => (cond ? ok : bad).push(name + (extra ? ` — ${extra}` : ''))
const eq = (name, got, want) => check(name, JSON.stringify(got) === JSON.stringify(want), `得到 ${JSON.stringify(got)} / 期望 ${JSON.stringify(want)}`)
const read = (p) => fs.readFileSync(new URL(p, import.meta.url), 'utf8')

const ui = read('../src/components/PdfViewer.tsx')
const css = read('../src/components/PdfViewer.css')

const labels = ['i', 'ii', 'iii', 'A-1', 'A-2']

// ---- 1. 纯函数 ---------------------------------------------------------
{
  eq('null 无标签', pdfPageLabelAt(null, 1), '')
  eq('undefined 无标签', pdfPageLabelAt(undefined, 1), '')
  eq('空数组无标签', pdfPageLabelAt([], 1), '')
  eq('第 0 页无标签', pdfPageLabelAt(labels, 0), '')
  eq('负页无标签', pdfPageLabelAt(labels, -2), '')
  eq('NaN 页无标签', pdfPageLabelAt(labels, Number.NaN), '')
  eq('Infinity 页无标签', pdfPageLabelAt(labels, Number.POSITIVE_INFINITY), '')
  eq('越界页无标签', pdfPageLabelAt(labels, 6), '')
  eq('小数页向下取整', pdfPageLabelAt(labels, 2.9), 'ii')
  eq('标签去首尾空白', pdfPageLabelAt(['  iv  '], 1), 'iv')
  eq('非字符串标签忽略', pdfPageLabelAt([42, 'ok'], 1), '')
  eq('罗马数字标签', pdfPageLabelAt(labels, 3), 'iii')
  eq('前缀标签', pdfPageLabelAt(labels, 4), 'A-1')

  eq('与物理页号相同不显示', pdfPageLabelBadge(['1', '2'], 1), '')
  eq('不同才显示', pdfPageLabelBadge(['i', 'ii'], 2), 'ii')
  eq('保留前导零差异', pdfPageLabelBadge(['01', '02'], 1), '01')
  eq('空格 trim 后相同不显示', pdfPageLabelBadge([' 3 '], 3), '')
  eq('空标签不显示', pdfPageLabelBadge([''], 1), '')
  eq('越界 badge 为空', pdfPageLabelBadge(labels, 9), '')

  eq('大纲目标 null 为空', pdfPageTargetLabel(null, null), '')
  eq('大纲目标无标签', pdfPageTargetLabel(null, 4), 'p.4')
  eq('大纲目标带标签', pdfPageTargetLabel(labels, 4), 'p.4 · A-1')
  eq('大纲目标同页号不重复', pdfPageTargetLabel(['1', '2'], 1), 'p.1')
  eq('大纲目标非法页为空', pdfPageTargetLabel(labels, 0), '')
  eq('大纲目标小数向下取整', pdfPageTargetLabel(labels, 2.9), 'p.2 · ii')

  const before = JSON.stringify(labels)
  pdfPageLabelAt(labels, 4)
  pdfPageLabelBadge(labels, 4)
  pdfPageTargetLabel(labels, 4)
  eq('统计不改输入', JSON.stringify(labels), before)

  // v0.325：页码框的标签/物理页解析
  eq('页标签跳转', pdfPageFromInput(labels, 'A-1', 5), 4)
  eq('页标签大小写不敏感', pdfPageFromInput(labels, 'a-1', 5), 4)
  eq('页标签去空白', pdfPageFromInput(labels, '  A-2  ', 5), 5)
  eq('罗马页标签', pdfPageFromInput(['i', 'ii', 'iii', 'iv'], 'iv', 4), 4)
  eq('数字物理页', pdfPageFromInput(labels, '3', 5), 3)
  eq('数字标签优先于物理页', pdfPageFromInput(['x', 'y', '2'], '2', 3), 3)
  eq('p.4 写法按物理页', pdfPageFromInput(labels, 'p.4', 5), 4)
  eq('空输入为空', pdfPageFromInput(labels, '', 5), null)
  eq('纯空白为空', pdfPageFromInput(labels, '   ', 5), null)
  eq('无标签时接数字', pdfPageFromInput(null, '4', 5), 4)
  eq('无标签时不认字母', pdfPageFromInput(null, 'iv', 5), null)
  eq('未知标签为空', pdfPageFromInput(labels, 'zz', 5), null)
  eq('第 0 页为空', pdfPageFromInput(labels, '0', 5), null)
  eq('负数页为空', pdfPageFromInput(labels, '-1', 5), null)
  eq('越界夹到末页', pdfPageFromInput(labels, '99', 5), 5)
  eq('无页数时为空', pdfPageFromInput(labels, '1', 0), null)
  eq('重复标签取第一处', pdfPageFromInput(['a', 'a', 'b'], 'a', 3), 1)
  eq('大小写唯一才认', pdfPageFromInput(['I', 'II'], 'ii', 2), 2)
  eq('大小写歧义不猜', pdfPageFromInput(['AB', 'ab'], 'Ab', 2), null)
  eq('超出页数的标签忽略', pdfPageFromInput(['i', 'ii', 'iii'], 'iii', 2), null)
  eq('非字符串标签忽略', pdfPageFromInput([42, 'ok'], 'ok', 1), null)
  const beforeInput = JSON.stringify(labels)
  pdfPageFromInput(labels, 'A-1', 5)
  eq('页码解析不改输入', JSON.stringify(labels), beforeInput)
}

// ---- 2. UI 接线 --------------------------------------------------------
{
  check('引入页标签模块', /from '\.\.\/lib\/pdf-page-labels'/.test(ui))
  check('页标签状态', /const \[pageLabels, setPageLabels\] = useState<string\[\] \| null>\(null\)/.test(ui))
  check('读 pdf.js PageLabels', /\.getPageLabels\(\)/.test(ui))
  check('换文档复位页标签', /setPageLabels\(null\)[\s\S]{0,120}if \(!doc\)/.test(ui))
  check('页标签失败静默', /页标签是增强信息，失败不能影响正文\/导航/.test(ui))
  check('侧栏逐页映射', /pdfPageLabelBadge\(pageLabels, n\)/.test(ui))
  check('侧栏显示标签', /className="pdf-page-label"[\s\S]{0,80}\{label\}/.test(ui))
  check('页行依赖页标签', /pageSel, pageLabels, gotoPage, togglePage/.test(ui))
  check('工具栏当前页标签', /const curPageLabel = pdfPageLabelBadge\(pageLabels, curPage\)/.test(ui))
  check('当前页标签 title', /title=\{`PDF 页标签：\$\{curPageLabel\}`\}/.test(ui))
  check('大纲两路都取目标标签', (ui.match(/pdfPageTargetLabel\(pageLabels, o\.page\)/g) ?? []).length === 2)
  check('大纲两路都显示目标胶囊', (ui.match(/\{o\.page !== null && target &&/g) ?? []).length === 2)
  check('大纲目标 title 带标签', /第 \$\{o\.page\} 页\$\{label \? ` · 标签 \$\{label\}` : ''\}/.test(ui))
  check('大纲标题与目标分开', /pdf-outline-title[\s\S]{0,160}pdf-outline-target/.test(ui))
  check('只读不写 PageLabels', !/writeBytes\([\s\S]{0,800}pageLabels/.test(ui))
}

// ---- 2b. UI 接线：页码框接受印刷标签 ---------------------------------
{
  check('页码框引入标签解析', /pdfPageFromInput, pdfPageLabelBadge, pdfPageTargetLabel/.test(ui))
  check('页码草稿状态', /const \[pageInput, setPageInput\] = useState\('1'\)/.test(ui))
  check('当前页回填页码框', /setPageInput\(String\(curPage\)\)/.test(ui))
  check('提交走 PageLabels 解析', /pdfPageFromInput\(pageLabels, pageInput, d\.numPages\)/.test(ui))
  check('页码框改成文本', /className="tb-input pdf-page-input"[\s\S]{0,260}type="text"[\s\S]{0,260}value=\{pageInput\}/.test(ui))
  check('页码框提示标签', /输入物理页码或 PDF 页标签/.test(ui))
  check('页码框占位随标签变化', /placeholder=\{pageLabels\?\.length \? '页码\/标签' : '页码'\}/.test(ui))
  check('Enter 提交', /e\.key === 'Enter'[\s\S]{0,90}commitPageInput\(\)/.test(ui))
  check('Escape 恢复当前页', /e\.key === 'Escape'[\s\S]{0,90}setPageInput\(String\(curPage\)\)/.test(ui))
  check('失焦也提交', /onBlur=\{commitPageInput\}/.test(ui))
  check('无效输入有状态句', /页码或页标签无效/.test(ui))
  check('提交后夹到页数', /clampPdfPage\(page, d\.numPages\)/.test(ui))
  check('页码框可访问名', /aria-label="页码或页标签"/.test(ui))
}

// ---- 3. CSS ------------------------------------------------------------
{
  check('页标签胶囊样式', /\.pdf-page-label \{[\s\S]{0,220}text-overflow: ellipsis/.test(css))
  check('大纲标题省略号', /\.pdf-outline-title \{[\s\S]{0,180}text-overflow: ellipsis/.test(css))
  check('大纲目标胶囊样式', /\.pdf-outline-target \{[\s\S]{0,220}white-space: nowrap/.test(css))
  check('页码框留出标签宽度', /\.pdf-page-input \{[\s\S]{0,80}width: 72px/.test(css))
}

console.log(`\nPDF 页标签：${ok.length}/${ok.length + bad.length} 通过`)
if (bad.length) {
  console.log('\n失败：')
  for (const b of bad) console.log(' - ' + b)
  process.exitCode = 1
}
