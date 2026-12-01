// v0.258 守卫：主值轴四枚补齐（刻度步长/显示单位/倒序/隐藏）。
// 跑法：npx vite-node scripts/test-chart-axis-extra.mjs

import fs from 'node:fs'
import { withMainValueAxis, editChartPayload, buildVChartSpec } from '../src/lib/chart.ts'

const ok = []
const bad = []
const check = (n, c, extra = '') => (c ? ok : bad).push(n + (c || !extra ? '' : ` — ${extra}`))

const base = {
  chartType: 'column', grouping: 'standard', title: '图',
  anchorRow: 0, anchorCol: 0, width: 300, height: 200,
  series: [{ name: 'S', cat: { sheet: 'S', r1: 1, c1: 0, r2: 3, c2: 0 }, val: { sheet: 'S', r1: 1, c1: 1, r2: 3, c2: 1 }, cats: ['a', 'b', 'c'], vals: [1, 2, 3] }],
  axes: [{ id: '0', kind: 'cat', pos: 'b' }, { id: '1', kind: 'val', pos: 'l' }],
}

// ① 四枚进轴载荷
const axes = withMainValueAxis(base, { majorUnit: 50, displayUnit: 'thousands', reverse: true, hidden: true })
check('刻度步长写入', axes[1].majorUnit === 50)
check('显示单位写入', axes[1].displayUnit === 'thousands')
check('倒序写入', axes[1].reverse === true)
check('隐藏写入', axes[1].hidden === true)
check('类目轴不动', JSON.stringify(axes[0]) === JSON.stringify(base.axes[0]))
check('入参不改', base.axes[1].majorUnit === undefined)

// ② 清空语义
const cleared = withMainValueAxis(base, { majorUnit: null, displayUnit: '', reverse: false, hidden: false })
check('null 清空步长', cleared[1].majorUnit === undefined)
check('空串清空单位', cleared[1].displayUnit === undefined)
check('false 不写倒序', cleared[1].reverse === undefined && cleared[1].hidden === undefined)

// ③ 真进 VChart spec（不是只停在载荷）
const round = editChartPayload(base, { axes: withMainValueAxis(base, { majorUnit: 50, displayUnit: 'thousands', reverse: true, hidden: true }) })
const spec = JSON.stringify(buildVChartSpec(round))
check('步长进 spec', spec.includes('"tickStep":50'), spec.slice(0, 400))
check('单位进 spec', spec.includes('"unit"'), spec.slice(0, 400))
check('倒序进 spec', spec.includes('"inverse":true'))
check('隐藏进 spec', spec.includes('"visible":false'))

// ④ UI 接线
const ui = fs.readFileSync(new URL('../src/components/SheetEditor.tsx', import.meta.url), 'utf8')
check('四枚 state 齐全', ['editAxisMajor', 'editAxisUnit', 'editAxisReverse', 'editAxisHidden'].every((k) => ui.includes(`const [${k}, set`)))
check('open 读草稿', ['setEditAxisMajor(main?.majorUnit', 'setEditAxisUnit(main?.displayUnit', 'setEditAxisReverse(main?.reverse', 'setEditAxisHidden(main?.hidden'].every((k) => ui.includes(k)))
check('confirm 传四枚', ['majorUnit: num(editAxisMajor)', 'displayUnit: editAxisUnit', 'reverse: editAxisReverse', 'hidden: editAxisHidden'].every((k) => ui.includes(k)))
check('面板有步长/单位', ui.includes('刻度步长<input') && ui.includes('显示单位'))
check('面板有倒序/隐藏', ui.includes('checked={editAxisReverse}') && ui.includes('checked={editAxisHidden}'))
check('单位档位与渲染同口径', ['hundreds', 'thousands', 'tenThousands', 'millions', 'billions'].every((v) => ui.includes(`value="${v}"`)))

for (const n of ok) console.log(`  ✓ ${n}`)
for (const n of bad) console.log(`  ✗ ${n}`)
console.log(`\n主值轴补齐：${ok.length} 通过 / ${bad.length} 失败`)
if (bad.length) process.exit(1)
