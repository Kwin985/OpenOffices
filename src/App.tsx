import { Suspense, lazy, useEffect, useState, type ComponentType } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { getCurrentWebview } from '@tauri-apps/api/webview'
import { getCurrentWindow } from '@tauri-apps/api/window'
import { message, confirm } from '@tauri-apps/plugin-dialog'
import { useApp } from './store'
import Home from './components/Home'
import { loadFs } from './lib/fs-load'
import { openPath, reopenClosedTab, requestCloseTab } from './lib/open'
import { startEditorPrewarm, prefetchEditor } from './lib/prewarm'
import { saveTab } from './lib/registry'
import { loadWorkspace, peekWorkspace } from './lib/editors'

const Presenter = lazy(() => import('./components/Presenter'))

const IS_PRESENTER =
  typeof window !== 'undefined' &&
  new URLSearchParams(window.location.search).get('view') === 'presenter'

function cycleTab(dir: 1 | -1) {
  const { tabs, activeId, setActive } = useApp.getState()
  if (tabs.length < 2 || !activeId) return
  const i = tabs.findIndex((t) => t.id === activeId)
  const next = (i + dir + tabs.length) % tabs.length
  setActive(tabs[next].id)
}

// 工作区自己解析组件，不走 React.lazy + Suspense（原因见 lib/editors 的注释：那条边界的
// 兜底可见性节流在冷开首屏固定吃掉约 270ms）。空闲预热通常已经把组件备好在表里，
// 于是「切到工作区」那一次渲染就直接挂上真组件；没备好的罕见路径才多等一次。
function WorkspaceSlot() {
  const [W, setW] = useState<ComponentType | null>(() => peekWorkspace())
  useEffect(() => {
    if (W) return
    let alive = true
    loadWorkspace().then((c) => {
      if (alive) setW(() => c) // 组件本身是函数，包一层才不被当成 updater
    })
    return () => {
      alive = false
    }
  }, [W])
  if (!W) return <div className="editor-loading">正在加载工作区…</div>
  return <W />
}

export default function App() {
  if (!IS_PRESENTER) return <MainApp />
  return (
    <Suspense fallback={<div className="editor-loading">正在加载演讲者视图…</div>}>
      <Presenter />
    </Suspense>
  )
}

