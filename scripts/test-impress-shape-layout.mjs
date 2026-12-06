// v0.286 断言：Impress 形状布局（页对齐 + 置顶/置底）。
//
// 对齐只改 x/y，不改 w/h；层叠序 = shapes 数组序（尾在上）。两枚换算都是纯函数，
// 组件只负责把结果交给 patchShape / editSlide。
//
// 跑法：npx vite-node scripts/test-impress-shape-layout.mjs

import fs from 'node:fs'
import { alignedShapeXY, moveShapeToEdge } from '../src/lib/shape-layout.ts'

const ok = []
const bad = []
const check = (name, cond, extra = '') => (cond ? ok : bad).push(name + (extra ? ` — ${extra}` : ''))
const eq = (name, got, want) => check(name, JSON.stringify(got) === JSON.stringify(want), `得到 ${JSON.stringify(got)} / 期望 ${JSON.stringify(want)}`)
const read = (p) => fs.readFileSync(new URL(p, import.meta.url), 'utf8')
const rect = { x: 0.2, y: 0.3, w: 0.4, h: 0.2 }

// ── ① 六个方向的坐标 ───────────────────────────────────────────────
eq('靠左只改 x', alignedShapeXY(rect, 'left'), { x: 0, y: 0.3 })
eq('水平居中', alignedShapeXY(rect, 'center'), { x: 0.3, y: 0.3 })
eq('靠右用 1-w', alignedShapeXY(rect, 'right'), { x: 0.6, y: 0.3 })
eq('靠上只改 y', alignedShapeXY(rect, 'top'), { x: 0.2, y: 0 })
eq('垂直居中', alignedShapeXY(rect, 'middle'), { x: 0.2, y: 0.4 })
eq('靠下用 1-h', alignedShapeXY(rect, 'bottom'), { x: 0.2, y: 0.8 })
check('水平对齐不碰 y', ['left', 'center', 'right'].every((a) => alignedShapeXY(rect, a).y === rect.y))
check('垂直对齐不碰 x', ['top', 'middle', 'bottom'].every((a) => alignedShapeXY(rect, a).x === rect.x))
check('返回值只有 x/y 两键', ['left', 'center', 'right', 'top', 'middle', 'bottom'].every((a) => {
  const keys = Object.keys(alignedShapeXY(rect, a)).sort()
  return keys.length === 2 && keys[0] === 'x' && keys[1] === 'y'
}))
check('输入对象不被修改', (() => {
  const before = JSON.stringify(rect)
  alignedShapeXY(rect, 'center')
  alignedShapeXY(rect, 'middle')
  return JSON.stringify(rect) === before
})())
eq('小数居中不预先取整', alignedShapeXY({ x: 0, y: 0, w: 0.35, h: 0.15 }, 'center'), { x: 0.325, y: 0 })
eq('零宽形状水平居中到 0.5', alignedShapeXY({ x: 0, y: 0, w: 0, h: 0.2 }, 'center'), { x: 0.5, y: 0 })
eq('零高形状垂直居中到 0.5', alignedShapeXY({ x: 0, y: 0, w: 0.2, h: 0 }, 'middle'), { x: 0, y: 0.5 })
eq('超宽形状靠右夹回 0', alignedShapeXY({ x: 0, y: 0, w: 1.4, h: 0.2 }, 'right'), { x: 0, y: 0 })
eq('超高形状靠下夹回 0', alignedShapeXY({ x: 0, y: 0, w: 0.2, h: 1.2 }, 'bottom'), { x: 0, y: 0 })
eq('超宽形状水平居中夹回 0', alignedShapeXY({ x: 0, y: 0, w: 1.4, h: 0.2 }, 'center'), { x: 0, y: 0 })
eq('超高形状垂直居中夹回 0', alignedShapeXY({ x: 0, y: 0, w: 0.2, h: 1.2 }, 'middle'), { x: 0, y: 0 })

