// v0.284 Impress 缩略图拖动排序断言。
//
// 以前调整页序只能点 ↑/↓ 一格格挪；缩略图是整页的天然把手，本轮把它变成可拖动。
// 纯换算 moveSlideTo 只换数组顺序、不复制页；PptEditor 负责 drag 状态、落点高亮、
// drop 后补发 click 的抑制，以及“选中页按 id 跟随”。
//
// 跑法：npx vite-node scripts/test-impress-slide-order.mjs

import fs from 'node:fs'
import { moveSlideTo } from '../src/lib/slide-order.ts'

const ok = []
const bad = []
const check = (name, cond, extra = '') => (cond ? ok : bad).push(name + (extra ? ` — ${extra}` : ''))
const eq = (name, got, want) => check(name, got === want, `得到 ${JSON.stringify(got)} / 期望 ${JSON.stringify(want)}`)
const read = (p) => fs.readFileSync(new URL(p, import.meta.url), 'utf8')
const ids = (d) => d.slides.map((s) => s.id).join(',')
const deck = { app: 'openoffices', kind: 'deck', version: 1, title: '页序', theme: 'default',
  slides: [
    { id: 'a', layout: 'title', title: 'A', body: '' },
    { id: 'b', layout: 'bullets', title: 'B', body: '' },
    { id: 'c', layout: 'bullets', title: 'C', body: '' },
    { id: 'd', layout: 'bullets', title: 'D', body: '' },
  ],
}

// ---- 1. 纯函数：前移/后移/边界 --------------------------------------------
{
  const before = ids(deck)
  const fwd = moveSlideTo(deck, 0, 2)
  eq('0→2 的最终顺序', ids(fwd), 'b,c,a,d')
  eq('原 deck 不动', ids(deck), before)
  check('返回新 deck 对象', fwd !== deck && fwd.slides !== deck.slides)
  check('搬的是 slide 引用而非副本', fwd.slides[2] === deck.slides[0])
  check('其余页引用也不变', fwd.slides[0] === deck.slides[1] && fwd.slides[3] === deck.slides[3])

  const back = moveSlideTo(deck, 3, 0)
  eq('3→0 的最终顺序', ids(back), 'd,a,b,c')
  eq('0→3 的最终顺序', ids(moveSlideTo(deck, 0, 3)), 'b,c,d,a')
  eq('2→0 的最终顺序', ids(moveSlideTo(deck, 2, 0)), 'c,a,b,d')
  eq('1→3 的最终顺序', ids(moveSlideTo(deck, 1, 3)), 'a,c,d,b')
}

// ---- 2. 纯函数：原地与越界返回原引用 --------------------------------------
{
  check('原地返回原 deck 引用', moveSlideTo(deck, 1, 1) === deck)
  check('from 负数返回原 deck', moveSlideTo(deck, -1, 0) === deck)
  check('to 负数返回原 deck', moveSlideTo(deck, 0, -1) === deck)
  check('from 越界返回原 deck', moveSlideTo(deck, 4, 0) === deck)
  check('to 越界返回原 deck', moveSlideTo(deck, 0, 4) === deck)
  const one = { ...deck, slides: [deck.slides[0]] }
  check('单页原地返回原 deck', moveSlideTo(one, 0, 0) === one)
  const empty = { ...deck, slides: [] }
  check('空 deck 返回原 deck', moveSlideTo(empty, 0, 0) === empty)
}

// ---- 3. 纯函数：多步搬动不丢页 --------------------------------------------
{
  const step1 = moveSlideTo(deck, 0, 3)
  const step2 = moveSlideTo(step1, 3, 0)
  eq('搬出去再搬回来恢复顺序', ids(step2), 'a,b,c,d')
  check('四页 id 不重复', new Set(step2.slides.map((s) => s.id)).size === 4)
  const reverse = moveSlideTo(moveSlideTo(moveSlideTo(deck, 0, 3), 0, 3), 0, 3)
  eq('连续三次同样搬动仍是四页', reverse.slides.length, 4)
}

