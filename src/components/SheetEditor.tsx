import { lazy, memo, Suspense, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { message } from '@tauri-apps/plugin-dialog'
import type { IWorkbookData } from '@univerjs/presets'
import type { FUniver } from '@univerjs/presets'
import type { Tab } from '../store'
import { useApp } from '../store'
import './PrintOverlay.css'
import { createSheetApp } from '../lib/univer'
import { payloadToWorkbook, workbookToPayload } from '../lib/univer-io'
import type { Macro, MacroRun } from '../lib/macro'
import { looksLikeVba } from '../lib/macro-light'
import { loadMacroLib, peekMacroLib } from '../lib/macro-load'
import { sheetApiOf } from '../lib/sheet-macro'
import { aggregateNotes, applySheetRules } from '../lib/sheet-rules'
import { failDialog, failStatus, failText, statusText, statusTip } from '../lib/fail-msg'
import type { SheetRules } from '../lib/sheet-rules'
import { restampCellSide } from '../lib/sheet-cell-side'
import type { CellSide } from '../lib/sheet-cell-side'
import { pickSaveFile, readXlsx, writeCsv, writeOds, writeXlsx } from '../lib/fs'
import { baseName } from '../lib/path'
import { takeWorkbook } from '../lib/open-prefetch'
import type {
  ChartPayload,
  ChartRangeRef,
  ChartSeriesPayload,
  DefaultFont,
  SheetFormat,
  SheetPrintPayload,
  WorkbookPayload,
} from '../lib/fs'
import type { DefinedNamePayload } from '../lib/fs'
import { renderChartPng, seriesFromGrid, editChartPayload, withMainValueAxis } from '../lib/chart'
import { buildPivot, PIVOT_AGGS, type PivotAgg, type PivotResult } from '../lib/pivot'
import { registerSaver } from '../lib/registry'
import { saveBusyTimer, saveDoneTimer } from '../lib/save-status'
import { sheetsToPrintHtml } from '../lib/sheet-print'
import { evalSheetCondFormats } from '../lib/sheet-cf-print'
import { sheetTemplate } from '../lib/templates'

type FWorkbook = NonNullable<ReturnType<FUniver['getActiveWorkbook']>>
type FWorksheet = NonNullable<ReturnType<FWorkbook['getSheetByName']>>

// 页面设置面板只在点「页面设置」时用：纸面草稿、页眉页脚编辑和分页符列表
// 不随表格首开进入 SheetEditor chunk。
const SheetPrintPanel = lazy(() => import('./SheetPrintPanel'))

interface Props {
  tab: Tab
}

interface ChartItem {
  sheetName: string
  payload: ChartPayload
}

interface PrintSetup {
  sheet: string
  initial: SheetPrintPayload | null
  maxRows: number
  maxCols: number
  selection: { r1: number; c1: number; r2: number; c2: number } | null
}

const RENAME_CMD = 'sheet.command.set-worksheet-name'
const RENAME_MUTATION = 'sheet.mutation.set-worksheet-name'

const CHART_W = 480
const CHART_H = 320
const CHART_TYPES = [
  ['column', '柱形图'],
  ['bar', '条形图'],
  ['line', '折线图'],
  ['area', '面积图'],
  ['pie', '饼图'],
  ['doughnut', '环形图'],
  ['radar', '雷达图'],
  ['scatter', '散点图'],
  ['stock', '股价图'],
] as const
// 走 x/y 双值轴、有堆叠分组的类型；散点与股价图都不涉及堆叠，故不在此列
const CARTESIAN = ['column', 'bar', 'line', 'area']

function num(v: unknown): number {
  if (typeof v === 'number') return v
  if (typeof v === 'boolean') return v ? 1 : 0
  if (typeof v === 'string') return Number(v) || 0
  return 0
}

type CellValue = string | number | boolean | null

// 与 Rust 侧 cells_in 一致：单行按列取，否则按行取首列
function readRef(ws: FWorksheet, rf: ChartRangeRef): CellValue[] {
  const grid = ws
    .getRange(rf.r1, rf.c1, rf.r2 - rf.r1 + 1, rf.c2 - rf.c1 + 1)
    .getValues() as CellValue[][]
  if (rf.r1 === rf.r2) return grid[0] ?? []
  return grid.map((row) => row[0] ?? null)
}

function refWs(wb: FWorkbook, ref: ChartRangeRef, fallback: string): FWorksheet | null {
  return wb.getSheetByName(ref.sheet || fallback) ?? wb.getSheetByName(fallback)
}

// 从当前网格重算系列数值（图表 PNG 与写出 xlsx 都取最新数据）
function refreshPayloadValues(wb: FWorkbook, item: ChartItem): ChartPayload {
  const series = item.payload.series.map((s) => {
    const ws = refWs(wb, s.val, item.sheetName) ?? wb.getActiveSheet()
    const vals = readRef(ws, s.val).map(num)
    const catWs = s.cat ? refWs(wb, s.cat, item.sheetName) : null
    const cats = s.cat ? readRef(catWs ?? ws, s.cat) : []
    return { ...s, vals, cats }
  })
  return { ...item.payload, series }
}

interface AnchorHit {
  row: number
  col: number
  width: number
  height: number
}

function walkDrawings(node: unknown, found: Map<string, AnchorHit>) {
  if (Array.isArray(node)) {
    for (const n of node) walkDrawings(n, found)
    return
  }
  if (!node || typeof node !== 'object') return
  const o = node as Record<string, unknown>
  const st = o.sheetTransform as { from?: { row?: number; col?: number } } | undefined
  const id = typeof o.drawingId === 'string' ? o.drawingId : typeof o.id === 'string' ? o.id : null
  if (
    id &&
    typeof st?.from?.row === 'number' &&
    typeof st?.from?.col === 'number'
  ) {
    const tf = o.transform as { width?: number; height?: number } | undefined
    if (!found.has(id)) {
      found.set(id, {
        row: st.from.row,
        col: st.from.col,
        width: tf?.width ?? 0,
        height: tf?.height ?? 0,
      })
    }
  }
  for (const k of Object.keys(o)) walkDrawings(o[k], found)
}

// 从快照 resources 找浮动图片锚点（拖拽/缩放后同步位置，best-effort）
function drawingAnchors(snapshot: IWorkbookData): Map<string, AnchorHit> {
  const found = new Map<string, AnchorHit>()
  for (const res of snapshot.resources ?? []) {
    let data: unknown = res.data
    if (typeof data === 'string') {
      try {
        data = JSON.parse(data)
      } catch {
        continue
      }
    }
    walkDrawings(data, found)
  }
  return found
}

function payloadFromSelection(
  ws: FWorksheet,
  chartType: string,
  grouping: string,
  title: string,
): ChartPayload | null {
  const range = ws.getSelection()?.getActiveRange()
  if (!range) return null
  const r1 = range.getRow()
  const c1 = range.getColumn()
  const r2 = range.getLastRow()
  const c2 = range.getLastColumn()
  if (r2 - r1 < 1 || c2 - c1 < 1) return null
  const grid = ws
    .getRange(r1, c1, r2 - r1 + 1, c2 - c1 + 1)
    .getValues() as CellValue[][]
  const sheet = ws.getSheetName()
  const cats = grid.slice(1).map((row) => row[0])
  const series: ChartSeriesPayload[] = []
  for (let c = 1; c <= c2 - c1; c++) {
    series.push({
      name: String(grid[0][c] ?? `系列${c}`),
      cat: { sheet, r1: r1 + 1, c1, r2, c2: c1 },
      val: { sheet, r1: r1 + 1, c1: c1 + c, r2, c2: c1 + c },
      cats,
      vals: grid.slice(1).map((row) => num(row[c])),
    })
  }
  return {
    chartType,
    grouping,
    title,
    anchorRow: r1,
    anchorCol: c2 + 1,
    width: CHART_W,
    height: CHART_H,
    series,
  }
}

// 按表名存东西的那几份侧通道（只声明用到的三个方法，Map<string, 各自的值> 都能递进来）
type NameKeyed = {
  get(key: string): unknown
  set(key: string, value: unknown): unknown
  delete(key: string): boolean
}

/** 表名是四份侧通道（页面设置 / 批注作者与提示 / 图表 / 工作表缺省行高）的钥匙：改名后旧钥匙再也开不出东西，
 *  等价于"改个表名，纸面设置、图表和这一层文件字节全没了"，所以改名这件事必须搬钥匙而不是重新数一遍 */
function migrateSheetName(maps: NameKeyed[], from: string, to: string) {
  if (!from || from === to) return
  for (const m of maps) {
    const v = m.get(from)
    if (v === undefined) continue
    m.delete(from)
    m.set(to, v)
  }
}

function SheetEditor({ tab }: Props) {  const containerRef = useRef<HTMLDivElement>(null)
  const apiRef = useRef<FUniver | null>(null)
  const chartsRef = useRef(new Map<string, ChartItem>())
  // 打开时读到的批注作者与链接提示：Univer 的模型装不下它们（外来 resource 也活不过
  // createWorkbook，实测），所以自己按表名留一份，存盘前按格子回贴
  const cellSideRef = useRef(new Map<string, CellSide>())
  // 打印设置（纸张/边距/页眉页脚/分页符/打印区域/重复标题行列）也是 Univer 装不下的东西：
  // 界面上一版没有页面设置面板，读回来的那份就按表名留着，存盘与导出 PDF 都照它说话
  const printRef = useRef(new Map<string, SheetPrintPayload>())
  // 工作簿默认字体是**簿级**的一档（Univer 的 IWorkbookData.defaultStyle 是死槽，core 里零读取，
  // 画布对无样式格回落 engine-render 硬编码的 Arial 11），所以这里自己留一份：
  // 存盘回贴保住字节，导出时给页眉当底数
  const defaultFontRef = useRef<DefaultFont | null>(null)
  // `sheetFormatPr` 那一层（工作表缺省行高）同样装不下，但方向相反：Univer 的
  // IWorksheetData.defaultRowHeight 是**活口**（喂进去界面就真按它排），而实测 Excel 自己并不用它排版。
  // 所以这一层只留一份原样字节给存盘回贴，不喂界面——喂了就是让界面去听一个文件里说了但纸面不认的数
  const sheetFormatRef = useRef(new Map<string, SheetFormat>())
  // 用户定义名称（v0.103）是**簿级**的一档：Univer 的模型装不下（界面上也没有名字管理器），
  // 读侧按簿原样留一份，存盘前原样回贴——公式里引用的名字写回才不断链
  const namesRef = useRef<DefinedNamePayload[]>([])
  // 定义名称管理器（v0.104）：namesRef 是真相源，弹层里编辑的是草稿态——「应用」才回贴，
  // 取消就是什么都没发生（与页面设置面板同一套心智）
  const [namesOpen, setNamesOpen] = useState(false)
  const [namesView, setNamesView] = useState<DefinedNamePayload[]>([])
  const [namesErr, setNamesErr] = useState('')
  const [status, setStatus] = useState<string>(tab.path ? '正在加载…' : '')
  const [chartCount, setChartCount] = useState(0)
  const [dialogOpen, setDialogOpen] = useState(false)
  const [chartType, setChartType] = useState('column')
  const [grouping, setGrouping] = useState('standard')
  const [chartTitle, setChartTitle] = useState('')
  // 图表编辑（v0.230）：editId 指向 chartsRef 里那枚 drawingId；面板开时把 payload 拷进草稿，
  // 取消不改原状，确定才写回并替换图片源。
  const [editChartId, setEditChartId] = useState<string | null>(null)
  const [chartListOpen, setChartListOpen] = useState(false)
  const [editType, setEditType] = useState('column')
  const [editGrouping, setEditGrouping] = useState('standard')
  const [editTitle, setEditTitle] = useState('')
  // 主值轴草稿（v0.251）：只接最常用的标题/范围/对数底，其余轴字段保持 payload 原样
  const [editAxisTitle, setEditAxisTitle] = useState('')
  const [editAxisMin, setEditAxisMin] = useState('')
  const [editAxisMax, setEditAxisMax] = useState('')
  const [editAxisLog, setEditAxisLog] = useState('')
  const [editAxisMajor, setEditAxisMajor] = useState('')
  const [editAxisUnit, setEditAxisUnit] = useState('')
  const [editAxisReverse, setEditAxisReverse] = useState(false)
  const [editAxisHidden, setEditAxisHidden] = useState(false)
  // 组合图/次轴草稿（v0.259）：每系列自己的图型与是否画在右值轴
  const [editSeries, setEditSeries] = useState<ChartSeriesPayload[]>([])
  // 数据透视表（v0.231）：源区/三维字段/汇总方式/预览，落表在活动单元格右下展开
  const [pivotOpen, setPivotOpen] = useState(false)
  const [pivotSource, setPivotSource] = useState('')
  const [pivotRowField, setPivotRowField] = useState('')
  const [pivotColField, setPivotColField] = useState('')
  const [pivotValueField, setPivotValueField] = useState('')
  const [pivotAgg, setPivotAgg] = useState<PivotAgg>('sum')
  const [pivotResult, setPivotResult] = useState<PivotResult | null>(null)
  const pivotGridRef = useRef<(string | number | boolean | null)[][] | null>(null)
  // 页面设置面板：只在点「页面设置」时挂载；初始草稿由面板自己从侧通道那份建，
  // 「确定」才把面板算好的草稿交回来写侧通道——取消就是什么都没发生。
  const [printSetup, setPrintSetup] = useState<PrintSetup | null>(null)
  // 宏：表格侧只有 VBA 子集（没有 JS 引擎）。内置的两条每次都在（删不掉），
  // 自己写的那几条存 localStorage（与文档侧分开的键）。VBA 引擎按需加载：
  // 空白表格与首页空闲预热都不该先付 lexer/parser/runtime 的钱。
  const [macros, setMacros] = useState<Macro[]>([])
  const [macroOpen, setMacroOpen] = useState(false)
  const macroLoaded = useRef(false)
  const [macroSel, setMacroSel] = useState('')
  const [macroCode, setMacroCode] = useState('')
  const [macroOut, setMacroOut] = useState<MacroRun | null>(null)
  const [vbaShow, setVbaShow] = useState(false)
  // sheetId -> 表名，停在"上一次命令之前"的样子：改名那一条要靠它认出旧钥匙是谁
  const sheetNamesRef = useRef(new Map<string, string>())
  const renameTab = useApp((s) => s.renameTab)
  const markDirty = useApp((s) => s.markDirty)
  const markRecent = useApp((s) => s.markRecent)

  const flash = (msg: string) => {
    setStatus(msg)
    setTimeout(() => setStatus(''), 1800)
  }

  // —— 宏（表格侧只有 VBA 子集） ——
  // 无障碍（v0.239）：图标按钮没有可读名，用 title 作 aria-label；切换态用 aria-pressed / aria-disabled 播报。
  const btn = (label: string, onClick: () => void, active = false, title?: string) => (
    <button key={label + title} type="button" className={`tb-btn${active ? ' tb-active' : ''}`}
      onClick={onClick} title={title}
      aria-label={title || label} aria-pressed={active || undefined}>
      {label}
    </button>
  )
  const macroCurrent = macros.find((m) => m.id === macroSel) ?? null
  const toggleMacroPanel = () => {
    if (macroOpen) {
      setMacroOpen(false)
      return
    }
    if (macroLoaded.current) {
      setMacroOpen(true)
      return
    }
    void (async () => {
      try {
        const lib = await loadMacroLib()
        setMacros(lib.macro.loadSheetMacros())
        macroLoaded.current = true
        setMacroOpen(true)
      } catch (e) {
        setStatus(`宏模块加载失败：${e instanceof Error ? e.message : String(e)}`)
      }
    })()
  }
  const macroSelect = (m: Macro) => {
    setMacroSel(m.id)
    setMacroCode(m.code)
    setMacroOut(null)
  }
  const macroOpenOne = (id: string) => {
    const m = macros.find((x) => x.id === id)
    if (m) macroSelect(m)
  }
  const macroAdd = () => {
    const lib = peekMacroLib()
    if (!lib) return
    const m = lib.macro.newSheetMacro()
    if (macroCurrent) m.code = macroCurrent.code
    const next = [...macros, m]
    setMacros(next)
    lib.macro.saveSheetMacros(next)
    macroSelect(m)
  }
  const macroSave = () => {
    const next = macros.map((m) => (m.id === macroSel ? { ...m, code: macroCode } : m))
    setMacros(next)
    peekMacroLib()?.macro.saveSheetMacros(next)
  }
  const macroDrop = (id: string) => {
    const next = macros.filter((m) => m.id !== id)
    setMacros(next)
    peekMacroLib()?.macro.saveSheetMacros(next)
    if (macroSel === id) {
      setMacroSel('')
      setMacroCode('')
    }
  }
  const macroRun = () => {
    const api = apiRef.current
    const lib = peekMacroLib()
    if (!api || !macroCurrent || !lib) return
    if (!looksLikeVba(macroCode)) {
      setStatus('表格里的宏只认 VBA（Sub … End Sub）；这段看着不像 VBA')
      return
    }
    const book = sheetApiOf(api)
    const res = lib.vba.runVbaBook(macroCode, book, setStatus, tab.path)
    setMacroOut(res)
    // 宏改了簿子就得标脏：不然这一趟的改动会在切标签时悄悄没了
    if (res.changed) markDirty(tab.id, true)
    if (!res.ok) setStatus(`VBA 出错：${res.error ?? '未知原因'}`)
  }
  const macroIsVba = looksLikeVba(macroCode)
  const vbaPreview = macroIsVba && vbaShow ? peekMacroLib()?.vba.transpileVba(macroCode) ?? null : null
  /** 一条能跑的 VBA 样例：存成一条真宏，既能直接跑也能照着改 */
  const macroSampleVba = () => {
    const lib = peekMacroLib()
    if (!lib) return
    const m = lib.macro.newSheetMacro('VBA 示例')
    m.code = lib.vba.VBA_BOOK_SAMPLE
    const next = [...macros, m]
    setMacros(next)
    lib.macro.saveSheetMacros(next)
    macroSelect(m)
    setMacroOut(null)
    setVbaShow(true)
  }

  const insertChartImage = async (api: FUniver, ws: FWorksheet, p: ChartPayload, png?: string) => {
    const url = png ?? (await renderChartPng(p))
    const image = await ws
      .newOverGridImage()
      .setSource(url, api.Enum.ImageSourceType.URL)
      .setColumn(p.anchorCol)
      .setRow(p.anchorRow)
      .setWidth(p.width)
      .setHeight(p.height)
      .setAnchorType(api.Enum.SheetDrawingAnchorType.Position)
      .buildAsync()
    ws.insertImages([image])
    return image.drawingId
  }

  // 挂载用 layout effect 而不是普通 effect：被动效果排在「这一帧画完」之后，Univer 的建立
  // 因此要等一次真实绘制；layout effect 在提交阶段就跑，容器此刻已在 DOM 里，Univer 量得到
  // 的还是真实尺寸。
  // 账要记清：本轮在表格侧改 layout 时那 295ms 一跳没动（它其实是外壳 Suspense 的兜底节流，
  // 已单独删掉），同构建分离实测到 layout 收益的是 PDF 侧（heavy.pdf 首页 746 → 473ms）。
  useLayoutEffect(() => {
    const container = containerRef.current
    if (!container) return
    let disposed = false
    let ready = false
    let api: FUniver | null = null
    chartsRef.current = new Map()
    cellSideRef.current = new Map()
    printRef.current = new Map()
    defaultFontRef.current = null
    sheetFormatRef.current = new Map()
    namesRef.current = []
    setChartCount(0)
    const worker = new Worker(new URL('../univer-worker.ts', import.meta.url), {
      type: 'module',
    })
    ;(async () => {
      try {
        // 读文件与建 Univer 实例互不依赖：这一趟的 IPC 早在外壳开标签那一刻就发出去了
        // （lib/open-prefetch.ts），这里只是把它取来用；取不到（不是从路径开的、或已被别处取走）
        // 才自己发一次——不假设外壳一定先跑
        const loading: Promise<WorkbookPayload> = tab.path
          ? takeWorkbook(tab.path) ?? readXlsx(tab.path)
          : tab.template
            ? Promise.resolve(sheetTemplate(tab.template))
            : Promise.resolve({ sheets: [] })
        const created = createSheetApp(container, worker)
        api = created.univerAPI
        apiRef.current = api
        const dump = await loading
        if (disposed) return
        const name = tab.path ? baseName(tab.path) : tab.title || '未命名表格'
        // 放侧的账（链接摆不进界面这类）与读侧的账一起进状态栏
        const putNotes: string[] = []
        const snap = payloadToWorkbook(dump, name, putNotes)
        const wb = api.createWorkbook(snap)
        // 作者与提示文字是 Univer 模型装不下的东西，这里按表名留一份，存盘前回贴
        cellSideRef.current = new Map(
          dump.sheets
            .filter((s) => s.notes?.length || s.links?.length)
            .map((s) => [s.name, { notes: s.notes, links: s.links } as CellSide]),
        )
        printRef.current = new Map(
          dump.sheets
            .filter((s) => s.print)
            .map((s) => [s.name, s.print as SheetPrintPayload]),
        )
        // 工作簿默认字体是簿级的一档，Univer 的 defaultStyle 是死槽装不下 ⇒ 原样留一份
        defaultFontRef.current = dump.defaultFont ?? null
        // 定义名称同是簿级的一档：Univer 装不下，原样留一份给存盘回贴
        namesRef.current = dump.definedNames ?? []
        // 缺省行高是**表级**的一档，同上原样留一份：这一层不喂界面（Univer 那边是活口，喂了界面就听一个纸面不认的数）
        sheetFormatRef.current = new Map(
          dump.sheets
            .filter((s) => s.sheetFormat)
            .map((s) => [s.name, s.sheetFormat as SheetFormat]),
        )
        // 还原已存图表：PNG 渲染并行（VChart 是纯计算），落格串行（同一 sheet 的命令队列）
        const items = dump.sheets.flatMap((s) =>
          (s.charts ?? []).map((chart) => ({ sheetName: s.name, chart })),
        )
        const pngs = await Promise.all(
          items.map((it) =>
            renderChartPng(it.chart).catch((e) => {
              console.error('图表渲染失败', e)
              return null
            }),
          ),
        )
        for (const [i, it] of items.entries()) {
          const png = pngs[i]
          const ws = wb.getSheetByName(it.sheetName)
          if (!png || !ws) continue
          try {
            const id = await insertChartImage(api, ws, it.chart, png)
            chartsRef.current.set(id, { sheetName: it.sheetName, payload: it.chart })
          } catch (e) {
            console.error('图表还原失败', e)
          }
        }
        setChartCount(chartsRef.current.size)
        // 规则（筛选/数据验证/条件格式）只能由门面放回界面：快照里的 resources 是我们自己
        // 读出来记账的，Univer 建工作簿时并不会照它还原
        // Rust 读侧的边界账先接上：文件里有、模型装不下的东西，打开这一趟就要说得出
        const notes: string[] = [...putNotes, ...(dump.warnings ?? [])]
        if (wb) {
          for (const s of dump.sheets) {
            const rules: SheetRules = {
              filter: s.filter,
              dataValidations: s.dataValidations,
              condFormats: s.condFormats,
            }
            if (!rules.filter && !rules.dataValidations?.length && !rules.condFormats?.length)
              continue
            try {
              notes.push(...applySheetRules(api, wb, s.name, rules))
            } catch (e) {
              console.error('规则还原失败', e)
              notes.push(`有条规则没能还原（${failText(e)}）`)
            }
          }
        }
        // 同类文案收成"文案 ×N"，还有别的类就点名条数：状态栏一行装得下，也不让人觉得只有这一条
        const shown = aggregateNotes(notes)
        if (shown.length) {
          setStatus(shown.length > 1 ? `${shown[0]}（另有 ${shown.length - 1} 条说明）` : shown[0])
          setTimeout(() => setStatus(''), 5000)
        } else setStatus('')
        // 表名是四份侧通道的钥匙，而 Univer 的改名只改它自己的模型：不搬钥匙就是
        // "改个表名，纸面设置/批注署名/图表/缺省行高全没了"。
        // 搬法是按 id 对表（前后两份 id→表名 快照一比就知道谁改了名），而不是读命令参数：
        // 改名的命令与变异各来一趟，参数里带不带 subUnitId 两条路不一样，跟着模型对账最省事
        const migrateByDiff = () => {
          const prev = sheetNamesRef.current
          const next = new Map<string, string>()
          for (const s of wb?.getSheets() ?? []) next.set(s.getSheetId(), s.getSheetName())
          for (const [id, was] of prev) {
            const now = next.get(id)
            if (!now || now === was) continue
            migrateSheetName([printRef.current, cellSideRef.current, sheetFormatRef.current], was, now)
            for (const item of chartsRef.current.values()) {
              if (item.sheetName === was) item.sheetName = now
            }
          }
          sheetNamesRef.current = next
        }
        migrateByDiff()
        api.onCommandExecuted((info) => {
          if (info.id === RENAME_CMD || info.id === RENAME_MUTATION) migrateByDiff()
          if (ready) markDirty(tab.id, true)
        })
        setTimeout(() => {
          ready = true
        }, 800)
      } catch (e) {
        console.error(e)
        setStatus(failStatus(e, '加载失败'))
      }
    })()
    return () => {
      disposed = true
      apiRef.current = null
      api?.dispose()
      // 传给 Univer 的 worker 不会被 Univer 销毁（它只在 _internalWorker 是自己建的时候才管），
      // 所以这里显式杀掉，不留悬着的线程
      worker.terminate()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab.id])

  const confirmInsert = async () => {
    const api = apiRef.current
    const ws = api?.getActiveWorkbook()?.getActiveSheet()
    if (!api || !ws) return
    try {
      const payload = payloadFromSelection(ws, chartType, grouping, chartTitle.trim())
      if (!payload) {
        flash('请先选择 ≥2行×2列 的数据区（首行为系列名，首列为类别）')
        return
      }
      const id = await insertChartImage(api, ws, payload)
      chartsRef.current.set(id, { sheetName: ws.getSheetName(), payload })
      setChartCount(chartsRef.current.size)
      setDialogOpen(false)
      markDirty(tab.id, true)
      flash('已插入图表')
    } catch (e) {
      await message(failDialog(e), { title: '插入图表失败', kind: 'error' })
    }
  }

  const refreshCharts = async () => {
    const api = apiRef.current
    const wb = api?.getActiveWorkbook()
    if (!api || !wb || chartsRef.current.size === 0) return
    let updated = 0
    for (const [id, item] of chartsRef.current) {
      const ws = wb.getSheetByName(item.sheetName)
      const image = ws?.getImageById(id)
      if (!ws || !image) continue
      try {
        item.payload = refreshPayloadValues(wb, item)
        if (image.setSource(await renderChartPng(item.payload), api.Enum.ImageSourceType.URL)) {
          updated++
        }
      } catch (e) {
        console.error('图表刷新失败', e)
      }
    }
    flash(updated > 0 ? `已刷新 ${updated} 个图表` : '无需刷新或图表已被删除')
  }

  // —— 图表编辑（v0.230）——
  const openChartEdit = (id: string) => {
    const item = chartsRef.current.get(id)
    if (!item) return
    setEditChartId(id)
    setEditType(item.payload.chartType)
    setEditGrouping(item.payload.grouping)
    setEditTitle(item.payload.title)
    const main = (item.payload.axes ?? []).find((a) => a.kind === 'val' && (a.pos === 'l' || a.pos === undefined))
      ?? (item.payload.axes ?? []).find((a) => a.kind === 'val')
    setEditAxisTitle(main?.title ?? '')
    setEditAxisMin(main?.min === undefined ? '' : String(main.min))
    setEditAxisMax(main?.max === undefined ? '' : String(main.max))
    setEditAxisLog(main?.logBase === undefined ? '' : String(main.logBase))
    setEditAxisMajor(main?.majorUnit === undefined ? '' : String(main.majorUnit))
    setEditAxisUnit(main?.displayUnit ?? '')
    setEditAxisReverse(main?.reverse === true)
    setEditAxisHidden(main?.hidden === true)
    setEditSeries(item.payload.series.map((s) => ({ ...s })))
    setChartListOpen(false)
  }

  const confirmChartEdit = async () => {
    const api = apiRef.current
    const id = editChartId
    const item = id ? chartsRef.current.get(id) : null
    if (!api || !id || !item) return
    try {
      const num = (v: string) => v.trim() === '' ? null : !Number.isFinite(Number(v)) ? undefined : Number(v)
      const axes = withMainValueAxis(item.payload, {
        title: editAxisTitle,
        min: num(editAxisMin),
        max: num(editAxisMax),
        logBase: num(editAxisLog),
        majorUnit: num(editAxisMajor),
        displayUnit: editAxisUnit,
        reverse: editAxisReverse,
        hidden: editAxisHidden,
      })
      const next = editChartPayload(item.payload, {
        chartType: editType,
        grouping: editGrouping,
        title: editTitle.trim(),
        axes,
        series: editSeries,
      })
      const ws = api.getActiveWorkbook()?.getSheetByName(item.sheetName)
      const image = ws?.getImageById(id)
      if (!ws || !image) {
        flash('图表图片已被删除，编辑取消')
        setEditChartId(null)
        return
      }
      const png = await renderChartPng(next)
      if (!image.setSource(png, api.Enum.ImageSourceType.URL)) {
        flash('替换图表图片失败')
        return
      }
      chartsRef.current.set(id, { ...item, payload: next })
      setEditChartId(null)
      markDirty(tab.id, true)
      flash('图表已更新')
    } catch (e) {
      await message(failDialog(e), { title: '编辑图表失败', kind: 'error' })
    }
  }

  // 数据区改成当前选区：复用插入时同一套口径（首行系列名、首列类别）
  const retargetChart = async () => {
    const api = apiRef.current
    const id = editChartId
    const item = id ? chartsRef.current.get(id) : null
    const ws = api?.getActiveWorkbook()?.getActiveSheet()
    if (!api || !id || !item || !ws) return
    const range = ws.getSelection()?.getActiveRange()
    if (!range) {
      flash('请先在工作表上选择 ≥2行×2列 的数据区')
      return
    }
    const r1 = range.getRow(), c1 = range.getColumn()
    const r2 = range.getLastRow(), c2 = range.getLastColumn()
    if (r2 - r1 < 1 || c2 - c1 < 1) {
      flash('数据区需要 ≥2行×2列')
      return
    }
    const grid = ws.getRange(r1, c1, r2 - r1 + 1, c2 - c1 + 1).getValues() as CellValue[][]
    const series = seriesFromGrid(grid, ws.getSheetName(), r1, c1)
    // v0.259：换数据区只换数据，逐系列的图型/次轴契约按索引继承（与旧系列对位的那几枚）
    for (let k = 0; k < series.length; k++) {
      const old = item.payload.series[k]
      if (old?.chartType) series[k].chartType = old.chartType
      if (old?.secondaryAxis) series[k].secondaryAxis = true
    }
    if (!series.length) return
    // 直接落到 payload 并替换图片（这一处等同一个「确定」）
    const next = editChartPayload(item.payload, { series })
    const image = ws.getImageById(id)
    if (!image) return
    try {
      const png = await renderChartPng(next)
      if (!image.setSource(png, api.Enum.ImageSourceType.URL)) return
      chartsRef.current.set(id, { ...item, payload: next })
      markDirty(tab.id, true)
      flash(`图表数据区已改为 ${series.length} 个系列`)
    } catch (e) {
      await message(failDialog(e), { title: '替换数据区失败', kind: 'error' })
    }
  }

  const deleteChart = (id: string) => {
    const api = apiRef.current
    const item = chartsRef.current.get(id)
    if (!api || !item) return
    const ws = api.getActiveWorkbook()?.getSheetByName(item.sheetName)
    const image = ws?.getImageById(id)
    if (ws && image) ws.deleteImages([image])
    chartsRef.current.delete(id)
    setEditChartId(null)
    setChartListOpen(false)
    setChartCount(chartsRef.current.size)
    markDirty(tab.id, true)
    flash('图表已删除')
  }

  // —— 数据透视表（v0.231）——
  const openPivot = () => {
    const ws = apiRef.current?.getActiveWorkbook()?.getActiveSheet()
    const range = ws?.getSelection()?.getActiveRange()
    if (!ws || !range) {
      flash('请先选中源数据区（首行是字段名）')
      return
    }
    const r1 = range.getRow(), c1 = range.getColumn()
    const r2 = range.getLastRow(), c2 = range.getLastColumn()
    if (r2 - r1 < 1 || c2 - c1 < 1) {
      flash('源数据区需要 ≥2行×2列（首行字段名）')
      return
    }
    const grid = ws.getRange(r1, c1, r2 - r1 + 1, c2 - c1 + 1).getValues() as (string | number | boolean | null)[][]
    pivotGridRef.current = grid
    const header = (grid[0] ?? []).map(String)
    setPivotSource(`${ws.getSheetName()}!${String.fromCharCode(65 + c1)}${r1 + 1}:${String.fromCharCode(65 + c2)}${r2 + 1}`)
    setPivotRowField(header[0] ?? '')
    setPivotColField(header[1] ?? '')
    setPivotValueField(header[2] ?? header[header.length - 1] ?? '')
    setPivotResult(null)
    setPivotOpen(true)
  }

  const previewPivot = () => {
    const grid = pivotGridRef.current
    if (!grid?.length) return
    const res = buildPivot({ grid, rowField: pivotRowField, colField: pivotColField, valueField: pivotValueField, agg: pivotAgg })
    setPivotResult(res)
    if (!res.rows.length) flash('字段配置不对：请确认值字段名存在')
  }

  const writePivot = () => {
    const api = apiRef.current
    const ws = api?.getActiveWorkbook()?.getActiveSheet()
    if (!ws || !pivotResult?.rows.length) return
    const sel = ws.getSelection()?.getActiveRange()
    // 落在当前选区右下方两列处，避免盖住源数据
    const r = (sel?.getLastRow() ?? 0) + 3
    const c = sel?.getColumn() ?? 0
    const w = Math.max(...pivotResult.rows.map((x) => x.length))
    const grid: (string | number)[][] = Array.from({ length: pivotResult.rows.length }, (_, i) =>
      Array.from({ length: w }, (_, j) => pivotResult.rows[i]?.[j] ?? ''))
    ws.getRange(r, c, grid.length, w).setValues(grid)
    markDirty(tab.id, true)
    setPivotOpen(false)
    flash(`透视表已写入 ${grid.length} 行 × ${w} 列（${pivotResult.used} 条数据${pivotResult.skipped ? `，跳过 ${pivotResult.skipped} 条空/非数值` : ''}）`)
  }

  // —— 页面设置面板：只改草稿，「确定」才落到侧通道 printRef（保存与导出 PDF 共吃它） ——
  const activeWs = (): FWorksheet | null =>
    apiRef.current?.getActiveWorkbook()?.getActiveSheet() ?? null

  const printRange = (): PrintSetup['selection'] => {
    const ws = activeWs()
    const range = ws?.getSelection()?.getActiveRange()
    if (!ws || !range) return null
    return {
      r1: range.getRow(),
      c1: range.getColumn(),
      r2: range.getLastRow(),
      c2: range.getLastColumn(),
    }
  }

  const openPrintPanel = () => {
    if (printSetup) {
      setPrintSetup(null)
      return
    }
    const ws = activeWs()
    if (!ws) {
      flash('表格尚未就绪')
      return
    }
    const name = ws.getSheetName()
    const p = printRef.current.get(name) ?? null
    setPrintSetup({
      sheet: name,
      initial: p,
      maxRows: ws.getMaxRows(),
      maxCols: ws.getMaxColumns(),
      selection: printRange(),
    })
  }

  const confirmPrint = (p: SheetPrintPayload) => {
    if (!printSetup) return
    const name = printSetup.sheet
    printRef.current.set(name, p)
    markDirty(tab.id, true)
    setPrintSetup(null)
    flash(`页面设置已设到「${name}」，保存后随 xlsx 一起出去`)
  }

  const clearPrint = () => {
    if (!printSetup) return
    const name = printSetup.sheet
    printRef.current.delete(name)
    markDirty(tab.id, true)
    setPrintSetup(null)
    flash(`已清除「${name}」的页面设置（存盘后文件里不再声明纸面）`)
  }

  // ---- 定义名称管理器 ------------------------------------------------------
  const openNames = () => {
    if (!namesOpen) {
      setNamesView(namesRef.current.map((d) => ({ ...d })))
      setNamesErr('')
    }
    setNamesOpen((v) => !v)
  }
  const patchName = (i: number, p: Partial<DefinedNamePayload>) =>
    setNamesView((v) => v.map((d, k) => (k === i ? { ...d, ...p } : d)))
  const removeName = (i: number) => setNamesView((v) => v.filter((_, k) => k !== i))
  const addName = () => setNamesView((v) => [...v, { name: '', value: '' }])

  /** Excel 同款校验：合法名字 = 非空、不以数字开头、无空格、不像单元格地址、不占 C/R 保留字 */
  const nameProblem = (nm: string): string => {
    if (nm.startsWith('_xlnm.')) return `「${nm}」是系统保留名（_xlnm.* 前缀归 Excel 内部用）`
    if (/^[0-9]/.test(nm)) return `「${nm}」不能以数字开头`
    if (/\s/.test(nm)) return `「${nm}」不能含空格（要分隔用下划线）`
    if (/^[A-Za-z]{1,3}[0-9]{1,7}$/.test(nm) || /^[CR]$/i.test(nm))
      return `「${nm}」长得像单元格地址或 R/C 保留字，Excel 不收`
    return ''
  }
  const applyNames = () => {
    const seen = new Set<string>()
    for (const d of namesView) {
      const nm = d.name.trim()
      if (!nm) return setNamesErr('有名字还没起名')
      const prob = nameProblem(nm)
      if (prob) return setNamesErr(prob)
      if (!d.value.trim()) return setNamesErr(`「${nm}」还指着空——名字必须有所指（区域/公式/常量）`)
      const key = `${d.sheet ?? ''}|${nm}`
      if (seen.has(key)) return setNamesErr(`同一作用域里「${nm}」重名了`)
      seen.add(key)
    }
    namesRef.current = namesView.map((d) => ({
      ...d,
      name: d.name.trim(),
      value: d.value.trim(),
      sheet: d.sheet || undefined,
      hidden: d.hidden || undefined,
      comment: d.comment?.trim() || undefined,
    }))
    markDirty(tab.id, true)
    setNamesOpen(false)
    flash(`定义名称已更新（${namesRef.current.length} 枚），保存后随 xlsx 一起出去`)
  }

  // 图表侧通道：Univer 只把图表当一张浮动图片，载荷里的图表靠这份账本附着。
  // 保存与导出 PDF 吃的是同一份产物，否则"文件里有图、打印里没图"又会各说一次话
  const payloadWithCharts = (wb: FWorkbook, snapshot: IWorkbookData): WorkbookPayload => {
    const payload = workbookToPayload(snapshot)
    // 回贴作者与悬停提示：这两样 Univer 的模型装不下，不回贴就是"存一次盘，全都没了"
    for (const sheet of payload.sheets) {
      restampCellSide(sheet, cellSideRef.current.get(sheet.name))
    }
    // 打印设置同理：Univer 的快照根本没有这一层，界面改的与文件读来的都存在 printRef 里，
    // 不回帖就是"存一次盘，纸面设置没了"
    for (const sheet of payload.sheets) {
      const p = printRef.current.get(sheet.name)
      if (p && !sheet.print) sheet.print = p
    }
    // 工作簿默认字体也是 Univer 快照装不下的东西（它的 defaultStyle 是死槽），从侧通道回贴；
    // 快照里读不出这一层，所以这一笔就是存盘与导出共吃的唯一来源
    payload.defaultFont = defaultFontRef.current
    // 定义名称同理：名字管理器那一层只有侧通道知道，回贴后写侧才补得回 workbook.xml
    payload.definedNames = namesRef.current.length ? namesRef.current : undefined
    // 缺省行高同理按表名回贴：快照里那一层是 Univer 自己的排版数值，不是文件那一层的字节
    for (const sheet of payload.sheets) {
      const f = sheetFormatRef.current.get(sheet.name)
      if (f && !sheet.sheetFormat) sheet.sheetFormat = f
    }
    // 调和删除 → 同步锚点 → 取最新数值 → 按工作表附着
    for (const [id, item] of [...chartsRef.current]) {
      const ws = wb.getSheetByName(item.sheetName)
      if (!ws || !ws.getImages().some((im) => im.getId() === id)) {
        chartsRef.current.delete(id)
      }
    }
    const anchors = drawingAnchors(snapshot)
    const bySheet = new Map<string, ChartPayload[]>()
    for (const [id, item] of chartsRef.current) {
      let p = refreshPayloadValues(wb, item)
      const a = anchors.get(id)
      if (a) {
        p = {
          ...p,
          anchorRow: a.row,
          anchorCol: a.col,
          width: a.width || p.width,
          height: a.height || p.height,
        }
      }
      item.payload = p
      const list = bySheet.get(item.sheetName) ?? []
      list.push(p)
      bySheet.set(item.sheetName, list)
    }
    for (const sheet of payload.sheets) {
      const list = bySheet.get(sheet.name)
      if (list?.length) {
        sheet.charts = list.sort((a, b) => a.anchorRow - b.anchorRow || a.anchorCol - b.anchorCol)
      }
    }
    setChartCount(chartsRef.current.size)
    return payload
  }

  // 「已保存」那句的收尾时钟（在 lib/save-status.ts 里，PDF 头共用一份）：补趟开跑时撤掉它，见 save()
  const doneRef = useRef<ReturnType<typeof saveDoneTimer> | null>(null)
  if (!doneRef.current) doneRef.current = saveDoneTimer(setStatus)
  const done = doneRef.current

  const save = async (asNew: boolean) => {
    const api = apiRef.current
    const wb = api?.getActiveWorkbook()
    if (!api || !wb) return
    // 上一趟「已保存」的收尾：补的那一趟开跑时先撤掉它，否则那句话会在自己说完之前被抹成空的
    // （v0.65 那条"迟到那一趟不许抹活着那一趟"在写侧的形状）
    done.cancel()
    // 这一趟要说的话说在实测的那一段之前：小件全程 18ms、2 万行件 ~590ms，
    // 而那 590ms 里前 115~131ms 是主线程同步块（取快照 + 交进 IPC）、后 ~460ms 主线程是空闲的
    // ⇒ 想说有地方说；而 18ms 那一档说出口就是一闪的噪音，所以由 SAVE_BUSY_MS 那枚门拦着
    const busy = saveBusyTimer(setStatus)
    busy.arm()
    try {
      const snapshot = wb.save() as IWorkbookData
      const payload = payloadWithCharts(wb, snapshot)
      // 保留式写回：盘上还是 xlsx 原件（且这一轮目标也是 xlsx）就把原件路径交给写侧，
      // 让「读侧不认的部件」（图片、表格…）按表名映射搬进产物。新建簿没有原件，天然不带
      if (tab.path?.toLowerCase().endsWith('.xlsx')) payload.srcPath = tab.path
      let path = asNew ? undefined : tab.path
      if (!path) {
        // 挑路径那一段是等用户的手、不是等我们写盘 ⇒ 撤掉那扇门，选完了再挂回来
        busy.cancel()
        path =
          (await pickSaveFile(`${snapshot.name || '工作簿'}.xlsx`, ['xlsx', 'ods', 'csv'])) ??
          undefined
        if (!path) return
        busy.arm()
      }
      // 按目标扩展名分流：格式不匹配会把 xlsx 字节写进 .ods/.csv 路径，打开方直接认不出文件
      const lower = path.toLowerCase()
      const isOds = lower.endsWith('.ods')
      const isCsv = lower.endsWith('.csv')
      const writeNotes: string[] = []
      if (isOds) {
        writeNotes.push(...(await writeOds(path, payload)))
      } else if (isCsv) {
        await writeCsv(path, payload)
      } else {
        writeNotes.push(...(await writeXlsx(path, payload)))
      }
      renameTab(tab.id, baseName(path), path)
      markRecent(path, 'sheet')
      // ODS 写侧从 v0.128 起真含图表（ods_chart.rs）与条件格式（ods_cf.rs），
      // 所以这两族不再整族报丢；图型不支持（surface/bubble 这类）与色阶/数据条/
      // 图标集、非表达式判定那几箱由 write_ods 自带账回来（ods_chart_write_accounts /
      // ods_cf_write_accounts），在下面的 writeNotes 里说
      const hasFilterOrDv = payload.sheets.some((s) => s.filter || s.dataValidations?.length)
      // 页面设置是"这份纸该怎么摆"的那份设置：ODS/CSV 这一版都写不出，说清楚比静默丢强
      const hasPrint = payload.sheets.some((s) => s.print)
      // 格式本身装不下的东西先说，接着一句接写侧带回来的账（规则摆不进 OOXML、批注落在被盖住的格上这类）
      const lost: string[] = []
      if (isCsv)
        lost.push(
          'CSV 只含首个工作表，公式、样式、合并、图表、批注/链接、筛选/数据验证/条件格式与页面设置都不保留',
        )
      if (isOds) {
        if (hasFilterOrDv) lost.push('ODS 暂不含筛选与数据验证')
        if (hasPrint) lost.push('ODS 暂不含页面设置（纸张/边距/页眉页脚/分页符），导出的 PDF 仍照它排')
      }
      const notes = [...lost, ...writeNotes]
      done.show(notes)
    } catch (e) {
      // 失败那一路必须把「正在保存」换掉：那句话留在状态栏上就是"还在存"，而这一趟已经停了；
      // 失败那句按 v0.64 的规矩留着不清，用户才悬停得到原话
      setStatus(failStatus(e, '保存失败'))
      await message(failDialog(e), { title: '保存失败', kind: 'error' })
    } finally {
      busy.cancel()
    }
  }

  const saveRef = useRef(save)
  saveRef.current = save
  useEffect(() => registerSaver(tab.id, (asNew) => saveRef.current(asNew)), [tab.id])

  // Univer 是 canvas 渲染：PDF 走保存同源的工作簿载荷自绘 HTML 网格再打印。
  // 纸面流水线（图表位图、分页 HTML、实测行高、压页高档）只在导出时用，动态取，
  // 首开表格不再替这条动作路径付 sheet-print / sheet-print-setup / sheet-cf-print 的账。
  const exportPdfTo = async (path: string) => {
    const wb = apiRef.current?.getActiveWorkbook()
    if (!wb) throw new Error('表格尚未就绪')
    const payload = payloadWithCharts(wb, wb.save() as IWorkbookData)
    const { exportSheetPdf } = await import('../lib/sheet-export')
    const notes = await exportSheetPdf(path, payload, {
      dateText: new Date().toLocaleDateString(),
      fileName: tab.path ? baseName(tab.path) : undefined,
    })
    markRecent(path, 'pdf')
    setStatus(
      notes.length
        ? `已导出 PDF（${notes[0]}${notes.length > 1 ? `，另有 ${notes.length - 1} 条说明` : ''}）`
        : '已导出 PDF',
    )
    setTimeout(() => setStatus(''), notes.length ? 5000 : 1500)
  }
  const exportPdfToRef = useRef(exportPdfTo)
  exportPdfToRef.current = exportPdfTo

  const exportPdf = async () => {
    try {
      const path = await pickSaveFile(
        (tab.path ? baseName(tab.path).replace(/\.[^.]+$/, '') : '工作簿') + '.pdf',
        ['pdf'],
      )
      if (!path) return
      setStatus('正在生成 PDF…')
      await exportPdfToRef.current(path)
    } catch (e) {
      setStatus('')
      await message(failDialog(e), { title: '导出 PDF 失败', kind: 'error' })
    }
  }

  if (import.meta.env.DEV) {
    const w = window as unknown as Record<string, unknown>
    w.__oofSheet = { exportPdfTo: (p: string) => exportPdfToRef.current(p) }
    // 按标签取实例：多标签时全局别名会被最后一次渲染改走（v0.41 冒烟踩过）
    const byTab = (w.__oofSheetByTab ??= {}) as Record<
      string,
      {
        save: (asNew: boolean) => Promise<void>
        exportPdfTo: (p: string) => Promise<void>
        printPlan: () => unknown
        printHtml: (zooms?: (number | null)[]) => string
        printSetup: () => Array<[string, SheetPrintPayload]>
        printSet: (name: string, p: SheetPrintPayload | null) => boolean
        selectRange: (r: number, c: number, rows: number, cols: number) => boolean
      }
    >
    byTab[tab.id] = {
      save: (asNew: boolean) => saveRef.current(asNew),
      exportPdfTo: (p: string) => exportPdfToRef.current(p),
      // 侧通道现在是什么：面板改完没点确定应当与点了确定完全不同，冒烟靠这条分辨
      printSetup: () => [...printRef.current].map(([n, p]) => [n, structuredClone(p)] as [string, SheetPrintPayload]),
      // 冒烟用：把页面设置直接写进侧通道——落笔处与面板「确定」是同一行，省掉一串点击后
      // 仍能核对打印几何（面板本身的接线是 v0.52 冒烟量的）；传 null 走「清除这张表的设置」那一路
      printSet: (name, p) => {
        if (p) printRef.current.set(name, structuredClone(p))
        else printRef.current.delete(name)
        markDirty(tab.id, true)
        return printRef.current.has(name)
      },
      // 冒烟用：门面现设选区，让「用当前选区」那几条按钮有确定的输入
      selectRange: (r, c, rows, cols) => {
        const ws = apiRef.current?.getActiveWorkbook()?.getActiveSheet()
        if (!ws) return false
        ws.getRange(r, c, rows, cols).activate()
        return true
      },
      // 探针用：把**将要上纸的那一份 HTML**交出去，让脚本自己挂起来量。
      // 为什么要这一枚：分页的账是模拟算的，纸上真落几行是浏览器排的，两者对不上时
      // 只靠自家函数永远自证清白——量真实布局的推进量得从同一份 DOM 起
      printHtml: (zooms?: (number | null)[]) => {
        const wb = apiRef.current?.getActiveWorkbook()
        if (!wb) return ''
        const payload = payloadWithCharts(wb, wb.save() as IWorkbookData)
        return sheetsToPrintHtml(payload, undefined, {
          dateText: '2026-01-01',
          fileName: tab.path ? baseName(tab.path) : undefined,
        }, { zooms }).html
      },
      // 冒烟用：打印这一页"打算怎么画、哪些没画"的账面，不经渲染就能核对
      printPlan: () => {
        const wb = apiRef.current?.getActiveWorkbook()
        if (!wb) return null
        const payload = payloadWithCharts(wb, wb.save() as IWorkbookData)
        const { html, notes, plans, job } = sheetsToPrintHtml(payload, undefined, {
          dateText: '2026-01-01',
          fileName: tab.path ? baseName(tab.path) : undefined,
        })
        const count = (re: RegExp) => (html.match(re) ?? []).length
        return {
          // 侧通道里那一层（工作簿默认字体）：正文与页眉的底数都从它起，冒烟据此分辨"文件说的"与"我们兜的"
          defaultFont: payload.defaultFont ?? null,
          // 按表回贴的那一层缺省行高：这一枚只走保真往返（不上纸），冒烟核的是"侧通道 → 载荷"这一段通没通
          sheetFormats: payload.sheets.map((s) => s.sheetFormat ?? null),
          rules: payload.sheets.map((s) => s.condFormats?.length ?? 0),
          cfNotes: payload.sheets.flatMap((s) => evalSheetCondFormats(s).notes),
          charts: payload.sheets.map((s) =>
            (s.charts ?? []).map((c) => ({ w: c.width, h: c.height, ar: c.anchorRow, ac: c.anchorCol })),
          ),
          // 这一趟的纸面：PrintToPdf 真正吃的那三个数，与页眉页脚那份 @page
          job: {
            page: job.pageSizeInches,
            margins: job.margins,
            capacityPx: job.capacityPx,
            capacityHeightPx: job.capacityHeightPx,
            hf: job.pageStyle,
          },
          // 每张表自己想要的纸（各表不一致时账在 job 的 notes 里）
          plans: plans.map((p, i) => ({
            name: payload.sheets[i]?.name ?? '',
            page: p.pageSizeInches,
            margins: p.margins,
            basePx: p.defaultFontPx,
            zoom: p.zoom,
            gridLines: p.gridLines,
            headings: p.headings,
            hCentered: p.hCentered,
            vCentered: p.vCentered,
            fitToWidthPages: p.fitToWidthPages,
            fitToHeightPages: p.fitToHeightPages,
            firstPageNumber: p.firstPageNumber,
            printArea: p.printArea,
            titleRows: p.titleRows,
            titleCols: p.titleCols,
            pageBreakRows: p.pageBreakRows,
            colBreaks: p.colBreaks,
            notes: p.notes,
          })),
          // 结构计数：打印将要吃的 HTML 里各类节点各几枚，纸上有没有真东西就看这些
          tables: count(/<table /g),
          // 正文底数落在 <section> 上的那几枚自定义属性（含值），冒烟按张核
          baseVars: html.match(/--oof-print-base-size:[0-9.]+px/g) ?? [],
          bands: count(/class="sheet-print-band/g),
          bandBreaks: count(/class="sheet-print-band sheet-print-break"/g),
          thead: count(/<thead>/g),
          rowBreaks: count(/<tr class="sheet-print-break"/g),
          headingCells: count(/<th class="sheet-print-heading"/g),
          gridClass: count(/class="sheet-print-table sheet-print-grid"/g),
          zoomAttr: count(/style="zoom:/g),
          centered: count(/margin-left:auto/g),
          onPaperNotes: count(/class="sheet-print-note"/g),
          notes,
        }
      },
    }
  }

  return (
    <div className="editor-pane">
      <div className="editor-toolbar">
        <button className="tool-btn" onClick={() => save(false)}>保存</button>
        <button className="tool-btn" onClick={() => save(true)}>另存为…</button>
        <button className="tool-btn" onClick={() => setDialogOpen((v) => !v)}>插入图表</button>
        <button className="tool-btn" onClick={() => setChartListOpen((v) => !v)} title="点开已有图表改类型、标题或数据区">编辑图表{chartCount > 0 ? ` (${chartCount})` : ''}</button>
        <button className="tool-btn" onClick={openPivot} title="选源数据区（首行字段名）→ 配行/列/值 → 透视结果写到当前表">数据透视表</button>
        <button className="tool-btn" onClick={() => void exportPdf()} title="自绘网格，纸面照文件的页面设置">导出 PDF</button>
        <button className="tool-btn" onClick={openPrintPanel} title="这一张表该怎么摆到纸上：纸张/边距/页眉页脚/分页">页面设置</button>
        <button
          className="tool-btn"
          onClick={openNames}
          title="公式引用的名字账本：区域/公式/常量都可以起名，写回随 xlsx 出去"
        >
          定义名称{namesRef.current.length > 0 ? ` (${namesRef.current.length})` : ''}
        </button>
        <button
          className="tool-btn"
          onClick={() => void toggleMacroPanel()}
          title="VBA 宏：把这一张表里的 X 全换成 Y、给超过平均的格子标红、给首行上底色……"
        >
          宏
        </button>
        {chartCount > 0 && (
          <button className="tool-btn" onClick={refreshCharts}>刷新图表 ({chartCount})</button>
        )}
        {dialogOpen && (
          <div className="chart-pop">
            <label>
              类型
              <select value={chartType} onChange={(e) => setChartType(e.target.value)}>
                {CHART_TYPES.map(([v, label]) => (
                  <option key={v} value={v}>{label}</option>
                ))}
              </select>
            </label>
            {CARTESIAN.includes(chartType) && (
              <label>
                分组
                <select value={grouping} onChange={(e) => setGrouping(e.target.value)}>
                  <option value="standard">标准</option>
                  <option value="stacked">堆叠</option>
                  <option value="percentStacked">百分比堆叠</option>
                </select>
              </label>
            )}
            <label>
              标题
              <input
                value={chartTitle}
                placeholder="（可留空）"
                onChange={(e) => setChartTitle(e.target.value)}
              />
            </label>
            <div className="chart-pop-actions">
              <button className="tool-btn tool-btn-primary" onClick={confirmInsert}>插入</button>
              <button className="tool-btn" onClick={() => setDialogOpen(false)}>取消</button>
            </div>
          </div>
        )}
        {chartListOpen && (
          <div className="chart-pop">
            <div className="chart-pop-title">已有图表（点一个编辑）</div>
            {chartsRef.current.size === 0 && <div className="chart-pop-empty">还没有图表，先选中数据区再「插入图表」</div>}
            {Array.from(chartsRef.current.entries()).map(([id, item], i) => (
              <div key={id} className="chart-list-row">
                <button className="tool-btn" onClick={() => openChartEdit(id)}>
                  {i + 1}. {item.payload.title || item.payload.chartType} · {item.sheetName}
                </button>
                <button className="tool-btn" onClick={() => deleteChart(id)} title="删除这张图表">删</button>
              </div>
            ))}
            <div className="chart-pop-actions">
              <button className="tool-btn" onClick={() => setChartListOpen(false)}>关闭</button>
            </div>
          </div>
        )}
        {editChartId && (
          <div className="chart-pop">
            <div className="chart-pop-title">编辑图表</div>
            <label>
              类型
              <select value={editType} onChange={(e) => setEditType(e.target.value)}>
                {CHART_TYPES.map(([v, label]) => (
                  <option key={v} value={v}>{label}</option>
                ))}
              </select>
            </label>
            {CARTESIAN.includes(editType) && (
              <label>
                分组
                <select value={editGrouping} onChange={(e) => setEditGrouping(e.target.value)}>
                  <option value="standard">标准</option>
                  <option value="stacked">堆叠</option>
                  <option value="percentStacked">百分比堆叠</option>
                </select>
              </label>
            )}
            <label>
              标题
              <input value={editTitle} placeholder="（可留空）" onChange={(e) => setEditTitle(e.target.value)} />
            </label>
            <div className="chart-axis-edit">
              <span className="chart-pop-title">主值轴</span>
              <label>轴标题<input value={editAxisTitle} placeholder="（可留空）" onChange={(e) => setEditAxisTitle(e.target.value)} /></label>
              <label>最小<input value={editAxisMin} placeholder="自动" onChange={(e) => setEditAxisMin(e.target.value)} /></label>
              <label>最大<input value={editAxisMax} placeholder="自动" onChange={(e) => setEditAxisMax(e.target.value)} /></label>
              <label>对数底<input value={editAxisLog} placeholder="线性" onChange={(e) => setEditAxisLog(e.target.value)} /></label>
              <label>刻度步长<input value={editAxisMajor} placeholder="自动" onChange={(e) => setEditAxisMajor(e.target.value)} /></label>
              <label>显示单位
                <select value={editAxisUnit} onChange={(e) => setEditAxisUnit(e.target.value)}>
                  <option value="">（无）</option>
                  <option value="hundreds">百</option>
                  <option value="thousands">千</option>
                  <option value="tenThousands">万</option>
                  <option value="millions">百万</option>
                  <option value="billions">十亿</option>
                </select>
              </label>
              <label className="tb-check" title="倒序刻度"><input type="checkbox" checked={editAxisReverse} onChange={(e) => setEditAxisReverse(e.target.checked)} /> 倒序</label>
              <label className="tb-check" title="整根轴不显示"><input type="checkbox" checked={editAxisHidden} onChange={(e) => setEditAxisHidden(e.target.checked)} /> 隐藏轴</label>
            </div>
            {editSeries.length > 0 && (
              <div className="chart-axis-edit">
                <span className="chart-pop-title">逐系列图型 / 次轴</span>
                {editSeries.map((s, si) => (
                  <div key={si} className="chart-series-row">
                    <span className="chart-series-name" title={s.name || `系列${si + 1}`}>{s.name || `系列${si + 1}`}</span>
                    <select
                      className="tb-select"
                      title="本系列图型（组合图：与主图型不同才生效）"
                      value={s.chartType ?? ''}
                      onChange={(e) => setEditSeries((prev) => prev.map((x, k) =>
                        k === si ? { ...x, chartType: e.target.value || undefined } : x))}
                    >
                      <option value="">随主图型</option>
                      <option value="column">柱形</option>
                      <option value="line">折线</option>
                      <option value="area">面积</option>
                    </select>
                    <label className="tb-check" title="画在右值轴（量纲差得远的那条）">
                      <input type="checkbox" checked={s.secondaryAxis === true}
                        onChange={(e) => setEditSeries((prev) => prev.map((x, k) =>
                          k === si ? { ...x, secondaryAxis: e.target.checked || undefined } : x))}
                      /> 次轴
                    </label>
                  </div>
                ))}
              </div>
            )}
            <div className="chart-pop-actions">
              <button className="tool-btn tool-btn-primary" onClick={() => void confirmChartEdit()}>保存</button>
              <button className="tool-btn" onClick={() => void retargetChart()} title="先在工作表上选 ≥2行×2列，再点这里">用当前选区作数据区</button>
              <button className="tool-btn" onClick={() => setEditChartId(null)}>取消</button>
            </div>
          </div>
        )}
        {pivotOpen && (
          <div className="pivot-pop">
            <div className="chart-pop-title">数据透视表 · {pivotSource}</div>
            <label>行字段
              <select value={pivotRowField} onChange={(e) => setPivotRowField(e.target.value)}>
                <option value="">（无）</option>
                {(pivotGridRef.current?.[0] ?? []).map((h, i) => <option key={i} value={String(h)}>{String(h)}</option>)}
              </select>
            </label>
            <label>列字段
              <select value={pivotColField} onChange={(e) => setPivotColField(e.target.value)}>
                <option value="">（无）</option>
                {(pivotGridRef.current?.[0] ?? []).map((h, i) => <option key={i} value={String(h)}>{String(h)}</option>)}
              </select>
            </label>
            <label>值字段
              <select value={pivotValueField} onChange={(e) => setPivotValueField(e.target.value)}>
                {(pivotGridRef.current?.[0] ?? []).map((h, i) => <option key={i} value={String(h)}>{String(h)}</option>)}
              </select>
            </label>
            <label>汇总
              <select value={pivotAgg} onChange={(e) => setPivotAgg(e.target.value as PivotAgg)}>
                {PIVOT_AGGS.map((a) => <option key={a.value} value={a.value}>{a.label}</option>)}
              </select>
            </label>
            <div className="chart-pop-actions">
              <button className="tool-btn tool-btn-primary" onClick={previewPivot}>预览</button>
              <button className="tool-btn tool-btn-primary" onClick={writePivot} disabled={!pivotResult?.rows.length}>写入当前表</button>
              <button className="tool-btn" onClick={() => setPivotOpen(false)}>取消</button>
            </div>
            {pivotResult && pivotResult.rows.length > 0 && (
              <table className="pivot-preview">
                <tbody>
                  {pivotResult.rows.map((r, i) => (
                    <tr key={i}>{r.map((c, j) => <td key={j}>{c}</td>)}</tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        )}
        {printSetup && (
          <Suspense fallback={null}>
            <SheetPrintPanel
              sheetName={printSetup.sheet}
              initial={printSetup.initial}
              maxRows={printSetup.maxRows}
              maxCols={printSetup.maxCols}
              selection={printSetup.selection}
              sheetAlive={!!apiRef.current?.getActiveWorkbook()?.getSheetByName(printSetup.sheet)}
              onConfirm={confirmPrint}
              onClear={clearPrint}
              onClose={() => setPrintSetup(null)}
              onHint={flash}
            />
          </Suspense>
        )}
        {namesOpen &&
          (() => {
            const sheetOpts = apiRef.current?.getActiveWorkbook()?.getSheets().map((s) => s.getSheetName()) ?? []
            return (
              <div className="names-pop">
                <div className="print-pop-title">
                  定义名称
                  <span className="print-pop-sub">
                    公式引用的名字账本（如 =税率*金额）。删掉被公式引用的名字，公式会变 #NAME?——应用前都可「取消」反悔
                  </span>
                </div>
                {namesView.length === 0 && (
                  <div className="names-pop-empty">这个文件还没有用户定义名称——新增一枚，给常用区域或公式起个名字</div>
                )}
                {namesView.map((d, i) => (
                  <div className="names-row" key={i}>
                    <input
                      className="names-name"
                      value={d.name}
                      placeholder="名字"
                      title={d.comment || undefined}
                      onChange={(e) => patchName(i, { name: e.target.value })}
                    />
                    <input
                      className="names-value"
                      value={d.value}
                      placeholder="所指：区域如 参数!$A$1，或公式如 SUM(Sheet1!$B$2:$B$9)"
                      onChange={(e) => patchName(i, { value: e.target.value })}
                    />
                    <select
                      value={d.sheet ?? ''}
                      title="作用域：工作簿级全簿可见；表级只在该表可见"
                      onChange={(e) => patchName(i, { sheet: e.target.value || undefined })}
                    >
                      <option value="">工作簿级</option>
                      {sheetOpts.map((n) => (
                        <option key={n} value={n}>{n}</option>
                      ))}
                    </select>
                    <button className="tool-btn" title="移除这枚（应用前可取消反悔）" onClick={() => removeName(i)}>
                      ×
                    </button>
                  </div>
                ))}
                <div className="names-pop-actions">
                  <button className="tool-btn" onClick={addName}>新增一枚</button>
                  {namesErr && <span className="names-pop-err">{namesErr}</span>}
                  <span className="names-pop-spring" />
                  <button className="tool-btn tool-btn-primary" onClick={applyNames}>应用</button>
                  <button className="tool-btn" onClick={() => setNamesOpen(false)}>取消</button>
                </div>
              </div>
            )
          })()}
        {status && (
          <span className="editor-status" role="status" aria-live="polite" aria-atomic="true"
          title={statusTip(status)}>
            {statusText(status)}
          </span>
        )}
        <span className="editor-hint">内核: Univer (Apache-2.0) · xlsx 读写: calamine / rust_xlsxwriter · 图表渲染: VChart (MIT)</span>
        {macroOpen && (
          <div className="doc-toolbar doc-macro-bar">
            <span className="tb-label">宏</span>
            <select
              className="tb-select"
              value={macroSel}
              onChange={(e) => macroOpenOne(e.target.value)}
              title="选一条宏。内置那两条删不掉，可以照着改出自己的"
            >
              <option value="">（选一条）</option>
              {macros.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.name}
                  {m.builtin ? '（内置）' : ''}
                </option>
              ))}
            </select>
            {btn('新建', macroAdd, false, '从选中的那条复制一份出来改')}
            {btn('VBA 样例', macroSampleVba, false, '填一条能跑的 VBA 宏当起点（Sub/Cells/Range/Interior.Color 都在里面）')}
            {macroIsVba &&
              btn(vbaShow ? '藏起转译' : '看转译', () => setVbaShow((v) => !v), vbaShow, '把这段 VBA 转出来的 JS 摊开看')}
            {btn(
              '运行 VBA',
              macroRun,
              false,
              macroIsVba
                ? '先转译成 JS 再跑（转译出错会连行号一起报出来）'
                : !macroCurrent
                  ? '先选一条宏'
                  : '这段看着不像 VBA，表格里只认 VBA 子集',
            )}
            {macroCurrent && (
              <>
                {btn('保存', macroSave, false, '把文本框里的代码存回这条宏')}
                {!macroCurrent.builtin &&
                  btn('删除', () => macroDrop(macroCurrent.id), false, '删掉这条宏')}
              </>
            )}
            {macroSel && (
              <textarea
                className="doc-macro-code"
                spellCheck={false}
                value={macroCode}
                onChange={(e) => setMacroCode(e.target.value)}
                placeholder={
                  macroIsVba
                    ? "' VBA 宏：Sub Main() … End Sub。可用的对象模型见「看转译」旁边的提示"
                    : '// 表格里的宏只认 VBA'
                }
              />
            )}
            {macroIsVba && (
              <span className="tb-label doc-macro-vba">
                认出这是 VBA：会先转译成 JS 再跑。支持 Sub/Function、If/For/Do/Select/With、
                With、数组、字符串函数，以及 Workbooks/Worksheets/Range/Cells/Interior 这一套对象模型；
                不支持 GoTo、类模块、多维数组、日期字面量——撞上了会报带行号的错
              </span>
            )}
            {vbaPreview && (
              <pre className={`doc-macro-pre${vbaPreview.ok ? '' : ' err'}`}>
                {vbaPreview.ok ? vbaPreview.code : `转译失败：${vbaPreview.error}`}
              </pre>
            )}
            {macroOut && (
              <div className={`doc-macro-out${macroOut.ok ? '' : ' err'}`}>
                {macroOut.log.map((l, i) => (
                  <div key={i}>{l}</div>
                ))}
                {!macroOut.ok && <div>出错：{macroOut.error}</div>}
                {macroOut.ok && !macroOut.log.length && <div>（跑完了，没输出）</div>}
              </div>
            )}
            <span className="tb-label doc-macro-warn">
              只跑自己写的宏：`new Function` 不是安全边界，来路不明的脚本能碰到这个页面上的东西
            </span>
          </div>
        )}
      </div>
      <div className="sheet-container" ref={containerRef} />
    </div>
  )
}

export default memo(SheetEditor)
