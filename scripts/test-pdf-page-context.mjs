// v0.288 PDF 缩略图右键菜单：纯条目表 + 显式页接线。
//
// 右键缩略图是页操作的天然入口，但这一层刻意不放删除/合并/拆分：那些仍留在
// 「页面」栏，保留选中页与确认语境。这里只做跳转、复制此页、此页后插空白、左右转。

import fs from 'node:fs'
import { pdfPageContextItems, pdfContextItems } from '../src/lib/context-menu.ts'

const ok = []
const bad = []
const check = (name, cond, extra = '') => {
  ;(cond ? ok : bad).push(name + (extra ? ` — ${extra}` : ''))
}
const eq = (name, got, want) => check(name, JSON.stringify(got) === JSON.stringify(want), `得到 ${JSON.stringify(got)} / 期望 ${JSON.stringify(want)}`)

const base = { page: 2, total: 5, hasDoc: true, busy: false }
const ids = (s) => pdfPageContextItems(s).map((it) => it.id)
const item = (s, id) => pdfPageContextItems(s).find((it) => it.id === id)

// ───────────────────── 1. 条目与顺序 ─────────────────────
{
  eq('条目：只有一枚分隔线', ids(base).filter((id) => id.startsWith('sep-')).length, 1)
  eq('条目：顺序固定', ids(base), ['gotoPage', 'sep-page-ops', 'duplicatePage', 'insertBlankAfter', 'rotateLeftPage', 'rotateRightPage'])
  eq('条目：头项带目标页号', item(base, 'gotoPage')?.label, '跳到第 2 页')
  eq('条目：复制此页', item(base, 'duplicatePage')?.label, '复制此页')
  eq('条目：插空白', item(base, 'insertBlankAfter')?.label, '在此页后插入空白页')
  eq('条目：左转', item(base, 'rotateLeftPage')?.label, '左转 90°')
  eq('条目：右转', item(base, 'rotateRightPage')?.label, '右转 90°')
  eq('条目：常态没有 disabled 属性', pdfPageContextItems(base).filter((it) => !it.separator).every((it) => it.disabled === undefined), true)
  check('条目：不提供删除', !ids(base).some((id) => /remove|delete/i.test(id)))
  check('条目：不提供合并/拆分/提取', !ids(base).some((id) => /merge|split|extract/i.test(id)))
  eq('条目：分隔线不带 disabled', item(base, 'sep-page-ops')?.disabled, undefined)
}

// ───────────────────── 2. 忙 / 页码越界 / 无文档 ─────────────────────
{
  const busy = pdfPageContextItems({ ...base, busy: true })
  eq('忙：跳转仍可用', busy.find((it) => it.id === 'gotoPage')?.disabled, undefined)
  eq('忙：复制灰掉', busy.find((it) => it.id === 'duplicatePage')?.disabled, true)
  eq('忙：插空白灰掉', busy.find((it) => it.id === 'insertBlankAfter')?.disabled, true)
  eq('忙：左转灰掉', busy.find((it) => it.id === 'rotateLeftPage')?.disabled, true)
  eq('忙：右转灰掉', busy.find((it) => it.id === 'rotateRightPage')?.disabled, true)

  const noDoc = pdfPageContextItems({ ...base, hasDoc: false })
  eq('无文档：全部动作灰掉', noDoc.filter((it) => !it.separator).every((it) => it.disabled === true), true)

  const low = pdfPageContextItems({ ...base, page: 0 })
  eq('页码 0：跳转灰掉', low.find((it) => it.id === 'gotoPage')?.disabled, true)
  eq('页码 0：复制灰掉', low.find((it) => it.id === 'duplicatePage')?.disabled, true)

  const high = pdfPageContextItems({ ...base, page: 6 })
  eq('页码越界：跳转灰掉', high.find((it) => it.id === 'gotoPage')?.disabled, true)
  eq('页码越界：旋转灰掉', high.find((it) => it.id === 'rotateRightPage')?.disabled, true)
}

// ───────────────────── 3. 原文字菜单不受影响 ─────────────────────
{
  const textIds = pdfContextItems({
    hasSelection: true,
    hasDoc: true,
    canZoomIn: true,
    canZoomOut: true,
    atActualSize: false,
    hasPrev: true,
    hasNext: false,
  }).map((it) => it.id)
  check('文字菜单：仍有复制/缩放/打印', ['copy', 'zoomIn', 'fitWidth', 'print'].every((id) => textIds.includes(id)))
  check('文字菜单：没有被页操作污染', !textIds.some((id) => /duplicatePage|rotateLeftPage|insertBlankAfter/.test(id)))
}

