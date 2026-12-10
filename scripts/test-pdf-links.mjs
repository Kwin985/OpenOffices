// v0.309 守卫：PDF /Link 注解 → 可点击热区（外链 + 内页跳转）。
//
// 借鉴 Weavon embedded PDF engine 把链接当一等输出的做法；查看侧只读、不写回。
// 安全边界：URL 只放行 http/https/mailto/tel，javascript/data/file 等一律丢弃。

import fs from 'node:fs'
import { pdfLinkTargetLabel, resolvePdfDestPage, sanitizePdfLinkUrl } from '../src/lib/pdf-links.ts'

const ok = []
const bad = []
const check = (name, cond, extra = '') => (cond ? ok : bad).push(name + (extra ? ` — ${extra}` : ''))
const eq = (name, got, want) => check(name, JSON.stringify(got) === JSON.stringify(want), `得到 ${JSON.stringify(got)} / 期望 ${JSON.stringify(want)}`)
const read = (p) => fs.readFileSync(new URL(p, import.meta.url), 'utf8')

const ui = read('../src/components/PdfViewer.tsx')
const css = read('../src/components/PdfViewer.css')

// ---- 1. URL 协议白名单 -------------------------------------------------
{
  eq('https 放行', sanitizePdfLinkUrl('https://example.com/a?b=1#c'), 'https://example.com/a?b=1#c')
  eq('http 放行', sanitizePdfLinkUrl('http://example.com'), 'http://example.com')
  eq('大写协议放行', sanitizePdfLinkUrl('HTTPS://Example.com'), 'HTTPS://Example.com')
  eq('mailto 放行', sanitizePdfLinkUrl('mailto:someone@example.com'), 'mailto:someone@example.com')
  eq('tel 放行', sanitizePdfLinkUrl('tel:+8613800138000'), 'tel:+8613800138000')
  eq('首尾空白去掉', sanitizePdfLinkUrl('  https://example.com  '), 'https://example.com')
  eq('javascript 拒绝', sanitizePdfLinkUrl('javascript:alert(1)'), undefined)
  eq('JAVASCRIPT 拒绝', sanitizePdfLinkUrl('JavaScript:alert(1)'), undefined)
  eq('data 拒绝', sanitizePdfLinkUrl('data:text/html;base64,PHNjcmlwdD4='), undefined)
  eq('file 拒绝', sanitizePdfLinkUrl('file:///C:/Windows/win.ini'), undefined)
  eq('vbscript 拒绝', sanitizePdfLinkUrl('vbscript:msgbox(1)'), undefined)
  eq('ftp 拒绝', sanitizePdfLinkUrl('ftp://example.com/a.pdf'), undefined)
  eq('相对路径拒绝', sanitizePdfLinkUrl('example.com/a'), undefined)
  eq('协议相对拒绝', sanitizePdfLinkUrl('//example.com'), undefined)
  eq('空协议拒绝', sanitizePdfLinkUrl('https:'), undefined)
  eq('无主机 http 拒绝', sanitizePdfLinkUrl('http://'), undefined)
  eq('空串拒绝', sanitizePdfLinkUrl(''), undefined)
  eq('空白拒绝', sanitizePdfLinkUrl('   '), undefined)
  eq('null 拒绝', sanitizePdfLinkUrl(null), undefined)
  eq('undefined 拒绝', sanitizePdfLinkUrl(undefined), undefined)
  eq('数字拒绝', sanitizePdfLinkUrl(123), undefined)
  eq('对象拒绝', sanitizePdfLinkUrl({ url: 'https://example.com' }), undefined)
  eq('控制字符拒绝', sanitizePdfLinkUrl('java\nscript:alert(1)'), undefined)
  eq('制表符拒绝', sanitizePdfLinkUrl('https://exa\tmple.com'), undefined)
}

// ---- 2. /Dest → 1-based 页号 -------------------------------------------
{
  const ref = { num: 7, gen: 0 }
  let destArg
  let indexArg
  const doc = {
    numPages: 12,
    async getDestination(name) {
      destArg = name
      return [ref, { name: 'Fit' }]
    },
    async getPageIndex(r) {
      indexArg = r
      return 4
    },
  }
  eq('字符串 Dest 得页号', await resolvePdfDestPage(doc, 'chapter-1'), 5)
  eq('getDestination 收到名字', destArg, 'chapter-1')
  eq('getPageIndex 收到页引用', indexArg, ref)
}

