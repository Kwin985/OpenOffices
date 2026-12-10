// v0.356 守卫：带页码域的页眉/页脚不再误剥作者自己的孤立数字。
//
// 跑法：npx vite-node scripts/test-hf-author-digits.mjs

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
  .parse(parseHTML('<html><body><p>作者数字正文</p></body></html>').document.body)
  .toJSON()
const meta = {
  headerText: 'COMPANY 2024',
  headerPageNumber: true,
  headerPageNumberFormat: 'dash',
  footerText: '版本 2025',
  footerPageNumber: true,
  footerPageNumberFormat: 'ofTotal',
  headerTextFirst: 'DEPT 2026',
}

const d = await docxToDocMeta(await prosemirrorToDocxBytes(PM, meta))
eq('docx 页眉作者年份保留', d.headerText, 'COMPANY 2024')
eq('docx 页脚作者年份保留', d.footerText, '版本 2025')
eq('docx 首页页眉作者年份保留', d.headerTextFirst, 'DEPT 2026')
eq('docx 页眉页码仍开', d.headerPageNumber, true)
eq('docx 页脚页码仍开', d.footerPageNumber, true)
eq('docx 页眉格式仍判 dash', d.headerPageNumberFormat, 'dash')
eq('docx 页脚格式仍判 ofTotal', d.footerPageNumberFormat, 'ofTotal')

const o = await odtToHtml(await prosemirrorToOdtBytes(PM, meta))
eq('ODT 页眉作者年份保留', o.meta.headerText, 'COMPANY 2024')
eq('ODT 页脚作者年份保留', o.meta.footerText, '版本 2025')
eq('ODT 首页页眉作者年份保留', o.meta.headerTextFirst, 'DEPT 2026')
eq('ODT 页眉页码仍开', o.meta.headerPageNumber, true)
eq('ODT 页脚页码仍开', o.meta.footerPageNumber, true)
eq('ODT 页眉格式仍判 dash', o.meta.headerPageNumberFormat, 'dash')
eq('ODT 页脚格式仍判 ofTotal', o.meta.footerPageNumberFormat, 'ofTotal')

// 作者数字在纯数字页眉里也不能被当缓存：页脚缓存是 1，页眉正文 2027 仍要在
const plain = await docxToDocMeta(
  await prosemirrorToDocxBytes(PM, { headerText: '2027', headerPageNumber: true, headerPageNumberFormat: 'plain' })
)
eq('docx 纯数字作者页眉保留', plain.headerText, '2027')

// 页码包裹符仍要剥干净：第 N 页只留作者字
const cn = await docxToDocMeta(
  await prosemirrorToDocxBytes(PM, {
    headerText: '机密',
    headerPageNumber: true,
    headerPageNumberFormat: 'cn',
  })
)
eq('docx cn 页码包裹符仍剥', cn.headerText, '机密')

for (const n of ok) console.log(`  ✓ ${n}`)
for (const n of bad) console.log(`  ✗ ${n}`)
console.log(`\n作者数字与页码残骸：${ok.length} 通过 / ${bad.length} 失败`)
if (bad.length) process.exit(1)
