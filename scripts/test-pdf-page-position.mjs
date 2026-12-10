// v0.275 PDF 滚动当前页断言（页顶二分，不再从第 1 页逐页量）。
//
// 页顶在连续视图里按 DOM 顺序单调不减，二分找最后一个不高于视口顶的页；
// 第一页之前（含空文档）按第 1 页算，与旧 `let cur = 1` 的行为一致。
//
// 跑法：npx vite-node scripts/test-pdf-page-position.mjs

import fs from 'node:fs'
import { pageAtViewportTop } from '../src/lib/pdf-scroll.ts'

const ok = []
const bad = []
const check = (name, cond, extra = '') => (cond ? ok : bad).push(name + (extra ? ` — ${extra}` : ''))
const eq = (name, got, want) => check(name, got === want, `得到 ${JSON.stringify(got)} / 期望 ${JSON.stringify(want)}`)
const read = (p) => fs.readFileSync(new URL(p, import.meta.url), 'utf8')

const tops = [28, 100, 300, 500]
const at = (i) => tops[i]

// ---- 1. 基本边界 --------------------------------------------------------
{
  eq('空文档按第 1 页', pageAtViewportTop(0, () => { throw new Error('不该读页顶') }, 0), 1)
  eq('负页数按第 1 页', pageAtViewportTop(-3, () => { throw new Error('不该读页顶') }, 0), 1)
  eq('NaN 页数按第 1 页', pageAtViewportTop(Number.NaN, () => { throw new Error('不该读页顶') }, 0), 1)
  eq('NaN 视口顶按第 1 页', pageAtViewportTop(4, at, Number.NaN), 1)
  eq('Infinity 视口顶按第 1 页', pageAtViewportTop(4, at, Number.POSITIVE_INFINITY), 1)
  eq('第一页之前仍算第 1 页', pageAtViewportTop(4, at, 27), 1)
  eq('正好落在第一页顶', pageAtViewportTop(4, at, 28), 1)
  eq('第一页内部', pageAtViewportTop(4, at, 99), 1)
  eq('正好落在第二页顶', pageAtViewportTop(4, at, 100), 2)
  eq('第二页前一像素', pageAtViewportTop(4, at, 99.99), 1)
  eq('正好落在最后一页顶', pageAtViewportTop(4, at, 500), 4)
  eq('末页之后仍算末页', pageAtViewportTop(4, at, 99999), 4)
  eq('单页文档在页顶之前', pageAtViewportTop(1, () => 28, 0), 1)
  eq('单页文档在页顶之后', pageAtViewportTop(1, () => 28, 1000), 1)
}

// ---- 2. 与线性扫描对拍（覆盖页间空隙与页顶） ----------------------------
{
  const big = Array.from({ length: 2300 }, (_, i) => 28 + i * (840 + 16))
  let seed = 0x5eed1234
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0
    return seed
  }
  let mismatch = 0
  for (let k = 0; k < 300; k++) {
    const top = (rand() % (big[big.length - 1] + 4000)) - 1500
    let want = 1
    for (let i = 0; i < big.length; i++) {
      if (big[i] <= top) want = i + 1
      else break
    }
    const got = pageAtViewportTop(big.length, (i) => big[i], top)
    if (got !== want) {
      mismatch++
      if (mismatch <= 3) check(`随机 top=${top} 二分结果`, false, `得到 ${got} / 期望 ${want}`)
    }
  }
  eq('300 个随机视口顶与线性扫描一致', mismatch, 0)
}

// ---- 3. 读取次数上界：不能退化成逐页扫描 --------------------------------
{
  let reads = 0
  const got = pageAtViewportTop(2300, (i) => { reads++; return 28 + i * 856 }, 28 + 1799 * 856)
  eq('2300 页命中第 1800 页', got, 1800)
  check('2300 页二分读页顶不超过 13 次', reads <= 13, `实际 ${reads} 次`)

  reads = 0
  const got2 = pageAtViewportTop(5000, (i) => { reads++; return 28 + i * 856 }, 28 + 3999 * 856)
  eq('5000 页命中第 4000 页', got2, 4000)
  check('5000 页二分读页顶不超过 14 次', reads <= 14, `实际 ${reads} 次`)

  reads = 0
  pageAtViewportTop(2300, (i) => { reads++; return 28 + i * 856 }, -1)
  check('视口在第一页之前最多读 1 次页顶', reads <= 1, `实际 ${reads} 次`)
  check('非有限视口顶读 0 次', (() => {
    let n = 0
    pageAtViewportTop(2300, () => { n++; return 0 }, Number.NaN)
    return n === 0
  })())
}

// ---- 4. 接线：PdfViewer 的滚动 effect -----------------------------------
{
  const src = read('../src/components/PdfViewer.tsx')
  check('引入 pageAtViewportTop',
    /import \{ pageScrollTarget, pageAtViewportTop, visiblePageRange \} from '\.\.\/lib\/pdf-scroll'/.test(src))
  check('滚动容器按 data-page 取真实页壳',
    /const pages = el\.querySelectorAll<HTMLElement>\('\[data-page\]'\)/.test(src))
  check('二分读取页顶并传视口顶',
    /pageAtViewportTop\(\s*pages\.length,\s*\(i\) => pages\[i\]\.getBoundingClientRect\(\)\.top,\s*el\.getBoundingClientRect\(\)\.top \+ 2,?\s*\)/.test(src))
  check('滚动里不再逐页 querySelectorAll + getBoundingClientRect',
    !/for \(const p of el\.querySelectorAll<HTMLElement>\('\[data-page\]'\)\)/.test(src))
  check('结果仍写回 curPage', /setCurPage\(cur\)/.test(src))
}

console.log(`通过 ${ok.length} 项` + (bad.length ? `，**失败 ${bad.length} 项**` : '，失败 0 项'))
for (const b of bad) console.log(`FAIL ${b}`)
if (bad.length) process.exitCode = 1
