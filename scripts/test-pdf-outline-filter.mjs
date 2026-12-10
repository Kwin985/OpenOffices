// v0.293 PDF 大纲标题筛选断言。
//
// 筛选只读已加载的大纲表，不触发 pdf.js 的 getOutline；空查询返回原数组引用，
// 有查询时按标题做 trim + toLowerCase 子串匹配，深度与页号原样保留。
//
// 跑法：npx vite-node scripts/test-pdf-outline-filter.mjs

import fs from 'node:fs'
import { filterPdfOutline } from '../src/lib/pdf-outline.ts'

const ok = []
const bad = []
const check = (name, cond, extra = '') => (cond ? ok : bad).push(name + (extra ? ` — ${extra}` : ''))
const eq = (name, got, want) => check(name, got === want, `得到 ${JSON.stringify(got)} / 期望 ${JSON.stringify(want)}`)
const read = (p) => fs.readFileSync(new URL(p, import.meta.url), 'utf8')

const entries = [
  { title: '第一章 总则', page: 1, depth: 0 },
  { title: '1.1 适用范围', page: 2, depth: 1 },
  { title: 'Chapter 2 Methods', page: 12, depth: 0 },
  { title: '2.1 Data Flow', page: 13, depth: 1 },
  { title: '附录 A', page: null, depth: 0 },
]

// ---- 1. 空查询：原引用 ------------------------------------------------
{
  const empty = []
  check('空数组空查询返回原引用', filterPdfOutline(empty, '') === empty)
  check('空数组引用保持', filterPdfOutline(empty, '') === empty)
  check('正常数组空查询返回原引用', filterPdfOutline(entries, '') === entries)
  check('纯空白查询返回原引用', filterPdfOutline(entries, '   ') === entries)
  check('制表/换行空白返回原引用', filterPdfOutline(entries, '\t\n') === entries)
}

// ---- 2. 中文与英文匹配 ------------------------------------------------
{
  eq('中文字串命中一条', filterPdfOutline(entries, '总则').length, 1)
  eq('中文命中标题', filterPdfOutline(entries, '适用范围')[0].title, '1.1 适用范围')
  eq('英文大小写不敏感', filterPdfOutline(entries, 'methods')[0].title, 'Chapter 2 Methods')
  eq('英文大写同样命中', filterPdfOutline(entries, 'DATA FLOW')[0].title, '2.1 Data Flow')
  eq('首尾空白被裁掉', filterPdfOutline(entries, '  附录  ')[0].title, '附录 A')
  eq('空串不筛', filterPdfOutline(entries, '').length, entries.length)
  eq('无命中返回空数组', filterPdfOutline(entries, '不存在').length, 0)
  eq('只匹配标题不匹配页号', filterPdfOutline(entries, '13').length, 0)
  eq('页号 null 的标题仍可按标题命中', filterPdfOutline(entries, '附录')[0].page, null)
}

// ---- 3. 正则元字符按字面 ----------------------------------------------
{
  eq('点号按字面', filterPdfOutline([{ title: 'A.B', page: 1, depth: 0 }, { title: 'AXB', page: 2, depth: 0 }], 'A.B').length, 1)
  eq('方括号按字面', filterPdfOutline([{ title: 'A[1]', page: 1, depth: 0 }, { title: 'A1', page: 2, depth: 0 }], '[1]').length, 1)
  eq('圆括号按字面', filterPdfOutline([{ title: 'f(x)', page: 1, depth: 0 }, { title: 'fx', page: 2, depth: 0 }], '(x)').length, 1)
  eq('星号按字面', filterPdfOutline([{ title: 'a*b', page: 1, depth: 0 }, { title: 'ab', page: 2, depth: 0 }], '*').length, 1)
  eq('反斜杠按字面', filterPdfOutline([{ title: 'a\\b', page: 1, depth: 0 }], '\\').length, 1)
  eq('问号按字面', filterPdfOutline([{ title: 'a?b', page: 1, depth: 0 }, { title: 'ab', page: 2, depth: 0 }], '?').length, 1)
}

