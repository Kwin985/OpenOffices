// v0.265 PDF 翻页键断言（PageUp/PageDown 滚一屏，Home/End 到文档顶/底）。
//
// PDF 是连续多页视图，PageDown 直接跳「下一页」在放大阅读时会把当前页下半截跳过；
// 而 `.pdf-scroll` 是嵌套滚动容器，焦点不在它身上时浏览器默认的 PageDown 根本不滚它。
// 本轮按阅读器口径接管：PageDown/PageUp 滚一屏的 90%，Home/End 到文档顶/底。
//
// 跑法：npx vite-node scripts/test-pdf-page-scroll.mjs

import fs from 'node:fs'
import { PAGE_SCROLL_RATIO, pageScrollTarget } from '../src/lib/pdf-scroll.ts'

const ok = []
const bad = []
const check = (name, cond, extra = '') => (cond ? ok : bad).push(name + (extra ? ` — ${extra}` : ''))
const eq = (name, got, want) => check(name, got === want, `得到 ${JSON.stringify(got)} / 期望 ${JSON.stringify(want)}`)
const read = (p) => fs.readFileSync(new URL(p, import.meta.url), 'utf8')

// ---- 1. 纯函数：一屏滚动 ------------------------------------------------
{
  eq('一屏比例 0.9', PAGE_SCROLL_RATIO, 0.9)
  eq('PageDown 从顶部滚一屏（留 10% 重叠）', pageScrollTarget('PageDown', 0, 800, 3000), 720)
  eq('PageUp 从 720 回顶部', pageScrollTarget('PageUp', 720, 800, 3000), 0)
  eq('PageDown 不越过文档底', pageScrollTarget('PageDown', 2000, 800, 3000), 2200)
  eq('PageDown 已在底部给 null', pageScrollTarget('PageDown', 2200, 800, 3000), null)
  eq('PageUp 已在顶部给 null', pageScrollTarget('PageUp', 0, 800, 3000), null)
  eq('Home 从中间回顶', pageScrollTarget('Home', 1500, 800, 3000), 0)
  eq('Home 已在顶部给 null', pageScrollTarget('Home', 0, 800, 3000), null)
  eq('End 从顶部到底', pageScrollTarget('End', 0, 800, 3000), 2200)
  eq('End 已在底部给 null', pageScrollTarget('End', 2200, 800, 3000), null)
  eq('结果四舍五入到整像素', pageScrollTarget('PageDown', 0, 801, 3000), 721)
  eq('分数 scrollTop 也能算', pageScrollTarget('PageDown', 10.4, 800, 3000), 730)
  eq('未知键给 null', pageScrollTarget('ArrowDown', 100, 800, 3000), null)
}

// ---- 2. 退化尺寸与边界 --------------------------------------------------
{
  eq('文档比视口矮：PageDown 不滚', pageScrollTarget('PageDown', 0, 800, 500), null)
  eq('文档正好一屏：End 不滚', pageScrollTarget('End', 0, 800, 800), null)
  eq('文档正好一屏：Home 不滚', pageScrollTarget('Home', 0, 800, 800), null)
  eq('视口为 0 给 null', pageScrollTarget('PageDown', 0, 0, 3000), null)
  eq('总高为 0 给 null', pageScrollTarget('End', 0, 800, 0), null)
  eq('NaN scrollTop 给 null', pageScrollTarget('PageDown', Number.NaN, 800, 3000), null)
  eq('NaN 视口给 null', pageScrollTarget('PageDown', 0, Number.NaN, 3000), null)
  eq('NaN 总高给 null', pageScrollTarget('End', 0, 800, Number.NaN), null)
  eq('负 scrollTop 归一后 Home 不滚', pageScrollTarget('Home', -50, 800, 3000), null)
}

// ---- 3. 接线：PdfViewer 的键盘分支 --------------------------------------
{
  const src = read('../src/components/PdfViewer.tsx')
  check('引入 pageScrollTarget、页顶二分与可见段二分', /import \{ pageScrollTarget, pageAtViewportTop, visiblePageRange \} from '\.\.\/lib\/pdf-scroll'/.test(src))
  check('用滚动容器的真实尺寸算目标',
    /pageScrollTarget\(e\.key, host\.scrollTop, host\.clientHeight, host\.scrollHeight\)/.test(src))
  check('只认无修饰键（Ctrl+PageUp/PageDown 留给外壳）',
    /if \(!e\.ctrlKey && !e\.metaKey && !e\.altKey && !e\.shiftKey\)/.test(src))
  check('输入控件让位', /tag !== 'input' && tag !== 'textarea' && tag !== 'select' && el\?\.isContentEditable !== true/.test(src))
  check('真的有目标才 preventDefault', /if \(target !== null\) \{\s*\n\s*e\.preventDefault\(\)/.test(src))
  check('滚动落到 .pdf-scroll 容器', /host!\.scrollTo\(\{ top: target \}\)/.test(src))
  check('hint 写明翻页键', /PageUp\/PageDown 翻页 · Home\/End 首末/.test(src))
}

console.log(`通过 ${ok.length} 项` + (bad.length ? `，**失败 ${bad.length} 项**` : '，失败 0 项'))
for (const b of bad) console.log(`FAIL ${b}`)
if (bad.length) process.exitCode = 1
