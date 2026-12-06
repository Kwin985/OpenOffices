// v0.294：关闭标签的会话栈。
//
// 只记有磁盘路径的标签：未命名文档、模板新建页没有可重开的来源，不进入栈。
// 同一路径重复关闭时把最新一次移到栈顶，避免 Ctrl+Shift+T 连续取回同一枚标签；
// 栈顶就是最近关闭的一枚，取回是标准 LIFO。

import type { DocKind } from '../store'

export interface ClosedTab {
  path: string
  title: string
  kind: DocKind
}

export const CLOSED_TAB_LIMIT = 12

export function pushClosedTab(
  stack: readonly ClosedTab[],
  entry: ClosedTab,
  limit = CLOSED_TAB_LIMIT,
): ClosedTab[] {
  if (!entry.path) return stack.slice()
  const max = Math.max(0, Math.trunc(limit))
  if (max === 0) return []
  const rest = stack.filter((t) => t.path !== entry.path)
  rest.unshift({ path: entry.path, title: entry.title, kind: entry.kind })
  return rest.slice(0, max)
}

export function popClosedTab(
  stack: readonly ClosedTab[],
): { entry: ClosedTab | null; rest: ClosedTab[] } {
  if (stack.length === 0) return { entry: null, rest: [] }
  return { entry: stack[0], rest: stack.slice(1) }
}
