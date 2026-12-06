// v0.298：首页「最近打开」的筛选。
//
// 只过滤 store 里已有的 recents，不读盘、不改变记录顺序；文件名和完整路径都参与
// 大小写不敏感的子串匹配。空查询 + 全部类型返回原数组引用，避免无筛选时重造列表。

import type { DocKind, RecentFile } from '../store'

export type RecentFilterKind = 'all' | DocKind

export const RECENT_FILTER_KINDS: RecentFilterKind[] = ['all', 'doc', 'sheet', 'ppt', 'pdf']

export function filterRecents(
  recents: readonly RecentFile[],
  query: string,
  kind: RecentFilterKind = 'all',
): readonly RecentFile[] {
  const q = query.trim().toLowerCase()
  if (!q && kind === 'all') return recents
  return recents.filter(
    (r) => (kind === 'all' || r.kind === kind) && (!q || r.path.toLowerCase().includes(q)),
  )
}

export function recentKindCounts(
  recents: readonly RecentFile[],
): Record<RecentFilterKind, number> {
  const counts: Record<RecentFilterKind, number> = {
    all: recents.length,
    doc: 0,
    sheet: 0,
    ppt: 0,
    pdf: 0,
  }
  for (const r of recents) counts[r.kind]++
  return counts
}
