// v0.294 恢复关闭标签断言。
//
// Ctrl+Shift+T 只从关闭栈取回有磁盘路径的标签：栈顶是最近关闭的一枚，
// 同一路径重复关闭会去重并移到栈顶，最多保留 12 枚。未命名/模板标签不进栈。
//
// 跑法：npx vite-node scripts/test-workspace-tab-reopen.mjs

import fs from 'node:fs'
import { CLOSED_TAB_LIMIT, popClosedTab, pushClosedTab } from '../src/lib/closed-tabs.ts'

const ok = []
const bad = []
const check = (name, cond, extra = '') => (cond ? ok : bad).push(name + (extra ? ` — ${extra}` : ''))
const eq = (name, got, want) => check(name, got === want, `得到 ${JSON.stringify(got)} / 期望 ${JSON.stringify(want)}`)
const read = (p) => fs.readFileSync(new URL(p, import.meta.url), 'utf8')

const a = { path: 'C:/docs/a.docx', title: '甲', kind: 'doc' }
const b = { path: 'C:/docs/b.xlsx', title: '乙', kind: 'sheet' }
const c = { path: 'C:/docs/c.pptx', title: '丙', kind: 'ppt' }

// ---- 1. 入栈：栈顶是最近关闭 --------------------------------------------
{
  const empty = []
  const one = pushClosedTab(empty, a)
  eq('空栈入栈得到一枚', one.length, 1)
  eq('空栈入栈内容', one[0].path, a.path)
  check('空栈入栈不改原数组', empty.length === 0)
  const two = pushClosedTab(one, b)
  eq('后关闭的排在栈顶', two.map((t) => t.path).join(','), `${b.path},${a.path}`)
  eq('标题保留', two[0].title, b.title)
  eq('类型保留', two[0].kind, b.kind)
  const frozen = Object.freeze([Object.freeze({ ...a })])
  eq('只读栈可用', pushClosedTab(frozen, b)[0].path, b.path)
}

// ---- 2. 出栈：标准 LIFO ------------------------------------------------
{
  const stack = [b, a]
  const { entry, rest } = popClosedTab(stack)
  eq('取栈顶', entry.path, b.path)
  eq('余下保持顺序', rest.map((t) => t.path).join(','), a.path)
  eq('原栈长度不变', stack.length, 2)
  const empty = popClosedTab([])
  eq('空栈取回 null', empty.entry, null)
  eq('空栈余下为空', empty.rest.length, 0)
  const single = popClosedTab([a])
  eq('单枚取回', single.entry.path, a.path)
  eq('单枚余下为空', single.rest.length, 0)
}

// ---- 3. 去重、上限与空路径 ----------------------------------------------
{
  const stack = pushClosedTab(pushClosedTab([], a), b)
  const again = pushClosedTab(stack, a)
  eq('同路径去重', again.length, 2)
  eq('同路径移到栈顶', again[0].path, a.path)
  eq('同路径保留最新标题', again[0].title, a.title)
  const many = [a, b, c].map((t, i) => ({ ...t, title: `${t.title}${i}` }))
  const limited = pushClosedTab(many, { ...a, title: '最新甲' }, 2)
  eq('自定义上限生效', limited.length, 2)
  eq('自定义上限保留最新', limited[0].title, '最新甲')
  eq('自定义上限截掉最旧', limited[1].path, b.path)
  eq('上限 0 清空', pushClosedTab(many, a, 0).length, 0)
  eq('负上限清空', pushClosedTab(many, a, -3).length, 0)
  eq('空路径不入栈', pushClosedTab([a], { ...b, path: '' }).length, 1)
  eq('空路径不改栈内容', pushClosedTab([a], { ...b, path: '' })[0].path, a.path)
  const noPath = [a]
  const noPathResult = pushClosedTab(noPath, { ...b, path: '' })
  check('空路径返回新数组且不改输入', noPathResult !== noPath && noPath.length === 1)
}

// ---- 4. 默认上限 -------------------------------------------------------
{
  let stack = []
  for (let i = 0; i < CLOSED_TAB_LIMIT + 3; i++) {
    stack = pushClosedTab(stack, {
      path: `C:/docs/${i}.pdf`,
      title: `第 ${i} 枚`,
      kind: 'pdf',
    })
  }
  eq('默认上限为 12', stack.length, 12)
  eq('默认上限保留最后关闭的', stack[0].title, `第 ${CLOSED_TAB_LIMIT + 2} 枚`)
  eq('默认上限截掉最早的', stack[stack.length - 1].title, '第 3 枚')
  eq('默认上限常量', CLOSED_TAB_LIMIT, 12)
}

