// v0.291：全局标签循环的纯换算。
//
// Ctrl+Tab / Ctrl+Shift+Tab 要在任意编辑器里都能用，所以只认标签 id 的顺序，
// 不碰编辑器内部焦点。activeId 可能已经不在 tabs 里（刚关掉当前标签的那一瞬），
// 这时正向落到第一枚、反向落到最后一枚，避免出现“按了没反应”。

export interface CycleTab {
  id: string
}

export function nextTabId(
  tabs: readonly CycleTab[],
  activeId: string | null | undefined,
  dir: 1 | -1,
): string | null {
  if (tabs.length === 0) return null
  const at = activeId == null ? -1 : tabs.findIndex((t) => t.id === activeId)
  if (at < 0) return dir === 1 ? tabs[0].id : tabs[tabs.length - 1].id
  return tabs[(at + dir + tabs.length) % tabs.length].id
}

// v0.292：标签右键「关闭右侧」只算目标 id，不在纯函数里发关闭请求。
// keepId 不在 tabs 里时返回空数组；最后一枚右侧没有标签也返回空数组。
export function tabsToCloseRight(
  tabs: readonly CycleTab[],
  keepId: string,
): string[] {
  const at = tabs.findIndex((t) => t.id === keepId)
  if (at < 0) return []
  return tabs.slice(at + 1).map((t) => t.id)
}
