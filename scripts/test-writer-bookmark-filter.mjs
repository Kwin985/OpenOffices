// v0.297 Writer 书签筛选断言。
//
// 书签名和正文摘录都参与匹配；空查询/纯空白返回原数组引用。筛选只读已算好的
// bookmarks，不重新遍历文档，也不改书签、正文或书签 mark。
//
// 跑法：npx vite-node scripts/test-writer-bookmark-filter.mjs

import fs from 'node:fs'
import { filterBookmarks } from '../src/lib/bookmarks.ts'

const ok = []
const bad = []
const check = (name, cond, extra = '') => (cond ? ok : bad).push(name + (extra ? ` — ${extra}` : ''))
const eq = (name, got, want) => check(name, got === want, `得到 ${JSON.stringify(got)} / 期望 ${JSON.stringify(want)}`)
const read = (p) => fs.readFileSync(new URL(p, import.meta.url), 'utf8')

const entries = [
  { name: 'Alpha', id: '1', from: 1, to: 3, text: '第一段正文', point: false, ranges: [] },
  { name: '第二章', id: '2', from: 5, to: 9, text: 'Methods and Data', point: false, ranges: [] },
  { name: 'Gamma', id: '3', from: 10, to: 15, text: '附录 Alpha 说明', point: true, ranges: [] },
]
const names = (list) => list.map((b) => b.name).join(',')

// ---- 1. 空查询与边界 ---------------------------------------------------
{
  const empty = []
  check('空数组空查询返回原引用', filterBookmarks(empty, '') === empty)
  check('空数组空白查询返回原引用', filterBookmarks(empty, '  ') === empty)
  check('正常数组空查询返回原引用', filterBookmarks(entries, '') === entries)
  check('纯空白查询返回原引用', filterBookmarks(entries, ' \t\n ') === entries)
  eq('空数组有查询仍为空', filterBookmarks([], 'Alpha').length, 0)
}

// ---- 2. 名称与摘录匹配 -------------------------------------------------
{
  eq('名称大小写不敏感', names(filterBookmarks(entries, 'alpha')), 'Alpha,Gamma')
  eq('名称大写命中', names(filterBookmarks(entries, 'GAMMA')), 'Gamma')
  eq('中文名称命中', names(filterBookmarks(entries, '第二章')), '第二章')
  eq('摘录英文命中', names(filterBookmarks(entries, 'methods')), '第二章')
  eq('摘录中文命中', names(filterBookmarks(entries, '说明')), 'Gamma')
  eq('名称和摘录都命中不重复', names(filterBookmarks(entries, 'alpha')), 'Alpha,Gamma')
  eq('首尾空白裁掉', names(filterBookmarks(entries, '  alpha  ')), 'Alpha,Gamma')
  eq('无命中返回空', filterBookmarks(entries, '不存在').length, 0)
  eq('只匹配名称或摘录，不匹配 id', filterBookmarks(entries, '3').length, 0)
}

// ---- 3. 正则元字符按字面 ----------------------------------------------
{
  const marks = [
    { name: 'A.B', text: '点号', from: 1, to: 2, point: false, ranges: [] },
    { name: 'AXB', text: '字母', from: 3, to: 4, point: false, ranges: [] },
    { name: 'A[1]', text: '方括号', from: 5, to: 6, point: false, ranges: [] },
    { name: 'f(x)', text: '圆括号', from: 7, to: 8, point: false, ranges: [] },
  ]
  eq('点号按字面', names(filterBookmarks(marks, 'A.B')), 'A.B')
  eq('方括号按字面', names(filterBookmarks(marks, '[1]')), 'A[1]')
  eq('圆括号按字面', names(filterBookmarks(marks, '(x)')), 'f(x)')
  eq('星号没有模式含义', filterBookmarks(marks, '*').length, 0)
}

