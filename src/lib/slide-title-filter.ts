// v0.303：Impress 缩略图栏按页标题筛选。
//
// 只返回原 deck 的下标，不改 slides 数组：缩略图仍按原下标渲染，命中的显示、未命中的
// 用 CSS 隐藏。这样拖拽排序、右键菜单、当前页选中都继续用原页号，不会因筛选错位。
// 空查询返回全部下标；标题大小写不敏感，正则元字符按字面。

export interface SlideTitleEntry {
  title?: string
}

export function filterSlideIndices(
  slides: readonly SlideTitleEntry[],
  query: string,
): number[] {
  const q = query.trim().toLowerCase()
  const out: number[] = []
  slides.forEach((s, i) => {
    if (!q || (s.title ?? '').toLowerCase().includes(q)) out.push(i)
  })
  return out
}
