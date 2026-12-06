// v0.305：Impress 缩略图筛选扩展到页内文字。
//
// v0.303 只搜页标题；实际很多页标题为空，真正记得的是正文/备注/形状里的那句。
// 这里复用 ppt-find.ts 的 pptSlots（用户可见文本槽），但不走 pptFind 的命中分页：
// 侧栏只需要“哪几页命中”，每页命中一次就够。排除演示标题与形状名/替代文本，
// 不改 Deck、不改页序；空查询返回全部下标。

import { pptSlots, type PptField } from './ppt-find'
import type { Deck } from './ppt'

const SEARCH_FIELDS = new Set<PptField>([
  'title',
  'body',
  'notes',
  'shapeText',
  'tableCell',
  'chartTitle',
  'chartCat',
  'chartSeries',
])

export function filterSlideIndicesByText(deck: Deck, query: string): number[] {
  const q = query.trim().toLowerCase()
  if (!q) return deck.slides.map((_, i) => i)
  const hits = new Set<number>()
  for (const slot of pptSlots(deck)) {
    if (slot.slideIdx < 0 || !SEARCH_FIELDS.has(slot.field)) continue
    if (slot.text.toLowerCase().includes(q)) hits.add(slot.slideIdx)
  }
  return [...hits].sort((a, b) => a - b)
}
