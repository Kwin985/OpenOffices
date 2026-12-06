// v0.299：PDF「标注」侧栏的文本筛选。
// v0.301：再加类型下拉与类型计数，搜索与类型取交集。
//
// 标注面板此前只能按落盘顺序从头滚；这里只过滤侧栏显示，页面上的自绘覆盖层仍用完整
// annos（否则筛掉的标注会从页面上消失）。搜索面与面板摘要保持一致：原文/内容、类型
// 中文名、P 页码都参与匹配；类型筛选只认标注 kind，不改标注本体。

export interface PdfAnnoSearchEntry {
  kind: string
  page: number
  text?: string
  content?: string
}

export type PdfAnnoKind =
  | 'highlight'
  | 'note'
  | 'rect'
  | 'ellipse'
  | 'line'
  | 'ink'
  | 'stamp'
  | 'textbox'

export type PdfAnnoFilterKind = 'all' | PdfAnnoKind

export const PDF_ANNO_FILTER_KINDS: PdfAnnoFilterKind[] = [
  'all',
  'highlight',
  'note',
  'rect',
  'ellipse',
  'line',
  'ink',
  'stamp',
  'textbox',
]

export const PDF_ANNO_KIND_LABEL: Record<PdfAnnoKind, string> = {
  highlight: '高亮',
  note: '便签',
  rect: '矩形',
  ellipse: '椭圆',
  line: '直线',
  ink: '手绘',
  stamp: '图章',
  textbox: '文本框',
}

/** 一枚标注参与筛选的文本面：原文/内容 + 类型中文名/kind + P 页码（含裸页码）。 */
export function pdfAnnoSearchText(a: PdfAnnoSearchEntry): string {
  return [
    a.text ?? '',
    a.content ?? '',
    PDF_ANNO_KIND_LABEL[a.kind as PdfAnnoKind] ?? '',
    a.kind,
    `P${a.page}`,
    String(a.page),
  ]
    .join('\n')
    .toLowerCase()
}

/** 全部/八种类型的计数；未知 kind 只进 all，不凭空长出一档下拉。 */
export function pdfAnnoKindCounts(
  annos: readonly PdfAnnoSearchEntry[],
): Record<PdfAnnoFilterKind, number> {
  const counts: Record<PdfAnnoFilterKind, number> = {
    all: annos.length,
    highlight: 0,
    note: 0,
    rect: 0,
    ellipse: 0,
    line: 0,
    ink: 0,
    stamp: 0,
    textbox: 0,
  }
  for (const a of annos) {
    if (a.kind !== 'all' && Object.prototype.hasOwnProperty.call(counts, a.kind)) {
      counts[a.kind as PdfAnnoKind]++
    }
  }
  return counts
}

export function filterPdfAnnos<T extends PdfAnnoSearchEntry>(
  annos: readonly T[],
  query: string,
  kind: PdfAnnoFilterKind = 'all',
): readonly T[] {
  const q = query.trim().toLowerCase()
  if (!q && kind === 'all') return annos
  return annos.filter(
    (a) => (kind === 'all' || a.kind === kind) && (!q || pdfAnnoSearchText(a).includes(q)),
  )
}