// ───────────────────── 4. PdfViewer 接线 ─────────────────────
{
  const ui = fs.readFileSync(new URL('../src/components/PdfViewer.tsx', import.meta.url), 'utf8')
  const css = fs.readFileSync(new URL('../src/components/Workspace.css', import.meta.url), 'utf8')

  check('接线：导入页菜单条目', /pdfPageContextItems/.test(ui))
  check('接线：thumbMenu 带页号', /const \[thumbMenu, setThumbMenu\] = useState<\{ x: number; y: number; page: number \} \| null>\(null\)/.test(ui))
  check('接线：缩略图挂 onContextMenu', /data-thumb=\{n\}[\s\S]*?onContextMenu=\{\(e\) => \{[\s\S]*?setThumbMenu\(\{ x: e\.clientX, y: e\.clientY, page: n \}\)/.test(ui))
  check('接线：右键阻止浏览器的默认菜单', /e\.preventDefault\(\)[\s\S]*?e\.stopPropagation\(\)[\s\S]*?setThumbMenu/.test(ui))
  check('接线：打开缩略图菜单时收起文字菜单', /setCtxMenu\(null\)[\s\S]*?setThumbMenu\(\{ x: e\.clientX, y: e\.clientY, page: n \}\)/.test(ui))
  check('接线：点外只关缩略图菜单', /closest\('\.pdf-thumb-menu'\)/.test(ui))
  check('接线：缩略图栏滚动也收起', /thumbs\?\.addEventListener\('scroll', close, \{ passive: true \}\)/.test(ui))
  check('接线：离开缩略图栏收起', /sideTab !== 'thumbs'\) setThumbMenu\(null\)/.test(ui))
  check('接线：正文右键也收起缩略图菜单', /setPop\(null\)[\s\S]*?setThumbMenu\(null\)[\s\S]*?setCtxMenu/.test(ui))
  check('接线：Esc 收起', /thumbMenu\) return[\s\S]*?Escape[\s\S]*?close\(\)/.test(ui))
  check('接线：菜单条目由纯函数生成', /pdfPageContextItems\(\{[\s\S]*?page: thumbMenu\.page[\s\S]*?total: numPages[\s\S]*?hasDoc: !!doc[\s\S]*?busy: pageBusy/.test(ui))
  check('接线：菜单目标页头', /第 \{thumbMenu\.page\} 页 · 写回原文件/.test(ui))
  check('接线：点条目先关菜单再执行', /setThumbMenu\(null\)[\s\S]*?runThumbPageCtx\(it\.id, thumbMenu\.page\)/.test(ui))

  check('执行：跳转走 gotoPage', /if \(id === 'gotoPage'\) \{\s*gotoPage\(page\)/.test(ui))
  check('执行：先读当前总页数并拦越界', /const total = docRef\.current\?\.numPages \?\? 0[\s\S]*?page < 1 \|\| page > total/.test(ui))
  check('执行：忙时拒绝写操作', /if \(pageBusyRef\.current\) return/.test(ui))
  check('执行：复制只传这一页', /pageOp\(\s*'复制此页'[\s\S]*?\[page\],\s*page,/.test(ui))
  check('执行：复制用 duplicatePagesInPlace', /duplicatePagesInPlace\(path, pages\)/.test(ui))
  check('执行：插空白只传这一页', /pageOp\(\s*'插入空白页'[\s\S]*?insertBlankPagesInPlace\(path, pages, 1\)[\s\S]*?\[page\],\s*page,/.test(ui))
  check('执行：旋转只传这一页', /pageOp\(\s*'旋转此页'[\s\S]*?rotatePagesInPlace\(path, pages, delta\)[\s\S]*?\[page\],\s*page,/.test(ui))
  check('执行：左转负 90', /id === 'rotateLeftPage' \? -90 : 90/.test(ui))
  check('执行：不碰 pageSel', !/runThumbPageCtx[\s\S]{0,1200}setPageSel/.test(ui))

  check('CSS：菜单最小宽度', /\.pdf-thumb-menu\b/.test(css) && /min-width: 208px/.test(css))
  check('CSS：目标页头分隔线', /\.pdf-thumb-menu-head\b/.test(css) && /border-bottom: 1px solid var\(--border\)/.test(css))
  check('未回退：页面栏仍有删除/合并/拆分', /删除页/.test(ui) && /合并其他 PDF/.test(ui) && /拆分为单页/.test(ui))
}

const total = ok.length + bad.length
if (bad.length) {
  console.error(`\n✗ ${bad.length}/${total} 项失败：`)
  for (const b of bad) console.error('  - ' + b)
  process.exit(1)
}
console.log(`✓ ${total} 项全过（${ok.length} 项守卫）`)