// ── ② 置顶/置底 ───────────────────────────────────────────────────
const A = { id: 'a' }
const B = { id: 'b' }
const C = { id: 'c' }
const abc = [A, B, C]
eq('底部形状置顶', moveShapeToEdge(abc, 'a', 'front').map((s) => s.id), ['b', 'c', 'a'])
eq('顶部形状置底', moveShapeToEdge(abc, 'c', 'back').map((s) => s.id), ['c', 'a', 'b'])
eq('中间形状置顶', moveShapeToEdge(abc, 'b', 'front').map((s) => s.id), ['a', 'c', 'b'])
eq('中间形状置底', moveShapeToEdge(abc, 'b', 'back').map((s) => s.id), ['b', 'a', 'c'])
check('已在顶层返回原数组引用', moveShapeToEdge(abc, 'c', 'front') === abc)
check('已在底层返回原数组引用', moveShapeToEdge(abc, 'a', 'back') === abc)
check('id 不存在返回原数组引用', moveShapeToEdge(abc, 'z', 'front') === abc)
check('空数组返回原数组引用', moveShapeToEdge([], 'a', 'front').length === 0)
check('单形状返回原数组引用', (() => {
  const one = [A]
  return moveShapeToEdge(one, 'a', 'front') === one && moveShapeToEdge(one, 'a', 'back') === one
})())
check('移动不修改原数组', (() => {
  const before = abc.map((s) => s.id).join(',')
  moveShapeToEdge(abc, 'a', 'front')
  return abc.map((s) => s.id).join(',') === before
})())
check('移动后其余形状对象引用保留', (() => {
  const out = moveShapeToEdge(abc, 'a', 'front')
  return out[0] === B && out[1] === C && out[2] === A
})())
check('移动后长度不变且不丢不重', (() => {
  const out = moveShapeToEdge(abc, 'a', 'front')
  return out.length === 3 && new Set(out.map((s) => s.id)).size === 3
})())
check('40 枚形状置底', (() => {
  const many = Array.from({ length: 40 }, (_, i) => ({ id: String(i) }))
  const out = moveShapeToEdge(many, '39', 'back')
  return out[0].id === '39' && out.length === 40
})())
check('40 枚形状置顶', (() => {
  const many = Array.from({ length: 40 }, (_, i) => ({ id: String(i) }))
  const out = moveShapeToEdge(many, '0', 'front')
  return out[39].id === '0' && out.length === 40
})())
check('40 枚中间形状置顶后相对序不变', (() => {
  const many = Array.from({ length: 40 }, (_, i) => ({ id: String(i) }))
  const out = moveShapeToEdge(many, '7', 'front')
  return out.slice(0, 39).map((s) => s.id).join(',') === many.filter((s) => s.id !== '7').map((s) => s.id).join(',')
})())

// ── ③ 组件接线与右键菜单 ─────────────────────────────────────────
const ui = read('../src/components/PptEditor.tsx')
const menu = read('../src/lib/context-menu.ts')

check('组件导入两枚纯函数', /alignedShapeXY, moveShapeToEdge, type PageAlign/.test(ui))
check('alignShapeTo 走 alignedShapeXY', /const alignShapeTo[\s\S]{0,260}alignedShapeXY\(sh, align\)/.test(ui))
check('已对齐时不进历史（x/y 同值闸）', /Math\.abs\(x - sh\.x\) < 1e-9 && Math\.abs\(y - sh\.y\) < 1e-9/.test(ui))
check('对齐走 patchShape，且不设合并键（两次不同对齐各算一步）', /patchShape\(sid, \{ x, y \}\)/.test(ui) && !/patchShape\(sid, \{ x, y \},/.test(ui))
check('页对齐下拉存在', /<option value="">页对齐<\/option>/.test(ui))
for (const [v, label] of [['left', '靠左'], ['center', '水平居中'], ['right', '靠右'], ['top', '靠上'], ['middle', '垂直居中'], ['bottom', '靠下']]) {
  check(`页对齐含 ${label}`, new RegExp(`<option value="${v}">${label}</option>`).test(ui))
}
check('页对齐下拉每次都复位为空白项', /className="tool-select"\s+value=""\s+title="对齐到页面/.test(ui))
check('页对齐下拉对四类形状共用（在表格专属控制之前）',
  ui.indexOf('<option value="">页对齐</option>') < ui.indexOf("{sh.kind === 'table' && sh.table && ("))
check('moveShapeEdge 读最新 deck', /const moveShapeEdge[\s\S]{0,200}deckRef\.current\.slides\[cur\]/.test(ui))
check('moveShapeEdge 走 moveShapeToEdge 并在原数组上返回', /moveShapeToEdge\(arr, sid, edge\)[\s\S]{0,80}if \(next === arr\) return/.test(ui))
check('runCtx 接 layerFront', /case 'layerFront': if \(sid\) moveShapeEdge\(sid, 'front'\)/.test(ui))
check('runCtx 接 layerBack', /case 'layerBack': if \(sid\) moveShapeEdge\(sid, 'back'\)/.test(ui))
check('右键菜单有置于顶层', /id: 'layerFront', label: '置于顶层'/.test(menu))
check('右键菜单有置于底层', /id: 'layerBack', label: '置于底层'/.test(menu))
check('原有上移/下移一层未回退', /id: 'layerUp', label: '上移一层'/.test(menu) && /id: 'layerDown', label: '下移一层'/.test(menu))

console.log(`通过 ${ok.length} 项，失败 ${bad.length} 项`)
if (bad.length) {
  console.error('\n失败项：')
  for (const b of bad) console.error('- ' + b)
  process.exitCode = 1
}
