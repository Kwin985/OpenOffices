// v0.305 守卫：Impress 缩略图筛选从页标题扩展到页内文字。
//
// 纯函数复用 pptSlots 的用户可见文本槽（标题/正文/备注/形状文字/表格/图表），
// 只返回命中的原页下标；空查询返回全部下标。UI 仍隐藏缩略图，不改页序、页号或选择。

import fs from 'node:fs'
import { filterSlideIndicesByText } from '../src/lib/slide-text-filter.ts'

const ok = []
const bad = []
const check = (name, cond, extra = '') => (cond ? ok : bad).push(name + (extra ? ` — ${extra}` : ''))
const eq = (name, got, want) => check(name, JSON.stringify(got) === JSON.stringify(want), `得到 ${JSON.stringify(got)} / 期望 ${JSON.stringify(want)}`)
const read = (p) => fs.readFileSync(new URL(p, import.meta.url), 'utf8')

const slide = (id, title, body = '', notes = '', shapes = undefined) => ({
  id,
  layout: 'blank',
  title,
  body,
  ...(notes ? { notes } : {}),
  ...(shapes ? { shapes } : {}),
})

const deck = {
  app: 'openoffices',
  kind: 'deck',
  version: 1,
  title: '季度汇报',
  theme: 'default',
  slides: [
    slide('s0', '年度预算', '第一页正文里的现金流', '备注写毛利率', [
      { id: 'sh0', kind: 'text', x: 0, y: 0, w: 0.4, h: 0.2, text: '隐藏彩蛋', name: '形状甲', alt: '替代词' },
    ]),
    slide('s1', '', 'Budget Review', '', [
      { id: 'sh1', kind: 'table', x: 0, y: 0, w: 0.5, h: 0.3, table: { rows: [['地区', '销售额'], ['华南', '120']], hasHeader: true } },
      {
        id: 'sh2',
        kind: 'chart',
        x: 0.5,
        y: 0,
        w: 0.4,
        h: 0.4,
        chart: { chartType: 'column', title: '渠道对比', cats: ['直营', '代理'], series: [{ name: '完成率', vals: [1, 2] }] },
      },
    ]),
    slide('s2', '附录 A.B', '', ''),
    slide('s3', '', '', '只出现在备注里的关键词'),
    slide('s4', '', '不必要的'),
    slide('s5', '预算附表', '', ''),
  ],
}

// ---- 1. 空查询与边界 ---------------------------------------------------
{
  eq('空 deck 空查询', filterSlideIndicesByText({ ...deck, slides: [] }, ''), [])
  eq('空查询返回全部下标', filterSlideIndicesByText(deck, ''), [0, 1, 2, 3, 4, 5])
  eq('纯空白返回全部下标', filterSlideIndicesByText(deck, ' \t\n '), [0, 1, 2, 3, 4, 5])
  eq('首尾空白裁掉后命中', filterSlideIndicesByText(deck, '  现金流  '), [0])
  eq('无命中返回空', filterSlideIndicesByText(deck, '不存在'), [])
}

// ---- 2. 各文本槽 -------------------------------------------------------
{
  eq('页标题命中', filterSlideIndicesByText(deck, '预算'), [0, 5])
  eq('正文命中', filterSlideIndicesByText(deck, '现金流'), [0])
  eq('正文英文大小写不敏感', filterSlideIndicesByText(deck, 'budget'), [1])
  eq('正文英文大写命中', filterSlideIndicesByText(deck, 'BUDGET'), [1])
  eq('备注命中', filterSlideIndicesByText(deck, '毛利率'), [0])
  eq('只出现在备注的页也命中', filterSlideIndicesByText(deck, '关键词'), [3])
  eq('形状文字命中', filterSlideIndicesByText(deck, '隐藏彩蛋'), [0])
  eq('表格单元格命中', filterSlideIndicesByText(deck, '销售额'), [1])
  eq('图表标题命中', filterSlideIndicesByText(deck, '渠道对比'), [1])
  eq('图表类目命中', filterSlideIndicesByText(deck, '代理'), [1])
  eq('图表系列名命中', filterSlideIndicesByText(deck, '完成率'), [1])
  eq('演示标题不算页命中', filterSlideIndicesByText(deck, '季度汇报'), [])
  eq('形状名不参与', filterSlideIndicesByText(deck, '形状甲'), [])
  eq('替代文本不参与', filterSlideIndicesByText(deck, '替代词'), [])
}

