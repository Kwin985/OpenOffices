// v0.353 守卫：页码槽从 footer 扩到 header（docx / ODT / 打印 / 面板）。
//
// 跑法：npx vite-node scripts/test-header-page-number.mjs

import fs from 'node:fs'
import JSZip from 'jszip'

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

const { prosemirrorToDocxBytes, docxToDocMeta } = await import('../src/lib/docx.ts')
const { prosemirrorToOdtBytes, odtToHtml } = await import('../src/lib/odt.ts')
const { docExtensions } = await import('../src/lib/doc-schema.ts')
const { getSchema } = await import('@tiptap/core')
const { DOMParser: PMDOMParser } = await import('@tiptap/pm/model')
const { parseHTML } = await import('linkedom')

const ok = []
const bad = []
const check = (name, cond, extra = '') => (cond ? ok : bad).push(name + (extra ? ` — ${extra}` : ''))
const eq = (name, got, want) =>
  check(name, JSON.stringify(got) === JSON.stringify(want), `得到 ${JSON.stringify(got)} / 期望 ${JSON.stringify(want)}`)

const schema = getSchema(docExtensions())
const PM = PMDOMParser.fromSchema(schema).parse(parseHTML('<html><body><p>页码槽正文</p></body></html>').document.body).toJSON()

const zipOf = (bytes) => JSZip.loadAsync(bytes)
const textOf = async (zip, name) => (zip.file(name) ? zip.file(name).async('string') : '')
const refPart = async (zip, docXml, rels, tag) => {
  const refs = [...docXml.matchAll(new RegExp(`<w:${tag}Reference\\b[^>]*>`, 'g'))].map((m) => m[0])
  const ref = refs.find((x) => /\bw:type="default"/.test(x)) ?? refs.find((x) => !/\bw:type="/.test(x))
  const rid = ref?.match(/\br:id="([^"]+)"/)?.[1]
  const rel = rid ? rels.match(new RegExp(`Id="${rid}"[^>]*Target="([^"]+)"`))?.[1] : undefined
  if (!rel) return ''
  return textOf(zip, rel.startsWith('/') ? rel.slice(1) : `word/${rel.replace(/^\.\//, '')}`)
}

// —— docx：页眉页码与文字共存 ——
const docx = await prosemirrorToDocxBytes(PM, {
  headerText: '页眉字',
  headerPageNumber: true,
  pageNumberFormat: 'dash',
})
const dz = await zipOf(docx)
const docXml = await textOf(dz, 'word/document.xml')
const rels = await textOf(dz, 'word/_rels/document.xml.rels')
const hd = await refPart(dz, docXml, rels, 'header')
const fd = await refPart(dz, docXml, rels, 'footer')
check('docx 页眉有作者字', hd.includes('页眉字'), hd.slice(0, 400))
check('docx 页眉有 PAGE 域', /PAGE/.test(hd), hd.slice(0, 500))
check('docx 页眉页码格式前导符', hd.includes('- </w:t>') && hd.includes(' -</w:t>'), hd.slice(0, 500))
check('docx 未开页脚页码时不发 footer', !fd.includes('PAGE'), fd.slice(0, 300))
const dback = await docxToDocMeta(docx)
eq('docx 回读页眉文字', dback.headerText, '页眉字')
eq('docx 回读页眉页码开关', dback.headerPageNumber, true)
eq('docx 回读页脚页码开关', dback.footerPageNumber, undefined)
eq('docx 回读页码格式', dback.pageNumberFormat, 'dash')

// 只有页码没有页眉字时，header 部件仍要存在
const bare = await prosemirrorToDocxBytes(PM, { headerPageNumber: true, pageNumberFormat: 'ofTotal' })
const bz = await zipOf(bare)
const bdoc = await textOf(bz, 'word/document.xml')
const brels = await textOf(bz, 'word/_rels/document.xml.rels')
const bhd = await refPart(bz, bdoc, brels, 'header')
check('docx 空页眉文字仍发 header', !!bhd, bhd.slice(0, 300))
check('docx 空页眉含 PAGE / NUMPAGES', /PAGE/.test(bhd) && /NUMPAGES/.test(bhd), bhd.slice(0, 700))
const bback = await docxToDocMeta(bare)
eq('docx 空页眉回读页码开关', bback.headerPageNumber, true)
eq('docx 空页眉回读文字', bback.headerText, undefined)
eq('docx ofTotal 回读格式', bback.pageNumberFormat, 'ofTotal')

