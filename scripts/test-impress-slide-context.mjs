// v0.290 Impress 缩略图右键菜单断言。
//
// 以前复制/删除/挪页只能先点中缩略图，再用工具栏或 ↑/↓；本轮让右键直接落在
// 目标页上。纯换算在 lib/slide-index.ts，菜单条目在 lib/context-menu.ts，
// PptEditor 只接状态、edit() 和选中页。
//
// 跑法：npx vite-node scripts/test-impress-slide-context.mjs

import fs from 'node:fs'
import {
  duplicateSlideAt,
  removeSlideAt,
  selectionAfterSlideRemoval,
} from '../src/lib/slide-index.ts'
import { pptSlideContextItems } from '../src/lib/context-menu.ts'

const ok = []
const bad = []
const check = (name, cond, extra = '') => (cond ? ok : bad).push(name + (extra ? ` — ${extra}` : ''))
const eq = (name, got, want) => check(name, got === want, `得到 ${JSON.stringify(got)} / 期望 ${JSON.stringify(want)}`)
const read = (p) => fs.readFileSync(new URL(p, import.meta.url), 'utf8')
const ids = (d) => d.slides.map((s) => s.id).join(',')

const mk = (id, title, shapes = []) => ({
  id, layout: 'bullets', title, body: '', shapes,
})
const deck = {
  app: 'openoffices', kind: 'deck', version: 1, title: '右键', theme: 'default',
  slides: [
    mk('a', 'A', [{ id: 'a1', kind: 'text', x: 0.1, y: 0.1, w: 0.2, h: 0.1, text: '甲' }]),
    mk('b', 'B'),
    mk('c', 'C', [
      { id: 'c1', kind: 'text', x: 0.2, y: 0.2, w: 0.3, h: 0.1, text: '乙' },
      { id: 'c2', kind: 'rect', x: 0.4, y: 0.4, w: 0.1, h: 0.1 },
    ]),
    mk('d', 'D'),
    mk('e', 'E'),
  ],
}
const item = (items, id) => items.find((x) => x.id === id)
const enabled = (items, id) => {
  const it = item(items, id)
  return !!it && !it.separator && !it.disabled
}
const disabled = (items, id) => {
  const it = item(items, id)
  return !!it && !it.separator && it.disabled === true
}

// ---- 1. 菜单条目：顺序、分隔线、标签 ------------------------------------
{
  const items = pptSlideContextItems({ index: 2, total: 5 })
  eq('五页中间页共 7 项', items.length, 7)
  eq('只有一个分隔线', items.filter((x) => x.separator).length, 1)
  eq('条目顺序固定', items.map((x) => x.id).join(','),
    'duplicateSlide,deleteSlide,sep-slide-move,moveSlideUp,moveSlideDown,moveSlideFront,moveSlideBack')
  eq('复制此页文案', item(items, 'duplicateSlide').label, '复制此页')
  eq('删除此页文案', item(items, 'deleteSlide').label, '删除此页')
  eq('上移文案', item(items, 'moveSlideUp').label, '上移一页')
  eq('下移文案', item(items, 'moveSlideDown').label, '下移一页')
  eq('置顶文案', item(items, 'moveSlideFront').label, '置于最前')
  eq('置底文案', item(items, 'moveSlideBack').label, '置于最后')
  check('非分隔项都有标签', items.filter((x) => !x.separator).every((x) => typeof x.label === 'string' && x.label.length > 0))
  check('每次返回新数组', pptSlideContextItems({ index: 2, total: 5 }) !== items)
  check('不修改外部 state', (() => {
    const s = { index: 2, total: 5 }
    pptSlideContextItems(s)
    return s.index === 2 && s.total === 5
  })())
}

