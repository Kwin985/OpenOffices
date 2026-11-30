// v0.251 守卫：图表轴编辑接线（patch 扩展 + 主值轴字段合并 + 清空语义）。
// 跑法：npx vite-node scripts/test-chart-axis-edit.mjs

import fs from 'node:fs'
import { editChartPayload, withMainValueAxis, buildVChartSpec } from '../src/lib/chart.ts'

const ok = []
const bad = []
const check = (n, c, extra = '') => (c ? ok : bad).push(n + (c || !extra ? '' : ` — ${extra}`))

const base = {
  chartType: 'column', grouping: 'standard', title: '原图',
  anchorRow: 0, anchorCol: 0, width: 300, height: 200,
  series: [{ name: 'S', cat: { sheet: 'S', r1: 1, c1: 0, r2: 3, c2: 0 }, val: { sheet: 'S', r1: 1, c1: 1, r2: 3, c2: 1 }, cats: ['a', 'b', 'c'], vals: [1, 2, 3] }],
  axes: [
    { id: '0', kind: 'cat', pos: 'b' },
    { id: '1', kind: 'val', pos: 'l', min: 0, max: 100 },
  ],
}

// ① editChartPayload 扩字段
const patched = editChartPayload(base, { title: '新图', axes: [{ id: '0', kind: 'cat' }], radarStyle: 'filled', scatterStyle: 'smooth' })
check('patch 标题生效', patched.title === '新图')
check('patch axes 生效', patched.axes?.length === 1)
check('patch radarStyle 生效', patched.radarStyle === 'filled')
check('patch scatterStyle 生效', patched.scatterStyle === 'smooth')
check('锚点尺寸不动', patched.anchorRow === 0 && patched.width === 300 && patched.height === 200)
const untouched = editChartPayload(base, { title: '只改标题' })
check('缺省字段不覆写', untouched.radarStyle === undefined && untouched.axes === base.axes)

// ② withMainValueAxis：只改主值轴，其它轴原样
const axes = withMainValueAxis(base, { title: '销售额', min: 5, max: 200, logBase: 10 })
check('主值轴标题写入', axes[1].title === '销售额')
check('主值轴范围写入', axes[1].min === 5 && axes[1].max === 200)
check('对数底写入', axes[1].logBase === 10)
check('类目轴原样', JSON.stringify(axes[0]) === JSON.stringify(base.axes[0]))
check('不修改入参', base.axes[1].min === 0 && base.axes[1].title === undefined)

// ③ 清空语义：null 删字段、undefined 不改
const cleared = withMainValueAxis(base, { min: null, title: '' })
check('null 清空 min', cleared[1].min === undefined && cleared[1].max === 100)
check('空串清空 title', cleared[1].title === undefined)
const noChange = withMainValueAxis(base, { max: undefined })
check('undefined 不改', noChange[1].max === 100)

// ④ 没有值轴时新建一根
const noAxis = withMainValueAxis({ ...base, axes: [{ id: '0', kind: 'cat' }] }, { title: '新建' })
check('无值轴时新建', noAxis.length === 2 && noAxis[1].kind === 'val' && noAxis[1].title === '新建')

// ⑤ 端到端：改后的轴真进 VChart spec（不是只停在载荷里）
const round = editChartPayload(base, { axes: withMainValueAxis(base, { title: '销售额', min: 5, logBase: 10 }) })
const spec = JSON.stringify(buildVChartSpec(round))
check('轴标题进 spec', spec.includes('销售额'))
check('min 进 spec', spec.includes('"min":5'))
check('对数轴进 spec', spec.includes('"type":"log"'))

// ⑥ UI 接线
const ui = fs.readFileSync(new URL('../src/components/SheetEditor.tsx', import.meta.url), 'utf8')
check('导入 withMainValueAxis', ui.includes('editChartPayload, withMainValueAxis'))
check('轴草稿 state 齐全', ['editAxisTitle', 'editAxisMin', 'editAxisMax', 'editAxisLog'].every((k) => ui.includes(`const [${k}, set`)))
check('open 时读轴', ui.includes('setEditAxisTitle(main?.title') && ui.includes('setEditAxisMin(main?.min'))
check('confirm 时写轴', ui.includes('withMainValueAxis(item.payload') && ui.includes('        axes,'))
check('面板有四枚输入', ['setEditAxisTitle(e.target.value)', 'setEditAxisMin(e.target.value)', 'setEditAxisMax(e.target.value)', 'setEditAxisLog(e.target.value)'].every((k) => ui.includes(k)))
check('清空传 null', ui.includes("v.trim() === '' ? null"))

for (const n of ok) console.log(`  ✓ ${n}`)
for (const n of bad) console.log(`  ✗ ${n}`)
console.log(`\n图表轴编辑：${ok.length} 通过 / ${bad.length} 失败`)
if (bad.length) process.exit(1)
