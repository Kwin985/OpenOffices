// v0.247 守卫：宏录制器格式操作（AddMarkStep / RemoveMarkStep → api.addMark/removeMark）。
// 跑法：npx vite-node scripts/test-macro-format.mjs

import fs from 'node:fs'
import { getSchema } from '@tiptap/core'
import { DOMParser as PMDOMParser } from '@tiptap/pm/model'
import { EditorState, TextSelection } from '@tiptap/pm/state'
import { AddMarkStep, RemoveMarkStep } from '@tiptap/pm/transform'
import { parseHTML } from 'linkedom'
import { stepsFromTransaction, recordedStepsToCode, recordSummary } from '../src/lib/macro.ts'

const ok = []
const bad = []
const check = (n, c, extra = '') => (c ? ok : bad).push(n + (c || !extra ? '' : ` — ${extra}`))

const schema = getSchema((await import('../src/lib/doc-schema.ts')).docExtensions())
const docAt = (html) => PMDOMParser.fromSchema(schema).parse(parseHTML(`<html><body>${html}</body></html>`).document.body)
const bold = schema.marks.bold.create()

// ① AddMarkStep 识别
let state = EditorState.create({ schema, doc: docAt('<p>甲乙丙</p>') })
let tr = state.tr.addMark(2, 3, bold)
let steps = stepsFromTransaction(tr)
check('识别加粗 step', steps.length === 1 && steps[0].kind === 'mark' && steps[0].op === 'add', JSON.stringify(steps))
check('加粗区间正确', steps[0].from === 2 && steps[0].to === 3, JSON.stringify(steps[0]))
check('mark 名正确', steps[0].mark?.type === 'bold')

// ② RemoveMarkStep 识别
let state2 = EditorState.create({ schema, doc: docAt('<p><strong>甲乙丙</strong></p>') })
let tr2 = state2.tr.removeMark(2, 3, bold)
let steps2 = stepsFromTransaction(tr2)
check('识别去粗 step', steps2.length === 1 && steps2[0].kind === 'mark' && steps2[0].op === 'remove', JSON.stringify(steps2))

// ③ 带 attrs 的 mark（textStyle 颜色）
const textStyle = schema.marks.textStyle.create({ color: 'red' })
let tr3 = state.tr.addMark(1, 2, textStyle)
let steps3 = stepsFromTransaction(tr3)
check('带 attrs 的 mark 保留', steps3[0]?.mark?.type === 'textStyle' && steps3[0]?.mark?.attrs?.color === 'red', JSON.stringify(steps3))

// ④ 代码生成
const code = recordedStepsToCode([...steps, ...steps2, ...steps3])
check('生成 addMark 调用', code.includes('api.addMark(2, 3, "bold")'), code)
check('生成 removeMark 调用', code.includes('api.removeMark(2, 3, "bold")'), code)
check('生成带 attrs 调用', code.includes('api.addMark(1, 2, "textStyle"') && code.includes('"color":"red"'), code)
check('旧 replaceRange 仍生成', recordedStepsToCode([{ from: 1, to: 2, text: 'x', stepIndex: 0 }]).includes('api.replaceRange(1, 2, "x")'))

// ⑤ 坐标映射：多 step 事务里后续 step 的 from/to 要映射
const tr4 = state.tr.insertText('Z', 1).addMark(3, 4, bold)
const steps4 = stepsFromTransaction(tr4)
check('多 step 坐标映射', steps4.length === 2 && steps4[1].from === 3 && steps4[1].to === 4, JSON.stringify(steps4))

// ⑥ 块级结构仍不录（回归）
const trBlock = state.tr.replaceWith(1, 4, docAt('<p>甲</p><p>乙</p>').content)
check('块级结构仍跳过', stepsFromTransaction(trBlock).every((s) => s.kind !== 'mark' || false))

// ⑦ 文案与 API
check('总结文案改块级', recordSummary([], 3).includes('跳过 3 步块级结构操作'))
const macro = fs.readFileSync(new URL('../src/lib/macro.ts', import.meta.url), 'utf8')
check('MacroApi 有 addMark/removeMark', macro.includes('addMark(from: number, to: number, mark: string') && macro.includes('removeMark(from: number, to: number, mark: string'))
check('实现用 setMark/unsetMark', macro.includes('.setMark(mark, attrs)') && macro.includes('.unsetMark(mark)'))
const ui = fs.readFileSync(new URL('../src/components/DocEditor.tsx', import.meta.url), 'utf8')
check('UI 文案含格式操作', ui.includes('录下正文的文本增删改与加粗/颜色等格式操作'))

for (const n of ok) console.log(`  ✓ ${n}`)
for (const n of bad) console.log(`  ✗ ${n}`)
console.log(`\n格式宏录制：${ok.length} 通过 / ${bad.length} 失败`)
if (bad.length) process.exit(1)