// ---- 4. 顺序、对象引用与只读 ------------------------------------------
{
  const hits = filterPdfOutline(entries, 'a')
  check('命中顺序跟原表一致', hits.map((e) => e.title).join('|') === entries.filter((e) => e.title.toLowerCase().includes('a')).map((e) => e.title).join('|'))
  check('命中的对象引用保留', hits.every((e) => entries.includes(e)))
  check('不修改原数组', entries.map((e) => e.title).join('|') === '第一章 总则|1.1 适用范围|Chapter 2 Methods|2.1 Data Flow|附录 A')
  check('不修改查询串（原始空白仍在）', (() => { const q = '  A  '; filterPdfOutline(entries, q); return q === '  A  ' })())
  check('返回新数组', filterPdfOutline(entries, 'a') !== entries)
  const frozen = Object.freeze([
    Object.freeze({ title: 'P', page: 1, depth: 0 }),
    Object.freeze({ title: 'Q', page: 2, depth: 1 }),
  ])
  eq('只读数组可用', filterPdfOutline(frozen, 'q').length, 1)
}

// ---- 5. 深度与重复标题 ------------------------------------------------
{
  const deep = [
    { title: '重复', page: 1, depth: 0 },
    { title: '中间', page: 2, depth: 1 },
    { title: '重复', page: 3, depth: 2 },
  ]
  const hits = filterPdfOutline(deep, '重复')
  eq('重复标题都保留', hits.length, 2)
  eq('深度原样保留', hits.map((e) => e.depth).join(','), '0,2')
  eq('页号原样保留', hits.map((e) => e.page).join(','), '1,3')
  const one = filterPdfOutline([{ title: '唯一', page: 9, depth: 4 }], '唯一')
  eq('单个命中深度保留', one[0].depth, 4)
}

// ---- 6. 接线：PdfViewer 只筛已加载表 ----------------------------------
{
  const src = read('../src/components/PdfViewer.tsx')
  check('引入 filterPdfOutline', /import \{[\s\S]{0,220}filterPdfOutline[\s\S]{0,220}\} from '\.\.\/lib\/pdf-outline'/.test(src))
  check('有 outlineQuery 状态', /const \[outlineQuery, setOutlineQuery\] = useState\(''\)/.test(src))
  check('有 filtering 判定', /const outlineFiltering = outlineQuery\.trim\(\)\.length > 0/.test(src))
  check('shownOutline 走 memo', /const shownOutline = useMemo\(\(\) => filterPdfOutline\(outline, outlineQuery\), \[outline, outlineQuery\]\)/.test(src))
  check('筛选输入框存在', /className="tb-input pdf-outline-search"/.test(src))
  check('输入框有 aria 标签', /aria-label="筛选大纲标题"/.test(src))
  check('Esc 清空并阻止冒泡', /e\.key === 'Escape'[\s\S]{0,120}e\.stopPropagation\(\)[\s\S]{0,80}setOutlineQuery\(''\)/.test(src))
  check('有清空按钮', /className="pdf-outline-search-clear"/.test(src) && /title="清空大纲筛选"/.test(src))
  check('有命中/总数脚注', /命中 \{shownOutline\.length\} \/ 共 \{outline\.length\} 条大纲/.test(src))
  check('列表改用 shownOutline', /shownOutline\.map\(\(o, i\)/.test(src))
  check('无匹配空态', /没有匹配「\{outlineQuery\.trim\(\)\}」的大纲/.test(src))
  check('无大纲空态未回退', /此 PDF 无大纲/.test(src))
  check('没有直接对 outline.map 渲染列表', !/outline\.map\(\(o, i\)/.test(src))
  check('大纲加载入口仍在', /getOutline\(/.test(src))
}

// ---- 7. 样式 -----------------------------------------------------------
{
  const css = read('../src/components/PdfViewer.css')
  check('大纲工具栏样式存在', /\.pdf-outline-tools \{/.test(css))
  check('筛选输入样式存在', /\.pdf-outline-search \{/.test(css))
  check('清空按钮样式存在', /\.pdf-outline-search-clear \{/.test(css))
  check('脚注样式存在', /\.pdf-outline-count \{/.test(css))
  check('工具栏使用主题边框', /\.pdf-outline-tools \{[^}]*var\(--border\)/.test(css))
}

const total = ok.length + bad.length
console.log(`\nPDF 大纲筛选：${ok.length}/${total} 通过`)
if (bad.length) {
  console.log('\n失败：')
  for (const b of bad) console.log(' - ' + b)
  process.exitCode = 1
}
