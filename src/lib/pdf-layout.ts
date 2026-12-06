// v0.311：未标记 PDF 的版面块回退。Weavon 对 tagged PDF 读 /StructTreeRoot，
// 对未标记页面按版式抽块；这里借后者做“只读近似摘录”，不冒充结构树、不做 OCR。
//
// 输入是 pdf-geo.ts 已换算好的显示空间 TextItemGeom（左上原点、已旋转），
// 先按垂直中心与水平间隙分行，再按垂直间距与水平重叠并块。多栏页面只做
// 保守拆分：块顺序是近似阅读顺序，不是 PDF/UA 的阅读顺序保证。

import type { TextItemGeom } from './pdf-geo'

export interface PdfLayoutBlock {
  id: string
  /** 块内文字，按行用 \n 连接；超过 maxChars 时以省略号截断 */
  text: string
  /** 未截断的逐行文字 */
  lines: string[]
  x: number
  y: number
  w: number
  h: number
  itemCount: number
  /** 块内最大字号 */
  size: number
}

export interface PdfLayoutResult {
  blocks: PdfLayoutBlock[]
  truncated: boolean
  totalBlocks: number
}

export interface PdfLayoutOptions {
  maxBlocks?: number
  maxChars?: number
}

interface LayoutLine {
  items: TextItemGeom[]
  x0: number
  y0: number
  x1: number
  y1: number
  size: number
  text: string
}

function validGeom(it: TextItemGeom): boolean {
  const b = it.box
  return (
    typeof it.str === 'string' &&
    it.str.trim().length > 0 &&
    Number.isFinite(b.x) &&
    Number.isFinite(b.y) &&
    Number.isFinite(b.w) &&
    Number.isFinite(b.h) &&
    b.w > 0 &&
    b.h > 0 &&
    Number.isFinite(it.size) &&
    it.size > 0
  )
}

const HAN = /[\u3400-\u9fff\uf900-\ufaff]/

function joinLine(items: TextItemGeom[]): string {
  const ordered = [...items].sort((a, b) => a.box.x - b.box.x)
  let text = ''
  let prev: TextItemGeom | null = null
  for (const it of ordered) {
    const s = it.str
    if (!s) continue
    if (prev && text) {
      const gap = it.box.x - (prev.box.x + prev.box.w)
      const first = s.trimStart()[0] ?? ''
      const cjkBoundary = HAN.test(text.slice(-1)) && HAN.test(first)
      // 同一行里明显有间距才补空格；CJK 相邻字不补。显式空格由 str 自己带。
      if (!cjkBoundary && gap > Math.max(1, Math.min(prev.size, it.size) * 0.18) && !/\s$/.test(text) && !/^\s/.test(s)) {
        text += ' '
      }
    }
    text += s
    prev = it
  }
  return text.replace(/\s+/g, ' ').trim()
}

function makeLine(items: TextItemGeom[]): LayoutLine {
  const ordered = [...items].sort((a, b) => a.box.x - b.box.x)
  let x0 = Infinity
  let y0 = Infinity
  let x1 = -Infinity
  let y1 = -Infinity
  let size = 0
  for (const it of ordered) {
    x0 = Math.min(x0, it.box.x)
    y0 = Math.min(y0, it.box.y)
    x1 = Math.max(x1, it.box.x + it.box.w)
    y1 = Math.max(y1, it.box.y + it.box.h)
    size = Math.max(size, it.size)
  }
  return {
    items: ordered,
    x0,
    y0,
    x1,
    y1,
    size,
    text: joinLine(ordered),
  }
}

/**
 * 文字项 → 版面块（纯函数）。空/空白项、无效几何丢弃；行与块都按显示空间
 * 的左上坐标排，调用方负责把 TextItem 换算成 TextItemGeom。
 */
