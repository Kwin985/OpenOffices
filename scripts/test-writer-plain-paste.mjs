// v0.267 Writer 纯文本粘贴断言（Ctrl+Shift+V）。
//
// 钉三件事：① 快捷键判定只认 Ctrl/Cmd+Shift+V，Alt 组合不抢；
// ② text/plain 读取统一换行、空串返回 null、只有空白仍算有效；
// ③ 组件接线是「keydown 置旗 → paste 事件走 view.pasteText」，不碰异步剪贴板权限。
//
// 跑法：npx vite-node scripts/test-writer-plain-paste.mjs

import fs from 'node:fs'
import { isPlainPasteShortcut, plainPasteText } from '../src/lib/plain-paste.ts'

const ok = []
const bad = []
const check = (name, cond, extra = '') => (cond ? ok : bad).push(name + (extra ? ` — ${extra}` : ''))
const eq = (name, got, want) => check(name, got === want, `得到 ${JSON.stringify(got)} / 期望 ${JSON.stringify(want)}`)
const read = (p) => fs.readFileSync(new URL(p, import.meta.url), 'utf8')

// ---- 1. 快捷键判定 -------------------------------------------------------
{
  eq('Ctrl+Shift+V 命中', isPlainPasteShortcut({ key: 'v', ctrlKey: true, shiftKey: true }), true)
  eq('Cmd+Shift+V 命中', isPlainPasteShortcut({ key: 'v', metaKey: true, shiftKey: true }), true)
  eq('大写 V 也命中', isPlainPasteShortcut({ key: 'V', ctrlKey: true, shiftKey: true }), true)
  eq('只按 Ctrl+V 不命中', isPlainPasteShortcut({ key: 'v', ctrlKey: true }), false)
  eq('只按 Shift+V 不命中', isPlainPasteShortcut({ key: 'v', shiftKey: true }), false)
  eq('Ctrl+Alt+Shift+V 让给 AltGr', isPlainPasteShortcut({ key: 'v', ctrlKey: true, altKey: true, shiftKey: true }), false)
  eq('Ctrl+Shift+C 不命中', isPlainPasteShortcut({ key: 'c', ctrlKey: true, shiftKey: true }), false)
  eq('无修饰键不命中', isPlainPasteShortcut({ key: 'v' }), false)
}

// ---- 2. text/plain 读取 --------------------------------------------------
{
  const fake = (text) => ({
    asked: [],
    getData(type) {
      this.asked.push(type)
      return type === 'text/plain' ? text : '<b>富文本</b>'
    },
  })
  const d = fake('甲乙丙')
  eq('取到纯文本', plainPasteText(d), '甲乙丙')
  eq('只问 text/plain', d.asked.join(','), 'text/plain')
  eq('空串给 null', plainPasteText(fake('')), null)
  eq('没有剪贴板给 null', plainPasteText(null), null)
  eq('undefined 给 null', plainPasteText(undefined), null)
  eq('CRLF 统一成 LF', plainPasteText(fake('甲\r\n乙')), '甲\n乙')
  eq('孤立 CR 也统一', plainPasteText(fake('甲\r乙')), '甲\n乙')
  eq('只有空白仍是有效内容', plainPasteText(fake('   ')), '   ')
  eq('前后空白不 trim', plainPasteText(fake(' 甲 ')), ' 甲 ')
  eq('换行保留', plainPasteText(fake('甲\n\n乙')), '甲\n\n乙')
}

// ---- 3. 接线：keydown 置旗 → paste 走 pasteText -------------------------
{
  const src = read('../src/components/DocEditor.tsx')
  const lib = read('../src/lib/plain-paste.ts')
  const libCode = lib.split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n')
  check('引入纯文本粘贴模块', /from '\.\.\/lib\/plain-paste'/.test(src))
  check('置旗 ref 存在', /const plainPasteRef = useRef\(false\)/.test(src))
  check('超时 ref 存在', /const plainPasteTimerRef = useRef\(0\)/.test(src))
  check('keydown 判纯文本快捷键', /if \(isPlainPasteShortcut\(event\)\) \{/.test(src))
  check('keydown 只置旗不 preventDefault', /plainPasteRef\.current = true\s*\n\s*if \(plainPasteTimerRef\.current\)/.test(src))
  check('1.2 秒后自动撤旗', /window\.setTimeout\(\(\) => \{\s*\n\s*plainPasteRef\.current = false\s*\n\s*\}, 1200\)/.test(src))
  check('paste 先看纯文本旗', /if \(plainPasteRef\.current\) \{\s*\n\s*plainPasteRef\.current = false/.test(src))
  check('读取 clipboardData 的 text/plain', /plainPasteText\(event\.clipboardData\)/.test(src))
  check('走 ProseMirror 的 pasteText', /view\.pasteText\(text\)/.test(src))
  check('插入成功才标脏', /if \(inserted\) markDirty\(tab\.id, true\)/.test(src))
  check('纯文本分支在图片分支之前', src.indexOf('plainPasteText(event.clipboardData)') < src.indexOf("it.type.startsWith('image/')"))
  check('纯文本模块不碰异步剪贴板权限', !/navigator\.clipboard/.test(libCode))
}

console.log(`通过 ${ok.length} 项` + (bad.length ? `，**失败 ${bad.length} 项**` : '，失败 0 项'))
for (const b of bad) console.log(`FAIL ${b}`)
if (bad.length) process.exitCode = 1
