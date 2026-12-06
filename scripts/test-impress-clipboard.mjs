// v0.264 Impress 形状剪贴板断言（Ctrl+C / Ctrl+X / Ctrl+V + 连续粘贴错位）。
//
// 右键菜单早就有「复制形状 / 再制 / 粘贴」，但键盘只能 Ctrl+D 再制；复制/剪切没有
// 键盘入口，粘贴还要求先保留选中。更实的一处是连续粘贴：每次都从同一枚剪贴板
// 形状 +0.04，第二枚起全叠在同一点。本轮把剪贴板接到键盘，并让粘贴后的新形状
// 自己成为下一枚剪贴板，连续 Ctrl+V 一枚比一枚再错开。
//
// 跑法：npx vite-node scripts/test-impress-clipboard.mjs

import fs from 'node:fs'
import { PASTE_OFFSET, cloneShapeForPaste } from '../src/lib/shape-clip.ts'

const ok = []
const bad = []
const check = (name, cond, extra = '') => (cond ? ok : bad).push(name + (extra ? ` — ${extra}` : ''))
const eq = (name, got, want) => check(name, got === want, `得到 ${JSON.stringify(got)} / 期望 ${JSON.stringify(want)}`)
const read = (p) => fs.readFileSync(new URL(p, import.meta.url), 'utf8')

const shape = {
  id: 'a', kind: 'text', x: 0.2, y: 0.3, w: 0.4, h: 0.2, text: '正文',
  anim: 'fade', exitAnim: 'fadeOut', table: { rows: [] }, chart: { cats: [], series: [] },
}

// ---- 1. 纯函数：cloneShapeForPaste ----------------------------------------
{
  eq('错开距离是 0.04', PASTE_OFFSET, 0.04)
  const c = cloneShapeForPaste(shape, 'b')
  eq('换新 id', c.id, 'b')
  eq('x 向右错开', c.x, 0.24)
  eq('y 向下错开', c.y, 0.34)
  eq('宽高不动', JSON.stringify([c.w, c.h]), '[0.4,0.2]')
  eq('正文不动', c.text, '正文')
  check('表格/图表载荷仍按引用带过去（不深拷贝）', c.table === shape.table && c.chart === shape.chart)
  eq('入场动画清掉', c.anim, undefined)
  eq('出场动画清掉', c.exitAnim, undefined)
  check('原件不被改脏', shape.id === 'a' && shape.x === 0.2 && shape.anim === 'fade')
  check('返回的是新对象', c !== shape)
  const c2 = cloneShapeForPaste(c, 'c')
  const c3 = cloneShapeForPaste(c2, 'd')
  eq('连续粘贴第二枚再错开', c2.x, 0.28)
  eq('连续粘贴第三枚再错开', c3.x, 0.32)
  eq('三次 id 各不相同', new Set([shape.id, c.id, c2.id, c3.id]).size, 4)
}

// ---- 2. 接线：PptEditor 的复制/剪切/粘贴 --------------------------------
{
  const src = read('../src/components/PptEditor.tsx')
  check('引入 cloneShapeForPaste', /import \{ cloneShapeForPaste \} from '\.\.\/lib\/shape-clip'/.test(src))
  check('剪贴板 ref 与 state 同步', /const shapeClipRef = useRef<SlideShape \| null>\(shapeClip\)\s*\n\s*shapeClipRef\.current = shapeClip/.test(src))
  check('copyShape 读 deckRef 的最新页', /const copyShape =[\s\S]{0,260}deckRef\.current\.slides\[cur\]\?\.shapes/.test(src))
  check('copyShape 写 ref + state 并报状态', /shapeClipRef\.current = sh\s*\n\s*setShapeClip\(sh\)\s*\n\s*done\.show\(\[\], label\)/.test(src))
  check('cutShape 先复制再删除', /const cutShape =[\s\S]{0,220}copyShape\(sid, '已剪切形状'\)[\s\S]{0,120}removeShape\(sid\)/.test(src))
  check('pasteShape 读 ref 而不是渲染快照', /const pasteShape =[\s\S]{0,160}const clip = shapeClipRef\.current/.test(src))
  check('paste 用纯函数换 id/错位', /cloneShapeForPaste\(clip, newId\(\)\)/.test(src))
  check('paste 后把新形状写回 ref（连续粘贴错开）', /shapeClipRef\.current = copy\s*\n\s*setShapeClip\(copy\)/.test(src))
  check('再制也走纯函数并刷新剪贴板', /cloneShapeForPaste\(sh, newId\(\)\)/.test(src) && /shapeClipRef\.current = copy/.test(src))
}

// ---- 3. 接线：键盘 Ctrl+C / Ctrl+X / Ctrl+V ------------------------------
{
  const src = read('../src/components/PptEditor.tsx')
  const block = src.slice(src.indexOf('v0.264：形状剪贴板键盘化'), src.indexOf('// 换页/换选中页时收起形状选区与文字编辑态'))
  check('键盘分支有 loaded/present 闸门', /if \(!loaded \|\| present\) return/.test(block))
  check('只认 Ctrl/Meta + C/X/V', /\(e\.ctrlKey \|\| e\.metaKey\)/.test(block) && /k !== 'c' && k !== 'x' && k !== 'v'/.test(block))
  check('输入控件让位', /tag === 'input' \|\| tag === 'textarea' \|\| tag === 'select' \|\| el\?\.isContentEditable === true/.test(block))
  check('Ctrl+V 不要求选中形状（可先点空白再粘）', block.indexOf("if (k === 'v')") < block.indexOf('if (!selShape) return'))
  check('剪贴板为空时 Ctrl+V 不 preventDefault', /if \(!shapeClipRef\.current\) return[\s\S]{0,60}e\.preventDefault\(\)/.test(block))
  check('Ctrl+X 走 cutShape', /if \(k === 'x'\) cutShape\(selShape\)/.test(block))
  check('Ctrl+C 走 copyShape', /else copyShape\(selShape\)/.test(block))
  check('键盘 effect 依赖页与选区', /\}, \[loaded, present, cur, selShape\]\)/.test(block))
}

// ---- 4. 接线：右键菜单与 runCtx ----------------------------------------
{
  const src = read('../src/components/PptEditor.tsx')
  const menu = read('../src/lib/context-menu.ts')
  check('右键菜单有复制/剪切项', menu.includes("{ id: 'copyShape'") && menu.includes("{ id: 'cutShape'"))
  check('再制项不再叫「复制形状」', menu.includes('再制形状（Ctrl+D）') && !menu.includes("label: '复制形状'"))
  check('runCtx 接 copyShape/cutShape', /case 'copyShape': if \(sid\) copyShape\(sid\)/.test(src) && /case 'cutShape': if \(sid\) cutShape\(sid\)/.test(src))
  check('普通粘贴仍按 state 决定灰不灰', /hasClipboard: shapeClip !== null/.test(src))
}

console.log(`通过 ${ok.length} 项` + (bad.length ? `，**失败 ${bad.length} 项**` : '，失败 0 项'))
for (const b of bad) console.log(`FAIL ${b}`)
if (bad.length) process.exitCode = 1
