// v0.262 PDF 视图操作断言（键盘缩放 / 全选本页文字 / 内容区右键菜单）。
//
// 这一轮补的是「PDF 读起来顺不顺手」的最后几处缺口：此前缩放只有工具条按钮和
// Ctrl+滚轮，而且两者步进一个 1.2 一个 1.1；键盘没有 Ctrl+＋/－/0；右键只有浏览器
// 原生菜单；选正文只能靠拖。现在四入口共用 view-zoom.ts 的 pdfScaleBy，右键菜单
// 只列视图/文字动作（写盘类仍留在侧栏），选中的文字在打开菜单那一刻快照。
//
// 跑法：npx vite-node scripts/test-pdf-view-ops.mjs

import fs from 'node:fs'
import { PDF_SCALE_MAX, PDF_SCALE_MIN, PDF_SCALE_STEP, pdfScaleBy } from '../src/lib/view-zoom.ts'
import { pdfContextItems } from '../src/lib/context-menu.ts'

const ok = []
const bad = []
const check = (name, cond, extra = '') => (cond ? ok : bad).push(name + (extra ? ` — ${extra}` : ''))
const eq = (name, got, want) => check(name, got === want, `得到 ${JSON.stringify(got)} / 期望 ${JSON.stringify(want)}`)
const read = (p) => fs.readFileSync(new URL(p, import.meta.url), 'utf8')

// ---- 1. 纯函数：pdfScaleBy 连续阶梯 -----------------------------------------
{
  eq('PDF 缩放下限', PDF_SCALE_MIN, 0.5)
  eq('PDF 缩放上限', PDF_SCALE_MAX, 3)
  eq('PDF 缩放步进', PDF_SCALE_STEP, 1.2)
  eq('放大一档：1 → 1.2', pdfScaleBy(1, true), 1.2)
  eq('缩小一档：1 → 0.833', pdfScaleBy(1, false), 0.833)
  eq('放大连续：1.2 → 1.44', pdfScaleBy(1.2, true), 1.44)
  eq('缩小连续：1.44 → 1.2', pdfScaleBy(1.44, false), 1.2)
  eq('往返回到原点', pdfScaleBy(pdfScaleBy(1, true), false), 1)
  eq('下限处缩小仍是 0.5', pdfScaleBy(0.5, false), 0.5)
  eq('下限处放大到 0.6', pdfScaleBy(0.5, true), 0.6)
  eq('上限处放大仍是 3', pdfScaleBy(3, true), 3)
  eq('上限处缩小到 2.5', pdfScaleBy(3, false), 2.5)
  eq('逼近上限时夹到 3', pdfScaleBy(2.9, true), 3)
  eq('逼近下限时夹到 0.5', pdfScaleBy(0.55, false), 0.5)
  eq('保留三位小数', pdfScaleBy(1.11, true), 1.332)
  eq('非法 scale 回 1（0）', pdfScaleBy(0, true), 1.2)
  eq('非法 scale 回 1（负数）', pdfScaleBy(-2, false), 0.833)
  eq('非法 scale 回 1（NaN）', pdfScaleBy(Number.NaN, true), 1.2)
  check('步进大于 1（保证放大/缩小方向不反）', PDF_SCALE_STEP > 1)
}