// ---- 2. 菜单条目：可用性按边界收口 --------------------------------------
{
  const mid = pptSlideContextItems({ index: 2, total: 5 })
  for (const id of ['duplicateSlide', 'deleteSlide', 'moveSlideUp', 'moveSlideDown', 'moveSlideFront', 'moveSlideBack'])
    check(`中间页 ${id} 可用`, enabled(mid, id))

  const first = pptSlideContextItems({ index: 0, total: 5 })
  check('首页可复制', enabled(first, 'duplicateSlide'))
  check('首页可删除', enabled(first, 'deleteSlide'))
  check('首页上移灰掉', disabled(first, 'moveSlideUp'))
  check('首页下移可用', enabled(first, 'moveSlideDown'))
  check('首页置顶灰掉', disabled(first, 'moveSlideFront'))
  check('首页置底可用', enabled(first, 'moveSlideBack'))

  const last = pptSlideContextItems({ index: 4, total: 5 })
  check('末页可复制', enabled(last, 'duplicateSlide'))
  check('末页可删除', enabled(last, 'deleteSlide'))
  check('末页上移可用', enabled(last, 'moveSlideUp'))
  check('末页下移灰掉', disabled(last, 'moveSlideDown'))
  check('末页置顶可用', enabled(last, 'moveSlideFront'))
  check('末页置底灰掉', disabled(last, 'moveSlideBack'))

  const only = pptSlideContextItems({ index: 0, total: 1 })
  check('单页仍可复制', enabled(only, 'duplicateSlide'))
  check('单页删除灰掉', disabled(only, 'deleteSlide'))
  check('单页四种移动全灰', ['moveSlideUp', 'moveSlideDown', 'moveSlideFront', 'moveSlideBack'].every((id) => disabled(only, id)))

  for (const index of [-1, 5, 99]) {
    const inv = pptSlideContextItems({ index, total: 5 })
    check(`非法下标 ${index} 复制灰掉`, disabled(inv, 'duplicateSlide'))
    check(`非法下标 ${index} 删除灰掉`, disabled(inv, 'deleteSlide'))
    check(`非法下标 ${index} 移动灰掉`, ['moveSlideUp', 'moveSlideDown', 'moveSlideFront', 'moveSlideBack'].every((id) => disabled(inv, id)))
  }
  const empty = pptSlideContextItems({ index: 0, total: 0 })
  check('空 deck 复制灰掉', disabled(empty, 'duplicateSlide'))
  check('空 deck 删除灰掉', disabled(empty, 'deleteSlide'))
}

// ---- 3. 纯函数：按下标复制 ----------------------------------------------
{
  const before = ids(deck)
  const next = duplicateSlideAt(deck, 2, 'copy-c', (() => {
    let n = 0
    return () => `x${++n}`
  })())
  check('复制返回新 deck', next && next !== deck && next.slides !== deck.slides)
  eq('复制后页数 +1', next.slides.length, 6)
  eq('副本插在原页后面', ids(next), 'a,b,c,copy-c,d,e')
  eq('原 deck 顺序不动', ids(deck), before)
  eq('原 deck 页数不动', deck.slides.length, 5)
  eq('副本标题跟随原页', next.slides[3].title, 'C')
  check('副本是新 slide 对象', next.slides[3] !== deck.slides[2])
  eq('副本形状数不变', next.slides[3].shapes.length, 2)
  check('副本形状 id 全换新', next.slides[3].shapes.every((s, i) => s.id !== deck.slides[2].shapes[i].id))
  check('副本形状内容保留', next.slides[3].shapes[0].text === '乙' && next.slides[3].shapes[1].kind === 'rect')
  check('原页形状 id 不动', deck.slides[2].shapes.map((s) => s.id).join(',') === 'c1,c2')
  check('其余页引用保留', next.slides[0] === deck.slides[0] && next.slides[4] === deck.slides[3] && next.slides[5] === deck.slides[4])

  const first = duplicateSlideAt(deck, 0, 'copy-a', () => 'n1')
  eq('复制首页插到第二位', ids(first), 'a,copy-a,b,c,d,e')
  const last = duplicateSlideAt(deck, 4, 'copy-e', () => 'n2')
  eq('复制末页插到末尾', ids(last), 'a,b,c,d,e,copy-e')

  check('复制越界返回 null', duplicateSlideAt(deck, -1, 'x', () => 'x') === null)
  check('复制末后一位返回 null', duplicateSlideAt(deck, 5, 'x', () => 'x') === null)
}

