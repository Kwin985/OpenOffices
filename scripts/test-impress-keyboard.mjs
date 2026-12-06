// v0.263 Impress 形状键盘微调断言（方向键 / Shift 十格 / Ctrl+D 再制）。
//
// v0.261 有了撤销栈，v0.262 把 PDF 的键盘缩放补齐；Impress 这边选中形状后仍然只能
// 拖鼠标——方向键不微调、Ctrl+D 不再制，右键菜单里的「再制」也没有键盘入口。
// 这一轮把「选中形状 → 键盘挪」这条链路补齐，并复用历史的 `shape.nudge` 合并键：
// 按住方向键的一串只占一步撤销，不是每一下都压一层。
//
// 跑法：npx vite-node scripts/test-impress-keyboard.mjs

import fs from 'node:fs'
import { NUDGE_STEP, NUDGE_STEP_BIG, dragRect, moveRect, nudgeDelta } from '../src/lib/master-rect.ts'

const ok = []
const bad = []
const check = (name, cond, extra = '') => (cond ? ok : bad).push(name + (extra ? ` — ${extra}` : ''))
const eq = (name, got, want) => check(name, got === want, `得到 ${JSON.stringify(got)} / 期望 ${JSON.stringify(want)}`)
const read = (p) => fs.readFileSync(new URL(p, import.meta.url), 'utf8')

// ---- 1. 纯函数：方向键步长 ------------------------------------------------
{
  eq('普通步长', NUDGE_STEP, 0.002)
  eq('Shift 步长是普通步长十倍', NUDGE_STEP_BIG, 0.02)
  eq('左', JSON.stringify(nudgeDelta('ArrowLeft')), '{"dx":-0.002,"dy":0}')
  eq('右', JSON.stringify(nudgeDelta('ArrowRight')), '{"dx":0.002,"dy":0}')
  eq('上', JSON.stringify(nudgeDelta('ArrowUp')), '{"dx":0,"dy":-0.002}')
  eq('下', JSON.stringify(nudgeDelta('ArrowDown')), '{"dx":0,"dy":0.002}')
  eq('Shift+左走十倍', JSON.stringify(nudgeDelta('ArrowLeft', true)), '{"dx":-0.02,"dy":0}')
  eq('Shift+下走十倍', JSON.stringify(nudgeDelta('ArrowDown', true)), '{"dx":0,"dy":0.02}')
  eq('不是方向键时给 null', nudgeDelta('a'), null)
  eq('大小写/别名不认（只认四个 Arrow 键）', nudgeDelta('arrowleft'), null)
  eq('PageDown 不误判', nudgeDelta('PageDown'), null)
  eq('Tab 不误判', nudgeDelta('Tab'), null)
}

// ---- 2. 纯函数：moveRect 的平移、夹边与三位小数 --------------------------
{
  const rect = { x: 0.2, y: 0.4, w: 0.3, h: 0.2 }
  eq('向右平移', moveRect(rect, 0.002, 0).x, 0.202)
  eq('向下平移', moveRect(rect, 0, 0.002).y, 0.402)
  eq('宽高不动', JSON.stringify([moveRect(rect, 0.01, 0.01).w, moveRect(rect, 0.01, 0.01).h]), '[0.3,0.2]')
  eq('左边界夹到 -0.5', moveRect({ ...rect, x: -0.4999 }, -0.002, 0).x, -0.5)
  eq('上边界夹到 -0.5', moveRect({ ...rect, y: -0.4999 }, 0, -0.002).y, -0.5)
  eq('右边界夹到 1.5', moveRect({ ...rect, x: 1.4999 }, 0.002, 0).x, 1.5)
  eq('下边界夹到 1.5', moveRect({ ...rect, y: 1.4999 }, 0, 0.002).y, 1.5)
  eq('夹边后仍留三位小数', moveRect({ ...rect, x: 1.23449 }, 0.00049, 0).x, 1.235)
  const shape = { id: 's1', kind: 'text', x: 0.5, y: 0.5, w: 0.2, h: 0.1, text: '字' }
  const moved = moveRect(shape, 0.01, -0.01)
  check('泛型保住 id/kind/正文等字段', moved.id === 's1' && moved.kind === 'text' && moved.text === '字')
  check('只换 x/y，不原地改原件', moved !== shape && shape.x === 0.5 && shape.y === 0.5)
  let cur = { ...rect, x: 1 }
  for (let i = 0; i < 10; i++) cur = moveRect(cur, -NUDGE_STEP, 0)
  eq('连按十下左 = 退十格（0.02）', cur.x, 0.98)
  let big = { ...rect, x: 1 }
  for (let i = 0; i < 10; i++) big = moveRect(big, -NUDGE_STEP_BIG, 0)
  eq('Shift 连按十下左 = 退一百格（0.2）', big.x, 0.8)
}

