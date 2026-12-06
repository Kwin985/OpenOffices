// v0.302 守卫：Writer 批注搜索把“首个锚文本”纳入匹配面。
//
// 批注正文与原文经常不是同一句话：用户记得被批注的段落，却未必记得批注里写了什么。
// 这里钉住纯函数匹配面、与未解决/作者交集，以及 DocEditor 把 commentAnchors 传进去；
// 不改批注对象、不改正文、不影响定位/解决/删除。

import fs from 'node:fs'
import { filterDocComments } from '../src/lib/docx.ts'

const ok = []
const bad = []
const check = (name, cond, extra = '') => (cond ? ok : bad).push(name + (extra ? ` — ${extra}` : ''))
const eq = (name, got, want) => check(name, JSON.stringify(got) === JSON.stringify(want), `得到 ${JSON.stringify(got)} / 期望 ${JSON.stringify(want)}`)
const read = (p) => fs.readFileSync(new URL(p, import.meta.url), 'utf8')

const CS = [
  { id: 1, author: '张三', text: '请确认这一段', resolved: false },
  { id: 2, author: '张三', text: '已解决的意见', resolved: true },
  { id: 3, author: '李四', text: '待办三', resolved: false },
  { id: 4, text: '孤儿批注', resolved: false },
]
const ANCHORS = new Map([
  [1, { text: '预算段落原文' }],
  [2, { text: '旧结论原文' }],
  [3, { text: '附件清单' }],
])
const ids = (list) => list.map((c) => c.id)

// ---- 1. 空条件与边界 ---------------------------------------------------
{
  check('无 anchorText 空查询原引用', filterDocComments(CS, { query: '' }) === CS)
  check('带 anchorText 空查询原引用', filterDocComments(CS, { query: '', anchorText: ANCHORS }) === CS)
  check('带 anchorText 纯空白原引用', filterDocComments(CS, { query: '  ', anchorText: ANCHORS }) === CS)
  eq('空批注列表有锚查询仍空', filterDocComments([], { query: '预算', anchorText: ANCHORS }), [])
  check('只有锚查询返回新数组', filterDocComments(CS, { query: '预算', anchorText: ANCHORS }) !== CS)
}

// ---- 2. 锚文本匹配 -----------------------------------------------------
{
  eq('锚文本中文命中', ids(filterDocComments(CS, { query: '预算', anchorText: ANCHORS })), [1])
  eq('锚文本英文大小写不敏感', ids(filterDocComments(CS, { query: 'budget', anchorText: new Map([[1, { text: 'Budget Section' }]]) })), [1])
  eq('锚文本大小写不敏感', ids(filterDocComments(CS, { query: '附件清单', anchorText: ANCHORS })), [3])
  eq('锚文本部分词命中', ids(filterDocComments(CS, { query: '清单', anchorText: ANCHORS })), [3])
  eq('锚文本首尾空白裁掉', ids(filterDocComments(CS, { query: '  预算  ', anchorText: ANCHORS })), [1])
  eq('无 anchorText 时锚文本不参与', ids(filterDocComments(CS, { query: '预算' })), [])
  eq('孤儿批注没有锚文本不命中', ids(filterDocComments(CS, { query: '孤儿', anchorText: ANCHORS })), [4])
  eq('锚文本无命中返回空', ids(filterDocComments(CS, { query: '不存在', anchorText: ANCHORS })), [])
}

// ---- 3. 正文与锚文本合并 ----------------------------------------------
{
  eq('正文命中保留', ids(filterDocComments(CS, { query: '待办三', anchorText: ANCHORS })), [3])
  eq('正文与锚文本同时命中不重复', ids(filterDocComments(CS, { query: '段落', anchorText: ANCHORS })), [1])
  eq('已解决批注也可按锚文本命中', ids(filterDocComments(CS, { query: '旧结论', anchorText: ANCHORS })), [2])
  eq('查询不搜作者', ids(filterDocComments(CS, { query: '张三', anchorText: ANCHORS })), [])
}

