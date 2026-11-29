// v0.245 守卫：主控文档结构化展开（保留格式）+ HTML→PM 转换。
// 跑法：npx vite-node scripts/test-master-structured.mjs

import fs from 'node:fs'
import { docContentFromOdoc, mergeMasterDocs } from '../src/lib/templates.ts'
import { htmlToDocNodes } from '../src/lib/doc-feed.ts'

const ok = []
const bad = []
const check = (n, c, extra = '') => (c ? ok : bad).push(n + (c || !extra ? '' : ` — ${extra}`))

const odoc = (content) => JSON.stringify({ app: 'openoffices', kind: 'doc', version: 1, content, meta: {} })

// ① .odoc 结构化读取
const rich = { type: 'doc', content: [
  { type: 'heading', attrs: { level: 1 }, content: [{ type: 'text', text: '标题', marks: [{ type: 'bold' }] }] },
  { type: 'table', content: [{ type: 'tableRow', content: [{ type: 'tableCell', content: [{ type: 'paragraph', content: [{ type: 'text', text: '格' }] }] }] }] },
] }
check('odoc 结构化读取', JSON.stringify(docContentFromOdoc(odoc(rich))) === JSON.stringify(rich))
check('坏 JSON → null', docContentFromOdoc('{bad') === null)
check('非 odoc → null', docContentFromOdoc(JSON.stringify({ app: 'x', kind: 'doc', content: rich })) === null)
check('content 不是 doc → null', docContentFromOdoc(JSON.stringify({ app: 'openoffices', kind: 'doc', content: { type: 'p' } })) === null)

// ② 多树合并：格式保留 + 空段分隔 + 不改入参
const a = { type: 'doc', content: [{ type: 'paragraph', attrs: { id: 'a' }, content: [{ type: 'text', text: '甲', marks: [{ type: 'bold' }] }] }] }
const b = { type: 'doc', content: [{ type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: '乙' }] }] }
const frozen = JSON.stringify([a, b])
const merged = mergeMasterDocs([a, b])
check('合并保 attrs', merged.content[0].attrs?.id === 'a')
check('合并保 marks', merged.content[0].content[0].marks?.[0]?.type === 'bold')
check('合并保 heading 层级', merged.content[2].type === 'heading' && merged.content[2].attrs?.level === 2)
check('中间插空段', merged.content[1].type === 'paragraph' && !merged.content[1].content)
check('空文档不插分隔', mergeMasterDocs([a, { type: 'doc', content: [] }]).content.length === 2)
check('入参未动', JSON.stringify([a, b]) === frozen)
check('空清单返回空 doc', JSON.stringify(mergeMasterDocs([])) === JSON.stringify({ type: 'doc', content: [] }))

// ③ HTML→PM：格式真的落到节点上（linkedom 模拟浏览器 document）
const { getSchema } = await import('@tiptap/core')
const { docExtensions } = await import('../src/lib/doc-schema.ts')
const { parseHTML } = await import('linkedom')
const schema = getSchema(docExtensions())
const dom = parseHTML('<html><body></body></html>').document
const html = '<h1>大标题</h1><p>普通 <strong>粗体</strong> 与 <em>斜体</em></p><table><tr><td>格A</td></tr></table>'
const nodes = htmlToDocNodes(html, schema, dom)
const flat = JSON.stringify(nodes)
check('HTML→PM 出 heading', nodes[0]?.type === 'heading' && nodes[0].attrs?.level === 1)
check('HTML→PM 保粗体', flat.includes('"bold"') && flat.includes('粗体'))
check('HTML→PM 保斜体', flat.includes('"italic"'))
check('HTML→PM 保表格', flat.includes('"table"') && flat.includes('格A'))
check('空 HTML 返回空数组', htmlToDocNodes('', schema, dom).length === 0)

// ④ 端到端：两份结构化子文档合并后的树
const second = { type: 'doc', content: htmlToDocNodes('<p>乙文 <strong>加粗</strong></p>', schema, dom) }
const e2e = mergeMasterDocs([docContentFromOdoc(odoc(rich)), second])
check('端到端保留首份表格', JSON.stringify(e2e).includes('"table"'))
check('端到端保留次份粗体', JSON.stringify(e2e).includes('加粗') && JSON.stringify(e2e).includes('"bold"'))

// ⑤ UI 接线
const ui = fs.readFileSync(new URL('../src/components/DocEditor.tsx', import.meta.url), 'utf8')
check('UI 用 docContentFromOdoc', ui.includes('docContentFromOdoc(await readText(p))'))
check('UI 用保真读手 + htmlToDocNodes', ui.includes('docxToHtmlFidelity(bytes, 0, zipSession)') && ui.includes('htmlToDocNodes(html, editor.schema, document)'))
check('UI 用 mergeMasterDocs', ui.includes('mergeMasterDocs(parts)'))
check('状态告知格式保留', ui.includes('格式已保留'))

for (const n of ok) console.log(`  ✓ ${n}`)
for (const n of bad) console.log(`  ✗ ${n}`)
console.log(`\n主控结构化展开：${ok.length} 通过 / ${bad.length} 失败`)
if (bad.length) process.exit(1)
