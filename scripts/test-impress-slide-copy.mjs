// v0.282 Impress「复制页」断言。
//
// 此前只有「新建页 / 删页 / 上下移」，没有把当前页整页复制的入口。复制页不是
// 浅拷贝：slide.id 与页内每个 shape.id 都必须换新，否则动画目标、图表缓存和
// 选中态会认错人；同时它又不同于「再制形状」——页内形状的动画应当随页带走，
// 位置也不能错开。纯换算在 src/lib/slide-copy.ts，状态机仍在 PptEditor。
//
// 跑法：npx vite-node scripts/test-impress-slide-copy.mjs

import fs from 'node:fs'
import { duplicateSlide } from '../src/lib/slide-copy.ts'

const ok = []
const bad = []
const check = (name, cond, extra = '') => (cond ? ok : bad).push(name + (extra ? ` — ${extra}` : ''))
const eq = (name, got, want) => check(name, got === want, `得到 ${JSON.stringify(got)} / 期望 ${JSON.stringify(want)}`)
const read = (p) => fs.readFileSync(new URL(p, import.meta.url), 'utf8')

const table = { rows: [['表头', '值'], ['甲', '1']], hasHeader: true }
const source = {
  id: 'old-slide',
  layout: 'bullets',
  title: '季度复盘',
  body: '收入 / 成本 / 结论',
  image: 'data:image/png;base64,AAAA',
  notes: '讲的时候先放慢',
  bg: '#f5f7fa',
  transition: 'fade',
  anim: 'fly',
  animDir: 'left',
  exitAnim: 'fadeOut',
  autoAdvance: 8,
  advClick: false,
  animDur: 700,
  shapes: [
    { id: 'old-shape-1', kind: 'text', x: 0.1, y: 0.2, w: 0.4, h: 0.2, text: '形状一', anim: 'fade' },
    { id: 'old-shape-2', kind: 'table', x: 0.2, y: 0.4, w: 0.5, h: 0.3, table },
  ],
  animOrder: ['l0', 's0', 's1'],
}

// ---- 1. 纯函数：整页字段与形状 --------------------------------------------
{
  let seq = 0
  const copy = duplicateSlide(source, 'new-slide', () => `new-shape-${++seq}`)

  eq('换新页 id', copy.id, 'new-slide')
  for (const k of ['layout', 'title', 'body', 'image', 'notes', 'bg', 'transition', 'anim', 'animDir', 'exitAnim', 'autoAdvance', 'advClick', 'animDur']) {
    eq(`字段 ${k} 原样带走`, copy[k], source[k])
  }
  eq('形状枚数不变', copy.shapes.length, 2)
  eq('形状顺序不变', copy.shapes.map((s) => s.kind).join(','), 'text,table')
  eq('形状 1 换新 id', copy.shapes[0].id, 'new-shape-1')
  eq('形状 2 换新 id', copy.shapes[1].id, 'new-shape-2')
  check('新形状 id 与旧 id 不撞', copy.shapes.every((s) => !s.id.startsWith('old-shape')))
  eq('形状 1 位置不动', JSON.stringify([copy.shapes[0].x, copy.shapes[0].y]), '[0.1,0.2]')
  eq('形状 1 文字不动', copy.shapes[0].text, '形状一')
  eq('形状 1 入场动画随页保留', copy.shapes[0].anim, 'fade')
  check('表格载荷按引用带过去（与 cloneShapeForPaste 同口径）', copy.shapes[1].table === table)
  check('形状对象是新对象', copy.shapes[0] !== source.shapes[0] && copy.shapes[1] !== source.shapes[1])
  check('shapes 数组是新数组', copy.shapes !== source.shapes)
  eq('animOrder 内容不变', copy.animOrder.join(','), 'l0,s0,s1')
  check('animOrder 是新数组', copy.animOrder !== source.animOrder)
  copy.animOrder.push('s2')
  eq('改副本 animOrder 不碰原件', source.animOrder.length, 3)
  check('页对象是新对象', copy !== source)
  eq('原页 id 没被改', source.id, 'old-slide')
  eq('原页形状 id 没被改', source.shapes.map((s) => s.id).join(','), 'old-shape-1,old-shape-2')

  seq = 0
  duplicateSlide(source, 'again', () => `again-shape-${++seq}`)
  eq('新 id 生成次数 = 形状枚数', seq, 2)
}

