// v0.306 守卫：Writer 批注筛选的一键重置与生效项计数。
//
// 查询、作者、只看未解决可叠加；侧栏要能一眼知道有几项在生效，并一次复位。
// 计数是纯函数，重置只动 UI 状态，不碰文档里的批注。

import fs from 'node:fs'
import { docCommentFilterCount, filterDocComments } from '../src/lib/docx.ts'

const ok = []
const bad = []
const check = (name, cond, extra = '') => (cond ? ok : bad).push(name + (extra ? ` — ${extra}` : ''))
const eq = (name, got, want) => check(name, JSON.stringify(got) === JSON.stringify(want), `得到 ${JSON.stringify(got)} / 期望 ${JSON.stringify(want)}`)
const read = (p) => fs.readFileSync(new URL(p, import.meta.url), 'utf8')

const comments = [
  { id: 1, text: '预算高了', author: '张三', resolved: false },
  { id: 2, text: '这页可以', author: '李四', resolved: true },
  { id: 3, text: '预算再核', author: '张三', resolved: true },
]

// ---- 1. 计数 -----------------------------------------------------------
{
  eq('空对象 0 项', docCommentFilterCount({}), 0)
  eq('缺省参数 0 项', docCommentFilterCount(), 0)
  eq('只看未解决 1 项', docCommentFilterCount({ openOnly: true }), 1)
  eq('作者 1 项', docCommentFilterCount({ author: '张三' }), 1)
  eq('查询 1 项', docCommentFilterCount({ query: '预算' }), 1)
  eq('三项叠加 3 项', docCommentFilterCount({ openOnly: true, author: '张三', query: '预算' }), 3)
  eq('空白查询不算', docCommentFilterCount({ query: ' \t\n ' }), 0)
  eq('空白作者不算', docCommentFilterCount({ author: '  ' }), 0)
  eq('空字符串作者不算', docCommentFilterCount({ author: '' }), 0)
  eq('空白查询 + 空作者 0 项', docCommentFilterCount({ author: '', query: '  ' }), 0)
  eq('openOnly=false 不算', docCommentFilterCount({ openOnly: false }), 0)
  eq('anchorText 不算筛选条件', docCommentFilterCount({ anchorText: new Map() }), 0)
  eq('非空查询两侧空白不影响计数', docCommentFilterCount({ query: '  预算  ' }), 1)
}

// ---- 2. 与 filterDocComments 的口径一致 -------------------------------
{
  const base = { openOnly: false, author: '', query: '' }
  eq('空条件返回原引用', filterDocComments(comments, base) === comments, true)
  const all = { openOnly: true, author: '张三', query: '预算' }
  eq('组合筛选命中 1 条', filterDocComments(comments, all).map((c) => c.id), [1])
  eq('组合筛选计 3 项', docCommentFilterCount(all), 3)
  eq('只看未解决命中 2 条', filterDocComments(comments, { openOnly: true }).map((c) => c.id), [1])
  eq('按作者命中 2 条', filterDocComments(comments, { author: '张三' }).map((c) => c.id), [1, 3])
  eq('查询命中 2 条', filterDocComments(comments, { query: '预算' }).map((c) => c.id), [1, 3])
  eq('空条件不计项', docCommentFilterCount(base), 0)
  eq('组合筛选不修改批注', comments.map((c) => c.text), ['预算高了', '这页可以', '预算再核'])
  const reset = { openOnly: false, author: '', query: '' }
  eq('重置后恢复全部', filterDocComments(comments, reset).length, 3)
  eq('重置后 0 项', docCommentFilterCount(reset), 0)
}

// ---- 3. 接线：DocEditor ------------------------------------------------
{
  const src = read('../src/components/DocEditor.tsx')
  const css = read('../src/components/DocEditor.css') + read('../src/components/Workspace.css')
  check('引入计数函数', /docCommentFilterCount,/.test(src))
  check('计数走同一组状态', /const cmFilterCount = docCommentFilterCount\(\{ openOnly: cmOnlyOpen, author: cmAuthor, query: cmQuery \}\)/.test(src))
  check('重置函数存在', /const resetCommentFilters = \(\) => \{[\s\S]{0,180}setCmOnlyOpen\(false\)[\s\S]{0,120}setCmAuthor\(''\)[\s\S]{0,120}setCmQuery\(''\)[\s\S]{0,40}\}/.test(src))
  check('筛选条有重置按钮', /cmFilterCount > 0 && \([\s\S]{0,200}className="tb-btn doc-comments-reset"[\s\S]{0,200}重置筛选 \(\{cmFilterCount\}\)/.test(src))
  check('重置按钮 title 说明三项', /title="重置批注筛选：清空搜索、作者与只看未解决"/.test(src))
  check('重置按钮调用重置函数', /onClick=\{resetCommentFilters\}/.test(src))
  check('空态也提供重置', /没有符合筛选的批注[\s\S]{0,240}cmFilterCount > 0[\s\S]{0,240}重置筛选 \(\{cmFilterCount\}\)/.test(src))
  check('空态重置调用同一函数', /doc-comment-empty[\s\S]{0,500}onClick=\{resetCommentFilters\}/.test(src))
  check('仍只影响侧栏显示', /filterDocComments\(comments, \{[\s\S]{0,160}anchorText: commentAnchors/.test(src))
  check('重置不改文档批注', /resetCommentFilters = \(\) => \{[\s\S]{0,220}\}/.test(src) && !/resetCommentFilters = \(\) => \{[\s\S]{0,220}(setComments|deleteComment|updateComment)/.test(src))
  check('重置按钮有不抢宽样式', /\.doc-comments-tools \.doc-comments-reset \{[^}]*flex: 0 0 auto/.test(css))
  check('空态可换行', /\.doc-comment-empty \{[^}]*display: flex[^}]*flex-wrap: wrap/.test(css))
}

console.log(`\nWriter 批注筛选重置：${ok.length}/${ok.length + bad.length} 通过`)
if (bad.length) {
  console.log('\n失败：')
  for (const b of bad) console.log(' - ' + b)
  process.exitCode = 1
}
