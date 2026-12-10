// v0.314：PDF/A 与 PDF/UA 的 XMP 声明读取。
//
// Weavon 的 embedded PDF engine 会写 PDF/A-2u、PDF/UA-1 的标记与 XMP 元数据；
// 这里只读查看器能拿到的声明字段，不验证结构树、语言、字形嵌入或一致性。
// pdf.js 的 Metadata.getAll() 已把 XMP 元素名转小写，但它只收元素形式；
// 常见的属性形式（pdfaid:part="2"）要从 getRaw() 的原文里补读。

export interface PdfStandardClaims {
  /** 例如 PDF/A-2u；没有可识别声明时为空串 */
  pdfa: string
  /** 例如 PDF/UA-1；没有可识别声明时为空串 */
  pdfua: string
}

const EMPTY: PdfStandardClaims = { pdfa: '', pdfua: '' }

function xmpText(v: unknown): string {
  if (typeof v === 'string') return v.trim()
  if (typeof v === 'number') return String(v)
  return ''
}

function pdfaLabel(part: string, conf: string): string {
  return /^[1-9]\d?$/.test(part)
    ? `PDF/A-${part}${/^[A-Z]$/.test(conf) ? conf.toLowerCase() : ''}`
    : EMPTY.pdfa
}

function pdfuaLabel(part: string): string {
  return /^[1-9]\d?$/.test(part) ? `PDF/UA-${part}` : EMPTY.pdfua
}

function claimsFromValues(xmp: Record<string, unknown> | null | undefined): PdfStandardClaims {
  const src = xmp ?? {}
  const entries = Object.entries(src).map(([key, value]) => [key.toLowerCase(), value] as const)
  const byKey = new Map(entries)
  const part = xmpText(byKey.get('pdfaid:part'))
  const conf = xmpText(byKey.get('pdfaid:conformance')).toUpperCase()
  const ua = xmpText(byKey.get('pdfuaid:part'))
  return { pdfa: pdfaLabel(part, conf), pdfua: pdfuaLabel(ua) }
}

// XMP 允许把同一属性写成元素或属性；pdf.js 的 getAll() 只覆盖元素，原文按需补读。
function rawValue(raw: string, name: string): string {
  const xml = raw.replace(/<!--[\s\S]*?-->/g, '')
  const element = new RegExp(`<${name}\\b[^>]*>\\s*([^<]*?)\\s*</${name}>`, 'i').exec(xml)
  if (element?.[1]) return element[1].trim()
  const attr = new RegExp(`<[^>]*\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')[^>]*>`, 'i').exec(xml)
  return (attr?.[1] ?? attr?.[2] ?? '').trim()
}

/** 只读 XMP 原文里的声明；兼容常见 `pdfaid:` / `pdfuaid:` 元素与属性写法。 */
export function pdfStandardClaimsFromRawXmp(raw: string | null | undefined): PdfStandardClaims {
  const xml = raw ?? ''
  return {
    pdfa: pdfaLabel(rawValue(xml, 'pdfaid:part'), rawValue(xml, 'pdfaid:conformance').toUpperCase()),
    pdfua: pdfuaLabel(rawValue(xml, 'pdfuaid:part')),
  }
}

/** XMP 键值 → 标准声明标签；对象缺项时再从原文补读属性形式。 */
export function pdfStandardClaimsFromXmp(
  xmp: Record<string, unknown> | null | undefined,
  raw?: string | null,
): PdfStandardClaims {
  const values = claimsFromValues(xmp)
  if (!raw) return values
  const fromRaw = pdfStandardClaimsFromRawXmp(raw)
  return {
    pdfa: values.pdfa || fromRaw.pdfa,
    pdfua: values.pdfua || fromRaw.pdfua,
  }
}
