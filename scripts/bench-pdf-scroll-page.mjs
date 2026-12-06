// v0.275 基准：PDF 滚动定位当前页，逐页量页顶 → 二分。
//
// 只数 `getBoundingClientRect` 的页顶读取次数，不冒充浏览器 FPS：
// 真实滚动帧里每次几何读取都可能触发布局，这里量的是「一帧读几次」。
// 旧写法从第 1 页读到当前页再读到第一枚超界页；新写法只读二分路径。

import { pageAtViewportTop } from '../src/lib/pdf-scroll.ts'

const PAGE_H = 1052
const GAP = 16
const PAD = 28

function makeTops(pages) {
  return Array.from({ length: pages }, (_, i) => PAD + i * (PAGE_H + GAP))
}

/** 改前：逐页读到当前页，再读一枚超界页才 break */
function oldScan(tops, top) {
  let cur = 1
  let reads = 0
  for (let i = 0; i < tops.length; i++) {
    reads++
    if (tops[i] <= top) cur = i + 1
    else break
  }
  return { cur, reads }
}

/** 本轮：二分，读页顶次数按回调计 */
function newScan(tops, top) {
  let reads = 0
  const cur = pageAtViewportTop(tops.length, (i) => {
    reads++
    return tops[i]
  }, top)
  return { cur, reads }
}

function bench(label, pages, target) {
  const tops = makeTops(pages)
  const top = tops[target - 1]
  const old = oldScan(tops, top)
  const now = newScan(tops, top)
  const same = old.cur === now.cur && now.cur === target
  console.log(`${label}：第 ${target} 页，改前 ${old.reads} 次页顶读取 → 本轮 ${now.reads} 次 ${same ? '✓ 页号一致' : '✗ 页号不一致'}`)
  if (!same) process.exitCode = 1
}

// 结果对拍：随机视口顶不许和线性扫描走散
{
  const tops = makeTops(2300)
  let seed = 0x0badf00d
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0
    return seed
  }
  let bad = 0
  for (let k = 0; k < 300; k++) {
    const top = (rand() % (tops[tops.length - 1] + 4000)) - 1500
    if (oldScan(tops, top).cur !== newScan(tops, top).cur) bad++
  }
  console.log(`随机 300 个视口顶：${bad === 0 ? '✓ 与线性扫描一致' : `✗ ${bad} 个不一致`}`)
  if (bad) process.exitCode = 1
}

console.log('PDF 滚动当前页定位（每个滚动帧的页顶几何读取次数；不是 FPS）')
bench('常见大文档', 2300, 1800)
bench('压力样例', 5000, 4000)
