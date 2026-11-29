// v0.246 守卫：文档比较「从文件载入」（分派 + UI 接线）。
// 跑法：npx vite-node scripts/test-compare-load.mjs

import fs from 'node:fs'
import { compareTextFromSource } from '../src/lib/templates.ts'

const ok = []
const bad = []
const check = (n, c, extra = '') => (c ? ok : bad).push(n + (c || !extra ? '' : ` — ${extra}`))

// ① 分派口径
const odocRaw = JSON.stringify({
  app: 'openoffices', kind: 'doc', version: 1,
  content: { type: 'doc', content: [
    { type: 'paragraph', content: [{ type: 'text', text: '第一段' }] },
    { type: 'paragraph', content: [{ type: 'text', text: '第二段' }] },
  ] },
})
check('.odoc → 段落文本', compareTextFromSource(odocRaw, 'a.odoc') === '第一段\n第二段', compareTextFromSource(odocRaw, 'a.odoc'))
check('.OC 大写也识别', compareTextFromSource(odocRaw, 'A.ODOC') === '第一段\n第二段')
check('.odoc 坏件 → 空串', compareTextFromSource('{bad', 'a.odoc') === '')

const html = '<h1>标题</h1><p>甲<b>乙</b></p><p>丙</p>'
check('.docx → HTML 转纯文本保段落', compareTextFromSource(html, 'a.docx') === '标题\n甲乙\n丙', compareTextFromSource(html, 'a.docx'))
check('.odt → 同口径', compareTextFromSource(html, 'a.odt') === '标题\n甲乙\n丙')

check('.txt 原样', compareTextFromSource('甲\n乙', 'a.txt') === '甲\n乙')
check('.md 原样', compareTextFromSource('# 标题\n正文', 'a.md') === '# 标题\n正文')
check('无扩展名原样', compareTextFromSource('裸文本', 'README') === '裸文本')

// ② UI 接线
const ui = fs.readFileSync(new URL('../src/components/DocEditor.tsx', import.meta.url), 'utf8')
check('两个载入按钮', ui.includes('载入原文…') && ui.includes('载入改稿…'))
check('compareLoad 分 old/new', ui.includes("compareLoad('old')") && ui.includes("compareLoad('new')"))
check('docx 分支用产品读手', ui.includes('docxToHtml(await readBytes(p))'))
check('odt 分支用产品读手', ui.includes('odtToHtml(await readBytes(p))'))
check('载入后清掉旧预览', ui.includes('setCompareHtml(\'\')'))
check('状态提示哪一份已载入', ui.includes("作为${slot === 'old' ? '原文' : '改后文本'}"))

const fsSrc = fs.readFileSync(new URL('../src/lib/fs.ts', import.meta.url), 'utf8')
check('pickSubDocs 区分用途', fsSrc.includes("kind: 'sub' | 'compare' = 'sub'"))
check('主控仍只选 odoc/docx 且多选', fsSrc.includes("kind === 'sub' ? ['odoc', 'docx']") && fsSrc.includes("multiple: kind === 'sub'"))
check('比较单选且含 odt/txt', fsSrc.includes("multiple: kind === 'sub'") && fsSrc.includes("'odt', 'txt', 'md'"))

for (const n of ok) console.log(`  ✓ ${n}`)
for (const n of bad) console.log(`  ✗ ${n}`)
console.log(`\n比较文件载入：${ok.length} 通过 / ${bad.length} 失败`)
if (bad.length) process.exit(1)
