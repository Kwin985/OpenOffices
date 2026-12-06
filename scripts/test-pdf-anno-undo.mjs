// v0.269 守卫：PDF 标注编辑的撤销/重做。
//
// 两层：
// ① 纯逻辑——直接复用 history.ts，钉住「快照引用 = 上一份 annos 数组」这条前提：
//    加/删/改都换新数组，旧数组不会被后续编辑改脏；连续打字/拖动靠 key 合并。
// ② 接线——PdfViewer 里所有用户侧标注改动必须走 editAnnos，载入/导入要清历史，
//    Ctrl+Z 只在标注模式接管，且输入控件让位。
//
// 跑法：npx vite-node scripts/test-pdf-anno-undo.mjs

import fs from 'node:fs'
import { createUndoStack } from '../src/lib/history.ts'

const ok = []
const bad = []
const check = (name, cond, extra = '') => (cond ? ok : bad).push(name + (extra ? ` — ${extra}` : ''))
const eq = (name, got, want) => check(name, got === want, `得到 ${JSON.stringify(got)} / 期望 ${JSON.stringify(want)}`)
const read = (p) => fs.readFileSync(new URL(p, import.meta.url), 'utf8')

const A = { id: 'a', kind: 'highlight', page: 1, rects: [{ x: 10, y: 10, w: 20, h: 8 }], color: '#ffd54a' }
const B = { id: 'b', kind: 'textbox', page: 2, rects: [{ x: 30, y: 30, w: 80, h: 20 }], color: '#ffd54a', content: '' }

// ── ① 纯逻辑：加标注 → 撤销 → 重做 ────────────────────────────────────
{
  const s0 = [A]
  const s1 = [...s0, B]
  const h = createUndoStack({ coalesceMs: 0 })
  h.record(s0)
  eq('加一枚后可撤销', h.canUndo(), true)
  const back = h.undo(s1)
  check('撤销回到加之前（数组引用）', back === s0)
  eq('撤销后只剩 1 枚', back.length, 1)
  const again = h.redo(back)
  check('重做回到加之后', again === s1)
  eq('重做后恢复 2 枚', again.length, 2)
}

// ── ② 纯逻辑：删标注后撤销要能还原（filter 换数组，不是原地 splice）──
{
  const s0 = [A, B]
  const s1 = s0.filter((x) => x.id !== 'a')
  const h = createUndoStack({ coalesceMs: 0 })
  h.record(s0)
  const back = h.undo(s1)
  check('删除后撤销还原同一快照', back === s0)
  eq('还原后两枚都在', back.length, 2)
  eq('原快照没被 filter 改脏', s0.length, 2)
}

// ── ③ 纯逻辑：改内容/颜色/位置按 key 合并成一步 ──────────────────────
{
  let t = 0
  const h = createUndoStack({ coalesceMs: 700, now: () => t })
  const s0 = [{ ...A, content: '' }]
  eq('第一下打字压栈', h.record(s0, 'note:a'), true)
  t = 100
  eq('窗口内第二下被合并', h.record([{ ...A, content: '你' }], 'note:a'), false)
  t = 300
  eq('窗口内第三下被合并', h.record([{ ...A, content: '你好' }], 'note:a'), false)
  const back = h.undo([{ ...A, content: '你好呀' }])
  check('一次撤销回到空内容', back === s0)
  eq('合并后仍是一步', h.depth().undo, 0)

  // 换 key 另起一步：改色与改字不是同一段输入
  t = 400
  eq('换 key 另起一步', h.record(s0, 'color:a'), true)
}

// ── ④ 纯逻辑：拖动同一枚形状的连续 pointermove 合并 ──────────────────
{
  let t = 0
  const h = createUndoStack({ coalesceMs: 700, now: () => t })
  const s0 = [{ ...A }]
  eq('第一次 move 压栈', h.record(s0, 'move:a'), true)
  for (let i = 1; i <= 20; i++) {
    t = i * 10
    h.record([{ ...A, rects: [{ ...A.rects[0], x: A.rects[0].x + i }] }], 'move:a')
  }
  eq('20 次 pointermove 仍只有一步', h.depth().undo, 1)
  const back = h.undo([{ ...A, rects: [{ ...A.rects[0], x: 30 }] }])
  check('撤销回到拖动前的位置', back === s0)
}

