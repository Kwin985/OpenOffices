// v0.272 基准：PDF「每页 filter 全表」→ 一次 groupByPage 分桶。
//
// 只量分桶这一步，不冒充整页渲染/FPS：连续视图每次 render 都会给所有页各跑一次
// filter，故把「一次 render 的按页取数」作为被测单元。同进程交替顺序各 10 样本取中位，
// 先校验两种写法每页计数完全一致，再报耗时。
//
// 跑法：npx vite-node scripts/bench-pdf-page-index.mjs

import { performance } from 'node:perf_hooks'
import { groupByPage } from '../src/lib/page-index.ts'

const ROUNDS = 10
const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]

/** 改前：每页 filter 一遍全表，计数用于对拍 */
function oldPerPage(items, pages) {
  let n = 0
  for (let page = 1; page <= pages; page++) n += items.filter((a) => a.page === page).length
  return n
}

/** 本轮：一次分桶，每页直接取桶 */
function newPerPage(items, pages) {
  const map = groupByPage(items)
  let n = 0
  for (let page = 1; page <= pages; page++) n += (map.get(page)?.length ?? 0)
  return n
}

function bench(label, pages, count) {
  // 标注在页间错开，避免全部挤在一页导致 filter 提前结束/缓存偏差
  const items = Array.from({ length: count }, (_, i) => ({
    id: `a${i}`,
    page: (i * 37) % pages + 1,
  }))
  const A = oldPerPage(items, pages)
  const B = newPerPage(items, pages)
  const same = A === B && A === items.length
  console.log(`${label}：逐页计数 ${A} vs ${B} ${same ? '✓ 一致' : '✗ 不一致'}`)
  if (!same) process.exitCode = 1

  // 预热
  oldPerPage(items, pages)
  newPerPage(items, pages)

  const times = [[], []]
  for (let r = 0; r < ROUNDS; r++) {
    for (const i of (r % 2 === 0 ? [0, 1, 1, 0] : [1, 0, 0, 1])) {
      const t = performance.now()
      if (i === 0) oldPerPage(items, pages)
      else newPerPage(items, pages)
      times[i].push(performance.now() - t)
    }
  }
  const ma = median(times[0])
  const mb = median(times[1])
  const drop = ma > 0 ? ((ma - mb) / ma) * 100 : 0
  console.log(`  ${pages} 页 × ${count} 枚：改前 ${ma.toFixed(2)}ms → 本轮 ${mb.toFixed(2)}ms，降幅 ${drop.toFixed(1)}%`)
}

console.log('PDF 按页取数（一次 render 的量）')
bench('常见大文档', 2300, 500)
bench('压力样例', 5000, 2000)
