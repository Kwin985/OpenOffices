// v0.290：Impress 缩略图右键的按页换算。
//
// 工具栏的「复制页 / 删页」只认当前页；右键要落在任意一页上，所以把
// 「按下标复制 / 按下标删除 / 删后选中谁」拆成纯函数，Node 侧可直接钉。
// deck 一律不改原对象，返回新 slides 数组。

import type { Deck } from './ppt'
import { duplicateSlide } from './slide-copy'

export function duplicateSlideAt(
  deck: Deck,
  index: number,
  slideId: string,
  newShapeId: () => string,
): Deck | null {
  const source = deck.slides[index]
  if (!source) return null
  const slides = deck.slides.slice()
  slides.splice(index + 1, 0, duplicateSlide(source, slideId, newShapeId))
  return { ...deck, slides }
}

export function removeSlideAt(deck: Deck, index: number): Deck | null {
  if (deck.slides.length <= 1 || index < 0 || index >= deck.slides.length) return null
  const slides = deck.slides.slice()
  slides.splice(index, 1)
  return { ...deck, slides }
}

// 删掉 index 后，cur 应该落在哪一页：
// - 删的是当前页：优先接原位（后一页顶上来），删的是末页则退一页；
// - 删的是当前页之前：当前页左移一格；
// - 删的是当前页之后：当前页不动。
export function selectionAfterSlideRemoval(cur: number, index: number, remaining: number): number {
  if (remaining <= 0) return 0
  if (cur < 0) return 0
  if (cur < index) return Math.min(cur, remaining - 1)
  if (cur > index) return Math.min(cur - 1, remaining - 1)
  return Math.min(index, remaining - 1)
}
