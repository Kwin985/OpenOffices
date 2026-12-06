// v0.291 全局标签循环（Ctrl+Tab / Ctrl+Shift+Tab）断言。
//
// 纯换算在 lib/tab-cycle.ts；Workspace 只负责捕获按键、阻止默认行为和 setActive。
// 跑法：npx vite-node scripts/test-workspace-tab-cycle.mjs

import fs from 'node:fs'
import { nextTabId } from '../src/lib/tab-cycle.ts'

const ok = []
const bad = []
const check = (name, cond, extra = '') => (cond ? ok : bad).push(name + (extra ? ` — ${extra}` : ''))
const eq = (name, got, want) => check(name, got === want, `得到 ${JSON.stringify(got)} / 期望 ${JSON.stringify(want)}`)
const read = (p) => fs.readFileSync(new URL(p, import.meta.url), 'utf8')

const tabs = [{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'd' }]
const id = (arr, active, dir) => nextTabId(arr, active, dir)

// ---- 1. 纯函数：空/单标签 ------------------------------------------------
{
  eq('空标签正向为 null', id([], null, 1), null)
  eq('空标签反向为 null', id([], null, -1), null)
  eq('空标签带 activeId 仍为 null', id([], 'a', 1), null)
  eq('单标签正向仍返回自己', id([{ id: 'only' }], 'only', 1), 'only')
  eq('单标签反向仍返回自己', id([{ id: 'only' }], 'only', -1), 'only')
  eq('单标签 activeId 缺失正向仍返回唯一页', id([{ id: 'only' }], null, 1), 'only')
  eq('单标签 activeId 缺失反向仍返回唯一页', id([{ id: 'only' }], 'gone', -1), 'only')
}

// ---- 2. 纯函数：正向循环 ------------------------------------------------
{
  eq('第一页正向到第二页', id(tabs, 'a', 1), 'b')
  eq('中间页正向到后一页', id(tabs, 'b', 1), 'c')
  eq('倒数第二页正向到末页', id(tabs, 'c', 1), 'd')
  eq('末页正向回第一页', id(tabs, 'd', 1), 'a')
  eq('两页时正向互换', id(tabs.slice(0, 2), 'a', 1), 'b')
  eq('两页时末页回首页', id(tabs.slice(0, 2), 'b', 1), 'a')
}

// ---- 3. 纯函数：反向循环 ------------------------------------------------
{
  eq('第一页反向到末页', id(tabs, 'a', -1), 'd')
  eq('末页反向到前一页', id(tabs, 'd', -1), 'c')
  eq('中间页反向到前一页', id(tabs, 'c', -1), 'b')
  eq('第二页反向回第一页', id(tabs, 'b', -1), 'a')
  eq('两页时首页反向到末页', id(tabs.slice(0, 2), 'a', -1), 'b')
  eq('两页时末页反向到首页', id(tabs.slice(0, 2), 'b', -1), 'a')
}

// ---- 4. 纯函数：activeId 缺失的落点 -------------------------------------
{
  eq('null 正向落到第一页', id(tabs, null, 1), 'a')
  eq('null 反向落到最后一页', id(tabs, null, -1), 'd')
  eq('未知 id 正向落到第一页', id(tabs, 'ghost', 1), 'a')
  eq('未知 id 反向落到最后一页', id(tabs, 'ghost', -1), 'd')
  eq('空串 activeId 当作未知', id(tabs, '', 1), 'a')
}

// ---- 5. 纯函数：不修改输入、只认 id -------------------------------------
{
  const before = tabs.map((t) => t.id).join(',')
  const first = id(tabs, 'a', 1)
  check('输入顺序不变', tabs.map((t) => t.id).join(',') === before)
  check('返回的是已有 id', ['a', 'b', 'c', 'd'].includes(first))
  check('每次返回同一个字符串值', id(tabs, 'a', 1) === id(tabs, 'a', 1))
  const rich = [{ id: 'x', title: '甲' }, { id: 'y', title: '乙' }]
  eq('带额外字段也能算', id(rich, 'x', 1), 'y')
  check('不依赖对象引用', rich[0] !== tabs[0])
  const frozen = Object.freeze([{ id: 'p' }, { id: 'q' }])
  eq('只读数组可用', id(frozen, 'q', 1), 'p')
}

// ---- 6. 接线：Workspace 捕获 Ctrl+Tab -----------------------------------
{
  const src = read('../src/components/Workspace.tsx')
  check('引入 nextTabId', /import \{ nextTabId, tabsToCloseRight \} from '\.\.\/lib\/tab-cycle'/.test(src))
  check('空标签不挂监听', /if \(tabs\.length === 0\) return/.test(src))
  check('监听 Tab 键', /e\.key !== 'Tab'/.test(src))
  check('接受 Ctrl 与 Meta', /!\(e\.ctrlKey \|\| e\.metaKey\)/.test(src))
  check('不动 Alt 组合', /e\.altKey/.test(src))
  check('尊重已被处理的按键', /e\.defaultPrevented/.test(src))
  check('先阻止默认行为', /e\.preventDefault\(\)[\s\S]{0,120}e\.stopPropagation\(\)/.test(src))
  check('捕获阶段挂 window keydown', /window\.addEventListener\('keydown', onKey, true\)/.test(src))
  check('卸载时成对移除', /window\.removeEventListener\('keydown', onKey, true\)/.test(src))
  check('Shift 反向', /nextTabId\(tabs, activeId, e\.shiftKey \? -1 : 1\)/.test(src))
  check('命中不同标签才 setActive', /if \(id && id !== activeId\) setActive\(id\)/.test(src))
  check('effect 依赖 tabs/activeId/setActive', /\}, \[tabs, activeId, setActive\]\)/.test(src))
  check('标签栏有快捷键提示', /Ctrl\+Tab 切换标签/.test(src) && /Ctrl\+W 关闭当前标签/.test(src) && /Ctrl\+Shift\+T 恢复关闭的标签/.test(src))
  check('原有右键保存/关闭/关闭其他未回退', /saveTab\(ctx\.id\)/.test(src) &&
    /requestCloseTab\(ctx\.id\)/.test(src) && /closeOthers\(ctx\.id\)/.test(src))
  check('Ctrl+W 已由关闭轮接管且仍走确认', /void requestCloseTab\(activeId\)/.test(src))
}

const total = ok.length + bad.length
console.log(`\n标签循环：${ok.length}/${total} 通过`)
if (bad.length) {
  console.log('\n失败：')
  for (const b of bad) console.log(' - ' + b)
  process.exitCode = 1
}
