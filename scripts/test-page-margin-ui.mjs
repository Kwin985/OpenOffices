// v0.256 守卫：页面设置接装订线/页眉距边/页脚距边（读写链已完整，补 UI 控件）。
// 跑法：npx vite-node scripts/test-page-margin-ui.mjs

import fs from 'node:fs'

const ok = []
const bad = []
const check = (n, c, extra = '') => (c ? ok : bad).push(n + (c || !extra ? '' : ` — ${extra}`))

const ui = fs.readFileSync(new URL('../src/components/DocPagePanel.tsx', import.meta.url), 'utf8')
const docx = fs.readFileSync(new URL('../src/lib/docx.ts', import.meta.url), 'utf8')
const model = fs.readFileSync(new URL('../src/lib/docx-light.ts', import.meta.url), 'utf8')

// ① 读写链本来就在
check('PageSetup 三字段', model.includes('gutter?: number') && model.includes('header?: number') && model.includes('footer?: number'))
check('读手从 pgMar 抽', model.includes('const g = mm(s.margin?.gutter)') && model.includes('const hd = mm(s.margin?.header)') && model.includes('const ft = mm(s.margin?.footer)'))
check('写手落 pgMar', docx.includes('...(pg.gutter !== undefined ? { gutter: twips(pg.gutter) } : {})'))
check('header 缺省按上边距取小', docx.includes('pg.header ?? Math.min(pg.margin.top, 12.7)'))
check('footer 缺省按下边距取小', docx.includes('pg.footer ?? Math.min(pg.margin.bottom, 12.7)'))
check('写手带 gutter 真值 0', docx.includes('0 是真值——Word 里「装订线 0」与没写同源，仍写'))

// ② UI 接线
check('装订线控件', ui.includes('装订线宽度（mm）') && ui.includes("value={page.gutter ?? ''}"))
check('页眉距边控件', ui.includes('页眉距纸边（mm）') && ui.includes("value={page.header ?? ''}"))
check('页脚距边控件', ui.includes('页脚距纸边（mm）') && ui.includes("value={page.footer ?? ''}"))
check('三枚走 onPatch', ['gutter', 'header', 'footer'].every((k) => ui.includes(`onPatch({ ${k}:`)))
check('清空给 undefined', (ui.match(/=== '' \|\| !Number\.isFinite\(v\) \|\| v < 0 \? undefined/g) ?? []).length >= 3)
check('控件在页面设置面板', ui.indexOf('装订线宽度（mm）') > ui.indexOf('className="doc-pg-panel"'))
check('控件在分栏前', ui.indexOf('装订线宽度（mm）') < ui.indexOf('            分栏'))

// ③ 清空语义（纯）
const mm = (raw) => raw === '' || !Number.isFinite(Number(raw)) || Number(raw) < 0 ? undefined : Number(raw)
check('空串回落缺省', mm('') === undefined)
check('负数回落缺省', mm('-1') === undefined)
check('0 是真值保留', mm('0') === 0)
check('正常值保留', mm('12.5') === 12.5)

for (const n of ok) console.log(`  ✓ ${n}`)
for (const n of bad) console.log(`  ✗ ${n}`)
console.log(`\n页面边距 UI：${ok.length} 通过 / ${bad.length} 失败`)
if (bad.length) process.exit(1)
