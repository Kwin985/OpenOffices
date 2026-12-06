// v0.261 守卫：Impress 撤销/重做（纯逻辑历史栈 + PptEditor 接线 + 快照不可变性）。
// 跑法：npx vite-node scripts/test-ppt-undo.mjs

import fs from 'node:fs'
import { createUndoStack } from '../src/lib/history.ts'

const ok = []
const bad = []
const check = (n, c, extra = '') => (c ? ok : bad).push(n + (c || !extra ? '' : ` — ${extra}`))

// ── ① 纯逻辑：基本往返 ────────────────────────────────────────────────
{
  const h = createUndoStack({ limit: 50, coalesceMs: 700 })
  check('初始不可撤销/不可重做', !h.canUndo() && !h.canRedo())
  check('空栈撤销返回 undefined', h.undo('now') === undefined)
  check('空栈重做返回 undefined', h.redo('now') === undefined)

  h.record('A')
  check('record 后可撤销', h.canUndo() && h.depth().undo === 1)
  check('撤销回到 A', h.undo('B') === 'A')
  check('撤销后可重做', h.canRedo() && h.depth().redo === 1)
  check('重做回到 B', h.redo('A') === 'B')
  check('往返后栈深复原', h.depth().undo === 1 && h.depth().redo === 0)
}

// ── ② 纯逻辑：连续撤销/连续重做按时间线走 ─────────────────────────────
{
  const h = createUndoStack({ coalesceMs: 0 })
  h.record('S1')
  h.record('S2')
  check('连续撤销回 S1 → S2', h.undo('S3') === 'S2' && h.undo('S2') === 'S1')
  check('连续重做回 S2 → S3', h.redo('S1') === 'S2' && h.redo('S2') === 'S3')
}

// ── ③ 纯逻辑：撤销后新编辑清空重做（标准分支语义）──────────────────────
{
  const h = createUndoStack({ coalesceMs: 0 })
  h.record('S0')
  h.undo('S1') // 回到 S0
  check('撤销后 redo 有货', h.canRedo())
  h.record('S0') // 在 S0 上开一条新时间线
  check('新编辑清空 redo', !h.canRedo())
  check('撤销仍回 S0', h.undo('S2') === 'S0')
}

// ── ④ 纯逻辑：深度上限丢最旧 ──────────────────────────────────────────
{
  const h = createUndoStack({ limit: 3, coalesceMs: 0 })
  for (const s of ['S0', 'S1', 'S2', 'S3']) h.record(s)
  check('深度封顶 3', h.depth().undo === 3)
  check('撤销序 = S3 → S2 → S1', h.undo('S4') === 'S3' && h.undo('S3') === 'S2' && h.undo('S2') === 'S1')
  check('最旧的 S0 已丢弃', h.undo('S1') === undefined)
}

// ── ⑤ 纯逻辑：连续输入合并 ────────────────────────────────────────────
{
  let t = 0
  const h = createUndoStack({ coalesceMs: 700, now: () => t })
  check('burst 第一枚压栈', h.record('P0', 'title') === true)
  t = 100
  check('窗口内同 key 被合并', h.record('P1', 'title') === false)
  t = 300
  check('窗口内继续合并', h.record('P2', 'title') === false)
  check('撤销回到 burst 之前', h.undo('P3') === 'P0')

  // 换 key 另起一步
  t = 400
  check('不同 key 不合并', h.record('P0', 'notes') === true)

  // 窗口过期另起一步
  t = 1400
  check('窗口过期另起一步', h.record('P1', 'title') === true)

  // 时钟回拨不合并（宁可多一步，不能把两步缝成一步）
  t = 500
  check('时钟回拨不合并', h.record('P2', 'title') === true)
}

// ── ⑥ 纯逻辑：撤销会打断合并窗口 ──────────────────────────────────────
{
  let t = 0
  const h = createUndoStack({ coalesceMs: 700, now: () => t })
  h.record('A', 'title')
  t = 100
  h.record('B', 'title') // 合并
  h.undo('C') // 回到 A，lastKey 清空
  t = 200
  check('撤销后的下一笔必新开一步', h.record('A', 'title') === true)
  check('再撤销回 A', h.undo('D') === 'A')
}

// ── ⑦ 纯逻辑：无 key 的离散动作永不合并 ───────────────────────────────
{
  let t = 0
  const h = createUndoStack({ coalesceMs: 700, now: () => t })
  check('无 key 第一笔压栈', h.record('A') === true)
  check('无 key 第二笔不合并', h.record('B') === true)
  t = 10
  check('无 key 第三笔不合并', h.record('C') === true)
  check('clear 清空两边', (h.clear(), !h.canUndo() && !h.canRedo() && h.depth().undo === 0))
}

// ── ⑧ 行为复刻：PptEditor 的 copy-on-write 语义下快照不被后续编辑改脏 ──
{
  const edit = (deck, fn) => {
    const next = { ...deck, slides: deck.slides.map((s) => ({ ...s })) }
    fn(next)
    return next
  }
  const h = createUndoStack({ coalesceMs: 0 })
  let deck = { title: 'deck', slides: [{ id: 's1', title: '', shapes: [] }] }

  h.record(deck)
  deck = edit(deck, (d) => { d.slides[0].title = '第一版' })
  const afterTitle = deck

  h.record(deck)
  deck = edit(deck, (d) => { d.slides[0].shapes = [...d.slides[0].shapes, { id: 'x' }] })

  check('快照不被标题编辑改脏', h.undo(deck).slides[0].title === '第一版')
  // 再撤销一步应回到空标题，而不是被 shapes 的编辑连坐
  const back = h.undo(afterTitle)
  check('两层快照各自独立', back.slides[0].title === '' && back.slides[0].shapes.length === 0)
}

