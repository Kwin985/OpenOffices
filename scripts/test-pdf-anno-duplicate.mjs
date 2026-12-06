// v0.271 守卫：PDF 标注再制（Ctrl+D / 工具条 ⧉）。
//
// ① 纯逻辑：新 id、右下 8pt、矩形与折线一起错开、其他字段保留、原件不动。
// ② 接线：只在标注模式且有选中项时抢 Ctrl+D，输入控件让位；再制走 editAnnos
//    一步进撤销栈，并选中副本以便连续再制。
//
// 跑法：npx vite-node scripts/test-pdf-anno-duplicate.mjs

import fs from 'node:fs'
import { createUndoStack } from '../src/lib/history.ts'
import { ANNO_DUP_OFFSET, duplicateAnno } from '../src/lib/pdf-anno-clone.ts'

const ok = []
const bad = []
const check = (name, cond, extra = '') => (cond ? ok : bad).push(name + (extra ? ` — ${extra}` : ''))
const eq = (name, got, want) => check(name, got === want, `得到 ${JSON.stringify(got)} / 期望 ${JSON.stringify(want)}`)
const read = (p) => fs.readFileSync(new URL(p, import.meta.url), 'utf8')

const stamp = {
  id: 'a1',
  kind: 'stamp',
  page: 3,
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

// ── ① 偏移与新 id ─────────────────────────────────────────────────────
{
  eq('默认偏移 8pt', ANNO_DUP_OFFSET, 8)
  const copy = duplicateAnno(stamp, 'a2')
  check('副本是新对象', copy !== stamp && copy.rects !== stamp.rects && copy.rects[0] !== stamp.rects[0])
  eq('新 id', copy.id, 'a2')
  eq('原件 id 不动', stamp.id, 'a1')
  eq('kind 保留', copy.kind, 'stamp')
  eq('page 保留', copy.page, 3)
  eq('颜色保留', copy.color, '#fde047')
  eq('dataURL 保留', copy.data, stamp.data)
  eq('x 右下 8', copy.rects[0].x, 18)
  eq('y 右下 8', copy.rects[0].y, 28)
  eq('宽不变', copy.rects[0].w, 140)
  eq('高不变', copy.rects[0].h, 80)
  eq('原件 x 不动', stamp.rects[0].x, 10)
  eq('原件 y 不动', stamp.rects[0].y, 20)
}

// ── ② 多矩形与折线一起错开 ───────────────────────────────────────────
{
  const hl = {
    id: 'h1', kind: 'highlight', page: 1, color: '#fde047',
    rects: [{ x: 1, y: 2, w: 3, h: 4 }, { x: 5, y: 6, w: 7, h: 8 }],
  }
  const copy = duplicateAnno(hl, 'h2')
  eq('第一枚 x +8', copy.rects[0].x, 9)
  eq('第二枚 y +8', copy.rects[1].y, 14)
  eq('两枚都保留', copy.rects.length, 2)

  const lc = duplicateAnno(line, 'l2')
  eq('包围盒 x +8', lc.rects[0].x, 13)
  eq('折线第一点 x +8', lc.polys[0][0][0], 13)
  eq('折线第二点 y +8', lc.polys[0][1][1], 54)
  eq('原折线不动', line.polys[0][0][0], 5)
}

// ── ③ 自定义偏移与 0 偏移 ────────────────────────────────────────────
{
  const far = duplicateAnno(stamp, 'a3', 20)
  eq('自定义偏移 x', far.rects[0].x, 30)
  eq('自定义偏移 y', far.rects[0].y, 40)

  const same = duplicateAnno(stamp, 'a4', 0)
  eq('0 偏移仍是新 id', same.id, 'a4')
  eq('0 偏移几何值不变', same.rects[0].x, 10)
  check('0 偏移不改原件', stamp.id === 'a1' && stamp.rects[0].x === 10)
}

// ── ④ 再制进撤销栈：撤销一次副本消失，重做回来 ───────────────────────
{
  const s0 = [stamp]
  const copy = duplicateAnno(stamp, 'a2')
  const s1 = [...s0, copy]
  const h = createUndoStack({ coalesceMs: 0 })
  h.record(s0)
  const back = h.undo(s1)
  check('撤销回到只有原件', back === s0 && back.length === 1)
  const again = h.redo(back)
  check('重做恢复副本', again === s1 && again.length === 2)
  eq('副本 id 仍是新的', again[1].id, 'a2')
}

// ── ⑤ 接线：再制动作 ─────────────────────────────────────────────────
{
  const src = read('../src/components/PdfViewer.tsx')
  check('引入 duplicateAnno',
    /import \{ duplicateAnno \} from '\.\.\/lib\/pdf-anno-clone'/.test(src))
  check('再制 ref 先声明再赋值',
    /const duplicateAnnoRef = useRef<\(\) => void>\(\(\) => \{\}\)/.test(src) &&
    /duplicateAnnoRef\.current = duplicateSelected/.test(src))
  check('只在选中项仍存在时动手',
    /const src = annosRef\.current\.find\(\(a\) => a\.id === id\)\s*if \(!src\) return/.test(src))
  check('新 id + 再制纯函数',
    /const nextId = nid\(\)\s*const copy = duplicateAnno\(src, nextId\)/.test(src))
  check('副本追加走 editAnnos', /editAnnos\(\(list\) => \[\.\.\.list, copy\]\)/.test(src))
  check('选中副本，连续再制不叠死', /setSelAnno\(nextId\)/.test(src))
  check('再制后标脏', /setSelAnno\(nextId\)[\s\S]{0,160}markDirty\(tab\.id, true\)/.test(src))
  check('状态栏说一句', /已再制标注/.test(src))
}

// ── ⑥ 接线：Ctrl+D 键盘闸门 ──────────────────────────────────────────
{
  const src = read('../src/components/PdfViewer.tsx')
  check('只认 Ctrl/Cmd+D，排除 Alt/Shift',
    /\(e\.ctrlKey \|\| e\.metaKey\) && !e\.altKey && !e\.shiftKey && \/\^d\$\/i\.test\(e\.key\)/.test(src))
  check('只在标注模式、未端画笔、有选中项时接管',
    /toolRef\.current === 'anno' && !drawToolRef\.current && selRef\.current/.test(src))
  check('输入控件让位',
    /tag !== 'input' && tag !== 'textarea' && tag !== 'select' && el\?\.isContentEditable !== true/.test(src))
  check('确有选中项才 preventDefault',
    /e\.preventDefault\(\)\s*duplicateAnnoRef\.current\(\)/.test(src))
}

// ── ⑦ 接线：工具条与提示 ─────────────────────────────────────────────
{
  const src = read('../src/components/PdfViewer.tsx')
  check('工具条有再制按钮', /btn\('⧉', duplicateSelected, !selAnno, '再制标注 \(Ctrl\+D\)'\)/.test(src))
  check('工具条提示写 Ctrl+D 再制', /Ctrl\+D 再制/.test(src))
  eq('全文件仍只有 4 处直接 setAnnos（再制走 editAnnos）', (src.match(/setAnnos\(/g) ?? []).length, 4)
}

console.log(`通过 ${ok.length} 项` + (bad.length ? `，**失败 ${bad.length} 项**` : '，失败 0 项'))
for (const b of bad) console.log(`FAIL ${b}`)
if (bad.length) process.exitCode = 1
