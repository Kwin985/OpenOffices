// v0.352 守卫：Writer 首页另版页眉页脚（UI + docx/ODT 写侧 + 回读）。
//
// 跑法：npx vite-node scripts/test-first-page-hf.mjs

import fs from 'node:fs'
import JSZip from 'jszip'

// odtToHtml 走浏览器 DOMParser；Node 腿用 xmldom 补上，并补 children（与既有 ODT 守卫同法）
const { DOMParser: XMLDOMParser } = await import('@xmldom/xmldom')
const probe = new XMLDOMParser().parseFromString('<r><a/><b/></r>', 'text/xml')
Object.defineProperty(Object.getPrototypeOf(probe.documentElement), 'children', {
  configurable: true,
  get() {
    const out = []
    const ns = this.childNodes
    for (let i = 0; i < (ns?.length ?? 0); i++) if (ns[i].nodeType === 1) out.push(ns[i])
    return out
  },
})
globalThis.DOMParser = XMLDOMParser

const {
  prosemirrorToDocxBytes,
  docxToDocMeta,
} = await import('../src/lib/docx.ts')
const { prosemirrorToOdtBytes, odtToHtml } = await import('../src/lib/odt.ts')
const { docExtensions } = await import('../src/lib/doc-schema.ts')
const { getSchema } = await import('@tiptap/core')
const { DOMParser: PMDOMParser } = await import('@tiptap/pm/model')
const { parseHTML } = await import('linkedom')

const ok = []
const bad = []
const check = (name, cond, extra = '') => (cond ? ok : bad).push(name + (extra ? ` — ${extra}` : ''))
const eq = (name, got, want) => check(name, JSON.stringify(got) === JSON.stringify(want), `得到 ${JSON.stringify(got)} / 期望 ${JSON.stringify(want)}`)

const schema = getSchema(docExtensions())
const PM = PMDOMParser.fromSchema(schema).parse(parseHTML('<html><body><p>首页另版正文</p></body></html>').document.body).toJSON()
const meta = {
  headerText: '默认眉',
  footerText: '默认脚',
  footerPageNumber: true,
  pageNumberFormat: 'cn',
  headerTextFirst: '首页眉',
  footerTextFirst: '首页脚',
}

const zipOf = (bytes) => JSZip.loadAsync(bytes)
const textOf = async (zip, name) => (zip.file(name) ? zip.file(name).async('string') : '')
const refPart = async (zip, docXml, rels, tag, type) => {
  const refs = [...docXml.matchAll(new RegExp(`<w:${tag}Reference\\b[^>]*>`, 'g'))].map((m) => m[0])
  const ref = refs.find((x) => new RegExp(`\\bw:type="${type}"`).test(x))
  const rid = ref?.match(/\br:id="([^"]+)"/)?.[1]
  if (!rid) return ''
  const rel = rels.match(new RegExp(`Id="${rid}"[^>]*Target="([^"]+)"`))?.[1]
  if (!rel) return ''
  return textOf(zip, rel.startsWith('/') ? rel.slice(1) : `word/${rel.replace(/^\.\//, '')}`)
}

// —— docx：titlePg + first 引用 + 回读 ——
const docx = await prosemirrorToDocxBytes(PM, meta)
const dz = await zipOf(docx)
const docXml = await textOf(dz, 'word/document.xml')
const rels = await textOf(dz, 'word/_rels/document.xml.rels')
check('docx 写 w:titlePg', /<w:titlePg\b/.test(docXml), docXml.slice(0, 500))
check('docx 有 first header 引用', /<w:headerReference\b[^>]*w:type="first"/.test(docXml))
check('docx 有 first footer 引用', /<w:footerReference\b[^>]*w:type="first"/.test(docXml))
const hd = await refPart(dz, docXml, rels, 'header', 'default')
const hf = await refPart(dz, docXml, rels, 'header', 'first')
const fd = await refPart(dz, docXml, rels, 'footer', 'default')
const ff = await refPart(dz, docXml, rels, 'footer', 'first')
check('docx 默认页眉文字', hd.includes('默认眉'), hd.slice(0, 200))
check('docx 首页页眉文字', hf.includes('首页眉'), hf.slice(0, 200))
check('docx 默认页脚文字', fd.includes('默认脚'), fd.slice(0, 300))
check('docx 首页页脚文字', ff.includes('首页脚'), ff.slice(0, 300))
check('docx 首页页脚带 PAGE 域', /PAGE/.test(ff), ff.slice(0, 500))
const dback = await docxToDocMeta(docx)
eq('docx 回读默认页眉', dback.headerText, '默认眉')
eq('docx 回读首页页眉', dback.headerTextFirst, '首页眉')
eq('docx 回读默认页脚', dback.footerText, '默认脚')
eq('docx 回读首页页脚', dback.footerTextFirst, '首页脚')
eq('docx 回读页码开关', dback.footerPageNumber, true)

