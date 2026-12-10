// v0.308：PDF 文档属性与可访问性基线。
//
// 借鉴 Weavon embedded PDF engine 的做法：把信息字典（Title/Author/Subject/
// Keywords…）与 /MarkInfo 当成 PDF 的一等状态，而不是只在“另存为”里顺手写。
// 这里只做可读取、可编辑、可写回的那一层；文档 /Lang 的只读标签由
// PdfViewer 从第一页 TextContent.lang 取，PDF/UA 的完整校验仍不在承诺里。

export interface PdfDocInfo {
  title: string
  author: string
  subject: string
  keywords: string
  creator: string
  producer: string
  creationDate: string
  modDate: string
  formatVersion: string
  linearized: boolean
}

export const EMPTY_PDF_INFO: PdfDocInfo = {
  title: '',
  author: '',
  subject: '',
  keywords: '',
  creator: '',
  producer: '',
  creationDate: '',
  modDate: '',
  formatVersion: '',
  linearized: false,
}

export type PdfInfoEditableKey = 'title' | 'author' | 'subject' | 'keywords'

export interface PdfInfoField {
  key: PdfInfoEditableKey
  label: string
  placeholder: string
  multiline?: boolean
}

/** 四个可编辑字段；Creator/Producer/日期/格式只展示，避免伪装成生成者。 */
export const PDF_INFO_EDITABLES: readonly PdfInfoField[] = [
  { key: 'title', label: '标题', placeholder: 'PDF 标题' },
  { key: 'author', label: '作者', placeholder: '作者或组织' },
  { key: 'subject', label: '主题', placeholder: '这份文件讲什么', multiline: true },
  { key: 'keywords', label: '关键词', placeholder: '用逗号或分号分隔' },
]

function asText(v: unknown): string {
  if (typeof v === 'string') return v
  if (typeof v === 'number' || typeof v === 'boolean') return String(v)
  if (Array.isArray(v)) return v.map((x) => asText(x)).filter(Boolean).join(', ')
  return ''
}

/** pdf.js getMetadata().info → 侧栏模型；缺项全部落空串，不改输入对象。 */
export function pdfInfoFromInfo(info: Record<string, unknown> | null | undefined): PdfDocInfo {
  const src = info ?? {}
  return {
    title: asText(src.Title),
    author: asText(src.Author),
    subject: asText(src.Subject),
    keywords: asText(src.Keywords),
    creator: asText(src.Creator),
    producer: asText(src.Producer),
    creationDate: asText(src.CreationDate),
    modDate: asText(src.ModDate),
    formatVersion: asText(src.PDFFormatVersion),
    linearized: src.IsLinearized === true || src.IsLinearized === 'true',
  }
}

export interface PdfMarkInfo {
  Marked?: boolean
  UserProperties?: boolean
  Suspects?: boolean
}

export interface PdfInfoAccess {
  hasTitle: boolean
  marked: boolean
  suspects: boolean
}

/** 只报信息字典里能看见的两件事：标题是否为空、结构标记是否声明。 */
export function pdfInfoAccessibility(info: PdfDocInfo, mark: PdfMarkInfo | null | undefined): PdfInfoAccess {
  return {
    hasTitle: info.title.trim().length > 0,
    marked: mark?.Marked === true,
    suspects: mark?.Suspects === true,
  }
}

/** pdf.js TextContent 的文档 /Lang → 只读标签；只 trim，不验证 BCP-47。 */
export function pdfDocumentLanguage(tc: { lang?: unknown } | null | undefined): string {
  return typeof tc?.lang === 'string' ? tc.lang.trim() : ''
}

/** PDF 日期 D:YYYYMMDDHHmmSS… → 可读前缀；认不出就原样返回。 */
export function pdfDateLabel(raw: string): string {
  const t = raw.trim()
  const m = /^D:(\d{4})(\d{2})(\d{2})(\d{2})?(\d{2})?(\d{2})?/.exec(t)
  if (!m) return t
  const [, y, mo, d, h = '00', mi = '00'] = m
  return `${y}-${mo}-${d} ${h}:${mi}`
}

/** 关键词串 → pdf-lib 需要的数组；逗号/中文逗号/分号/换行都算分隔，保留词组内空格。 */
export function pdfKeywordsToArray(raw: string): string[] {
  return raw
    .split(/[,，;；\n]+/)
    .map((s) => s.trim())
    .filter(Boolean)
}

/** 保存前清掉四个可编辑字段的首尾空白；只读字段与原始信息原样保留。 */
export function normalizePdfInfo(info: PdfDocInfo): PdfDocInfo {
  return {
    ...info,
    title: info.title.trim(),
    author: info.author.trim(),
    subject: info.subject.trim(),
    keywords: info.keywords.trim(),
  }
}

/** 哪几个可编辑字段真正变了；比较时忽略首尾空白，顺序固定。 */
export function pdfInfoDirtyFields(current: PdfDocInfo, draft: PdfDocInfo): PdfInfoEditableKey[] {
  const norm = (s: string) => s.trim()
  return PDF_INFO_EDITABLES.filter(({ key }) => norm(current[key]) !== norm(draft[key])).map(({ key }) => key)
}

/** pdf-lib 的写入口只要求这四个 setter；抽出来让 Node 侧能用 mock 钉调用顺序。 */
export interface PdfInfoWriter {
  setTitle(title: string): void
  setAuthor(author: string): void
  setSubject(subject: string): void
  setKeywords(keywords: string[]): void
}

/** 把可编辑字段写进信息字典；不碰 Creator/Producer/日期。 */
export function applyPdfInfo(pdoc: PdfInfoWriter, info: PdfDocInfo): void {
  pdoc.setTitle(info.title)
  pdoc.setAuthor(info.author)
  pdoc.setSubject(info.subject)
  pdoc.setKeywords(pdfKeywordsToArray(info.keywords))
}