// ---- 4. 纯函数：按下标删除 ----------------------------------------------
{
  const before = ids(deck)
  const next = removeSlideAt(deck, 1)
  check('删除返回新 deck', next && next !== deck && next.slides !== deck.slides)
  eq('删除中间页后顺序', ids(next), 'a,c,d,e')
  eq('原 deck 顺序不动', ids(deck), before)
  eq('删除首页', ids(removeSlideAt(deck, 0)), 'b,c,d,e')
  eq('删除末页', ids(removeSlideAt(deck, 4)), 'a,b,c,d')
  check('删除后其余页引用保留', next.slides[0] === deck.slides[0] && next.slides[1] === deck.slides[2])

  const one = { ...deck, slides: [deck.slides[0]] }
  check('单页删除返回 null', removeSlideAt(one, 0) === null)
  check('删除负下标返回 null', removeSlideAt(deck, -1) === null)
  check('删除越界返回 null', removeSlideAt(deck, 5) === null)
  const empty = { ...deck, slides: [] }
  check('空 deck 删除返回 null', removeSlideAt(empty, 0) === null)
}

// ---- 5. 纯函数：删除后的选中页 ------------------------------------------
{
  eq('删当前页选中后一页', selectionAfterSlideRemoval(2, 2, 4), 2)
  eq('删当前末页退一页', selectionAfterSlideRemoval(4, 4, 4), 3)
  eq('删当前页之前的页不动', selectionAfterSlideRemoval(1, 3, 4), 1)
  eq('删当前页之后的页左移', selectionAfterSlideRemoval(4, 2, 4), 3)
  eq('删首页且当前首页', selectionAfterSlideRemoval(0, 0, 4), 0)
  eq('当前页为负归零', selectionAfterSlideRemoval(-1, 2, 4), 0)
  eq('删到空 deck 归零', selectionAfterSlideRemoval(2, 2, 0), 0)
  eq('当前页越界被夹到末页', selectionAfterSlideRemoval(9, 0, 3), 2)
}

