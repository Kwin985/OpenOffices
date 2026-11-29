// v0.244 守卫：结构化邮件合并（PM JSON 级替换，格式保留）。
// 跑法：npx vite-node scripts/test-merge-structured.mjs

import fs from 'node:fs'
import { mergeDocJson, mergeFieldsOfDoc } from '../src/lib/templates.ts'

const ok = []
const bad = []
const check = (n, c, extra = '') => (c ? ok : bad).push(n + (c || !extra ? '' : ` — ${extra}`))

// 带 marks / attrs / 表格 / 图片的模板树
const template = {
  type: 'doc',
  content: [
    {
      type: 'paragraph',
      attrs: { paragraphId: 'p1' },
      content: [
        { type: 'text', text: '尊敬的' },
        { type: 'text', text: '«姓名»', marks: [{ type: 'bold' }, { type: 'textStyle', attrs: { color: 'red' } }] },
        { type: 'text', text: '：您在' },
        { type: 'text', text: '«部门»', marks: [{ type: 'underline' }] },
        { type: 'text', text: '。' },
      ],
    },
    {
      type: 'table',
      attrs: { cols: 2 },
      content: [{
        type: 'tableRow',
        content: [{
          type: 'tableCell',
          content: [{ type: 'paragraph', content: [{ type: 'text', text: '分数 «分数»' }] }],
        }],
      }],
    },
    { type: 'image', attrs: { src: 'data:image/png;base64,AAA', alt: '«姓名»的头像' } },
  ],
}
const frozen = JSON.parse(JSON.stringify(template))
const row = { 姓名: '张三', 部门: '研发', 分数: '90' }
const merged = mergeDocJson(template, row)

// ① 格式保留
check('粗体 mark 保留', merged.content[0].content[1].marks?.[0]?.type === 'bold')
check('颜色 mark attrs 保留', merged.content[0].content[1].marks?.[1]?.attrs?.color === 'red')
check('下划线 mark 保留', merged.content[0].content[3].marks?.[0]?.type === 'underline')
check('段落 attrs 保留', merged.content[0].attrs?.paragraphId === 'p1')
check('表格结构保留', merged.content[1].type === 'table' && merged.content[1].attrs?.cols === 2)
check('表格内文本替换', JSON.stringify(merged.content[1]).includes('分数 90'))
check('图片节点保留', merged.content[2].type === 'image' && merged.content[2].attrs?.src === frozen.content[2].attrs.src)

// ② 替换正确
const texts = []
const walk = (n) => { if (n.type === 'text') texts.push(n.text); n.content?.forEach(walk) }
walk(merged)
check('全部占位符已换', texts.every((t) => !/«/.test(t)), JSON.stringify(texts))
check('文本顺序不变', texts[0] === '尊敬的' && texts[1] === '张三' && texts[2] === '：您在' && texts[3] === '研发')
check('缺失列保留占位', JSON.stringify(mergeDocJson(template, { 姓名: '李四' })).includes('«部门»'))

// ③ 不可变：多份共享模板树，绝不改入参
check('入参逐字节未动', JSON.stringify(template) === JSON.stringify(frozen))
const second = mergeDocJson(template, { 姓名: '王五', 部门: '市场', 分数: '85' })
check('两份结果互不影响', JSON.stringify(second).includes('王五') && !JSON.stringify(second).includes('张三'))
check('首份未被第二份改写', JSON.stringify(merged).includes('张三'))

// ④ 字段收集（树口径）
check('收集树内占位符', JSON.stringify(mergeFieldsOfDoc(template)) === JSON.stringify(['姓名', '部门', '分数']), JSON.stringify(mergeFieldsOfDoc(template)))

// ⑤ UI 已接结构化路径
const ui = fs.readFileSync(new URL('../src/components/DocEditor.tsx', import.meta.url), 'utf8')
check('UI 用 getJSON 取模板', ui.includes('const doc = editor.getJSON()'))
check('UI 用 mergeDocJson 生成每份', ui.includes('const content = mergeDocJson(doc, src.rows[i])'))
check('UI 不再 split 纯文本重建', !ui.includes("results[i].split('\\n')"))
check('状态告知格式保留', ui.includes('格式已保留'))

for (const n of ok) console.log(`  ✓ ${n}`)
for (const n of bad) console.log(`  ✗ ${n}`)
console.log(`\n结构化邮件合并：${ok.length} 通过 / ${bad.length} 失败`)
if (bad.length) process.exit(1)