{
  const ref = { num: 2, gen: 0 }
  let called = false
  const doc = {
    numPages: 3,
    async getDestination() {
      called = true
      return []
    },
    async getPageIndex(r) {
      return r === ref ? 1 : -1
    },
  }
  eq('数组 Dest 直接解析', await resolvePdfDestPage(doc, [ref]), 2)
  eq('数组 Dest 不查名字', called, false)
}

{
  const never = {
    numPages: 3,
    async getDestination() {
      throw new Error('不该查')
    },
    async getPageIndex() {
      throw new Error('不该查')
    },
  }
  eq('空 Dest 不解析', await resolvePdfDestPage(never, ''), undefined)
  eq('null Dest 不解析', await resolvePdfDestPage(never, null), undefined)
  eq('undefined Dest 不解析', await resolvePdfDestPage(never, undefined), undefined)
  eq('空数组不解析', await resolvePdfDestPage(never, []), undefined)
  eq('非数组不解析', await resolvePdfDestPage(never, { name: 'Fit' }), undefined)
  eq('首项 null 不解析', await resolvePdfDestPage(never, [null]), undefined)
  eq('首项字符串不解析', await resolvePdfDestPage(never, ['page-1']), undefined)
  eq('首项数字不猜页号', await resolvePdfDestPage(never, [3]), undefined)
}

{
  const badDest = {
    numPages: 3,
    async getDestination() {
      throw new Error('坏名字')
    },
    async getPageIndex() {
      return 0
    },
  }
  eq('坏 Dest 名字返回 undefined', await resolvePdfDestPage(badDest, 'missing'), undefined)
}

{
  const badIndex = {
    numPages: 3,
    async getDestination() {
      return []
    },
    async getPageIndex() {
      throw new Error('坏引用')
    },
  }
  eq('坏页引用返回 undefined', await resolvePdfDestPage(badIndex, [{ num: 99 }]), undefined)
}

// ---- 3. 属性页链接清单的显示目标 --------------------------------------
{
  const labels = ['i', 'ii', 'iii', 'A-1', 'A-2']
  eq('安全外链原样显示', pdfLinkTargetLabel({ url: 'https://example.com/a' }, labels), 'https://example.com/a')
  eq('不安全外链不显示', pdfLinkTargetLabel({ url: 'javascript:alert(1)' }, labels), '')
  eq('不安全外链退回页内目标', pdfLinkTargetLabel({ url: 'javascript:alert(1)', targetPage: 4 }, labels), 'p.4 · A-1')
  eq('页内目标带 PageLabels', pdfLinkTargetLabel({ targetPage: 4 }, labels), 'p.4 · A-1')
  eq('无 PageLabels 用物理页', pdfLinkTargetLabel({ targetPage: 4 }, null), 'p.4')
  eq('小数页向下取整', pdfLinkTargetLabel({ targetPage: 4.9 }, labels), 'p.4 · A-1')
  eq('第 0 页不显示', pdfLinkTargetLabel({ targetPage: 0 }, labels), '')
  eq('NaN 页不显示', pdfLinkTargetLabel({ targetPage: Number.NaN }, labels), '')
  eq('空链接不显示', pdfLinkTargetLabel({}, labels), '')
  eq('外链优先于页内目标', pdfLinkTargetLabel({ url: 'https://example.com', targetPage: 4 }, labels), 'https://example.com')
}

