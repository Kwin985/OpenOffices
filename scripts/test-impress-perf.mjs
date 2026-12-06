// v0.273 守卫：Impress 拖动性能（单页窄更新 + 指针合帧）。
//
// ① 纯逻辑：patchShapeAt/updateShapeAt 只换当前 slide 与命中形状，其余 slide/形状
//    引用保留；找不到目标、updater 返回原引用时整份 deck 不换；原 deck 不被改写。
// ② 接线：patchMaster/patchShape/nudgeShape 改走 commitDeck 的窄更新；形状与母版
//    拖动都是 pointerdown 建合帧器、pointermove 只 push、pointerup 先 flush 再清状态。
//
// 跑法：npx vite-node scripts/test-impress-perf.mjs

import fs from 'node:fs'
import { patchShapeAt, patchSlideAt, updateShapeAt } from '../src/lib/slide-patch.ts'

const ok = []
const bad = []
const check = (name, cond, extra = '') => (cond ? ok : bad).push(name + (extra ? ` — ${extra}` : ''))
const eq = (name, got, want) => check(name, got === want, `得到 ${JSON.stringify(got)} / 期望 ${JSON.stringify(want)}`)
const read = (p) => fs.readFileSync(new URL(p, import.meta.url), 'utf8')

function deckOf() {
  return {
    id: 'd1',
    master: { bg: '#ffffff', titleColor: '#111111' },
    theme: { name: 't' },
    slides: [
      {
        id: 's1',
        title: 'one',
        shapes: [
          { id: 'a', x: 0.1, y: 0.2, w: 0.3, h: 0.4, text: 'A' },
          { id: 'b', x: 0.5, y: 0.6, w: 0.1, h: 0.1, text: 'B' },
        ],
      },
      { id: 's2', title: 'two', shapes: [{ id: 'c', x: 0, y: 0, w: 1, h: 1 }] },
      { id: 's3', title: 'three' },
    ],
  }
}

// ── ① 纯逻辑 ─────────────────────────────────────────────────────────
{
  const deck = deckOf()
  const next = patchShapeAt(deck, 0, 'a', { x: 0.25, y: 0.35 })
  check('命中后是新 deck', next !== deck)
  check('slides 是新数组', next.slides !== deck.slides)
  check('当前 slide 是新对象', next.slides[0] !== deck.slides[0])
  check('当前 shapes 是新数组', next.slides[0].shapes !== deck.slides[0].shapes)
  eq('目标 x 更新', next.slides[0].shapes[0].x, 0.25)
  eq('目标 y 更新', next.slides[0].shapes[0].y, 0.35)
  eq('目标未提到的字段保留', next.slides[0].shapes[0].text, 'A')
  check('同页另一枚形状引用保留', next.slides[0].shapes[1] === deck.slides[0].shapes[1])
  check('其它 slide 引用保留（s2）', next.slides[1] === deck.slides[1])
  check('其它 slide 引用保留（s3）', next.slides[2] === deck.slides[2])
  eq('slide 顺序不变', next.slides.map((s) => s.id).join(','), 's1,s2,s3')
  eq('原 deck 的 x 不动', deck.slides[0].shapes[0].x, 0.1)
  eq('原 deck 的 y 不动', deck.slides[0].shapes[0].y, 0.2)
  check('master 引用保留', next.master === deck.master)
  check('theme 引用保留', next.theme === deck.theme)
}

{
  const deck = deckOf()
  const next = patchShapeAt(deck, 1, 'c', { w: 0.5 })
  eq('第二页目标更新', next.slides[1].shapes[0].w, 0.5)
  check('第一页引用保留', next.slides[0] === deck.slides[0])
  check('第三页引用保留', next.slides[2] === deck.slides[2])
}

{
  const deck = deckOf()
  check('找不到形状返回原 deck', patchShapeAt(deck, 0, 'missing', { x: 1 }) === deck)
  check('找不到页返回原 deck', patchShapeAt(deck, 99, 'a', { x: 1 }) === deck)
  const bare = { ...deck, slides: [{ id: 'bare' }] }
  check('页面没有 shapes 也不炸且返回原 deck', patchShapeAt(bare, 0, 'a', { x: 1 }) === bare)
}

{
  const deck = deckOf()
  const same = updateShapeAt(deck, 0, 'a', (s) => s)
  check('updater 返回原引用时整份 deck 不换', same === deck)
  const moved = updateShapeAt(deck, 0, 'a', (s) => ({ ...s, x: s.x + 0.05 }))
  eq('updater 返回值被采用', moved.slides[0].shapes[0].x, 0.15000000000000002)
  check('updater 路径同样保留其它页', moved.slides[1] === deck.slides[1])
}