// 页眉/页脚两枚同时开
const both = await prosemirrorToDocxBytes(PM, {
  headerText: '眉',
  footerText: '脚',
  headerPageNumber: true,
  footerPageNumber: true,
})
const xz = await zipOf(both)
const xdoc = await textOf(xz, 'word/document.xml')
const xrels = await textOf(xz, 'word/_rels/document.xml.rels')
const xhd = await refPart(xz, xdoc, xrels, 'header')
const xfd = await refPart(xz, xdoc, xrels, 'footer')
check('docx 页眉页脚可同时带页码', /PAGE/.test(xhd) && /PAGE/.test(xfd))
const xback = await docxToDocMeta(both)
eq('docx 双开回读页眉开关', xback.headerPageNumber, true)
eq('docx 双开回读页脚开关', xback.footerPageNumber, true)

// 页眉/页脚各吃自己的格式（v0.354）
const split = await prosemirrorToDocxBytes(PM, {
  headerText: '眉',
  footerText: '脚',
  headerPageNumber: true,
  footerPageNumber: true,
  headerPageNumberFormat: 'cn',
  footerPageNumberFormat: 'ofTotal',
})
const sz = await zipOf(split)
const sdoc = await textOf(sz, 'word/document.xml')
const srels = await textOf(sz, 'word/_rels/document.xml.rels')
const shd = await refPart(sz, sdoc, srels, 'header')
const sfd = await refPart(sz, sdoc, srels, 'footer')
check('docx 页眉吃 cn 格式', shd.includes('第 ') && shd.includes(' 页'), shd.slice(0, 500))
check('docx 页脚吃 ofTotal 格式', /NUMPAGES/.test(sfd), sfd.slice(0, 700))
const sback = await docxToDocMeta(split)
eq('docx 回读页眉格式', sback.headerPageNumberFormat, 'cn')
eq('docx 回读页脚格式', sback.footerPageNumberFormat, 'ofTotal')
eq('docx 旧共用格式跟页脚', sback.pageNumberFormat, 'ofTotal')

// 首页另版页眉也带页码
const first = await prosemirrorToDocxBytes(PM, {
  headerText: '基眉',
  headerTextFirst: '首眉',
  headerPageNumber: true,
})
const fz = await zipOf(first)
const fdoc = await textOf(fz, 'word/document.xml')
const frels = await textOf(fz, 'word/_rels/document.xml.rels')
const refs = [...fdoc.matchAll(/<w:headerReference\b[^>]*>/g)].map((m) => m[0])
const firstRef = refs.find((x) => /\bw:type="first"/.test(x))
const firstRid = firstRef?.match(/\br:id="([^"]+)"/)?.[1]
const firstRel = firstRid ? frels.match(new RegExp(`Id="${firstRid}"[^>]*Target="([^"]+)"`))?.[1] : undefined
const fhd = firstRel ? await textOf(fz, firstRel.startsWith('/') ? firstRel.slice(1) : `word/${firstRel.replace(/^\.\//, '')}`) : ''
check('docx 首页另版页眉带 PAGE', /PAGE/.test(fhd) && fhd.includes('首眉'), fhd.slice(0, 500))
eq('docx 首页另版回读页眉文字', (await docxToDocMeta(first)).headerTextFirst, '首眉')

// —— ODT：页眉页码写侧与回读 ——
const odt = await prosemirrorToOdtBytes(PM, {
  headerText: '页眉字',
  headerPageNumber: true,
  pageNumberFormat: 'dash',
})
const oz = await zipOf(odt)
const styles = await textOf(oz, 'styles.xml')
check('ODT 有 header 块', styles.includes('<style:header>'), styles.slice(0, 700))
check('ODT 页眉有作者字', styles.includes('页眉字'))
check('ODT 页眉有页码域', /<style:header>[\s\S]*<text:page-number/.test(styles), styles.slice(0, 900))
const oback = await odtToHtml(odt)
eq('ODT 回读页眉文字', oback.meta.headerText, '页眉字')
eq('ODT 回读页眉页码开关', oback.meta.headerPageNumber, true)
eq('ODT 回读页脚页码开关', oback.meta.footerPageNumber, undefined)
eq('ODT 回读页码格式', oback.meta.pageNumberFormat, 'dash')

