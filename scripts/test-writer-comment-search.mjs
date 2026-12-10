// v0.300 守卫：Writer 批注侧栏的正文搜索。
//
// 搜索只收窄侧栏显示：与“只看未解决 / 按作者”取交集，不改批注对象、不进文档、
// 不影响定位/解决/删除。空条件仍返回原数组引用。

import fs from 'node:fs'
import { filterDocComments } from '../src/lib/docx.ts'

const ok = []
const bad = []
const check = (name, cond, extra = '') => (cond ? ok : bad).push(name + (extra ? ` — ${extra}` : ''))
const eq = (name, got, want) => check(name, JSON.stringify(got) === JSON.stringify(want), `得到 ${JSON.stringify(got)} / 期望 ${JSON.stringify(want)}`)
const read = (p) => fs.readFileSync(new URL(p, import.meta.url), 'utf8')

const CS = [
  { id: 1, author: '张三', text: '请核对预算表', resolved: false, date: '2026-12-01' },
  { id: 2, author: '张三', text: '格式已经改好', resolved: true },
  { id: 3, author: '李四', text: 'Budget 需要再算一遍', resolved: false },
  { id: 4, text: '请核对附件', resolved: true },
  { id: 5, author: '我', text: '没有正文吗', resolved: false },
]
const ids = (list) => list.map((c) => c.id)

// ---- 1. 空条件与边界 ---------------------------------------------------
{
  check('无 opts 返回原引用', filterDocComments(CS) === CS)
  check('空 opts 返回原引用', filterDocComments(CS, {}) === CS)
  check('空查询返回原引用', filterDocComments(CS, { query: '' }) === CS)
  check('纯空白查询返回原引用', filterDocComments(CS, { query: ' \t\n ' }) === CS)
  eq('空列表有查询仍空', filterDocComments([], { query: '预算' }), [])
  check('只有查询时返回新数组', filterDocComments(CS, { query: '预算' }) !== CS)
  eq('只有空白查询时仍按无条件处理', filterDocComments(CS, { query: '   ' }).length, CS.length)
}

// ---- 2. 正文匹配 -------------------------------------------------------
{
  eq('中文正文命中', ids(filterDocComments(CS, { query: '预算' })), [1])
  eq('大小写不敏感', ids(filterDocComments(CS, { query: 'budget' })), [3])
  eq('大写查询命中', ids(filterDocComments(CS, { query: 'BUDGET' })), [3])
  eq('首尾空白裁掉', ids(filterDocComments(CS, { query: '  附件  ' })), [4])
  eq('部分词命中', ids(filterDocComments(CS, { query: '核对' })), [1, 4])
  eq('无命中返回空', ids(filterDocComments(CS, { query: '不存在' })), [])
  eq('不搜作者名', ids(filterDocComments(CS, { query: '张三' })), [])
  eq('不搜日期', ids(filterDocComments(CS, { query: '2026-12-01' })), [])
  eq('不搜 id', ids(filterDocComments(CS, { query: '3' })), [])
}

// ---- 3. 与未解决 / 作者条件取交集 --------------------------------------
{
  eq('查询 + 只看未解决', ids(filterDocComments(CS, { query: '核对', openOnly: true })), [1])
  eq('查询 + 作者', ids(filterDocComments(CS, { query: '核对', author: '张三' })), [1])
  eq('查询 + 作者 + 未解决', ids(filterDocComments(CS, { query: '核对', author: '张三', openOnly: true })), [1])
  eq('查询 + 作者无交集', ids(filterDocComments(CS, { query: 'Budget', author: '张三' })), [])
  eq('空作者仍是全部作者', ids(filterDocComments(CS, { query: '核对', author: '' })), [1, 4])
  eq('无名作者归我仍可与查询取交集', ids(filterDocComments(CS, { query: '正文', author: '我' })), [5])
  eq('已解决批注也可被查询命中', ids(filterDocComments(CS, { query: '附件' })), [4])
}

