// v0.250 守卫：文档比较「逐段细比」档（段数守卫 + 词级 diff，不误导）。
// 跑法：npx vite-node scripts/test-compare-fine.mjs

import fs from 'node:fs'
import { compareParagraphsResult, compareTextToHtml } from '../src/lib/revision-extension.ts'

const ok = []
const bad = []
const check = (n, c, extra = '') => (c ? ok : bad).push(n + (c || !extra ? '' : ` — ${extra}`))

const opts = { author: '甲', date: '2026-01-01' }

// ① 段数守卫：段数不同必须拒绝，不硬出错位结果
const unequal = compareParagraphsResult('甲\n乙', '甲\n乙\n丙', opts)
check('段数不同不可行', unequal.feasible === false && unequal.html === '' && unequal.changed === 0, JSON.stringify(unequal))
check('段数少也拒绝', compareParagraphsResult('甲\n乙\n丙', '甲\n乙', opts).feasible === false)

// ② 段数相同：未改的字不标红，只标改动处
const r = compareParagraphsResult('甲乙丙\n第二段', '甲X丙\n第二段', opts)
check('段数相同可行', r.feasible === true && r.changed === 1, JSON.stringify({ feasible: r.feasible, changed: r.changed }))
check('未改段不标红', r.html.includes('<p>第二段</p>') && !r.html.slice(r.html.indexOf('第二段') - 20).includes('rev'))
check('改动段标 del/ins', r.html.includes('data-rev="del"') && r.html.includes('data-rev="ins"'))
check('未改的字保留', r.html.includes('甲') && r.html.includes('丙'))

// ③ 与全文比较的差异：整段替换档对同样输入会标整段
const coarse = compareTextToHtml('甲乙丙\n第二段', '甲X丙\n第二段', opts)
check('两档都标一处', coarse.changed >= 1 && r.changed === 1)

// ④ 段内替换段数相同但多段改动：计数按段
const multi = compareParagraphsResult('甲\n乙\n丙', 'A\n乙\nC', opts)
check('多段改动计数为 2', multi.changed === 2 && multi.html.includes('<p>乙</p>'))

// ⑤ UI 接线
const ui = fs.readFileSync(new URL('../src/components/DocEditor.tsx', import.meta.url), 'utf8')
const lib = fs.readFileSync(new URL('../src/lib/revision-extension.ts', import.meta.url), 'utf8')
check('导入 compareParagraphsResult', ui.includes('compareTextToHtml, compareParagraphsResult'))
check('有细比开关 state', ui.includes('const [compareFine, setCompareFine] = useState(false)'))
check('面板有复选框', ui.includes('逐段细比') && ui.includes('type="checkbox"'))
check('预览按档分派', ui.includes('if (compareFine) {') && ui.includes('compareParagraphsResult(compareOld, compareNew, opts)'))
check('段数不同有提示', ui.includes('逐段细比只在两份文本段数相同时可用'))
check('用局部 changed 不用旧 state', ui.includes('let changed = 0') && ui.includes('if (!changed) setStatus'))
check('纯函数有 feasible 契约', lib.includes('compareParagraphsResult(') && lib.includes('feasible: false'))

// 旧守卫回归：compareTextToHtml 仍在
check('全文比较仍导出', lib.includes('export function compareTextToHtml('))

for (const n of ok) console.log(`  ✓ ${n}`)
for (const n of bad) console.log(`  ✗ ${n}`)
console.log(`\n逐段细比：${ok.length} 通过 / ${bad.length} 失败`)
if (bad.length) process.exit(1)
