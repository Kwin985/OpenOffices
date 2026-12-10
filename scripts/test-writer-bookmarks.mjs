// v0.287 Writer 书签：纯函数（拆载荷 / 清单合并 / 唯一 id）+ 侧栏接线 + CSS。
//
// 书签在 PM 里是 text 上的 bookmark mark，name 存 "名字;源件 id"。本轮不新造
// schema，只把已有 mark 组织成能跳转/删除的清单；新建书签由 nextBookmarkId
// 分配唯一数字，交给 v0.186 的 docx id 回填链。

import fs from 'node:fs'
import JSZip from 'jszip'
import { getSchema } from '@tiptap/core'
import { docExtensions } from '../src/lib/doc-schema.ts'
import { prosemirrorToDocxBytes } from '../src/lib/docx.ts'
import {
  bookmarkParts,
  bookmarkNameOf,
  bookmarkNameError,
  isInternalBookmark,
  bookmarksOf,
  nextBookmarkId,
} from '../src/lib/bookmarks.ts'

const ok = []
const bad = []
const check = (name, cond, extra = '') => {
  ;(cond ? ok : bad).push(name + (extra ? ` — ${extra}` : ''))
}
const eq = (name, got, want) => check(name, JSON.stringify(got) === JSON.stringify(want), `得到 ${JSON.stringify(got)} / 期望 ${JSON.stringify(want)}`)

const schema = getSchema(docExtensions())
const bmMark = (name, point = false) => schema.marks.bookmark.create({ name, point })
const t = (text, marks = []) => schema.text(text, marks)
const para = (...kids) => schema.node('paragraph', null, kids)
const doc = (...kids) => schema.node('doc', null, kids)

// ───────────────────── 1. 载荷拆分（name;id） ─────────────────────
{
  eq('载荷：名字;数字', bookmarkParts('Alpha;7'), { name: 'Alpha', id: '7' })
  eq('载荷：没有分号', bookmarkParts('Alpha'), { name: 'Alpha' })
  eq('载荷：名字里有分号，按最后一个拆', bookmarkParts('A;B;9'), { name: 'A;B', id: '9' })
  eq('载荷：尾分号没有 id', bookmarkParts('Alpha;'), { name: 'Alpha' })
  eq('载荷：两端空白收掉', bookmarkParts('  Alpha ; 7 '), { name: 'Alpha', id: '7' })
  eq('名字：只取展示名', bookmarkNameOf('Alpha;7'), 'Alpha')
  eq('名字：无 id 原样', bookmarkNameOf('Alpha'), 'Alpha')
  check('命名闸：空名拒绝', bookmarkNameError('') !== null)
  check('命名闸：分号拒绝', bookmarkNameError('A;B') !== null)
  check('命名闸：空格拒绝', bookmarkNameError('王 书签') !== null)
  check('命名闸：连字符拒绝', bookmarkNameError('A-B') !== null)
  check('命名闸：数字开头拒绝', bookmarkNameError('1书签') !== null)
  check('命名闸：40 字通过', bookmarkNameError('A'.repeat(40)) === null)
  check('命名闸：41 字拒绝', bookmarkNameError('A'.repeat(41)) !== null)
  check('命名闸：汉字通过', bookmarkNameError('王的书签') === null)
  check('命名闸：下划线开头通过', bookmarkNameError('_Book_1') === null)
  check('命名闸：拒绝 Word 内部书签前缀', bookmarkNameError('_Toc1') !== null)
  check('内部：_Toc 不列', isInternalBookmark('_Toc123'))
  check('内部：_Ref 不列', isInternalBookmark('_Ref456'))
  check('内部：_GoBack 不列', isInternalBookmark('_GoBack'))
  check('内部：普通书签要列', !isInternalBookmark('Alpha'))
}

// ───────────────────── 2. 全文清单 ─────────────────────
{
  const d = doc(
    para(t('前'), t('Alpha', [bmMark('Alpha;7')]), t('后')),
    para(t('Beta', [bmMark('Beta')])),
    para(t('目录', [bmMark('_Toc100')])),
    para(t('跳回', [bmMark('_GoBack')])),
    para(t('没有书签'))
  )
  const list = bookmarksOf(d)
  eq('清单：只列用户书签', list.map((x) => x.name), ['Alpha', 'Beta'])
  eq('清单：id 拆出来', list.map((x) => x.id), ['7', undefined])
  eq('清单：文本', list.map((x) => x.text), ['Alpha', 'Beta'])
  eq('清单：point 默认 false', list.map((x) => x.point), [false, false])
  check('清单：ranges 至少一段', list.every((x) => x.ranges.length === 1))
  check('清单：from/to 落在节点内', list.every((x) => x.from >= 0 && x.to > x.from && x.to <= d.content.size))
}

