import { lazy, Suspense, useMemo, useState } from 'react'
import { useApp, type DocKind } from '../store'
import { openPath } from '../lib/open'
import { loadFs } from '../lib/fs-load'
import { prefetchEditor } from '../lib/prewarm'
import { filterRecents, recentKindCounts, RECENT_FILTER_KINDS, type RecentFilterKind } from '../lib/recents'
import { TEMPLATES } from '../lib/templates-meta'

// 更新面板连同版本号、updater 插件一起延后到首屏之后：Home 只留同尺寸占位。
const HomeUpdate = lazy(() => import('./HomeUpdate'))
// 加密同步（WebCrypto + .oosync 读写）同样不压进入口，首屏只留同步行占位。
const HomeSync = lazy(() => import('./HomeSync'))

const KIND_META: Record<DocKind, { label: string; icon: string; cls: string; desc: string; sample: string }> = {
  doc: { label: '文档', icon: '文', cls: 'kind-doc', desc: '富文本写作 · docx 导入导出', sample: '未命名文档' },
  sheet: { label: '表格', icon: '表', cls: 'kind-sheet', desc: '类 Excel 编辑 · xlsx 读写', sample: '未命名表格' },
  ppt: { label: '演示', icon: '演', cls: 'kind-ppt', desc: '幻灯片编辑 · pptx 导入导出', sample: '未命名演示' },
  pdf: { label: 'PDF', icon: 'P', cls: 'kind-pdf', desc: 'PDF 查看 · pdf.js 渲染', sample: '' },
}

// pdf 只读不可新建，不进首页卡片
const CREATABLE_KINDS = (Object.keys(KIND_META) as DocKind[]).filter((k) => k !== 'pdf')

// 鼠标悬停、键盘聚焦或按下入口时开始取该编辑器的 chunk；点击仍走同一条缓存 promise。
// 首页默认只预取外壳；Writer / 表格 / 演示 / PDF 都由这里的意图触发。
// 悬停留 140ms 确认：从上排「新建文档」滑到「新建演示」会路过「新建表格」，
// 不能因为擦过按钮就把 Univer 拉起来；pointerdown 是真正按下，立即取。
let intentTimer: number | undefined
const warmIntent = (kind: DocKind) => ({
  onPointerEnter: () => {
    if (intentTimer) window.clearTimeout(intentTimer)
    intentTimer = window.setTimeout(() => {
      intentTimer = undefined
      prefetchEditor(kind)
    }, 140)
  },
  onPointerLeave: () => {
    if (!intentTimer) return
    window.clearTimeout(intentTimer)
    intentTimer = undefined
  },
  onPointerDown: () => prefetchEditor(kind),
  onFocus: () => prefetchEditor(kind),
})

function timeAgo(ts: number): string {
  const diff = Date.now() - ts
  const min = Math.floor(diff / 60000)
  if (min < 1) return '刚刚'
  if (min < 60) return `${min} 分钟前`
  const h = Math.floor(min / 60)
  if (h < 24) return `${h} 小时前`
  const d = Math.floor(h / 24)
  if (d < 30) return `${d} 天前`
  return new Date(ts).toLocaleDateString('zh-CN')
}

