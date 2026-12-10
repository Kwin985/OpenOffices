// v0.285 断言：PDF 缩略图拖动排序。
//
// 拖动只搬被拖的那一页：drop 到第 n 枚缩略图 = 这一页落到 0-based n-1 位。
// 落位仍走 pdf-lib 的 removePage/insertPage（页面对象不复制，标注/表单跟着页走），
// 换算复用 v0.189 的 reorderPageOrder：selected=[from+1]、delta=to-from。
//
// 跑法：npx vite-node scripts/test-pdf-page-drag.mjs

import fs from 'node:fs'
import { PDFDocument } from 'pdf-lib'
import { reorderPageOrder } from '../src/lib/pdf-pages.ts'

const ok = []
const bad = []
const check = (name, cond, extra = '') => (cond ? ok : bad).push(name + (extra ? ` — ${extra}` : ''))
const eq = (name, got, want) => check(name, JSON.stringify(got) === JSON.stringify(want), `得到 ${JSON.stringify(got)} / 期望 ${JSON.stringify(want)}`)
const read = (p) => fs.readFileSync(new URL(p, import.meta.url), 'utf8')
const moveOne = (total, from, to) => reorderPageOrder(total, [from + 1], to - from)

async function main() {
  // ── ① 单页任意位：从/到首末与中间 ─────────────────────────────────
  eq('5 页：第 1 页拖到第 3 位', moveOne(5, 0, 2), [1, 2, 0, 3, 4])
  eq('5 页：第 5 页拖到第 2 位', moveOne(5, 4, 1), [0, 4, 1, 2, 3])
  eq('5 页：第 2 页拖到第 4 位', moveOne(5, 1, 3), [0, 2, 3, 1, 4])
  eq('5 页：第 3 页拖到首位', moveOne(5, 2, 0), [2, 0, 1, 3, 4])
  eq('5 页：第 1 页拖到末位', moveOne(5, 0, 4), [1, 2, 3, 4, 0])
  eq('5 页：第 5 页拖到首位', moveOne(5, 4, 0), [4, 0, 1, 2, 3])
  eq('6 页：第 2 页拖到第 5 位', moveOne(6, 1, 4), [0, 2, 3, 4, 1, 5])

  check('落点下标上就是被拖那一页（0-based）',
    [[5, 0, 2], [5, 4, 1], [6, 1, 4], [100, 99, 0]].every(([n, f, t]) => moveOne(n, f, t)[t] === f))
  check('单页移动不丢页、不重页', [[5, 0, 2], [5, 4, 1], [6, 1, 4], [100, 99, 0]].every(([n, f, t]) => {
    const o = moveOne(n, f, t)
    return o.length === n && JSON.stringify([...o].sort((a, b) => a - b)) === JSON.stringify(Array.from({ length: n }, (_, i) => i))
  }))
  eq('非被拖页保持相对顺序', moveOne(6, 1, 4).filter((v) => v !== 1), [0, 2, 3, 4, 5])
  eq('原地返回原序', moveOne(5, 2, 2), [0, 1, 2, 3, 4])
  eq('源页为负返回原序', moveOne(5, -1, 2), [0, 1, 2, 3, 4])
  eq('源页不小于总页数返回原序', moveOne(5, 5, 2), [0, 1, 2, 3, 4])
  eq('单页文档原地不动', moveOne(1, 0, 0), [0])
  eq('空文档返回空序', moveOne(0, 0, 0), [])
  eq('100 页末页拖到首位', moveOne(100, 99, 0).slice(0, 3), [99, 0, 1])
  check('100 页末页拖到首位后长度不变', moveOne(100, 99, 0).length === 100)
  eq('相邻后移一位', moveOne(5, 0, 1), [1, 0, 2, 3, 4])
  eq('相邻前移一位', moveOne(5, 3, 1), [0, 3, 1, 2, 4])

  // ── ② pdf-lib 内存往返：按拖动后的序号重插页树 ───────────────────
  const sizes = [[200, 300], [210, 310], [220, 320], [230, 330], [240, 340]]
  const src = await PDFDocument.create()
  for (const [w, h] of sizes) src.addPage([w, h])
  const doc = await PDFDocument.load(await src.save())
  const order = moveOne(5, 1, 4)
  eq('5 页第 2 页拖到第 5 位的落位序', order, [0, 2, 3, 4, 1])
  const kept = doc.getPages()
  for (let i = 4; i >= 0; i--) doc.removePage(i)
  for (let i = 0; i < 5; i++) doc.insertPage(i, kept[order[i]])
  const after = await PDFDocument.load(await doc.save({ addDefaultPage: false }))
  eq('往返后页数不变', after.getPageCount(), 5)
  eq('每页尺寸按拖动后的新序落位',
    after.getPages().map((p) => [Math.round(p.getWidth()), Math.round(p.getHeight())]),
    [sizes[0], sizes[2], sizes[3], sizes[4], sizes[1]])

  // ── ③ 源码级：拖动接线与不回归 ───────────────────────────────────
  const ui = read('../src/components/PdfViewer.tsx')
  check('缩略图行可拖动（多页时）', /draggable=\{numPages > 1\}/.test(ui))
  check('dragstart 记 0-based 源页', /pageDragFromRef\.current = n - 1/.test(ui))
  check('dragstart 写 text/plain 载荷', /setData\('text\/plain', String\(n - 1\)\)/.test(ui))
  check('dragstart 在忙时拒绝起拖', /pageBusyRef\.current \|\| numPages < 2/.test(ui))
  check('dragover 只改落点 DOM class，不 setState', /classList\.add\('pdf-thumb-drop'\)/.test(ui)
    && !/setDragOver/.test(ui))
  check('dragover 前先摘掉上一枚落点', /classList\.remove\('pdf-thumb-drop'\)/.test(ui))
  check('drop 清源页与落点元素', /pageDragFromRef\.current = null/.test(ui)
    && /pageDropElRef\.current = null/.test(ui))
  check('drop 调 movePageToRef(from, n-1)', /movePageToRef\.current\(from, n - 1\)/.test(ui))
  check('drop 后 300ms 内不接 click', /suppressPageClickUntilRef\.current = performance\.now\(\) \+ 300/.test(ui)
    && /performance\.now\(\) < suppressPageClickUntilRef\.current/.test(ui))
  check('pageOp 支持显式页与重载后停留页', /explicitPages\?: number\[\]/.test(ui)
    && /keepPageRef\.current = keepPage \?\? curPage/.test(ui))
  check('显式页优先于当前选中集', /explicitPages\?\.length/.test(ui))
  check('拖动走 movePagesInPlace，delta=to-from', /movePagesInPlace\(path, pages, to - from\)/.test(ui))
  check('只搬被拖那一页（1-based）', /\[from \+ 1\]/.test(ui))
  check('重载后停到落点页', /to \+ 1,/.test(ui))
  check('原地/越界/忙时直接返回', /pageBusy \|\| from === to/.test(ui)
    && /to >= total/.test(ui))
  check('拖动结束兜底清理', /onDragEnd=\{\(\) => \{/.test(ui))
  check('点击仍走 gotoPage', /gotoPage\(n\)/.test(ui))
  check('原有 ↑/↓ 上移下移未回退', /btn\('↑ 上移'/.test(ui) && /btn\('↓ 下移'/.test(ui))
  check('页面栏提示写明缩略图可拖动', /缩略图可直接拖动排序/.test(ui))
  check('行缓存不因 pageBusy 重造（依赖表未加 pageBusy）',
    /\}, \[sideOpen, sideTab, numPages, sizes, est, gotoPage\]\)/.test(ui))

  const css = read('../src/components/PdfViewer.css')
  check('抓取光标只加在可拖动缩略图上', /\.pdf-thumb\[draggable='true'\] \{\s*cursor: grab;/.test(css))
  check('拖动中抓取光标', /\.pdf-thumb\[draggable='true'\]:active \{\s*cursor: grabbing;/.test(css))
  check('落点虚线框', /\.pdf-thumb\.pdf-thumb-drop \{[^}]*outline: 2px dashed var\(--accent\)/.test(css))

  console.log(`通过 ${ok.length} 项，失败 ${bad.length} 项`)
  if (bad.length) {
    console.error('\n失败项：')
    for (const b of bad) console.error('- ' + b)
    process.exitCode = 1
  }
}

main().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