// ---- 4. 顺序、引用与不修改输入 ----------------------------------------
{
  const hits = filterBookmarks(entries, 'a')
  eq('命中顺序保持原清单', names(hits), 'Alpha,第二章,Gamma')
  check('命中对象引用保留', hits.every((b) => entries.includes(b)))
  const before = entries.map((b) => `${b.name}:${b.text}`).join('|')
  filterBookmarks(entries, 'alpha')
  eq('不修改原书签', entries.map((b) => `${b.name}:${b.text}`).join('|'), before)
  const query = '  Alpha  '
  filterBookmarks(entries, query)
  eq('不修改查询串', query, '  Alpha  ')
  const frozen = Object.freeze(entries.map((b) => Object.freeze({ ...b })))
  eq('只读数组可用', names(filterBookmarks(frozen, 'gamma')), 'Gamma')
  check('返回新数组', filterBookmarks(entries, 'a') !== entries)
}

// ---- 5. 接线：DocEditor ------------------------------------------------
{
  const src = read('../src/components/DocEditor.tsx')
  check('引入 filterBookmarks', /import \{[\s\S]{0,160}filterBookmarks[\s\S]{0,80}\} from '\.\.\/lib\/bookmarks'/.test(src))
  check('有 bookmarkQuery 状态', /const \[bookmarkQuery, setBookmarkQuery\] = useState\(''\)/.test(src))
  check('有 filtering 判定', /const bookmarkFiltering = bookmarkQuery\.trim\(\)\.length > 0/.test(src))
  check('shownBookmarks 走 memo', /const shownBookmarks = useMemo\([\s\S]{0,100}filterBookmarks\(bookmarks, bookmarkQuery\)[\s\S]{0,80}\[bookmarks, bookmarkQuery\]/.test(src))
  check('无书签无筛选时不显示筛选条', /bookmarks\.length > 0 \|\| bookmarkFiltering[\s\S]{0,160}doc-outline-search/.test(src))
  check('输入框 placeholder', /placeholder="筛选书签"/.test(src))
  check('输入框 aria 标签', /aria-label="筛选书签"/.test(src))
  check('Esc 先阻止冒泡再清空', /e\.key === 'Escape'[\s\S]{0,160}e\.preventDefault\(\)[\s\S]{0,80}e\.stopPropagation\(\)[\s\S]{0,80}setBookmarkQuery\(''\)/.test(src))
  check('有清空按钮', /doc-outline-search-clear/.test(src) && /清空书签筛选/.test(src))
  check('列表改用 shownBookmarks', /shownBookmarks\.map\(\(b\)/.test(src))
  check('无匹配空态', /没有匹配「\{bookmarkQuery\.trim\(\)\}」的书签/.test(src))
  check('原无书签空态未回退', /选中正文文字，输入书签名后点「新建」/.test(src))
  check('脚注显示命中/总数', /命中 \$\{shownBookmarks\.length\}\/\$\{bookmarks\.length\} 个书签/.test(src))
  check('脚注未筛选显示总数', /`\$\{bookmarks\.length\} 个书签`/.test(src))
  check('新建行与删除仍保留', /placeholder="书签名"/.test(src) && /removeBookmark\(b\)/.test(src))
  check('bookmarksOf 仍只有一处计算', (src.match(/bookmarksOf\(revDoc\)/g) ?? []).length === 1)
}

// ---- 6. 样式与旧守卫 ---------------------------------------------------
{
  const css = read('../src/components/DocEditor.css') + read('../src/components/Workspace.css')
  check('复用大纲筛选条样式', /\.doc-outline-search \{/.test(css))
  check('复用清空按钮样式', /\.doc-outline-search-clear \{/.test(css))
  const old = read('../scripts/test-writer-bookmarks.mjs')
  check('旧书签守卫仍存在', /placeholder="书签名"/.test(old) && /removeBookmark/.test(old))
}

const total = ok.length + bad.length
console.log(`\nWriter 书签筛选：${ok.length}/${total} 通过`)
if (bad.length) {
  console.log('\n失败：')
  for (const b of bad) console.log(' - ' + b)
  process.exitCode = 1
}
