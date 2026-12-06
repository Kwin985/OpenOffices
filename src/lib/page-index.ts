// v0.272：按页分组，替换「每页都把整份标注 filter 一遍」的 O(页数 × 标注数) 热路径。
//
// PDF 连续视图会把所有页占位都渲染出来；此前每个页面在 render 里各跑一次
// `annos.filter(a => a.page === n)`，2300 页 × 500 枚标注就是每帧 115 万次比较，
// 标注拖动一帧一次 render 时尤其明显。一次线性扫描建 Map，页内顺序与输入一致。

/** 按 page 分桶；没有条目的页不出现在 Map 里，调用方用共享空数组兜底。 */
export function groupByPage<T extends { page: number }>(items: readonly T[]): Map<number, T[]> {
  const out = new Map<number, T[]>()
  for (const item of items) {
    const list = out.get(item.page)
    if (list) list.push(item)
    else out.set(item.page, [item])
  }
  return out
}