// ---- 4. 接线：PptEditor 的拖动状态与落点 ---------------------------------
{
  const src = read('../src/components/PptEditor.tsx')
  check('引入 moveSlideTo', /import \{ moveSlideTo \} from '\.\.\/lib\/slide-order'/.test(src))
  check('拖动状态与两个 ref', /const \[dragFrom, setDragFrom\] = useState<number \| null>\(null\)/.test(src)
    && /const \[dragOver, setDragOver\] = useState<number \| null>\(null\)/.test(src)
    && /const dragFromRef = useRef<number \| null>\(null\)/.test(src)
    && /const suppressThumbClickUntilRef = useRef\(0\)/.test(src))

  const start = src.indexOf('const moveSlideToIndex = (from: number, to: number) => {')
  const end = src.indexOf('const pickImage', start)
  const block = start >= 0 && end > start ? src.slice(start, end) : ''
  check('存在 moveSlideToIndex', start >= 0)
  check('读 deckRef 最新 deck', /const d = deckRef\.current/.test(block))
  check('先算 next 并挡原地', /const next = moveSlideTo\(d, from, to\)[\s\S]{0,80}if \(next === d\) return/.test(block))
  check('走 commitDeck 进撤销/自动保存', /commitDeck\(\(\) => next\)/.test(block))
  check('选中页按 id 跟随', /const at = next\.slides\.findIndex\(\(s\) => s\.id === currentId\)/.test(block))
  check('找不到 id 时落到 to', /setCur\(at >= 0 \? at : to\)/.test(block))
}

// ---- 5. 接线：缩略图 drag/drop 与 click 抑制 -----------------------------
{
  const src = read('../src/components/PptEditor.tsx')
  const css = read('../src/index.css') + read('../src/components/PptEditor.css')
  check('缩略图可拖动且刷子模式禁用', /draggable=\{!animBrush\}/.test(src))
  check('拖动提示写进 title', /拖动调整页序；右键复制\/删除\/移动；也可用 ↑\/↓/.test(src))
  check('dragStart 写 ref/state 与 text/plain', /dragFromRef\.current = i[\s\S]{0,180}dataTransfer\.setData\('text\/plain', String\(i\)\)/.test(src))
  check('dragOver 只接自己的拖动并 preventDefault', /if \(dragFromRef\.current === null\) return[\s\S]{0,80}e\.preventDefault\(\)/.test(src))
  check('dragOver 设置 300ms click 抑制', /dragFromRef\.current !== i\) suppressThumbClickUntilRef\.current = performance\.now\(\) \+ 300/.test(src))
  check('drop 先读 from 再清状态', /const from = dragFromRef\.current[\s\S]{0,320}dragFromRef\.current = null[\s\S]{0,100}moveSlideToIndex\(from, i\)/.test(src))
  check('dragEnd 清状态', /onDragEnd=\{\(\) => \{[\s\S]{0,120}setDragOver\(null\)/.test(src))
  check('click 在抑制窗口内直接返回', /if \(performance\.now\(\) < suppressThumbClickUntilRef\.current\) return/.test(src))
  check('落点高亮类只落在非源页', /dragOver === i && dragFrom !== null && dragFrom !== i \? ' ppt-thumb-drop' : ''/.test(src))
  check('落点虚线框样式', /\.ppt-thumb-drop \.ppt-thumb-mini \{[\s\S]{0,80}outline: 2px dashed var\(--ppt\)/.test(css))
  check('抓取光标', /\.ppt-thumb\[draggable='true'\] \{[\s\S]{0,40}cursor: grab/.test(css))
  check('点击刷子/切页逻辑仍在', /if \(animBrush\) \{[\s\S]{0,80}brushApply\(\[i\]\)[\s\S]{0,80}setCur\(i\)/.test(src))
  check('上下移与复制页入口未回退', /const moveSlide = \(dir: -1 \| 1\) =>/.test(src) && /duplicateCurrentSlide/.test(src))
}

console.log(`通过 ${ok.length} 项` + (bad.length ? `，**失败 ${bad.length} 项**` : '，失败 0 项'))
for (const b of bad) console.log(`FAIL ${b}`)
if (bad.length) process.exitCode = 1