function MainApp() {
  const view = useApp((s) => s.view)
  const theme = useApp((s) => s.theme)
  const goHome = useApp((s) => s.goHome)
  const tabCount = useApp((s) => s.tabs.length)
  const toggleTheme = useApp((s) => s.toggleTheme)

  useEffect(() => {
    document.documentElement.dataset.theme = theme
  }, [theme])

  // 首页就是免费的空闲窗口：在这里预热各编辑器 chunk（挂在 Workspace 里等不到首屏用户）
  useEffect(() => {
    startEditorPrewarm()
  }, [])

  if (import.meta.env.DEV) {
    const w = window as unknown as Record<string, unknown>
    // 冒烟钩子：按路径开标签 + 读标签页状态（不改动任何生产行为）
    w.__oofOpenPath = (p: string) => openPath(p)
    w.__oofTabs = () => useApp.getState().tabs
    const titles = { doc: '冒烟文档', sheet: '冒烟表格', ppt: '冒烟演示', pdf: '冒烟 PDF' }
    w.__oofOpenTab = (kind: 'doc' | 'sheet' | 'ppt' | 'pdf') =>
      useApp.getState().openTab({ kind, title: titles[kind] })
    w.__oofCloseTab = (id: string) => useApp.getState().closeTab(id)
    // 冒烟钩子：原样发起一次命令调用，把失败时用户会看到的那串话交回来
    w.__oofFail = (cmd: string, args?: Record<string, unknown>) =>
      invoke<string>(cmd, args ?? {}).then(
        (v) => ({ ok: true, text: JSON.stringify(v)?.slice(0, 120) ?? '' }),
        (e: unknown) => ({ ok: false, text: String(e) }),
      )
  }

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey)) return
      const { activeId, view: v, openTab } = useApp.getState()
      const k = e.key.toLowerCase()
      if (k === 's' && v === 'workspace' && activeId) {
        e.preventDefault()
        saveTab(activeId, e.shiftKey)
      } else if (k === 'o') {
        e.preventDefault()
        void (async () => {
          const { pickOpenFile } = await loadFs()
          const p = await pickOpenFile()
          if (p) openPath(p)
        })()
      } else if (k === 'w' && activeId) {
        e.preventDefault()
        void requestCloseTab(activeId)
      } else if (k === 't' && e.shiftKey && !e.altKey && !e.defaultPrevented) {
        // v0.294：Ctrl+Shift+T 取回最近关闭的文件标签。没有标签的首页也挂在这里，
        // 所以关掉最后一枚后仍能恢复；Alt 组合和已被编辑器处理的按键不抢。
        e.preventDefault()
        if (!e.repeat) reopenClosedTab()
      } else if (k === 'n') {
        e.preventDefault()
        prefetchEditor('doc')
        openTab({ kind: 'doc', title: '未命名文档' })
      } else if (k === 'tab') {
        e.preventDefault()
        cycleTab(e.shiftKey ? -1 : 1)
      } else if (e.key === 'PageDown') {
        e.preventDefault()
        cycleTab(1)
      } else if (e.key === 'PageUp') {
        e.preventDefault()
        cycleTab(-1)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  useEffect(() => {
    let unlisten: (() => void) | undefined
    let disposed = false
    void getCurrentWebview()
      .onDragDropEvent((ev) => {
        if (ev.payload.type === 'drop') {
          for (const p of ev.payload.paths) {
            if (!openPath(p)) void message(`暂不支持直接打开：${p}`, { title: '拖拽打开' })
          }
        }
      })
      .then((fn) => {
        if (disposed) fn()
        else unlisten = fn
      })
    return () => {
      disposed = true
      unlisten?.()
    }
  }, [])

  // 文件关联：启动 argv 里的路径一次性取走；后续双击由单实例插件转发过来
  useEffect(() => {
    void invoke<string[]>('take_startup_files')
      .then((paths) => {
        for (const p of paths) openPath(p)
      })
      .catch(() => {})
    let unlisten: (() => void) | undefined
    let disposed = false
    void listen<string[]>('oof://open-paths', (ev) => {
      for (const p of ev.payload) openPath(p)
    }).then((fn) => {
      if (disposed) fn()
      else unlisten = fn
    })
    return () => {
      disposed = true
      unlisten?.()
    }
  }, [])

  useEffect(() => {
    let unlisten: (() => void) | undefined
    let disposed = false
    void getCurrentWindow()
      .onCloseRequested(async (ev) => {
        // 确认框是异步的，必须同步拦下关闭，用户同意后再自行 destroy
        // （Tauri 侧确认不拦后走的就是 destroy，capabilities 须给 core:window:allow-destroy）
        ev.preventDefault()
        const { tabs } = useApp.getState()
        const ok = !tabs.some((t) => t.dirty)
          ? true
          : await confirm('存在未保存的文件，退出将丢失改动。确定退出吗？', {
              title: '退出 OpenOffices',
              kind: 'warning',
            })
        if (ok) await getCurrentWindow().destroy()
      })
      .then((fn) => {
        if (disposed) fn()
        else unlisten = fn
      })
    return () => {
      disposed = true
      unlisten?.()
    }
  }, [])

  return (
    <div className="app">
      <header className="topbar">
        <div className="topbar-brand" onClick={goHome}>
          <span className="brand-badge">O</span>
          <span className="brand-name">OpenOffices</span>
        </div>
        <nav className="topbar-nav">
          <button className={`nav-btn${view === 'home' ? ' nav-active' : ''}`} onClick={goHome}>
            首页
          </button>
          {tabCount > 0 && (
            <button className={`nav-btn${view === 'workspace' ? ' nav-active' : ''}`} onClick={() => useApp.setState({ view: 'workspace' })}>
              工作区 · {tabCount}
            </button>
          )}
        </nav>
        <span className="topbar-hint">
          Ctrl+O 打开 · Ctrl+S 保存 · Ctrl+N 新建 · Ctrl+W 关闭标签
        </span>
        <button className="nav-btn theme-btn" onClick={toggleTheme} title="切换深色/浅色主题">
          {theme === 'dark' ? '☀ 浅色' : '🌙 深色'}
        </button>
      </header>
      <main className="main">
        {view === 'home' ? <Home /> : <WorkspaceSlot />}
      </main>
    </div>
  )
}
