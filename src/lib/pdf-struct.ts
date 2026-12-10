// v0.310：PDF 结构树。Weavon 的 PDF 输入侧会读 tagged PDF 的 /StructTreeRoot；
// 本项目只在“属性”页里做当前页的只读基线：role、Alt、Lang、内容块计数。
// v0.317 扩 Table/TR/TH/TD 的表头覆盖统计。
// v0.321 扩 L/LI/Lbl/LBody 的列表结构覆盖统计。
// v0.322 扩 H1-H6 的标题层级跳级提示。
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

export interface PdfStructFigureAltStats {
  figures: number
  withAlt: number
  missingAlt: number
}

export interface PdfStructTableStats {
  tables: number
  withHeader: number
  missingHeader: number
  rows: number
  headerCells: number
  dataCells: number
}

export interface PdfStructListStats {
  lists: number
  items: number
  withLabel: number
  missingLabel: number
  withBody: number
  missingBody: number
}

export interface PdfStructListItemMissing {
  missingLabel: boolean
  missingBody: boolean
}

export interface PdfStructHeadingStats {
  headings: number
  h1: number
  h2: number
  h3: number
  h4: number
  h5: number
  h6: number
  generic: number
  firstLevel: number
  jumps: number
}

interface PdfStructTableOwnCounts {
  rows: number
  headerCells: number
  dataCells: number
}

