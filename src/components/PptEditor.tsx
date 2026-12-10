import { memo, useEffect, useMemo, useReducer, useRef, useState, type CSSProperties } from 'react'
import { createRoot } from 'react-dom/client'
import { message } from '@tauri-apps/plugin-dialog'
import { emit, listen } from '@tauri-apps/api/event'
import { WebviewWindow } from '@tauri-apps/api/webviewWindow'
import type { Tab } from '../store'
import { useApp } from '../store'
import './PptEditor.css'
import './PrintOverlay.css'
import { readBytes, readText, writeBytes, writeText, pickSaveFile } from '../lib/fs'
import { baseName } from '../lib/path'
import {
  emptyDeck,
  bodyLines,
  newId,
  newSlide,
  parseDeck,
  revealAt,
  revealItemKey,
  revealItemShape,
  revealOrder,
  revealSteps,
  serializeDeck,
  themeOf,
  withMaster,
  stageColors,
  writeAnimOrder,
  LAYOUT_NAMES,
  TRANSITION_NAMES,
  BULLET_ANIM_NAMES,
  ANIM_DIR_NAMES,
  BULLET_EXIT_NAMES,
  THEMES,
  type AnimDir,
  type BulletAnim,
  type BulletExit,
  type Deck,
  type MasterRect,
  type MasterStyle,
  type RevealItem,
  type Slide,
  type SlideChartType,
  type SlideLayout,
  type SlideShape,
  type SlideTableData,
  type SlideTransition,
  newTableShape,
  newChartShape,
  resizeTable,
  setTableSpan,
  tableDims,
  SLIDE_CHART_NAMES,
  pickSlideAnim,
  applySlideAnim,
  slideAnimSummary,
  type SlideAnimFields,
} from '../lib/ppt'

import { chartToCsv, dropSlideChart, parseChartCsv, useSlideChartPng } from '../lib/slide-chart'
import { exportPdfWithOverlay } from '../lib/pdfprint'
import { registerSaver, runExclusive } from '../lib/registry'
import { failDialog, failStatus, statusText, statusTip } from '../lib/fail-msg'
import { saveDoneTimer } from '../lib/save-status'
import { autoDelayMs, autoFailStatus, autoOkTip, createAutoSaveLedger, onFocusBack, staleFailureClaim } from '../lib/auto-save'
import type { FailureClaim } from '../lib/auto-save'
import { pptTemplate } from '../lib/ppt-templates'
import { ZOOM_STEPS, clampZoom, fitZoom, nearestZoomStep, stageZoomStyle, zoomByWheel, zoomPct, zoomStep, type FitMode } from '../lib/view-zoom'
import { PPT_FIND_CAP, pptFind, pptMatchLabel, pptReplaceAll, pptReplaceAt } from '../lib/ppt-find'
import { pptContextItems, pptSlideContextItems, clampMenuPos, type CtxItem } from '../lib/context-menu'
import { createUndoStack, type UndoStack } from '../lib/history'
import { RECT_KEY, dragRect, moveRect, nudgeDelta, rectFor, rectStyle, type DragMode, type PlaceholderKind } from '../lib/master-rect'
import { cloneShapeForPaste } from '../lib/shape-clip'
import { alignedShapeXY, moveShapeToEdge, type PageAlign } from '../lib/shape-layout'
import { duplicateSlide } from '../lib/slide-copy'
import { moveSlideTo } from '../lib/slide-order'
import {
  duplicateSlideAt as buildSlideCopy,
  removeSlideAt as buildSlideRemoval,
  selectionAfterSlideRemoval,
} from '../lib/slide-index'
import { filterSlideIndicesByText } from '../lib/slide-text-filter'
import { thumbScrollTop } from '../lib/thumb-scroll'
import { createFrameGate, type FrameGate } from '../lib/frame-gate'
import { patchShapeAt, patchSlideAt, updateShapeAt } from '../lib/slide-patch'
import { appendGotoDigit, gotoFromDigits, presentKeyAction, presentStartIndex, type PresentStartMode } from '../lib/present-keys'
import StaticSlide from './StaticSlide'

// 空白演示的 schema 与画布不需要 .pptx 读写实现；打开/导出时再加载，
// 这样新建 Impress 不再先解析 pptx-import 的整棵 OOXML 视图。
let pptxImportModule: Promise<typeof import('../lib/pptx-import')> | null = null
let pptxExportModule: Promise<typeof import('../lib/pptx-export')> | null = null
function loadPptxImport(): Promise<typeof import('../lib/pptx-import')> {
  return (pptxImportModule ??= import('../lib/pptx-import'))
}
function loadPptxExport(): Promise<typeof import('../lib/pptx-export')> {
  return (pptxExportModule ??= import('../lib/pptx-export'))
}

interface Props {
  tab: Tab
}

async function fileToDataUri(file: File): Promise<string> {
  const buf = new Uint8Array(await file.arrayBuffer())
  let bin = ''
  const chunk = 0x8000
  for (let i = 0; i < buf.length; i += chunk) {
    bin += String.fromCharCode(...buf.subarray(i, i + chunk))
  }
  return `data:${file.type || 'image/png'};base64,${btoa(bin)}`
}

/** 揭示序里一票在面板上的名字（v0.115）：排这一列时得认得出它是哪一条 */
function revealName(s: Slide, it: RevealItem): string {
  const cut = (t: string, n: number) => (t.length > n ? `${t.slice(0, n)}…` : t)
  if (it.kind === 'line') return `要点 ${it.idx + 1} · ${cut(bodyLines(s)[it.idx] ?? '', 14)}`
  const sh = revealItemShape(s, it)
  if (!sh) return `形状 ${it.idx + 1}`
  const tag =
    sh.kind === 'image' ? '图片'
      : sh.kind === 'table' ? '表格'
      : sh.kind === 'chart' ? '图表'
      : '文本框'
  const head =
    sh.kind === 'image' ? ''
      : sh.kind === 'table' ? cut(sh.table?.rows[0]?.[0] ?? '', 12)
      : sh.kind === 'chart' ? (sh.chart ? SLIDE_CHART_NAMES[sh.chart.chartType] : '')
      : cut((sh.text ?? '').split('\n')[0] ?? '', 12)
  return `${tag} ${it.idx + 1}${head ? ` · ${head}` : ''}`
}


/**
 * 表格里层（v0.127）：放映预览与编辑台共用同一份格线/表头口径，
 * 免得「编辑时看到的」和「放映时看到的」是两张表。
 */
function TableInner({
  t,
  fg,
  accent,
  sizeEm,
}: {
  t: SlideTableData
  fg: string
  accent: string
  sizeEm: string
}) {
  const line = t.border === false ? 'none' : '1px solid rgba(128,128,128,0.45)'
  // v0.140：列宽/行高比例 → CSS 百分比（长度对不上退回等分/自适应）；隔行底纹同 StaticSlide
  const colW = t.colW && t.colW.length === (t.rows.reduce((m, r) => Math.max(m, r.length), 0)) ? t.colW : undefined
  const rowH = t.rowH && t.rowH.length === t.rows.length ? t.rowH : undefined
  const band = t.bandRow ? 'rgba(127,127,127,0.14)' : undefined
  return (
    <table
      style={{
        width: '100%',
        height: '100%',
        borderCollapse: 'collapse',
        tableLayout: 'fixed',
        fontSize: sizeEm,
        color: fg,
      }}
    >
      {colW && (
        <colgroup>
          {colW.map((f, ci) => (
            <col key={ci} style={{ width: `${(f * 100).toFixed(2)}%` }} />
          ))}
        </colgroup>
      )}
      <tbody>
        {t.rows.map((row, ri) => (
          <tr key={ri} style={rowH ? { height: `${(rowH[ri] * 100).toFixed(2)}%` } : undefined}>
            {row.map((cell, ci) => {
              const head = t.hasHeader && ri === 0
              const st: CSSProperties = {
                border: line,
                padding: '0.2em 0.4em',
                textAlign: head ? 'center' : 'left',
                fontWeight: head ? 600 : undefined,
                overflow: 'hidden',
                textOverflow: 'ellipsis',
              }
              if (head) {
                st.background = t.headerFill ?? accent
                st.color = '#ffffff'
              } else if (band && ri % 2 === 1) st.background = band
              return head ? (
                <th key={ci} style={st}>
                  {cell}
                </th>
              ) : (
                <td key={ci} style={st}>
                  {cell}
                </td>
              )
            })}
          </tr>
        ))}
      </tbody>
    </table>
  )
}

