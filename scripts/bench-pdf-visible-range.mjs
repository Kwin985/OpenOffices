// v0.277 基准：PDF 缩放后可见页选取，全页 filter → 首尾二分。
//
// 只数 `getBoundingClientRect` 的页矩形读取次数，不冒充浏览器缩放/FPS：
// 旧写法每次 scale/doc 变化都把每页量一遍再 filter；新写法首尾各二分一次，
// 调用方只遍历真正命中预渲染余量的那一段。

import { visiblePageRange } from '../src/lib/pdf-scroll.ts'

const GAP = 16
const MARGIN = 800

function makeBounds(pages) {
  let y = 0
  return Array.from({ length: pages }, (_, i) => {
    const h = 900 + (i * 37) % 300
    const b = { top: y, bottom: y + h }
    y += h + GAP
    return b
  })
}

/** 改前：全部页量一遍再过滤 */
function oldScan(bounds, viewTop, viewBottom) {
  let reads = 0
  const hit = bounds
    .map((b, i) => ({ b, i }))
    .filter(({ b }) => {
      reads++
      return b.bottom > viewTop - MARGIN && b.top < viewBottom + MARGIN
    })
  return { first: hit[0]?.i ?? -1, last: hit[hit.length - 1]?.i ?? -1, reads }
}

/** 本轮：首尾二分，只读对数级矩形 */
function newScan(bounds, viewTop, viewBottom) {
  let reads = 0
  const r = visiblePageRange(
    bounds.length,
    (i) => {
      reads++
      return bounds[i]
    },
    viewTop,
    viewBottom,
    MARGIN,
  )
  return { first: r?.first ?? -1, last: r?.last ?? -1, reads }
}

function bench(label, pages, target) {
  const bounds = makeBounds(pages)
  const viewTop = bounds[target].top + 100
  const viewBottom = viewTop + 900
  const old = oldScan(bounds, viewTop, viewBottom)
  const now = newScan(bounds, viewTop, viewBottom)
  const same = old.first === now.first && old.last === now.last
  console.log(`${label}：第 ${target + 1} 页附近，改前 ${old.reads} 次页矩形读取 → 本轮 ${now.reads} 次 ${same ? '✓ 区间一致' : '✗ 区间不一致'}`)
  if (!same) process.exitCode = 1
}

// 对拍：随机视口区间不许和旧 filter 走散
{
  const bounds = makeBounds(2300)
  let seed = 0x27700bad
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0
    return seed
  }
  let bad = 0
  for (let k = 0; k < 300; k++) {
    const top = (rand() % 2_500_000) - 100_000
    const bottom = top + 300 + (rand() % 3000)
    const a = oldScan(bounds, top, bottom)
    const b = newScan(bounds, top, bottom)
    if (a.first !== b.first || a.last !== b.last) bad++
  }
  console.log(`随机 300 个视口：${bad === 0 ? '✓ 与旧 filter 区间一致' : `✗ ${bad} 个不一致`}`)
  if (bad) process.exitCode = 1
}

console.log('PDF 缩放可见页选取（每次 scale/doc 变化的页矩形读取次数；不是 FPS）')
bench('常见大文档', 2300, 1799)
bench('压力样例', 5000, 3999)