// ---- 6. 接线：PptEditor 的缩略图右键与执行口 ----------------------------
{
  const src = read('../src/components/PptEditor.tsx')
  check('引入按页纯函数', /duplicateSlideAt as buildSlideCopy/.test(src) &&
    /removeSlideAt as buildSlideRemoval/.test(src) &&
    /selectionAfterSlideRemoval/.test(src))
  check('引入缩略图菜单条目', /pptSlideContextItems/.test(src))
  check('有 thumbCtx 目标页状态', /const \[thumbCtx, setThumbCtx\] = useState<\{ x: number; y: number; index: number \} \| null>\(null\)/.test(src))
  check('有缩略图栏 ref', /const sidebarRef = useRef<HTMLDivElement>\(null\)/.test(src) &&
    /<div className="ppt-sidebar" ref=\{sidebarRef\}>/.test(src))
  check('缩略图挂了 onContextMenu', /className=\{`ppt-thumb/.test(src) &&
    /onContextMenu=\{\(e\) => \{[\s\S]{0,260}setThumbCtx\(\{ x: e\.clientX, y: e\.clientY, index: i \}\)/.test(src))
  check('右键先阻止默认菜单', /onContextMenu=\{\(e\) => \{[\s\S]{0,180}e\.preventDefault\(\)[\s\S]{0,120}e\.stopPropagation\(\)/.test(src))
  check('放映/动画刷下不弹缩略图菜单', /if \(present \|\| animBrush\) return/.test(src))
  check('开缩略图菜单先收舞台菜单', /setCtxMenu\(null\)[\s\S]{0,120}setThumbCtx\(\{ x: e\.clientX/.test(src))
  check('舞台右键反向收缩略图菜单', /onContextMenu=\{\(e\) => \{[\s\S]{0,160}setThumbCtx\(null\)[\s\S]{0,160}setCtxMenu\(\{ x: e\.clientX/.test(src))
  check('形状右键也收缩略图菜单', /setThumbCtx\(null\)[\s\S]{0,220}setCtxMenu\(\{[\s\S]{0,160}shapeId: sh\.id/.test(src))
  check('缩略图菜单关闭 effect', /if \(!thumbCtx\) return[\s\S]{0,700}closest\('\.doc-ctx-menu'\)[\s\S]{0,500}Escape/.test(src))
  check('菜单外点/Esc/栏滚动都收起', /setThumbCtx\(null\)/.test(src) &&
    /addEventListener\('scroll', onScroll/.test(src) &&
    /removeEventListener\('scroll', onScroll\)/.test(src))
  check('菜单渲染用纯函数条目', /const items: CtxItem\[\] = pptSlideContextItems\(\{ index: thumbCtx\.index, total \}\)/.test(src))
  check('菜单头显示目标页', /第 \{thumbCtx\.index \+ 1\} 页 · 共 \{total\} 页/.test(src))
  check('点击菜单项执行 runSlideCtx', /setThumbCtx\(null\)[\s\S]{0,120}runSlideCtx\(it\.id, index\)/.test(src))
  check('执行口先夹下标', /const runSlideCtx = \(id: string, index: number\) => \{[\s\S]{0,220}if \(index < 0 \|\| index >= total\) return/.test(src))
  for (const id of ['duplicateSlide', 'deleteSlide', 'moveSlideUp', 'moveSlideDown', 'moveSlideFront', 'moveSlideBack'])
    check(`执行口接 ${id}`, new RegExp(`case '${id}':`).test(src))
  check('复制按显式下标读 deckRef', /const duplicateSlideAt = \(index: number\) => \{[\s\S]{0,180}buildSlideCopy\(deckRef\.current, index, newId\(\), newId\)/.test(src))
  check('复制后选中副本', /buildSlideCopy\([\s\S]{0,220}setCur\(index \+ 1\)/.test(src))
  check('删除按显式下标', /const removeSlideAt = \(index: number\) => \{[\s\S]{0,180}buildSlideRemoval\(d, index\)/.test(src))
  check('删除仍清图表缓存', /const gone = d\.slides\[index\][\s\S]{0,180}dropSlideChart/.test(src))
  check('删除后按纯函数定选中页', /selectionAfterSlideRemoval\(c, index, next\.slides\.length\)/.test(src))
  check('上下移复用 moveSlideToIndex', /case 'moveSlideUp': moveSlideToIndex\(index, index - 1\)/.test(src) &&
    /case 'moveSlideDown': moveSlideToIndex\(index, index \+ 1\)/.test(src))
  check('置顶置底复用 moveSlideToIndex', /case 'moveSlideFront': moveSlideToIndex\(index, 0\)/.test(src) &&
    /case 'moveSlideBack': moveSlideToIndex\(index, total - 1\)/.test(src))
  check('原工具栏复制/删除入口仍在', /const duplicateCurrentSlide = \(\) =>/.test(src) && /const removeSlide = \(\) =>/.test(src))
  check('原拖动排序入口仍在', /moveSlideToIndex\(from, i\)/.test(src))
}

// ---- 7. 接线：样式与暗色变量 --------------------------------------------
{
  const css = read('../src/index.css') + read('../src/components/PptEditor.css')
  check('缩略图菜单样式存在', /\.ppt-thumb-ctx \{/.test(css))
  check('菜单头样式存在', /\.ppt-thumb-ctx-head \{/.test(css))
  check('菜单头使用主题变量', /\.ppt-thumb-ctx-head \{[^}]*var\(--text-2\)[^}]*\}/.test(css))
}

// ---- 汇总 ----------------------------------------------------------------
const total = ok.length + bad.length
console.log(`\nImpress 缩略图右键：${ok.length}/${total} 通过`)
if (bad.length) {
  console.log('\n失败：')
  for (const b of bad) console.log(' - ' + b)
  process.exitCode = 1
}
