// v0.248 守卫：xlsx 字体 charset/scheme 读写闭环（四处取证后接线）。
// 跑法：npx vite-node scripts/test-xlsx-charset-scheme.mjs

import fs from 'node:fs'

const ok = []
const bad = []
const check = (n, c, extra = '') => (c ? ok : bad).push(n + (c || !extra ? '' : ` — ${extra}`))

const rs = fs.readFileSync(new URL('../src-tauri/src/xlsx.rs', import.meta.url), 'utf8')
const style = fs.readFileSync(new URL('../src-tauri/src/xlsx_style.rs', import.meta.url), 'utf8')
const ts = fs.readFileSync(new URL('../src/lib/fs.ts', import.meta.url), 'utf8')
const census = fs.readFileSync(new URL('../scripts/sheet-roundtrip.mjs', import.meta.url), 'utf8')

// 四处取证：读手 / 模型（两侧）/ 包槽 / 写手
check('读手抽 charset', style.includes('("fonts", "charset") => cur_font.charset'))
check('读手抽 scheme', style.includes('("fonts", "scheme") => cur_font.scheme'))
check('读手组装到 CellStyle', style.includes('charset: f.charset') && style.includes('scheme: f.scheme'))
check('Rust 模型有 charset/scheme', rs.includes('pub charset: Option<u8>') && rs.includes('pub scheme: Option<String>'))
check('has_any 纳入两字段', rs.includes('self.charset.is_some()') && rs.includes('self.scheme.is_some()'))
check('TS 模型同步', ts.includes('charset?: number') && ts.includes('scheme?: string'))
check('包槽 charset 接线', rs.includes('f.set_font_charset(cs)'))
check('包槽 scheme 接线', rs.includes('f.set_font_scheme(') && rs.includes('FontScheme::Headings'))
check('import FontScheme', rs.includes('use rust_xlsxwriter::{Color, FontScheme, Format, Workbook}'))

// 闭环测试在库（读写两枚）
check('读手闭环测试在库', style.includes('fn charset_scheme_read()'))
check('写手闭环测试在库', rs.includes('fn charset_scheme_write()'))

// 族表口径如实更新（不是"架构限制"了）
check('族表 charset 口径更新', census.includes('v0.248 读写闭环：被引用字体的 charset 已写回'))
check('族表 scheme 口径更新', census.includes('v0.248 读写闭环：被引用字体的 scheme'))
check('不再谎称未接线', !census.includes('crate 有 set_font_charset 但未接线') && !census.includes('crate 有 set_font_scheme 但未接线'))

// 真件账（临时目录，不入库）
const r09 = fs.readFileSync(new URL('../tmp/real-xlsx-r248/R09/sheet-roundtrip.md', import.meta.url), 'utf8')
check('真件 R09 保留数涨到 34', r09.includes('### 保留（34）'), (r09.match(/### 保留（\d+）/) || [])[0])
check('真件 charset 写出值出现 134', r09.includes('charset|val') && /charset\|val[^\n]*134/.test(r09))
check('真件 scheme 写出值出现 minor', /scheme\|val[^\n]*minor/.test(r09))

for (const n of ok) console.log(`  ✓ ${n}`)
for (const n of bad) console.log(`  ✗ ${n}`)
console.log(`\nxlsx charset/scheme：${ok.length} 通过 / ${bad.length} 失败`)
if (bad.length) process.exit(1)
