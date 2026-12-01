// v0.254 守卫：Impress 两枚「能读写、UI 够不着」字段接控件（单页 bg / 形状 outlineW）。
// 跑法：npx vite-node scripts/test-ppt-ui-fields.mjs

import fs from 'node:fs'
import { parseDeck, serializeDeck, stageColors, emptyDeck } from '../src/lib/ppt.ts'

const ok = []
const bad = []
const check = (n, c, extra = '') => (c ? ok : bad).push(n + (c || !extra ? '' : ` — ${extra}`))

// ① 模型/往返：两字段进 .opd 序列化
const deck = emptyDeck()
deck.slides = [{
  id: 's1', layout: 'blank', title: 'A', body: '',
  bg: '#123456',
  shapes: [{ id: 'sh1', kind: 'text', x: 0, y: 0, w: 10, h: 10, text: 'A', outline: '#000000', outlineW: 2.5 }],
}]
const text = serializeDeck(deck)
check('bg 进序列化', text.includes('#123456'), text.slice(0, 200))
check('outlineW 进序列化', text.includes('2.5'), text.slice(0, 300))
const back = parseDeck(text)
check('bg 读回', back.slides[0]?.bg === '#123456', JSON.stringify(back.slides[0]))
check('outlineW 读回', back.slides[0]?.shapes?.[0]?.outlineW === 2.5, JSON.stringify(back.slides[0]?.shapes?.[0]))

// ② stageColors 的 per-slide 覆盖（渲染链已通，控件只是赋值）
const themed = emptyDeck()
themed.master = { ...themed.master, bg: '#ffffff' }
themed.slides = deck.slides
check('单页 bg 盖母版', stageColors(themed, '#123456').bg === '#123456')
check('不传则回落母版', stageColors(themed).bg === '#ffffff')

// ③ outlineW 范围守卫（与 ppt.ts:651-653 同口径）
const valid = (v) => Number.isFinite(v) && v >= 0.25 && v <= 20
check('0.25 合法', valid(0.25))
check('20 合法', valid(20))
check('0.1 越界', !valid(0.1))
check('21 越界', !valid(21))

// ④ UI 接线
const ui = fs.readFileSync(new URL('../src/components/PptEditor.tsx', import.meta.url), 'utf8')
check('本页底色控件', ui.includes('本页底色') && ui.includes("s.bg = e.target.value"))
check('清除本页底色', ui.includes('清除本页底色') && ui.includes('s.bg = undefined'))
check('用 editSlide(cur)', ui.includes("onClick={() => editSlide(cur, (s) => { s.bg = undefined })}"))
check('控件值回落母版', ui.includes('hexOr(deck.slides[cur]?.bg, m?.bg ?? stageColors(deck).bg)'))
check('边框磅宽控件', ui.includes('边框磅宽（0.25~20pt') && ui.includes("sh.outlineW ?? ''"))
check('磅宽走 patchShape', ui.includes('patchShape(sh.id, { outlineW:'))
check('磅宽清空给 undefined', ui.includes("v < 0.25 || v > 20 ? undefined : v"))
check('两控件都在选中形状/母版面板', ui.indexOf('className="ppt-shape-bar"') > 0 && ui.indexOf('showMaster &&') > 0)

for (const n of ok) console.log(`  ✓ ${n}`)
for (const n of bad) console.log(`  ✗ ${n}`)
console.log(`\nImpress UI 字段：${ok.length} 通过 / ${bad.length} 失败`)
if (bad.length) process.exit(1)
