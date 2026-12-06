// v0.274 守卫：Writer 标尺拖动的同值跳过 + 指针合帧。
//
// ① 纯逻辑：0/缺省/NaN 都归一成「无缩进」；拖回原位、吸附到同一毫米时不产生
//    setIndent 入参变化；真变化仍能识别。
// ② 接线：拖动 pointerdown 建合帧器，pointermove 只 push，pointerup/cancel 先 flush
//    再清状态；原「每个 pointermove 直接 setIndent」已清除。
//
// 跑法：npx vite-node scripts/test-writer-ruler-perf.mjs

import fs from 'node:fs'
import {
  rulerIndentEqual,
  rulerIndentFromDrag,
  rulerIndentMarks,
} from '../src/lib/ruler.ts'

const ok = []
const bad = []
const check = (name, cond, extra = '') => (cond ? ok : bad).push(name + (extra ? ` — ${extra}` : ''))
const eq = (name, got, want) => check(name, got === want, `得到 ${JSON.stringify(got)} / 期望 ${JSON.stringify(want)}`)
const read = (p) => fs.readFileSync(new URL(p, import.meta.url), 'utf8')

const MM_PX = 96 / 25.4
const G = { contentWidthPx: 166 * MM_PX, mmPx: MM_PX, maxIndentPx: 320 }

// ── ① 同值判定 ───────────────────────────────────────────────────────
{
  check('空对象等于全 0', rulerIndentEqual({}, { indentFirst: 0, indentLeft: 0, indentRight: 0 }))
  check('undefined 等于 null', rulerIndentEqual({ indentFirst: undefined }, { indentFirst: null }))
  check('NaN 等于缺省', rulerIndentEqual({ indentLeft: Number.NaN }, {}))
  check('0 与 null 不分家', rulerIndentEqual({ indentRight: 0 }, { indentRight: null }))
  check('三枚全同', rulerIndentEqual(
    { indentFirst: 32, indentLeft: 16, indentRight: 8 },
    { indentFirst: 32, indentLeft: 16, indentRight: 8 },
  ))
  check('首行不同', !rulerIndentEqual({ indentFirst: 32 }, { indentFirst: 33 }))
  check('左缩进不同', !rulerIndentEqual({ indentLeft: 16 }, { indentLeft: 17 }))
  check('右缩进不同', !rulerIndentEqual({ indentRight: 8 }, { indentRight: 9 }))
  check('0 与正数不同', !rulerIndentEqual({ indentFirst: 0 }, { indentFirst: 1 }))
}

// 拖回原位：rulerIndentFromDrag 的输出应被判定为同值
{
  const attrs = { indentFirst: 10 * MM_PX, indentLeft: 10 * MM_PX, indentRight: 5 * MM_PX }
  const m = rulerIndentMarks(attrs, G)
  const backToLeft = rulerIndentFromDrag('left', m.left, m, G)
  check('拖回左标记原位判同值', rulerIndentEqual(backToLeft, attrs))
  const moved = rulerIndentFromDrag('left', m.left + 10 * MM_PX, m, G)
  check('真移动十毫米判不同', !rulerIndentEqual(moved, attrs))
}

// 吸附网格内抖动：同一毫米的两次位置应产生同一组入参
{
  const m = rulerIndentMarks({}, G)
  const a = rulerIndentFromDrag('first', 10 * MM_PX + 0.05, m, G)
  const b = rulerIndentFromDrag('first', 10 * MM_PX + 0.45, m, G)
  check('网格内两次位置同值', rulerIndentEqual(a, b))
  const c = rulerIndentFromDrag('first', 11 * MM_PX, m, G)
  check('跨一格后不同值', !rulerIndentEqual(a, c))
}

// ── ② 接线 ───────────────────────────────────────────────────────────
const src = read('../src/components/DocEditor.tsx')
{
  check('引入 rulerIndentEqual', /rulerIndentEqual/.test(src))
  check('引入 createFrameGate / FrameGate', /createFrameGate, type FrameGate/.test(src))
  check('有标尺合帧 ref', /rulerGateRef = useRef<FrameGate<RulerIndentAttrs> \| null>\(null\)/.test(src))
  check('有已提交值 ref', /rulerLastRef = useRef<RulerIndentAttrs \| null>\(null\)/.test(src))
  check('拖动先做同值判定再 push',
    /if \(!next \|\| rulerIndentEqual\(next, rulerAttrs\)\) return[\s\S]{0,260}?rulerGateRef\.current\?\.push\(next\)/.test(src))
  check('pointerdown 建合帧器', /rulerGateRef\.current = createFrameGate<RulerIndentAttrs>\(applyRulerIndent\)/.test(src))
  check('pointerdown 取消上一枚未提交帧', /rulerGateRef\.current\?\.cancel\(\)/.test(src))
  check('写回成功才记 last', /if \(editor\.chain\(\)\.focus\(\)\.setIndent\(next\)\.run\(\)\) rulerLastRef\.current = next/.test(src))
  check('endRulerDrag 先 flush 再清状态',
    /const endRulerDrag = \(\) => \{[\s\S]{0,180}?gate\?\.flush\(\)[\s\S]{0,100}?rulerDragRef\.current = null/.test(src))
  check('滑块 up/cancel 都走 endRulerDrag',
    /onPointerUp=\{endRulerDrag\}\s*\n\s*onPointerCancel=\{endRulerDrag\}/.test(src))
  check('标尺容器 up 也走 endRulerDrag', /onPointerUp=\{endRulerDrag\}/.test(src))
  const dragBlock = src.slice(src.indexOf('const rulerDrag ='), src.indexOf('const applyRulerIndent'))
  check('rulerDrag 内不再直接跑 setIndent', dragBlock.length > 0 && !/setIndent\(/.test(dragBlock))
}

const summary = `${ok.length} 通过 / ${bad.length} 失败`
for (const line of bad) console.error(`✗ ${line}`)
console.log(summary)
if (bad.length) process.exitCode = 1
