// v0.270 守卫：PDF 标注方向键微调。
//
// ① 纯逻辑：1pt / Shift 10pt、矩形与折线一起平移、空按不换引用、坐标两位小数。
// ② 接线：只在标注模式且没端画笔时接管，输入控件让位，连续按键走 nudge:<id>
//    合并成一步撤销，工具条提示写入口。
//
// 跑法：npx vite-node scripts/test-pdf-anno-nudge.mjs

import fs from 'node:fs'
import { createUndoStack } from '../src/lib/history.ts'
import {
  ANNO_NUDGE_STEP,
  ANNO_NUDGE_STEP_BIG,
  annoNudgeDelta,
  nudgeAnno,
} from '../src/lib/pdf-anno-move.ts'

const ok = []
const bad = []
const check = (name, cond, extra = '') => (cond ? ok : bad).push(name + (extra ? ` — ${extra}` : ''))
const eq = (name, got, want) => check(name, got === want, `得到 ${JSON.stringify(got)} / 期望 ${JSON.stringify(want)}`)
const read = (p) => fs.readFileSync(new URL(p, import.meta.url), 'utf8')

const stamp = {
  id: 'a1',
  kind: 'stamp',
  page: 2,
  rects: [{ x: 10, y: 20, w: 140, h: 80 }],
  color: '#fde047',
  data: 'data:image/png;base64,xx',
}
const line = {
  id: 'l1',
  kind: 'line',
  page: 1,
  rects: [{ x: 5, y: 6, w: 30, h: 40 }],
  polys: [[[5, 6], [35, 46]]],
  color: '#93c5fd',
}

// ── ① 步长与方向 ─────────────────────────────────────────────────────
{
  eq('普通步长 1pt', ANNO_NUDGE_STEP, 1)
  eq('Shift 步长 10pt', ANNO_NUDGE_STEP_BIG, 10)
  const left = annoNudgeDelta('ArrowLeft')
  check('左 = x 减 1', left !== null && left.dx === -1 && left.dy === 0)
  const right = annoNudgeDelta('ArrowRight', true)
  check('Shift 右 = x 加 10', right !== null && right.dx === 10 && right.dy === 0)
  const up = annoNudgeDelta('ArrowUp')
  check('上 = y 减 1（左上原点）', up !== null && up.dx === 0 && up.dy === -1)
  const down = annoNudgeDelta('ArrowDown', true)
  check('Shift 下 = y 加 10', down !== null && down.dx === 0 && down.dy === 10)
  eq('非方向键给 null', annoNudgeDelta('PageDown'), null)
  eq('字母键给 null', annoNudgeDelta('a', true), null)
}

// ── ② 矩形平移与字段保留 ─────────────────────────────────────────────
{
  const moved = nudgeAnno(stamp, 1, -2)
  check('位移后是新对象', moved !== stamp && moved.rects !== stamp.rects && moved.rects[0] !== stamp.rects[0])
  eq('id 保留', moved.id, 'a1')
  eq('kind 保留', moved.kind, 'stamp')
  eq('page 保留', moved.page, 2)
  eq('dataURL 保留', moved.data, stamp.data)
  eq('x +1', moved.rects[0].x, 11)
  eq('y -2', moved.rects[0].y, 18)
  eq('宽不变', moved.rects[0].w, 140)
  eq('高不变', moved.rects[0].h, 80)
  eq('原对象 x 不动', stamp.rects[0].x, 10)
  eq('原对象 y 不动', stamp.rects[0].y, 20)
}

// ── ③ 多矩形（高亮跨行）一起走 ───────────────────────────────────────
{
  const hl = {
    id: 'h1', kind: 'highlight', page: 1, color: '#fde047',
    rects: [{ x: 1, y: 2, w: 3, h: 4 }, { x: 5, y: 6, w: 7, h: 8 }],
  }
  const moved = nudgeAnno(hl, 2, 3)
  eq('第一枚矩形 x', moved.rects[0].x, 3)
  eq('第二枚矩形 y', moved.rects[1].y, 9)
  eq('两枚矩形都保留', moved.rects.length, 2)
}

// ── ④ 折线点与包围盒一起走 ───────────────────────────────────────────
{
  const moved = nudgeAnno(line, -1, 4)
  eq('包围盒 x', moved.rects[0].x, 4)
  eq('包围盒 y', moved.rects[0].y, 10)
  eq('第一点 x', moved.polys[0][0][0], 4)
  eq('第二点 y', moved.polys[0][1][1], 50)
  eq('原折线不动', line.polys[0][0][0], 5)
  check('折线是新数组', moved.polys !== line.polys && moved.polys[0] !== line.polys[0])
}