// 首页页眉留空 -> 用基档兜底（Word titlePg 不会自己回退 default）
const fallback = await prosemirrorToDocxBytes(PM, { headerText: '基眉', footerText: '基脚', footerTextFirst: '首页脚' })
const fz = await zipOf(fallback)
const fdoc = await textOf(fz, 'word/document.xml')
const frels = await textOf(fz, 'word/_rels/document.xml.rels')
const fhf = await refPart(fz, fdoc, frels, 'header', 'first')
const fff = await refPart(fz, fdoc, frels, 'footer', 'first')
check('首页页眉空 -> 基档兜底', fhf.includes('基眉'), fhf.slice(0, 200))
check('首页页脚有值 -> 首页值优先', fff.includes('首页脚') && !fff.includes('基脚'), fff.slice(0, 300))

// —— ODT：header-first / footer-first + 回读 ——
const odt = await prosemirrorToOdtBytes(PM, meta)
const oz = await zipOf(odt)
const styles = await textOf(oz, 'styles.xml')
check('ODT 有 header-first', styles.includes('<style:header-first>'), styles.slice(0, 600))
check('ODT 首页页眉文字', styles.includes('首页眉'))
check('ODT 有 footer-first', styles.includes('<style:footer-first>'), styles.slice(0, 900))
check('ODT 首页页脚文字', styles.includes('首页脚'))
check('ODT 首页页脚带页码域', /<style:footer-first>[\s\S]*<text:page-number/.test(styles), styles.slice(0, 1200))
const oback = await odtToHtml(odt)
eq('ODT 回读首页页眉', oback.meta.headerTextFirst, '首页眉')
eq('ODT 回读首页页脚', oback.meta.footerTextFirst, '首页脚')
eq('ODT 回读页码开关', oback.meta.footerPageNumber, true)
eq('ODT 回读默认页眉', oback.meta.headerText, '默认眉')

// —— 水印：首页另版多出 header 部件时逐枚都要有水印 ——
const wm = await prosemirrorToDocxBytes(PM, { headerText: '基眉', headerTextFirst: '首页眉', watermark: '草稿' })
const wz = await zipOf(wm)
const wmHeaders = Object.keys(wz.files).filter((n) => /^word\/header\d+\.xml$/.test(n)).sort()
check('首页另版生成两枚 header 部件', wmHeaders.length >= 2, wmHeaders.join())
const wmXmls = await Promise.all(wmHeaders.map((n) => textOf(wz, n)))
check('每一枚 header 都有水印', wmXmls.every((x) => x.includes('string="草稿"')), wmHeaders.join())

// —— UI / 打印：面板接线与 @page:first ——
const ui = fs.readFileSync(new URL('../src/components/DocEditor.tsx', import.meta.url), 'utf8')
check('面板有首页另版开关', ui.includes('首页另版') && ui.includes('checked={hasFirstHf}'))
check('首页页眉输入接 headerTextFirst', ui.includes('value={meta.headerTextFirst') && ui.includes('headerTextFirst: e.target.value'))
check('首页页脚输入接 footerTextFirst', ui.includes('value={meta.footerTextFirst') && ui.includes('footerTextFirst: e.target.value'))
check('清空同时清首页另版', /headerTextFirst: undefined,\s*footerTextFirst: undefined/.test(ui))
check('打印仍立 @page:first', ui.includes('@page:first'))
check('首页页脚复用页脚内容生成器', ui.includes('footerContent(footFirst)'))

for (const n of ok) console.log(`  ✓ ${n}`)
for (const n of bad) console.log(`  ✗ ${n}`)
console.log(`\n首页另版页眉页脚：${ok.length} 通过 / ${bad.length} 失败`)
if (bad.length) process.exit(1)
