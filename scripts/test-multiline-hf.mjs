// v0.355 守卫：Writer 多行页眉/页脚（UI + docx/ODT 写侧 + 回读 + 打印）。
//
// 跑法：npx vite-node scripts/test-multiline-hf.mjs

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
const PM = PMDOMParser.fromSchema(schema)
  .parse(parseHTML('<html><body><p>多行页眉页脚正文</p></body></html>').document.body)
  .toJSON()
const meta = {
  headerText: '第一行\n第二行',
  footerText: '脚一\n脚二',
  headerPageNumber: true,
  headerPageNumberFormat: 'dash',
  footerPageNumber: true,
  footerPageNumberFormat: 'ofTotal',
  headerTextFirst: '首一\n首二',
  footerTextFirst: '首脚一\n首脚二',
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
const paras = (xml) => xml.match(/<w:p\b[\s\S]*?<\/w:p>/g) ?? []

// —— docx：多段写侧 + 页码落最后一段 + 回读 ——
const docx = await prosemirrorToDocxBytes(PM, meta)
const dz = await zipOf(docx)
const docXml = await textOf(dz, 'word/document.xml')
const rels = await textOf(dz, 'word/_rels/document.xml.rels')
const hd = await refPart(dz, docXml, rels, 'header', 'default')
const fd = await refPart(dz, docXml, rels, 'footer', 'default')
const hf = await refPart(dz, docXml, rels, 'header', 'first')
const ff = await refPart(dz, docXml, rels, 'footer', 'first')
const hdp = paras(hd)
const fdp = paras(fd)
const hfp = paras(hf)
const ffp = paras(ff)
check('docx 默认页眉拆成两段', hdp.length === 2, `段数 ${hdp.length}`)
check('docx 默认页脚拆成两段', fdp.length === 2, `段数 ${fdp.length}`)
check('docx 首页页眉拆成两段', hfp.length === 2, `段数 ${hfp.length}`)
check('docx 首页页脚拆成两段', ffp.length === 2, `段数 ${ffp.length}`)
check('docx 页眉第一段无 PAGE', hdp[0]?.includes('第一行') && !/PAGE/.test(hdp[0] ?? ''), hdp[0]?.slice(0, 300))
check('docx 页眉第二段有 PAGE 且带字', /第二行/.test(hdp[1] ?? '') && /PAGE/.test(hdp[1] ?? ''), hdp[1]?.slice(0, 300))
check('docx 页脚第二段有 PAGE/NUMPAGES', /PAGE/.test(fdp[1] ?? '') && /NUMPAGES/.test(fdp[1] ?? ''), fdp[1]?.slice(0, 400))
check('docx 首页页眉第二段有 PAGE', /首二/.test(hfp[1] ?? '') && /PAGE/.test(hfp[1] ?? ''), hfp[1]?.slice(0, 300))
check('docx 首页页脚第二段有 PAGE/NUMPAGES', /首脚二/.test(ffp[1] ?? '') && /NUMPAGES/.test(ffp[1] ?? ''), ffp[1]?.slice(0, 400))
check('docx 页眉横线只画最后一段', (hdp[0]?.match(/<w:bottom\b/g) ?? []).length === 0 && /<w:bottom\b/.test(hdp[1] ?? ''), hd.slice(0, 700))
check('docx 页脚顶线只画第一段', (fdp[1]?.match(/<w:top\b/g) ?? []).length === 0 && /<w:top\b/.test(fdp[0] ?? ''), fd.slice(0, 700))
const dback = await docxToDocMeta(docx)
eq('docx 回读多行页眉', dback.headerText, '第一行\n第二行')
eq('docx 回读多行页脚', dback.footerText, '脚一\n脚二')
eq('docx 回读首页多行页眉', dback.headerTextFirst, '首一\n首二')
eq('docx 回读首页多行页脚', dback.footerTextFirst, '首脚一\n首脚二')
eq('docx 回读页眉页码开关', dback.headerPageNumber, true)
eq('docx 回读页脚页码开关', dback.footerPageNumber, true)
eq('docx 回读页眉格式', dback.headerPageNumberFormat, 'dash')
eq('docx 回读页脚格式', dback.footerPageNumberFormat, 'ofTotal')

// 空行也要往返：三枚 w:p，中间那枚空段不能被读手吃掉
const blank = await prosemirrorToDocxBytes(PM, { headerText: 'A\n\nB' })
const blankBack = await docxToDocMeta(blank)
eq('docx 多行空段往返', blankBack.headerText, 'A\n\nB')

// 段内 w:br 也认：把两段改回一枚 w:p 里的换行，读手要还原成 \n
const brDocx = await prosemirrorToDocxBytes(PM, { headerText: 'A\nB' })
const brz = await zipOf(brDocx)
const brHeaderName = Object.keys(brz.files).find((n) => /^word\/header\d+\.xml$/.test(n))
const brHeader = await textOf(brz, brHeaderName)
const brStart = brHeader.indexOf('<w:p')
const brEnd = brHeader.lastIndexOf('</w:p>') + '</w:p>'.length
const brPatched =
  brHeader.slice(0, brStart) +
  '<w:p><w:r><w:t xml:space="preserve">A</w:t><w:br/><w:t xml:space="preserve">B</w:t></w:r></w:p>' +
  brHeader.slice(brEnd)
brz.file(brHeaderName, brPatched)
const brBytes = await brz.generateAsync({ type: 'nodebuffer' })
eq('docx 段内 w:br 回读', (await docxToDocMeta(brBytes)).headerText, 'A\nB')

// —— ODT：多枚 text:p + 页码落最后一段 + 回读 ——
const odt = await prosemirrorToOdtBytes(PM, meta)
const oz = await zipOf(odt)
const styles = await textOf(oz, 'styles.xml')
const headerBlock = styles.match(/<style:header>[\s\S]*?<\/style:header>/)?.[0] ?? ''
const footerBlock = styles.match(/<style:footer>[\s\S]*?<\/style:footer>/)?.[0] ?? ''
const headerParas = headerBlock.match(/<text:p\b[\s\S]*?<\/text:p>/g) ?? []
const footerParas = footerBlock.match(/<text:p\b[\s\S]*?<\/text:p>/g) ?? []
check('ODT 默认页眉拆成两段', headerParas.length === 2, `段数 ${headerParas.length}`)
check('ODT 默认页脚拆成两段', footerParas.length === 2, `段数 ${footerParas.length}`)
check('ODT 页眉第一段无页码域', /第一行/.test(headerParas[0] ?? '') && !/<text:page-number/.test(headerParas[0] ?? ''), headerParas[0])
check('ODT 页眉第二段有页码域', /第二行/.test(headerParas[1] ?? '') && /<text:page-number/.test(headerParas[1] ?? ''), headerParas[1])
check('ODT 页脚第二段有页码/总页数域', /脚二/.test(footerParas[1] ?? '') && /<text:page-count>/.test(footerParas[1] ?? ''), footerParas[1])
const oback = await odtToHtml(odt)
eq('ODT 回读多行页眉', oback.meta.headerText, '第一行\n第二行')
eq('ODT 回读多行页脚', oback.meta.footerText, '脚一\n脚二')
eq('ODT 回读首页多行页眉', oback.meta.headerTextFirst, '首一\n首二')
eq('ODT 回读首页多行页脚', oback.meta.footerTextFirst, '首脚一\n首脚二')
eq('ODT 回读页眉格式', oback.meta.headerPageNumberFormat, 'dash')
eq('ODT 回读页脚格式', oback.meta.footerPageNumberFormat, 'ofTotal')

const odtBlank = await prosemirrorToOdtBytes(PM, { headerText: 'A\n\nB' })
const odtBlankBack = await odtToHtml(odtBlank)
eq('ODT 多行空段往返', odtBlankBack.meta.headerText, 'A\n\nB')

// 段内 text:line-break 也认：把两段改回一枚 text:p 里的换行
const brOdt = await prosemirrorToOdtBytes(PM, { headerText: 'A\nB' })
const brOz = await zipOf(brOdt)
const brStyles = await textOf(brOz, 'styles.xml')
const brHeaderBlock = brStyles.match(/<style:header>[\s\S]*?<\/style:header>/)?.[0] ?? ''
const brStylesPatched = brStyles.replace(
  brHeaderBlock,
  '<style:header><text:p text:style-name="Header">A<text:line-break/>B</text:p></style:header>'
)
brOz.file('styles.xml', brStylesPatched)
const brOdtBytes = await brOz.generateAsync({ type: 'nodebuffer' })
eq('ODT 段内 text:line-break 回读', (await odtToHtml(brOdtBytes)).meta.headerText, 'A\nB')

// —— UI / 打印：四格 textarea、屏幕预排、CSS \A 换行 ——
const ui = fs.readFileSync(new URL('../src/components/DocEditor.tsx', import.meta.url), 'utf8')
const css = fs.readFileSync(new URL('../src/components/DocEditor.css', import.meta.url), 'utf8')
const docxSrc = fs.readFileSync(new URL('../src/lib/docx.ts', import.meta.url), 'utf8')
const odtSrc = fs.readFileSync(new URL('../src/lib/odt.ts', import.meta.url), 'utf8')
check('四个页眉页脚格都是 textarea', (ui.match(/className="tb-input doc-hf-textarea"/g) ?? []).length === 4, `${(ui.match(/className="tb-input doc-hf-textarea"/g) ?? []).length} 格`)
check('textarea 给了两行高度', (ui.match(/rows=\{2\}/g) ?? []).length >= 4)
check('打印把换行转成 CSS \\A', ui.includes("replace(/\\\\n/g, '\\\\A ')"))
check('打印盒保留空白', (ui.match(/white-space:pre/g) ?? []).length >= 4)
check('屏幕页眉页脚按行渲染', /\.doc-hf\s*\{[\s\S]*?white-space:\s*pre-line/.test(css))
check('textarea 有自己的宽度类', /\.doc-hf-textarea\s*\{[\s\S]*?min-height:\s*36px/.test(css))
check('docx 写手按 \\n 拆段', docxSrc.includes('text.split(/\\r?\\n/)'))
check('ODT 写手按 \\n 拆段', odtSrc.includes('text.split(/\\r?\\n/)'))

for (const n of ok) console.log(`  ✓ ${n}`)
for (const n of bad) console.log(`  ✗ ${n}`)
console.log(`\n多行页眉页脚：${ok.length} 通过 / ${bad.length} 失败`)
if (bad.length) process.exit(1)