// ---- 2. 纯函数：pdfContextItems 的条目与禁用口径 ----------------------------
{
  const base = {
    hasSelection: false,
    hasDoc: true,
    canZoomIn: true,
    canZoomOut: true,
    atActualSize: false,
    hasPrev: true,
    hasNext: true,
  }
  const ids = pdfContextItems(base).map((it) => it.id)
  eq('右键菜单条目顺序', ids.join(','),
    'copy,selectAllText,sep-text,zoomIn,zoomOut,actualSize,sep-zoom,fitWidth,fitPage,sep-nav,prevPage,nextPage,sep-print,print')
  const items = pdfContextItems(base)
  eq('四条分隔线', items.filter((it) => it.separator).length, 4)
  const by = Object.fromEntries(items.map((it) => [it.id, it]))
  check('没有选区时「复制选中文字」禁用', by.copy.disabled === true)
  eq('没有选区时「全选本页文字」仍可用', by.selectAllText.disabled, undefined)
  eq('文档打开时放大可用', by.zoomIn.disabled, undefined)
  eq('文档打开时缩小可用', by.zoomOut.disabled, undefined)
  eq('不是 100% 时「实际大小」可用', by.actualSize.disabled, undefined)
  eq('有上一页时「上一页」可用', by.prevPage.disabled, undefined)
  eq('有下一页时「下一页」可用', by.nextPage.disabled, undefined)
  eq('文档打开时打印可用', by.print.disabled, undefined)
  check('快捷键写在标签里', /Ctrl\+＋/.test(by.zoomIn.label) && /Ctrl\+－/.test(by.zoomOut.label) && /Ctrl\+0/.test(by.actualSize.label))
  check('enabled 项不输出 disabled:false（保持对象干净）', !('disabled' in by.zoomIn))

  const edge = pdfContextItems({
    hasSelection: true,
    hasDoc: true,
    canZoomIn: false,
    canZoomOut: false,
    atActualSize: true,
    hasPrev: false,
    hasNext: false,
  })
  const e = Object.fromEntries(edge.map((it) => [it.id, it]))
  eq('到上限时放大禁用', e.zoomIn.disabled, true)
  eq('到下限时缩小禁用', e.zoomOut.disabled, true)
  eq('正好 100% 时实际大小禁用', e.actualSize.disabled, true)
  eq('首页时上一页禁用', e.prevPage.disabled, true)
  eq('末页时下一页禁用', e.nextPage.disabled, true)
  eq('有选区时复制可用', e.copy.disabled, undefined)

  const noDoc = Object.fromEntries(pdfContextItems({ ...base, hasDoc: false }).map((it) => [it.id, it]))
  for (const id of ['selectAllText', 'zoomIn', 'zoomOut', 'actualSize', 'fitWidth', 'fitPage', 'print']) {
    eq(`没打开文档时 ${id} 禁用`, noDoc[id].disabled, true)
  }
}