/** 表格编辑网格：一格一枚 input。拦掉 pointerdown，免得点格子变成拖形状 */
function TableGrid({ t, onChange }: { t: SlideTableData; onChange: (rows: string[][]) => void }) {
  const line = t.border === false ? 'none' : '1px solid rgba(128,128,128,0.45)'
  return (
    <div className="ppt-table-grid" onPointerDown={(e) => e.stopPropagation()}>
      <table
        style={{
          width: '100%',
          borderCollapse: 'collapse',
          tableLayout: 'fixed',
          fontSize: `${(t.sizePt ?? 14) / 18}em`,
        }}
      >
        <tbody>
          {t.rows.map((row, ri) => (
            <tr key={ri}>
              {row.map((cell, ci) => (
                <td key={ci} style={{ border: line, padding: 0 }}>
                  <input
                    className="ppt-table-cell"
                    value={cell}
                    onChange={(e) => {
                      const rows = t.rows.map((r) => [...r])
                      rows[ri][ci] = e.target.value
                      onChange(rows)
                    }}
                  />
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

/** 图表预览（编辑台）：图是现渲的 PNG，渲好之前画占位框 */
function ChartPreview({ sh }: { sh: SlideShape }) {
  const w = Math.max(64, Math.round(sh.w * 960))
  const h = Math.max(64, Math.round(sh.h * 540))
  const png = useSlideChartPng(sh, w, h)
  if (png) return <img className="ppt-shape-img" src={png} alt="" draggable={false} />
  return <div className="ppt-shape-chart-hollow" />
}

function PptEditor({ tab }: Props) {
  const [deck, setDeck] = useState<Deck>(() => (tab.template ? pptTemplate(tab.template) : emptyDeck()))
  const [cur, setCur] = useState(0)
  // v0.284：缩略图拖动排序。dragFrom 给样式用；ref 给 dragover/drop 读最新值，
  // suppressClick 挡住某些 WebView 在 drop 后补发的那一下 click（否则会把选中页抢到落点）。
  const [dragFrom, setDragFrom] = useState<number | null>(null)
  const [dragOver, setDragOver] = useState<number | null>(null)
  const dragFromRef = useRef<number | null>(null)
  const suppressThumbClickUntilRef = useRef(0)
  const [present, setPresent] = useState(false)
  const [presentIdx, setPresentIdx] = useState(0)
  const [blank, setBlank] = useState<'black' | 'white' | null>(null)
  const gotoRef = useRef('') // 放映态数字键累加的页码（Enter 才跳）
  const [revealed, setRevealed] = useState(1) // 逐条揭示：当前页已显示的要点数
  const revealedRef = useRef(1)
  const [showNotes, setShowNotes] = useState(false)
  const [showSequence, setShowSequence] = useState(false) // v0.115：播放顺序面板
  // v0.182：母版配色面板。背景图上传另起一枚 fileRef，别复用写单页 s.image 的那枚
  const [showMaster, setShowMaster] = useState(false)
  // v0.186：母版占位框的显隐（标题 / 正文两枚），关着时一次拖拽状态都不建
  const [showPlaceholders, setShowPlaceholders] = useState(false)
  const masterBgRef = useRef<HTMLInputElement>(null)
  // v0.178 视图缩放：与 Writer 同一串档位。只改屏幕上那张舞台，导出/放映读的都是 deck
  const [zoom, setZoom] = useState(1)
  const stageWrapRef = useRef<HTMLDivElement>(null)
  const [status, setStatus] = useState<string>(tab.path ? '正在加载…' : '')
  const [loaded, setLoaded] = useState(!tab.path)
  const [autoSavedAt, setAutoSavedAt] = useState<Date | null>(null)
  // 这一格上挂着的"这个文件没存上"那句：句子 + 它说的是哪个路径（与文档头同一条规矩，v0.76）
  const saveFailRef = useRef<FailureClaim | null>(null)
  // 定时那一路的失败账与延迟吃模块那一份（与文档头同一套规矩，v0.75），每枚标签一份：
  // 共享一份账会让一件的失败把另一件的时钟推后，而标签是全部常驻挂载的（v0.68）
  const autoLedgerRef = useRef<ReturnType<typeof createAutoSaveLedger> | null>(null)
  if (!autoLedgerRef.current) autoLedgerRef.current = createAutoSaveLedger()
  const auto = autoLedgerRef.current
  // 「撤掉在途那枚时钟、按账重挂一枚」的通道，由下面那一路定时效果交出来（与文档头同一条）
  const autoRescheduleRef = useRef<(() => void) | null>(null)
  const renameTab = useApp((s) => s.renameTab)
  const markDirty = useApp((s) => s.markDirty)
  const markRecent = useApp((s) => s.markRecent)
  const fileRef = useRef<HTMLInputElement>(null)
  // 收尾那句的时钟吃模块那一份（表格头 v0.69、PDF 头 v0.70、文档头 v0.71 都是它）：
  // 这一头原先自持三枚裸 1500/2000/1500，隔 1 秒连按两次时第一趟的裸 1500 会把第二趟那句提前抹掉
  // （v0.72 实测 R3：第二句只活 481~491ms）。进度门这一头不挂——三档整趟实测 5/8~9/13~14ms、longtask 0 条
  const doneRef = useRef<ReturnType<typeof saveDoneTimer> | null>(null)
  if (!doneRef.current) doneRef.current = saveDoneTimer(setStatus)
  const done = doneRef.current
  const deckRef = useRef(deck)
  deckRef.current = deck

  // v0.261 撤销/重做：历史栈存的是「上一份 deck 的引用」，不复制图片字节——
  // edit() 的写手纪律是逐层换引用（slides / slide / shapes / master 都不原地改），
  // 旧 deck 天然可当快照。记账放在 deck 提交之后的 effect 里而不是 setDeck 的
  // updater 里：v0.79 量过 updater 一次按键会跑两遍（eager 路径 + 渲染阶段），
  // 在里面记账会把同一笔记成两步。
  const histRef = useRef<UndoStack<Deck> | null>(null)
  if (!histRef.current) histRef.current = createUndoStack<Deck>({ limit: 50, coalesceMs: 700 })
  const hist = histRef.current
  const histPrevRef = useRef(deck) // 上一次已提交的 deck（下一枚快照的来源）
  const histKeyRef = useRef<string | undefined>(undefined) // 本次 edit 的合并键（同 key 的连续输入只留一步）
  const histApplyRef = useRef(false) // undo/redo 自己引起的 deck 变化，不进历史
  const histResetRef = useRef(false) // 载入文件时清空历史
  const [, bumpHist] = useReducer((n: number) => n + 1, 0)

  // 自由形状层（v0.107）：选中/文字编辑两态 + 拖动账（move 改 x/y、resize 改 w/h，都按舞台尺寸折分数）
  const stageRef = useRef<HTMLDivElement>(null)
  const [selShape, setSelShape] = useState<string | null>(null)
  const [editingShape, setEditingShape] = useState<string | null>(null)
  // 图表数据的 CSV 编辑面板：一次只开一枚形状的那一个（形状条很窄，放不下常驻网格）
  const [chartCsvFor, setChartCsvFor] = useState<string | null>(null)
  // v0.204 查找/替换：命中和替换都在 ppt-find.ts 里算（纯函数、Node 侧可钉），
  // 这里只管面板状态、跳转与把新 Deck 交给 edit() 统一标脏。
  const [showFind, setShowFind] = useState(false)
  const [frQuery, setFrQuery] = useState('')
  const [frRep, setFrRep] = useState('')
  const [frCase, setFrCase] = useState(false)
  const [frIdx, setFrIdx] = useState(0)
  const frInputRef = useRef<HTMLInputElement>(null)
  const frHits = useMemo(() => pptFind(deck, frQuery, frCase), [deck, frQuery, frCase])
  // v0.205 动画刷：复制本页 7 枚动画字段，再点缩略图刷过去。
  // 不复制 animOrder（揭示序按本页内容编，刷到内容不同的页会指错节点）。
  const [animBrush, setAnimBrush] = useState<SlideAnimFields | null>(null)
  // v0.206 内容区右键菜单：打开时把「命中了什么」快照进 state，不依赖 selShape——
  // [cur] 那个 effect 会在换页时清空选中，右键落到形状上的当口也可能已经清空。
  // shapeId=null 表示右键落在舞台空白处，此时给页级项；非 null 给形状项。
  type PptCtx = { x: number; y: number; shapeId: string | null; isChart: boolean; isText: boolean }
  const [ctxMenu, setCtxMenu] = useState<PptCtx | null>(null)
  // v0.290：缩略图右键菜单与舞台菜单分开，带目标页下标。
  const [thumbCtx, setThumbCtx] = useState<{ x: number; y: number; index: number } | null>(null)
  const sidebarRef = useRef<HTMLDivElement>(null)
  // v0.303：缩略图栏按页标题筛选。只隐藏不匹配项，不改 slides 数组/页下标。
  const [thumbQuery, setThumbQuery] = useState('')
  const thumbFiltering = thumbQuery.trim().length > 0
  const thumbMatches = useMemo(
    () => new Set(filterSlideIndicesByText(deck, thumbQuery)),
    [deck, thumbQuery],
  )
  // 轻量形状剪贴板：只在内存里，复制/粘贴形状用。跨标签不共享、退出即丢——
  // 右键菜单的「粘贴」按它决定灰不灰，不假装系统剪贴板里有东西。
  const [shapeClip, setShapeClip] = useState<SlideShape | null>(null)
  // v0.264：键盘 Ctrl+V 要读最新一枚，而不等 React 把 setShapeClip 渲染回来；
  // 连续按两下 Ctrl+V 也必须一枚比一枚再错开，不能叠在同一点。
  const shapeClipRef = useRef<SlideShape | null>(shapeClip)
  shapeClipRef.current = shapeClip
  const dragRef = useRef<{
    id: string
    slide: number
    mode: 'move' | 'resize'
    sx: number
    sy: number
    ox: number
    oy: number
    ow: number
    oh: number
    stage: DOMRect
  } | null>(null)
  // 拖动合帧器：每次 pointerdown 新建一枚，闭包里带的是这一趟拖动的起点与页码。
  const shapeGateRef = useRef<FrameGate<{ x: number; y: number }> | null>(null)
  const masterGateRef = useRef<FrameGate<{ x: number; y: number }> | null>(null)

  useEffect(() => {
    if (!tab.path) return
    ;(async () => {
      try {
        let nextDeck: Deck
        if (/\.opd$/i.test(tab.path!)) {
          nextDeck = parseDeck(await readText(tab.path!))
        } else {
          nextDeck = await (await loadPptxImport()).pptxBytesToDeck(await readBytes(tab.path!))
        }
        // v0.261：打开一份新件 ⇒ 上一件的历史不能跨件撤销
        histResetRef.current = true
        setDeck(nextDeck)
        setCur(0)
        setLoaded(true)
        setStatus('')
      } catch (e) {
        console.error(e)
        setStatus(failStatus(e, '加载失败'))
        setLoaded(true)
      }
    })()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab.id])

  // v0.273：整份 deck 写入（增删页/换主题/查找替换等）仍走这里；单页/单形状的高频
  // 写入走下面的 commitDeck 窄出口，不克隆全部 slides。
  const edit = (fn: (deck: Deck) => void, coalesceKey?: string) => {
    // v0.261：这一步的合并键（带上页码——跨页的两段输入不能缝成一步）。
    // 真正的记账在下面的 [deck] effect 里做。
    histKeyRef.current = coalesceKey ? `${coalesceKey}@${cur}` : undefined
    setDeck((d) => {
      const next: Deck = { ...d, slides: d.slides.map((s) => ({ ...s })) }
      fn(next)
      return next
    })
    // 每次都标脏，不再有"只在第一次编辑时标脏"那道闸（去重本来就在 store 的 markDirty 里做，v0.78）
    // 而这句一定不写在上面那个 updater 里面：v0.79 前置实测①，一枚按键里 updater 被跑两遍
    // （一遍在 dispatchSetState 的 eager 路径、一遍在 updateReducer 处理更新队列时的渲染阶段，
    //  栈是 basicStateReducer ← updateReducerImpl ← updateReducer ← useState），
    // 写在里面 ⇒ React 为这次"渲染阶段写外部 store"直接报错：
    // Cannot update a component (Workspace) while rendering a different component (PptEditor)
    markDirty(tab.id, true)
  }

  // v0.273：形状/母版的窄更新。仍走同一套历史合并键与 markDirty，但不克隆整份 slides；
  // 返回原 deck 时历史 effect 自动跳过，不制造空步。
  const commitDeck = (fn: (deck: Deck) => Deck, coalesceKey?: string) => {
    histKeyRef.current = coalesceKey ? `${coalesceKey}@${cur}` : undefined
    setDeck(fn)
    markDirty(tab.id, true)
  }

  // v0.261：deck 提交之后记一枚历史。三种「不算用户编辑」的 deck 变化在这里分流：
  // 载入（清栈）、撤销/重做（不回灌）、其余（记「编辑前」那一份）。
  useEffect(() => {
    if (histResetRef.current) {
      histResetRef.current = false
      hist.clear()
      histPrevRef.current = deck
      bumpHist()
      return
    }
    if (histApplyRef.current) {
      histApplyRef.current = false
      histPrevRef.current = deck
      bumpHist()
      return
    }
    if (deck === histPrevRef.current) return
    const key = histKeyRef.current
    histKeyRef.current = undefined
    const pushed = hist.record(histPrevRef.current, key)
    histPrevRef.current = deck
    // 只有真的压栈才需要刷按钮状态；连续输入被合并的那几十枚不再多渲染一趟
    if (pushed) bumpHist()
  }, [deck])

  // v0.182：母版写入的唯一出口。withMaster 换引用（memo(StaticSlide) 才重渲染），
  // 且不碰 deck.theme / luminance——那两样只在 pptx 导入时算一次，手改背景不重算。
  // v0.273：不再走 edit 的「克隆全部 slides」；母版变化不该让每页缩略图都换 slide 引用。
  const patchMaster = (p: Partial<MasterStyle>, coalesceKey?: string) =>
    commitDeck((d) => withMaster(d, p), coalesceKey)
  const hexOr = (v: string | undefined, fallback: string) =>
    /^#[0-9a-fA-F]{6}$/.test(v ?? '') ? v! : fallback

  const editSlide = (i: number, fn: (s: Slide) => void, coalesceKey?: string) =>
    // v0.273：只换当前页；标题/正文/备注/背景这些高频键入不再让所有缩略图换 slide 引用。
    commitDeck(
      (d) =>
        patchSlideAt(d, i, (s) => {
          const next = { ...s }
          fn(next)
          return next
        }),
      coalesceKey,
    )

  // v0.261：撤销/重做的唯一出口。不能走 edit()——那会把「撤销」本身记成一步，
  // 撤销键就永远退不到用户想回的那一版。选区/文字编辑/图表 CSV 都按形状 id
  // 指向旧 deck，撤销后先全部收起，免得下一步操作落到一枚已经不存在的形状上。
  const applyHistory = (next: Deck | undefined, label: string) => {
    if (!next) return
    histApplyRef.current = true
    setDeck(next)
    setSelShape(null)
    setEditingShape(null)
    setChartCsvFor(null)
    setCur((i) => Math.min(i, Math.max(0, next.slides.length - 1)))
    markDirty(tab.id, true)
    done.show([], label)
    bumpHist()
  }
  const undo = () => applyHistory(hist.undo(deckRef.current), '已撤销')
  const redo = () => applyHistory(hist.redo(deckRef.current), '已重做')

  // v0.204 查找/替换：跳转要把「换页」与「选中形状」分开一拍——下面那个
  // [cur] effect 会在换页提交后清空 selShape/editingShape，同一次事件里连着
  // setCur + setSelShape 会被它抹掉，所以形状选中延后一个任务再设。
  const frGoto = (i: number) => {
    if (!frHits.length) return
    const n = ((i % frHits.length) + frHits.length) % frHits.length
    const h = frHits[n]
    setFrIdx(n)
    if (h.slideIdx >= 0) setCur(h.slideIdx)
    const sid = h.shapeIdx === undefined || h.slideIdx < 0
      ? null
      : deck.slides[h.slideIdx]?.shapes?.[h.shapeIdx]?.id
    if (sid) window.setTimeout(() => setSelShape(sid), 0)
  }
  /** 替换结果统一走 edit()：它和 commitDeck 都会 markDirty 触发自动保存。 */
  const frApply = (r: { deck: Deck; count: number }) => {
    if (!r.count) return
    edit((d) => {
      d.title = r.deck.title
      d.slides = r.deck.slides
    })
  }
  const frReplaceOne = () => {
    if (!frHits.length) return
    const at = Math.min(frIdx, frHits.length - 1)
    frApply(pptReplaceAt(deck, frQuery, frRep, frCase, at))
    setFrIdx(Math.max(0, Math.min(at, frHits.length - 2)))
  }
  const frReplaceEvery = () => {
    if (!frHits.length) return
    const r = pptReplaceAll(deck, frQuery, frRep, frCase)
    frApply(r)
    setFrIdx(0)
    setStatus(`已替换 ${r.count} 处`)
  }
  const frClose = () => {
    setShowFind(false)
    setFrQuery('')
    setFrRep('')
    setFrIdx(0)
  }

  /** 动画刷落盘：和查找替换一样走 edit()，不裸 setDeck（否则不标脏、不自动保存）。 */
  const brushApply = (targets: number[]) => {
    if (!animBrush) return
    edit((d) => {
      d.slides = applySlideAnim(d, animBrush, targets).slides
    })
  }
  const brushStart = () => {
    const s = deck.slides[cur]
    if (!s) return
    setAnimBrush(animBrush ? null : pickSlideAnim(s))
  }

  const slide = deck.slides[cur]

  // 逐条揭示 / 翻页：anim 页先揭示下一条，揭示满后若有出场再逐条退去，步数用尽才换页
  const revealNext = () => {
    const s = snapRef.current.deck.slides[snapRef.current.idx]
    const stepMax = s ? revealSteps(s) : 0
    // 正文逐条与形状逐条共用一个步序（v0.111）：步数没用完就揭示下一步，用尽才翻页
    if (stepMax > 0 && revealedRef.current < stepMax) {
      revealedRef.current += 1
      setRevealed(revealedRef.current)
      return
    }
    if (snapRef.current.idx < snapRef.current.deck.slides.length - 1) {
      revealedRef.current = 1
      setRevealed(1)
      setPresentIdx(snapRef.current.idx + 1)
    }
  }
  const revealPrev = () => {
    revealedRef.current = 1
    setRevealed(1)
    setPresentIdx((i) => Math.max(i - 1, 0))
  }

  // v0.266：放映器的统一入口——按钮从当前页起播，F5 从头、Shift+F5 从当前。
  // 三个调用点共用这一份，避免「按钮忘了重置 revealed / 黑屏」这类分叉。
  const startPresent = (mode: PresentStartMode = 'current') => {
    setPresentIdx(presentStartIndex(mode, cur, deck.slides.length))
    setShowNotes(false)
    setBlank(null)
    gotoRef.current = ''
    revealedRef.current = 1
    setRevealed(1)
    setPresent(true)
  }

  // 放映态跳页：数字+Enter / Home / End 都走这里，一次把揭示数、黑屏与页码缓冲复位。
  const goSlide = (idx: number) => {
    setPresentIdx(presentStartIndex('current', idx, deck.slides.length))
    revealedRef.current = 1
    setRevealed(1)
    setBlank(null)
    gotoRef.current = ''
  }

  // 视图缩放（v0.178）：Ctrl+滚轮按档位走，监听挂在舞台的滚动容器而非 window
  // （放映态覆盖层压在它上面，滚轮不会漏进去）。形状拖动仍按舞台自身的
  // getBoundingClientRect 折算分数——CSS zoom 会等比缩放这个矩形，比例不受影响
  useEffect(() => {
    const el = stageWrapRef.current
    if (!el) return
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey) return
      e.preventDefault()
      setZoom((z) => zoomByWheel(z, e.deltaY))
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [loaded])

  // v0.204：编辑态查找/替换快捷键。Ctrl+F / Ctrl+H 开面板，Escape 关闭；
  // 输入框里打字不抢键（与形状删除那道守卫同一条规矩），F3 跳下一条。
  useEffect(() => {
    if (present || !loaded) return
    const onKey = (e: KeyboardEvent) => {
      const tag = (document.activeElement?.tagName ?? '').toLowerCase()
      // v0.266：F5 从头播、Shift+F5 从当前页播。先于输入框守卫——PowerPoint/WPS
      // 在编辑正文时按 F5 也起播；这里若不拦，WebView 会把它当刷新。
      if (e.key === 'F5' && !e.ctrlKey && !e.altKey && !e.metaKey) {
        e.preventDefault()
        startPresent(e.shiftKey ? 'first' : 'current')
        return
      }
      // v0.261：Ctrl+Z / Ctrl+Shift+Z / Ctrl+Y。正文输入框也走 deck 历史——
      // 受控 input 的原生撤销栈在 React 重渲染后并不可靠，而这里撤销的本来就是
      // 「一段输入」这一级；只有查找框（不属于文档内容）让给浏览器自带的文本撤销。
      if ((e.ctrlKey || e.metaKey) && !e.altKey) {
        const k = e.key.toLowerCase()
        // 查找面板（查询 + 替换两个输入）不属于文档内容，让浏览器原生撤销
        const inFindPanel = !!(document.activeElement as HTMLElement | null)?.closest('.doc-fr-panel')
        if ((k === 'z' || k === 'y') && !inFindPanel) {
          e.preventDefault()
          if (k === 'y' || e.shiftKey) redo()
          else undo()
          return
        }
      }
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && /^[fh]$/i.test(e.key)) {
        e.preventDefault()
        setShowFind(true)
        window.setTimeout(() => frInputRef.current?.focus(), 0)
        return
      }
      if (e.key === 'Escape' && showFind) {
        e.preventDefault()
        frClose()
        return
      }
      if (e.key === 'Escape' && animBrush) {
        e.preventDefault()
        setAnimBrush(null)
        return
      }
      // F3/Shift+F3 跳命中：放在输入框守卫之前——Ctrl+F 会自动聚焦查找框，
      // 若被守卫拦下，F3 在通常流程里永远不触发（v0.260 修）
      if (showFind && frHits.length && e.key === 'F3') {
        e.preventDefault()
        frGoto(frIdx + (e.shiftKey ? -1 : 1))
      }
      if (tag === 'input' || tag === 'textarea') return
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [present, loaded, showFind, frHits, frIdx, deck, animBrush])

  // v0.206 右键菜单：只在菜单开着时挂监听，点菜单外 / Esc 收起，成对移除不常驻占事件。
  // Esc 与查找/动画刷共用同一枚键：这里在捕获阶段先处理，菜单开着时优先收菜单。
  useEffect(() => {
    if (!ctxMenu) return
    const onDown = (e: PointerEvent) => {
      if (!(e.target as HTMLElement)?.closest('.doc-ctx-menu')) setCtxMenu(null)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.preventDefault(); setCtxMenu(null) }
    }
    window.addEventListener('pointerdown', onDown)
    window.addEventListener('keydown', onKey, true)
    return () => {
      window.removeEventListener('pointerdown', onDown)
      window.removeEventListener('keydown', onKey, true)
    }
  }, [ctxMenu])

  // v0.290：缩略图菜单点外/Esc/缩略图栏滚动收起，成对移除。
  useEffect(() => {
    if (!thumbCtx) return
    const onDown = (e: PointerEvent) => {
      if (!(e.target as HTMLElement)?.closest('.doc-ctx-menu')) setThumbCtx(null)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        setThumbCtx(null)
      }
    }
    const onScroll = () => setThumbCtx(null)
    const sidebar = sidebarRef.current
    window.addEventListener('pointerdown', onDown)
    window.addEventListener('keydown', onKey, true)
    sidebar?.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      window.removeEventListener('pointerdown', onDown)
      window.removeEventListener('keydown', onKey, true)
      sidebar?.removeEventListener('scroll', onScroll)
    }
  }, [thumbCtx])

  // v0.304：当前页缩略图滚入视野。只在它离开可视区（且没有被标题筛选隐藏）时动
  // scrollTop；完全可见就不动，避免用户手动滚到别处后按一下方向键又被拽回去。
  useEffect(() => {
    const sidebar = sidebarRef.current
    if (!sidebar) return
    if (thumbFiltering && !thumbMatches.has(cur)) return
    const el = sidebar.querySelector<HTMLElement>(`[data-slide-index="${cur}"]`)
    if (!el) return
    const filter = sidebar.querySelector<HTMLElement>('.ppt-thumb-filter')
    const sr = sidebar.getBoundingClientRect()
    const er = el.getBoundingClientRect()
    const next = thumbScrollTop({
      top: er.top - sr.top + sidebar.scrollTop,
      height: er.height,
      scrollTop: sidebar.scrollTop,
      viewport: sidebar.clientHeight,
      topInset: filter?.getBoundingClientRect().height ?? 0,
      margin: 8,
    })
    if (next !== null && Math.abs(next - sidebar.scrollTop) > 1) sidebar.scrollTop = next
  }, [cur, thumbFiltering, thumbMatches])

  // 放映按键（v0.266 补齐标准演示键：数字+Enter 跳页 / Home / End / B/W 黑屏白屏）
  useEffect(() => {
    if (!present) return
    const onKey = (e: KeyboardEvent) => {
      // 数字键先累加成页码，等 Enter 再跳；0 开头不占位。放映器里没有输入框，
      // 所以不设「输入控件让位」的守卫（备注只是浮层，不接键盘）。
      if (/^[0-9]$/.test(e.key)) {
        gotoRef.current = appendGotoDigit(gotoRef.current, e.key)
        e.preventDefault()
        return
      }
      if (e.key === 'Enter' && gotoRef.current) {
        const idx = gotoFromDigits(gotoRef.current, deck.slides.length)
        if (idx !== null) goSlide(idx)
        else gotoRef.current = '' // 页码超出范围：吞掉这一下，不顺势翻页
        e.preventDefault()
        return
      }
      const action = presentKeyAction(e.key)
      if (!action) return
      e.preventDefault()
      gotoRef.current = ''
      if (action === 'exit') setPresent(false)
      else if (action === 'notes') setShowNotes((v) => !v)
      else if (action === 'presenter') void togglePresenter()
      else if (action === 'first') goSlide(0)
      else if (action === 'last') goSlide(deck.slides.length - 1)
      else if (action === 'blank-black') setBlank((v) => (v === 'black' ? null : 'black'))
      else if (action === 'blank-white') setBlank((v) => (v === 'white' ? null : 'white'))
      else if (action === 'next') {
        setBlank(null)
        revealNext()
      } else if (action === 'prev') {
        setBlank(null)
        revealPrev()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [present, deck.slides.length])

  // 自动换页计时（advTm 同源字段）
  useEffect(() => {
    if (!present) return
    const s = deck.slides[presentIdx]
    if (!s?.autoAdvance || presentIdx >= deck.slides.length - 1) return
    const t = setTimeout(() => {
      revealedRef.current = 1
      setRevealed(1)
      setPresentIdx((i) => Math.min(i + 1, deck.slides.length - 1))
    }, s.autoAdvance * 1000)
    return () => clearTimeout(t)
  }, [present, presentIdx, deck])

  // 演讲者视图：第二窗口 + 事件同步
  const snapRef = useRef({ present, idx: presentIdx, deck, revealed })
  snapRef.current = { present, idx: presentIdx, deck, revealed }

  useEffect(() => {
    if (!present) {
      void emit('present:closed')
      return
    }
    void emit('present:sync', { deck, idx: presentIdx, revealed })
  }, [present, presentIdx, deck, revealed])

  useEffect(() => {
    const un: Array<() => void> = []
    void listen('presenter:ready', () => {
      const s = snapRef.current
      if (s.present) void emit('present:sync', { deck: s.deck, idx: s.idx, revealed: s.revealed })
    }).then((fn) => un.push(fn))
    void listen('present:quit', () => setPresent(false)).then((fn) => un.push(fn))
    return () => un.forEach((f) => f())
  }, [])

  const togglePresenter = async () => {
    const existing = await WebviewWindow.getByLabel('presenter')
    if (existing) {
      await existing.close()
      return
    }
    const u = new URL(window.location.href)
    u.searchParams.set('view', 'presenter')
    new WebviewWindow('presenter', {
      url: u.toString(),
      title: '演讲者视图',
      width: 1040,
      height: 700,
      visible: false,
    })
      .once('tauri://error', () => void message('无法创建演讲者窗口（检查权限）', { title: '演讲者视图' }))
      .then(() => {})
  }

  const save = async (asNew: boolean) => {
    // 下一趟开跑先撤上一句的收尾时钟（否则它会在这一句说话说到一半时把屏抹成空白）
    done.cancel()
    // 这一趟要写的到底是哪个文件——失败那句要按路径认领，所以它得活到 catch 里（与文档头同一条，v0.76）
    let target: string | undefined
    try {
      let path = asNew ? undefined : tab.path
      if (!path || /\.pptx?$/i.test(path)) {
        path = (await pickSaveFile(`${deck.title || '演示'}.opd`, ['opd'])) ?? undefined
        if (!path) return
      }
      target = path
      await writeText(path, serializeDeck(deck))
      renameTab(tab.id, baseName(path), path)
      markRecent(path, 'ppt')
      // 用户自己按成功了 ⇒ 定时那一路的退避归零并重挂一枚（与文档头同一条规矩，v0.75），
      // 但不进自动保存的次数账
      auto.clearBackoff()
      autoRescheduleRef.current?.()
      // 文件现在真的在盘上了 ⇒ 这一格上不再欠任何一句"没存上"
      saveFailRef.current = null
      done.show([])
    } catch (e) {
      // 失败那句顶掉上一句，原话留在悬停 title 里（v0.64 的规矩）。
      // v0.72 之前这一路只弹阻塞式原生模态：实测只读件按 Ctrl+S 之后状态栏全程一句都没说
      // （文本拍只有 [null]），而那一枚 #32770 要把主线程占到用户点 OK 为止
      done.cancel()
      const msg = failStatus(e, '保存失败')
      saveFailRef.current = { msg, path: target ?? '' }
      setStatus(msg)
    }
  }

  const saveRef = useRef(save)
  saveRef.current = save
  useEffect(() => registerSaver(tab.id, (asNew) => saveRef.current(asNew)), [tab.id])

  // .opd 已落盘路径的自动保存（新片没挑过路径、.pptx 静默写盘会把保真丢了：这两档都走手动保存）。
  // 四条规矩照 v0.73 的 .odoc 那一路：跳过不脏、只在写成功之后 markDirty+setAutoSavedAt、
  // 只撤自己那句（手动存盘的「已保存」不归它管）、失败上状态栏顶掉过期时间且下次仍重试。
  // 这一头的句子说的仍是「最近一次自动保存的结果」，不挂进度门、也不共用模块那枚 saveDoneTimer——
  // v0.72 前置实测这一路整趟 5~14ms、longtask 0 条，30 秒才是常态；1500ms 收尾反而会把失败那句抹掉。
  // v0.74 新增：走 registry 的 runExclusive，与手动 Ctrl+S 共用同一把在途锁。
  // v0.75 新增：延迟由 lib/auto-save.ts 的账给（连续失败翻倍、240 秒封顶），定时器自续；
  // 与文档头共用同一套公式 ⇒ 两头说的话与节奏不会分叉（v0.74 的回归判据就是这一条同步）。
  // v0.77 两头同时加：窗口重新拿到焦点 ⇒ 立刻探一次，不等下一枚退避时钟。
  useEffect(() => {
    if (!loaded) return
    const p = tab.path
    if (!p?.toLowerCase().endsWith('.opd')) return
    let stopped = false
    let timer: number | undefined
    // 与文档头同一份"敲一次门"的动作：定时那一枚与焦点探写共用，区别只在什么时候被允许跑（v0.77）
    const attempt = async () => {
      const s = useApp.getState()
      if (!s.tabs.some((t) => t.id === tab.id && t.dirty)) return
      await runExclusive(tab.id, async () => {
        auto.noteAttempt()
        try {
          await writeText(p, serializeDeck(deckRef.current))
          s.markDirty(tab.id, false)
          auto.noteSuccess()
          setAutoSavedAt(new Date())
          // 撤掉这一格上"关于这个文件没存上"的那句（与文档头同一条规矩，v0.76）：
          // 手动那句说的就是同一个路径，而它现在过期了；别的文件/别的动作的句子仍然不许抹
          const stale = staleFailureClaim(saveFailRef.current, p)
          if (stale) {
            saveFailRef.current = null
            setStatus((cur) => (cur === stale ? '' : cur))
          }
        } catch (e) {
          auto.noteFailure()
          const msg = autoFailStatus(e, auto.fails, autoDelayMs(auto.fails))
          saveFailRef.current = { msg, path: p }
          setStatus(msg)
        }
      })
    }
    const schedule = () => {
      timer = window.setTimeout(async () => {
        await attempt()
        if (!stopped) schedule()
      }, autoDelayMs(auto.fails))
    }
    schedule()
    // 交给手动存盘那一路：撤掉在途的这一枚，按当前的账重挂一枚（与文档头同一条规矩，v0.75）
    autoRescheduleRef.current = () => {
      if (stopped) return
      if (timer !== undefined) window.clearTimeout(timer)
      schedule()
    }
    // v0.77：窗口重新拿到焦点 ⇒ 立刻探一次（与文档头同一条，包括"不造第二枚时钟"、"下界 AUTO_BASE_MS 由账给"
    // 与"失败不动基数"这三处——那一头的注释里有实测数字）
    const offFocus = onFocusBack(() => {
      if (stopped || !auto.canProbe()) return
      void attempt().then(() => autoRescheduleRef.current?.())
    })
    return () => {
      stopped = true
      autoRescheduleRef.current = null
      offFocus()
      if (timer !== undefined) window.clearTimeout(timer)
    }
  }, [loaded, tab.path, tab.id])

  const exportPptx = async () => {
    try {
      const path = await pickSaveFile(`${deck.title || '演示'}.pptx`, ['pptx'])
      if (!path) return
      await writeBytes(path, await (await loadPptxExport()).deckToPptxBytes(deck))
      markRecent(path, 'ppt')
      // 导出是另拷一份出去，不替标签记「已保存」的账（不清 ●），但收尾那句吃同一个时钟：
      // base 由按下的那个动作给（v0.71 开的那个口子）。这一句的停留因此从自持的 2000 变成模块的 1500
      done.show([], '已导出 pptx')
    } catch (e) {
      await message(failDialog(e), { title: '导出失败', kind: 'error' })
    }
  }

  // 每张幻灯片一页（1280×720 = 338.7mm×190.5mm 零边距），StaticSlide 离屏挂载走打印覆盖层
  const exportPdfTo = async (path: string) => {
    const box = document.createElement('div')
    const slides = deck.slides
    const root = createRoot(box)
    root.render(
      slides.map((s) => (
        <div className="ppt-print-page" key={s.id}>
          <StaticSlide slide={s} themeId={deck.theme} master={deck.master} />
        </div>
      )),
    )
    try {
      await exportPdfWithOverlay(path, box, {
        // 全出血：边距 0 由 pdfprint 同时写进 CSS @page 与 PrintSettings，两通道同一组数
        marginsInches: 0,
        pageSizeInches: [13.335, 7.5], // 338.7×190.5mm，正好容纳 1280×720px 幻灯片
      })
      markRecent(path, 'pdf')
      done.show([], '已导出 PDF')
    } finally {
      root.unmount()
    }
  }
  const exportPdfToRef = useRef(exportPdfTo)
  exportPdfToRef.current = exportPdfTo

  const exportPdf = async () => {
    try {
      const path = await pickSaveFile(
        (tab.path ? baseName(tab.path).replace(/\.[^.]+$/, '') : deck.title || '演示') + '.pdf',
        ['pdf'],
      )
      if (!path) return
      setStatus('正在生成 PDF…')
      await exportPdfTo(path)
    } catch (e) {
      setStatus('')
      await message(failDialog(e), { title: '导出 PDF 失败', kind: 'error' })
    }
  }

  if (import.meta.env.DEV) {
    const w = window as unknown as Record<string, unknown>
    w.__oofPpt = { exportPdfTo: (p: string) => exportPdfToRef.current(p), setDeck, getDeck: () => deck }
  }

  const addSlide = (layout: SlideLayout) => {
    edit((d) => {
      d.slides.splice(cur + 1, 0, newSlide(layout))
    })
    setCur(cur + 1)
  }

  const duplicateCurrentSlide = () => {
    const source = deckRef.current.slides[cur]
    if (!source) return
    const copy = duplicateSlide(source, newId(), newId)
    edit((d) => {
      d.slides.splice(cur + 1, 0, copy)
    })
    setCur(cur + 1)
    done.show([], '已复制幻灯片')
  }
  // 键盘 effect 只在 cur/selShape 变化时重挂；复制页要读最新 deck，走 ref
  const duplicateCurrentSlideRef = useRef(duplicateCurrentSlide)
  duplicateCurrentSlideRef.current = duplicateCurrentSlide

  const removeSlide = () => {
    if (deck.slides.length <= 1) return
    const gone = deck.slides[cur]
    // 页删了，页上图表形状的 PNG 缓存也一并清掉，免得 id 复用时串出上一张图
    for (const sh of gone?.shapes ?? []) if (sh.kind === 'chart') dropSlideChart(sh.id)
    edit((d) => {
      d.slides.splice(cur, 1)
    })
    setCur(Math.max(0, cur - 1))
  }

  const moveSlide = (dir: -1 | 1) => {
    const to = cur + dir
    if (to < 0 || to >= deck.slides.length) return
    edit((d) => {
      const [s] = d.slides.splice(cur, 1)
      d.slides.splice(to, 0, s)
    })
    setCur(to)
  }

  // v0.284：拖动排序不换 slide 引用，只换数组顺序；选中页按 id 跟随，
  // 拖的是当前页就落到 to，拖的是别的页则保持原来那一页仍被选中。
  const moveSlideToIndex = (from: number, to: number) => {
    const d = deckRef.current
    const currentId = d.slides[cur]?.id
    const next = moveSlideTo(d, from, to)
    if (next === d) return
    commitDeck(() => next)
    if (!currentId) {
      setCur(to)
      return
    }
    const at = next.slides.findIndex((s) => s.id === currentId)
    setCur(at >= 0 ? at : to)
  }

  // v0.290：缩略图右键按显式下标操作，不先 setCur 再等重渲染——
  // 复制/删除要读 deckRef 的最新页，和工具栏入口共用同一条 commitDeck/撤销栈。
  // 数组换算交给 lib/slide-index，PptEditor 只负责提交与选中页。
  const duplicateSlideAt = (index: number) => {
    const next = buildSlideCopy(deckRef.current, index, newId(), newId)
    if (!next) return
    commitDeck(() => next)
    setCur(index + 1)
    done.show([], '已复制幻灯片')
  }

  const removeSlideAt = (index: number) => {
    const d = deckRef.current
    const next = buildSlideRemoval(d, index)
    if (!next) return
    const gone = d.slides[index]
    for (const sh of gone?.shapes ?? []) if (sh.kind === 'chart') dropSlideChart(sh.id)
    commitDeck(() => next)
    setCur((c) => selectionAfterSlideRemoval(c, index, next.slides.length))
  }

  const pickImage = async (file: File | undefined) => {
    if (!file) return
    try {
      const uri = await fileToDataUri(file)
      editSlide(cur, (s) => {
        s.image = uri
      })
    } catch (e) {
      console.error(e)
    }
  }

  // ── 自由形状层编辑（v0.107）──
  // v0.273：只换当前页与命中形状；其余 slide/形状引用保留，memo 缩略图可跳过。
  const patchShapeOn = (slide: number, sid: string, p: Partial<SlideShape>, coalesceKey?: string) =>
    commitDeck(
      (deck) => patchShapeAt(deck, slide, sid, p),
      // 同一枚形状上的连续输入（打字/拖动/取色）合成一步；换形状就另起一步
      coalesceKey ? `${coalesceKey}:${sid}` : undefined,
    )
  const patchShape = (sid: string, p: Partial<SlideShape>, coalesceKey?: string) =>
    patchShapeOn(cur, sid, p, coalesceKey)

  // v0.263：方向键微调。与拖拽共用 moveRect 的夹边与三位小数；读取当前 deck 里的
  // 那一枚形状而不是组件快照——按住方向键时上一笔 setDeck 可能还没渲染回来。
  // v0.273：同样只换当前页；moveRect 对 0/非法位移返回原引用，updater 原样上抛时
  // updateShapeAt 返回原 deck，不产生空历史步。
  const nudgeShape = (sid: string, dx: number, dy: number) =>
    commitDeck(
      (deck) => updateShapeAt(deck, cur, sid, (shape) => moveRect(shape, dx, dy)),
      'shape.nudge',
    )

  const addTextBox = () => {
    const id = newId()
    editSlide(cur, (s) => {
      s.shapes = [
        ...(s.shapes ?? []),
        { id, kind: 'text', x: 0.3, y: 0.4, w: 0.4, h: 0.2, text: '文本框', sizePt: 18 },
      ]
    })
    setSelShape(id)
    setEditingShape(id)
  }

  const addTable = () => {
    const sh = newTableShape()
    editSlide(cur, (s) => {
      s.shapes = [...(s.shapes ?? []), sh]
    })
    setSelShape(sh.id)
    setEditingShape(sh.id)
  }

  const addChart = () => {
    const sh = newChartShape()
    editSlide(cur, (s) => {
      s.shapes = [...(s.shapes ?? []), sh]
    })
    setSelShape(sh.id)
    setEditingShape(null)
  }

  const removeShape = (sid: string) => {
    editSlide(cur, (s) => {
      s.shapes = (s.shapes ?? []).filter((sh) => sh.id !== sid)
    })
    dropSlideChart(sid)
    if (chartCsvFor === sid) setChartCsvFor(null)
    setSelShape(null)
    setEditingShape(null)
  }

  // v0.206 右键菜单的复制形状：新 id、错开一点位置，避免和原件重叠看不见。
  // 图表形状另起 id 后得清掉旧 id 的 PNG 缓存吗？不用——新 id 没有缓存，会按新数据现渲。
  const duplicateShape = (sid: string) => {
    const sh = (deckRef.current.slides[cur]?.shapes ?? []).find((x) => x.id === sid)
    if (!sh) return
    const copy = cloneShapeForPaste(sh, newId())
    editSlide(cur, (s) => {
      s.shapes = [...(s.shapes ?? []), copy]
    })
    // 再制也进剪贴板：再按 Ctrl+V 能继续错开粘贴（v0.264）
    shapeClipRef.current = copy
    setShapeClip(copy)
    setSelShape(copy.id)
    done.show([], '已再制形状')
  }

  // v0.263：Ctrl+D 走 ref 取最新闭包——deck 每敲一下方向键都会换，键盘 effect
  // 不该为此重挂；而复制必须拿当前页最新的那一枚形状（含刚微调过的位置）。
  const duplicateShapeRef = useRef(duplicateShape)
  duplicateShapeRef.current = duplicateShape

  // v0.264：把形状放进内存剪贴板（不动 deck）。右键「复制/剪切」与 Ctrl+C/X 共用；
  // 读 deckRef 而不是渲染快照，Ctrl+C 紧跟在一次拖动/微调后面也不会拿到旧位置。
  const copyShape = (sid: string, label = '已复制形状') => {
    const sh = (deckRef.current.slides[cur]?.shapes ?? []).find((x) => x.id === sid)
    if (!sh) return false
    shapeClipRef.current = sh
    setShapeClip(sh)
    done.show([], label)
    return true
  }

  const cutShape = (sid: string) => {
    if (!copyShape(sid, '已剪切形状')) return false
    removeShape(sid)
    return true
  }

  // 粘贴形状：从内存剪贴板落到当前页，换 id + 错位；粘贴后把新形状写回剪贴板，
  // 连续 Ctrl+V 才会一枚比一枚再错开（v0.264 之前每枚都落在同一个 0.04 上）。
  const pasteShape = () => {
    const clip = shapeClipRef.current
    if (!clip) return
    const copy = cloneShapeForPaste(clip, newId())
    editSlide(cur, (s) => {
      s.shapes = [...(s.shapes ?? []), copy]
    })
    shapeClipRef.current = copy
    setShapeClip(copy)
    setSelShape(copy.id)
    done.show([], '已粘贴形状')
  }

  // 层级（v0.108）：数组序 = 层叠序（后画在上），与 pptx spTree 文档序同语义；
  // 「上一层」即向数组尾挪一格
  const moveShape = (sid: string, dir: -1 | 1) =>
    editSlide(cur, (s) => {
      const arr = [...(s.shapes ?? [])]
      const i = arr.findIndex((x) => x.id === sid)
      const j = i + dir
      if (i < 0 || j < 0 || j >= arr.length) return
      ;[arr[i], arr[j]] = [arr[j], arr[i]]
      s.shapes = arr
    })

  // v0.286：置顶/置底。先看数组引用：已在目标端/找不到就不进 editSlide，
  // 免得和 moveShape 的边界一样留下一步空历史。
  const moveShapeEdge = (sid: string, edge: 'front' | 'back') => {
    const slide = deckRef.current.slides[cur]
    const arr = slide?.shapes ?? []
    const next = moveShapeToEdge(arr, sid, edge)
    if (next === arr) return
    editSlide(cur, (s) => {
      s.shapes = next
    })
  }

  const alignShapeTo = (sid: string, align: PageAlign) => {
    const slide = deckRef.current.slides[cur]
    const sh = slide?.shapes?.find((x) => x.id === sid)
    if (!sh) return
    const { x, y } = alignedShapeXY(sh, align)
    if (Math.abs(x - sh.x) < 1e-9 && Math.abs(y - sh.y) < 1e-9) return
    patchShape(sid, { x, y })
  }

  // 播放顺序（v0.115）：揭示序是独立的一列外键，拖动它不必动形状数组——
  // 层叠序（数组序）与揭示序在 PowerPoint 里本来就是两件事，这里第一次分开记
  const moveRevealItem = (from: number, delta: number) =>
    editSlide(cur, (s) => {
      const items = revealOrder(s)
      const to = from + delta
      if (to < 0 || to >= items.length) return
      ;[items[from], items[to]] = [items[to], items[from]]
      s.animOrder = writeAnimOrder(s, items)
    })

  const resetRevealOrder = () => editSlide(cur, (s) => (s.animOrder = undefined))

  // v0.206 右键菜单执行：唯一碰编辑状态的地方，条目表在 lib 里是纯函数。
  // 一律走 edit/editSlide（会标脏触发自动保存），不裸 setDeck。
  const runCtx = (id: string, c: { shapeId: string | null; isChart: boolean; isText: boolean }) => {
    const sid = c.shapeId
    switch (id) {
      case 'editText':
        if (sid && (c.isText || c.isChart)) {
          setEditingShape((v) => (v === sid ? null : sid))
          if (c.isChart) setChartCsvFor(sid)
        }
        break
      case 'copyShape': if (sid) copyShape(sid); break
      case 'cutShape': if (sid) cutShape(sid); break
      case 'duplicate': if (sid) duplicateShape(sid); break
      case 'delete': if (sid) removeShape(sid); break
      case 'layerUp': if (sid) moveShape(sid, 1); break
      case 'layerDown': if (sid) moveShape(sid, -1); break
      case 'layerFront': if (sid) moveShapeEdge(sid, 'front'); break
      case 'layerBack': if (sid) moveShapeEdge(sid, 'back'); break
      case 'chartData': if (sid && c.isChart) setChartCsvFor(sid); break
      case 'addText': addTextBox(); break
      case 'addTable': addTable(); break
      case 'addChart': addChart(); break
      case 'paste': pasteShape(); break
      case 'find': setShowFind(true); break
      case 'prevSlide': setCur((v) => Math.max(0, v - 1)); break
      case 'nextSlide': setCur((v) => Math.min(deck.slides.length - 1, v + 1)); break
    }
  }

  // v0.290：缩略图右键执行口。目标页下标在打开菜单时已快照，执行不再看 cur。
  const runSlideCtx = (id: string, index: number) => {
    const total = deckRef.current.slides.length
    if (index < 0 || index >= total) return
    switch (id) {
      case 'duplicateSlide': duplicateSlideAt(index); break
      case 'deleteSlide': removeSlideAt(index); break
      case 'moveSlideUp': moveSlideToIndex(index, index - 1); break
      case 'moveSlideDown': moveSlideToIndex(index, index + 1); break
      case 'moveSlideFront': moveSlideToIndex(index, 0); break
      case 'moveSlideBack': moveSlideToIndex(index, total - 1); break
    }
  }

  const shapePointerDown = (e: React.PointerEvent, sh: SlideShape, mode: 'move' | 'resize') => {
    if (editingShape === sh.id) return // 正在改文字的框不拖
    e.stopPropagation()
    const el = stageRef.current
    if (!el) return
    shapeGateRef.current?.cancel()
    const gate = createFrameGate<{ x: number; y: number }>((pt) => {
      const d = dragRef.current
      if (!d) return
      const cl = (v: number, lo: number, hi: number) =>
        Math.min(hi, Math.max(lo, Math.round(v * 1000) / 1000))
      const dx = (pt.x - d.sx) / d.stage.width
      const dy = (pt.y - d.sy) / d.stage.height
      if (d.mode === 'move')
        patchShapeOn(d.slide, d.id, { x: cl(d.ox + dx, -0.5, 1.5), y: cl(d.oy + dy, -0.5, 1.5) }, 'shape.drag')
      else patchShapeOn(d.slide, d.id, { w: cl(d.ow + dx, 0.03, 2), h: cl(d.oh + dy, 0.02, 2) }, 'shape.drag')
    })
    shapeGateRef.current = gate
    dragRef.current = {
      id: sh.id,
      slide: cur,
      mode,
      sx: e.clientX,
      sy: e.clientY,
      ox: sh.x,
      oy: sh.y,
      ow: sh.w,
      oh: sh.h,
      stage: el.getBoundingClientRect(),
    }
    setSelShape(sh.id)
    ;(e.currentTarget as HTMLElement).setPointerCapture(e.pointerId)
  }

  const shapePointerMove = (e: React.PointerEvent) => {
    if (!dragRef.current) return
    shapeGateRef.current?.push({ x: e.clientX, y: e.clientY })
  }

  const shapePointerUp = () => {
    const gate = shapeGateRef.current
    shapeGateRef.current = null
    gate?.flush()
    dragRef.current = null
  }

  // v0.186：母版占位框是**第二套**拖拽状态机——它不是 SlideShape，没有 id 可供
  // patchShape 按 id 更新，落点是 deck.master 的 titleRect / bodyRect 两枚键。
  // 换算与钳制都在 lib/master-rect.ts，这里只负责把指针位移折成比例再写回。
  const masterDragRef = useRef<{
    kind: PlaceholderKind
    mode: DragMode
    sx: number
    sy: number
    from: MasterRect
    stage: DOMRect
  } | null>(null)

  const masterPointerDown = (e: React.PointerEvent, kind: PlaceholderKind, mode: DragMode) => {
    e.stopPropagation() // 别让舞台的 onPointerDown 把这次拖拽当成「点空白」
    const stage = stageRef.current
    if (!stage) return
    masterGateRef.current?.cancel()
    const gate = createFrameGate<{ x: number; y: number }>((pt) => {
      const d = masterDragRef.current
      if (!d) return
      const dx = (pt.x - d.sx) / d.stage.width
      const dy = (pt.y - d.sy) / d.stage.height
      const next = dragRect(d.from, d.mode, dx, dy)
      const key = RECT_KEY[d.kind]
      // 复用 v0.182 的母版写入唯一出口：withMaster 换 master 引用，
      // memo 化的缩略图与放映才会重渲染；v0.273 起不再克隆全部 slides。
      patchMaster({ [key]: next }, 'master.drag')
    })
    masterGateRef.current = gate
    masterDragRef.current = {
      kind,
      mode,
      sx: e.clientX,
      sy: e.clientY,
      from: rectFor(deck.master, kind),
      stage: stage.getBoundingClientRect(),
    }
    ;(e.currentTarget as HTMLElement).setPointerCapture(e.pointerId)
  }

  const masterPointerMove = (e: React.PointerEvent) => {
    if (!masterDragRef.current) return
    masterGateRef.current?.push({ x: e.clientX, y: e.clientY })
  }

  const masterPointerUp = () => {
    const gate = masterGateRef.current
    masterGateRef.current = null
    gate?.flush()
    masterDragRef.current = null
  }

  // 选中形状时 Del/Backspace 删除、方向键微调、Ctrl+D 再制（焦点在输入控件里时不劫持按键）
  useEffect(() => {
    if (!selShape || present) return
    const onKey = (e: KeyboardEvent) => {
      const el = document.activeElement as HTMLElement | null
      const tag = (el?.tagName ?? '').toLowerCase()
      if (tag === 'input' || tag === 'textarea' || tag === 'select' || el?.isContentEditable === true) return
      if (e.key === 'Delete' || e.key === 'Backspace') {
        removeShape(selShape)
        e.preventDefault()
        return
      }
      // Ctrl/Alt+方向键留给浏览器与系统（切换标签、窗口管理），只有裸方向键与
      // Shift+方向键微调形状；Shift 走十倍步长。
      const nudge = nudgeDelta(e.key, e.shiftKey)
      if (nudge && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault()
        nudgeShape(selShape, nudge.dx, nudge.dy)
        return
      }
      if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 'd') {
        e.preventDefault()
        duplicateShapeRef.current(selShape)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
    // nudgeShape 走函数式更新、duplicateShapeRef 每次渲染刷新，二者都不吃 deck 快照
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selShape, cur, present])

  // v0.264：形状剪贴板键盘化。Ctrl+C/X 只对选中形状生效；Ctrl+V 只要求剪贴板
  // 有货——「先点空白取消选中、再粘」是正常流程，所以粘贴这一段不要求 selShape。
  // 输入控件里的 C/X/V 是文本编辑，全部让给浏览器。
  useEffect(() => {
    if (!loaded || present) return
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey) return
      const k = e.key.toLowerCase()
      if (k !== 'c' && k !== 'x' && k !== 'v' && k !== 'd') return
      const el = document.activeElement as HTMLElement | null
      const tag = (el?.tagName ?? '').toLowerCase()
      if (tag === 'input' || tag === 'textarea' || tag === 'select' || el?.isContentEditable === true) return
      if (k === 'd') {
        // 选中形状时 Ctrl+D 仍是「再制形状」（另一个 effect 负责）；空白选区时复制整页
        if (selShape) return
        e.preventDefault()
        duplicateCurrentSlideRef.current()
        return
      }
      if (k === 'v') {
        if (!shapeClipRef.current) return
        e.preventDefault()
        pasteShape()
        return
      }
      if (!selShape) return
      e.preventDefault()
      if (k === 'x') cutShape(selShape)
      else copyShape(selShape)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
    // 剪贴板内容走 shapeClipRef；cur/selShape 变了要按新页/新选区重挂
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loaded, present, cur, selShape])

  // 换页/换选中页时收起形状选区与文字编辑态
  useEffect(() => {
    setSelShape(null)
    setEditingShape(null)
  }, [cur])

  if (!loaded) {
    return (
      <div className="editor-pane">
        <div className="editor-toolbar">
          {status && (
            <span className="editor-status" title={statusTip(status)}>
              {statusText(status)}
            </span>
          )}
        </div>
        <div className="ppt-loading" title={status ? statusTip(status) : undefined}>
          {status ? statusText(status) : '正在加载…'}
        </div>
      </div>
    )
  }

  const t = themeOf(deck.theme)
  const m = deck.master
  const fgColor = m?.bodyColor ?? t.fg
  const accentColor = m?.titleColor ?? t.accent
  const stageStyle: CSSProperties = {
    ...(m?.bgImage
      ? {
          backgroundImage: `url(${m.bgImage})`,
          backgroundSize: 'cover',
          backgroundPosition: 'center',
          color: fgColor,
        }
      : { background: slide.bg ?? m?.bg ?? t.bg, color: fgColor }),
    // v0.178：屏幕缩放只落在这张 DOM 上。deckToPptxBytes 与离屏 .ppt-print-page
    // 都不读它，放映用的是另一棵 StaticSlide，所以导出/放映天然 100%
    ...stageZoomStyle(zoom),
  }

  // v0.185：自动缩放两档，与 PDF 共用 fitZoom。舞台被 CSS zoom 等比缩放，
  // 所以 getBoundingClientRect() 要除回当前 zoom 才是**未缩放**的页面尺寸；
  // 容器扣掉 .ppt-stage-wrap 的 26px padding（CSS 常量，改 CSS 要同步这一处）。
  // Impress 是档位制下拉，自动值落到最近一档，免得 select 里出现没有的百分比
  const fitTo = (mode: FitMode) => {
    const stage = stageRef.current
    const wrap = stageWrapRef.current
    if (!stage || !wrap || zoom <= 0) return
    const r = stage.getBoundingClientRect()
    const z = fitZoom(r.width / zoom, r.height / zoom, wrap.clientWidth, wrap.clientHeight, mode, 26)
    setZoom(nearestZoomStep(z))
  }

  // 播放顺序那一列（v0.115）：正文逐条与带动画的形状各一票，次序在这一份数组里
  const seqItems = slide ? revealOrder(slide) : []

  return (
    <div className="editor-pane">
      <input
        ref={fileRef}
        type="file"
        accept="image/*"
        style={{ display: 'none' }}
        onChange={(e) => {
          void pickImage(e.target.files?.[0])
          e.target.value = ''
        }}
      />
      <div className="editor-toolbar">
        <button type="button" className="tool-btn" onClick={() => save(false)}>保存</button>
        <button type="button" className="tool-btn" onClick={() => save(true)}>另存为…</button>
        <button type="button" className="tool-btn" onClick={() => void exportPptx()}>导出 pptx…</button>
        <button type="button" className="tool-btn" onClick={() => void exportPdf()} title="每张幻灯片一页横向输出">导出 PDF</button>
        <span className="tool-sep" />
        {/* v0.261：编辑历史。离散动作一步一条；连续输入/拖动按 700ms 窗口合并成一步 */}
        <button type="button" className="tool-btn" onClick={undo} disabled={!hist.canUndo()} title="撤销（Ctrl+Z）">
          ↶ 撤销
        </button>
        <button type="button" className="tool-btn" onClick={redo} disabled={!hist.canRedo()} title="重做（Ctrl+Shift+Z / Ctrl+Y）">
          ↷ 重做
        </button>
        <button type="button"
          className={`tool-btn${showFind ? ' tool-btn-primary' : ''}`}
          onClick={() => (showFind ? frClose() : setShowFind(true))}
          title="查找替换（Ctrl+F / Ctrl+H）"
        >
          查找替换
        </button>
        <button type="button"
          className={`tool-btn${animBrush ? ' tool-btn-primary' : ''}`}
          onClick={brushStart}
          title="动画刷：复制本页的切页 / 要点动画设置，再点缩略图刷到那一页（Esc 取消）"
        >
          动画刷
        </button>
        {animBrush && (
          <button type="button"
            className="tool-btn"
            onClick={() => {
              brushApply(deck.slides.map((_, i) => i))
              setAnimBrush(null)
            }}
            title="把复制的动画设置刷到全部页"
          >
            刷到全部页
          </button>
        )}
        <span className="tool-sep" />
        <select
          className="tool-select"
          value=""
          onChange={(e) => {
            if (e.target.value) addSlide(e.target.value as SlideLayout)
          }}
        >
          <option value="">＋ 新增幻灯片</option>
          <option value="title">标题页</option>
          <option value="bullets">内容页</option>
          <option value="image">图片页</option>
          <option value="blank">空白页</option>
        </select>
        <button type="button" className="tool-btn" onClick={() => moveSlide(-1)} title="上移">↑</button>
        <button type="button" className="tool-btn" onClick={() => moveSlide(1)} title="下移">↓</button>
        <button type="button" className="tool-btn" onClick={duplicateCurrentSlide} title="在当前页后复制一页：文字/形状/备注/动画都带走，形状换新 id（Ctrl+D，未选中形状时）">复制页</button>
        <button type="button" className="tool-btn" onClick={removeSlide} title="删除本页">删页</button>
        <button type="button" className="tool-btn" onClick={addTextBox} title="在页面上加一个可自由拖动/缩放的文本框（画布层，随 pptx 往返）">
          ＋文本框
        </button>
        <button type="button"
          className="tool-btn"
          onClick={addTable}
          title="在页面上加一张可拖动/缩放的表格（导出为 PowerPoint 原生表格，对方还能继续编辑）"
        >
          ＋表格
        </button>
        <button type="button"
          className="tool-btn"
          onClick={addChart}
          title="在页面上加一张图表（柱/条/线/饼/面积；导出落图片，数据留在 .opd 里随时可改）"
        >
          ＋图表
        </button>
        <span className="tool-sep" />
        <select
          className="tool-select"
          value={deck.theme}
          onChange={(e) => edit((d) => (d.theme = e.target.value))}
        >
          {THEMES.map((th) => (
            <option key={th.id} value={th.id}>主题 · {th.name}</option>
          ))}
        </select>
        <select
          className="tool-select"
          value={slide.transition ?? ''}
          onChange={(e) =>
            editSlide(cur, (s) => {
              s.transition = (e.target.value || undefined) as SlideTransition | undefined
            })
          }
          title="本页切页动画"
        >
          <option value="">切换 · 无</option>
          {(Object.entries(TRANSITION_NAMES) as [SlideTransition, string][]).map(([k, n]) => (
            <option key={k} value={k}>切换 · {n}</option>
          ))}
        </select>
        <select
          className="tool-select"
          value={slide.anim ?? ''}
          onChange={(e) =>
            editSlide(cur, (s) => {
              const v = (e.target.value || undefined) as BulletAnim | undefined
              if (v !== s.anim) {
                s.animDir = undefined
                s.exitAnim = undefined
              }
              if (v === 'fade' || !v) s.animDir = undefined
              s.anim = v
            })
          }
          title="本页要点逐条入场动画（放映时点击逐条揭示）"
        >
          <option value="">逐条 · 无</option>
          {(Object.entries(BULLET_ANIM_NAMES) as [BulletAnim, string][]).map(([k, n]) => (
            <option key={k} value={k}>逐条 · {n}</option>
          ))}
        </select>
        {slide.anim && slide.anim !== 'fade' && (
          <select
            className="tool-select"
            value={slide.animDir ?? 'bottom'}
            onChange={(e) =>
              editSlide(cur, (s) => {
                s.animDir = e.target.value as AnimDir
              })
            }
            title="逐条入场方向（导出映射 PowerPoint presetSubtype 与位移/擦除方向）"
          >
            {(Object.entries(ANIM_DIR_NAMES) as [AnimDir, string][]).map(([k, n]) => (
              <option key={k} value={k}>{n}</option>
            ))}
          </select>
        )}
        {slide.anim && (
          <select
            className="tool-select"
            value={slide.exitAnim ?? ''}
            onChange={(e) =>
              editSlide(cur, (s) => {
                s.exitAnim = (e.target.value || undefined) as BulletExit | undefined
              })
            }
            title="逐条出场：揭示满后每击退一条（导出为 PowerPoint exit clickEffect）"
          >
            <option value="">出场 · 无</option>
            {(Object.entries(BULLET_EXIT_NAMES) as [BulletExit, string][]).map(([k, n]) => (
              <option key={k} value={k}>出场 · {n}</option>
            ))}
          </select>
        )}
        {/* v0.141：入场时长。此前模型有槽而界面没有入口——导入进来的时长原样带回，
            但用户手改不了；未设 = 导出 500ms（PowerPoint 的默认） */}
        {slide.anim && (
          <label className="tool-num" title="逐条入场时长（毫秒；未设 = 500，随 pptx cTn@dur 往返）">
            入场
            <input
              className="tool-num-input"
              type="number"
              min={50}
              max={600000}
              step={50}
              value={slide.animDur ?? ''}
              onChange={(e) =>
                editSlide(cur, (s) => {
                  const v = Number(e.target.value)
                  s.animDur = Number.isFinite(v) && v >= 50 ? Math.min(600000, Math.round(v)) : undefined
                }, 'slide.animDur')
              }
            />
            毫秒
          </label>
        )}
        {/* v0.141：点击换页开关。文件里 advClick="0" 的页以前一改就变回「点击就翻」——
            现在有开关，缺省（未设）与「开」在文件里同义，关掉才写 0 */}
        <button type="button"
          className={`tool-btn${slide.advClick === false ? '' : ' tool-btn-primary'}`}
          onClick={() =>
            editSlide(cur, (s) => {
              s.advClick = s.advClick === false ? undefined : false
            })
          }
          title="点击换页：关掉之后这一页只能等自动换页（导出为 advClick=0）"
        >
          点击换页{slide.advClick === false ? ' · 关' : ''}
        </button>
        {/* v0.115：揭示序可调。只有 ≥2 项时才给入口——一项的次序没有可排的东西 */}
        {seqItems.length > 1 && (
          <button type="button"
            className={`tool-btn${showSequence ? ' tool-btn-primary' : ''}`}
            onClick={() => setShowSequence((v) => !v)}
            title="调整本页逐条播放的先后（正文逐条与形状各占一票，随 pptx 往返）"
          >
            播放顺序 {seqItems.length}
          </button>
        )}
        <button type="button"
          className={`tool-btn${showMaster ? ' tool-btn-primary' : ''}`}
          onClick={() => setShowMaster((v) => !v)}
          title="母版背景与配色：整份 deck 生效，随 .opd 与 pptx 往返"
        >
          母版配色
        </button>
        <button type="button"
          className={`tool-btn${showPlaceholders ? ' tool-btn-primary' : ''}`}
          onClick={() => setShowPlaceholders((v) => !v)}
          title="母版占位框：显示标题与正文两枚占位矩形，拖动平移、右下角缩放；改动写回母版，导出 pptx / PDF 与放映跟随"
        >
          占位框
        </button>
        <label className="tool-num" title="放映时到秒自动换页；随 pptx advTm 往返">
          换页
          <input
            className="tool-num-input"
            type="number"
            min={1}
            max={3600}
            value={slide.autoAdvance ?? ''}
            onChange={(e) =>
              editSlide(cur, (s) => {
                const v = Number(e.target.value)
                s.autoAdvance = Number.isFinite(v) && v > 0 ? Math.min(3600, Math.round(v)) : undefined
              }, 'slide.autoAdvance')
            }
          />
          秒
        </label>
        <button type="button"
          className="tool-btn tool-btn-primary"
          onClick={() => startPresent('current')}
          title="从当前页开始放映（F5 从头，Shift+F5 从当前页）"
        >
          放映
        </button>
        <span className="tool-sep" />
        {/* v0.178：七档刻度，与 Writer 的视图缩放同一份定义；只改屏幕，打印/导出/放映按 100% */}
        <span className="ppt-zoom" title="视图缩放：只改屏幕上的舞台，导出 pptx/PDF 与放映始终按 100%；也可在舞台区按 Ctrl+滚轮">
          <button type="button" className="tool-btn" onClick={() => setZoom((z) => zoomStep(z, -1))} title="缩小一档">−</button>
          <select
            className="tool-select"
            value={String(zoom)}
            onChange={(e) => setZoom(clampZoom(Number(e.target.value)))}
          >
            {ZOOM_STEPS.map((s) => (
              <option key={s} value={s}>{zoomPct(s)}</option>
            ))}
          </select>
          <button type="button" className="tool-btn" onClick={() => setZoom((z) => zoomStep(z, 1))} title="放大一档">＋</button>
          <button type="button" className="tool-btn" onClick={() => setZoom(1)} title="回到 100%">100%</button>
          <button type="button" className="tool-btn" onClick={() => fitTo('width')} title="适合页宽：按幻灯片宽铺满舞台区">↔</button>
          <button type="button" className="tool-btn" onClick={() => fitTo('page')} title="适合整页：幻灯片连高一起装下">⤢</button>
        </span>
        {status && (
          <span className="editor-status" title={statusTip(status)}>
            {statusText(status)}
          </span>
        )}
        {!status && autoSavedAt && (
          <span className="editor-status" title={autoOkTip(auto)}>
            已自动保存 {autoSavedAt.toLocaleTimeString()}
          </span>
        )}
        {animBrush && (
          <span className="editor-hint">
            动画刷：{slideAnimSummary(animBrush)} · 点缩略图刷到那一页 / Esc 取消
          </span>
        )}
        <span className="editor-hint">存档 .opd · 导入/导出 pptx (ECMA-376) · 生成: pptxgenjs (MIT)</span>
      </div>

      {showFind && (
        <div className="doc-toolbar doc-fr-panel" style={{ flexWrap: 'wrap', gap: 6, padding: '6px 10px' }}>
          <input
            ref={frInputRef}
            className="tb-input"
            style={{ width: 180 }}
            placeholder="查找…"
            value={frQuery}
            onChange={(e) => { setFrQuery(e.target.value); setFrIdx(0) }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') { e.preventDefault(); frGoto(e.shiftKey ? frIdx - 1 : frIdx + 1) }
              if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); frClose() }
            }}
          />
          <input
            className="tb-input"
            style={{ width: 180 }}
            placeholder="替换为…"
            value={frRep}
            onChange={(e) => setFrRep(e.target.value)}
          />
          <button type="button"
            className={`tool-btn tool-btn-mini${frCase ? ' tool-btn-primary' : ''}`}
            onClick={() => { setFrCase((v) => !v); setFrIdx(0) }}
            title="区分大小写"
          >
            Aa
          </button>
          <span className="editor-status">
            {frQuery
              ? (frHits.length
                  ? `${Math.min(frIdx + 1, frHits.length)}/${frHits.length}${frHits.length >= PPT_FIND_CAP ? '（封顶）' : ''}`
                  : '无命中')
              : '输入关键词'}
          </span>
          <button type="button" className="tool-btn tool-btn-mini" disabled={!frHits.length} onClick={() => frGoto(frIdx - 1)}>↑</button>
          <button type="button" className="tool-btn tool-btn-mini" disabled={!frHits.length} onClick={() => frGoto(frIdx + 1)}>↓</button>
          <button type="button" className="tool-btn tool-btn-mini" disabled={!frHits.length} onClick={frReplaceOne}>替换</button>
          <button type="button" className="tool-btn tool-btn-mini" disabled={!frHits.length} onClick={frReplaceEvery}>全部替换</button>
          <button type="button" className="tool-btn tool-btn-mini" onClick={frClose}>关闭</button>
          {frHits.length > 0 && frHits[frIdx] && (
            <span className="editor-hint" style={{ flexBasis: '100%' }}>
              {pptMatchLabel(frHits[frIdx])} · 「{frHits[frIdx].preview}」
            </span>
          )}
        </div>
      )}

      {ctxMenu && (() => {
        const menuCtx = {
          onShape: ctxMenu.shapeId !== null,
          isChart: ctxMenu.isChart,
          isText: ctxMenu.isText,
          editing: ctxMenu.shapeId !== null && editingShape === ctxMenu.shapeId,
          hasClipboard: shapeClip !== null,
          hasPrev: cur > 0,
          hasNext: cur < deck.slides.length - 1,
        }
        const items: CtxItem[] = pptContextItems(menuCtx)
        const pos = clampMenuPos(ctxMenu.x, ctxMenu.y, window.innerWidth, window.innerHeight)
        return (
          <div className="doc-ctx-menu" style={{ left: pos.x, top: pos.y }}>
            {items.map((it) => it.separator ? (
              <div key={it.id} className="doc-ctx-sep" />
            ) : (
              <button type="button"
                key={it.id}
                className="doc-ctx-item"
                disabled={it.disabled}
                onClick={() => {
                  setCtxMenu(null)
                  runCtx(it.id, ctxMenu)
                }}
              >
                {it.label}
              </button>
            ))}
          </div>
        )
      })()}

      {thumbCtx && (() => {
        const total = deck.slides.length
        const items: CtxItem[] = pptSlideContextItems({ index: thumbCtx.index, total })
        const pos = clampMenuPos(thumbCtx.x, thumbCtx.y, window.innerWidth, window.innerHeight)
        return (
          <div
            className="doc-ctx-menu ppt-thumb-ctx"
            style={{ left: pos.x, top: pos.y }}
            onContextMenu={(e) => e.preventDefault()}
          >
            <div className="ppt-thumb-ctx-head">第 {thumbCtx.index + 1} 页 · 共 {total} 页</div>
            {items.map((it) => it.separator ? (
              <div key={it.id} className="doc-ctx-sep" />
            ) : (
              <button type="button"
                key={it.id}
                className="doc-ctx-item"
                disabled={it.disabled}
                onClick={() => {
                  const index = thumbCtx.index
                  setThumbCtx(null)
                  runSlideCtx(it.id, index)
                }}
              >
                {it.label}
              </button>
            ))}
          </div>
        )
      })()}

      {showSequence && seqItems.length > 0 && (
        <div className="ppt-seq-panel">
          <span className="ppt-seq-label">播放顺序</span>
          {seqItems.map((it, i) => (
            <span className="ppt-seq-item" key={revealItemKey(it)}>
              <span className="ppt-seq-no">{i + 1}</span>
              <span className="ppt-seq-name" title="这一票在放映第几击上出场">{revealName(slide, it)}</span>
              <button type="button"
                className="tool-btn tool-btn-mini"
                title="提前一击"
                disabled={i === 0}
                onClick={() => moveRevealItem(i, -1)}
              >
                ↑
              </button>
              <button type="button"
                className="tool-btn tool-btn-mini"
                title="推后一击"
                disabled={i === seqItems.length - 1}
                onClick={() => moveRevealItem(i, 1)}
              >
                ↓
              </button>
            </span>
          ))}
          <button type="button" className="tool-btn tool-btn-mini" onClick={resetRevealOrder} title="退回默认序（正文逐条在前、形状按层叠序在后）">
            默认序
          </button>
          <span className="ppt-seq-hint">放映按这一列先后揭示，导出各占 PowerPoint 一枚 clickEffect</span>
        </div>
      )}

      {/* v0.182：母版配色。复用播放顺序面板的样式与形状，写入统一走 patchMaster */}
      {showMaster && (
        <div className="ppt-seq-panel">
          <span className="ppt-seq-label">母版背景 / 配色</span>
          <input
            ref={masterBgRef}
            type="file"
            accept="image/*"
            style={{ display: 'none' }}
            onChange={(e) => {
              const f = e.target.files?.[0]
              e.target.value = ''
              // 别走 pickImage（那个写单页 s.image）；这里只写 deck.master.bgImage
              if (f) void fileToDataUri(f).then((uri) => patchMaster({ bgImage: uri }))
            }}
          />
          <label className="ppt-seq-item" title="母版底色；单页背景会盖住它">
            底色
            <input
              type="color"
              className="ppt-shape-color"
              value={hexOr(m?.bg, stageColors(deck).bg)}
              onChange={(e) => patchMaster({ bg: e.target.value })}
            />
          </label>
          <label className="ppt-seq-item" title="标题与强调色">
            标题色
            <input
              type="color"
              className="ppt-shape-color"
              value={hexOr(m?.titleColor, stageColors(deck).accent)}
              onChange={(e) => patchMaster({ titleColor: e.target.value })}
            />
          </label>
          <label className="ppt-seq-item" title="正文文字色">
            正文色
            <input
              type="color"
              className="ppt-shape-color"
              value={hexOr(m?.bodyColor, stageColors(deck).fg)}
              onChange={(e) => patchMaster({ bodyColor: e.target.value })}
            />
          </label>
          <button type="button" className="tool-btn tool-btn-mini" onClick={() => masterBgRef.current?.click()}>
            背景图…
          </button>
          <button type="button"
            className="tool-btn tool-btn-mini"
            disabled={!m?.bgImage}
            onClick={() => patchMaster({ bgImage: undefined })}
          >
            清除背景图
          </button>
          <button type="button"
            className="tool-btn tool-btn-mini"
            title="去掉母版四色，回落到当前主题"
            onClick={() =>
              patchMaster({ bg: undefined, bgImage: undefined, titleColor: undefined, bodyColor: undefined })
            }
          >
            恢复主题
          </button>
          <span className="ppt-seq-hint">
            整份 deck 生效；背景图会盖住纯色底色，占位矩形用「占位框」按钮拖动编辑
          </span>
          <span className="ppt-seq-label">第 {cur + 1} 页单独底色</span>
          <label className="ppt-seq-item" title="本页背景覆盖母版底色；随 pptx/opd 往返，导出为逐页 bg">
            本页底色
            <input
              type="color"
              className="ppt-shape-color"
              value={hexOr(deck.slides[cur]?.bg, m?.bg ?? stageColors(deck).bg)}
              onChange={(e) => editSlide(cur, (s) => { s.bg = e.target.value }, 'slide.bg')}
            />
          </label>
          <button type="button"
            className="tool-btn tool-btn-mini"
            disabled={!deck.slides[cur]?.bg}
            onClick={() => editSlide(cur, (s) => { s.bg = undefined })}
          >
            清除本页底色
          </button>
        </div>
      )}

      <div className="ppt-body">
        <div className="ppt-sidebar" ref={sidebarRef}>
          <div className="ppt-thumb-filter" title="按页内文字筛选缩略图：标题/正文/备注/形状/表格/图表，只隐藏不匹配项，不改页序或页号">
            <input
              className="tb-input"
              type="text"
              placeholder="筛选页内文字"
              aria-label="筛选页内文字"
              value={thumbQuery}
              onChange={(e) => setThumbQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  e.preventDefault()
                  e.stopPropagation()
                  setThumbQuery('')
                }
              }}
            />
            {thumbFiltering && (
              <div className="ppt-thumb-filter-meta">
                <span className="ppt-thumb-count">命中 {thumbMatches.size}/{deck.slides.length}</span>
                <button
                  className="ppt-thumb-filter-clear"
                  type="button"
                  title="清空页内文字筛选"
                  onClick={() => setThumbQuery('')}
                >
                  清空
                </button>
              </div>
            )}
          </div>
          {thumbFiltering && thumbMatches.size === 0 && (
            <div className="ppt-thumb-empty">没有匹配的页内文字</div>
          )}
          {deck.slides.map((s, i) => (
            <div
              key={s.id}
              data-slide-index={i}
              draggable={!animBrush}
              title={animBrush ? undefined : '拖动调整页序；右键复制/删除/移动；也可用 ↑/↓'}
              className={`ppt-thumb${i === cur ? ' ppt-thumb-active' : ''}${
                dragOver === i && dragFrom !== null && dragFrom !== i ? ' ppt-thumb-drop' : ''
              }${thumbFiltering && !thumbMatches.has(i) ? ' ppt-thumb-hidden' : ''}`}
              onContextMenu={(e) => {
                e.preventDefault()
                e.stopPropagation()
                if (present || animBrush) return
                setCtxMenu(null)
                setThumbCtx({ x: e.clientX, y: e.clientY, index: i })
              }}
              onDragStart={(e) => {
                if (animBrush) {
                  e.preventDefault()
                  return
                }
                dragFromRef.current = i
                setDragFrom(i)
                setDragOver(i)
                e.dataTransfer.effectAllowed = 'move'
                e.dataTransfer.setData('text/plain', String(i))
              }}
              onDragOver={(e) => {
                if (dragFromRef.current === null) return
                e.preventDefault()
                e.dataTransfer.dropEffect = 'move'
                if (dragFromRef.current !== i) suppressThumbClickUntilRef.current = performance.now() + 300
                setDragOver(i)
              }}
              onDrop={(e) => {
                const from = dragFromRef.current
                if (from === null) return
                e.preventDefault()
                suppressThumbClickUntilRef.current = performance.now() + 300
                dragFromRef.current = null
                setDragFrom(null)
                setDragOver(null)
                moveSlideToIndex(from, i)
              }}
              onDragEnd={() => {
                dragFromRef.current = null
                setDragFrom(null)
                setDragOver(null)
              }}
              onClick={() => {
                // drop 后部分 WebView 会补发 click；300ms 内不接受，免得把选中页抢到落点
                if (performance.now() < suppressThumbClickUntilRef.current) return
                // 刷子模式：点缩略图是「刷到这一页」，不是单纯切页；刷完顺手跳过去
                if (animBrush) {
                  brushApply([i])
                  setAnimBrush(null)
                }
                setCur(i)
              }}
            >
              <span className="ppt-thumb-no">{i + 1}</span>
              <div className="ppt-thumb-mini">
                <StaticSlide slide={s} themeId={deck.theme} master={deck.master} />
              </div>
            </div>
          ))}
        </div>

        <div className="ppt-stage-wrap" ref={stageWrapRef}>
          <div
            ref={stageRef}
            className="ppt-stage"
            style={stageStyle}
            onPointerDown={() => {
              setSelShape(null)
              setEditingShape(null)
            }}
            onContextMenu={(e) => {
              e.preventDefault()
              setThumbCtx(null)
              setCtxMenu({ x: e.clientX, y: e.clientY, shapeId: null, isChart: false, isText: false })
            }}
          >
            {/* v0.186：母版占位框。百分比定位相对 .ppt-stage 自身，随舞台内联 zoom
                一起缩放；拖动/缩放都写回 deck.master，导出与放映走的是同一份矩形 */}
            {showPlaceholders &&
              (['title', 'body'] as const).map((kind) => (
                <div
                  key={kind}
                  className={`ppt-master-rect ppt-master-rect-${kind}`}
                  style={{ ...rectStyle(rectFor(deck.master, kind)), zIndex: 50 }}
                  onPointerDown={(e) => masterPointerDown(e, kind, 'move')}
                  onPointerMove={masterPointerMove}
                  onPointerUp={masterPointerUp}
                  title={`母版${kind === 'title' ? '标题' : '正文'}占位框：拖动平移，右下角手柄缩放`}
                >
                  <span className="ppt-master-rect-tag">
                    {kind === 'title' ? '标题占位' : '正文占位'}
                  </span>
                  <span
                    className="ppt-master-rect-handle"
                    onPointerDown={(e) => masterPointerDown(e, kind, 'resize')}
                    onPointerMove={masterPointerMove}
                    onPointerUp={masterPointerUp}
                  />
                </div>
              ))}
            {slide.layout === 'title' ? (
              <div className="ppt-edit-title-wrap">
                <textarea
                  className="ppt-edit-title"
                  style={{ color: accentColor }}
                  value={slide.title}
                  placeholder="演示文稿标题"
                  rows={2}
                  onChange={(e) => editSlide(cur, (s) => (s.title = e.target.value), 'slide.title')}
                />
                <textarea
                  className="ppt-edit-sub"
                  style={{ color: fgColor }}
                  value={slide.body}
                  placeholder="副标题 / 日期 / 作者"
                  rows={2}
                  onChange={(e) => editSlide(cur, (s) => (s.body = e.target.value), 'slide.body')}
                />
              </div>
            ) : (
              <>
                <textarea
                  className="ppt-edit-head"
                  style={{ color: accentColor, borderColor: accentColor }}
                  value={slide.title}
                  placeholder={LAYOUT_NAMES[slide.layout] === '空白页' ? '（空白页标题，可留空）' : '本页标题'}
                  rows={1}
                  onChange={(e) => editSlide(cur, (s) => (s.title = e.target.value), 'slide.title')}
                />
                <div className="ppt-edit-content">
                  {slide.layout === 'image' && (
                    <div className="ppt-edit-img-col">
                      {slide.image ? (
                        <img className="ppt-edit-img" src={slide.image} alt="" />
                      ) : (
                        <button type="button" className="ppt-img-add" onClick={() => fileRef.current?.click()}>
                          ＋ 插入图片
                        </button>
                      )}
                      {slide.image && (
                        <div className="ppt-img-actions">
                          <button type="button" className="tool-btn tool-btn-mini" onClick={() => fileRef.current?.click()}>换图</button>
                          <button type="button"
                            className="tool-btn tool-btn-mini"
                            onClick={() => editSlide(cur, (s) => (s.image = undefined))}
                          >
                            移除
                          </button>
                        </div>
                      )}
                    </div>
                  )}
                  <textarea
                    className="ppt-edit-body"
                    style={{ color: fgColor }}
                    value={slide.body}
                    placeholder={slide.layout === 'blank' ? '（备注性文字，导出/放映仅显示标题）' : '每行一条要点，回车分行…'}
                    onChange={(e) => editSlide(cur, (s) => (s.body = e.target.value), 'slide.body')}
                  />
                </div>
              </>
            )}
            {/* 自由形状层（v0.107）：点选/拖动/右下角手柄缩放，双击改文字；字号与放映同一 18pt≡1em 比例；
                v0.108 起盒子带底色/边框（边框宽按舞台实宽折 px，10 英寸页 = 720pt） */}
            {(slide.shapes ?? []).map((sh) => {
              const selected = selShape === sh.id
              const pxPerPt = (stageRef.current?.clientWidth ?? 960) / 720
              const box: CSSProperties = {
                left: `${(sh.x * 100).toFixed(2)}%`,
                top: `${(sh.y * 100).toFixed(2)}%`,
                width: `${(sh.w * 100).toFixed(2)}%`,
                height: `${(sh.h * 100).toFixed(2)}%`,
                background: sh.fill,
                border: sh.outline
                  ? `${((sh.outlineW ?? 1) * pxPerPt).toFixed(2)}px solid ${sh.outline}`
                  : undefined,
                boxSizing: 'border-box',
              }
              const textStyle: CSSProperties = {
                color: sh.color ?? fgColor,
                fontSize: `${(sh.sizePt ?? 18) / 18}em`,
                fontWeight: sh.bold ? 700 : undefined,
                fontStyle: sh.italic ? 'italic' : undefined, // v0.140
                textDecoration: sh.underline ? 'underline' : undefined, // v0.140
                textAlign: sh.align,
                ...(sh.anchor
                  ? {
                      display: 'flex',
                      flexDirection: 'column',
                      justifyContent:
                        sh.anchor === 'middle' ? 'center' : sh.anchor === 'bottom' ? 'flex-end' : 'flex-start',
                    }
                  : {}), // v0.140
                ...(sh.wrap === false ? { whiteSpace: 'nowrap' } : {}), // v0.140
                ...(m?.minorFont ? { fontFamily: m.minorFont } : {}), // v0.140：导入的主题正文字族
              }
              return (
                <div
                  key={sh.id}
                  className={`ppt-shape-box${selected ? ' ppt-shape-sel' : ''}`}
                  style={box}
                  onPointerDown={(e) => shapePointerDown(e, sh, 'move')}
                  onPointerMove={shapePointerMove}
                  onPointerUp={shapePointerUp}
                  onDoubleClick={() => sh.kind === 'text' && setEditingShape(sh.id)}
                  onContextMenu={(e) => {
                    e.preventDefault()
                    e.stopPropagation()
                    // 命中快照进 state，不读 selShape（舞台清空可能已经发生）
                    setThumbCtx(null)
                    setCtxMenu({
                      x: e.clientX, y: e.clientY, shapeId: sh.id,
                      isChart: sh.kind === 'chart', isText: sh.kind === 'text',
                    })
                  }}
                >
                  {sh.kind === 'image' ? (
                    <img className="ppt-shape-img" src={sh.image} alt="" draggable={false} />
                  ) : sh.kind === 'table' && sh.table ? (
                    editingShape === sh.id ? (
                      <TableGrid
                        t={sh.table}
                        onChange={(rows) => patchShape(sh.id, { table: { ...sh.table!, rows } }, 'shape.table')}
                      />
                    ) : (
                      <TableInner
                        t={sh.table}
                        fg={fgColor}
                        accent={accentColor}
                        sizeEm={`${(sh.table.sizePt ?? 14) / 18}em`}
                      />
                    )
                  ) : sh.kind === 'chart' && sh.chart ? (
                    <ChartPreview sh={sh} />
                  ) : editingShape === sh.id ? (
                    <textarea
                      className="ppt-shape-textedit"
                      style={textStyle}
                      value={sh.text ?? ''}
                      autoFocus
                      onChange={(e) => patchShape(sh.id, { text: e.target.value }, 'shape.text')}
                      onBlur={() => setEditingShape(null)}
                      onKeyDown={(e) => {
                        if (e.key === 'Escape') setEditingShape(null)
                        e.stopPropagation()
                      }}
                      onPointerDown={(e) => e.stopPropagation()}
                    />
                  ) : (
                    <div className="ppt-shape-text" style={textStyle}>
                      {sh.text}
                    </div>
                  )}
                  {selected && (
                    <>
                      <span
                        className="ppt-shape-handle"
                        onPointerDown={(e) => shapePointerDown(e, sh, 'resize')}
                        onPointerMove={shapePointerMove}
                        onPointerUp={shapePointerUp}
                      />
                      <div className="ppt-shape-bar" onPointerDown={(e) => e.stopPropagation()}>
                        {sh.kind === 'text' && (
                          <>
                            <input
                              className="tool-num-input"
                              type="number"
                              min={4}
                              max={400}
                              value={sh.sizePt ?? 18}
                              title="字号（磅）"
                              onChange={(e) =>
                                patchShape(sh.id, {
                                  sizePt: Math.min(400, Math.max(4, Number(e.target.value) || 18)),
                                }, 'shape.size')
                              }
                            />
                            <button type="button"
                              className={`tool-btn tool-btn-mini${sh.bold ? ' tool-btn-primary' : ''}`}
                              onClick={() => patchShape(sh.id, { bold: !sh.bold })}
                              title="粗体"
                            >
                              B
                            </button>
                            {/* v0.141：斜体与下划线。读侧 v0.140 才收进来，界面这一轮补入口；
                                下划线只表达「有线」，双线/点线导入时降级成单线 */}
                            <button type="button"
                              className={`tool-btn tool-btn-mini ppt-btn-italic${sh.italic ? ' tool-btn-primary' : ''}`}
                              onClick={() => patchShape(sh.id, { italic: !sh.italic })}
                              title="斜体（随 pptx rPr@i 往返）"
                            >
                              I
                            </button>
                            <button type="button"
                              className={`tool-btn tool-btn-mini ppt-btn-underline${sh.underline ? ' tool-btn-primary' : ''}`}
                              onClick={() => patchShape(sh.id, { underline: !sh.underline })}
                              title="下划线（随 pptx rPr@u 往返；只表达单线）"
                            >
                              U
                            </button>
                            <select
                              className="tool-select"
                              value={sh.anchor ?? ''}
                              title="文本在框内的垂直锚点（bodyPr@anchor）"
                              onChange={(e) =>
                                patchShape(sh.id, {
                                  anchor: (e.target.value || undefined) as SlideShape['anchor'],
                                })
                              }
                            >
                              <option value="">锚点</option>
                              <option value="top">靠上</option>
                              <option value="middle">居中</option>
                              <option value="bottom">靠下</option>
                            </select>
                            <button type="button"
                              className={`tool-btn tool-btn-mini${sh.wrap === false ? ' tool-btn-primary' : ''}`}
                              onClick={() => patchShape(sh.id, { wrap: sh.wrap === false ? undefined : false })}
                              title="不换行：文本溢出框外也不折行（bodyPr@wrap=none）"
                            >
                              不换行
                            </button>
                            <input
                              type="color"
                              className="ppt-shape-color"
                              title="文字颜色"
                              value={/^#[0-9a-fA-F]{6}$/.test(sh.color ?? '') ? sh.color! : '#333333'}
                              onChange={(e) => patchShape(sh.id, { color: e.target.value }, 'shape.color')}
                            />
                            <select
                              className="tool-select"
                              value={sh.align ?? ''}
                              title="对齐"
                              onChange={(e) =>
                                patchShape(sh.id, {
                                  align: (e.target.value || undefined) as SlideShape['align'],
                                })
                              }
                            >
                              <option value="">对齐</option>
                              <option value="left">左</option>
                              <option value="center">中</option>
                              <option value="right">右</option>
                            </select>
                            <input
                              type="color"
                              className="ppt-shape-color"
                              title="底色（随 pptx 往返）"
                              value={/^#[0-9a-fA-F]{6}$/.test(sh.fill ?? '') ? sh.fill! : '#ffffff'}
                              onChange={(e) => patchShape(sh.id, { fill: e.target.value }, 'shape.fill')}
                            />
                            {sh.fill && (
                              <button type="button"
                                className="tool-btn tool-btn-mini"
                                title="去掉底色"
                                onClick={() => patchShape(sh.id, { fill: undefined })}
                              >
                                ×
                              </button>
                            )}
                            <input
                              type="color"
                              className="ppt-shape-color"
                              title="边框色（宽随导入，缺省 1 磅）"
                              value={/^#[0-9a-fA-F]{6}$/.test(sh.outline ?? '') ? sh.outline! : '#333333'}
                              onChange={(e) => patchShape(sh.id, { outline: e.target.value }, 'shape.outline')}
                            />
                            {sh.outline && (
                              <button type="button"
                                className="tool-btn tool-btn-mini"
                                title="去掉边框"
                                onClick={() => patchShape(sh.id, { outline: undefined })}
                              >
                                ×
                              </button>
                            )}
                            <input
                              type="number"
                              className="ppt-num"
                              title="边框磅宽（0.25~20pt，随 pptx 往返；留空=缺省 1 磅）"
                              min="0.25"
                              max="20"
                              step="0.25"
                              placeholder="1"
                              value={sh.outlineW ?? ''}
                              onChange={(e) => {
                                const v = e.target.valueAsNumber
                                patchShape(sh.id, { outlineW: e.target.value === '' || !Number.isFinite(v) || v < 0.25 || v > 20 ? undefined : v }, 'shape.outlineW')
                              }}
                            />
                          </>
                        )}
                        {/* v0.286：对齐到页面。文本框/图片/表格/图表共用；只改位置不改大小 */}
                        <select
                          className="tool-select"
                          value=""
                          title="对齐到页面：只改本形状的位置，不改大小；对文本框、图片、表格、图表都适用"
                          onChange={(e) => {
                            const align = e.target.value as PageAlign
                            if (align) alignShapeTo(sh.id, align)
                          }}
                        >
                          <option value="">页对齐</option>
                          <option value="left">靠左</option>
                          <option value="center">水平居中</option>
                          <option value="right">靠右</option>
                          <option value="top">靠上</option>
                          <option value="middle">垂直居中</option>
                          <option value="bottom">靠下</option>
                        </select>
                        {sh.kind === 'table' && sh.table && (
                          <>
                            <button type="button"
                              className="tool-btn tool-btn-mini"
                              title="加一行"
                              onClick={() => {
                                const d = tableDims(sh.table!)
                                patchShape(sh.id, { table: resizeTable(sh.table!, d.rows + 1, d.cols) })
                              }}
                            >
                              行＋
                            </button>
                            <button type="button"
                              className="tool-btn tool-btn-mini"
                              title="删一行（至少留 1 行）"
                              onClick={() => {
                                const d = tableDims(sh.table!)
                                patchShape(sh.id, {
                                  table: resizeTable(sh.table!, Math.max(1, d.rows - 1), d.cols),
                                })
                              }}
                            >
                              行－
                            </button>
                            <button type="button"
                              className="tool-btn tool-btn-mini"
                              title="加一列"
                              onClick={() => {
                                const d = tableDims(sh.table!)
                                patchShape(sh.id, { table: resizeTable(sh.table!, d.rows, d.cols + 1) })
                              }}
                            >
                              列＋
                            </button>
                            <button type="button"
                              className="tool-btn tool-btn-mini"
                              title="删一列（至少留 1 列）"
                              onClick={() => {
                                const d = tableDims(sh.table!)
                                patchShape(sh.id, {
                                  table: resizeTable(sh.table!, d.rows, Math.max(1, d.cols - 1)),
                                })
                              }}
                            >
                              列－
                            </button>
                            <button type="button"
                              className={`tool-btn tool-btn-mini${sh.table!.hasHeader ? ' tool-btn-primary' : ''}`}
                              title="首行当表头（导出时 PowerPoint 认它是表头行）"
                              onClick={() =>
                                patchShape(sh.id, {
                                  table: { ...sh.table!, hasHeader: !sh.table!.hasHeader },
                                })
                              }
                            >
                              表头
                            </button>
                            <button type="button"
                              className={`tool-btn tool-btn-mini${sh.table!.border !== false ? ' tool-btn-primary' : ''}`}
                              title="显示格线"
                              onClick={() =>
                                patchShape(sh.id, {
                                  table: {
                                    ...sh.table!,
                                    border: sh.table!.border === false ? undefined : false,
                                  },
                                })
                              }
                            >
                              格线
                            </button>
                            <input
                              className="tool-num-input"
                              type="number"
                              min={6}
                              max={96}
                              value={sh.table!.sizePt ?? 14}
                              title="表内字号（磅）"
                              onChange={(e) =>
                                patchShape(sh.id, {
                                  table: {
                                    ...sh.table!,
                                    sizePt: Math.min(96, Math.max(6, Number(e.target.value) || 14)),
                                  },
                                })
                              }
                            />
                            <input
                              type="color"
                              className="ppt-shape-color"
                              title="表头底色"
                              value={
                                /^#[0-9a-fA-F]{6}$/.test(sh.table!.headerFill ?? '')
                                  ? sh.table!.headerFill!
                                  : accentColor
                              }
                              onChange={(e) =>
                                patchShape(sh.id, { table: { ...sh.table!, headerFill: e.target.value } })
                              }
                            />
                            {/* v0.141：隔行底纹。pptxgenjs 那一行在它源码里是注释，
                                所以这一枚只能靠解包注入落盘（见 pptx-export） */}
                            <button type="button"
                              className={`tool-btn tool-btn-mini${sh.table!.bandRow ? ' tool-btn-primary' : ''}`}
                              title="隔行底纹（tblPr@bandRow）"
                              onClick={() =>
                                patchShape(sh.id, { table: { ...sh.table!, bandRow: !sh.table!.bandRow } })
                              }
                            >
                              隔行
                            </button>
                            {/* v0.141：列宽/行高。存的是占比（和为 1），这里按百分数给入口；
                                列（行）数多的时候不给逐枚入口——属性条会挤成两行还看不清是哪一列 */}
                            {tableDims(sh.table).cols <= 6 && (
                              <span className="ppt-bar-group">
                                <span className="ppt-bar-label">列宽%</span>
                                {Array.from({ length: tableDims(sh.table).cols }, (_, i) => (
                                  <input
                                    key={i}
                                    className="tool-num-input"
                                    type="number"
                                    min={5}
                                    max={90}
                                    step={5}
                                    title={`第 ${i + 1} 列宽度占比`}
                                    value={Math.round((sh.table!.colW?.[i] ?? 1 / tableDims(sh.table!).cols) * 100)}
                                    onChange={(e) =>
                                      patchShape(sh.id, {
                                        table: setTableSpan(
                                          sh.table!,
                                          'col',
                                          i,
                                          (Number(e.target.value) || 0) / 100,
                                        ),
                                      })
                                    }
                                  />
                                ))}
                                <button type="button"
                                  className="tool-btn tool-btn-mini"
                                  title="各列等宽（清掉列宽占比）"
                                  onClick={() =>
                                    patchShape(sh.id, {
                                      table: { ...sh.table!, colW: undefined },
                                    })
                                  }
                                >
                                  等分
                                </button>
                              </span>
                            )}
                            {tableDims(sh.table).rows <= 6 && (
                              <span className="ppt-bar-group">
                                <span className="ppt-bar-label">行高%</span>
                                {Array.from({ length: tableDims(sh.table).rows }, (_, i) => (
                                  <input
                                    key={i}
                                    className="tool-num-input"
                                    type="number"
                                    min={5}
                                    max={90}
                                    step={5}
                                    title={`第 ${i + 1} 行高度占比`}
                                    value={Math.round((sh.table!.rowH?.[i] ?? 1 / tableDims(sh.table!).rows) * 100)}
                                    onChange={(e) =>
                                      patchShape(sh.id, {
                                        table: setTableSpan(
                                          sh.table!,
                                          'row',
                                          i,
                                          (Number(e.target.value) || 0) / 100,
                                        ),
                                      })
                                    }
                                  />
                                ))}
                                <button type="button"
                                  className="tool-btn tool-btn-mini"
                                  title="各行等高（清掉行高占比，交给 PowerPoint 自适应）"
                                  onClick={() =>
                                    patchShape(sh.id, {
                                      table: { ...sh.table!, rowH: undefined },
                                    })
                                  }
                                >
                                  等分
                                </button>
                              </span>
                            )}
                            <button type="button"
                              className={`tool-btn tool-btn-mini${editingShape === sh.id ? ' tool-btn-primary' : ''}`}
                              title="逐个格子改字（也可以直接双击表格）"
                              onClick={() => setEditingShape(editingShape === sh.id ? null : sh.id)}
                            >
                              {editingShape === sh.id ? '改完' : '改字'}
                            </button>
                          </>
                        )}
                        {/* v0.141：形状名与替代文本。前者是 PowerPoint 选择窗格/动画目标认人的
                            名字，后者是屏幕阅读器念的图说——导入都带得回来，此前却无处手改 */}
                        <span className="ppt-bar-group">
                          <input
                            className="ppt-bar-text"
                            value={sh.name ?? ''}
                            placeholder="形状名"
                            title="形状名（cNvPr@name）：PowerPoint 选择窗格与动画目标用它认人"
                            onChange={(e) => patchShape(sh.id, { name: e.target.value || undefined }, 'shape.name')}
                          />
                          <input
                            className="ppt-bar-text"
                            value={sh.alt ?? ''}
                            placeholder="替代文本"
                            title="替代文本（cNvPr@descr）：屏幕阅读器念的图说"
                            onChange={(e) => patchShape(sh.id, { alt: e.target.value || undefined }, 'shape.alt')}
                          />
                        </span>
                        {sh.kind === 'chart' && sh.chart && (
                          <>
                            <select
                              className="tool-select"
                              value={sh.chart!.chartType}
                              title="图型"
                              onChange={(e) =>
                                patchShape(sh.id, {
                                  chart: {
                                    ...sh.chart!,
                                    chartType: e.target.value as SlideChartType,
                                  },
                                })
                              }
                            >
                              {(Object.entries(SLIDE_CHART_NAMES) as [SlideChartType, string][]).map(
                                ([k, nm]) => (
                                  <option key={k} value={k}>
                                    {nm}
                                  </option>
                                ),
                              )}
                            </select>
                            <input
                              className="ppt-bar-text"
                              value={sh.chart!.title ?? ''}
                              placeholder="图表标题"
                              title="图表标题（VChart 现渲；导出 pptx 为图片，标题不进原生图表对象）"
                              onChange={(e) => patchShape(sh.id, { chart: { ...sh.chart!, title: e.target.value || undefined } }, 'shape.chartTitle')}
                            />
                            <button type="button"
                              className={`tool-btn tool-btn-mini${chartCsvFor === sh.id ? ' tool-btn-primary' : ''}`}
                              title="改数据（首行系列名，首列类目，逗号分隔）"
                              onClick={() => setChartCsvFor(chartCsvFor === sh.id ? null : sh.id)}
                            >
                              数据
                            </button>
                            <button type="button"
                              className={`tool-btn tool-btn-mini${sh.chart!.stacked ? ' tool-btn-primary' : ''}`}
                              title="堆叠（饼图不认这一档）"
                              onClick={() =>
                                patchShape(sh.id, { chart: { ...sh.chart!, stacked: !sh.chart!.stacked } })
                              }
                            >
                              堆叠
                            </button>
                          </>
                        )}
                        <button type="button"
                          className="tool-btn tool-btn-mini"
                          title="上一层（后画在上）"
                          onClick={() => moveShape(sh.id, 1)}
                        >
                          ↑
                        </button>
                        <button type="button"
                          className="tool-btn tool-btn-mini"
                          title="下一层"
                          onClick={() => moveShape(sh.id, -1)}
                        >
                          ↓
                        </button>
                        {/* 形状自己的逐条动画（v0.111）：放映时排在正文逐条之后，按形状数组序逐个揭示 */}
                        <select
                          className="tool-select"
                          value={sh.anim ?? ''}
                          title="形状入场动画（放映顺序见工具栏「播放顺序」，默认排在正文逐条之后）"
                          onChange={(e) => {
                            const v = (e.target.value || undefined) as BulletAnim | undefined
                            patchShape(sh.id, {
                              anim: v,
                              animDir: v && v !== 'fade' ? (sh.animDir ?? 'bottom') : undefined,
                              exitAnim: v ? sh.exitAnim : undefined,
                              animDur: v ? sh.animDur : undefined,
                            })
                          }}
                        >
                          <option value="">动画 · 无</option>
                          {(Object.entries(BULLET_ANIM_NAMES) as [BulletAnim, string][]).map(([k, n]) => (
                            <option key={k} value={k}>动画 · {n}</option>
                          ))}
                        </select>
                        {sh.anim && sh.anim !== 'fade' && (
                          <select
                            className="tool-select"
                            value={sh.animDir ?? 'bottom'}
                            title="入场方向"
                            onChange={(e) => patchShape(sh.id, { animDir: e.target.value as AnimDir })}
                          >
                            {(Object.entries(ANIM_DIR_NAMES) as [AnimDir, string][]).map(([k, n]) => (
                              <option key={k} value={k}>{n}</option>
                            ))}
                          </select>
                        )}
                        {sh.anim && (
                          <select
                            className="tool-select"
                            value={sh.exitAnim ?? ''}
                            title="出场（揭示满之后每击退一个形状）"
                            onChange={(e) =>
                              patchShape(sh.id, {
                                exitAnim: (e.target.value || undefined) as BulletExit | undefined,
                              })
                            }
                          >
                            <option value="">出场 · 无</option>
                            {(Object.entries(BULLET_EXIT_NAMES) as [BulletExit, string][]).map(([k, n]) => (
                              <option key={k} value={k}>出场 · {n}</option>
                            ))}
                          </select>
                        )}
                        {sh.anim && (
                          <label className="ppt-seq-item" title="形状动画时长（毫秒，50~600000；留空=跟随页级节奏）">
                            动画时长
                            <input
                              className="tool-num-input"
                              type="number"
                              min={50}
                              max={600000}
                              step={50}
                              placeholder="页级"
                              value={sh.animDur ?? ''}
                              onChange={(e) => {
                                const v = Number(e.target.value)
                                patchShape(sh.id, { animDur: e.target.value === '' || !Number.isFinite(v) || v < 50 ? undefined : Math.min(600000, Math.round(v)) })
                              }}
                            />
                            ms
                          </label>
                        )}
                        <button type="button" className="tool-btn tool-btn-mini"
                          title="再制一枚（Ctrl+D）：新 id，向右下错开一点；选中时方向键微调，Shift+方向键十格"
                          onClick={() => duplicateShape(sh.id)}>
                          再制
                        </button>
                        <button type="button" className="tool-btn tool-btn-mini"
                          title="删除（Delete / Backspace）"
                          onClick={() => removeShape(sh.id)}>
                          删除
                        </button>
                      </div>
                      {chartCsvFor === sh.id && sh.chart && (
                        <div className="ppt-chart-data" onPointerDown={(e) => e.stopPropagation()}>

                          <span className="ppt-chart-data-label">
                            首行系列名 · 首列类目 · 逗号分隔
                          </span>
                          <textarea
                            key={sh.id}
                            className="ppt-chart-data-csv"
                            defaultValue={chartToCsv(sh.chart)}
                            onChange={(e) => {
                              const { cats, series } = parseChartCsv(e.target.value)
                              if (!series.length) return
                              patchShape(sh.id, { chart: { ...sh.chart!, cats, series } }, 'shape.chartCsv')
                            }}
                          />
                          <button type="button"
                            className="tool-btn tool-btn-mini"
                            onClick={() => setChartCsvFor(null)}
                          >
                            收起
                          </button>
                        </div>
                      )}
                    </>
                  )}
                </div>
              )
            })}
            <span className="ppt-stage-no">{cur + 1} / {deck.slides.length}</span>
          </div>
        </div>
      </div>

      <div className="ppt-notes-wrap">
        <span className="ppt-notes-label">演讲者备注</span>
        <textarea
          className="ppt-notes"
          placeholder="本页备注：随 .opd / pptx 保存与还原，放映时按 N 浮现…"
          value={slide.notes ?? ''}
          onChange={(e) => editSlide(cur, (s) => (s.notes = e.target.value), 'slide.notes')}
        />
      </div>

      {present && (
        <div className="ppt-present" onClick={() => setPresent(false)}>
          <div
            className={`ppt-present-stage${
              deck.slides[presentIdx]?.transition ? ` ppt-tr-${deck.slides[presentIdx]!.transition}` : ''
            }`}
            key={presentIdx}
          >
            <StaticSlide
              big
              slide={deck.slides[presentIdx]}
              themeId={deck.theme}
              master={deck.master}
              reveal={
                deck.slides[presentIdx] && revealSteps(deck.slides[presentIdx]!) > 0
                  ? revealAt(deck.slides[presentIdx]!, revealed)
                  : undefined
              }
            />
          </div>
          {showNotes && deck.slides[presentIdx]?.notes && (
            <div className="ppt-present-notes" onClick={(e) => e.stopPropagation()}>
              {deck.slides[presentIdx]?.notes}
            </div>
          )}
          <div className="ppt-present-bar" onClick={(e) => e.stopPropagation()}>
            <span>
              {presentIdx + 1} / {deck.slides.length} · ←/→ 翻页 · Home/End 首末 · 数字+Enter 跳页 · B 黑屏 · W 白屏 · N 备注 · P 演讲者 · Esc 退出
            </span>
            <button type="button" className="tool-btn" onClick={() => void togglePresenter()}>
              演讲者视图
            </button>
            <button type="button" className="tool-btn" onClick={() => setPresent(false)}>退出放映</button>
          </div>
          {blank && (
            <div
              className={`ppt-present-blank ${blank}`}
              title="点一下恢复（B / W 也可切换）"
              onClick={(e) => {
                e.stopPropagation()
                setBlank(null)
              }}
            />
          )}
        </div>
      )}
    </div>
  )
}

export default memo(PptEditor)
