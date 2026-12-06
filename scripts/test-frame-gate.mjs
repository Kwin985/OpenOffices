// v0.272 守卫：pointermove 合帧（性能轮）。
//
// ① 纯逻辑：一帧内多次 push 只 apply 一次且取最后值；flush 同步补交；cancel 丢弃；
//    提交后可继续排下一帧；没有待处理值时 flush 不空调用。
// ② 接线：PDF 标注拖动只在 onMove 里 push，抬手先 flush 再清 dragRef；卸载 cancel。
//
// 跑法：npx vite-node scripts/test-frame-gate.mjs

import fs from 'node:fs'
import { createFrameGate } from '../src/lib/frame-gate.ts'

const ok = []
const bad = []
const check = (name, cond, extra = '') => (cond ? ok : bad).push(name + (extra ? ` — ${extra}` : ''))
const eq = (name, got, want) => check(name, got === want, `得到 ${JSON.stringify(got)} / 期望 ${JSON.stringify(want)}`)
const read = (p) => fs.readFileSync(new URL(p, import.meta.url), 'utf8')

// 假调度器：手动 run 当前帧；cancel 记下来
function fakeScheduler() {
  let nextId = 1
  const queued = new Map()
  const cancelled = []
  return {
    queued,
    cancelled,
    request(cb) {
      const id = nextId++
      queued.set(id, cb)
      return id
    },
    cancel(id) {
      cancelled.push(id)
      queued.delete(id)
    },
    runFrame() {
      const [id, cb] = [...queued.entries()][0] ?? []
      if (!id) return false
      queued.delete(id)
      cb()
      return true
    },
  }
}

// ── ① 纯逻辑 ─────────────────────────────────────────────────────────
{
  const s = fakeScheduler()
  const got = []
  const gate = createFrameGate((v) => got.push(v), { request: s.request, cancel: s.cancel })
  eq('初始无待处理', gate.pending(), false)
  gate.push(1)
  gate.push(2)
  gate.push(3)
  eq('三次 push 只排一帧', s.queued.size, 1)
  eq('帧前不 apply', got.length, 0)
  eq('有待处理', gate.pending(), true)
  s.runFrame()
  eq('一帧只 apply 一次', got.length, 1)
  eq('取最后一次值', got[0], 3)
  eq('提交后无待处理', gate.pending(), false)
  eq('提交后帧表空', s.queued.size, 0)
}

{
  const s = fakeScheduler()
  const got = []
  const gate = createFrameGate((v) => got.push(v), { request: s.request, cancel: s.cancel })
  gate.push('a')
  gate.flush()
  eq('flush 同步提交', got.join(','), 'a')
  eq('flush 取消排期', s.cancelled.length, 1)
  eq('flush 后帧表空', s.queued.size, 0)
  gate.flush()
  eq('空 flush 不重复 apply', got.length, 1)
}

{
  const s = fakeScheduler()
  const got = []
  const gate = createFrameGate((v) => got.push(v), { request: s.request, cancel: s.cancel })
  gate.push(10)
  gate.cancel()
  eq('cancel 丢弃待处理', gate.pending(), false)
  eq('cancel 调了调度器', s.cancelled.length, 1)
  s.runFrame()
  eq('cancel 后帧回调不 apply', got.length, 0)
  gate.push(11)
  eq('cancel 后可再排帧', s.queued.size, 1)
  s.runFrame()
  eq('新一帧提交新值', got[0], 11)
}

{
  const s = fakeScheduler()
  const got = []
  const gate = createFrameGate((v) => got.push(v), { request: s.request, cancel: s.cancel })
  gate.push({ x: 1, y: 2 })
  s.runFrame()
  gate.push({ x: 3, y: 4 })
  s.runFrame()
  eq('连续两帧各提交一次', got.length, 2)
  eq('第二帧取新对象', `${got[1].x},${got[1].y}`, '3,4')
  eq('两帧之间不再排单', s.queued.size, 0)
}

{
  // apply 里再 push：模拟一帧提交后用户又移动，应排下一帧而不是本帧递归
  const s = fakeScheduler()
  const got = []
  const gate = createFrameGate((v) => {
    got.push(v)
    if (v < 3) gate.push(v + 1)
  }, { request: s.request, cancel: s.cancel })
  gate.push(1)
  s.runFrame()
  eq('apply 内 push 只提交当前值', got.join(','), '1')
  eq('apply 内 push 排了下一帧', s.queued.size, 1)
  s.runFrame()
  eq('下一帧再提交', got.join(','), '1,2')
}

// ── ② 接线 ───────────────────────────────────────────────────────────
const pdf = read('../src/components/PdfViewer.tsx')
{
  check('引入 createFrameGate', /import\s*\{\s*createFrameGate\s*\}\s*from\s*'\.\.\/lib\/frame-gate'/.test(pdf))
  check('拖动建立合帧器', /const moveGate = createFrameGate<\{ x: number; y: number \}>/.test(pdf))
  check('pointermove 只推最新坐标', /moveGate\.push\(\{ x: e\.clientX, y: e\.clientY \}\)/.test(pdf))
  check('抬手先 flush 合帧器', /moveGate\.flush\(\)/.test(pdf))
  check('卸载取消合帧', /moveGate\.cancel\(\)/.test(pdf))
  const up = pdf.indexOf('const onUp = () => {')
  const flushAt = pdf.indexOf('moveGate.flush()', up)
  const clearAt = pdf.indexOf('dragRef.current = null', up)
  check('flush 在清 dragRef 之前', up > 0 && flushAt > up && clearAt > flushAt)
  check('onMove 不再直接 editAnnos', !/const onMove = \(e: PointerEvent\) => \{[\s\S]{0,300}editAnnos\(/.test(pdf))
}

const summary = `${ok.length} 通过 / ${bad.length} 失败`
for (const line of bad) console.error(`✗ ${line}`)
console.log(summary)
if (bad.length) process.exitCode = 1
