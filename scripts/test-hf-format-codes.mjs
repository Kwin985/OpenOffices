// v0.257 守卫：页眉页脚字号/字体格式码不再被校验层误拦（真硬伤修复）。
// 跑法：npx vite-node scripts/test-hf-format-codes.mjs

import fs from 'node:fs'
import { hfStrayAmpersands, HF_CODES } from '../src/lib/sheet-print-ui.ts'

const ok = []
const bad = []
const check = (n, c, extra = '') => (c ? ok : bad).push(n + (c || !extra ? '' : ` — ${extra}`))

// ① 校验层：合法码不算 stray
check('纯文本无 stray', hfStrayAmpersands('普通文字') === 0)
check('页码码合法', hfStrayAmpersands('第 &P 页') === 0)
check('字号码 &12 合法（旧版误拦）', hfStrayAmpersands('&12标题') === 0, String(hfStrayAmpersands('&12标题')))
check('字号码 &9 合法', hfStrayAmpersands('&9正文') === 0)
check('字体码 &"宋体" 合法（旧版误拦）', hfStrayAmpersands('&"宋体"标题') === 0, String(hfStrayAmpersands('&"宋体"标题')))
check('字体码带体 &"Arial,Bold" 合法', hfStrayAmpersands('&"Arial,Bold"X') === 0)
check('混合码合法', hfStrayAmpersands('&"宋体"&12第 &P 页') === 0, String(hfStrayAmpersands('&"宋体"&12第 &P 页')))

// ② 真正的 stray 仍要报（不能因为放宽就全放过）
check('裸 & 仍 stray', hfStrayAmpersands('甲&乙') === 1)
check('未知双码仍 stray', hfStrayAmpersands('&Q') === 1)
check('未闭合字体码仍 stray', hfStrayAmpersands('&"宋体') === 1, String(hfStrayAmpersands('&"宋体')))
check('字面 && 合法', hfStrayAmpersands('A&&B') === 0)

// ③ 与解析层同口径：校验放过的内容 parseHf 真能解析出字号/字体
const setup = fs.readFileSync(new URL('../src/lib/sheet-print-setup.ts', import.meta.url), 'utf8')
check('parseHf 认字体码', setup.includes('cur.font = fam.slice(0, 64)'))
check('parseHf 认字号码', setup.includes('/[0-9]/.test(code)') && setup.includes('cur.pt = Number(n)'))

// ④ 面板按钮
check('格式码含字号', HF_CODES.some((c) => c.code === '&12'))
check('格式码含字体', HF_CODES.some((c) => c.code === '&"宋体"'))
const ui = fs.readFileSync(new URL('../src/components/SheetPrintPanel.tsx', import.meta.url), 'utf8')
check('面板渲染 HF_CODES 按钮', ui.includes('HF_CODES.map'))

for (const n of ok) console.log(`  ✓ ${n}`)
for (const n of bad) console.log(`  ✗ ${n}`)
console.log(`\n页眉页脚格式码：${ok.length} 通过 / ${bad.length} 失败`)
if (bad.length) process.exit(1)
