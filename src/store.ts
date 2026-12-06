import { create } from 'zustand'
import { dropPdf, dropWorkbook, prefetchPdf, prefetchWorkbook } from './lib/open-prefetch'
import { popClosedTab, pushClosedTab, type ClosedTab } from './lib/closed-tabs'

export type DocKind = 'doc' | 'sheet' | 'ppt' | 'pdf'

export interface Tab {
  id: string
  kind: DocKind
  title: string
  path?: string
  /** 首页模板 id（lib/templates）：无 path 新建时由编辑器注入预置内容 */
  template?: string
  dirty: boolean
}

export interface RecentFile {
  path: string
  kind: DocKind
  openedAt: number
}

interface AppState {
  view: 'home' | 'workspace'
  tabs: Tab[]
  closedTabs: ClosedTab[]
  activeId?: string
  recents: RecentFile[]
  theme: 'light' | 'dark'
  openTab: (tab: Omit<Tab, 'id' | 'dirty'>) => void
  closeTab: (id: string) => void
  rememberClosedTab: (tab: Tab) => void
  takeClosedTab: () => ClosedTab | undefined
  setActive: (id: string) => void
  goHome: () => void
  renameTab: (id: string, title: string, path?: string) => void
  markDirty: (id: string, dirty: boolean) => void
  markRecent: (path: string, kind: DocKind) => void
  mergeRecents: (incoming: RecentFile[]) => number
  clearRecents: () => void
  toggleTheme: () => void
}

const RECENTS_KEY = 'openoffices.recents'
const THEME_KEY = 'openoffices.theme'

function loadRecents(): RecentFile[] {
  try {
    return JSON.parse(localStorage.getItem(RECENTS_KEY) ?? '[]')
  } catch {
    return []
  }
}

let seq = 0

export const useApp = create<AppState>((set, get) => ({
  view: 'home',
  tabs: [],
  closedTabs: [],
  activeId: undefined,
  recents: loadRecents(),
  theme: localStorage.getItem(THEME_KEY) === 'dark' ? 'dark' : 'light',
  openTab: (tab) => {
    const existing = get().tabs.find(
      (t) => tab.path ? t.path === tab.path : false,
    )
    if (existing) {
      set({ view: 'workspace', activeId: existing.id })
      return
    }
    // 表格与 PDF 这两头的读件在这一刻就发出去：编辑器那一块的 chunk 取与求值还要排在那之前，
    // 而读文件与编辑器实例互不依赖（lib/open-prefetch.ts 记的是这两头的实测，各自省多少也记在那里）
    if (tab.path && tab.kind === 'sheet') prefetchWorkbook(tab.path)
    if (tab.path && tab.kind === 'pdf') prefetchPdf(tab.path)
    const id = `tab-${Date.now()}-${seq++}`
    set((s) => ({
      view: 'workspace',
      tabs: [...s.tabs, { ...tab, id, dirty: false }],
      activeId: id,
    }))
  },
  closeTab: (id) =>
    set((s) => {
      const tabs = s.tabs.filter((t) => t.id !== id)
      // 关掉的是那枚还没人取的标签 ⇒ 在途的那一份也要撤掉（撤账跟着标签的格式走）
      const gone = s.tabs.find((t) => t.id === id)
      if (gone?.kind === 'sheet') dropWorkbook(gone.path)
      if (gone?.kind === 'pdf') dropPdf(gone.path)
      let activeId = s.activeId
      if (activeId === id) {
        activeId = tabs[tabs.length - 1]?.id
      }
      const view = tabs.length === 0 ? 'home' : s.view
      return { tabs, activeId, view }
    }),
  rememberClosedTab: (tab) => {
    const path = tab.path
    if (!path) return
    set((s) => ({
      closedTabs: pushClosedTab(s.closedTabs, {
        path,
        title: tab.title,
        kind: tab.kind,
      }),
    }))
  },
  takeClosedTab: () => {
    const { closedTabs } = get()
    const { entry, rest } = popClosedTab(closedTabs)
    if (!entry) return undefined
    set({ closedTabs: rest })
    return entry
  },
  setActive: (id) => set({ activeId: id }),
  goHome: () => set({ view: 'home' }),
  renameTab: (id, title, path) =>
    set((s) => ({
      tabs: s.tabs.map((t) =>
        t.id === id ? { ...t, title, path: path ?? t.path, dirty: false } : t,
      ),
    })),
  markDirty: (id, dirty) =>
    set((s) => {
      const t = s.tabs.find((x) => x.id === id)
      // Univer 每条命令都会回调 markDirty，状态没变就不触发订阅
      if (!t || t.dirty === dirty) return s
      return {
        tabs: s.tabs.map((x) => (x.id === id ? { ...x, dirty } : x)),
      }
    }),
  markRecent: (path, kind) =>
    set((s) => {
      const recents = [
        { path, kind, openedAt: Date.now() },
        ...s.recents.filter((r) => r.path !== path),
      ].slice(0, 30)
      localStorage.setItem(RECENTS_KEY, JSON.stringify(recents))
      return { recents }
    }),
  mergeRecents: (incoming) => {
    const { recents } = get()
    const known = new Set(recents.map((r) => r.path))
    const added = incoming.filter((r) => !known.has(r.path)).length
    const byPath = new Map<string, RecentFile>()
    for (const r of [...recents, ...incoming]) {
      const prev = byPath.get(r.path)
      if (!prev || r.openedAt > prev.openedAt) byPath.set(r.path, r)
    }
    const merged = [...byPath.values()]
      .sort((a, b) => b.openedAt - a.openedAt)
      .slice(0, 30)
    localStorage.setItem(RECENTS_KEY, JSON.stringify(merged))
    set({ recents: merged })
    return added
  },
  clearRecents: () => {
    localStorage.removeItem(RECENTS_KEY)
    set({ recents: [] })
  },
  toggleTheme: () =>
    set((s) => {
      const theme = s.theme === 'dark' ? 'light' : 'dark'
      localStorage.setItem(THEME_KEY, theme)
      return { theme }
    }),
}))