// ---- 4. 与未解决/作者取交集 --------------------------------------------
{
  eq('锚查询 + 未解决', ids(filterDocComments(CS, { query: '预算', openOnly: true, anchorText: ANCHORS })), [1])
  eq('锚查询 + 已解决', ids(filterDocComments(CS, { query: '旧结论', openOnly: true, anchorText: ANCHORS })), [])
  eq('锚查询 + 作者', ids(filterDocComments(CS, { query: '附件', author: '李四', anchorText: ANCHORS })), [3])
  eq('锚查询 + 错作者', ids(filterDocComments(CS, { query: '附件', author: '张三', anchorText: ANCHORS })), [])
  eq('锚查询 + 未解决 + 作者', ids(filterDocComments(CS, { query: '清单', author: '李四', openOnly: true, anchorText: ANCHORS })), [3])
  eq('空作者仍是全部作者', ids(filterDocComments(CS, { query: '原文', author: '', anchorText: ANCHORS })), [1, 2])
}

// ---- 5. 顺序、引用与不修改输入 ----------------------------------------
{
  const hits = filterDocComments(CS, { query: '原文', anchorText: ANCHORS })
  eq('命中顺序保持', ids(hits), [1, 2])
  check('命中对象引用保留', hits.every((c) => CS.includes(c)))
  const before = JSON.stringify(CS)
  const anchorBefore = JSON.stringify([...ANCHORS])
  filterDocComments(CS, { query: '预算', anchorText: ANCHORS })
  eq('不修改批注数组', JSON.stringify(CS), before)
  eq('不修改锚点 Map', JSON.stringify([...ANCHORS]), anchorBefore)
  const frozen = Object.freeze(CS.map((c) => Object.freeze({ ...c })))
  eq('只读批注数组可用', ids(filterDocComments(frozen, { query: '清单', anchorText: ANCHORS })), [3])
  const noText = new Map([[1, {}], [2, { text: undefined }]])
  eq('锚点对象 text 可缺省', ids(filterDocComments(CS, { query: '原文', anchorText: noText })), [])
}

// ---- 6. 元字符按字面 ---------------------------------------------------
{
  const weird = [
    { id: 1, text: '正文' },
    { id: 2, text: '正文' },
  ]
  const anchors = new Map([
    [1, { text: '版本 A.B' }],
    [2, { text: '版本 AXB' }],
  ])
  eq('锚文本点号按字面', ids(filterDocComments(weird, { query: 'A.B', anchorText: anchors })), [1])
  eq('锚文本星号没有模式含义', ids(filterDocComments(weird, { query: '*', anchorText: anchors })), [])
}

// ---- 7. 接线：DocEditor -------------------------------------------------
{
  const src = read('../src/components/DocEditor.tsx')
  check('筛选函数传 anchorText', /filterDocComments\(comments, \{[\s\S]{0,180}anchorText: commentAnchors/.test(src))
  check('shownComments 依赖 commentAnchors', /\[comments, cmOnlyOpen, cmAuthor, cmQuery, commentAnchors\]/.test(src))
  check('commentAnchors 在 shownComments 之前定义', src.indexOf('const commentAnchors') < src.indexOf('const shownComments'))
  check('placeholder 说明正文/原文', /placeholder="筛选批注内容\/原文"/.test(src))
  check('aria 说明正文/原文', /aria-label="筛选批注内容或原文"/.test(src))
  check('title 说明正文/原文', /按批注正文或原文筛选/.test(src))
  check('存盘只走原 comments 数组', !/patchMeta\(\{ comments: shownComments/.test(src))
  check('定位 / 解决 / 删除入口未回退', /locateComment\(c\.id\)/.test(src) && /toggleResolved\(c\.id\)/.test(src) && /deleteComment\(c\.id\)/.test(src))
}

const total = ok.length + bad.length
console.log(`\nWriter 批注锚文本搜索：${ok.length}/${total} 通过`)
if (bad.length) {
  console.log('\n失败：')
  for (const b of bad) console.log(' - ' + b)
  process.exitCode = 1
}
