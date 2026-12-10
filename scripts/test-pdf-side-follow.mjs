// v0.307 守卫：PDF 侧栏当前页跟随，缩略图与页列表都只滚自己的容器。
//
// 旧实现只跟缩略图，而且用 scrollIntoView——它会连带滚动外层页面。新实现复用
// thumbScrollTop 的几何判定：完全可见不动、越界才写侧栏自己的 scrollTop。

import fs from 'node:fs'
import { thumbScrollTop } from '../src/lib/thumb-scroll.ts'

const ok = []
const bad = []
const check = (name, cond, extra = '') => (cond ? ok : bad).push(name + (extra ? ` — ${extra}` : ''))
const eq = (name, got, want) => check(name, JSON.stringify(got) === JSON.stringify(want), `得到 ${JSON.stringify(got)} / 期望 ${JSON.stringify(want)}`)
const read = (p) => fs.readFileSync(new URL(p, import.meta.url), 'utf8')

const ui = read('../src/components/PdfViewer.tsx')
const css = read('../src/components/PdfViewer.css')

// ---- 1. 几何口径（PDF 用的是同一枚纯函数） ------------------------------
{
  const visible = { top: 120, height: 80, scrollTop: 100, viewport: 400, margin: 8 }
  eq('当前行完全可见不滚', thumbScrollTop(visible), null)
  eq('上沿越界回到上沿前余量', thumbScrollTop({ ...visible, top: 104 }), 96)
  eq('下沿越界滚到下沿加余量', thumbScrollTop({ ...visible, top: 440, height: 80 }), 128)
  eq('零高度不滚', thumbScrollTop({ ...visible, height: 0 }), null)
  eq('零视口不滚', thumbScrollTop({ ...visible, viewport: 0 }), null)
  eq('侧栏已滚过时按内容坐标算', thumbScrollTop({ top: 150, height: 20, scrollTop: 100, viewport: 200, margin: 8 }), null)
  eq('内容坐标上沿越界', thumbScrollTop({ top: 90, height: 20, scrollTop: 100, viewport: 200, margin: 8 }), 82)
  eq('顶部夹到 0', thumbScrollTop({ top: 3, height: 20, scrollTop: 50, viewport: 200, margin: 8 }), 0)
}

// ---- 2. 帮助函数与 effect ---------------------------------------------
{
  check('引入 thumbScrollTop', /import \{ thumbScrollTop \} from '\.\.\/lib\/thumb-scroll'/.test(ui))
  check('页列表行有定位帮助函数', /const pageRowEl = \(n: number\) =>\s*pagesRef\.current\?\.querySelector<HTMLElement>\(`\[data-page-row="\$\{n\}"\]`\) \?\? null/.test(ui))
  check('缩略图帮助函数仍在', /const thumbEl = \(n: number\) =>\s*thumbsRef\.current\?\.querySelector<HTMLElement>\(`\[data-thumb="\$\{n\}"\]`\) \?\? null/.test(ui))
  check('effect 同时覆盖缩略图与页列表', /if \(!sideOpen \|\| \(sideTab !== 'thumbs' && sideTab !== 'pages'\)\) return/.test(ui))
  check('缩略图用 thumbsRef', /const host = sideTab === 'thumbs' \? thumbsRef\.current : pagesRef\.current/.test(ui))
  check('页列表用 pageRowEl', /const el = sideTab === 'thumbs' \? thumbEl\(curPage\) : pageRowEl\(curPage\)/.test(ui))
  check('按容器与行矩形换算内容坐标', /top: er\.top - hr\.top \+ host\.scrollTop/.test(ui))
  check('高度取行矩形', /height: er\.height/.test(ui))
  check('视口取容器 clientHeight', /viewport: host\.clientHeight/.test(ui))
  check('上下余量 8', /margin: 8/.test(ui))
  check('只写容器 scrollTop', /host\.scrollTop = next/.test(ui))
  check('完全可见或差值不超过 1 不动', /next !== null && Math\.abs\(next - host\.scrollTop\) > 1/.test(ui))
  check('侧栏跟随不再用 scrollIntoView', !/thumbEl\(curPage\)\?\.scrollIntoView|pageRowEl\(curPage\)\?\.scrollIntoView/.test(ui))
  check('effect 跟随换页/侧栏/页签/文档', /\[curPage, sideOpen, sideTab, doc\]/.test(ui))
  check('滚动只写 host.scrollTop，不写 curPage', /if \(next !== null && Math\.abs\(next - host\.scrollTop\) > 1\) host\.scrollTop = next/.test(ui))
}

// ---- 3. 高亮与两侧容器 ------------------------------------------------
{
  check('active effect 仍同时覆盖两侧', /sideTab !== 'thumbs' && sideTab !== 'pages'/.test(ui) && /querySelectorAll\('\.pdf-thumb\.active, \.pdf-page-row\.active'\)/.test(ui))
  check('缩略图行仍有 data-thumb', /data-thumb=\{n\}/.test(ui))
  check('页列表行仍有 data-page-row', /data-page-row=\{n\}/.test(ui))
  check('缩略图容器可滚动', /\.pdf-thumbs \{[^}]*overflow-y: auto/.test(css))
  check('页列表容器可滚动', /\.pdf-pages-list \{[^}]*overflow-y: auto/.test(css))
  check('页列表外层仍纵向布局', /\.pdf-pages \{[^}]*display: flex[^}]*flex-direction: column/.test(css))
  check('缩略图与页列表都保留 flex:1', /\.pdf-thumbs \{[^}]*flex: 1/.test(css) && /\.pdf-pages-list \{[^}]*flex: 1/.test(css))
}

console.log(`\nPDF 侧栏当前页跟随：${ok.length}/${ok.length + bad.length} 通过`)
if (bad.length) {
  console.log('\n失败：')
  for (const b of bad) console.log(' - ' + b)
  process.exitCode = 1
}