// ── ⑤ 空按 / 非法位移不换引用 ────────────────────────────────────────
{
  check('dx=dy=0 返回原引用', nudgeAnno(stamp, 0, 0) === stamp)
  check('NaN dx 返回原引用', nudgeAnno(stamp, Number.NaN, 1) === stamp)
  check('Infinity dy 返回原引用', nudgeAnno(stamp, 1, Number.POSITIVE_INFINITY) === stamp)
}

// ── ⑥ 坐标两位小数 ───────────────────────────────────────────────────
{
  const odd = { ...stamp, rects: [{ x: 1.234, y: 2.345, w: 3, h: 4 }] }
  const moved = nudgeAnno(odd, 0.006, 0.005)
  eq('x 四舍五入到两位', moved.rects[0].x, 1.24)
  eq('y 四舍五入到两位', moved.rects[0].y, 2.35)
}

// ── ⑦ 与标注历史同一条合并键：按住方向键只留一步撤销 ─────────────────
{
  let t = 0
  const h = createUndoStack({ coalesceMs: 700, now: () => t })
  const s0 = [stamp]
  const s1 = [nudgeAnno(stamp, 1, 0)]
  const s2 = [nudgeAnno(s1[0], 1, 0)]
  eq('第一下方向键压栈', h.record(s0, 'nudge:a1'), true)
  t = 100
  eq('第二下被合并', h.record(s1, 'nudge:a1'), false)
  t = 200
  eq('第三下继续合并', h.record(s2, 'nudge:a1'), false)
  check('一次撤销回到微调前', h.undo([nudgeAnno(s2[0], 1, 0)]) === s0)
  eq('按住一串只占一步', h.depth().undo, 0)
}

// ── ⑧ 接线：纯函数与本地微调 ─────────────────────────────────────────
{
  const src = read('../src/components/PdfViewer.tsx')
  check('引入 annoNudgeDelta / nudgeAnno',
    /import \{ annoNudgeDelta, nudgeAnno \} from '\.\.\/lib\/pdf-anno-move'/.test(src))
  check('键盘 ref 先声明再赋值',
    /const nudgeAnnoRef = useRef<\(id: string, dx: number, dy: number\) => void>\(\(\) => \{\}\)/.test(src) &&
    /nudgeAnnoRef\.current = nudgeSelected/.test(src))
  check('只对仍存在的选中标注动手',
    /if \(!annosRef\.current\.some\(\(a\) => a\.id === id\)\) return/.test(src))
  check('矩形与折线统一走 nudgeAnno',
    /x\.id === id \? nudgeAnno\(x, dx, dy\) : x/.test(src))
  check('连续微调合并键 nudge:id', /`nudge:\$\{id\}`/.test(src))
  check('微调后标脏', /nudgeAnno\(x, dx, dy\) : x\)\), `nudge:\$\{id\}`\)\s*markDirty\(tab\.id, true\)/.test(src))
}

// ── ⑨ 接线：键盘闸门与让位 ───────────────────────────────────────────
{
  const src = read('../src/components/PdfViewer.tsx')
  check('带 Ctrl/Meta/Alt 不接管',
    /if \(e\.ctrlKey \|\| e\.metaKey \|\| e\.altKey\) return/.test(src))
  check('Shift 走大步长', /annoNudgeDelta\(e\.key, e\.shiftKey\)/.test(src))
  check('只在标注模式且未端画笔时接管',
    /if \(toolRef\.current !== 'anno' \|\| drawToolRef\.current\) return/.test(src))
  check('没有选中标注不动',
    /const id = selRef\.current\s*if \(!id\) return/.test(src))
  check('输入框/下拉/可编辑区让位',
    /t instanceof HTMLInputElement \|\| t instanceof HTMLTextAreaElement\) return\s*if \(t instanceof HTMLSelectElement \|\| t\.isContentEditable\) return/.test(src))
  check('确有位移才 preventDefault', /e\.preventDefault\(\)\s*nudgeAnnoRef\.current\(id, d\.dx, d\.dy\)/.test(src))
  check('工具条提示写明方向键与 Shift', /方向键微调（Shift 十倍）/.test(src))
}

console.log(`通过 ${ok.length} 项` + (bad.length ? `，**失败 ${bad.length} 项**` : '，失败 0 项'))
for (const b of bad) console.log(`FAIL ${b}`)
if (bad.length) process.exitCode = 1
