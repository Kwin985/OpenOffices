// v0.292 标签关闭入口断言：Ctrl+W 关当前标签 + 右键「关闭右侧标签」。
//
// 纯换算 tabsToCloseRight 只返回要关的 id；真正的脏文件确认仍走 requestCloseTab，
// 用户在任何一枚上点取消，closeRight 就停手，不继续关后面的。
//
// 跑法：npx vite-node scripts/test-workspace-tab-close.mjs

import fs from 'node:fs'
import { nextTabId, tabsToCloseRight } from '../src/lib/tab-cycle.ts'

const ok = []
const bad = []
const check = (name, cond, extra = '') => (cond ? ok : bad).push(name + (extra ? ` — ${extra}` : ''))
const eq = (name, got, want) => check(name, got === want, `得到 ${JSON.stringify(got)} / 期望 ${JSON.stringify(want)}`)
const read = (p) => fs.readFileSync(new URL(p, import.meta.url), 'utf8')

const tabs = [{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'd' }]

// ---- 1. 纯函数：右侧清单 ------------------------------------------------
{
  eq('第一枚的右侧是三枚', tabsToCloseRight(tabs, 'a').join(','), 'b,c,d')
  eq('中间枚的右侧是后两枚', tabsToCloseRight(tabs, 'b').join(','), 'c,d')
  eq('倒数第二枚只剩末枚', tabsToCloseRight(tabs, 'c').join(','), 'd')
  eq('末枚右侧为空', tabsToCloseRight(tabs, 'd').join(','), '')
  eq('单标签右侧为空', tabsToCloseRight([{ id: 'only' }], 'only').join(','), '')
  eq('空数组返回空', tabsToCloseRight([], 'a').join(','), '')
  eq('未知 keepId 返回空', tabsToCloseRight(tabs, 'ghost').join(','), '')
  eq('空串 keepId 返回空', tabsToCloseRight(tabs, '').join(','), '')
}

// ---- 2. 纯函数：顺序、引用与只读 ----------------------------------------
{
  const before = tabs.map((t) => t.id).join(',')
  const right = tabsToCloseRight(tabs, 'a')
  eq('返回顺序与标签栏一致', right.join(','), 'b,c,d')
  check('不修改原数组', tabs.map((t) => t.id).join(',') === before)
  check('返回新数组', right !== tabs)
  const rich = [{ id: 'x', title: '甲' }, { id: 'y', title: '乙' }, { id: 'z', title: '丙' }]
  eq('带额外字段也能算', tabsToCloseRight(rich, 'x').join(','), 'y,z')
  const frozen = Object.freeze([{ id: 'p' }, { id: 'q' }, { id: 'r' }])
  eq('只读数组可用', tabsToCloseRight(frozen, 'p').join(','), 'q,r')
  check('rightCount 与清单长度一致', tabsToCloseRight(tabs, 'b').length === tabs.length - 2)
}

// ---- 3. 纯函数：与上一轮标签循环同住一个模块 ----------------------------
{
  eq('nextTabId 仍正向循环', nextTabId(tabs, 'd', 1), 'a')
  eq('nextTabId 仍反向循环', nextTabId(tabs, 'a', -1), 'd')
  eq('nextTabId 空数组仍 null', nextTabId([], null, 1), null)
}

// ---- 4. 接线：Ctrl+W ----------------------------------------------------
{
  const src = read('../src/components/Workspace.tsx')
  check('引入 tabsToCloseRight', /import \{ nextTabId, tabsToCloseRight \} from '\.\.\/lib\/tab-cycle'/.test(src))
  check('Ctrl+W 只在有 activeId 时挂', /if \(!activeId\) return[\s\S]{0,500}e\.key\.toLowerCase\(\) !== 'w'/.test(src))
  check('跳过已处理/Alt/Shift', /e\.defaultPrevented \|\| e\.altKey \|\| e\.shiftKey/.test(src))
  check('接受 Ctrl 与 Meta', /!\(e\.ctrlKey \|\| e\.metaKey\) \|\| e\.key\.toLowerCase\(\) !== 'w'/.test(src))
  check('先阻止默认行为', /e\.preventDefault\(\)[\s\S]{0,120}e\.stopPropagation\(\)/.test(src))
  check('长按 repeat 先吃掉默认行为但不重复关', /e\.preventDefault\(\)[\s\S]{0,120}e\.stopPropagation\(\)[\s\S]{0,100}if \(e\.repeat\) return[\s\S]{0,100}requestCloseTab\(activeId\)/.test(src))
  check('走 requestCloseTab 而不是裸 closeTab', /void requestCloseTab\(activeId\)/.test(src) && !/\bcloseTab\(activeId\)/.test(src))
  check('捕获阶段挂 window keydown', /window\.addEventListener\('keydown', onKey, true\)/.test(src))
  check('卸载成对移除', /window\.removeEventListener\('keydown', onKey, true\)/.test(src))
  check('effect 依赖 activeId', /\}, \[activeId\]\)/.test(src))
  check('Ctrl+Tab 监听未回退', /nextTabId\(tabs, activeId, e\.shiftKey \? -1 : 1\)/.test(src))
  check('标签栏提示补上 Ctrl+W', /Ctrl\+W 关闭当前标签/.test(src))
}

// ---- 5. 接线：右键关闭右侧 ----------------------------------------------
{
  const src = read('../src/components/Workspace.tsx')
  check('有 closeRight 入口', /const closeRight = async \(keepId: string\) =>/.test(src))
  check('按快照计算右侧清单', /tabsToCloseRight\(useApp\.getState\(\)\.tabs, keepId\)/.test(src))
  check('逐枚走 requestCloseTab', /for \(const id of tabsToCloseRight[\s\S]{0,240}await requestCloseTab\(id\)/.test(src))
  check('取消后停手', /await requestCloseTab\(id\)[\s\S]{0,160}if \(useApp\.getState\(\)\.tabs\.some\(\(t\) => t\.id === id\)\) break/.test(src))
  check('计算 ctxAt', /const ctxAt = ctx \? tabs\.findIndex\(\(t\) => t\.id === ctx\.id\) : -1/.test(src))
  check('计算 rightCount', /const rightCount = ctxAt >= 0 \? tabs\.length - ctxAt - 1 : 0/.test(src))
  check('右键按钮按 rightCount 禁用', /disabled=\{rightCount === 0\}/.test(src))
  check('右键按钮文案带数量', /关闭右侧标签\{rightCount > 0 \? ` \(\$\{rightCount\}\)` : ''\}/.test(src))
  check('点击执行 closeRight 并收菜单', /void closeRight\(ctx\.id\); setCtx\(null\)/.test(src))
  check('原有保存/关闭/关闭其他未回退', /saveTab\(ctx\.id\)/.test(src) &&
    /void requestCloseTab\(ctx\.id\)/.test(src) && /void closeOthers\(ctx\.id\)/.test(src))
}

// ---- 6. 样式 ------------------------------------------------------------
{
  const css = read('../src/index.css') + read('../src/components/Workspace.css')
  check('右键菜单禁用态有样式', /\.tab-ctxmenu button:disabled \{/.test(css))
  check('禁用态不改背景', /\.tab-ctxmenu button:disabled \{[^}]*background: transparent/.test(css))
}

const total = ok.length + bad.length
console.log(`\n标签关闭：${ok.length}/${total} 通过`)
if (bad.length) {
  console.log('\n失败：')
  for (const b of bad) console.log(' - ' + b)
  process.exitCode = 1
}