// ODT 页眉/页脚各吃自己的格式
const osplit = await prosemirrorToOdtBytes(PM, {
  headerText: '眉',
  footerText: '脚',
  headerPageNumber: true,
  footerPageNumber: true,
  headerPageNumberFormat: 'cn',
  footerPageNumberFormat: 'ofTotal',
})
const osz = await zipOf(osplit)
const ostSplit = await textOf(osz, 'styles.xml')
check('ODT 页眉吃 cn 格式', /<style:header>[\s\S]*第 <text:page-number/.test(ostSplit), ostSplit.slice(0, 900))
check('ODT 页脚吃 ofTotal 格式', /<style:footer>[\s\S]*<text:page-count/.test(ostSplit), ostSplit.slice(0, 1200))
const osback = await odtToHtml(osplit)
eq('ODT 回读页眉格式', osback.meta.headerPageNumberFormat, 'cn')
eq('ODT 回读页脚格式', osback.meta.footerPageNumberFormat, 'ofTotal')
eq('ODT 旧共用格式跟页脚', osback.meta.pageNumberFormat, 'ofTotal')

// 只有页码没有页眉字
const obare = await prosemirrorToOdtBytes(PM, { headerPageNumber: true, pageNumberFormat: 'ofTotal' })
const obz = await zipOf(obare)
const ost = await textOf(obz, 'styles.xml')
check('ODT 空页眉页码仍发 header', /<style:header>[\s\S]*<text:page-number/.test(ost), ost.slice(0, 700))
check('ODT 页眉含总页数域', /<style:header>[\s\S]*<text:page-count/.test(ost), ost.slice(0, 900))
const oback2 = await odtToHtml(obare)
eq('ODT 空页眉回读开关', oback2.meta.headerPageNumber, true)
eq('ODT 空页眉回读文字', oback2.meta.headerText, undefined)

// 首页另版页眉也带页码
const ofirst = await prosemirrorToOdtBytes(PM, {
  headerText: '基眉',
  headerTextFirst: '首眉',
  headerPageNumber: true,
})
const ofz = await zipOf(ofirst)
const ostf = await textOf(ofz, 'styles.xml')
check('ODT 首页另版页眉带页码', /<style:header-first>[\s\S]*<text:page-number/.test(ostf), ostf.slice(0, 900))
eq('ODT 首页另版回读页眉', (await odtToHtml(ofirst)).meta.headerTextFirst, '首眉')

// —— 面板 / 打印源码接线 ——
const ui = fs.readFileSync(new URL('../src/components/DocEditor.tsx', import.meta.url), 'utf8')
check('面板有页眉页码开关', ui.includes('页眉页码') && ui.includes('checked={!!meta.headerPageNumber}'))
check('页脚开关文案改名', ui.includes('页脚页码'))
check('页眉页码写入侧通道', ui.includes('headerPageNumber: e.target.checked || undefined'))
check('页眉格式下拉', ui.includes('页眉格式') && ui.includes('headerPageNumberFormat'))
check('页脚格式下拉', ui.includes('页脚格式') && ui.includes('footerPageNumberFormat'))
check('清空同时清页眉页码', /headerPageNumber: undefined,\s*footerPageNumber: undefined/.test(ui))
check('清空同时清两侧格式', /headerPageNumberFormat: undefined,\s*footerPageNumberFormat: undefined/.test(ui))
check('打印有 headerContent', ui.includes('headerContent') && ui.includes('@top-center'))
check('打印页眉按 headerPageNumber 开张', ui.includes('head || meta.headerPageNumber'))
check('打印两侧各吃格式', ui.includes('contentWithPage(text, meta.headerPageNumber, headPageFormat)') && ui.includes('contentWithPage(text, meta.footerPageNumber, footPageFormat)'))

for (const n of ok) console.log(`  ✓ ${n}`)
for (const n of bad) console.log(`  ✗ ${n}`)
console.log(`\n页眉页码槽：${ok.length} 通过 / ${bad.length} 失败`)
if (bad.length) process.exit(1)
