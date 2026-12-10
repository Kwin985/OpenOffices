// v0.252 守卫：页面设置面板接 pageNum（本节页码格式/起始页，读写链已完整）。
// 跑法：npx vite-node scripts/test-page-num-ui.mjs

import fs from 'node:fs'

const ok = []
const bad = []
const check = (n, c, extra = '') => (c ? ok : bad).push(n + (c || !extra ? '' : ` — ${extra}`))

const ui = fs.readFileSync(new URL('../src/components/DocPagePanel.tsx', import.meta.url), 'utf8')
const docx = fs.readFileSync(new URL('../src/lib/docx.ts', import.meta.url), 'utf8')
const model = fs.readFileSync(new URL('../src/lib/docx-light.ts', import.meta.url), 'utf8')
const test = fs.readFileSync(new URL('../scripts/test-docx-runprops.mjs', import.meta.url), 'utf8')

// ① 读写链本来就在（不是新造能力）
check('PageSetup 有 pageNum', model.includes('pageNum?: { fmt?: string; start?: number }'))
check('写手透传 pageNum', model.includes('...(p?.pageNum ? { pageNum: p.pageNum } : {})'))
check('旧守卫验过导入 fmt/start', test.includes("r.section?.pageNum?.fmt === 'lowerRoman'") && test.includes("r.section?.pageNum?.start === 3"))
check('旧守卫验过导出槽', test.includes("pageNum: { fmt: 'lowerRoman', start: 3 }"))

// ② UI 接线
check('格式下拉绑 page.pageNum.fmt', ui.includes('value={page.pageNum?.fmt'))
check('格式下拉写回 fmt', ui.includes('onPatch({ pageNum: { ...page.pageNum, fmt: e.target.value || undefined } })'))
check('枚举含罗马与字母', ['decimal', 'lowerRoman', 'upperRoman', 'lowerLetter', 'upperLetter'].every((v) => ui.includes(`value="${v}"`)))
check('起始页绑定', ui.includes('value={page.pageNum?.start'))
check('起始页清空给 undefined', ui.includes("start: e.target.value === '' || !Number.isFinite(v) || v < 1 ? undefined : Math.floor(v)"))
check('提示写回 w:pgNumType', ui.includes('写回 w:pgNumType/@w:fmt') && ui.includes('写回 w:pgNumType/@w:start'))
check('控件落在页面设置面板', ui.includes('className="doc-pg-panel"') && ui.indexOf('value={page.pageNum?.fmt') > ui.indexOf('className="doc-pg-panel"'))

// ③ 纯语义：空串/非法值清空，合法正整数取整
const startOf = (raw) => {
  const v = Number(raw)
  return raw === '' || !Number.isFinite(v) || v < 1 ? undefined : Math.floor(v)
}
check('空串清空起始页', startOf('') === undefined)
check('0 清空', startOf('0') === undefined)
check('小数取整', startOf('3.7') === 3)
check('正常值保留', startOf('12') === 12)

for (const n of ok) console.log(`  ✓ ${n}`)
for (const n of bad) console.log(`  ✗ ${n}`)
console.log(`\n页码设置 UI：${ok.length} 通过 / ${bad.length} 失败`)
if (bad.length) process.exit(1)