export function layoutTextBlocks(items: TextItemGeom[], opts: PdfLayoutOptions = {}): PdfLayoutResult {
  const usable = items.filter(validGeom)
  if (!usable.length) return { blocks: [], truncated: false, totalBlocks: 0 }

  const sorted = [...usable].sort((a, b) => {
    const ay = a.box.y + a.box.h / 2
    const by = b.box.y + b.box.h / 2
    return Math.abs(ay - by) > 0.5 ? ay - by : a.box.x - b.box.x
  })

  const lines: LayoutLine[] = []
  let current: TextItemGeom[] = []
  let currentCenter = 0
  let currentSize = 0
  const flush = () => {
    if (current.length) lines.push(makeLine(current))
    current = []
  }
  for (const item of sorted) {
    const center = item.box.y + item.box.h / 2
    const size = item.size
    if (!current.length) {
      current = [item]
      currentCenter = center
      currentSize = size
      continue
    }
    const last = current[current.length - 1]
    const tol = Math.max(1.5, Math.max(currentSize, size) * 0.55)
    const gap = item.box.x - (last.box.x + last.box.w)
    const gapLimit = Math.max(3, Math.max(currentSize, size) * 2.5)
    // 垂直中心相近但 x 反而退回上一项左边，通常是另一栏；不要靠 joinLine 的
    // x 排序把两栏拼成一行（那会造出一条横跨栏缝的假行）。
    const columnRerun = item.box.x < last.box.x - 0.5
    if (columnRerun || Math.abs(center - currentCenter) > tol || gap > gapLimit) {
      flush()
      current = [item]
      currentCenter = center
      currentSize = size
    } else {
      current.push(item)
      currentSize = Math.max(currentSize, size)
      currentCenter = (currentCenter * (current.length - 1) + center) / current.length
    }
  }
  flush()

  const orderedLines = lines
    .filter((line) => line.text.length > 0)
    .sort((a, b) => (a.y0 !== b.y0 ? a.y0 - b.y0 : a.x0 - b.x0))
  if (!orderedLines.length) return { blocks: [], truncated: false, totalBlocks: 0 }

  const groups: Array<{
    lines: LayoutLine[]
    x0: number
    y0: number
    x1: number
    y1: number
    size: number
  }> = []
  for (const line of orderedLines) {
    let best = -1
    let bestGap = Infinity
    for (let i = 0; i < groups.length; i++) {
      const g = groups[i]
      const overlap = Math.min(g.x1, line.x1) - Math.max(g.x0, line.x0)
      const minWidth = Math.min(g.x1 - g.x0, line.x1 - line.x0)
      // 水平不重叠的视为不同栏/不同块；窄标题只要有一部分压正文就允许并入。
      if (overlap < Math.max(1, minWidth * 0.15)) continue
      const gap = line.y0 - g.y1
      if (gap < -line.size * 0.4) continue
      const limit = Math.max(3, Math.max(g.size, line.size) * 1.6)
      if (gap > limit) continue
      const distance = Math.abs(gap)
      if (distance < bestGap) {
        best = i
        bestGap = distance
      }
    }
    if (best >= 0) {
      const g = groups[best]
      g.lines.push(line)
      g.x0 = Math.min(g.x0, line.x0)
      g.y0 = Math.min(g.y0, line.y0)
      g.x1 = Math.max(g.x1, line.x1)
      g.y1 = Math.max(g.y1, line.y1)
      g.size = Math.max(g.size, line.size)
    } else {
      groups.push({
        lines: [line],
        x0: line.x0,
        y0: line.y0,
        x1: line.x1,
        y1: line.y1,
        size: line.size,
      })
    }
  }

  groups.sort((a, b) => (a.y0 !== b.y0 ? a.y0 - b.y0 : a.x0 - b.x0))
  const cap = Math.max(1, Math.floor(opts.maxBlocks ?? 80))
  const maxChars = Math.max(1, Math.floor(opts.maxChars ?? 600))
  let truncated = groups.length > cap
  const blocks: PdfLayoutBlock[] = groups.slice(0, cap).map((g, i) => {
    const linesText = g.lines.map((line) => line.text)
    const full = linesText.join('\n')
    const text = full.length > maxChars ? full.slice(0, maxChars).trimEnd() + '…' : full
    if (text !== full) truncated = true
    return {
      id: `b${i + 1}`,
      text,
      lines: linesText,
      x: g.x0,
      y: g.y0,
      w: g.x1 - g.x0,
      h: g.y1 - g.y0,
      itemCount: g.lines.reduce((n, line) => n + line.items.length, 0),
      size: g.size,
    }
  })
  return { blocks, truncated, totalBlocks: groups.length }
}
