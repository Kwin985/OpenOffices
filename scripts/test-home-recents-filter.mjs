// v0.298 首页最近文件筛选断言。
//
// 搜索匹配完整路径（含文件名），类型按 DocKind 过滤；空查询 + 全部类型返回原数组引用。
// 只读 store 的 recents，不读盘、不修改记录顺序；类型计数给下拉选项用。
//
// 跑法：npx vite-node scripts/test-home-recents-filter.mjs

import fs from 'node:fs'
import { filterRecents, recentKindCounts, RECENT_FILTER_KINDS } from '../src/lib/recents.ts'

const ok = []
const bad = []
const check = (name, cond, extra = '') => (cond ? ok : bad).push(name + (extra ? ` — ${extra}` : ''))
const eq = (name, got, want) => check(name, got === want, `得到 ${JSON.stringify(got)} / 期望 ${JSON.stringify(want)}`)
const read = (p) => fs.readFileSync(new URL(p, import.meta.url), 'utf8')

const recents = [
  { path: 'C:\\Docs\\Annual Report.docx', kind: 'doc', openedAt: 300 },
  { path: 'D:\\Sheets\\budget.xlsx', kind: 'sheet', openedAt: 200 },
  { path: 'C:\\Slides\\Kickoff.pptx', kind: 'ppt', openedAt: 100 },
  { path: 'C:\\Pdf\\manual.pdf', kind: 'pdf', openedAt: 50 },
]
const paths = (list) => list.map((r) => r.path).join('|')

// ---- 1. 空查询与边界 ---------------------------------------------------
{
  const empty = []
  check('空数组全部类型返回原引用', filterRecents(empty, '', 'all') === empty)
  check('空数组空白查询原引用', filterRecents(empty, '  ', 'all') === empty)
  check('正常数组空查询原引用', filterRecents(recents, '', 'all') === recents)
  check('纯空白查询原引用', filterRecents(recents, ' \t\n ', 'all') === recents)
  eq('空数组有查询仍空', filterRecents([], 'x', 'all').length, 0)
  const typed = filterRecents(recents, '', 'doc')
  check('类型筛选即使空查询也返回新数组', typed !== recents)
  eq('类型筛选结果', typed.length, 1)
}

// ---- 2. 文件名与路径匹配 ----------------------------------------------
{
  eq('文件名大小写不敏感', filterRecents(recents, 'annual').length, 1)
  eq('文件名大写命中', filterRecents(recents, 'BUDGET').length, 1)
  eq('完整路径命中', filterRecents(recents, 'C:\\Slides').length, 1)
  eq('中文路径命中', filterRecents([{ path: 'C:\\文档\\方案.docx', kind: 'doc', openedAt: 1 }], '文档').length, 1)
  eq('首尾空白裁掉', filterRecents(recents, '  pdf  ').length, 1)
  eq('无命中返回空', filterRecents(recents, '不存在').length, 0)
  eq('不匹配 kind 字面量', filterRecents(recents, 'docx').length, 1)
}

// ---- 3. 类型筛选与组合 -------------------------------------------------
{
  eq('只看文档', filterRecents(recents, '', 'doc').length, 1)
  eq('只看表格', filterRecents(recents, '', 'sheet').length, 1)
  eq('只看演示', filterRecents(recents, '', 'ppt').length, 1)
  eq('只看 PDF', filterRecents(recents, '', 'pdf').length, 1)
  eq('类型 + 查询同时生效', filterRecents(recents, 'C:\\', 'doc').length, 1)
  eq('类型 + 查询无交集', filterRecents(recents, 'C:\\', 'sheet').length, 0)
  const frozen = Object.freeze(recents.map((r) => Object.freeze({ ...r })))
  eq('只读数组可用', filterRecents(frozen, 'kick', 'ppt').length, 1)
}

// ---- 4. 顺序、引用与不修改输入 ----------------------------------------
{
  const hits = filterRecents(recents, 'C:\\', 'all')
  eq('命中顺序保持', paths(hits), 'C:\\Docs\\Annual Report.docx|C:\\Slides\\Kickoff.pptx|C:\\Pdf\\manual.pdf')
  check('命中对象引用保留', hits.every((r) => recents.includes(r)))
  const before = paths(recents)
  filterRecents(recents, 'annual')
  eq('不修改原记录', paths(recents), before)
  const query = '  Annual  '
  filterRecents(recents, query)
  eq('不修改查询串', query, '  Annual  ')
  check('返回新数组', filterRecents(recents, 'annual') !== recents)
}

