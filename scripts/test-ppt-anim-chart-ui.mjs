// v0.255 守卫：Impress 形状动画时长 + 图表标题控件（底层已通，补 UI 赋值）。
// 跑法：npx vite-node scripts/test-ppt-anim-chart-ui.mjs

import fs from 'node:fs'
import { parseDeck, serializeDeck, emptyDeck } from '../src/lib/ppt.ts'

const ok = []
const bad = []
const check = (n, c, extra = '') => (c ? ok : bad).push(n + (c || !extra ? '' : ` — ${extra}`))

// ① 形状 animDur 往返（.opd）
const deck = emptyDeck()
deck.slides = [{
  id: 's1', layout: 'blank', title: 'A', body: '',
  shapes: [{ id: 'sh1', kind: 'text', x: 0, y: 0, w: 10, h: 10, text: 'x', anim: 'fade', animDur: 1200 }],
}]
const back = parseDeck(serializeDeck(deck))
check('animDur 进 .opd 往返', back.slides[0]?.shapes?.[0]?.animDur === 1200, JSON.stringify(back.slides[0]?.shapes?.[0]))
check('anim 也在', back.slides[0]?.shapes?.[0]?.anim === 'fade')

// ② 图表 title 往返 + 真进 VChart spec
const deck2 = emptyDeck()
deck2.slides = [{
  id: 's2', layout: 'blank', title: 'B', body: '',
  shapes: [{
    id: 'sh2', kind: 'chart', x: 0, y: 0, w: 10, h: 10,
    chart: { chartType: 'column', title: '季度营收', cats: ['Q1', 'Q2'], series: [{ name: 'S', vals: [1, 2] }] },
  }],
}]
const back2 = parseDeck(serializeDeck(deck2))
check('chart.title 进 .opd 往返', back2.slides[0]?.shapes?.[0]?.chart?.title === '季度营收', JSON.stringify(back2.slides[0]?.shapes?.[0]?.chart))
// 演示图表走 slide-chart 缓存：title 在 keyOf 里 = 改标题会触发重渲
const sc = fs.readFileSync(new URL('../src/lib/slide-chart.ts', import.meta.url), 'utf8')
check('title 进重渲缓存键', sc.includes('d.title ?? \'\''), sc.slice(sc.indexOf('function keyOf'), sc.indexOf('function keyOf') + 240))

// ③ 范围守卫（页级同口径）
const valid = (v) => Number.isFinite(v) && v >= 50 && Math.round(v) === v
check('50ms 合法', valid(50))
check('600000ms 合法', valid(600000))
check('49ms 越界', !valid(49))

// ④ UI 接线
const ui = fs.readFileSync(new URL('../src/components/PptEditor.tsx', import.meta.url), 'utf8')
check('形状动画时长控件', ui.includes('形状动画时长（毫秒，50~600000') && ui.includes("value={sh.animDur ?? ''}"))
check('时长走 patchShape', ui.includes('patchShape(sh.id, { animDur:'))
check('时长清空给 undefined', ui.includes("v < 50 ? undefined : Math.min(600000, Math.round(v))"))
check('动画关闭清时长', ui.includes('animDur: v ? sh.animDur : undefined'))
check('时长只在有动画时出现', ui.indexOf('sh.anim && (') > 0)
check('图表标题控件', ui.includes('placeholder="图表标题"') && ui.includes("value={sh.chart!.title ?? ''}"))
// v0.261：patchShape 多了一枚可选的合并键（撤销/重做把连续输入合成一步），
// 判据仍是「标题写回走 patchShape 那一条路」而不是按钮/局部 state
check('标题走 patchShape', /patchShape\(sh\.id, \{ chart: \{ \.\.\.sh\.chart!, title: e\.target\.value \|\| undefined \} \}(?:, '[^']+')?\)/.test(ui))
check('标题说明导出边界', ui.includes('导出 pptx 为图片，标题不进原生图表对象'))

for (const n of ok) console.log(`  ✓ ${n}`)
for (const n of bad) console.log(`  ✗ ${n}`)
console.log(`\n形状动画/图表标题 UI：${ok.length} 通过 / ${bad.length} 失败`)
if (bad.length) process.exit(1)
