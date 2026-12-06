// v0.279 Writer 批注侧栏排序断言：锚点一次预扫 + 按 doc 缓存，排序不再逐比较器扫全文。
//
// 旧渲染在 sort 比较器里对 a/b 各调 findCommentAnchor，每张卡片再查一次；
// N 条批注每次重渲染要扫 O(N log N) 遍全文。这里钉住：
//   · commentAnchorsIn 与 findCommentAnchor 的「首个文字节点」口径一致；
//   · orderCommentsByAnchor 按位置稳定排序，孤儿批注排最后；
//   · DocEditor 的锚点/筛选/排序三层 useMemo 接线。

import fs from 'node:fs'
import { getSchema } from '@tiptap/core'
import { docExtensions } from '../src/lib/doc-schema.ts'
import { commentAnchorsIn, orderCommentsByAnchor } from '../src/lib/comment-extension.ts'

const ok = []
const bad = []
const check = (name, cond, extra = '') => (cond ? ok : bad).push(name + (extra ? ` — ${extra}` : ''))
const eq = (name, got, want) => check(name, JSON.stringify(got) === JSON.stringify(want), `得到 ${JSON.stringify(got)} / 期望 ${JSON.stringify(want)}`)
const read = (p) => fs.readFileSync(new URL(p, import.meta.url), 'utf8')

const schema = getSchema(docExtensions())
const cm = (cid) => schema.marks.comment.create({ cid })
const t = (text, cid) => schema.text(text, cid === undefined ? [] : [cm(cid)])
const p = (...content) => schema.node('paragraph', null, content)
const docOf = (...blocks) => schema.node('doc', null, blocks)

// ---- 1. 一次预扫的锚点口径 ----------------------------------------------
{
  const d = docOf(
    p(t('甲', 1)),
    p(t('乙', 2)),
    p(t('丙', 1)),
    p(t('无', undefined)),
  )
  const anchors = commentAnchorsIn(d)
  eq('两条不同批注各一枚锚点', anchors.size, 2)
  eq('cid 1 取第一个文字节点', anchors.get(1)?.text, '甲')
  const a1 = anchors.get(1)
  check('cid 1 的 end 等于 pos + 文字长度', !!a1 && a1.end - a1.pos === 1)
  check('cid 1 的位置早于 cid 2', (anchors.get(1)?.pos ?? Infinity) < (anchors.get(2)?.pos ?? -Infinity))
  eq('空文档没有锚点', commentAnchorsIn(docOf(p())).size, 0)
  eq('无批注文字不进索引', commentAnchorsIn(docOf(p(t('普通文字')))).size, 0)
}

// ---- 2. 非法 cid 不建索引 -----------------------------------------------
{
  const d = docOf(p(t('坏锚点', Number.NaN)))
  eq('NaN cid 被跳过', commentAnchorsIn(d).size, 0)
}

// ---- 3. 按锚点稳定排序，孤儿最后 ----------------------------------------
{
  const anchors = new Map([
    [1, { pos: 10 }],
    [2, { pos: 5 }],
    [3, { pos: 10 }],
  ])
  const comments = [{ id: 2 }, { id: 1 }, { id: 99 }, { id: 3 }]
  eq('按 pos 升序，同 pos 保序，孤儿最后', orderCommentsByAnchor(comments, anchors).map((c) => c.id), [2, 1, 3, 99])
  const allOrphans = [{ id: 4 }, { id: 5 }]
  eq('全孤儿保持原顺序', orderCommentsByAnchor(allOrphans, new Map()).map((c) => c.id), [4, 5])
  eq('空列表不炸', orderCommentsByAnchor([], anchors), [])
  check('不改输入数组', comments.map((c) => c.id).join(',') === '2,1,99,3')
}

// ---- 4. DocEditor 接线 --------------------------------------------------
{
  const ui = read('../src/components/DocEditor.tsx')
  check('引入一次预扫与 Map 排序',
    /commentAnchorsIn/.test(ui) && /orderCommentsByAnchor/.test(ui))
  check('锚点按 revDoc 缓存',
    /const commentAnchors = useMemo\(\(\) => \(revDoc \? commentAnchorsIn\(revDoc\) : new Map\(\)\), \[revDoc\]\)/.test(ui))
  check('筛选结果按条件缓存',
    /const shownComments = useMemo\([\s\S]{0,200}\[comments, cmOnlyOpen, cmAuthor, cmQuery, commentAnchors\],?\s*\)/.test(ui))
  check('排序结果按筛选/锚点缓存',
    /const shownCommentsSorted = useMemo\([\s\S]{0,160}orderCommentsByAnchor\(shownComments, commentAnchors\),?\s*\[shownComments, commentAnchors\],?\s*\)/.test(ui))
  check('侧栏渲染排序后的列表', /\{shownCommentsSorted\.map\(/.test(ui))
  check('卡片锚点直接查 Map', /const anchor = commentAnchors\.get\(c\.id\) \?\? null/.test(ui))
  check('比较器不再逐次调 findCommentAnchor',
    !/findCommentAnchor\(editor, [ab]\)/.test(ui) && !/findCommentAnchor\(editor, c\.id\)/.test(ui))
  check('定位批注仍用 findCommentAnchor', /const anchor = findCommentAnchor\(editor, cid\)/.test(ui))
  check('作者下拉也按 comments 缓存',
    /const cmAuthors = useMemo\(\(\) => Array\.from\(new Set\(comments\.map/.test(ui))
}

console.log(`通过 ${ok.length} 项` + (bad.length ? `，**失败 ${bad.length} 项**` : '，失败 0 项'))
for (const b of bad) console.log(`FAIL ${b}`)
if (bad.length) process.exitCode = 1
