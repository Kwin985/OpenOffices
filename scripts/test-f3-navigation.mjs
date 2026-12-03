// v0.260 守卫：三处 F3/Shift+F3 查找导航（Ppt 焦点 bug 修复 + Writer/PDF 补齐）。
// 跑法：npx vite-node scripts/test-f3-navigation.mjs

import fs from 'node:fs'

const ok = []
const bad = []
const check = (n, c, extra = '') => (c ? ok : bad).push(n + (c || !extra ? '' : ` — ${extra}`))

const ppt = fs.readFileSync(new URL('../src/components/PptEditor.tsx', import.meta.url), 'utf8')
const doc = fs.readFileSync(new URL('../src/components/DocEditor.tsx', import.meta.url), 'utf8')
const pdf = fs.readFileSync(new URL('../src/components/PdfViewer.tsx', import.meta.url), 'utf8')

// ① Ppt：F3 必须在输入框守卫之前（否则 Ctrl+F 聚焦后永远不触发）
const guard = ppt.indexOf("if (tag === 'input' || tag === 'textarea') return")
const f3 = ppt.indexOf("e.key === 'F3'", guard - 400)
check('Ppt F3 在 focus 守卫之前', f3 > 0 && f3 < guard, `f3=${f3} guard=${guard}`)
check('Ppt Shift+F3 上一条', ppt.includes('frGoto(frIdx + (e.shiftKey ? -1 : 1))'))
check('Ppt F3 有 hits 守卫', ppt.includes("showFind && frHits.length && e.key === 'F3'"))
check('Ppt 注释记了根因', ppt.includes('v0.260 修'))
check('Ppt 全局变量已声明', ppt.includes('const tag = (document.activeElement?.tagName'))

// ② Writer：全局 effect + findNext/findPrev
const wEffect = doc.indexOf('v0.260：全局 F3/Shift+F3')
check('Writer 有全局 F3 effect', wEffect > 0)
const wBlock = doc.slice(wEffect, wEffect + 500)
check('Writer F3 判 frQ', wBlock.includes("e.key !== 'F3' || !frQ"))
check('Writer Shift+F3 用 findPrev', wBlock.includes('findPrev()') && wBlock.includes('findNext()'))
check('Writer 挂 window keydown', wBlock.includes("window.addEventListener('keydown', key)"))

// ③ PDF：F3 用 ref 读最新状态
check('PDF F3 分支', pdf.includes("e.key === 'F3' && searchOpenRef.current && matchesRef.current.length"))
check('PDF gotoMatchRef', pdf.includes('const gotoMatchRef = useRef(gotoMatch)') && pdf.includes('gotoMatchRef.current = gotoMatch'))
check('PDF Shift+F3 传 -1', pdf.includes('gotoMatchRef.current(e.shiftKey ? -1 : 1)'))

// ④ 外壳 Ctrl+S 不受影响（回归锚点）
const app = fs.readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8')
check('Ctrl+S 仍由外壳统一处理', app.includes("k === 's' && v === 'workspace'"))

for (const n of ok) console.log(`  ✓ ${n}`)
for (const n of bad) console.log(`  ✗ ${n}`)
console.log(`\nF3 导航：${ok.length} 通过 / ${bad.length} 失败`)
if (bad.length) process.exit(1)