{
  // 跨段落同名书签：清单按名字合并，但两段 range 都保留，跳转/删除可逐段处理
  const d = doc(
    para(t('第一段', [bmMark('Cross;9')])),
    para(t('第二段', [bmMark('Cross;9')]))
  )
  const [b] = bookmarksOf(d)
  eq('跨段：合并成一枚', bookmarksOf(d).length, 1)
  eq('跨段：文本拼起来', b.text, '第一段第二段')
  eq('跨段：两段 range', b.ranges.length, 2)
  check('跨段：首段 range 在前', b.ranges[0].from < b.ranges[1].from)
  check('跨段：整体 to 取最后一段', b.to === b.ranges[1].to)
}

{
  // 同名两枚不同 id：展示以先出现的 id 为准，绝不把第二枚 id 写回第一枚
  const d = doc(para(t('A', [bmMark('Same;7')]), t('B', [bmMark('Same;8')])))
  const [b] = bookmarksOf(d)
  eq('同名：只留一条', bookmarksOf(d).length, 1)
  eq('同名：id 取先出现', b.id, '7')
  eq('同名：文本合并', b.text, 'AB')
}

{
  // 点书签：Word 的 bookmarkStart/End 同点，读手落成 U+200B；面板显示成“点书签”
  const d = doc(para(t('\u200b', [bmMark('Point;11', true)])))
  const [b] = bookmarksOf(d)
  eq('点书签：point 标记', b.point, true)
  eq('点书签：去掉零宽字符', b.text, '')
  check('点书签：range 仍可选中', b.to > b.from)
}

{
  eq('空文档：清单为空', bookmarksOf(doc(para(t('正文')))), [])
  eq('没有文本节点：清单为空', bookmarksOf(doc(para())), [])
  eq('内部书签：不占清单', bookmarksOf(doc(para(t('x', [bmMark('_Toc1')])))), [])
}

// ───────────────────── 3. 新建书签的唯一 id ─────────────────────
{
  const d = doc(
    para(t('A', [bmMark('A;7')]), t('B', [bmMark('B;9')])),
    para(t('目录', [bmMark('_Toc100;100')]))
  )
  eq('新 id：取全文最大数字 +1（含内部书签）', nextBookmarkId(d), '101')
  eq('新 id：没有书签从 1 起', nextBookmarkId(doc(para(t('正文')))), '1')
  eq('新 id：非数字 id 视为占位，从 2 起', nextBookmarkId(doc(para(t('x', [bmMark('X;abc')])))), '2')
  eq('新 id：空 id（ODT 导入）也占位，从 2 起', nextBookmarkId(doc(para(t('x', [bmMark('X;')])))), '2')
  eq('新 id：重复最大值只 +1', nextBookmarkId(doc(para(t('A', [bmMark('A;5')]), t('B', [bmMark('B;5')])))), '6')
  eq('新 id：超大 id 仍递增', nextBookmarkId(doc(para(t('A', [bmMark('A;999999')])))), '1000000')
}

// ───────────────────── 4. 新书签真的能写出唯一 docx w:id ─────────────────────
{
  const d = doc(para(t('新书签', [bmMark('Fresh;42')])))
  const out = await prosemirrorToDocxBytes(d.toJSON())
  const xml = await (await JSZip.loadAsync(out)).file('word/document.xml').async('string')
  const tags = [...xml.matchAll(/<w:bookmark(?:Start|End)\b[^>]*>/g)].map((m) => m[0])
  const ids = tags.map((t) => /\sw:id="([^"]*)"/.exec(t)?.[1])
  eq('写出：新书签 Start/End 一对', tags.length, 2)
  eq('写出：新书签两枚都回 42（不是库默认 1）', ids.join(','), '42,42')
  check('写出：书签名保留 Fresh', tags.filter((t) => t.includes('Start')).every((t) => t.includes('w:name="Fresh"')))
  check('写出：名里没有分号载荷', !/w:name="[^"]*;/.test(xml))
}

