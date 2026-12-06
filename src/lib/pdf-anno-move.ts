// v0.270：PDF 标注的键盘微调。
//
// 拖移适合大范围挪动，但把一枚图章/文本框对齐到表格线时，鼠标总会差一两个像素；
// 方向键给的是 PDF 点级步进。这里只做纯换算，键盘事件与 React 状态留在 PdfViewer。
//
// 坐标约定与 PdfViewer / pdf-geo 一致：单位是 PDF 点、左上原点。ArrowUp 是 y 减小，
// 与屏幕方向一致。不夹页边界——拖移同样允许略微出界，且标注历史可 Ctrl+Z 回来；
// 在这里另造一套夹边口径反而会让「拖到页边」和「按到页边」表现不同。

export interface NudgeRect {
  x: number
  y: number
  w: number
  h: number
}

export interface NudgeableAnno {
  rects: NudgeRect[]
  /** line/ink 的折线点集；其他标注没有 */
  polys?: number[][][]
}

/** 单次方向键步进（PDF 点）：100% 缩放下约 1.3px，肉眼能看见但不跳跃；Shift 十倍。 */
export const ANNO_NUDGE_STEP = 1
export const ANNO_NUDGE_STEP_BIG = 10

/** 方向键 → PDF 点位移；不是方向键时给 null，调用方据此不 preventDefault。 */
export function annoNudgeDelta(key: string, big = false): { dx: number; dy: number } | null {
  const s = big ? ANNO_NUDGE_STEP_BIG : ANNO_NUDGE_STEP
  switch (key) {
    case 'ArrowLeft': return { dx: -s, dy: 0 }
    case 'ArrowRight': return { dx: s, dy: 0 }
    case 'ArrowUp': return { dx: 0, dy: -s }
    case 'ArrowDown': return { dx: 0, dy: s }
    default: return null
  }
}

const round2 = (v: number) => Math.round(v * 100) / 100

/**
 * 平移一枚标注：矩形框与折线点一起走，其他字段（id/kind/color/data/fs/content…）原样保留。
 * 位移为 0 / 非有限值时返回**原引用**，避免把一次空按记进撤销栈。
 */
export function nudgeAnno<T extends NudgeableAnno>(a: T, dx: number, dy: number): T {
  if (!Number.isFinite(dx) || !Number.isFinite(dy) || (dx === 0 && dy === 0)) return a
  const next: NudgeableAnno = {
    ...a,
    rects: a.rects.map((r) => ({
      ...r,
      x: round2(r.x + dx),
      y: round2(r.y + dy),
    })),
  }
  if (a.polys) {
    next.polys = a.polys.map((stroke) => stroke.map(([x, y]) => [round2(x + dx), round2(y + dy)]))
  }
  return next as T
}
