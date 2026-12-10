// v0.309：PDF 链接。Weavon embedded engine 在生成侧写 links；查看侧同样要把
// /Link 注解从“看不见的矩形”变成可点击目标。外部 URL 只放行 http/https/mailto/tel，
// 其余协议（javascript/data/file/vbscript 等）一律丢弃——PDF 是不可信输入。

import type { PDFDocumentProxy } from 'pdfjs-dist'
import { pdfPageTargetLabel } from './pdf-page-labels'

const SAFE_SCHEMES = new Set(['http', 'https', 'mailto', 'tel'])

export interface PdfLinkTargetLike {
  url?: string
  targetPage?: number
}

/** 链接列表的显示目标：安全外链原样显示，内部页跳转带 PageLabels，非法目标为空。 */
export function pdfLinkTargetLabel(
  link: PdfLinkTargetLike,
  labels: readonly string[] | null | undefined,
): string {
  const url = sanitizePdfLinkUrl(link.url)
  if (url) return url
  if (
    typeof link.targetPage === 'number' &&
    Number.isFinite(link.targetPage) &&
    link.targetPage >= 1
  ) {
    return pdfPageTargetLabel(labels, link.targetPage)
  }
  return ''
}

/** 外部链接协议白名单；不合法/相对路径/控制字符一律返回 undefined。 */
export function sanitizePdfLinkUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const url = raw.trim()
  if (!url) return undefined
  if (/[\u0000-\u001f\u007f]/.test(url)) return undefined
  const m = /^([a-z][a-z0-9+.-]*):/i.exec(url)
  if (!m) return undefined
  const scheme = m[1].toLowerCase()
  if (!SAFE_SCHEMES.has(scheme)) return undefined
  if (!url.slice(m[0].length).trim()) return undefined
  if (scheme === 'http' || scheme === 'https') {
    try {
      if (!new URL(url).hostname) return undefined
    } catch {
      return undefined
    }
  }
  return url
}

/**
 * 把 /Dest（字符串名或目标数组）解析成 1-based 页号；解析不了返回 undefined。
 * 只认数组首项是页引用的情况，与 pdf.js 的 getDestination/getPageIndex 口径一致。
 */
export async function resolvePdfDestPage(doc: PDFDocumentProxy, dest: unknown): Promise<number | undefined> {
  if (!dest) return undefined
  try {
    const target = typeof dest === 'string' ? await doc.getDestination(dest) : dest
    if (!Array.isArray(target) || target.length === 0) return undefined
    const first = target[0]
    if (first === null || typeof first !== 'object') return undefined
    const idx = await doc.getPageIndex(first as Parameters<PDFDocumentProxy['getPageIndex']>[0])
    return idx + 1
  } catch {
    return undefined
  }
}
