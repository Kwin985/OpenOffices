// v0.313：未标记 PDF 版面块的保守语义标签。
//
// Weavon 的 PDF 输入侧对未标记页面会从版面给出 headings / paragraphs / lists /
// tables；这里借这四类的轻量启发式，供属性页阅读辅助。它不是结构树，不生成
// 单元格，也不做 OCR；阅读顺序仍按 v0.311 的近似块顺序。

import type { PdfLayoutBlock } from './pdf-layout'

export type PdfLayoutKind = 'heading' | 'list' | 'table' | 'paragraph'

export interface PdfLayoutClass {
  id: string
  kind: PdfLayoutKind
  /** 标题层级：1 为当前页最大标题；非标题为 0。仅按字号推断。 */
  level: number
}

export interface PdfLayoutClassification {
  items: PdfLayoutClass[]
  counts: Record<PdfLayoutKind, number>
  /** 用于判断标题的正文基准字号；没有可读块时为 0。 */
  bodySize: number
}

// 行首列表标记。项目符号允许紧跟文字（•Item），短横线必须跟空白（避免负数）。
// 数字/字母/中文序号允许 1. 1) 1、 (1) a) 一、 （一） 这些常见写法。
const LIST_LINE =
  /^\s*(?:[•·▪◦‣∙●○■□–—]\s*|[—-]\s+|\d{1,3}[.)、](?!\d)\s*|\(\d{1,3}\)\s*|[a-zA-Z][.)]\s*|[一二三四五六七八九十]+[、.)]\s*|（[一二三四五六七八九十]+）\s*)/

function textWeight(b: PdfLayoutBlock): number {
  return Math.max(1, Math.min(b.text.trim().length, 200))
}

/** 按文字长度加权的字号中位数；标题这类短块不会被当成正文基准。 */
export function pdfLayoutBodySize(blocks: PdfLayoutBlock[]): number {
  const entries = blocks
    .filter((b) => Number.isFinite(b.size) && b.size > 0)
    .map((b) => ({ size: b.size, weight: textWeight(b) }))
    .sort((a, b) => a.size - b.size)
  if (!entries.length) return 0
  const total = entries.reduce((n, e) => n + e.weight, 0)
  let seen = 0
  for (const e of entries) {
    seen += e.weight
    if (seen >= total / 2) return e.size
  }
  return entries[entries.length - 1].size
}

function isHeadingCandidate(b: PdfLayoutBlock, bodySize: number): boolean {
  if (!(bodySize > 0)) return false
  return (
    b.text.trim().length > 0 &&
    b.lines.length <= 3 &&
    b.text.length <= 160 &&
    b.size >= bodySize * 1.25
  )
}

function isListLine(line: string): boolean {
  return LIST_LINE.test(line)
}

function isListBlock(b: PdfLayoutBlock): boolean {
  const first = b.lines[0] ?? ''
  if (isListLine(first)) return true
  if (b.lines.length < 2) return false
  const marked = b.lines.reduce((n, line) => n + (isListLine(line) ? 1 : 0), 0)
  return marked >= 2 && marked >= Math.ceil(b.lines.length / 2)
}

// 表格只认“并排、同高、至少两行、每行都短”的块。这里没有单元格线，也没有
// 行级 y 坐标；所以宁可漏掉宽单元格/多行单元格的表，也不把两栏长文硬判成表。
const TABLE_LINE_MAX = 28

function isTableCellCandidate(b: PdfLayoutBlock): boolean {
  return (
    b.lines.length >= 2 &&
    b.lines.length <= 40 &&
    b.itemCount <= 80 &&
    b.text.length <= 240 &&
    b.lines.every((line) => {
      const t = line.trim()
      return t.length > 0 && t.length <= TABLE_LINE_MAX
    })
  )
}

function sameTableBand(a: PdfLayoutBlock, b: PdfLayoutBlock): boolean {
  const maxSize = Math.max(a.size, b.size)
  const topTol = Math.max(2, maxSize * 0.35)
  const bottomTol = Math.max(4, maxSize * 1.2)
  return (
    Math.abs(a.y - b.y) <= topTol &&
    Math.abs(a.y + a.h - (b.y + b.h)) <= bottomTol &&
    Math.abs(a.h - b.h) <= Math.max(6, maxSize * 1.6) &&
    Math.abs(a.lines.length - b.lines.length) <= 1
  )
}

function horizontallySeparate(a: PdfLayoutBlock, b: PdfLayoutBlock): boolean {
  return a.x + a.w <= b.x + 0.5 || b.x + b.w <= a.x + 0.5
}

/** 返回被判定为表格的块 id；至少两列，且同组块两两纵向对齐、横向不重叠。 */
export function pdfLayoutTableIds(blocks: PdfLayoutBlock[]): Set<string> {
  const candidates = blocks.filter(isTableCellCandidate)
  const groups: PdfLayoutBlock[][] = []
  for (const b of candidates) {
    let placed = false
    for (const group of groups) {
      if (group.every((m) => sameTableBand(m, b) && horizontallySeparate(m, b))) {
        group.push(b)
        placed = true
        break
      }
    }
    if (!placed) groups.push([b])
  }
  const ids = new Set<string>()
  for (const group of groups) {
    if (group.length < 2) continue
    for (const b of group) ids.add(b.id)
  }
  return ids
}

/**
 * 版面块 → 保守语义标签（纯函数）。标题看字号相对正文基准；表格看并排
 * 短块；列表看行首标记；其余落正文。输入顺序与对象都不改写。
 */
export function classifyPdfLayoutBlocks(blocks: PdfLayoutBlock[]): PdfLayoutClassification {
  const bodySize = pdfLayoutBodySize(blocks)
  const headingIds = new Set(
    blocks.filter((b) => isHeadingCandidate(b, bodySize)).map((b) => b.id),
  )
  const headingSizes = [
    ...new Set(
      blocks
        .filter((b) => headingIds.has(b.id))
        .map((b) => Math.round(b.size * 10) / 10),
    ),
  ].sort((a, b) => b - a)
  const levelOf = new Map(headingSizes.slice(0, 3).map((size, i) => [size, i + 1]))

  const counts: Record<PdfLayoutKind, number> = {
    heading: 0,
    list: 0,
    table: 0,
    paragraph: 0,
  }
  const tableIds = pdfLayoutTableIds(blocks)
  const items = blocks.map((b): PdfLayoutClass => {
    let kind: PdfLayoutKind = 'paragraph'
    if (headingIds.has(b.id)) kind = 'heading'
    else if (tableIds.has(b.id)) kind = 'table'
    else if (isListBlock(b)) kind = 'list'
    const level = kind === 'heading' ? levelOf.get(Math.round(b.size * 10) / 10) ?? 3 : 0
    counts[kind] += 1
    return { id: b.id, kind, level }
  })
  return { items, counts, bodySize }
}

/** 面板短标签；未知值留正文兜底，避免坏数据把整块藏掉。 */
export function pdfLayoutKindLabel(kind: PdfLayoutKind): string {
  if (kind === 'heading') return '标题'
  if (kind === 'list') return '列表'
  if (kind === 'table') return '表格'
  return '正文'
}
