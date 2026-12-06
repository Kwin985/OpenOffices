// v0.286：Impress 形状布局的纯换算。
//
// 舞台坐标是 0~1 的归一化值。对齐只改位置、不改大小；越界形状（w/h > 页面）
// 夹回 0，避免右/下对齐算出负坐标。层叠序沿用数组序：尾 = 最上层。

export type PageAlign = 'left' | 'center' | 'right' | 'top' | 'middle' | 'bottom'

export interface ShapeBox {
  x: number
  y: number
  w: number
  h: number
}

const clamp01 = (v: number) => Math.min(1, Math.max(0, v))

/** 返回对齐后的 x/y；未参与对齐的那一轴原样带回。 */
export function alignedShapeXY(shape: ShapeBox, align: PageAlign): { x: number; y: number } {
  let { x, y } = shape
  if (align === 'left') x = 0
  else if (align === 'center') x = (1 - shape.w) / 2
  else if (align === 'right') x = 1 - shape.w
  else if (align === 'top') y = 0
  else if (align === 'middle') y = (1 - shape.h) / 2
  else if (align === 'bottom') y = 1 - shape.h
  return { x: clamp01(x), y: clamp01(y) }
}

/**
 * 把一枚形状挪到最上层（数组尾）或最下层（数组头）。
 * 已经在目标端、id 不存在、空数组/单形状都返回原数组引用——调用方据此跳过历史步。
 * 其余形状对象与相对顺序保持不变。
 */
export function moveShapeToEdge<T extends { id: string }>(
  shapes: T[],
  id: string,
  edge: 'front' | 'back',
): T[] {
  const i = shapes.findIndex((s) => s.id === id)
  if (i < 0) return shapes
  const to = edge === 'front' ? shapes.length - 1 : 0
  if (i === to) return shapes
  const next = shapes.slice()
  const [moved] = next.splice(i, 1)
  next.splice(to, 0, moved)
  return next
}