// ---- 3. 旧拖拽口径没被改坏：move 走同一枚 moveRect -----------------------
{
  const rect = { x: 0.2, y: 0.4, w: 0.3, h: 0.2 }
  const a = dragRect(rect, 'move', 0.05, -0.02)
  const b = moveRect(rect, 0.05, -0.02)
  check('dragRect move 与 moveRect 同值', JSON.stringify(a) === JSON.stringify(b))
  const r = dragRect(rect, 'resize', 0.01, 0.01)
  eq('resize 只改宽高', JSON.stringify([r.x, r.y, r.w, r.h]), '[0.2,0.4,0.31,0.21]')
  eq('resize 不碰位置', JSON.stringify([r.x, r.y]), '[0.2,0.4]')
}

// ---- 4. 接线：PptEditor 把方向键/Ctrl+D 接到形状上 -----------------------
{
  const src = read('../src/components/PptEditor.tsx')
  const rectImport = src.match(/import \{[^}]*\} from '\.\.\/lib\/master-rect'/)
  check('master-rect 的同一行 import 带 moveRect / nudgeDelta',
    !!rectImport && /\bmoveRect\b/.test(rectImport[0]) && /\bnudgeDelta\b/.test(rectImport[0]))
  check('nudgeShape 用函数式更新 + moveRect', /const nudgeShape =[\s\S]*?updateShapeAt\(deck, cur, sid, \(shape\) => moveRect\(shape, dx, dy\)\)/.test(src))
  check('nudgeShape 带历史合并键 shape.nudge', /'shape\.nudge'/.test(src))
  check('键盘 effect 只在选中形状且非放映时挂', /if \(!selShape \|\| present\) return/.test(src))
  check('放映态变化会重挂监听', /\}, \[selShape, cur, present\]\)/.test(src))
  check('输入框/文本域/下拉/可编辑区都不劫持', /tag === 'input' \|\| tag === 'textarea' \|\| tag === 'select' \|\| el\?\.isContentEditable === true/.test(src))
  check('方向键分支排除 Ctrl/Meta/Alt（留给系统）', /nudge && !e\.ctrlKey && !e\.metaKey && !e\.altKey/.test(src))
  check('Shift 作为大步长传入 nudgeDelta', /nudgeDelta\(e\.key, e\.shiftKey\)/.test(src))
  check('微调前 preventDefault（不让页面滚）', /e\.preventDefault\(\)\s*\n\s*nudgeShape\(selShape, nudge\.dx, nudge\.dy\)/.test(src))
  check('Ctrl+D 走最新闭包 ref', /duplicateShapeRef\.current\(selShape\)/.test(src))
  check('ref 在 duplicateShape 之后同步', /const duplicateShapeRef = useRef\(duplicateShape\)\s*\n\s*duplicateShapeRef\.current = duplicateShape/.test(src))
  check('Ctrl+D 只认无 Alt 的 Ctrl/Meta+D', /\(e\.ctrlKey \|\| e\.metaKey\) && !e\.altKey && e\.key\.toLowerCase\(\) === 'd'/.test(src))
  check('Delete/Backspace 删除仍在', /e\.key === 'Delete' \|\| e\.key === 'Backspace'/.test(src))
  check('形状条有可见「再制」按钮', /title="再制一枚（Ctrl\+D）[^"]*"[\s\S]*?再制[\s\S]*?<\/button>/.test(src))
  check('删除按钮标了键盘', /title="删除（Delete \/ Backspace）"/.test(src))
}

console.log(`通过 ${ok.length} 项` + (bad.length ? `，**失败 ${bad.length} 项**` : '，失败 0 项'))
for (const b of bad) console.log(`FAIL ${b}`)
if (bad.length) process.exitCode = 1
