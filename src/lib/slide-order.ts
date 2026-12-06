// v0.284：Impress 缩略图拖动排序的纯换算。
//
// 只搬位置、不复制页：slide 对象引用原样保留，动画/形状/备注都跟着页走。
// `to` 是“移除后要落到的下标”（与现有上移/下移的语义一致），越界/原地返回
// 原 deck 引用，调用方的历史 effect 会因此跳过、不制造空步。

import type { Deck } from './ppt'

export function moveSlideTo(deck: Deck, from: number, to: number): Deck {
  const n = deck.slides.length
  if (from === to || from < 0 || to < 0 || from >= n || to >= n) return deck
  const slides = [...deck.slides]
  const [moved] = slides.splice(from, 1)
  slides.splice(to, 0, moved)
  return { ...deck, slides }
}