// 连续 patch 不污染上一版快照
{
  const deck = deckOf()
  const first = patchShapeAt(deck, 0, 'a', { x: 0.2 })
  const second = patchShapeAt(first, 0, 'a', { x: 0.3 })
  eq('第一版仍是 0.2', first.slides[0].shapes[0].x, 0.2)
  eq('第二版是 0.3', second.slides[0].shapes[0].x, 0.3)
  check('第一版与第二版 deck 不同', first !== second)
  check('第一版的非目标页仍是原引用', first.slides[1] === deck.slides[1])
}

// 标题/正文等整页更新：只换当前 slide
{
  const deck = deckOf()
  const next = patchSlideAt(deck, 0, (s) => ({ ...s, title: 'changed' }))
  eq('当前页标题更新', next.slides[0].title, 'changed')
  check('当前页是新对象', next.slides[0] !== deck.slides[0])
  check('其它页引用保留', next.slides[1] === deck.slides[1] && next.slides[2] === deck.slides[2])
  check('updater 返回原 slide 时整份 deck 不换', patchSlideAt(deck, 0, (s) => s) === deck)
  check('页号越界返回原 deck', patchSlideAt(deck, 99, (s) => ({ ...s })) === deck)
  eq('原页标题不动', deck.slides[0].title, 'one')
}

// ── ② 接线 ───────────────────────────────────────────────────────────
const src = read('../src/components/PptEditor.tsx')
{
  check('引入窄更新', /import\s*\{\s*patchShapeAt, patchSlideAt, updateShapeAt\s*\}\s*from\s*'\.\.\/lib\/slide-patch'/.test(src))
  check('引入合帧器', /import\s*\{\s*createFrameGate, type FrameGate\s*\}\s*from\s*'\.\.\/lib\/frame-gate'/.test(src))
  check('有 commitDeck 出口', /const commitDeck = \(fn: \(deck: Deck\) => Deck, coalesceKey\?: string\)/.test(src))
  check('整页编辑走 patchSlideAt', /const editSlide =[\s\S]{0,260}?patchSlideAt\(d, i,[\s\S]{0,180}?fn\(next\)/.test(src))
  check('母版写入不再走 edit', /const patchMaster =[\s\S]{0,220}?commitDeck\(\(d\) => withMaster\(d, p\), coalesceKey\)/.test(src))
  check('形状 patch 走 patchShapeAt', /const patchShapeOn =[\s\S]{0,220}?patchShapeAt\(deck, slide, sid, p\)/.test(src))
  check('nudge 走 updateShapeAt', /const nudgeShape =[\s\S]{0,260}?updateShapeAt\(deck, cur, sid, \(shape\) => moveRect\(shape, dx, dy\)\)/.test(src))
  check('形状拖动建立合帧器', /const gate = createFrameGate<\{ x: number; y: number \}>/.test(src))
  check('形状拖动记录页码', /slide: cur,/.test(src))
  check('形状 pointermove 只 push', /const shapePointerMove = \(e: React\.PointerEvent\) => \{\s*if \(!dragRef\.current\) return\s*shapeGateRef\.current\?\.push\(\{ x: e\.clientX, y: e\.clientY \}\)/.test(src))
  check('形状抬手 flush 后清 dragRef',
    /const shapePointerUp = \(\) => \{[\s\S]{0,220}?gate\?\.flush\(\)[\s\S]{0,80}?dragRef\.current = null/.test(src))
  check('母版拖动建立合帧器', /const gate = createFrameGate<\{ x: number; y: number \}>\(\(pt\) => \{[\s\S]{0,800}?patchMaster/.test(src))
  check('母版 pointermove 只 push', /const masterPointerMove = \(e: React\.PointerEvent\) => \{\s*if \(!masterDragRef\.current\) return\s*masterGateRef\.current\?\.push\(\{ x: e\.clientX, y: e\.clientY \}\)/.test(src))
  check('母版抬手 flush 后清 masterDragRef',
    /const masterPointerUp = \(\) => \{[\s\S]{0,220}?gate\?\.flush\(\)[\s\S]{0,80}?masterDragRef\.current = null/.test(src))
  check('新拖动前取消上一枚合帧器', (src.match(/GateRef\.current\?\.cancel\(\)/g) ?? []).length >= 2)
}

const summary = `${ok.length} 通过 / ${bad.length} 失败`
for (const line of bad) console.error(`✗ ${line}`)
console.log(summary)
if (bad.length) process.exitCode = 1
