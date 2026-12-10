// v0.323：PDF 当前页字体使用。Weavon 的 embedded engine 会写 Unicode 字体子集；
// 查看侧不声称“已检查嵌入/子集”，只把 pdf.js 文字层与字体对象里读得到的信息
// 汇总成当前页的字体清单：实际字体名、回退族、字符/文本段数、文字高度与粗斜体。

export interface PdfFontFaceInfo {
  name?: string
  loadedName?: string
  fallbackName?: string
  bold?: boolean
  italic?: boolean
  isType3Font?: boolean
}

export interface PdfFontUse {
  fontName: string
  label: string
  family: string
  chars: number
  runs: number
  minSize: number
  maxSize: number
  bold: boolean
  italic: boolean
  type3: boolean
  subset: boolean
}

export interface PdfFontSubsetName {
  label: string
  subset: boolean
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function cleanString(v: unknown): string {
  return typeof v === 'string' ? v.trim() : ''
}

/** 字体名带六位大写字母子集前缀时，显示去掉前缀的名字并标记 subset。 */
export function pdfFontSubsetName(name: string): PdfFontSubsetName {
  const raw = name.trim()
  const m = /^[A-Z]{6}\+(.+)$/.exec(raw)
  const label = m?.[1]?.trim() ?? ''
  if (label) return { label, subset: true }
  return { label: raw, subset: false }
}

/**
 * 把当前页文字项按 fontName 汇总。只统计非空白字符；height 仅作为文字高度，
 * 不冒充排版字号。faces 缺失时退回 styles 的通用族或内部 fontName。
 */
export function pdfFontUsage(
  items: readonly unknown[] | null | undefined,
  styles?: Readonly<Record<string, unknown>> | null,
  faces?: Readonly<Record<string, PdfFontFaceInfo | null | undefined>> | null,
): PdfFontUse[] {
  if (!Array.isArray(items)) return []
  const acc = new Map<string, { chars: number; runs: number; minSize: number; maxSize: number }>()
  for (const item of items) {
    if (!isRecord(item)) continue
    const str = typeof item.str === 'string' ? item.str : ''
    const chars = str.replace(/\s+/g, '').length
    if (!chars) continue
    const fontName =
      typeof item.fontName === 'string' && item.fontName.trim()
        ? item.fontName.trim()
        : '(未知字体)'
    const height =
      typeof item.height === 'number' && Number.isFinite(item.height) && item.height > 0
        ? item.height
        : 0
    let rec = acc.get(fontName)
    if (!rec) {
      rec = { chars: 0, runs: 0, minSize: 0, maxSize: 0 }
      acc.set(fontName, rec)
    }
    rec.chars += chars
    rec.runs += 1
    if (height) {
      rec.minSize = rec.minSize ? Math.min(rec.minSize, height) : height
      rec.maxSize = Math.max(rec.maxSize, height)
    }
  }

  const out: PdfFontUse[] = []
  for (const [fontName, rec] of acc) {
    const face = faces?.[fontName]
    const style = isRecord(styles?.[fontName]) ? styles[fontName] : null
    const family = cleanString(face?.fallbackName) || cleanString(style?.fontFamily)
    const rawLabel =
      cleanString(face?.name) || cleanString(face?.loadedName) || family || fontName
    const sub = pdfFontSubsetName(rawLabel)
    out.push({
      fontName,
      label: sub.label,
      family,
      chars: rec.chars,
      runs: rec.runs,
      minSize: rec.minSize,
      maxSize: rec.maxSize,
      bold: face?.bold === true,
      italic: face?.italic === true,
      type3: face?.isType3Font === true,
      subset: sub.subset,
    })
  }
  out.sort((a, b) => b.chars - a.chars || a.label.localeCompare(b.label))
  return out
}
