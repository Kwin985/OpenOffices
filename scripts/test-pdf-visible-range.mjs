// v0.277 PDF 缩放可见页区间断言：全页 filter → 首尾二分。
//
// 缩放 effect 只需知道哪些页与视口（含 800px 预渲染余量）相交；页 top/bottom
// 随页序单调，二分出 first/last 后只遍历这一段，不再给 2300 页逐页量矩形。
// 纯函数接受 `boundsAt(i)`，测试里用合成矩形即可离线验证边界。

import fs from 'node:fs'
import { visiblePageRange } from '../src/lib/pdf-scroll.ts'

const ok = []
const bad = []
const check = (name, cond, extra = '') => (cond ? ok : bad).push(name + (extra ? ` — ${extra}` : ''))
const eq = (name, got, want) => check(name, got === want, `得到 ${JSON.stringify(got)} / 期望 ${JSON.stringify(want)}`)
const read = (p) => fs.readFileSync(new URL(p, import.meta.url), 'utf8')

// 合成页：每页高度不一，页间留 20px 空隙
function makeBounds(heights, gap = 20) {
  let y = 0
  return heights.map((h) => {
    const b = { top: y, bottom: y + h }
    y += h + gap
    return b
  })
}

function rangeOf(bounds, viewTop, viewBottom, margin = 0) {
  return visiblePageRange(bounds.length, (i) => bounds[i], viewTop, viewBottom, margin)
}

function sameRange(a, b) {
  return a === null ? b === null : !!b && a.first === b.first && a.last === b.last
}

// 旧写法：全页 filter，作为对拍基准
function oldRange(bounds, viewTop, viewBottom, margin = 0) {
  const hit = bounds
    .map((b, i) => ({ b, i }))
    .filter(({ b }) => b.bottom > viewTop - margin && b.top < viewBottom + margin)
  if (!hit.length) return null
  return { first: hit[0].i, last: hit[hit.length - 1].i }
}

const four = makeBounds([100, 100, 100, 100]) // [0,100] [120,220] [240,340] [360,460]

// ---- 1. 退化输入 / 边界 ------------------------------------------------
{
  eq('空文档给 null', visiblePageRange(0, () => { throw new Error('不该读页') }, 0, 100), null)
  eq('负页数给 null', visiblePageRange(-2, () => { throw new Error('不该读页') }, 0, 100), null)
  eq('NaN 页数给 null', visiblePageRange(Number.NaN, () => { throw new Error('不该读页') }, 0, 100), null)
  eq('NaN 视口顶给 null', visiblePageRange(4, (i) => four[i], Number.NaN, 100), null)
  eq('NaN 视口底给 null', visiblePageRange(4, (i) => four[i], 0, Number.NaN), null)
  eq('视口高度为 0 给 null', visiblePageRange(4, (i) => four[i], 100, 100), null)
  eq('视口底小于顶给 null', visiblePageRange(4, (i) => four[i], 200, 100), null)
}

// ---- 2. 精确相交与页间空隙 ----------------------------------------------
{
  eq('跨第 2/3 页', JSON.stringify(rangeOf(four, 110, 350)), JSON.stringify({ first: 1, last: 2 }))
  eq('只碰第 1 页底边', JSON.stringify(rangeOf(four, 90, 105)), JSON.stringify({ first: 0, last: 0 }))
  eq('正好从第 2 页顶开始', JSON.stringify(rangeOf(four, 120, 130)), JSON.stringify({ first: 1, last: 1 }))
  eq('第 1 页底边不重叠（bottom === topEdge）', rangeOf(four, 100, 110), null)
  eq('页间空隙无页可看', rangeOf(four, 105, 115), null)
  eq('全部页都在视口内', JSON.stringify(rangeOf(four, -10, 1000)), JSON.stringify({ first: 0, last: 3 }))
  eq('视口在第一页之前', rangeOf(four, -100, -50), null)
  eq('视口在最后一页之后', rangeOf(four, 500, 600), null)
  eq('末页底边仍算相交', JSON.stringify(rangeOf(four, 450, 600)), JSON.stringify({ first: 3, last: 3 }))
}