// ---- 2. 纯函数：无形状页与空 animOrder ------------------------------------
{
  const blank = { id: 'blank', layout: 'blank', title: '', body: '' }
  let calls = 0
  const copy = duplicateSlide(blank, 'blank-2', () => `x-${++calls}`)
  eq('无 shapes 时保持 undefined', copy.shapes, undefined)
  eq('无 shapes 时不调用 id 生成器', calls, 0)
  eq('无 animOrder 时保持 undefined', copy.animOrder, undefined)
  eq('无 shapes 页仍换新页 id', copy.id, 'blank-2')

  const withEmptyOrder = duplicateSlide({ ...blank, shapes: [], animOrder: [] }, 'blank-3', () => 'x')
  eq('空 shapes 仍是空数组', withEmptyOrder.shapes.length, 0)
  check('空 animOrder 复制成新空数组', withEmptyOrder.animOrder !== undefined && withEmptyOrder.animOrder.length === 0)
}

// ---- 3. 接线：PptEditor 的复制页入口 --------------------------------------
{
  const src = read('../src/components/PptEditor.tsx')
  check('引入 duplicateSlide', /import \{ duplicateSlide \} from '\.\.\/lib\/slide-copy'/.test(src))
  check('复制页读 deckRef 的最新页', /const duplicateCurrentSlide = \(\) => \{[\s\S]{0,120}deckRef\.current\.slides\[cur\]/.test(src))
  check('复制页换新页 id + 逐形状新 id', /duplicateSlide\(source, newId\(\), newId\)/.test(src))
  check('副本插在当前页之后', /d\.slides\.splice\(cur \+ 1, 0, copy\)/.test(src))
  check('复制后选中副本', /setCur\(cur \+ 1\)\s*\n\s*done\.show\(\[\], '已复制幻灯片'\)/.test(src))
  check('工具栏有「复制页」按钮且接 duplicateCurrentSlide', /onClick=\{duplicateCurrentSlide\}[\s\S]{0,160}复制页/.test(src))
  check('删除/上下移仍在', /const removeSlide = \(\) =>/.test(src) && /const moveSlide = \(dir: -1 \| 1\) =>/.test(src))
}

// ---- 4. 接线：Ctrl+D 空白选区复制整页 ------------------------------------
{
  const src = read('../src/components/PptEditor.tsx')
  const block = src.slice(src.indexOf('v0.264：形状剪贴板键盘化'), src.indexOf('// 换页/换选中页时收起形状选区与文字编辑态'))
  check('键盘白名单含 d', /k !== 'c' && k !== 'x' && k !== 'v' && k !== 'd'/.test(block))
  check('d 分支在「必须有选中形状」之前', block.indexOf("if (k === 'd')") > 0 && block.indexOf("if (k === 'd')") < block.indexOf('if (!selShape) return'))
  check('有选中形状时让给形状再制', /if \(k === 'd'\) \{[\s\S]{0,120}if \(selShape\) return[\s\S]{0,120}duplicateCurrentSlideRef\.current\(\)/.test(block))
  check('复制页 ref 跟随最新闭包', /const duplicateCurrentSlideRef = useRef\(duplicateCurrentSlide\)\s*\n\s*duplicateCurrentSlideRef\.current = duplicateCurrentSlide/.test(src))
  check('工具栏提示写明 Ctrl+D', /复制页[\s\S]{0,40}Ctrl\+D/.test(src) || /Ctrl\+D[\s\S]{0,80}复制页/.test(src))
}

console.log(`通过 ${ok.length} 项` + (bad.length ? `，**失败 ${bad.length} 项**` : '，失败 0 项'))
for (const b of bad) console.log(`FAIL ${b}`)
if (bad.length) process.exitCode = 1
