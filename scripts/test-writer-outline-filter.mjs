// v0.289 Writer 导航结构页的标题筛选：纯函数 + DocEditor 接线 + CSS。
//
// 只过滤已汇总的 outline，不重新扫文档；空查询原样返回同一数组引用，
// 光标移动/选区变化不会因为筛选再造列表。

import fs from 'node:fs'
import { filterOutline } from '../src/lib/outline.ts'

const ok = []
const bad = []
const check = (name, cond, extra = '') => {
  ;(cond ? ok : bad).push(name + (extra ? ` — ${extra}` : ''))
}
const eq = (name, got, want) => check(name, JSON.stringify(got) === JSON.stringify(want), `得到 ${JSON.stringify(got)} / 期望 ${JSON.stringify(want)}`)

const sample = [
  { level: 1, text: '第一章 总则', pos: 0 },
  { level: 2, text: '1.1 适用范围', pos: 12 },
  { level: 2, text: '1.2 Scope', pos: 24 },
  { level: 3, text: '1.2.1 [附注]', pos: 36 },
  { level: 1, text: '第二章 总则', pos: 48 },
]

// ───────────────────── 1. 空查询与引用 ─────────────────────
{
  check('空查询：原数组引用', filterOutline(sample, '') === sample)
  check('空白查询：原数组引用', filterOutline(sample, '   ') === sample)
  check('空数组：仍返回同一引用', (() => { const a = []; return filterOutline(a, 'x') !== a && filterOutline(a, '') === a })())
}

// ───────────────────── 2. 匹配口径 ─────────────────────
{
  eq('中文子串：只留命中', filterOutline(sample, '总则').map((x) => x.text), ['第一章 总则', '第二章 总则'])
  eq('顺序保留', filterOutline(sample, '1.').map((x) => x.text), ['1.1 适用范围', '1.2 Scope', '1.2.1 [附注]'])
  eq('英文大小写不敏感', filterOutline(sample, 'scope').map((x) => x.text), ['1.2 Scope'])
  eq('首尾空白不影响', filterOutline(sample, '  范围  ').map((x) => x.text), ['1.1 适用范围'])
  eq('名字中间空格参与匹配', filterOutline(sample, '第一章 总').map((x) => x.text), ['第一章 总则'])
  eq('没有命中：空数组', filterOutline(sample, '不存在'), [])
  eq('空标题样本：不影响', filterOutline([{ level: 1, text: '', pos: 0 }], 'x'), [])
}

// ───────────────────── 3. 特殊字符与不改输入 ─────────────────────
{
  eq('点号按字面匹配', filterOutline(sample, '.').map((x) => x.text), ['1.1 适用范围', '1.2 Scope', '1.2.1 [附注]'])
  eq('方括号按字面匹配', filterOutline(sample, '[').map((x) => x.text), ['1.2.1 [附注]'])
  eq('正则元字符不抛错', filterOutline(sample, '.*').length, 0)
  check('不修改原数组', sample.length === 5 && sample[0].text === '第一章 总则')
  eq('重复标题都保留', filterOutline([
    { level: 1, text: '同名', pos: 0 },
    { level: 1, text: '同名', pos: 8 },
  ], '同名').length, 2)
  check('命中的对象引用保留', filterOutline(sample, '总则')[0] === sample[0])
}

// ───────────────────── 4. DocEditor 接线 ─────────────────────
{
  const ui = fs.readFileSync(new URL('../src/components/DocEditor.tsx', import.meta.url), 'utf8')
  const css = fs.readFileSync(new URL('../src/components/DocEditor.css', import.meta.url), 'utf8') + fs.readFileSync(new URL('../src/components/Workspace.css', import.meta.url), 'utf8')

  check('接线：导入 filterOutline', /filterOutline/.test(ui))
  check('接线：outlineQuery 状态', /const \[outlineQuery, setOutlineQuery\] = useState\(''\)/.test(ui))
  check('接线：shownOutline 按 outline/query 缓存', /const shownOutline = useMemo\(\(\) => filterOutline\(outline, outlineQuery\), \[outline, outlineQuery\]\)/.test(ui))
  check('接线：只扫一次 outlineOf(revDoc)', (ui.match(/outlineOf\(revDoc\)/g) ?? []).length === 1)
  check('接线：结构页仍有筛选输入框', /doc-outline-search[\s\S]*?placeholder="筛选标题"/.test(ui))
  check('接线：输入框有 aria-label', /aria-label="筛选标题"/.test(ui))
  check('接线：Esc 清空并阻止冒泡', /e\.key === 'Escape'[\s\S]*?setOutlineQuery\(''\)[\s\S]*?e\.stopPropagation\(\)/.test(ui))
  check('接线：有查询才显示清空按钮', /outlineQuery\.trim\(\) && \([\s\S]*?doc-outline-search-clear/.test(ui))
  check('接线：清空按钮复位查询', /doc-outline-search-clear[\s\S]*?onClick=\{\(\) => setOutlineQuery\(''\)\}/.test(ui))
  check('接线：列表改用 shownOutline', /shownOutline\.map\(\(h\) =>/.test(ui))
  check('接线：无匹配有独立空态', /没有匹配「\{outlineQuery\.trim\(\)\}」的标题/.test(ui))
  check('接线：脚注显示命中/总数', /\$\{shownOutline\.length\}\/\$\{outline\.length\} 个标题/.test(ui))
  check('接线：activeOutline 仍按完整 outline 计算', /activeOutlinePos\(outline, editor\.state\.selection\.from\)/.test(ui))
  check('接线：结构图缓存口径未回退', /const outline = useMemo\(\(\) => \{[\s\S]{0,220}\}, \[navOpen, revDoc\]\)/.test(ui))

  check('CSS：筛选行', /\.doc-outline-search\b/.test(css))
  check('CSS：输入框占满', /\.doc-outline-search \.tb-input\b/.test(css) && /flex: 1/.test(css))
  check('CSS：清空按钮不收缩', /\.doc-outline-search-clear\b/.test(css) && /flex-shrink: 0/.test(css))
}

const total = ok.length + bad.length
if (bad.length) {
  console.error(`\n✗ ${bad.length}/${total} 项失败：`)
  for (const b of bad) console.error('  - ' + b)
  process.exit(1)
}
console.log(`✓ ${total} 项全过（${ok.length} 项守卫）`)
