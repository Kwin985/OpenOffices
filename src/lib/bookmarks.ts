// v0.287：Writer 书签的纯换算与全文清单。
//
// docx/odt 的书签在 PM 里是 text 上的 bookmark mark：name 存 "书签名;源件 w:id"
// （源 id 可为空；v0.186 的往返口径）。书签可能跨段，mark 在块边界会被拆成多枚
// 同名 span，所以清单按名字合并，但保留每一段 range 供跳转/删除。
//
// _Toc/_Ref/_GoBack 是 Word 自己的内部书签（目录、题注、光标），不列进用户面板。

import type { Node as PMNode } from '@tiptap/pm/model'

export interface BookmarkRange {
  from: number
  to: number
}

export interface BookmarkEntry {
  name: string
  /** 源件 w:id；新建书签也由 nextBookmarkId 分配一个唯一值 */
  id?: string
  from: number
  to: number
  text: string
  point: boolean
  ranges: BookmarkRange[]
}

/** name 载荷按最后一个分号拆：书签名里万一有分号也不会被截断。 */
export function bookmarkParts(raw: string): { name: string; id?: string } {
  const cut = raw.lastIndexOf(';')
  const name = (cut >= 0 ? raw.slice(0, cut) : raw).trim()
  const id = cut >= 0 ? raw.slice(cut + 1).trim() : ''
  return id ? { name, id } : { name }
}

export function bookmarkNameOf(raw: string): string {
  return bookmarkParts(raw).name
}

/**
 * 新建书签的命名闸：Word 的 w:name 没有空格/分号这类分隔符的位置，最长 40 字符，
 * 首字符取字母、汉字或下划线。导入的旧书签不经过这里，只约束用户新建。
 */
export function bookmarkNameError(name: string): string | null {
  if (!name) return '先输入书签名'
  if (name.includes(';')) return '书签名不能包含分号（分号留给 docx 的源 id 载荷）'
  if (name.length > 40) return '书签名最多 40 个字符'
  if (isInternalBookmark(name)) return '书签名不能使用 _Toc/_Ref/_GoBack 前缀（Word 内部书签）'
  if (!/^[\p{L}_][\p{L}\p{N}_]{0,39}$/u.test(name)) {
    return '书签名要以字母、汉字或下划线开头，只含字母/汉字/数字/下划线'
  }
  return null
}

export function isInternalBookmark(name: string): boolean {
  return /^_(Toc|Ref|GoBack)/.test(name)
}

export function bookmarksOf(doc: PMNode): BookmarkEntry[] {
  const out = new Map<string, BookmarkEntry>()
  doc.descendants((node, pos) => {
    if (!node.isText) return
    const mark = node.marks.find((m) => m.type.name === 'bookmark')
    const raw = mark?.attrs?.name
    if (typeof raw !== 'string' || !raw) return
    const { name, id } = bookmarkParts(raw)
    if (!name || isInternalBookmark(name)) return
    const from = pos
    const to = pos + node.nodeSize
    const text = (node.text ?? '').replace(/\u200b/g, '')
    const point = mark?.attrs?.point === true
    const hit = out.get(name)
    if (!hit) {
      out.set(name, { name, id, from, to, text, point, ranges: [{ from, to }] })
      return
    }
    const last = hit.ranges[hit.ranges.length - 1]
    if (last && last.to === from) last.to = to
    else hit.ranges.push({ from, to })
    hit.to = to
    hit.text += text
    hit.point = hit.point || point
    if (!hit.id && id) hit.id = id
  })
  return [...out.values()]
}

// v0.297：书签页筛选。名称与摘录都参与匹配；空查询/纯空白返回原数组引用，
// 查询 trim + toLowerCase 后做子串匹配，正则元字符按字面。
export function filterBookmarks(
  entries: readonly BookmarkEntry[],
  query: string,
): readonly BookmarkEntry[] {
  const q = query.trim().toLowerCase()
  if (!q) return entries
  return entries.filter(
    (b) => b.name.toLowerCase().includes(q) || b.text.toLowerCase().includes(q),
  )
}

/**
 * 新建书签要一枚唯一 w:id：扫全文所有 bookmark（含 _Toc 这类内部书签）取数字最大值 +1。
 * 不按书签数量分配，避免与源件已有的 id 撞号。ODT 导入的书签没有数字 id，docx 库会给它们
 * 恒写 1，因此只要全文出现过书签，新号至少从 2 起；没有书签时从 1 起。
 */
export function nextBookmarkId(doc: PMNode): string {
  let max = 0
  let seen = false
  doc.descendants((node) => {
    if (!node.isText) return
    const raw = node.marks.find((m) => m.type.name === 'bookmark')?.attrs?.name
    if (typeof raw !== 'string' || !raw) return
    seen = true
    const { id } = bookmarkParts(raw)
    if (!id || !/^\d+$/.test(id)) return
    const n = Number(id)
    if (Number.isSafeInteger(n) && n > max) max = n
  })
  return String(Math.max(max, seen ? 1 : 0) + 1)
}