// ── ⑤ 纯逻辑：载入新文件/导入标注清空历史（基线变化不算编辑）────────
{
  const h = createUndoStack({ coalesceMs: 0 })
  h.record([A])
  h.record([A, B])
  eq('清空前有 2 步', h.depth().undo, 2)
  h.clear()
  eq('清空后不可撤销', h.canUndo(), false)
  eq('清空后不可重做', h.canRedo(), false)
  eq('空栈撤销返回 undefined', h.undo([]), undefined)
}

// ── ⑥ 纯逻辑：撤销后新编辑清空 redo（标准分支）───────────────────────
{
  const h = createUndoStack({ coalesceMs: 0 })
  h.record([A])
  const back = h.undo([A, B])
  eq('撤销后 redo 有货', h.canRedo(), true)
  h.record(back)
  eq('新编辑清空 redo', h.canRedo(), false)
}

// ── ⑦ 接线：历史栈与记账 effect ───────────────────────────────────────
{
  const src = read('../src/components/PdfViewer.tsx')
  check('引入 createUndoStack 与 UndoStack 类型',
    /import \{ createUndoStack, type UndoStack \} from '\.\.\/lib\/history'/.test(src))
  check('历史栈 50 步 / 700ms 合并',
    /createUndoStack<PdfAnno\[\]>\(\{ limit: 50, coalesceMs: 700 \}\)/.test(src))
  check('存 annos 数组引用', /const annoPrevRef = useRef<PdfAnno\[\]>\(annos\)/.test(src))
  check('记账在提交后的 effect 里，不在 setState updater 里',
    /useEffect\(\(\) => \{[\s\S]{0,900}annoHist\.record\(annoPrevRef\.current, annoKeyRef\.current\)[\s\S]{0,300}\}, \[annos\]\)/.test(src))
  check('reset 旗清历史而不是记一步', /if \(annoResetRef\.current\) \{[\s\S]{0,220}annoHist\.clear\(\)/.test(src))
  check('apply 旗跳过记账直接 return', /if \(annoApplyRef\.current\) \{[\s\S]{0,200}return/.test(src))
}

// ── ⑧ 接线：所有用户侧改动都走 editAnnos ─────────────────────────────
{
  const src = read('../src/components/PdfViewer.tsx')
  eq('全文件只剩 4 处直接 setAnnos（editAnnos / 载入清空 / 导入合并 / 撤销回放）',
    (src.match(/setAnnos\(/g) ?? []).length, 4)
  check('editAnnos 先写合并键再 setAnnos',
    /const editAnnos = \(fn: \(prev: PdfAnno\[\]\) => PdfAnno\[\], key\?: string\) => \{\s*annoKeyRef\.current = key\s*setAnnos\(fn\)\s*\}/.test(src))
  check('高亮走 editAnnos', /const addHighlight[\s\S]{0,300}editAnnos\(\(a\) => \[\.\.\.a, \{ id: nid\(\), kind: 'highlight'/.test(src))
  check('便签走 editAnnos', /const addNote[\s\S]{0,500}editAnnos\(\(a\) => \[/.test(src))
  check('删除走 editAnnos', /const removeAnno = \(id: string\) => \{\s*editAnnos\(\(a\) => a\.filter/.test(src))
  check('便签正文合并键 note:id', /`note:\$\{id\}`/.test(src))
  check('改色合并键 color:id', /`color:\$\{id\}`/.test(src))
  check('文本框改字合并键 patch:id', /`patch:\$\{id\}`/.test(src))
  check('拖动合并键 move:id', /`move:\$\{d\.id\}`/.test(src))
  check('图章落章走 editAnnos', /kind: 'stamp'[\s\S]{0,100}editAnnos|editAnnos[\s\S]{0,200}kind: 'stamp'/.test(src))
  check('文本框落框走 editAnnos', /kind: 'textbox'[\s\S]{0,100}editAnnos|editAnnos[\s\S]{0,200}kind: 'textbox'/.test(src))
  check('手绘落笔走 editAnnos', /editAnnos\(\(list\) => \[\.\.\.list, \{ id: nid\(\), kind: d\.kind/.test(src))
}

// ── ⑨ 接线：载入 / 导入都立 reset 旗 ─────────────────────────────────
{
  const src = read('../src/components/PdfViewer.tsx')
  const flags = (src.match(/annoResetRef\.current = true/g) ?? []).length
  check('两处基线变化都清历史（载入 + 导入）', flags >= 2, `找到 ${flags} 处`)
  check('载入清空 annos 前立旗', /annoResetRef\.current = true\s*\n\s*setAnnos\(\[\]\)/.test(src))
  check('导入合并前立旗', /annoResetRef\.current = true\s*\n\s*setAnnos\(\(cur\) => \[\.\.\.out, \.\.\.cur\]\)/.test(src))
}

// ── ⑩ 接线：撤销/重做回放的界面收尾 ──────────────────────────────────
{
  const src = read('../src/components/PdfViewer.tsx')
  check('回放直接 setAnnos(next)', /const applyAnnoHistory = \(next: PdfAnno\[\], label: string\) => \{\s*annoApplyRef\.current = true\s*setAnnos\(next\)/.test(src))
  check('回放清便签/文本框/弹层/草稿',
    /setNoteOpen\(''\)\s*setTextBoxOpen\(''\)\s*setPop\(null\)\s*setDraft\(null\)/.test(src))
  check('回放只清已不存在的选中项',
    /if \(!keep \|\| !next\.some\(\(a\) => a\.id === keep\)\) setSelAnno\(null\)/.test(src))
  check('回放标脏', /setDraft\(null\)\s*markDirty\(tab\.id, true\)/.test(src))
  check('回放给保存提示', /doneRef\.current\?\.show\(\[\], label\)/.test(src))
  check('回放后刷新按钮可用态', /bumpAnnoHist\(\)/.test(src))
  check('无历史时给一句人话', /没有可撤销的标注编辑/.test(src) && /没有可重做的标注编辑/.test(src))
}

// ── ⑪ 接线：键盘入口与按钮 ───────────────────────────────────────────
{
  const src = read('../src/components/PdfViewer.tsx')
  check('Ctrl+Z / Ctrl+Shift+Z / Ctrl+Y 只在标注模式接管',
    /\(e\.ctrlKey \|\| e\.metaKey\) && !e\.altKey && \/\^\[zy\]\$\/i\.test\(e\.key\) && toolRef\.current === 'anno'/.test(src))
  check('输入控件让位（input/textarea/select/contentEditable）',
    /tag !== 'input' && tag !== 'textarea' && tag !== 'select' && el\?\.isContentEditable !== true/.test(src))
  check('Shift 或 Y 走重做', /\/\^y\$\/i\.test\(e\.key\) \|\| e\.shiftKey\) redoAnnoRef\.current\(\)/.test(src))
  check('否则走撤销', /else undoAnnoRef\.current\(\)/.test(src))
  check('keydown effect 用 ref 拿最新函数', /undoAnnoRef\.current = undoAnno[\s\S]{0,100}redoAnnoRef\.current = redoAnno/.test(src))
  check('工具条有撤销按钮', /btn\('↶', undoAnno, !canUndoAnno, '撤销标注编辑 \(Ctrl\+Z\)'\)/.test(src))
  check('工具条有重做按钮', /btn\('↷', redoAnno, !canRedoAnno, '重做标注编辑 \(Ctrl\+Shift\+Z \/ Ctrl\+Y\)'\)/.test(src))
  check('按钮可用态来自历史栈', /const canUndoAnno = annoHist\.canUndo\(\)/.test(src) && /const canRedoAnno = annoHist\.canRedo\(\)/.test(src))
}

console.log(`通过 ${ok.length} 项` + (bad.length ? `，**失败 ${bad.length} 项**` : '，失败 0 项'))
for (const b of bad) console.log(`FAIL ${b}`)
if (bad.length) process.exitCode = 1
