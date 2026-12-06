// v0.293：PDF 侧栏大纲的标题筛选。
//
// PDF 大纲是树拍平后的扁平表（title/page/depth），筛选只读已加载的这一份，
// 不再向 pdf.js 取任何东西。空查询/纯空白返回原数组引用，避免光标或无关状态
// 变化时重新造一份列表；查询按 trim + toLowerCase 后的子串匹配，正则元字符当字面。

export interface PdfOutlineEntry {
  title: string
  page: number | null
  depth: number
}

export function filterPdfOutline(
  entries: readonly PdfOutlineEntry[],
  query: string,
): readonly PdfOutlineEntry[] {
  const q = query.trim().toLowerCase()
  if (!q) return entries
  return entries.filter((e) => e.title.toLowerCase().includes(q))
}

// v0.295：大纲折叠只改变侧栏显示，不重排、不改 entry。
// 扁平表里“下一个 depth 更深”就是有子项；被收起的节点后面的更深项一直隐藏，
// 直到遇到同级或更浅的标题。索引始终指原 outline，筛选时用的是另一条渲染路。
export interface PdfOutlineRow {
  entry: PdfOutlineEntry
  index: number
  hasChildren: boolean
  collapsed: boolean
}

export function visiblePdfOutline(
  entries: readonly PdfOutlineEntry[],
  collapsed: ReadonlySet<number>,
): PdfOutlineRow[] {
  const rows: PdfOutlineRow[] = []
  let hiddenBelow: number | null = null
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]
    if (hiddenBelow !== null) {
      if (entry.depth > hiddenBelow) continue
      hiddenBelow = null
    }
    const hasChildren = i + 1 < entries.length && entries[i + 1].depth > entry.depth
    const isCollapsed = hasChildren && collapsed.has(i)
    rows.push({ entry, index: i, hasChildren, collapsed: isCollapsed })
    if (isCollapsed) hiddenBelow = entry.depth
  }
  return rows
}

export function togglePdfOutlineCollapsed(
  collapsed: ReadonlySet<number>,
  index: number,
): Set<number> {
  const next = new Set(collapsed)
  if (next.has(index)) next.delete(index)
  else next.add(index)
  return next
}

// v0.296：长大纲的“全折叠/全展开”只认有子项的父下标；叶子不占折叠集合。
export function outlineParentIndices(entries: readonly PdfOutlineEntry[]): number[] {
  const parents: number[] = []
  for (let i = 0; i + 1 < entries.length; i++) {
    if (entries[i + 1].depth > entries[i].depth) parents.push(i)
  }
  return parents
}

export function allPdfOutlineParentsCollapsed(
  entries: readonly PdfOutlineEntry[],
  collapsed: ReadonlySet<number>,
): boolean {
  const parents = outlineParentIndices(entries)
  return parents.length > 0 && parents.every((i) => collapsed.has(i))
}

export function toggleAllPdfOutlineCollapsed(
  entries: readonly PdfOutlineEntry[],
  collapsed: ReadonlySet<number>,
): Set<number> {
  const parents = outlineParentIndices(entries)
  if (parents.length > 0 && parents.every((i) => collapsed.has(i))) return new Set()
  return new Set(parents)
}
