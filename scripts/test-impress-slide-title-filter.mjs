// v0.303 守卫：Impress 缩略图栏按页标题筛选。
//
// 纯函数只产原 deck 的下标；UI 仍按 deck.slides.map 渲染，未命中的缩略图用 CSS 隐藏，
// 所以拖拽/右键/当前页 continue 用原页号。空查询返回全部下标。

import fs from 'node:fs'
import { filterSlideIndices } from '../src/lib/slide-title-filter.ts'

const ok = []
const bad = []
const check = (name, cond, extra = '') => (cond ? ok : bad).push(name + (extra ? ` — ${extra}` : ''))
const eq = (name, got, want) => check(name, JSON.stringify(got) === JSON.stringify(want), `得到 ${JSON.stringify(got)} / 期望 ${JSON.stringify(want)}`)
const read = (p) => fs.readFileSync(new URL(p, import.meta.url), 'utf8')

const slides = [
  { title: '年度预算' },
  { title: 'Budget Review' },
  { title: '附录 A.B' },
  { title: '' },
  {},
  { title: '预算附表' },
]

// ---- 1. 空查询与边界 ---------------------------------------------------
{
  eq('空数组空查询', filterSlideIndices([], ''), [])
  eq('空数组空白查询', filterSlideIndices([], '  '), [])
  eq('空查询返回全部下标', filterSlideIndices(slides, ''), [0, 1, 2, 3, 4, 5])
  eq('纯空白返回全部下标', filterSlideIndices(slides, ' \t\n '), [0, 1, 2, 3, 4, 5])
  eq('无标题也占下标', filterSlideIndices(slides, '').length, slides.length)
  eq('空标题不参与非空查询', filterSlideIndices([{ title: '' }], 'x'), [])
}

// ---- 2. 标题匹配 -------------------------------------------------------
{
  eq('中文标题命中', filterSlideIndices(slides, '预算'), [0, 5])
  eq('英文大小写不敏感', filterSlideIndices(slides, 'budget'), [1])
  eq('英文大写命中', filterSlideIndices(slides, 'BUDGET'), [1])
  eq('首尾空白裁掉', filterSlideIndices(slides, '  附录  '), [2])
  eq('部分词命中', filterSlideIndices(slides, '附表'), [5])
  eq('无命中返回空', filterSlideIndices(slides, '不存在'), [])
}

// ---- 3. 元字符按字面 ---------------------------------------------------
{
  eq('点号按字面', filterSlideIndices(slides, 'A.B'), [2])
  eq('星号没有模式含义', filterSlideIndices(slides, '*'), [])
  eq('方括号按字面', filterSlideIndices(slides, '[A]'), [])
}

// ---- 4. 顺序、引用与不修改输入 ----------------------------------------
{
  const hits = filterSlideIndices(slides, '预算')
  eq('命中下标升序', hits, [0, 5])
  const before = JSON.stringify(slides)
  filterSlideIndices(slides, '预算')
  eq('不修改 slides', JSON.stringify(slides), before)
  const frozen = Object.freeze(slides.map((s) => Object.freeze({ ...s })))
  eq('只读数组可用', filterSlideIndices(frozen, 'budget'), [1])
  eq('返回数组可安全 push', (() => { const a = filterSlideIndices(slides, '预算'); a.push(9); return a }) (), [0, 5, 9])
  check('每次返回新数组', filterSlideIndices(slides, '') !== filterSlideIndices(slides, ''))
}

// ---- 5. 接线：PptEditor -------------------------------------------------
{
  const src = read('../src/components/PptEditor.tsx')
  const css = read('../src/index.css')
  check('引入页内文字筛选函数', /import \{ filterSlideIndicesByText \} from '\.\.\/lib\/slide-text-filter'/.test(src))
  check('有筛选查询状态', /const \[thumbQuery, setThumbQuery\] = useState\(''\)/.test(src))
  check('有筛选标志', /const thumbFiltering = thumbQuery\.trim\(\)\.length > 0/.test(src))
  check('命中集合走 memo', /const thumbMatches = useMemo\([\s\S]{0,100}new Set\(filterSlideIndicesByText\(deck, thumbQuery\)\)[\s\S]{0,80}\[deck, thumbQuery\]/.test(src))
  check('筛选条在侧栏内', /className="ppt-sidebar"[\s\S]{0,200}ppt-thumb-filter/.test(src))
  check('输入框 placeholder', /placeholder="筛选页内文字"/.test(src))
  check('输入框 aria 标签', /aria-label="筛选页内文字"/.test(src))
  check('Esc 先阻止默认再清空', /e\.key === 'Escape'[\s\S]{0,120}preventDefault\(\)[\s\S]{0,120}stopPropagation\(\)[\s\S]{0,120}setThumbQuery\(''\)/.test(src))
  check('有命中计数', /命中 \{thumbMatches\.size\}\/\{deck\.slides\.length\}/.test(src))
  check('有清空入口', /title="清空页内文字筛选"/.test(src) && /setThumbQuery\(''\)/.test(src))
  check('无匹配空态', /没有匹配的页内文字/.test(src))
  check('仍按 deck.slides.map 渲染', /\{deck\.slides\.map\(\(s, i\)/.test(src))
  check('未命中加隐藏类', /thumbFiltering && !thumbMatches\.has\(i\) \? ' ppt-thumb-hidden' : ''/.test(src))
  check('隐藏只影响类名不改下标', /key=\{s\.id\}[\s\S]{0,500}ppt-thumb-hidden/.test(src))
  check('右键仍用原下标', /setThumbCtx\(\{ x: e\.clientX, y: e\.clientY, index: i \}\)/.test(src))
  check('拖拽仍用原下标', /moveSlideToIndex\(from, i\)/.test(src) && /dragFromRef\.current = i/.test(src))
  check('当前页仍用原下标', /i === cur \? ' ppt-thumb-active' : ''/.test(src))
  check('筛选条吸顶', /\.ppt-thumb-filter \{[^}]*position: sticky/.test(css))
  check('隐藏类样式', /\.ppt-thumb-hidden \{[^}]*display: none/.test(css))
  check('空态样式', /\.ppt-thumb-empty \{/.test(css))
}

console.log(`\nImpress 页标题筛选：${ok.length}/${ok.length + bad.length} 通过`)
if (bad.length) {
  console.log('\n失败：')
  for (const b of bad) console.log(' - ' + b)
  process.exitCode = 1
}
