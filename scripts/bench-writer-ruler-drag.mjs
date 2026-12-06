// v0.274 基准：Writer 标尺拖动「每事件一次 setIndent」→「每帧一次 + 同值跳过」。
//
// 只数排版事务次数，不冒充 ProseMirror/浏览器耗时：rulerIndentFromDrag 的换算
// 仍每次 pointermove 跑（便宜），省下的是进入 editor.chain().setIndent().run() 的次数。
// 同一进程内用假 rAF 按 60 帧分批，两种场景各跑 1000 个 pointer 位置：
//   ① 单向拖 0→60mm：旧 1000 次，新最多每帧一次；
//   ② 10mm 附近 ±0.3mm 抖动：吸附后是同一毫米，新路径一次都不写。
//
// 跑法：npx vite-node scripts/bench-writer-ruler-drag.mjs

import { rulerIndentFromDrag, rulerIndentEqual, rulerIndentMarks } from '../src/lib/ruler.ts'
import { createFrameGate } from '../src/lib/frame-gate.ts'

const MM_PX = 96 / 25.4
const G = { contentWidthPx: 166 * MM_PX, mmPx: MM_PX, maxIndentPx: 320 }
const EVENTS = 1000
const FRAME_EVENTS = 17 // 约 1000Hz 事件 / 60Hz 帧

function runScenario(label, xAt, initial = {}) {
  const marks = rulerIndentMarks(initial, G)
  let current = { ...initial }
  let queued = null
  let applies = 0
  const gate = createFrameGate(
    (next) => {
      applies += 1
      current = next
    },
    {
      request: (cb) => {
        queued = cb
        return 1
      },
      cancel: () => {
        queued = null
      },
    },
  )
  let oldCalls = 0
  let last = null
  for (let i = 0; i < EVENTS; i++) {
    const next = rulerIndentFromDrag('first', xAt(i), marks, G)
    last = next
    oldCalls += 1 // 改前：每个 pointermove 都 setIndent（即便吸附值没变）
    if (next && !rulerIndentEqual(next, current)) {
      gate.push(next)
    }
    if ((i + 1) % FRAME_EVENTS === 0) {
      const cb = queued
      queued = null
      cb?.()
    }
  }
  gate.flush()
  const same = !!last && rulerIndentEqual(last, current)
  console.log(`${label}：改前 ${oldCalls} 次 → 本轮 ${applies} 次${same ? '（末值一致）' : '（末值不一致）'}`)
  if (!same) process.exitCode = 1
}

const start = rulerIndentMarks({}, G).firstLine
console.log('1000 次 pointermove，按 60Hz 帧分批（只数排版事务，不是耗时）')
runScenario('单向拖 0→60mm', (i) => start + (i / (EVENTS - 1)) * 60 * MM_PX)
runScenario('10mm 附近 ±0.3mm 抖动', (i) => start + (10 + Math.sin(i / 3) * 0.3) * MM_PX)