// ---- 4. 顺序、引用与不修改输入 ----------------------------------------
{
  const hits = filterDocComments(CS, { query: '核' })
  eq('命中顺序保持', ids(hits), [1, 4])
  check('命中对象引用保留', hits.every((c) => CS.includes(c)))
  const before = JSON.stringify(CS)
  filterDocComments(CS, { query: '预算' })
  eq('不修改原数组与对象', JSON.stringify(CS), before)
  const query = { value: '  预算  ' }
  const text = query.value
  filterDocComments(CS, { query: text })
  eq('不修改查询串', query.value, '  预算  ')
  const frozen = Object.freeze(CS.map((c) => Object.freeze({ ...c })))
  eq('只读数组可用', ids(filterDocComments(frozen, { query: '核对' })), [1, 4])
}

// ---- 5. 元字符按字面 ---------------------------------------------------
{
  const weird = [
    { id: 1, text: '版本 A.B' },
    { id: 2, text: '版本 AXB' },
    { id: 3, text: '版本 A[1]' },
    { id: 4, text: '版本 (草稿)' },
  ]
  eq('点号按字面', ids(filterDocComments(weird, { query: 'A.B' })), [1])
  eq('方括号按字面', ids(filterDocComments(weird, { query: '[1]' })), [3])
  eq('圆括号按字面', ids(filterDocComments(weird, { query: '(草稿)' })), [4])
  eq('星号没有模式含义', ids(filterDocComments(weird, { query: '*' })), [])
  eq('问号没有模式含义', ids(filterDocComments(weird, { query: 'A?B' })), [])
}

// ---- 6. 接线：DocEditor -------------------------------------------------
{
  const src = read('../src/components/DocEditor.tsx')
  check('有批注查询状态', /const \[cmQuery, setCmQuery\] = useState\(''\)/.test(src))
  check('筛选函数收到 query 与锚文本', /filterDocComments\(comments, \{[\s\S]{0,160}query: cmQuery,[\s\S]{0,80}anchorText: commentAnchors/.test(src))
  check('shownComments 依赖查询与锚点', /const shownComments = useMemo\([\s\S]{0,200}\[comments, cmOnlyOpen, cmAuthor, cmQuery, commentAnchors\]/.test(src))
  check('搜索条只在有批注时显示', /comments\.length > 0[\s\S]{0,180}doc-comments-search/.test(src))
  check('输入框 placeholder', /placeholder="筛选批注内容\/原文"/.test(src))
  check('输入框 aria 标签', /aria-label="筛选批注内容或原文"/.test(src))
  check('Esc 先阻止默认再清空', /e\.key === 'Escape'[\s\S]{0,120}preventDefault\(\)[\s\S]{0,120}stopPropagation\(\)[\s\S]{0,120}setCmQuery\(''\)/.test(src))
  check('有清空按钮', /title="清空批注搜索"/.test(src) && /setCmQuery\(''\)/.test(src))
  check('批注删空后查询复位', /if \(comments\.length === 0\) setCmQuery\(''\)/.test(src))
  check('列表仍渲染排序后的 shownComments', /\{shownCommentsSorted\.map\(/.test(src))
  check('无匹配空态仍在', /没有符合筛选的批注/.test(src))
  check('定位 / 解决 / 删除入口未回退', /locateComment\(c\.id\)/.test(src) && /toggleResolved\(c\.id\)/.test(src) && /deleteComment\(c\.id\)/.test(src))
  check('搜索不改文档正文', !/cmQuery[\s\S]{0,80}patchMeta\(/.test(src))
}

// ---- 7. 样式 -----------------------------------------------------------
{
  const css = read('../src/components/DocEditor.css') + read('../src/components/Workspace.css')
  check('搜索行样式', /\.doc-comments-search \{/.test(css))
  check('输入占满余宽', /\.doc-comments-search \.tb-input \{[^}]*flex: 1/.test(css))
  check('清空按钮样式', /\.doc-comments-search-clear \{/.test(css))
  check('清空按钮 hover', /\.doc-comments-search-clear:hover \{/.test(css))
}

const total = ok.length + bad.length
console.log(`\nWriter 批注搜索：${ok.length}/${total} 通过`)
if (bad.length) {
  console.log('\n失败：')
  for (const b of bad) console.log(' - ' + b)
  process.exitCode = 1
}