// ---- 3. 预渲染余量 ------------------------------------------------------
{
  eq('余量 50 扩到第 1 页', JSON.stringify(rangeOf(four, 110, 350, 50)), JSON.stringify({ first: 0, last: 3 }))
  eq('余量 0 与旧 filter 一致', JSON.stringify(rangeOf(four, 110, 350, 0)), JSON.stringify(oldRange(four, 110, 350, 0)))
  eq('负余量按 0 处理', JSON.stringify(rangeOf(four, 110, 350, -100)), JSON.stringify({ first: 1, last: 2 }))
  eq('NaN 余量按 0 处理', JSON.stringify(rangeOf(four, 110, 350, Number.NaN)), JSON.stringify({ first: 1, last: 2 }))
}

// ---- 4. 与旧 filter 对拍：变高页 + 200 个确定性视口 ----------------------
{
  const bounds = makeBounds(Array.from({ length: 400 }, (_, i) => 120 + (i * 37) % 500), 16)
  let seed = 0x27700001
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0
    return seed
  }
  let mismatch = 0
  for (let k = 0; k < 200; k++) {
    const top = (rand() % 100000) - 5000
    const height = 300 + (rand() % 3000)
    const got = rangeOf(bounds, top, top + height, 800)
    const want = oldRange(bounds, top, top + height, 800)
    if (!sameRange(got, want)) {
      mismatch++
      if (mismatch <= 3) check(`随机视口 ${k + 1} 与旧 filter 一致`, false, `${JSON.stringify(got)} / ${JSON.stringify(want)}`)
    }
  }
  eq('200 个随机视口与旧 filter 全一致', mismatch, 0)
}

// ---- 5. 读取次数上界：首尾二分不能退化成全页扫描 ------------------------
{
  const bounds = makeBounds(Array.from({ length: 2300 }, () => 1052), 16)
  let reads = 0
  const got = visiblePageRange(2300, (i) => { reads++; return bounds[i] }, bounds[1799].top + 100, bounds[1799].top + 900, 800)
  check('2300 页命中第 1800 页附近', !!got && got.first <= 1799 && got.last >= 1799, JSON.stringify(got))
  check('2300 页首尾二分读页矩形不超过 28 次', reads <= 28, `实际 ${reads} 次`)

  const big = makeBounds(Array.from({ length: 5000 }, () => 1052), 16)
  reads = 0
  const got2 = visiblePageRange(5000, (i) => { reads++; return big[i] }, big[3999].top + 100, big[3999].top + 900, 800)
  check('5000 页命中第 4000 页附近', !!got2 && got2.first <= 3999 && got2.last >= 3999, JSON.stringify(got2))
  check('5000 页首尾二分读页矩形不超过 30 次', reads <= 30, `实际 ${reads} 次`)
}

// ---- 6. 接线：PdfViewer 的缩放 effect ----------------------------------
{
  const src = read('../src/components/PdfViewer.tsx')
  check('引入 visiblePageRange', /import \{ pageScrollTarget, pageAtViewportTop, visiblePageRange \} from '\.\.\/lib\/pdf-scroll'/.test(src))
  check('用 children 当页序', /const pages = scrollRef\.current\.children/.test(src))
  check('首尾二分传容器矩形与预渲染余量',
    /visiblePageRange\(\s*pages\.length,\s*\(i\) => pages\[i\]\.getBoundingClientRect\(\),\s*sr\.top,\s*sr\.bottom,\s*PRERENDER_MARGIN_PX,?\s*\)/.test(src))
  check('只遍历 first..last 段', /for \(let i = range\.first; i <= range\.last; i\+\+\) visible\.push\(i \+ 1\)/.test(src))
  check('旧的逐页 filter + querySelectorAll 已移除',
    !/\.filter\(\(el\) => \{\s*const r = el\.getBoundingClientRect\(\)/.test(src))
}

console.log(`通过 ${ok.length} 项` + (bad.length ? `，**失败 ${bad.length} 项**` : '，失败 0 项'))
for (const b of bad) console.log(`FAIL ${b}`)
if (bad.length) process.exitCode = 1
