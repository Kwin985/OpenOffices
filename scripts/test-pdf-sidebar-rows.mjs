// v0.280 PDF 侧栏行缓存断言：缩略图/页列表只在数据变化时重建，换页只改 active class。
//
// 旧 JSX 每次父组件重渲染都 Array.from(numPages).map 出新行，行里的
// className 又依赖 curPage；2300 页文档每跨一页就重造整侧栏。新接线把两侧行数组
// 收进 useMemo，curPage 不进依赖，改由 effect 只动旧/新两枚 class。

import fs from 'node:fs'

const ok = []
const bad = []
const check = (name, cond, extra = '') => (cond ? ok : bad).push(name + (extra ? ` — ${extra}` : ''))
const read = (p) => fs.readFileSync(new URL(p, import.meta.url), 'utf8')

const ui = read('../src/components/PdfViewer.tsx')

check('默认页尺寸是稳定常量', /const DEFAULT_PAGE_SIZE = \{ w: 595, h: 842 \}/.test(ui))
check('页列表有独立 ref', /const pagesRef = useRef<HTMLDivElement>\(null\)/.test(ui))
check('页列表容器接 ref', /<div className="pdf-pages-list" ref=\{pagesRef\}>/.test(ui))
check('缩略图行数组收进 useMemo', /const thumbRows = useMemo\(/.test(ui))
check('缩略图只在缩略图栏打开时建行',
  /if \(!sideOpen \|\| sideTab !== 'thumbs'\) return \[\]/.test(ui))
check('缩略图行依赖侧栏状态/页数/尺寸/跳页，不含 curPage',
  /\[sideOpen, sideTab, numPages, sizes, est, gotoPage\]/.test(ui))
check('页列表行数组收进 useMemo', /const pageRows = useMemo\(/.test(ui))
check('页列表只在页面栏打开时建行',
  /if \(!sideOpen \|\| sideTab !== 'pages'\) return \[\]/.test(ui))
check('页列表行依赖侧栏状态/选中集/页标签/跳页/切换，不含 curPage',
  /\[sideOpen, sideTab, numPages, sizes, est, pageSel, pageLabels, gotoPage, togglePage\]/.test(ui))
check('缩略图建行时读 curPageRef 带出当前页',
  /className=\{`pdf-thumb\$\{n === curPageRef\.current \? ' active' : ''\}`\}/.test(ui))
check('页列表建行时读 curPageRef 与 pageSel',
  /className=\{`pdf-page-row\$\{n === curPageRef\.current \? ' active' : ''\}\$\{pageSel\.has\(n\) \? ' sel' : ''\}`\}/.test(ui))
check('页列表行有 data-page-row 供 effect 定位', /data-page-row=\{n\}/.test(ui))
check('行 className 不再直接依赖 curPage',
  !/className=\{`pdf-thumb\$\{n === curPage \?/.test(ui) &&
  !/className=\{`pdf-page-row\$\{n === curPage \?/.test(ui))
check('缩略图容器渲染缓存行', /\{thumbRows\}/.test(ui))
check('页列表容器渲染缓存行', /\{pageRows\}/.test(ui))
check('active effect 先清旧高亮',
  /querySelectorAll\('\.pdf-thumb\.active, \.pdf-page-row\.active'\)\.forEach\(\(el\) => el\.classList\.remove\('active'\)\)/.test(ui))
check('active effect 再给当前页加高亮',
  /target\?\.classList\.add\('active'\)/.test(ui) &&
  /\[data-thumb="\$\{curPage\}"\]/.test(ui) &&
  /\[data-page-row="\$\{curPage\}"\]/.test(ui))
check('active effect 跟随换页/侧栏开关/页数',
  /\[curPage, sideOpen, sideTab, doc\?\.numPages\]/.test(ui))
check('gotoPage 是稳定 useCallback', /const gotoPage = useCallback\(\(n: number\) => \{/.test(ui))
check('togglePage 是稳定 useCallback', /const togglePage = useCallback\(\(n: number\) => \{/.test(ui))
check('gotoPage 读 docRef 而不是闭包里的 doc', /docRef\.current\?\.numPages \?\? 1/.test(ui))

console.log(`通过 ${ok.length} 项` + (bad.length ? `，**失败 ${bad.length} 项**` : '，失败 0 项'))
for (const b of bad) console.log(`FAIL ${b}`)
if (bad.length) process.exitCode = 1
