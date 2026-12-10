// v0.319：PDF PageLabels 的只读映射。
//
// Weavon 的输出侧把 /Outlines 当成一等导航；PDF 自己的 PageLabels 是"印刷页码"这一层，
// 例如前言用 i/ii、正文用 1/2、附录用 A-1。这里只把 pdf.js getPageLabels() 的
// 字符串数组映射到 1-based 物理页号；不写 /PageLabels、不改页序。

/** 第 page 页（1-based）的页标签；缺数组/越界/非字符串/空白返回空串。 */
export function pdfPageLabelAt(
  labels: readonly string[] | null | undefined,
  page: number,
): string {
  if (!Array.isArray(labels) || !Number.isFinite(page)) return ''
  const index = Math.floor(page) - 1
  if (index < 0 || index >= labels.length) return ''
  const label = labels[index]
  return typeof label === 'string' ? label.trim() : ''
}

/** 只在页标签与物理页号不同的时候返回标签，避免侧栏每行重复"1、2、3"。 */
export function pdfPageLabelBadge(
  labels: readonly string[] | null | undefined,
  page: number | null | undefined,
): string {
  if (typeof page !== 'number' || !Number.isFinite(page)) return ''
  const label = pdfPageLabelAt(labels, page)
  if (!label) return ''
  return label === String(Math.floor(page)) ? '' : label
}

/** 大纲/导航行用的短目标：`p.4`，有不同页标签时写 `p.4 · iv`。 */
export function pdfPageTargetLabel(
  labels: readonly string[] | null | undefined,
  page: number | null | undefined,
): string {
  if (typeof page !== 'number' || !Number.isFinite(page) || page < 1) return ''
  const n = Math.floor(page)
  const label = pdfPageLabelBadge(labels, n)
  return label ? `p.${n} · ${label}` : `p.${n}`
}

/**
 * 页码框输入 → 1-based 物理页号。
 * 先按 PageLabels 精确匹配（重复标签取第一处），再按唯一的大小写不敏感匹配；
 * 标签不存在时接受纯数字物理页号并夹到 [1, pageCount]；其余返回 null。
 * `p.4` 写法也按物理页号接住，便于从大纲目标胶囊直接回填。
 */
export function pdfPageFromInput(
  labels: readonly string[] | null | undefined,
  input: string,
  pageCount: number,
): number | null {
  const raw = typeof input === 'string' ? input.trim() : ''
  if (!raw) return null
  const count = Number.isFinite(pageCount) ? Math.floor(pageCount) : 0
  if (count < 1) return null

  if (Array.isArray(labels)) {
    let firstExact = -1
    let firstLoose = -1
    let looseCount = 0
    const lower = raw.toLowerCase()
    for (let i = 0; i < labels.length && i < count; i++) {
      const label = labels[i]
      if (typeof label !== 'string') continue
      const value = label.trim()
      if (!value) continue
      if (value === raw) {
        if (firstExact < 0) firstExact = i
        continue
      }
      if (value.toLowerCase() === lower) {
        if (firstLoose < 0) firstLoose = i
        looseCount += 1
      }
    }
    if (firstExact >= 0) return firstExact + 1
    if (looseCount === 1 && firstLoose >= 0) return firstLoose + 1
  }

  const target = /^p\.(\d+)$/i.exec(raw)
  const digits = target ? target[1] : /^\d+$/.test(raw) ? raw : ''
  if (!digits) return null
  const page = Number(digits)
  if (!Number.isSafeInteger(page) || page < 1) return null
  return Math.min(page, count)
}