// ---- 4. UI 接线：读侧 --------------------------------------------------
{
  check('引入链接纯函数', /from '\.\.\/lib\/pdf-links'/.test(ui))
  check('引入 opener', /import \{ openUrl \} from '@tauri-apps\/plugin-opener'/.test(ui))
  check('链接状态独立于标注', /const \[links, setLinks\] = useState<PdfLink\[\]>\(\[\]\)/.test(ui))
  check('链接类型含 url 与 targetPage', /interface PdfLink \{[\s\S]{0,220}url\?: string[\s\S]{0,80}targetPage\?: number/.test(ui))
  check('NO_LINKS 共用空数组', /const NO_LINKS: PdfLink\[\] = \[\]/.test(ui))
  check('linksByPage 按页分组', /const linksByPage = useMemo\(\(\) => groupByPage\(links\), \[links\]\)/.test(ui))
  check('换文档先清链接', /useEffect\(\(\) => \{\s*setLinks\(\[\]\)[\s\S]{0,120}readAnnos\(doc\)/.test(ui))
  check('readAnnos 顺路收链接', /const linkOut: PdfLink\[\] = \[\]/.test(ui))
  check('整本只扫一次注解', (ui.match(/\.getAnnotations\(/g) ?? []).length === 1)
  check('有 Link 分支', /if \(a\.subtype === 'Link'\) \{/.test(ui))
  check('隐藏链接跳过', /if \(a\.subtype === 'Link'\) \{\s*if \(a\.hidden === true\) continue/.test(ui))
  check('URL 先过协议白名单', /const url = sanitizePdfLinkUrl\(a\.url \?\? a\.unsafeUrl\)/.test(ui))
  check('有安全 URL 不再解析 Dest', /const targetPage = url \? undefined : await resolvePdfDestPage\(d, a\.dest\)/.test(ui))
  check('链接只进 linkOut', /linkOut\.push\(\{ id: nid\(\), page: n, rects: \[r\], url, targetPage \}\)/.test(ui))
  const linkBranch = ui.slice(ui.indexOf("if (a.subtype === 'Link')"), ui.indexOf("if (a.subtype === 'Highlight')"))
  check('链接分支不落标注', linkBranch.length > 0 && !/out\.push/.test(linkBranch))
  check('链接没有 kind 字段', !/kind: 'link'/.test(ui))
  check('读完成落链接账', /setLinks\(linkOut\)/.test(ui))
  check('链接不混入标注写回', !/links[\s\S]{0,40}writeAnnosTo/.test(ui))
}

// ---- 4b. UI 接线：属性页本页链接清单 ---------------------------------
{
  check('本页链接复用按页分组（不再全量 filter）', /const infoLinks = useMemo\(\(\) => linksByPage\.get\(curPage\) \?\? NO_LINKS, \[linksByPage, curPage\]\)/.test(ui))
  check('属性页显示本页链接', /本页链接\{infoLinks\.length \? ` \$\{infoLinks\.length\}` : ''\}/.test(ui))
  check('链接目标走 PageLabels 纯函数', /pdfLinkTargetLabel\(l, pageLabels\)/.test(ui))
  check('链接行有外部/页内类型', /l\.url \? '外部' : '页内'/.test(ui))
  check('链接行点击统一入口', /onClick=\{\(\) => void openPdfLink\(l\)\}/.test(ui))
  check('本页无链接空态', /本页没有链接/.test(ui))
  check('链接清单提示白名单与 PageLabels', /外链已过 http\/https\/mailto\/tel 白名单/.test(ui))
  check('链接清单不新增侧栏标签', !/sideTab === 'links'/.test(ui))
}

// ---- 4c. UI 接线：清单与页面热区联动 ---------------------------------
{
  check('链接高亮状态', /const \[hotLink, setHotLink\] = useState<string \| null>\(null\)/.test(ui))
  check('换页换文档复位高亮', /setHotLink\(null\)[\s\S]{0,80}\}, \[curPage, doc\]\)/.test(ui))
  check('清单悬停点亮', /onMouseEnter=\{\(\) => setHotLink\(l\.id\)\}/.test(ui))
  check('清单移出只清自己', /onMouseLeave=\{\(\) => setHotLink\(\(cur\) => \(cur === l\.id \? null : cur\)\)\}/.test(ui))
  check('清单聚焦点亮', /onFocus=\{\(\) => setHotLink\(l\.id\)\}/.test(ui))
  check('清单失焦只清自己', /onBlur=\{\(\) => setHotLink\(\(cur\) => \(cur === l\.id \? null : cur\)\)\}/.test(ui))
  check('清单行显示高亮态', /className=\{`pdf-info-link\$\{hotLink === l\.id \? ' hot' : ''\}`\}/.test(ui))
  check('页面热区接高亮态', /className=\{`pdf-link\$\{hotLink === l\.id \? ' hot' : ''\}`\}/.test(ui))
  check('链接读取待定态', /const linksPending = doc !== null && annosRead !== doc/.test(ui))
  check('扫描中不误报空', /annosScanning \? '链接读取中…' : '链接尚未读全'/.test(ui))
  check('链接行有可读类型', ui.includes("aria-label={`${l.url ? '外部链接' : '页内链接'}：${target}`}"))
  check('清单提示悬停联动', /悬停或聚焦清单行会点亮页面热区/.test(ui))
}

// ---- 4. UI 接线：点击与叠加层 -----------------------------------------
{
  check('链接点击入口', /const openPdfLink = async \(l: PdfLink\) => \{/.test(ui))
  check('外链走系统 opener', /await openUrl\(l\.url\)/.test(ui))
  check('外链失败进状态栏', /setStatus\(failStatus\(e, '打开链接失败'\)\)/.test(ui))
  check('内部链接跳页', /if \(l\.targetPage\) gotoPage\(l\.targetPage\)/.test(ui))
  check('每页取链接', /const pageLinks = linksByPage\.get\(n\) \?\? NO_LINKS/.test(ui))
  check('有链接也开叠加层', /\) \|\| pageLinks\.length > 0/.test(ui))
  check('热区按钮类名', /className=\{`pdf-link\$\{hotLink === l\.id \? ' hot' : ''\}`\}/.test(ui))
  check('热区按缩放定位', /left: r\.x \* scale[\s\S]{0,120}top: r\.y \* scale/.test(ui))
  check('热区尺寸有下限', /width: Math\.max\(r\.w \* scale, 2\)[\s\S]{0,80}height: Math\.max\(r\.h \* scale, 2\)/.test(ui))
  check('点击阻止冒泡', /e\.preventDefault\(\)[\s\S]{0,120}e\.stopPropagation\(\)/.test(ui))
  check('点击调统一入口', /void openPdfLink\(l\)/.test(ui))
  check('按钮有可读标题', /title=\{l\.url \? `打开链接：\$\{l\.url\}` : `跳到第 \$\{l\.targetPage\} 页`\}/.test(ui))
}

// ---- 5. CSS 与模式让位 -------------------------------------------------
{
  check('热区绝对定位', /\.pdf-link \{[\s\S]{0,160}position: absolute/.test(css))
  check('热区在标注之上', /\.pdf-link \{[\s\S]{0,80}z-index: 3/.test(css))
  check('热区可点击', /\.pdf-link \{[\s\S]{0,160}cursor: pointer/.test(css))
  check('悬停显形', /\.pdf-link:hover \{[\s\S]{0,160}background: rgba\(44, 102, 212, 0\.12\)/.test(css))
  check('标注模式让位', /\.pdf-page\.anno-mode \.pdf-link[\s\S]{0,120}pointer-events: none/.test(css))
  check('改字模式让位', /\.pdf-page\.textedit-mode \.pdf-link[\s\S]{0,120}pointer-events: none/.test(css))
  check('本页链接面板', /\.pdf-info-links \{/.test(css))
  check('本页链接行', /\.pdf-info-link \{[\s\S]{0,160}display: flex/.test(css))
  check('链接类型胶囊', /\.pdf-link-kind \{[\s\S]{0,160}white-space: nowrap/.test(css))
  check('链接目标省略号', /\.pdf-link-text \{[\s\S]{0,160}text-overflow: ellipsis/.test(css))
  check('热区高亮显形', /\.pdf-link\.hot \{[\s\S]{0,160}background: rgba\(44, 102, 212, 0\.16\)/.test(css))
  check('清单行高亮可聚焦', /\.pdf-info-link\.hot,[\s\S]{0,80}\.pdf-info-link:focus-visible \{[\s\S]{0,160}outline: 1px solid var\(--accent\)/.test(css))
}

console.log(`\nPDF 链接：${ok.length}/${ok.length + bad.length} 通过`)
if (bad.length) {
  console.log('\n失败：')
  for (const b of bad) console.log(' - ' + b)
  process.exitCode = 1
}
