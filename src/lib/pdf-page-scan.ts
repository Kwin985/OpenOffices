// v0.318：借鉴 Weavon PDF reader 的 PdfPageFallback /
// W_PDF_SCANNED_PAGE_NEEDS_OCR：只按文字项与页面图片 operator 做页面类型判断。
// 不读像素、不做 OCR、不把“疑似扫描页”说成识别结果。

export type PdfPageScanKind = 'text' | 'scanned' | 'graphics'

export interface PdfPageScan {
  kind: PdfPageScanKind
  /** 非空白字符数（UTF-16 code unit，近似值）。 */
  textChars: number
  /** 页面 operator 里的图片绘制次数，不是唯一图片对象数。 */
  imageOps: number
}

/** 文字项里的非空白字符数；缺 str / 非字符串按 0 计，不改输入。 */
export function pdfPageTextChars(
  items: readonly unknown[] | null | undefined,
): number {
  if (!Array.isArray(items)) return 0
  let n = 0
  for (const item of items) {
    if (typeof item === 'object' && item !== null) {
      const str = (item as { str?: unknown }).str
      if (typeof str === 'string') n += str.replace(/\s/g, '').length
    }
  }
  return n
}

function count(v: number): number {
  return Number.isFinite(v) ? Math.max(0, Math.floor(v)) : 0
}

/**
 * 页面类型：
 * - text：有非空白文字层（图片可有可无）
 * - scanned：没有文字层，但有图片绘制 operator
 * - graphics：既没文字也没图片对象（空白页或纯矢量页）
 */
export function pdfPageScan(textChars: number, imageOps: number): PdfPageScan {
  const t = count(textChars)
  const i = count(imageOps)
  return {
    kind: t > 0 ? 'text' : i > 0 ? 'scanned' : 'graphics',
    textChars: t,
    imageOps: i,
  }
}