// ── ⑨ PptEditor 接线 ──────────────────────────────────────────────────
const src = fs.readFileSync(new URL('../src/components/PptEditor.tsx', import.meta.url), 'utf8')

check('引入纯逻辑历史栈', src.includes("from '../lib/history'") && src.includes('createUndoStack<Deck>'))
check('历史深度与合并窗口有明确取值', src.includes('{ limit: 50, coalesceMs: 700 }'))
check('edit 接受合并键', src.includes('const edit = (fn: (deck: Deck) => void, coalesceKey?: string)'))
check('合并键带页码', src.includes('`${coalesceKey}@${cur}`'))
check('记账在 deck 提交后的 effect 里', src.includes('hist.record(histPrevRef.current, key)'))

// 记账不能写进 setDeck 的 updater（v0.79：updater 一枚按键会跑两遍）
const editStart = src.indexOf('const edit = (fn: (deck: Deck) => void, coalesceKey?: string)')
const editBlock = src.slice(editStart, src.indexOf('// v0.261：deck 提交之后记一枚历史', editStart))
check('edit 的 updater 里没有记账', !editBlock.includes('hist.record(') && editBlock.includes('setDeck((d) =>'))

// 载入清栈：先立旗再换 deck
const loadIdx = src.indexOf('histResetRef.current = true')
check('载入时清空历史', loadIdx > 0 && src.slice(loadIdx, loadIdx + 200).includes('setDeck(nextDeck)'))

// undo/redo 不走 edit()，否则撤销本身会被记成一步
const applyIdx = src.indexOf('const applyHistory = (next: Deck | undefined, label: string)')
const applyBlock = src.slice(applyIdx, src.indexOf('const undo = () =>', applyIdx))
check('撤销/重做直写 deck 不走 edit', applyBlock.includes('setDeck(next)') && !applyBlock.includes('edit('))
check('撤销/重做标脏触发自动保存', applyBlock.includes('markDirty(tab.id, true)'))
check('撤销/重做收起形状选区', applyBlock.includes('setSelShape(null)') && applyBlock.includes('setEditingShape(null)'))
check('撤销/重做有状态栏句子', src.includes("applyHistory(hist.undo(deckRef.current), '已撤销')") && src.includes("applyHistory(hist.redo(deckRef.current), '已重做')"))

// 键盘：三组键 + 查找框让位（正文输入框仍走 deck 历史）
check('Ctrl+Z / Ctrl+Shift+Z / Ctrl+Y', src.includes("k === 'z' || k === 'y'") && src.includes('e.shiftKey'))
{
  // v0.263：形状键盘 effect 对 contentEditable 让位（方向键/删除/再制不抢富文本），
  // 但 v0.261 的 Ctrl+Z 分支必须继续覆盖正文输入框——所以只在这一段里断言。
  const undoKeyBlock = src.slice(
    src.indexOf('v0.261：Ctrl+Z'),
    src.indexOf("if ((e.ctrlKey || e.metaKey) && !e.shiftKey && /^[fh]$/i.test(e.key))"),
  )
  check('正文输入框也走 deck 历史', !!undoKeyBlock && !undoKeyBlock.includes('isContentEditable'))
}
check('只有查找面板让给浏览器', src.includes("closest('.doc-fr-panel')") && src.includes('!inFindPanel'))
check('键盘分支挂在编辑态 effect', src.includes('v0.261：Ctrl+Z / Ctrl+Shift+Z / Ctrl+Y'))

// 工具栏两枚按钮
check('撤销按钮接线', src.includes('onClick={undo} disabled={!hist.canUndo()}'))
check('重做按钮接线', src.includes('onClick={redo} disabled={!hist.canRedo()}'))

// 连续输入合并键落在高频道上
for (const [label, key] of [
  ['标题', "'slide.title'"],
  ['正文', "'slide.body'"],
  ['备注', "'slide.notes'"],
  ['表格格', "'shape.table'"],
  ['图表 CSV', "'shape.chartCsv'"],
  ['形状拖动', "'shape.drag'"],
  ['母版拖动', "'master.drag'"],
]) check(`合并键 · ${label}`, src.includes(key))

// 快照安全：旧 deck 的嵌套数组不许原地改（push/splice/sort 只许出现在新建的数组上）
check('shapes 不原地 push/splice', !/\bs\.shapes\.(push|splice|sort|reverse)\(/.test(src))
check('slides 不原地 push/sort/reverse', !/\bd\.slides\.(push|sort|reverse)\(/.test(src))
check('编辑只换引用（slides 逐枚浅拷贝）', src.includes('slides: d.slides.map((s) => ({ ...s }))'))

for (const n of ok) console.log(`  ✓ ${n}`)
for (const n of bad) console.log(`  ✗ ${n}`)
console.log(`\nImpress 撤销/重做：${ok.length} 通过 / ${bad.length} 失败`)
if (bad.length) process.exit(1)
