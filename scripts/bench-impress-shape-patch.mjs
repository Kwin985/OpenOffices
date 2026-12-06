// v0.273 基准：Impress 单形状 patch 的「整份 slides 全克隆」→「只换当前页」。
//
// 只量 deck 更新这一步，不冒充整页渲染/FPS：120 页 × 40 形状的合成稿，
// 5000 次单形状 patch，同进程交替顺序 10 样本取中位；先对拍两种写法的目标字段，
// 并数「未动 slide 的引用保留数」（memo(StaticSlide) 能跳过多少枚缩略图）。
//
// 跑法：npx vite-node scripts/bench-impress-shape-patch.mjs

import { performance } from 'node:perf_hooks'
import { patchShapeAt } from '../src/lib/slide-patch.ts'

const ROUNDS = 10
const SLIDES = 120
const SHAPES = 40
const PATCHES = 5000
const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]

function makeDeck() {
  const slides = Array.from({ length: SLIDES }, (_, i) => ({
    id: `s${i}`,
    title: `slide ${i}`,
    shapes: Array.from({ length: SHAPES }, (_, j) => ({
      id: `sh${j}`,
      x: j / 100,
      y: i / 1000,
      w: 0.1,
      h: 0.1,
      text: `s${i}-${j}`,
    })),
  }))
  return { id: 'deck', master: { bg: '#fff' }, theme: { name: 't' }, slides }
}

/** 改前：editSlide 的 edit 会把每一页都浅克隆一遍，再改当前页的目标形状。 */
function oldPatch(deck, slideIndex, id, patch) {
  const next = { ...deck, slides: deck.slides.map((s) => ({ ...s })) }
  const slide = next.slides[slideIndex]
  slide.shapes = (slide.shapes ?? []).map((sh) => (sh.id === id ? { ...sh, ...patch } : sh))
  return next
}

const deck = makeDeck()
const idx = 60
const target = 'sh20'

// 语义对拍：两种写法落点一致
const a = oldPatch(deck, idx, target, { x: 0.42, y: 0.43 })
const b = patchShapeAt(deck, idx, target, { x: 0.42, y: 0.43 })
const same = JSON.stringify(a.slides[idx].shapes[20]) === JSON.stringify(b.slides[idx].shapes[20])
console.log(`目标形状对拍：${same ? '✓ 一致' : '✗ 不一致'}`)
if (!same) process.exitCode = 1

const keptOld = a.slides.filter((s, i) => i !== idx && s === deck.slides[i]).length
const keptNew = b.slides.filter((s, i) => i !== idx && s === deck.slides[i]).length
console.log(`未动 slide 引用保留：改前 ${keptOld}/${SLIDES - 1}，本轮 ${keptNew}/${SLIDES - 1}`)

// 预热
for (let i = 0; i < 200; i++) {
  oldPatch(deck, idx, target, { x: i / 10000 })
  patchShapeAt(deck, idx, target, { x: i / 10000 })
}

const times = [[], []]
let sink = 0
for (let r = 0; r < ROUNDS; r++) {
  for (const leg of (r % 2 === 0 ? [0, 1, 1, 0] : [1, 0, 0, 1])) {
    const t = performance.now()
    let cur = deck
    for (let i = 0; i < PATCHES; i++) {
      cur = leg === 0
        ? oldPatch(cur, idx, target, { x: (i % 100) / 1000, y: (i % 50) / 1000 })
        : patchShapeAt(cur, idx, target, { x: (i % 100) / 1000, y: (i % 50) / 1000 })
    }
    sink += cur.slides[idx].shapes[20].x
    times[leg].push(performance.now() - t)
  }
}
const ma = median(times[0])
const mb = median(times[1])
console.log(`120 页 × 40 形状，${PATCHES} 次 patch：改前 ${ma.toFixed(1)}ms → 本轮 ${mb.toFixed(1)}ms，降幅 ${(((ma - mb) / ma) * 100).toFixed(1)}%`)
console.log(`（sink ${sink.toFixed(2)}；只量 deck 更新，不含 React 渲染与缩略图绘制）`)
