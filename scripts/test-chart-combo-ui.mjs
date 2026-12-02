// v0.259 守卫：组合图/双轴系列控件（图型与次轴真进 VChart spec）。
// 跑法：npx vite-node scripts/test-chart-combo-ui.mjs

import fs from 'node:fs'
import { buildVChartSpec } from '../src/lib/chart.ts'

const ok = []
const bad = []
const check = (n, c, extra = '') => (c ? ok : bad).push(n + (c || !extra ? '' : ` — ${extra}`))

const series = (n) => Array.from({ length: n }, (_, i) => ({
  name: `S${i}`, cat: { sheet: 'S', r1: 1, c1: 0, r2: 3, c2: 0 }, val: { sheet: 'S', r1: 1, c1: 1, r2: 3, c2: 1 },
  cats: ['a', 'b', 'c'], vals: [1, 2, 3],
}))

// ① 单一图型：series 无 chartType/secondaryAxis → 仍走简单分支
const base = { chartType: 'column', grouping: 'standard', title: '', anchorRow: 0, anchorCol: 0, width: 300, height: 200, series: series(2) }
const simple = JSON.stringify(buildVChartSpec(base))
check('单一图型走 bar（VChart 柱形即 bar）', simple.includes('"type":"bar"'))
check('单一图型无右轴', !simple.includes('"orient":"right"'))

// ② 组合图：一柱一折 → common 分支、两系列不同类型
const combo = { ...base, series: series(2).map((s, i) => (i === 1 ? { ...s, chartType: 'line' } : s)) }
const comboSpec = JSON.stringify(buildVChartSpec(combo))
check('组合走 common', comboSpec.includes('"type":"common"'))
check('组合有 bar（柱转 bar）', comboSpec.includes('"type":"bar"'), comboSpec.slice(0, 600))
check('组合有 line', comboSpec.includes('"type":"line"'))

// ③ 次轴：第二系列 secondaryAxis → 右轴出现且只圈次轴系列
const sec = { ...base, series: series(2).map((s, i) => (i === 1 ? { ...s, secondaryAxis: true } : s)) }
const secSpec = JSON.stringify(buildVChartSpec(sec))
check('次轴有右轴', secSpec.includes('"orient":"right"'))
check('次轴有 seriesId 认领', secSpec.includes('"seriesId":["s1"]'), secSpec.slice(0, 800))
check('主轴也圈定主系列', secSpec.includes('"seriesId":["s0"]'))

// ④ 图型+次轴同时（柱+线双轴）
const both = { ...base, series: series(2).map((s, i) => (i === 1 ? { ...s, chartType: 'line', secondaryAxis: true } : s)) }
const bothSpec = JSON.stringify(buildVChartSpec(both))
check('双轴组合两轴都在', bothSpec.includes('"orient":"left"') && bothSpec.includes('"orient":"right"'))

// ⑤ retarget 继承语义（按索引对位，纯逻辑复刻守卫）
const oldSeries = series(2).map((s, i) => (i === 1 ? { ...s, chartType: 'line', secondaryAxis: true } : s))
const fresh = series(2)
for (let k = 0; k < fresh.length; k++) {
  const o = oldSeries[k]
  if (o?.chartType) fresh[k].chartType = o.chartType
  if (o?.secondaryAxis) fresh[k].secondaryAxis = true
}
check('retarget 继承图型', fresh[1].chartType === 'line' && fresh[0].chartType === undefined)
check('retarget 继承次轴', fresh[1].secondaryAxis === true && fresh[0].secondaryAxis === undefined)

// ⑥ UI 接线
const ui = fs.readFileSync(new URL('../src/components/SheetEditor.tsx', import.meta.url), 'utf8')
const start = ui.indexOf('editChartId && (')
const block = ui.slice(start, start + 4500)
check('系列草稿 state', ui.includes('useState<ChartSeriesPayload[]>([])'))
check('open 读系列', ui.includes('setEditSeries(item.payload.series.map((s) => ({ ...s })))'))
check('confirm 传 series', ui.includes('series: editSeries,'))
check('retarget 继承', ui.includes('v0.259：换数据区只换数据') && ui.includes('series[k].chartType = old.chartType'))
check('面板在编辑弹窗内', block.includes('逐系列图型 / 次轴'))
check('图型下拉档位', block.includes('随主图型') && block.includes('value="column"') && block.includes('value="line"') && block.includes('value="area"'))
check('次轴勾选', block.includes('checked={s.secondaryAxis === true}'))
check('图型修改写回草稿', block.includes('chartType: e.target.value || undefined'))
check('次轴修改写回草稿', block.includes('secondaryAxis: e.target.checked || undefined'))

for (const n of ok) console.log(`  ✓ ${n}`)
for (const n of bad) console.log(`  ✗ ${n}`)
console.log(`\n组合图/双轴 UI：${ok.length} 通过 / ${bad.length} 失败`)
if (bad.length) process.exit(1)