export default function Home() {
  const openTab = useApp((s) => s.openTab)
  const recents = useApp((s) => s.recents)
  const markRecent = useApp((s) => s.markRecent)
  const clearRecents = useApp((s) => s.clearRecents)
  const [recentQuery, setRecentQuery] = useState('')
  const [recentKind, setRecentKind] = useState<RecentFilterKind>('all')

  const createNew = (kind: DocKind) => {
    prefetchEditor(kind)
    openTab({ kind, title: KIND_META[kind].sample })
  }

  const openFile = async () => {
    const { pickOpenFile } = await loadFs()
    const path = await pickOpenFile()
    if (path) openPath(path)
  }

  const openRecent = (path: string, kind: DocKind) => {
    // v0.332：最近记录也可能是 PDF；点击即开始取对应 chunk，不再等 openTab 里那一拍。
    prefetchEditor(kind)
    markRecent(path, kind)
    openTab({ kind, title: path.split(/[\\/]/).pop() ?? path, path })
  }

  const shownRecents = useMemo(
    () => filterRecents(recents, recentQuery, recentKind),
    [recents, recentQuery, recentKind],
  )
  const recentCounts = useMemo(() => recentKindCounts(recents), [recents])
  const recentFiltering = recentQuery.trim().length > 0 || recentKind !== 'all'
  const resetRecentFilters = () => {
    setRecentQuery('')
    setRecentKind('all')
  }
  const clearAllRecents = () => {
    clearRecents()
    resetRecentFilters()
  }

  return (
    <div className="home">
      <div className="home-hero">
        <div className="home-logo">O</div>
        <div>
          <h1>OpenOffices</h1>
          <p>开源驱动的本地办公套件 · 数据不出本机</p>
          <Suspense fallback={<div className="home-update"><span className="update-version">版本 …</span></div>}>
            <HomeUpdate />
          </Suspense>
        </div>
      </div>

      <div className="home-actions">
        <button className="action-btn primary" onClick={openFile}>打开文件</button>
        <button className="action-btn" onClick={() => createNew('doc')} {...warmIntent('doc')}>新建文档</button>
        <button className="action-btn" onClick={() => createNew('sheet')} {...warmIntent('sheet')}>新建表格</button>
        <button className="action-btn" onClick={() => createNew('ppt')} {...warmIntent('ppt')}>新建演示</button>
      </div>

      <div className="home-cards">
        {CREATABLE_KINDS.map((kind) => {
          const meta = KIND_META[kind]
          return (
            <div key={kind} className={`home-card ${meta.cls}`}>
              <div className="card-icon">{meta.icon}</div>
              <div className="card-body">
                <h3>{meta.label}</h3>
                <p>{meta.desc}</p>
              </div>
              <button className="card-new" onClick={() => createNew(kind)} {...warmIntent(kind)}>新建</button>
            </div>
          )
        })}
      </div>

      <div className="home-templates">
        <h3>从模板新建</h3>
        <div className="tpl-grid">
          {TEMPLATES.map((t) => {
            const meta = KIND_META[t.kind]
            return (
              <button key={t.id} className="tpl-card" onClick={() => openTab({ kind: t.kind, title: t.name, template: t.id })} {...warmIntent(t.kind)}>
                <span className={`tpl-icon ${meta.cls}`}>{meta.icon}</span>
                <span className="tpl-info">
                  <span className="tpl-name">{t.name}</span>
                  <span className="tpl-desc">{t.desc}</span>
                </span>
              </button>
            )
          })}
        </div>
      </div>

      <div className="home-recents">
        <div className="recents-header">
          <h3>最近打开</h3>
          {recentFiltering && (
            <span className="recents-count">命中 {shownRecents.length}/{recents.length}</span>
          )}
          {recents.length > 0 && (
            <button className="link-btn" onClick={clearAllRecents}>清空记录</button>
          )}
        </div>
        <Suspense fallback={<div className="recents-sync" />}>
          <HomeSync />
        </Suspense>
        {recents.length > 0 && (
          <div className="recents-filter">
            <input
              className="tb-input"
              value={recentQuery}
              onChange={(e) => setRecentQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  e.preventDefault()
                  e.stopPropagation()
                  setRecentQuery('')
                }
              }}
              placeholder="筛选文件名或路径"
              aria-label="筛选最近文件"
              title="按文件名或完整路径筛选；Esc 清空，不删除记录"
            />
            <select
              className="tb-select"
              value={recentKind}
              aria-label="按文件类型筛选"
              onChange={(e) => setRecentKind(e.target.value as RecentFilterKind)}
            >
              {RECENT_FILTER_KINDS.map((k) => (
                <option key={k} value={k}>
                  {k === 'all' ? '全部' : KIND_META[k].label} ({recentCounts[k]})
                </option>
              ))}
            </select>
            {recentFiltering && (
              <button className="link-btn" onClick={resetRecentFilters}>重置</button>
            )}
          </div>
        )}
        {recents.length === 0 ? (
          <p className="recents-empty">暂无记录，打开或新建文件后会显示在这里</p>
        ) : shownRecents.length === 0 ? (
          <p className="recents-empty">没有匹配的最近记录，试试清空筛选。</p>
        ) : (
          <ul className="recents-list">
            {shownRecents.map((r) => (
              <li
                key={r.path}
                className="recent-item"
                onClick={() => openRecent(r.path, r.kind)}
                {...warmIntent(r.kind)}
              >
                <span className={`recent-icon ${KIND_META[r.kind].cls}`}>{KIND_META[r.kind].icon}</span>
                <div className="recent-meta">
                  <span className="recent-name">{r.path.split(/[\\/]/).pop()}</span>
                  <span className="recent-path">{r.path}</span>
                </div>
                <span className="recent-time">{timeAgo(r.openedAt)}</span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  )
}