// ---- 5. 正则元字符按字面 ----------------------------------------------
{
  const weird = [
    { path: 'C:\\A.B\\a.docx', kind: 'doc', openedAt: 1 },
    { path: 'C:\\AXB\\b.docx', kind: 'doc', openedAt: 2 },
    { path: 'C:\\A[1]\\c.docx', kind: 'doc', openedAt: 3 },
  ]
  eq('点号按字面', filterRecents(weird, 'A.B').length, 1)
  eq('方括号按字面', filterRecents(weird, '[1]').length, 1)
  eq('星号没有模式含义', filterRecents(weird, '*').length, 0)
}

// ---- 6. 类型计数 -------------------------------------------------------
{
  const counts = recentKindCounts(recents)
  eq('总数计数', counts.all, 4)
  eq('文档计数', counts.doc, 1)
  eq('表格计数', counts.sheet, 1)
  eq('演示计数', counts.ppt, 1)
  eq('PDF 计数', counts.pdf, 1)
  const empty = recentKindCounts([])
  eq('空记录总数为 0', empty.all, 0)
  eq('空记录各类型为 0', empty.doc + empty.sheet + empty.ppt + empty.pdf, 0)
  check('过滤类型清单固定', RECENT_FILTER_KINDS.join(',') === 'all,doc,sheet,ppt,pdf')
}

// ---- 7. 接线：Home -----------------------------------------------------
{
  const src = read('../src/components/Home.tsx')
  check('引入筛选纯函数', /filterRecents/.test(src) && /recentKindCounts/.test(src) && /RECENT_FILTER_KINDS/.test(src))
  check('有查询状态', /const \[recentQuery, setRecentQuery\] = useState\(''\)/.test(src))
  check('有类型状态', /const \[recentKind, setRecentKind\] = useState<RecentFilterKind>\('all'\)/.test(src))
  check('shownRecents 走 memo', /const shownRecents = useMemo\([\s\S]{0,100}filterRecents\(recents, recentQuery, recentKind\)[\s\S]{0,80}\[recents, recentQuery, recentKind\]/.test(src))
  check('类型计数走 memo', /const recentCounts = useMemo\(\(\) => recentKindCounts\(recents\), \[recents\]\)/.test(src))
  check('筛选条只在有记录时显示', /recents\.length > 0[\s\S]{0,120}recents-filter/.test(src))
  check('输入框 placeholder', /placeholder="筛选文件名或路径"/.test(src))
  check('输入框 aria 标签', /aria-label="筛选最近文件"/.test(src))
  check('Esc 清空查询', /e\.key === 'Escape'[\s\S]{0,160}setRecentQuery\(''\)/.test(src))
  check('类型下拉按清单生成', /RECENT_FILTER_KINDS\.map\(\(k\)/.test(src))
  check('下拉带类型计数', /recentCounts\[k\]/.test(src))
  check('有重置入口', /resetRecentFilters/.test(src) && /重置/.test(src))
  check('列表改用 shownRecents', /shownRecents\.map\(\(r\)/.test(src))
  check('无匹配空态', /没有匹配的最近记录/.test(src))
  check('清空记录同时重置筛选', /clearAllRecents[\s\S]{0,100}clearRecents\(\)[\s\S]{0,100}resetRecentFilters\(\)/.test(src))
  check('跳转入口未回退', /openRecent\(r\.path, r\.kind\)/.test(src))
  check('header 显示命中数', /命中 \{shownRecents\.length\}\/\{recents\.length\}/.test(src))
}

// ---- 8. 样式 -----------------------------------------------------------
{
  const css = read('../src/index.css')
  check('筛选行样式', /\.recents-filter \{/.test(css))
  check('筛选输入占满余宽', /\.recents-filter \.tb-input \{[^}]*flex: 1/.test(css))
  check('类型下拉不伸缩', /\.recents-filter \.tb-select \{[^}]*flex: 0 0 auto/.test(css))
  check('命中数样式', /\.recents-count \{/.test(css))
}

const total = ok.length + bad.length
console.log(`\n首页最近筛选：${ok.length}/${total} 通过`)
if (bad.length) {
  console.log('\n失败：')
  for (const b of bad) console.log(' - ' + b)
  process.exitCode = 1
}
