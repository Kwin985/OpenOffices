// v0.310：PDF 结构树。Weavon 的 PDF 输入侧会读 tagged PDF 的 /StructTreeRoot；
// 本项目只在“属性”页里做当前页的只读基线：role、Alt、Lang、内容块计数。
// 这里刻意不生成结构树、不写 /StructTreeRoot，也不把“读得到”说成 PDF/UA 合规。

export interface PdfStructNode {
  role: string
  alt?: string
  lang?: string
  bbox?: number[]
  children: PdfStructNode[]
  contentCount: number
  objectCount: number
  annotationCount: number
}

export interface PdfStructRow {
  key: string
  node: PdfStructNode
  depth: number
  hasChildren: boolean
}

export interface PdfStructSummary {
  total: number
  maxDepth: number
  altCount: number
  langCount: number
  contentCount: number
  objectCount: number
  annotationCount: number
}

export interface PdfStructView {
  rows: PdfStructRow[]
  truncated: boolean
}

const ROLE_LABELS: Record<string, string> = {
  Root: '根',
  Document: '文档',
  Part: '部分',
  Art: '文章',
  Sect: '节',
  Div: '分区',
  BlockQuote: '块引用',
  Caption: '题注',
  TOC: '目录',
  TOCI: '目录项',
  Index: '索引',
  NonStruct: '非结构',
  Private: '私有',
  P: '段落',
  H: '标题',
  H1: '标题 1',
  H2: '标题 2',
  H3: '标题 3',
  H4: '标题 4',
  H5: '标题 5',
  H6: '标题 6',
  L: '列表',
  LI: '列表项',
  Lbl: '标签',
  LBody: '列表正文',
  Table: '表格',
  TR: '行',
  TH: '表头',
  TD: '单元格',
  THead: '表头组',
  TBody: '表体',
  TFoot: '表脚',
  Span: '跨度',
  Quote: '引用',
  Note: '注释',
  Reference: '参考',
  BibEntry: '文献条目',
  Code: '代码',
  Link: '链接',
  Annot: '注解',
  Ruby: '注音',
  RB: '注音基',
  RT: '注音',
  RP: '注音标点',
  Warichu: '割注',
  WT: '割注文本',
  WP: '割注标点',
  Figure: '图',
  Formula: '公式',
  Form: '表单',
}

export function pdfStructRoleLabel(role: string): string {
  return ROLE_LABELS[role] ?? role
}

/** 节点直属叶子的短计数；没有叶子时返回空串。 */
export function pdfStructLeafCountLabel(node: PdfStructNode): string {
  const parts: string[] = []
  if (node.contentCount) parts.push(`内容 ${node.contentCount}`)
  if (node.objectCount) parts.push(`对象 ${node.objectCount}`)
  if (node.annotationCount) parts.push(`注解 ${node.annotationCount}`)
  return parts.join(' · ')
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

/**
 * pdf.js page.getStructTree() 的序列化形状 → 本项目的窄结构树。
 * 非结构叶（content/object/annotation）不建节点，只在父节点上累计计数。
 */
export function normalizePdfStructTree(raw: unknown): PdfStructNode | null {
  if (!isRecord(raw)) return null
  return normalizeNode(raw, 0)
}

function normalizeNode(raw: Record<string, unknown>, depth: number): PdfStructNode | null {
  if (typeof raw.role !== 'string') return null
  const role = raw.role.trim()
  if (!role) return null

  const node: PdfStructNode = {
    role,
    children: [],
    contentCount: 0,
    objectCount: 0,
    annotationCount: 0,
  }
  if (typeof raw.alt === 'string' && raw.alt.trim()) node.alt = raw.alt.trim()
  if (typeof raw.lang === 'string' && raw.lang.trim()) node.lang = raw.lang.trim()
  if (Array.isArray(raw.bbox) && raw.bbox.length === 4 && raw.bbox.every((v) => typeof v === 'number' && Number.isFinite(v))) {
    node.bbox = raw.bbox.map((v) => Number(v))
  }

  // 正常结构树不会超过 64 层；超深输入只保留当前节点，递归截断而非爆栈。
  if (depth >= 64 || !Array.isArray(raw.children)) return node

  for (const child of raw.children) {
    if (!isRecord(child)) continue
    if (typeof child.role === 'string' && child.role.trim()) {
      const sub = normalizeNode(child, depth + 1)
      if (sub) node.children.push(sub)
      continue
    }
    if (typeof child.type !== 'string') continue
    if (child.type === 'content') node.contentCount++
    else if (child.type === 'object') node.objectCount++
    else if (child.type === 'annotation') node.annotationCount++
  }
  return node
}

export function pdfStructSummary(tree: PdfStructNode | null): PdfStructSummary {
  const empty: PdfStructSummary = {
    total: 0,
    maxDepth: 0,
    altCount: 0,
    langCount: 0,
    contentCount: 0,
    objectCount: 0,
    annotationCount: 0,
  }
  if (!tree) return empty
  const out = { ...empty }
  const stack: Array<{ node: PdfStructNode; depth: number }> = [{ node: tree, depth: 1 }]
  while (stack.length) {
    const { node, depth } = stack.pop()!
    out.total++
    out.maxDepth = Math.max(out.maxDepth, depth)
    if (node.alt) out.altCount++
    if (node.lang) out.langCount++
    out.contentCount += node.contentCount
    out.objectCount += node.objectCount
    out.annotationCount += node.annotationCount
    for (const child of node.children) stack.push({ node: child, depth: depth + 1 })
  }
  return out
}

/** 所有有结构子节点的键（用于“全折叠”）。键路径与 visiblePdfStructRows 同一套。 */
export function pdfStructParentKeys(tree: PdfStructNode | null): string[] {
  if (!tree) return []
  const keys: string[] = []
  const walk = (node: PdfStructNode, key: string) => {
    if (!node.children.length) return
    keys.push(key)
    node.children.forEach((child, i) => walk(child, `${key}.${i}`))
  }
  walk(tree, '0')
  return keys
}

export function togglePdfStructCollapsed(collapsed: ReadonlySet<string>, key: string): Set<string> {
  const next = new Set(collapsed)
  if (next.has(key)) next.delete(key)
  else next.add(key)
  return next
}

export function collapseAllPdfStruct(tree: PdfStructNode | null): Set<string> {
  return new Set(pdfStructParentKeys(tree))
}

/** 深度优先拍平；collapsed 里的节点保留自身一行但不展开子树。 */
export function visiblePdfStructRows(
  tree: PdfStructNode | null,
  collapsed: ReadonlySet<string>,
  limit = 300,
): PdfStructView {
  if (!tree) return { rows: [], truncated: false }
  const cap = Math.max(1, Math.floor(limit))
  const rows: PdfStructRow[] = []
  let truncated = false
  const walk = (node: PdfStructNode, depth: number, key: string) => {
    if (rows.length >= cap) {
      truncated = true
      return
    }
    const hasChildren = node.children.length > 0
    rows.push({ key, node, depth, hasChildren })
    if (!hasChildren || collapsed.has(key)) return
    node.children.forEach((child, i) => walk(child, depth + 1, `${key}.${i}`))
  }
  walk(tree, 0, '0')
  return { rows, truncated }
}
