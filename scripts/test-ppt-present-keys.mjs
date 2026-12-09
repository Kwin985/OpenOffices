// v0.266 Impress 放映器标准键断言（F5/Shift+F5 起播、Home/End、数字+Enter 跳页、B/W 黑屏白屏）。
//
// 放映时没有输入框，键盘是唯一的遥控器；这些键位照 PowerPoint/WPS 的口径，
// 纯函数只回答「该做什么」，页码夹取、空输入、超范围都在这里钉住。
//
// 跑法：npx vite-node scripts/test-ppt-present-keys.mjs

import fs from 'node:fs'
import {
  appendGotoDigit,
  gotoFromDigits,
  presentKeyAction,
  presentStartIndex,
} from '../src/lib/present-keys.ts'

const ok = []
const bad = []
const check = (name, cond, extra = '') => (cond ? ok : bad).push(name + (extra ? ` — ${extra}` : ''))
const eq = (name, got, want) => check(name, got === want, `得到 ${JSON.stringify(got)} / 期望 ${JSON.stringify(want)}`)
const read = (p) => fs.readFileSync(new URL(p, import.meta.url), 'utf8')

// ---- 1. 起播页：F5 从头、Shift+F5 从当前 ---------------------------------
{
  eq('F5 从头播', presentStartIndex('first', 5, 10), 0)
  eq('F5 不理会当前页', presentStartIndex('first', 99, 10), 0)
  eq('Shift+F5 从当前页', presentStartIndex('current', 5, 10), 5)
  eq('当前页超出末页时夹到末页', presentStartIndex('current', 99, 10), 9)
  eq('当前页为负时夹到首页', presentStartIndex('current', -3, 10), 0)
  eq('小数当前页向下取整', presentStartIndex('current', 4.9, 10), 4)
  eq('空 deck 落回 0', presentStartIndex('current', 3, 0), 0)
  eq('页数非法落回 0', presentStartIndex('current', 3, Number.NaN), 0)
  eq('当前页非法落回 0', presentStartIndex('current', Number.NaN, 10), 0)
}

// ---- 2. 数字键累加页码 ---------------------------------------------------
{
  eq('空串按 1 得 "1"', appendGotoDigit('', '1'), '1')
  eq('先按 0 不占位', appendGotoDigit('', '0'), '')
  eq('连按两个 0 仍为空', appendGotoDigit('0', '0'), '')
  eq('1 后按 2 得 "12"', appendGotoDigit('1', '2'), '12')
  eq('前导 0 被吃掉', appendGotoDigit('00', '7'), '7')
  eq('中间 0 保留', appendGotoDigit('10', '2'), '102')
  eq('最多 4 位', appendGotoDigit('1234', '5'), '1234')
  eq('非数字原样返回', appendGotoDigit('12', 'a'), '12')
  eq('功能键原样返回', appendGotoDigit('12', 'Enter'), '12')
}

// ---- 3. 页码 → 0 基下标 --------------------------------------------------
{
  eq('空串不跳', gotoFromDigits('', 10), null)
  eq('0 页不跳', gotoFromDigits('0', 10), null)
  eq('第 1 页 → 下标 0', gotoFromDigits('1', 10), 0)
  eq('第 12 页 → 下标 11', gotoFromDigits('12', 12), 11)
  eq('末页可跳', gotoFromDigits('10', 10), 9)
  eq('超出页数给 null', gotoFromDigits('11', 10), null)
  eq('空 deck 给 null', gotoFromDigits('1', 0), null)
  eq('页数非法给 null', gotoFromDigits('1', Number.NaN), null)
  eq('非数字给 null', gotoFromDigits('1a', 10), null)
  eq('超过 4 位给 null', gotoFromDigits('12345', 10), null)
  eq('带前导 0 仍可解析', gotoFromDigits('0001', 10), 0)
}

