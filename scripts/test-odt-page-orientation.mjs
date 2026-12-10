// v0.351 守卫：ODT 纸张方向往返（style:print-orientation）。
//
// v0.350 把方向接进了 Writer UI 与 docx；ODT 导出一直只写 fo:page-width/height，
// 横版 A4 落成 29.7×21cm 却没有方向声明，重新导入会变成 custom / 竖版语义。
// 本轮写侧补 `style:print-orientation="landscape"`，读侧把两档字面认回 PageSetup.orient。
//
// 跑法：npx vite-node scripts/test-odt-page-orientation.mjs

import JSZip from 'jszip'

const { DOMParser } = await import('@xmldom/xmldom')
const probe = new DOMParser().parseFromString('<r><a/><b/></r>', 'text/xml')
Object.defineProperty(Object.getPrototypeOf(probe.documentElement), 'children', {
  configurable: true,
  get() {
    const out = []
    const ns = this.childNodes
    for (let i = 0; i < (ns?.length ?? 0); i++) if (ns[i].nodeType === 1) out.push(ns[i])
    return out
  },
})
globalThis.DOMParser = DOMParser

const { prosemirrorToOdtBytes, odtToHtml } = await import('../src/lib/odt.ts')
const { resolvePage } = await import('../src/lib/docx-light.ts')

const ok = []
const bad = []
const check = (name, cond, extra = '') => (cond ? ok : bad).push(name + (extra ? ` — ${extra}` : ''))
const eq = (name, got, want) => check(name, JSON.stringify(got) === JSON.stringify(want), `得到 ${JSON.stringify(got)} / 期望 ${JSON.stringify(want)}`)
const PM = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'ODT 方向' }] }] }
const stylesOf = async (bytes) => (await JSZip.loadAsync(bytes)).file('styles.xml').async('string')
const plpOf = (s) => (s.match(/<style:page-layout-properties\b[^>]*>/) ?? [''])[0]

const landscape = await prosemirrorToOdtBytes(PM, { page: { size: 'A4', orient: 'landscape' } })
const lp = plpOf(await stylesOf(landscape))
check('写侧发 style:print-orientation', lp.includes('style:print-orientation="landscape"'), lp)
check('横版宽高仍按 29.7×21cm 写', /fo:page-width="29\.70?cm"/.test(lp) && /fo:page-height="21\.00?cm"/.test(lp), lp)
const back = await odtToHtml(landscape)
eq('读侧回读 orient', back.meta.page?.orient, 'landscape')
eq('读侧把横版 A4 认回预设档', back.meta.page?.size, 'A4')
const eff = resolvePage(back.meta.page)
check('读侧 resolvePage 仍是横版', eff.w > eff.h && Math.abs(eff.w - 297) < 0.1 && Math.abs(eff.h - 210) < 0.1, `${eff.w}×${eff.h}`)
check('正文没被方向带坏', back.html.includes('ODT 方向'))

const plain = await prosemirrorToOdtBytes(PM)
const pp = plpOf(await stylesOf(plain))
check('纵向/未声明方向不发属性', !pp.includes('style:print-orientation'), pp)
const plainBack = await odtToHtml(plain)
eq('未声明方向读回 undefined', plainBack.meta.page?.orient, undefined)
eq('未声明方向仍是 A4', plainBack.meta.page?.size, 'A4')

const explicitPortrait = await prosemirrorToOdtBytes(PM, { page: { size: 'A4', orient: 'portrait' } })
const xp = plpOf(await stylesOf(explicitPortrait))
check('显式纵向不写 landscape（ODF 默认就是纵向）', !xp.includes('style:print-orientation="landscape"'), xp)
eq('显式纵向读回仍为 A4', (await odtToHtml(explicitPortrait)).meta.page?.size, 'A4')

const customLandscape = await prosemirrorToOdtBytes(PM, { page: { size: 'custom', w: 250, h: 200 } })
const cp = plpOf(await stylesOf(customLandscape))
check('自定义横版按宽高比发方向', cp.includes('style:print-orientation="landscape"'), cp)
const cback = await odtToHtml(customLandscape)
eq('自定义横版读回方向', cback.meta.page?.orient, 'landscape')
eq('自定义横版读回仍 custom', cback.meta.page?.size, 'custom')
eq('自定义横版宽高原样', [cback.meta.page?.w, cback.meta.page?.h], [250, 200])

for (const n of ok) console.log(`  ✓ ${n}`)
for (const n of bad) console.log(`  ✗ ${n}`)
console.log(`\nODT 页面方向：${ok.length} 通过 / ${bad.length} 失败`)
if (bad.length) process.exit(1)