// ---- 3. 接线：PdfViewer 的四个入口共用同一份算法 ----------------------------
{
  const pdf = read('../src/components/PdfViewer.tsx')
  const lib = read('../src/lib/view-zoom.ts')
  check('view-zoom 导出 PDF 常量与步进函数',
    /export const PDF_SCALE_MIN = 0\.5/.test(lib)
      && /export const PDF_SCALE_MAX = 3/.test(lib)
      && /export function pdfScaleBy\(/.test(lib))
  check('PdfViewer 从 view-zoom 引入 pdfScaleBy 与上下限',
    /import \{[^}]*\bpdfScaleBy\b[^}]*\} from '\.\.\/lib\/view-zoom'/.test(pdf)
      && /PDF_SCALE_MAX as SCALE_MAX/.test(pdf) && /PDF_SCALE_MIN as SCALE_MIN/.test(pdf))
  check('PdfViewer 不再有本地 SCALE_STEP', !/const SCALE_STEP/.test(pdf))
  check('工具条 ＋/－ 走 zoomIn/zoomOut', /btn\('－', zoomOut/.test(pdf) && /btn\('＋', zoomIn/.test(pdf))
  check('Ctrl+滚轮也走 pdfScaleBy（不再 1.1）', /setScale\(\(s\) => pdfScaleBy\(s, e\.deltaY < 0\)\)/.test(pdf) && !/\* 1\.1|\/ 1\.1/.test(pdf))
  check('键盘 Ctrl+＝/＋ 放大', /e\.key === '=' \|\| e\.key === '\+'/.test(pdf))
  check('键盘 Ctrl+－ 缩小', /e\.key === '-' \|\| e\.key === '_'/.test(pdf))
  check('键盘 Ctrl+0 回 100%', /e\.key === '0'/.test(pdf))
  check('Ctrl+A 全选本页文字', /e\.key\.toLowerCase\(\) === 'a'/.test(pdf) && /selectPageTextRef\.current\(\)/.test(pdf))
  check('Ctrl+A 在输入框/可编辑区让给浏览器',
    /tag !== 'input' && tag !== 'textarea' && el\?\.isContentEditable !== true/.test(pdf))
}

// ---- 4. 接线：全选本页文字与右键菜单 ---------------------------------------
{
  const pdf = read('../src/components/PdfViewer.tsx')
  check('全选只取当前页文字层', /pageEl\(n\)\?\.querySelector<HTMLElement>\('\.pdf-textlayer'\)/.test(pdf))
  check('全选用 Range.selectNodeContents', /range\.selectNodeContents\(layer\)/.test(pdf))
  check('全选后清掉旧选区再 addRange', /sel\.removeAllRanges\(\)/.test(pdf) && /sel\.addRange\(range\)/.test(pdf))
  check('没有文字层时指出 OCR 出路', /本页没有可选文字（扫描件可先用 OCR）/.test(pdf))

  check('内容区挂了 onContextMenu', /onContextMenu=\{\(e\) => \{/.test(pdf))
  check('输入类控件与标注编辑保留原生右键', /closest\('input, textarea, \.pdf-anno-edit, \.pdf-te-pop'\)/.test(pdf))
  check('右键先 preventDefault', /e\.preventDefault\(\)/.test(pdf))
  check('只认滚动容器内的选区', /scrollRef\.current\?\.contains\(anchor\)/.test(pdf))
  check('选区文字在打开时快照（不 collapsed 且 trim）', /!sel\.isCollapsed \? sel\.toString\(\)\.trim\(\) : ''/.test(pdf))
  check('打开右键时收起选区弹层与缩略图菜单', /setPop\(null\)[\s\S]{0,120}setThumbMenu\(null\)[\s\S]{0,80}setCtxMenu/.test(pdf))

  check('右键菜单只在打开时挂关闭监听', /if \(!ctxMenu\) return/.test(pdf))
  check('点菜单外关闭（closest 判断）', /closest\('\.doc-ctx-menu'\)/.test(pdf))
  check('Esc 在捕获阶段关闭菜单', /window\.addEventListener\('keydown', onKey, true\)/.test(pdf))
  check('滚动关闭菜单', /addEventListener\('scroll', close, \{ passive: true \}\)/.test(pdf))
  check('菜单用 pdfContextItems 生成', /pdfContextItems\(\{/.test(pdf))
  check('菜单位置经 clampMenuPos（220×430）', /clampMenuPos\(ctxMenu\.x, ctxMenu\.y, window\.innerWidth, window\.innerHeight, 220, 430\)/.test(pdf))
  check('菜单复用 doc-ctx-menu 样式', /className="doc-ctx-menu"/.test(pdf) && /className="doc-ctx-sep"/.test(pdf))
  check('菜单项是按钮且尊重 disabled', /className="doc-ctx-item"\s*\n\s*disabled=\{it\.disabled\}/.test(pdf))
  check('点菜单项先收起再执行', /setCtxMenu\(null\)\s*\n\s*runCtx\(it\.id, ctxMenu\)/.test(pdf))
  check('复制走剪贴板并把快照文字写进去', /navigator\.clipboard\.writeText\(text\)/.test(pdf) && /已复制选中文字/.test(pdf))
  check('复制失败有可见状态', /failStatus\(err, '复制失败'\)/.test(pdf))
  check('runCtx 覆盖全部十个动作',
    ['copy', 'selectAllText', 'zoomIn', 'zoomOut', 'actualSize', 'fitWidth', 'fitPage', 'prevPage', 'nextPage', 'print']
      .every((id) => new RegExp(`case '${id}':`).test(pdf)))
  check('适合页宽/整页复用 fitTo', /case 'fitWidth': void fitTo\('width'\)/.test(pdf) && /case 'fitPage': void fitTo\('page'\)/.test(pdf))
  check('翻页复用 gotoPage + pageNav', /case 'prevPage': gotoPage\(nav\.prev\)/.test(pdf) && /case 'nextPage': gotoPage\(nav\.next\)/.test(pdf))
  check('打印复用 doPrint', /case 'print': void doPrint\(\)/.test(pdf))
}

console.log(`通过 ${ok.length} 项` + (bad.length ? `，**失败 ${bad.length} 项**` : '，失败 0 项'))
for (const b of bad) console.log(`FAIL ${b}`)
if (bad.length) process.exitCode = 1
