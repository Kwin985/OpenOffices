// v0.273：演示页的单形状更新。
//
// v0.261 的 `edit` 为了让所有写入都拿到新引用，每次都会 `slides.map(s => ({ ...s }))`。
// 这对「改标题/正文」是对的，但形状拖动每帧只动当前页的一枚形状，却把整份 deck 的
// 所有 slide 都换成了新对象：memo(StaticSlide) 的缩略图全部失效，120 页的稿子拖一下
// 就是 120 枚缩略图重渲染。本文件只换「当前 slide + 该 slide 的 shapes 数组 + 命中的
// 形状」，其余 slide/形状引用原样保留；找不到目标时返回原 deck，调用方可以据此不记账。

import type { Deck, Slide, SlideShape } from './ppt'

/** 用 updater 改一页；updater 返回原 slide 引用表示「没改」，整份 deck 也不换。 */
export function patchSlideAt(deck: Deck, slideIndex: number, fn: (slide: Slide) => Slide): Deck {
  const slide = deck.slides[slideIndex]
  if (!slide) return deck
  const next = fn(slide)
  if (next === slide) return deck
  const nextSlides = deck.slides.slice()
  nextSlides[slideIndex] = next
  return { ...deck, slides: nextSlides }
}

/** 用 updater 改当前页的一枚形状；updater 返回原引用表示「没改」，整份 deck 也不换。 */
export function updateShapeAt(
  deck: Deck,
  slideIndex: number,
  id: string,
  fn: (shape: SlideShape) => SlideShape,
): Deck {
  const slide = deck.slides[slideIndex]
  if (!slide) return deck
  const shapes = slide.shapes ?? []
  const at = shapes.findIndex((s) => s.id === id)
  if (at < 0) return deck
  const nextShape = fn(shapes[at])
  if (nextShape === shapes[at]) return deck
  const nextShapes = shapes.slice()
  nextShapes[at] = nextShape
  const nextSlides = deck.slides.slice()
  nextSlides[slideIndex] = { ...slide, shapes: nextShapes }
  return { ...deck, slides: nextSlides }
}

/** 合并字段版：拖动/改色/改字都走这一条，避免各写一遍 slice + findIndex。 */
export function patchShapeAt(
  deck: Deck,
  slideIndex: number,
  id: string,
  patch: Partial<SlideShape>,
): Deck {
  return updateShapeAt(deck, slideIndex, id, (shape) => ({ ...shape, ...patch }))
}