// ---- 5. 接线：store 与 open --------------------------------------------
{
  const store = read('../src/store.ts')
  check('store 引入纯函数与类型', /import \{ popClosedTab, pushClosedTab, type ClosedTab \} from '\.\/lib\/closed-tabs'/.test(store))
  check('store 持有 closedTabs', /closedTabs: ClosedTab\[\]/.test(store))
  check('store 暴露 rememberClosedTab', /rememberClosedTab: \(tab: Tab\) => void/.test(store))
  check('store 暴露 takeClosedTab', /takeClosedTab: \(\) => ClosedTab \| undefined/.test(store))
  check('初始化 closedTabs 为空', /closedTabs: \[\]/.test(store))
  check('无 path 不记关闭栈', /rememberClosedTab: \(tab\) => \{[\s\S]{0,100}const path = tab\.path[\s\S]{0,80}if \(!path\) return/.test(store))
  check('记录时走 pushClosedTab', /pushClosedTab\(s\.closedTabs, \{[\s\S]{0,80}path,[\s\S]{0,80}title: tab\.title,[\s\S]{0,80}kind: tab\.kind/.test(store))
  check('取回时走 popClosedTab', /takeClosedTab: \(\) => \{[\s\S]{0,120}popClosedTab\(closedTabs\)/.test(store))
  check('取到才写回余下栈', /if \(!entry\) return undefined[\s\S]{0,80}set\(\{ closedTabs: rest \}\)/.test(store))
}

{
  const open = read('../src/lib/open.ts')
  check('reopenClosedTab 已导出', /export function reopenClosedTab\(\): boolean/.test(open))
  check('reopen 先取栈顶再 openPath', /takeClosedTab\(\)[\s\S]{0,80}if \(!entry\) return false[\s\S]{0,80}return openPath\(entry\.path\)/.test(open))
  check('requestCloseTab 取 rememberClosedTab', /const \{ tabs, closeTab, rememberClosedTab \} = useApp\.getState\(\)/.test(open))
  check('关闭前记录带 path 的标签', /if \(!ok\) return[\s\S]{0,80}rememberClosedTab\(tab\)[\s\S]{0,40}closeTab\(id\)/.test(open))
  check('关闭仍先走脏文件确认', /if \(tab\.dirty\)[\s\S]{0,220}confirm\(/.test(open))
}

// ---- 6. 接线：App 的 Ctrl+Shift+T --------------------------------------
{
  const app = read('../src/App.tsx')
  check('App 引入 reopenClosedTab', /import \{ openPath, reopenClosedTab, requestCloseTab \} from '\.\/lib\/open'/.test(app))
  check('识别 Ctrl+Shift+T', /k === 't' && e\.shiftKey && !e\.altKey && !e\.defaultPrevented/.test(app))
  check('T 分支先 preventDefault', /k === 't' && e\.shiftKey[\s\S]{0,160}e\.preventDefault\(\)/.test(app))
  check('长按 repeat 不连续恢复', /e\.preventDefault\(\)[\s\S]{0,80}if \(!e\.repeat\) reopenClosedTab\(\)/.test(app))
  check('T 分支不要求 activeId', /k === 't' && e\.shiftKey[\s\S]{0,300}reopenClosedTab\(\)/.test(app) &&
    !/k === 't' && e\.shiftKey && activeId/.test(app))
  check('保留 Ctrl+W / Ctrl+O / Ctrl+N', /k === 'w' && activeId/.test(app) && /k === 'o'/.test(app) && /k === 'n'/.test(app))
}

// ---- 7. 接线：Workspace 菜单与提示 ------------------------------------
{
  const ws = read('../src/components/Workspace.tsx')
  check('Workspace 引入 reopenClosedTab', /import \{ requestCloseTab, reopenClosedTab \} from '\.\.\/lib\/open'/.test(ws))
  check('订阅 closedTabs 数量', /const closedCount = useApp\(\(s\) => s\.closedTabs\.length\)/.test(ws))
  check('标签栏提示补 Ctrl+Shift+T', /Ctrl\+Shift\+T 恢复关闭的标签/.test(ws))
  check('右键菜单有恢复入口', /恢复关闭的标签/.test(ws))
  check('没有可恢复项时禁用', /disabled=\{closedCount === 0\}/.test(ws))
  check('菜单项带数量文案', /恢复关闭的标签\{closedCount > 0 \? ` \(\$\{closedCount\}\)` : ''\}/.test(ws))
  check('点击执行并收菜单', /reopenClosedTab\(\); setCtx\(null\)/.test(ws))
  check('关闭右侧入口未回退', /关闭右侧标签\{rightCount > 0 \? ` \(\$\{rightCount\}\)` : ''\}/.test(ws))
}

// ---- 8. 样式与旧守卫 ---------------------------------------------------
{
  const css = read('../src/index.css') + read('../src/components/Workspace.css')
  check('右键菜单禁用态仍存在', /\.tab-ctxmenu button:disabled \{/.test(css))
  const old = read('../scripts/test-workspace-tab-close.mjs')
  check('旧关闭守卫仍覆盖 requestCloseTab', /requestCloseTab/.test(old) && /activeId/.test(old))
}

const total = ok.length + bad.length
console.log(`\n标签恢复：${ok.length}/${total} 通过`)
if (bad.length) {
  console.log('\n失败：')
  for (const b of bad) console.log(' - ' + b)
  process.exitCode = 1
}
