// v0.281：PDF 页壳缓存守卫。
// 1) 纯函数 pageHasOverlay 决定哪些页需要叠加 children；
// 2) PdfViewer 只给这些页传 children，其余页壳交给 React.memo 跳过。

import fs from 'node:fs'
import { pageHasOverlay } from '../src/lib/pdf-page-overlay'

const ok = []
const bad = []
const check = (name, cond, extra = '') => (cond ? ok : bad).push(name + (extra ? ` — ${extra}` : ''))
const read = (p) => fs.readFileSync(new URL(p, import.meta.url), 'utf8')

const base = {
  page: 7,
  annos: 0,
  forms: 0,
  edits: 0,
  teDraftPage: undefined,
  draftPage: undefined,
  selAPage: undefined,
  tool: 'text',
}
const at = (o) =>
  pageHasOverlay(o.page, o.annos, o.forms, o.edits, o.teDraftPage, o.draftPage, o.selAPage, o.tool)

check('空页不建叠加层', at(base) === false)
check('有标注就要叠加层', at({ ...base, annos: 1 }) === true)
check('有表单就要叠加层', at({ ...base, forms: 1 }) === true)
check('有待写改字就要叠加层', at({ ...base, edits: 1 }) === true)
check('改字草稿在本页要叠加层', at({ ...base, teDraftPage: 7 }) === true)
check('改字草稿在别页不叠加', at({ ...base, teDraftPage: 8 }) === false)
check('绘制草稿在本页要叠加层', at({ ...base, draftPage: 7 }) === true)
check('绘制草稿在别页不叠加', at({ ...base, draftPage: 6 }) === false)
check('标注模式选中本页标注要叠加层',
  at({ ...base, tool: 'anno', selAPage: 7 }) === true)
check('标注模式选中别页标注不叠加',
  at({ ...base, tool: 'anno', selAPage: 8 }) === false)
check('文字模式选中标注不叠加',
  at({ ...base, tool: 'text', selAPage: 7 }) === false)
check('改字模式选中标注不叠加',
  at({ ...base, tool: 'textedit', selAPage: 7 }) === false)
check('零页号也按同一口径', at({ ...base, page: 0, annos: 0 }) === false)
check('负计数不触发叠加', at({ ...base, annos: -1, forms: -1, edits: -1 }) === false)
check('页号相等才认草稿', at({ ...base, page: 2300, teDraftPage: 2300 }) === true)
check('页号不等不认草稿', at({ ...base, page: 2300, teDraftPage: 2299 }) === false)
check('空页即使有其他页草稿也不叠加',
  at({ ...base, page: 1, teDraftPage: 2, draftPage: 3, selAPage: 4 }) === false)

const ui = read('../src/components/PdfViewer.tsx')

check('组件引入 pageHasOverlay', /import \{ pageHasOverlay \} from '\.\.\/lib\/pdf-page-overlay'/.test(ui))
check('页壳是 memo 组件', /const PdfPageShell = memo\(function PdfPageShell\(\{/.test(ui))
check('页壳接收页号/宽高/工具/点击回调/children',
  ['n', 'width', 'height', 'tool', 'onTextPick', 'children'].every((k) => new RegExp(`${k}[,:]`).test(ui)))
check('页壳自己渲染 data-page 与 canvas/textlayer',
  /data-page=\{n\}/.test(ui) && /className="pdf-canvas"/.test(ui) && /className="pdf-textlayer"/.test(ui))
check('页壳只在改字工具下挂点击捕获',
  /onClickCapture=\{onTextPick \? \(e\) => onTextPick\(e, n\) : undefined\}/.test(ui))
check('组件用 pageHasOverlay 决定 children',
  /const hasOverlay = pageHasOverlay\(\s*n,/.test(ui) && /\{hasOverlay && \(/.test(ui))
check('页壳点击回调是稳定 useCallback',
  /const tePickRef = useRef\(tePick\)/.test(ui) &&
  /tePickRef\.current = tePick/.test(ui) &&
  /const onPageTextPick = useCallback\(\(e: React\.MouseEvent<HTMLDivElement>, n: number\) => \{/.test(ui))
check('只有改字模式传非空 onTextPick',
  /onTextPick=\{tool === 'textedit' \? onPageTextPick : null\}/.test(ui))
check('页表返回 PdfPageShell 而不是内联 div',
  /<PdfPageShell[\s\S]{0,220}n=\{n\}/.test(ui) && !/onClickCapture=\{tool === 'textedit' \? \(e\) => void tePick\(e, n\)/.test(ui))

console.log(`通过 ${ok.length} 项` + (bad.length ? `，**失败 ${bad.length} 项**` : '，失败 0 项'))
for (const b of bad) console.log(`FAIL ${b}`)
if (bad.length) process.exitCode = 1