// ───────────────────── 5. DocEditor 接线 ─────────────────────
{
  const ui = fs.readFileSync(new URL('../src/components/DocEditor.tsx', import.meta.url), 'utf8')
  const css = fs.readFileSync(new URL('../src/components/DocEditor.css', import.meta.url), 'utf8') + fs.readFileSync(new URL('../src/components/Workspace.css', import.meta.url), 'utf8')

  check('接线：导入书签纯函数', /from '\.\.\/lib\/bookmarks'/.test(ui))
  check('接线：navTab 两态', /useState<'outline' \| 'bookmarks'>\('outline'\)/.test(ui) && /setNavTab/.test(ui))
  check('接线：书签清单只在书签页按 navOpen/navTab/revDoc 缓存', /const bookmarks = useMemo\(\(\) => \{[\s\S]*?navTab !== 'bookmarks'[\s\S]*?bookmarksOf\(revDoc\)[\s\S]*?\}, \[navOpen, navTab, revDoc\]\)/.test(ui))
  check('接线：openNav 同页再点收起', /if \(navOpen && navTab === tab\) \{[\s\S]*?setNavOpen\(false\)/.test(ui))
  check('接线：工具栏「导航」走 openNav', /btn\('导航', \(\) => openNav\('outline'\)/.test(ui))
  check('接线：工具栏新增「书签」', /btn\('书签', \(\) => openNav\('bookmarks'\)/.test(ui))
  check('接线：侧栏两枚页签', /doc-outline-tab[\s\S]*?结构[\s\S]*?书签/.test(ui))
  check('接线：新建走命名闸', /const nameErr = bookmarkNameError\(name\)/.test(ui))
  check('接线：命名闸先于重名检查', /bookmarkNameError\(name\)[\s\S]*?bookmarks\.some\(\(b\) => b\.name === name\)/.test(ui))
  check('接线：新建拒绝重名', /bookmarks\.some\(\(b\) => b\.name === name\)/.test(ui))
  check('接线：新建要求非空选区', /empty \|\| !editor\.state\.doc\.textBetween\(from, to, ' ', ' '\)\.trim\(\)/.test(ui))
  check('接线：选区已有书签（含内部）时拒绝覆盖', /rangeHasMark\(from, to, editor\.schema\.marks\.bookmark\)/.test(ui))
  check('接线：新 id 来自 nextBookmarkId', /const id = nextBookmarkId\(editor\.state\.doc\)/.test(ui))
  check('接线：写 mark 用「名字;id」', /\.setMark\('bookmark', \{ name: `\$\{name\};\$\{id\}` \}\)/.test(ui))
  check('接线：先摘旧 bookmark 再写新名', /\.unsetMark\('bookmark'\)\.setMark\('bookmark'/.test(ui))
  check('接线：跳转设置选区', /editor\.chain\(\)\.focus\(\)\.setTextSelection\(\{ from: b\.from, to: b\.to \}\)/.test(ui))
  check('接线：删除逐段 removeMark', /for \(const r of b\.ranges\) tr\.removeMark\(r\.from, r\.to, markType\)/.test(ui))
  check('接线：回车提交', /if \(e\.key === 'Enter'\)[\s\S]*?addBookmark\(\)/.test(ui))
  check('接线：侧栏在书签页显示输入框', /doc-bm-add[\s\S]*?placeholder="书签名"/.test(ui))
  check('接线：列表有删除按钮', /doc-bm-del[\s\S]*?removeBookmark\(b\)/.test(ui))

  check('CSS：页签样式', /\.doc-outline-tab\b/.test(css) && /\.doc-outline-tab\.on\b/.test(css))
  check('CSS：新建行', /\.doc-bm-add\b/.test(css) && /\.doc-bm-add \.tb-input\b/.test(css))
  check('CSS：书签行省略', /\.doc-bm-name,[\s\S]*?\.doc-bm-text\b/.test(css) && /text-overflow: ellipsis/.test(css))
  check('CSS：删除按钮悬停色', /\.doc-bm-del:hover\b/.test(css))
}

const total = ok.length + bad.length
if (bad.length) {
  console.error(`\n✗ ${bad.length}/${total} 项失败：`)
  for (const b of bad) console.error('  - ' + b)
  process.exit(1)
}
console.log(`✓ ${total} 项全过（${ok.length} 项守卫）`)