interface PdfStructListOwnCounts {
  items: number
  withLabel: number
  withBody: number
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

/** 标准结构角色 Figure（不区分大小写）；只用于图 Alt 覆盖统计，不推断整份 PDF/UA。 */
export function pdfStructIsFigure(role: string): boolean {
  return role.trim().toLowerCase() === 'figure'
}

/** 当前结构树里的 Figure 节点与 /Alt 覆盖；missingAlt = figures - withAlt。 */
export function pdfStructFigureAltStats(tree: PdfStructNode | null): PdfStructFigureAltStats {
  const out: PdfStructFigureAltStats = { figures: 0, withAlt: 0, missingAlt: 0 }
  if (!tree) return out
  const stack: PdfStructNode[] = [tree]
  while (stack.length) {
    const node = stack.pop()!
    if (pdfStructIsFigure(node.role)) {
      out.figures++
      if (typeof node.alt === 'string' && node.alt.trim()) out.withAlt++
    }
    for (const child of node.children) stack.push(child)
  }
  out.missingAlt = out.figures - out.withAlt
  return out
}

/** 标准结构角色 Table（不区分大小写）；只用于表头覆盖统计，不推断整份 PDF/UA。 */
export function pdfStructIsTable(role: string): boolean {
  return role.trim().toLowerCase() === 'table'
}

/**
 * 一张表自己的行/表头/数据单元格计数。
 * 遍历到嵌套 Table 就停：嵌套表由外层统计循环单独算，避免内外层重复计数。
 */
function pdfStructTableOwnCounts(table: PdfStructNode): PdfStructTableOwnCounts {
  const out: PdfStructTableOwnCounts = { rows: 0, headerCells: 0, dataCells: 0 }
  const stack = [...table.children]
  while (stack.length) {
    const node = stack.pop()!
    if (pdfStructIsTable(node.role)) continue
    const role = node.role.trim().toLowerCase()
    if (role === 'tr') out.rows++
    else if (role === 'th') out.headerCells++
    else if (role === 'td') out.dataCells++
    for (const child of node.children) stack.push(child)
  }
  return out
}

/** 这张 Table 子树里有没有自己的 TH（不把嵌套表里的 TH 算给外层）。 */
export function pdfStructTableHasHeader(table: PdfStructNode): boolean {
  return pdfStructTableOwnCounts(table).headerCells > 0
}

/** 当前结构树里的 Table/TR/TH/TD 覆盖；missingHeader = tables - withHeader。 */
export function pdfStructTableStats(tree: PdfStructNode | null): PdfStructTableStats {
  const out: PdfStructTableStats = {
    tables: 0,
    withHeader: 0,
    missingHeader: 0,
    rows: 0,
    headerCells: 0,
    dataCells: 0,
  }
  if (!tree) return out
  const stack: PdfStructNode[] = [tree]
  while (stack.length) {
    const node = stack.pop()!
    if (pdfStructIsTable(node.role)) {
      out.tables++
      const own = pdfStructTableOwnCounts(node)
      if (own.headerCells > 0) out.withHeader++
      out.rows += own.rows
      out.headerCells += own.headerCells
      out.dataCells += own.dataCells
    }
    for (const child of node.children) stack.push(child)
  }
  out.missingHeader = out.tables - out.withHeader
  return out
}

/** 标准结构角色 L（不区分大小写）；只用于列表结构覆盖统计，不推断整份 PDF/UA。 */
export function pdfStructIsList(role: string): boolean {
  return role.trim().toLowerCase() === 'l'
}

/**
 * 一个列表自己的 LI/Lbl/LBody 计数。
 * 遍历到嵌套 L 就停：嵌套列表由外层统计循环单独算，避免内外层重复计数。
 * Lbl/LBody 只认 LI 的直属子节点；包在 Div/Span 里的标签不冒充标准列表结构。
 */
function pdfStructListOwnCounts(list: PdfStructNode): PdfStructListOwnCounts {
  const out: PdfStructListOwnCounts = { items: 0, withLabel: 0, withBody: 0 }
  const stack = [...list.children]
  while (stack.length) {
    const node = stack.pop()!
    if (pdfStructIsList(node.role)) continue
    if (node.role.trim().toLowerCase() === 'li') {
      out.items++
      let hasLabel = false
      let hasBody = false
      for (const child of node.children) {
        const role = child.role.trim().toLowerCase()
        if (role === 'lbl') hasLabel = true
        else if (role === 'lbody') hasBody = true
      }
      if (hasLabel) out.withLabel++
      if (hasBody) out.withBody++
    }
    for (const child of node.children) stack.push(child)
  }
  return out
}

/** 单个 LI 的直属子节点是否缺 Lbl/LBody；非 LI 返回 null。 */
export function pdfStructListItemMissing(
  node: PdfStructNode | null | undefined,
): PdfStructListItemMissing | null {
  if (!node || node.role.trim().toLowerCase() !== 'li') return null
  let hasLabel = false
  let hasBody = false
  for (const child of node.children) {
    const role = child.role.trim().toLowerCase()
    if (role === 'lbl') hasLabel = true
    else if (role === 'lbody') hasBody = true
  }
  return { missingLabel: !hasLabel, missingBody: !hasBody }
}

/** 当前结构树里的 L/LI/Lbl/LBody 覆盖；嵌套列表分开统计。 */
export function pdfStructListStats(tree: PdfStructNode | null): PdfStructListStats {
  const out: PdfStructListStats = {
    lists: 0,
    items: 0,
    withLabel: 0,
    missingLabel: 0,
    withBody: 0,
    missingBody: 0,
  }
  if (!tree) return out
  const stack: PdfStructNode[] = [tree]
  while (stack.length) {
    const node = stack.pop()!
    if (pdfStructIsList(node.role)) {
      out.lists++
      const own = pdfStructListOwnCounts(node)
      out.items += own.items
      out.withLabel += own.withLabel
      out.withBody += own.withBody
    }
    for (const child of node.children) stack.push(child)
  }
  out.missingLabel = out.items - out.withLabel
  out.missingBody = out.items - out.withBody
  return out
}

/**
 * 标题级别：H1-H6 返回 1-6，单角色 H 返回 0，其余（含 H7/H10）返回 null。
 * 单独 H 只算“无级别标题”，不参与跳级序列。
 */
export function pdfStructHeadingLevel(role: string): number | null {
  const r = role.trim().toLowerCase()
  if (r === 'h') return 0
  if (/^h[1-6]$/.test(r)) return Number(r.slice(1))
  return null
}

/**
 * 按结构树深度优先顺序统计 H1-H6。
 * jumps 只在“前一个有级别的标题 → 当前标题”跨两级以上时加一；
 * 单独 H 不更新前级，也不计入 headings。
 */
export function pdfStructHeadingStats(tree: PdfStructNode | null): PdfStructHeadingStats {
  const out: PdfStructHeadingStats = {
    headings: 0,
    h1: 0,
    h2: 0,
    h3: 0,
    h4: 0,
    h5: 0,
    h6: 0,
    generic: 0,
    firstLevel: 0,
    jumps: 0,
  }
  if (!tree) return out
  let prev = 0
  const walk = (node: PdfStructNode) => {
    const level = pdfStructHeadingLevel(node.role)
    if (level === 0) {
      out.generic++
    } else if (level !== null) {
      out.headings++
      if (level === 1) out.h1++
      else if (level === 2) out.h2++
      else if (level === 3) out.h3++
      else if (level === 4) out.h4++
      else if (level === 5) out.h5++
      else out.h6++
      if (!out.firstLevel) out.firstLevel = level
      if (prev > 0 && level > prev + 1) out.jumps++
      prev = level
    }
    for (const child of node.children) walk(child)
  }
  walk(tree)
  return out
}

/** 与 pdfStructHeadingStats 同一顺序，返回跳级标题的结构树路径键。 */
export function pdfStructHeadingJumpKeys(tree: PdfStructNode | null): Set<string> {
  const keys = new Set<string>()
  if (!tree) return keys
  let prev = 0
  const walk = (node: PdfStructNode, key: string) => {
    const level = pdfStructHeadingLevel(node.role)
    if (level !== null && level > 0) {
      if (prev > 0 && level > prev + 1) keys.add(key)
      prev = level
    }
    node.children.forEach((child, i) => walk(child, `${key}.${i}`))
  }
  walk(tree, '0')
  return keys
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
