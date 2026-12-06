// v0.304：Impress 缩略图栏的「当前页滚入视野」。
//
// 侧栏滚动位置只在当前页离开可视区时移动；完全可见返回 null，避免每按一次方向键
// 都把用户刚滚到的位置抖回去。topInset 给吸顶筛选条留高度，margin 给上下留一点余量。
// 纯函数只吃滚动几何，不碰 DOM，便于 Node 侧钉边界。

export interface ThumbScrollMetrics {
  /** 缩略图在侧栏内容坐标系里的上沿（含 scrollTop） */
  top: number
  height: number
  scrollTop: number
  viewport: number
  /** 吸顶筛选条高度：可视区上沿要跳过它 */
  topInset?: number
  /** 上下各留的余量 */
  margin?: number
}

export function thumbScrollTop(m: ThumbScrollMetrics): number | null {
  if (!(m.height > 0) || !(m.viewport > 0)) return null
  const inset = Math.max(0, m.topInset ?? 0)
  const margin = Math.max(0, m.margin ?? 0)
  const visibleTop = m.scrollTop + inset
  const visibleBottom = m.scrollTop + m.viewport
  if (m.top < visibleTop + margin) {
    return Math.max(0, m.top - inset - margin)
  }
  if (m.top + m.height > visibleBottom - margin) {
    return Math.max(0, m.top + m.height - m.viewport + margin)
  }
  return null
}
