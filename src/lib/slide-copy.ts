// v0.282：Impress「复制页」的纯换算。
//
// 复制一页不是浅拷贝：同一份 deck 里 slide.id 与 shape.id 都要唯一，否则
// 动画目标、图表缓存、选中态会认错人。标量字段/动画设置/备注原样带走；
// shapes 逐枚换新 id、保持顺序；animOrder 复制一份（键仍按形状下标，顺序不变）。
// 嵌套的 table/chart 载荷不深拷贝——写入侧一直是「换顶层引用」，与
// cloneShapeForPaste 的既有口径一致。

import type { Slide } from './ppt'

export function duplicateSlide(
  source: Slide,
  slideId: string,
  newShapeId: () => string,
): Slide {
  return {
    ...source,
    id: slideId,
    shapes: source.shapes?.map((shape) => ({ ...shape, id: newShapeId() })),
    animOrder: source.animOrder ? [...source.animOrder] : undefined,
  }
}
