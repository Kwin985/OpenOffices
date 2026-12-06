// v0.304 守卫：Impress 当前页缩略图自动滚入视野。
//
// 纯函数只在当前页离开可视区时返回新的 scrollTop；完全可见返回 null，不抢用户手滚。
// 侧栏多出吸顶筛选条，topInset 必须参与可视区上沿计算，否则第一枚缩略图会被盖住。

import fs from 'node:fs'
import { thumbScrollTop } from '../src/lib/thumb-scroll.ts'

const ok = []
const bad = []
const check = (name, cond, extra = '') => (cond ? ok : bad).push(name + (extra ? ` — ${extra}` : ''))
const eq = (name, got, want) => check(name, JSON.stringify(got) === JSON.stringify(want), `得到 ${JSON.stringify(got)} / 期望 ${JSON.stringify(want)}`)
const read = (p) => fs.readFileSync(new URL(p, import.meta.url), 'utf8')

const base = { top: 100, height: 50, scrollTop: 0, viewport: 300 }

// ---- 1. 不滚的边界 -----------------------------------------------------
{
  eq('零高度不滚', thumbScrollTop({ ...base, height: 0 }), null)
  eq('零视口不滚', thumbScrollTop({ ...base, viewport: 0 }), null)
  eq('完全可见不滚', thumbScrollTop(base), null)
  eq('上沿正好在可视顶不滚', thumbScrollTop({ ...base, top: 0 }), null)
  eq('下沿正好在可视底不滚', thumbScrollTop({ ...base, top: 250, height: 50 }), null)
  eq('少一像素在可视内不滚', thumbScrollTop({ ...base, top: 249, height: 50 }), null)
  eq('带筛选条且完全可见不滚', thumbScrollTop({ ...base, top: 160, topInset: 40, margin: 8 }), null)
}

// ---- 2. 上方越界 -------------------------------------------------------
{
  eq('上沿越过顶边', thumbScrollTop({ ...base, top: -10 }), 0)
  eq('滚动位置大于上沿时回到上沿', thumbScrollTop({ ...base, top: 80, scrollTop: 100, topInset: 40 }), 40)
  eq('上沿加余量', thumbScrollTop({ ...base, top: 5, margin: 8 }), 0)
  eq('上沿正好等于余量不滚', thumbScrollTop({ ...base, top: 8, margin: 8 }), null)
  eq('顶部越界夹到 0', thumbScrollTop({ ...base, top: 20, scrollTop: 100, topInset: 40, margin: 8 }), 0)
}

// ---- 3. 下方越界 -------------------------------------------------------
{
  eq('下沿越过底边', thumbScrollTop({ ...base, top: 280, height: 60 }), 40)
  eq('下沿越界带余量', thumbScrollTop({ ...base, top: 280, height: 60, margin: 8 }), 48)
  eq('下沿少一像素越界', thumbScrollTop({ ...base, top: 300, height: 60 }), 60)
  eq('滚动位置已靠下', thumbScrollTop({ ...base, top: 400, height: 60, scrollTop: 100, topInset: 40, margin: 8 }), 168)
  eq('超高缩略图滚到底', thumbScrollTop({ ...base, top: 500, height: 400 }), 600)
}

// ---- 4. 筛选条与余量 ---------------------------------------------------
{
  eq('筛选条压住上沿', thumbScrollTop({ ...base, top: 120, scrollTop: 100, topInset: 40 }), 80)
  eq('筛选条+余量', thumbScrollTop({ ...base, top: 120, scrollTop: 100, topInset: 40, margin: 8 }), 72)
  eq('负余量按 0 处理', thumbScrollTop({ ...base, top: 5, margin: -10 }), null)
  eq('负 topInset 按 0 处理', thumbScrollTop({ ...base, top: -5, topInset: -40 }), 0)
  eq('筛选条高过视口也不返回负', thumbScrollTop({ ...base, top: 10, topInset: 400 }), 0)
}

// ---- 5. 返回值与纯函数 -------------------------------------------------
{
  const m = { ...base, top: 280, height: 60 }
  const before = JSON.stringify(m)
  const out = thumbScrollTop(m)
  check('越界返回数字', typeof out === 'number')
  eq('不修改输入', JSON.stringify(m), before)
  eq('同一输入同一结果', thumbScrollTop(m), out)
  eq('undefined 余量按默认', thumbScrollTop({ ...base, top: 280, height: 60, margin: undefined }), 40)
}

// ---- 6. 接线：PptEditor -------------------------------------------------
{
  const src = read('../src/components/PptEditor.tsx')
  check('引入滚动纯函数', /import \{ thumbScrollTop \} from '\.\.\/lib\/thumb-scroll'/.test(src))
  check('缩略图带 data-slide-index', /data-slide-index=\{i\}/.test(src))
  check('当前页滚动 effect 存在', /useEffect\(\(\) => \{[\s\S]{0,600}sidebarRef\.current[\s\S]{0,600}thumbScrollTop/.test(src))
  check('筛选隐藏当前页时不滚', /if \(thumbFiltering && !thumbMatches\.has\(cur\)\) return/.test(src))
  check('按当前页下标找缩略图', /querySelector<HTMLElement>\(`\[data-slide-index="\$\{cur\}"\]`\)/.test(src))
  check('读筛选条高度', /querySelector<HTMLElement>\('\.ppt-thumb-filter'\)/.test(src) && /getBoundingClientRect\(\)\.height/.test(src))
  check('几何从相对侧栏换算', /er\.top - sr\.top \+ sidebar\.scrollTop/.test(src))
  check('传 viewport / topInset / margin', /viewport: sidebar\.clientHeight/.test(src) && /topInset:/.test(src) && /margin: 8/.test(src))
  check('只在位置真变时写 scrollTop', /Math\.abs\(next - sidebar\.scrollTop\) > 1/.test(src))
  check('依赖 cur/筛选/命中集合', /\[cur, thumbFiltering, thumbMatches\]/.test(src))
  check('筛选仍用原下标', /thumbMatches\.has\(i\)/.test(src) && /moveSlideToIndex\(from, i\)/.test(src))
}

console.log(`\nImpress 当前页滚动：${ok.length}/${ok.length + bad.length} 通过`)
if (bad.length) {
  console.log('\n失败：')
  for (const b of bad) console.log(' - ' + b)
  process.exitCode = 1
}