// ---- 4. 非数字键 → 动作 --------------------------------------------------
{
  eq('Esc 退出', presentKeyAction('Escape'), 'exit')
  eq('N 备注', presentKeyAction('n'), 'notes')
  eq('Shift+N 也认', presentKeyAction('N'), 'notes')
  eq('P 演讲者视图', presentKeyAction('p'), 'presenter')
  eq('Shift+P 也认', presentKeyAction('P'), 'presenter')
  eq('B 黑屏', presentKeyAction('b'), 'blank-black')
  eq('Shift+B 也认', presentKeyAction('B'), 'blank-black')
  eq('句点黑屏', presentKeyAction('.'), 'blank-black')
  eq('W 白屏', presentKeyAction('w'), 'blank-white')
  eq('Shift+W 也认', presentKeyAction('W'), 'blank-white')
  eq('逗号白屏', presentKeyAction(','), 'blank-white')
  eq('Home 首页', presentKeyAction('Home'), 'first')
  eq('End 末页', presentKeyAction('End'), 'last')
  eq('右箭头下一页', presentKeyAction('ArrowRight'), 'next')
  eq('空格下一页', presentKeyAction(' '), 'next')
  eq('Enter 下一页', presentKeyAction('Enter'), 'next')
  eq('PageDown 下一页', presentKeyAction('PageDown'), 'next')
  eq('左箭头上一页', presentKeyAction('ArrowLeft'), 'prev')
  eq('退格上一页', presentKeyAction('Backspace'), 'prev')
  eq('PageUp 上一页', presentKeyAction('PageUp'), 'prev')
  eq('数字键交给累加器', presentKeyAction('7'), null)
  eq('不认识给 null', presentKeyAction('F2'), null)
}

// ---- 5. 接线：编辑态起播 / 放映态状态机 / 覆盖层 -------------------------
{
  const src = read('../src/components/PptEditor.tsx')
  const css = read('../src/index.css') + read('../src/components/PptEditor.css')
  check('引入 present-keys', /from '\.\.\/lib\/present-keys'/.test(src))
  check('F5 先于输入框守卫', /if \(e\.key === 'F5' && !e\.ctrlKey && !e\.altKey && !e\.metaKey\)/.test(src))
  check('Shift+F5 从当前页', /startPresent\(e\.shiftKey \? 'first' : 'current'\)/.test(src))
  check('工具栏按钮从当前页起播', /onClick=\{\(\) => startPresent\('current'\)\}/.test(src))
  check('按钮标题写明 F5 两档', /F5 从头，Shift\+F5 从当前页/.test(src))
  check('起播共用 presentStartIndex', /setPresentIdx\(presentStartIndex\(mode, cur, deck\.slides\.length\)\)/.test(src))
  check('起播清黑屏与页码缓冲', /setBlank\(null\)\s*\n\s*gotoRef\.current = ''/.test(src))
  check('数字键走 appendGotoDigit', /appendGotoDigit\(gotoRef\.current, e\.key\)/.test(src))
  check('Enter 先看页码缓冲', /if \(e\.key === 'Enter' && gotoRef\.current\)/.test(src))
  check('超范围页码吞掉不翻页', /else gotoRef\.current = '' \/\/ 页码超出范围/.test(src))
  check('跳页走统一 goSlide', /const goSlide = \(idx: number\) =>/.test(src))
  check('goSlide 夹取页码', /presentStartIndex\('current', idx, deck\.slides\.length\)/.test(src))
  check('Home/End 走 goSlide', /action === 'first'\) goSlide\(0\)/.test(src))
  check('End 到末页', /action === 'last'\) goSlide\(deck\.slides\.length - 1\)/.test(src))
  check('B 切换黑屏', /v === 'black' \? null : 'black'/.test(src))
  check('W 切换白屏', /v === 'white' \? null : 'white'/.test(src))
  check('翻页时恢复黑屏', /action === 'next'\) \{\s*\n\s*setBlank\(null\)/.test(src))
  check('黑屏覆盖层挂在放映层', /className=\{`ppt-present-blank \$\{blank\}`\}/.test(src))
  check('点覆盖层恢复', /setBlank\(null\)/.test(src))
  check('放映条提示新键位', /Home\/End 首末 · 数字\+Enter 跳页 · B 黑屏 · W 白屏/.test(src))
  check('CSS 有黑屏底', /\.ppt-present-blank\.black \{\s*\n\s*background: #000;/.test(css))
  check('CSS 有白屏底', /\.ppt-present-blank\.white \{\s*\n\s*background: #fff;/.test(css))
}

console.log(`通过 ${ok.length} 项` + (bad.length ? `，**失败 ${bad.length} 项**` : '，失败 0 项'))
for (const b of bad) console.log(`FAIL ${b}`)
if (bad.length) process.exitCode = 1
