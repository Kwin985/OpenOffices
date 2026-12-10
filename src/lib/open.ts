import { confirm } from '@tauri-apps/plugin-dialog'
import { useApp } from '../store'
import { baseName, kindOfPath } from './path'
import { prefetchEditor } from './prewarm'

export function openPath(path: string): boolean {
  const kind = kindOfPath(path)
  if (!kind) return false
  // 所有文件入口（打开文件、拖拽、Ctrl+O、文件关联、启动 argv）共用这一拍：
  // 先把对应编辑器 chunk 取起来，再挂标签。prefetchEditor 与挂载点共享模块 promise。
  prefetchEditor(kind)
  const { markRecent, openTab } = useApp.getState()
  markRecent(path, kind)
  openTab({ kind, title: baseName(path), path })
  return true
}

// v0.294：取回最近关闭的一枚文件标签。只恢复有 path 的标签；未命名页没有路径，
// 关闭时不会进栈。路径失效或扩展名不再支持时 openPath 返回 false，栈顶已被消费。
export function reopenClosedTab(): boolean {
  const entry = useApp.getState().takeClosedTab()
  if (!entry) return false
  return openPath(entry.path)
}

export async function requestCloseTab(id: string): Promise<void> {
  const { tabs, closeTab, rememberClosedTab } = useApp.getState()
  const tab = tabs.find((t) => t.id === id)
  if (!tab) return
  if (tab.dirty) {
    const ok = await confirm(`「${tab.title}」尚未保存，关闭前会丢失改动。确定关闭吗？`, {
      title: '关闭标签',
      kind: 'warning',
    })
    if (!ok) return
  }
  rememberClosedTab(tab)
  closeTab(id)
}
