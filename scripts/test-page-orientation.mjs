// v0.350 守卫：页面设置补「纸张方向」。
//
// 模型里 `PageSetup.orient` 与 docx `w:pgSz/@w:orient` 早已往返；缺的是界面把手，
// 以及预设纸型（A4/Letter）横版时 `resolvePage` 只返回竖版宽高。这里钉住：
// ① 预设纸型横版只交换展示宽高，不把 size 降成 custom；
// ② 自定义纸型以 w/h 为准，不再二次交换；
// ③ 面板有纵/横选项，切换逻辑对 custom 交换宽高；
// ④ 写盘仍按 orient 写 landscape + 排序后的宽高。
//
// 跑法：npx vite-node scripts/test-page-orientation.mjs

import fs from 'node:fs'
import JSZip from 'jszip'
import { docxToDocMeta, pageSetupOf, prosemirrorToDocxBytes, resolvePage } from '../src/lib/docx.ts'

const ok = []
const bad = []
const check = (name, cond, extra = '') => (cond ? ok : bad).push(name + (extra ? ` — ${extra}` : ''))
const eq = (name, got, want) => check(name, JSON.stringify(got) === JSON.stringify(want), `得到 ${JSON.stringify(got)} / 期望 ${JSON.stringify(want)}`)
const read = (p) => fs.readFileSync(new URL(p, import.meta.url), 'utf8')

// ── ① 纯函数：预设纸型横版 ──────────────────────────────────────────
const a4L = resolvePage({ size: 'A4', orient: 'landscape' })
eq('A4 横版宽高', [a4L.w, a4L.h], [297, 210])
eq('A4 横版保留 orient', a4L.orient, 'landscape')
const letterL = resolvePage({ size: 'Letter', orient: 'landscape' })
eq('Letter 横版宽高', [letterL.w, letterL.h], [279.4, 215.9])
eq('A4 纵版不交换', [resolvePage({ size: 'A4', orient: 'portrait' }).w, resolvePage({ size: 'A4', orient: 'portrait' }).h], [210, 297])
eq('A4 缺省仍竖版', [resolvePage({ size: 'A4' }).w, resolvePage({ size: 'A4' }).h], [210, 297])

// ── ② 自定义纸型不再二次交换 ────────────────────────────────────────
const customL = resolvePage({ size: 'custom', w: 297, h: 210, orient: 'landscape' })
eq('自定义横版照抄宽高', [customL.w, customL.h], [297, 210])
const customP = resolvePage({ size: 'custom', w: 210, h: 297, orient: 'portrait' })
eq('自定义纵版照抄宽高', [customP.w, customP.h], [210, 297])

// ── ③ 面板接线 ──────────────────────────────────────────────────────
const panel = read('../src/components/DocPagePanel.tsx')
check('方向控件在页面设置面板', panel.includes('className="doc-pg-panel"') && panel.includes('方向'))
check('纵版选项', panel.includes('<option value="portrait">纵向</option>'))
check('横版选项', panel.includes('<option value="landscape">横向</option>'))
check('按 orient 或宽高判定当前方向', panel.includes("const orientation = page.orient ?? (eff.w > eff.h ? 'landscape' : 'portrait')"))
check('预设纸型只写 orient', panel.includes("onPatch({ orient: next })"))
check('自定义纸型交换宽高', panel.includes('...(isLandscape === nextLandscape ? {} : { w: eff.h, h: eff.w })'))
check('方向控件在宽高输入前', panel.indexOf('方向') < panel.indexOf('=== \'custom\' && ('))

// ── ④ 写盘：A4 横版落 landscape + 297×210（缇） ─────────────────────
const bytes = await prosemirrorToDocxBytes(
  { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'landscape' }] }] },
  { page: { size: 'A4', orient: 'landscape' } },
)
const zip = await JSZip.loadAsync(bytes)
const xml = await zip.file('word/document.xml').async('string')
const pgSz = xml.match(/<w:pgSz[^>]*\/>/)?.[0] ?? ''
check('写盘带 landscape', /w:orient="landscape"/.test(pgSz), pgSz)
check('写盘宽高 16838×11906', /w:w="16838"/.test(pgSz) && /w:h="11906"/.test(pgSz), pgSz)
const back = await docxToDocMeta(bytes)
eq('回读 orient', back.page?.orient, 'landscape')
eq('回读预设档仍 A4', back.page?.size, 'A4')
eq('回读预设档不写 w/h', [back.page?.w, back.page?.h], [undefined, undefined])
const backPage = resolvePage(back.page)
check('回读后 resolvePage 仍横版', backPage.w > backPage.h && Math.abs(backPage.w - 297) < 0.1 && Math.abs(backPage.h - 210) < 0.1, `${backPage.w}×${backPage.h}`)

// 保真读手那条腿（app 导入时 `{...m.page, ...pageSetupOf(fid.section)}` 用的就是它）
const secPage = pageSetupOf({ w: 16838, h: 11906, orient: 'landscape' })
eq('pageSetupOf 横版 A4 认回预设', secPage.size, 'A4')
eq('pageSetupOf 横版 A4 保留方向', secPage.orient, 'landscape')
eq('pageSetupOf 横版 A4 resolve', [resolvePage(secPage).w, resolvePage(secPage).h], [297, 210])
const noOrient = pageSetupOf({ w: 16838, h: 11906 })
eq('无 orient 的横版自定件仍 custom', noOrient.size, 'custom')
const noOrientPage = resolvePage(noOrient)
check('无 orient 的横版自定件不翻面', noOrientPage.w > noOrientPage.h && Math.abs(noOrientPage.w - 297) < 0.1 && Math.abs(noOrientPage.h - 210) < 0.1, `${noOrientPage.w}×${noOrientPage.h}`)

for (const n of ok) console.log(`  ✓ ${n}`)
for (const n of bad) console.log(`  ✗ ${n}`)
console.log(`\n页面方向：${ok.length} 通过 / ${bad.length} 失败`)
if (bad.length) process.exit(1)
