// PDF 翻页键的滚动目标（v0.265，纯函数）。
//
// PDF 是连续多页视图，PageDown 不能直接跳「下一页」——放大到 200% 时一页比视口高，
// 跳页会把当前页下半截直接跳过。这里按阅读器的口径：PageDown/PageUp 滚一屏的
// 90%，Home/End 到文档顶/底（即首/末页）。`.pdf-scroll` 是嵌套滚动容器，焦点不在
// 它身上时浏览器默认的 PageDown 并不会滚它，所以需要组件侧显式接管。
//
// v0.275：连续视图滚动时定位「当前页」也收口到这里——页顶按 DOM 顺序单调递增，
// 二分找最后一个页顶不高于视口顶的页，避免从第 1 页逐页 getBoundingClientRect。
//
// v0.277：缩放后重绘可见页也要收口——每页的 top/bottom 都随页序单调，
// 二分找首枚 bottom 进入视口、末枚 top 仍在视口内的页，只给这一段发 free/render。
//
// 返回 null 表示「这一下不滚」（已到顶/底、不是翻页键、尺寸非法），
// 调用方据此不 preventDefault，边界上仍可让浏览器处理。

/** 一屏滚多少：留 10% 重叠，读长页时不会漏掉上一屏的最后几行 */
export const PAGE_SCROLL_RATIO = 0.9

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v))

export function pageScrollTarget(
  key: string,
  top: number,
  viewport: number,
  total: number,
): number | null {
  if (!Number.isFinite(top) || !Number.isFinite(viewport) || !Number.isFinite(total)) return null
  if (viewport <= 0 || total <= 0) return null
  const maxTop = Math.max(0, total - viewport)
  const cur = clamp(top, 0, maxTop)
  let target: number
  switch (key) {
    case 'PageDown': target = cur + viewport * PAGE_SCROLL_RATIO; break
    case 'PageUp': target = cur - viewport * PAGE_SCROLL_RATIO; break
    case 'Home': target = 0; break
    case 'End': target = maxTop; break
    default: return null
  }
  const next = Math.round(clamp(target, 0, maxTop))
  // 差不到 1px 就当没动：避免在两端反复 preventDefault 把浏览器滚动锁死
  return Math.abs(next - cur) < 1 ? null : next
}

/**
 * 连续视图里「视口顶落在哪一页」：`topAt(i)` 给出第 i 页（0-based）的页顶，
 * 返回 1-based 页号。页顶必须按页序单调不减，调用方用 DOM 顺序即可保证。
 *
 * 旧写法从第 1 页逐页量到当前页，滚到 1800 页时每个滚动帧要量 1800 次；
 * 这里二分，2300 页只需约 12 次。视口顶在第一页之前（含空文档）按第 1 页算，
 * 与旧行为的 `let cur = 1` 一致。
 */
export function pageAtViewportTop(
  count: number,
  topAt: (index: number) => number,
  viewportTop: number,
): number {
  if (!Number.isFinite(count) || count < 1 || !Number.isFinite(viewportTop)) return 1
  const n = Math.floor(count)
  // 视口还在第一页上边距里：量一次页顶就知道，别为一枚必然的 1 走完整二分。
  const firstTop = topAt(0)
  if (!Number.isFinite(firstTop) || firstTop > viewportTop) return 1
  let lo = 0
  let hi = n - 1
  let ans = 0
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    const top = topAt(mid)
    if (Number.isFinite(top) && top <= viewportTop) {
      ans = mid
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  return ans + 1
}

export interface PageBounds {
  top: number
  bottom: number
}

/**
 * 视口内（含 `margin` 预渲染余量）的页下标区间，0-based、闭区间。
 * `boundsAt(i)` 必须按页序给出单调不减的 top/bottom；无可见页返回 null。
 *
 * 旧写法把全部页 `filter` 一遍，2300 页每次缩放读 2300 次矩形；
 * 这里首尾各二分一次，只读对数级页矩形，调用方再从 first 走到 last。
 */
export function visiblePageRange(
  count: number,
  boundsAt: (index: number) => PageBounds,
  viewportTop: number,
  viewportBottom: number,
  margin = 0,
): { first: number; last: number } | null {
  if (!Number.isFinite(count) || count < 1) return null
  if (!Number.isFinite(viewportTop) || !Number.isFinite(viewportBottom)) return null
  if (!(viewportBottom > viewportTop)) return null
  const n = Math.floor(count)
  const pad = Number.isFinite(margin) ? Math.max(0, margin) : 0
  const topEdge = viewportTop - pad
  const bottomEdge = viewportBottom + pad

  // 首枚 bottom 越过视口上沿（含余量）的页
  let lo = 0
  let hi = n - 1
  let first = n
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    const b = boundsAt(mid)
    if (Number.isFinite(b?.bottom) && b.bottom > topEdge) {
      first = mid
      hi = mid - 1
    } else {
      lo = mid + 1
    }
  }
  if (first >= n) return null

  // 从 first 起，末枚 top 仍在视口下沿（含余量）内的页
  lo = first
  hi = n - 1
  let last = -1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    const b = boundsAt(mid)
    if (Number.isFinite(b?.top) && b.top < bottomEdge) {
      last = mid
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  if (last < first) return null
  return { first, last }
}