// ---- 3. 元字符、顺序与引用 ---------------------------------------------
{
  eq('点号按字面', filterSlideIndicesByText(deck, 'A.B'), [2])
  eq('星号没有模式含义', filterSlideIndicesByText(deck, '*'), [])
  eq('方括号按字面', filterSlideIndicesByText(deck, '[A]'), [])
  eq('方括号命中字面', filterSlideIndicesByText(deck, '[地区]'), [])
  eq('同页多个槽只算一次', filterSlideIndicesByText(deck, '预算'), [0, 5])
  eq('命中下标升序', filterSlideIndicesByText(deck, '预'), [0, 5])
  const before = JSON.stringify(deck)
  filterSlideIndicesByText(deck, '预算')
  eq('不修改 deck', JSON.stringify(deck), before)
  const a = filterSlideIndicesByText(deck, '')
  a.push(99)
  eq('返回数组可安全 push', filterSlideIndicesByText(deck, ''), [0, 1, 2, 3, 4, 5])
  check('每次返回新数组', filterSlideIndicesByText(deck, '') !== filterSlideIndicesByText(deck, ''))
  const frozen = Object.freeze({ ...deck, slides: Object.freeze(deck.slides.map((s) => Object.freeze({ ...s }))) })
  eq('只读 deck 可用', filterSlideIndicesByText(frozen, '现金流'), [0])
}

// ---- 4. 接线：PptEditor -------------------------------------------------
{
  const src = read('../src/components/PptEditor.tsx')
  check('引入页内文字筛选', /import \{ filterSlideIndicesByText \} from '\.\.\/lib\/slide-text-filter'/.test(src))
  check('查询状态', /const \[thumbQuery, setThumbQuery\] = useState\(''\)/.test(src))
  check('筛选标志', /const thumbFiltering = thumbQuery\.trim\(\)\.length > 0/.test(src))
  check('命中集合 memo 传 deck', /const thumbMatches = useMemo\([\s\S]{0,100}new Set\(filterSlideIndicesByText\(deck, thumbQuery\)\)[\s\S]{0,80}\[deck, thumbQuery\]/.test(src))
  check('placeholder 说明页内文字', /placeholder="筛选页内文字"/.test(src))
  check('aria 说明页内文字', /aria-label="筛选页内文字"/.test(src))
  check('清空入口文案', /title="清空页内文字筛选"/.test(src))
  check('无匹配空态', /没有匹配的页内文字/.test(src))
  check('仍按原下标渲染', /\{deck\.slides\.map\(\(s, i\)/.test(src))
  check('未命中只加隐藏类', /thumbFiltering && !thumbMatches\.has\(i\) \? ' ppt-thumb-hidden' : ''/.test(src))
  check('右键仍用原下标', /setThumbCtx\(\{ x: e\.clientX, y: e\.clientY, index: i \}\)/.test(src))
  check('拖拽仍用原下标', /moveSlideToIndex\(from, i\)/.test(src) && /dragFromRef\.current = i/.test(src))
  check('当前页仍用原下标', /i === cur \? ' ppt-thumb-active' : ''/.test(src))
  check('滚动 effect 仍按 data-slide-index', /data-slide-index=\{i\}/.test(src) && /querySelector<HTMLElement>\(`\[data-slide-index="\$\{cur\}"\]`\)/.test(src))
}

console.log(`\nImpress 页内文字筛选：${ok.length}/${ok.length + bad.length} 通过`)
if (bad.length) {
  console.log('\n失败：')
  for (const b of bad) console.log(' - ' + b)
  process.exitCode = 1
}
