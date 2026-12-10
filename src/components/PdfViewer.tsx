import { lazy, memo, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from 'react'
import './PdfViewer.css'
import { openUrl } from '@tauri-apps/plugin-opener'
import * as pdfjsLib from 'pdfjs-dist'
import { OPS, TextLayer } from 'pdfjs-dist'
import { recognizeCanvas, ocrToPageText, disposeOcrWorker, hasTextLayer, OCR_LANGS, type OcrLang } from '../lib/pdf-ocr'
import type { PDFDocumentLoadingTask, PDFDocumentProxy, RenderTask } from 'pdfjs-dist'
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url'
import type { Tab } from '../store'
import { useApp } from '../store'
import { readBytes, writeBytes, pickDirectory, pickPdfFiles, pickSaveFile, pickStampImage } from '../lib/fs'
import { baseName } from '../lib/path'
import { preparePdfSource } from '../lib/pdf-range'
import { takePdf } from '../lib/open-prefetch'
import { registerSaver } from '../lib/registry'
import { saveBusyTimer, saveDoneTimer } from '../lib/save-status'
import { failRaw, failStatus, statusText, statusTip } from '../lib/fail-msg'
import { exportPdfWithOverlay } from '../lib/pdfprint'
import { PWD_MEMORY_NOTE, pwdCancelledText, pwdPromptText, pwdReason, type PwdReason } from '../lib/pdf-password'
import { countTextHits, findCountText, shouldPublish, type FindStatus } from '../lib/pdf-search'
import {
  allPdfOutlineParentsCollapsed,
  filterPdfOutline,
  outlineParentIndices,
  toggleAllPdfOutlineCollapsed,
  togglePdfOutlineCollapsed,
  visiblePdfOutline,
} from '../lib/pdf-outline'
import {
  filterPdfAnnos,
  pdfAnnoKindCounts,
  PDF_ANNO_FILTER_KINDS,
  PDF_ANNO_KIND_LABEL,
  type PdfAnnoFilterKind,
} from '../lib/pdf-anno-filter'
// v0.176 查找替换：规划与定位是纯函数，这里只做几何/底色适配与入队
import { replacementPlan, locateReplace } from '../lib/pdf-replace'
import { PDF_OBJECTS_PER_TICK } from '../lib/pdf-ticks'
import { pageHasOverlay } from '../lib/pdf-page-overlay'
import {
  clampPdfPage,
  fromDisplayPoints,
  fromDisplayRect,
  normRot,
  pageNav,
  parsePageSpec,
  textItemBox,
  toDisplayPoints,
  toDisplayRect,
  type PdfRect,
  type TextItemGeom,
} from '../lib/pdf-geo'
import { fitZoom, pdfScaleBy, PDF_SCALE_MAX as SCALE_MAX, PDF_SCALE_MIN as SCALE_MIN, type FitMode } from '../lib/view-zoom'
import { pdfContextItems, pdfPageContextItems, clampMenuPos, type CtxItem } from '../lib/context-menu'
import { pageScrollTarget, pageAtViewportTop, visiblePageRange } from '../lib/pdf-scroll'
import { thumbScrollTop } from '../lib/thumb-scroll'
import {
  EMPTY_PDF_INFO,
  PDF_INFO_EDITABLES,
  applyPdfInfo,
  normalizePdfInfo,
  pdfDateLabel,
  pdfDocumentLanguage,
  pdfInfoAccessibility,
  pdfInfoDirtyFields,
  pdfInfoFromInfo,
  type PdfDocInfo,
  type PdfInfoEditableKey,
  type PdfMarkInfo,
} from '../lib/pdf-info'
import { pdfStandardClaimsFromXmp } from '../lib/pdf-standards'
import { pdfPageScan, pdfPageTextChars, type PdfPageScan } from '../lib/pdf-page-scan'
import { pdfPageFromInput, pdfPageLabelBadge, pdfPageTargetLabel } from '../lib/pdf-page-labels'
import { pdfFontUsage, type PdfFontFaceInfo, type PdfFontUse } from '../lib/pdf-fonts'
import { pdfLinkTargetLabel, resolvePdfDestPage, sanitizePdfLinkUrl } from '../lib/pdf-links'
import { layoutTextBlocks, type PdfLayoutBlock } from '../lib/pdf-layout'
import { annoNudgeDelta, nudgeAnno } from '../lib/pdf-anno-move'
import { duplicateAnno } from '../lib/pdf-anno-clone'
import { groupByPage } from '../lib/page-index'
import { createFrameGate } from '../lib/frame-gate'
import { createUndoStack, type UndoStack } from '../lib/history'

import { sampleBackdrop, applyTextEdits, type TextEdit } from '../lib/pdf-text-edit'
import {
  duplicatePagesInPlace,
  extractPages,
  insertBlankPagesInPlace,
  mergePdfs,
  movePagesInPlace,
  removePagesInPlace,
  rotatePagesInPlace,
  splitPdf,
} from '../lib/pdf-pages'
import {
  applyFormValues,
  bytesToBase64,
  dataUrlToBytes,
  groupWidgets,
  widgetFromAnnotation,
  type FormWidget,
  type RawAnno,
} from '../lib/pdf-forms'

pdfjsLib.GlobalWorkerOptions.workerSrc = workerUrl

// 属性页的「当前页结构」只读面板：结构树归一化、统计与整段 JSX 都在这一块，
// 只有用户点开属性页时才取，PDF 首开不再背 pdf-struct / pdf-layout-kinds。
const PdfStructPanel = lazy(() => import('./PdfStructPanel'))

interface Props {
  tab: Tab
}

// 全文搜索：命中上限防大文档卡死；输入防抖
const SEARCH_MAX_HITS = 500
const SEARCH_DEBOUNCE_MS = 200
// 视口外预渲染余量：约一屏，滚动方向上的下一页/层提前就绪
const PRERENDER_MARGIN_PX = 800
// 已渲染页位图缓存（LRU）：回视口只 drawImage 免重栅格化；scale/dpr 不一致即视为未命中
const BITMAP_CACHE_MAX = 8
// 像素总量上限（约 8 张 A4@2x）：高倍缩放下单页就有几十 MB，只限页数会撑爆
const BITMAP_CACHE_PX = 32_000_000
// 侧栏缩略图固定宽度（CSS px）：与主视图缩放无关
const THUMB_W = 120
// 第一页尺寸还没读回来时的占位，保持同一对象，侧栏行缓存不会因字面量换引用失效
const DEFAULT_PAGE_SIZE = { w: 595, h: 842 }
// 大纲条目上限：恶意/异常深文档防御
const OUTLINE_MAX = 1000

/**
 * 关标签时文档与 transport 被销毁，在途的 getPage/render 就抛 Transport destroyed。
 * 后台补齐（页尺寸、大纲、标注）据此把"拆除的声音"与"文件真的读不出"分开：前者是用户已经把这一页
 * 关掉了，不入账；后者要说，否则侧栏空着而用户不知道为什么空。
 */
const isTeardown = (e: unknown) => failRaw(e).toLowerCase().includes('transport destroyed')

interface OutlineEntry {
  title: string
  page: number | null
  depth: number
}

interface ThumbSlot {
  rendering: boolean
  done: boolean
  task: RenderTask | null
}

// —— 标注：矩形以 PDF 点为单位、左上原点（渲染 ×scale，写回时翻转 y）——
const ANNO_COLORS = ['#fde047', '#86efac', '#93c5fd', '#fca5a5']

interface AnnoRect {
  x: number
  y: number
  w: number
  h: number
}

interface PdfAnno {
  id: string
  kind: 'highlight' | 'note' | 'rect' | 'ellipse' | 'line' | 'ink' | 'stamp' | 'textbox'
  page: number
  rects: AnnoRect[]
  // 形状几何：line=[[p1,p2]]、ink=多笔折线；rect/ellipse 只存 rects[0] 包围盒
  polys?: number[][][]
  color: string
  text?: string
  content?: string
  // 文本框（FreeText）的字号，单位是 PDF 点。缺省按 12 落
  fs?: number
  // 图章的图片（dataURL，png/jpg）；尺寸在 rects[0] 里
  data?: string
}

// v0.309：/Link 注解转成页面上的点击热区；url 与 targetPage 至多一个。
interface PdfLink {
  id: string
  page: number
  rects: AnnoRect[]
  url?: string
  targetPage?: number
}

// 没有标注/表单的页共用同一枚空数组：每页 `?? []` 会在每次 render 里新分配 2300 个数组。
const NO_ANNOS: PdfAnno[] = []
const NO_FORMS: FormWidget[] = []
const NO_EDITS: TextEdit[] = []
const NO_LINKS: PdfLink[] = []

// 文本框（v0.128）：PDF 没有"可编辑的文字层"这回事——页面内容流里的文字是一串
// 「在这个坐标画这个字形」，改一个字要重排整行。所有真正的 PDF 编辑器（Acrobat/WPS/预览）
// 走的都是同一条路：**另起一枚 /FreeText 注解**叠在原文字上，字由阅读器按 /DA 自己画。
// 好处是不必嵌字体（中文也就不会画成方块），坏处是它不是原文档的文字——
// 别人拿到的文件里，这是一枚批注，不是被改过的正文。这一版的诚实说法就叫「加字」而不是「改字」。
const TEXTBOX_FS_DEFAULT = 12
const TEXTBOX_W_PT = 180

const SHAPE_KINDS = new Set(['rect', 'ellipse', 'line', 'ink'])
const isShape = (a: PdfAnno) => SHAPE_KINDS.has(a.kind)
const SHAPE_LABEL: Record<string, string> = { rect: '▭ 矩形', ellipse: '◯ 椭圆', line: '↗ 直线', ink: '✏ 手绘' }
// 图章落章默认宽度（pt）：A4 上约半指宽，落完还能拖
const STAMP_W_PT = 140

// v0.281：页壳单独 memo。空页只随页号/尺寸/工具变，滚动换 curPage 时整棵页壳复用，
// 不再让 React 每帧重走 2300 个 div+canvas+textlayer；有标注/表单/草稿的页才带 children。
const PdfPageShell = memo(function PdfPageShell({
  n,
  width,
  height,
  tool,
  onTextPick,
  children,
}: {
  n: number
  width: number
  height: number
  tool: 'text' | 'anno' | 'textedit'
  onTextPick: ((e: React.MouseEvent<HTMLDivElement>, n: number) => void) | null
  children?: React.ReactNode
}) {
  return (
    <div
      data-page={n}
      className={`pdf-page${tool === 'anno' ? ' anno-mode' : ''}${tool === 'textedit' ? ' textedit-mode' : ''}`}
      style={{ width, height }}
      onClickCapture={onTextPick ? (e) => onTextPick(e, n) : undefined}
    >
      <canvas className="pdf-canvas" />
      <div className="pdf-textlayer" />
      {children}
    </div>
  )
})

// 点集 → 左上原点包围盒
function bboxOf(pts: number[][][]): AnnoRect {
  let x0 = Infinity
  let y0 = Infinity
  let x1 = -Infinity
  let y1 = -Infinity
  for (const s of pts)
    for (const [x, y] of s) {
      x0 = Math.min(x0, x)
      y0 = Math.min(y0, y)
      x1 = Math.max(x1, x)
      y1 = Math.max(y1, y)
    }
  return { x: x0, y: y0, w: Math.max(x1 - x0, 1), h: Math.max(y1 - y0, 1) }
}

interface AnnoPop {
  x: number
  y: number
  page: number
  rects: AnnoRect[]
  text: string
  mode: 'menu' | 'note'
  content: string
}

let annoSeq = 0
const nid = () => `an${++annoSeq}`

// pdf.js 注解颜色 [0-255×3] → #rrggbb
function rgbHex(c: number[] | Uint8Array | undefined): string {
  if (!c || c.length < 3) return ANNO_COLORS[0]
  const h = (v: number) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')
  return `#${h(c[0])}${h(c[1])}${h(c[2])}`
}

interface PageBitmap {
  canvas: HTMLCanvasElement
  scale: number
  dpr: number
}

interface PageText {
  items: string[]
  full: string
  starts: number[]
}

interface Match {
  page: number
  bItem: number
  bOff: number
  eItem: number
  eOff: number
  /** v0.176：命中处的原文（保留原始大小写），替换时按它在文字项几何里定位 */
  from: string
}

interface PageSlot {
  cancelled: boolean
  rendering: boolean
  done: boolean
  task: RenderTask | null
  layer: TextLayer | null
}

// 全局偏移 →（文本项下标, 项内偏移）
function locate(t: PageText, pos: number) {
  let i = 0
  while (i < t.items.length - 1 && pos >= t.starts[i] + t.items[i].length) i++
  return { item: i, off: pos - t.starts[i] }
}

function PdfViewer({ tab }: Props) {
  const [status, setStatus] = useState<string>(tab.path ? '正在加载…' : '未关联文件')
  const [doc, setDoc] = useState<PDFDocumentProxy | null>(null)
  const [scale, setScale] = useState(1.25)
  // v0.262：工具条 ＋/－、Ctrl+滚轮、Ctrl+＋/－、右键菜单共用这一对入口，
  // 步进与边界只在 view-zoom.ts 的 pdfScaleBy 里写一遍
  const zoomIn = () => setScale((s) => pdfScaleBy(s, true))
  const zoomOut = () => setScale((s) => pdfScaleBy(s, false))
  const [sizes, setSizes] = useState<Record<number, { w: number; h: number }>>({})
  const [curPage, setCurPage] = useState(1)
  // v0.319：/PageLabels 的只读标签（印刷页码）；null 表示未声明或还没读到。
  const [pageLabels, setPageLabels] = useState<string[] | null>(null)
  // v0.325：页码框的草稿。输入标签（iv / A-1）时不能像数字框那样每键就跳，
  // 回车或失焦才提交；curPage 变化（滚动、按钮、大纲）时回填物理页号。
  const [pageInput, setPageInput] = useState('1')
  // OCR（v0.232）：按页识别扫描件，结果进 pageTexts 让搜索可及；文本留在面板供复制
  const [ocrOpen, setOcrOpen] = useState(false)
  const [ocrLang, setOcrLang] = useState<OcrLang>('chi_sim')
  const [ocrBusy, setOcrBusy] = useState(false)
  const [ocrText, setOcrText] = useState('')
  const [ocrInfo, setOcrInfo] = useState('')
  // v0.318：打开 OCR 面板时检测当前页是文本页、疑似扫描页还是空白/纯矢量页。
  const [ocrScan, setOcrScan] = useState<PdfPageScan | null>(null)
  const [ocrScanLoading, setOcrScanLoading] = useState(false)
  const [ocrScanError, setOcrScanError] = useState('')
  const ocrScanSeq = useRef(0)
  const [searchOpen, setSearchOpen] = useState(false)
  const [query, setQuery] = useState('')
  // v0.176：替换文字。只在按下「替换 / 全部替换」时读，不触发重搜
  const [replaceText, setReplaceText] = useState('')
  const [matches, setMatches] = useState<Match[]>([])
  const [activeIdx, setActiveIdx] = useState(-1)
  // 搜索这一趟走到哪儿了：扫完之前界面只报"扫到第几页"，绝不报"无匹配"
  const [findStatus, setFindStatus] = useState<FindStatus>({ scanning: null, counting: null, capped: false })
  // 组件卸载后循环还挂在 await 上：seq 只分辨"换词了"，不分辨"人不在了"，所以写界面之前先看这一位。
  // setup 里也要置回来——开发模式的 StrictMode 会跑挂→清→再挂，只在 cleanup 里置 false 就把第二次挂载也关了
  const aliveRef = useRef(true)
  useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
      // v0.241：切标签/卸载时回收 OCR 的 WASM worker——否则它常驻吃内存。
      // 「关闭」按钮也调这一枚，重复调用安全（模块里 worker 已置空就直接返回）。
      void disposeOcrWorker()
    }
  }, [])
  const [sideOpen, setSideOpen] = useState(false)
  const [sideTab, setSideTab] = useState<'thumbs' | 'outline' | 'annos' | 'pages' | 'info'>('thumbs')
  // v0.308：文档属性（取自 pdf.js 的 info 字典与 /MarkInfo）。draft 只在侧栏里改，
  // 写回时和标注/改字/表单值同走 writeAnnosTo，保存失败不会假装成功。
  const [pdfInfo, setPdfInfo] = useState<PdfDocInfo>(EMPTY_PDF_INFO)
  const [pdfDraft, setPdfDraft] = useState<PdfDocInfo>(EMPTY_PDF_INFO)
  const [pdfMarkInfo, setPdfMarkInfo] = useState<PdfMarkInfo | null>(null)
  const [pdfXmp, setPdfXmp] = useState<Record<string, unknown> | null>(null)
  const [pdfXmpRaw, setPdfXmpRaw] = useState<string | null>(null)
  const [pdfLang, setPdfLang] = useState<string | null>(null)
  const [pdfLangError, setPdfLangError] = useState(false)
  // v0.323：当前页字体使用；只统计文字层，不判断字体文件是否嵌入。
  const [fontUses, setFontUses] = useState<PdfFontUse[] | null>(null)
  const [fontLoading, setFontLoading] = useState(false)
  const [fontError, setFontError] = useState('')
  const fontSeq = useRef(0)
  const [infoLoading, setInfoLoading] = useState(false)
  const [infoSaving, setInfoSaving] = useState(false)
  const [infoError, setInfoError] = useState('')
  const infoDocRef = useRef<PDFDocumentProxy | null>(null)
  const docLangRef = useRef<{ doc: PDFDocumentProxy; lang: string } | null>(null)
  const infoLoadSeq = useRef(0)
  const infoDraftForSaveRef = useRef<PdfDocInfo | null>(null)
  const infoDirty = useMemo(() => pdfInfoDirtyFields(pdfInfo, pdfDraft), [pdfInfo, pdfDraft])
  const infoAccess = useMemo(() => pdfInfoAccessibility(pdfInfo, pdfMarkInfo), [pdfInfo, pdfMarkInfo])
  const infoStd = useMemo(
    () => pdfStandardClaimsFromXmp(pdfXmp, pdfXmpRaw),
    [pdfXmp, pdfXmpRaw],
  )
  // v0.310：当前页的 tagged PDF 结构树。只读，跟随属性页与当前页加载；
  // 结构树里的 content/object/annotation 叶不建节点，只累计到父节点。
  // v0.348：这里只留 pdf.js 的原始返回值，归一化与统计在按需的 PdfStructPanel 里做。
  const [structRaw, setStructRaw] = useState<unknown>(null)
  const [structLoading, setStructLoading] = useState(false)
  const [structError, setStructError] = useState('')
  const [structReload, setStructReload] = useState(0)
  const structSeq = useRef(0)
  // v0.311：结构树读不到时，按 pdf.js 文字项位置做版面块回退。不是 OCR，也不是结构树。
  const [layoutBlocks, setLayoutBlocks] = useState<PdfLayoutBlock[]>([])
  const [layoutTruncated, setLayoutTruncated] = useState(false)
  const [layoutTotal, setLayoutTotal] = useState(0)
  const [layoutLoading, setLayoutLoading] = useState(false)
  const [layoutError, setLayoutError] = useState('')
  // Ctrl+S 与页面操作走的是另一个 effect/回调，读不到当时的 pdfDraft；用 ref 让
  // “属性改了但还没按属性页的写回”也能随下一次普通保存一起落盘。
  infoDraftForSaveRef.current = infoDirty.length ? normalizePdfInfo(pdfDraft) : null
  // 页面管理：勾选的页号（1-based）+ 忙标志 + 重载计数（页面写盘后重新读文件）
  const [pageSel, setPageSel] = useState<Set<number>>(new Set())
  const [pageSpec, setPageSpec] = useState('')
  const [pageBusy, setPageBusy] = useState(false)
  const [reloadKey, setReloadKey] = useState(0)
  // 重载后仍停在操作前那一页（否则每次页面操作都跳回第 1 页）
  const keepPageRef = useRef(0)
  // v0.285：缩略图拖动排序。源页/落点元素/补发 click 的抑制窗口都放 ref：
  // dragover 只改落点那一枚 DOM 的 class，不 setState，免得 2300 页侧栏在拖动中重造行。
  const pageDragFromRef = useRef<number | null>(null)
  const pageDropElRef = useRef<HTMLDivElement | null>(null)
  const suppressPageClickUntilRef = useRef(0)
  const pageBusyRef = useRef(pageBusy)
  pageBusyRef.current = pageBusy
  // 页面操作函数每次渲染都会换引用；行元素是 useMemo 缓存的，走 ref 取最新那一枚。
  const movePageToRef = useRef<(from: number, to: number) => void>(() => {})
  const [outline, setOutline] = useState<OutlineEntry[]>([])
  // v0.293：大纲标题筛选只读已加载的 outline，不重跑 pdf.js 的 getOutline；
  // 空查询返回原数组引用，见 lib/pdf-outline.ts。
  const [outlineQuery, setOutlineQuery] = useState('')
  // v0.295：折叠状态按原 outline 下标记；筛选时走完整命中列表，不套折叠。
  const [outlineCollapsed, setOutlineCollapsed] = useState<Set<number>>(() => new Set())
  const outlineFiltering = outlineQuery.trim().length > 0
  const shownOutline = useMemo(() => filterPdfOutline(outline, outlineQuery), [outline, outlineQuery])
  const visibleOutline = useMemo(
    () => visiblePdfOutline(outline, outlineCollapsed),
    [outline, outlineCollapsed],
  )
  const outlineParents = useMemo(() => outlineParentIndices(outline), [outline])
  const outlineAllCollapsed = useMemo(
    () => allPdfOutlineParentsCollapsed(outline, outlineCollapsed),
    [outline, outlineCollapsed],
  )
  const [annos, setAnnos] = useState<PdfAnno[]>([])
  // v0.309：/Link 注解不混进 annos（它不可编辑、不写回），单独一层点击热区。
  const [links, setLinks] = useState<PdfLink[]>([])
  // v0.326：属性页链接清单悬停/聚焦时，页面对应热区同步显形。
  const [hotLink, setHotLink] = useState<string | null>(null)
  useEffect(() => {
    setHotLink(null)
  }, [curPage, doc])
  // v0.299/301：标注侧栏的正文搜索与类型筛选。只影响列表显示，页面覆盖层仍吃完整 annos。
  const [annoQuery, setAnnoQuery] = useState('')
  const [annoKind, setAnnoKind] = useState<PdfAnnoFilterKind>('all')
  // —— 真·原地改字：草稿（正在改的那一条）与已提交的清单。提交后不进 annos，
  // 因为它是"烧进内容流"的破坏性操作，保存时才真正落盘（落盘前只是页面上的虚线框）
  const [textEdits, setTextEdits] = useState<TextEdit[]>([])
  const [teDraft, setTeDraft] = useState<{ page: number; box: PdfRect; from: string; bg: string; edit: Omit<TextEdit, 'rect' | 'text' | 'bg' | 'from'> } | null>(null)
  const [teInput, setTeInput] = useState('')
  const [teErr, setTeErr] = useState('')
  const [pop, setPop] = useState<AnnoPop | null>(null)
  // v0.262：内容区右键菜单。打开时把「右键那一刻选中的文字」快照进 state——
  // 菜单按钮拿到焦点后 document.getSelection() 可能已经塌掉，复制要认的是快照。
  const [ctxMenu, setCtxMenu] = useState<{ x: number; y: number; text: string } | null>(null)
  // v0.288：缩略图右键菜单与正文文字菜单分开：这里带目标页号，命令走 pageOp 的显式页。
  const [thumbMenu, setThumbMenu] = useState<{ x: number; y: number; page: number } | null>(null)
  const [noteOpen, setNoteOpen] = useState('')
  const [tool, setTool] = useState<'text' | 'anno' | 'textedit'>('text')
  type DrawKind = 'rect' | 'ellipse' | 'line' | 'ink' | 'stamp' | 'textbox'
  const [drawTool, setDrawTool] = useState<DrawKind | null>(null)
  // 文本框正在编辑的那枚 id（与便签的 noteOpen 同理：屏上那块是可点的，编辑框是浮层）
  const [textBoxOpen, setTextBoxOpen] = useState('')
  const [draft, setDraft] = useState<{ kind: DrawKind; page: number; polys: number[][][] } | null>(null)
  const drawToolRef = useRef(drawTool)
  drawToolRef.current = drawTool
  const draftRef = useRef<{ kind: DrawKind; page: number; sx: number; sy: number; polys: number[][][] } | null>(null)
  const [selAnno, setSelAnno] = useState<string | null>(null)
  const annosRef = useRef(annos)
  annosRef.current = annos
  // v0.269 标注撤销/重做：存的是「上一份 annos 数组」的引用。改标注的每一条路径都
  // 返回新数组（filter/map/展开），旧数组天然是不可变快照；图片 dataURL 跨快照共享。
  // 只覆盖标注这一层：文字改字与页操作是一次性写盘，明确不进这条历史。
  const annoHistRef = useRef<UndoStack<PdfAnno[]> | null>(null)
  if (!annoHistRef.current) annoHistRef.current = createUndoStack<PdfAnno[]>({ limit: 50, coalesceMs: 700 })
  const annoHist = annoHistRef.current
  const annoPrevRef = useRef<PdfAnno[]>(annos)
  const annoKeyRef = useRef<string | undefined>(undefined)
  const annoApplyRef = useRef(false)
  const annoResetRef = useRef(false)
  const [, bumpAnnoHist] = useReducer((n: number) => n + 1, 0)
  const undoAnnoRef = useRef<() => void>(() => {})
  const redoAnnoRef = useRef<() => void>(() => {})
  const nudgeAnnoRef = useRef<(id: string, dx: number, dy: number) => void>(() => {})
  const duplicateAnnoRef = useRef<() => void>(() => {})

  // 所有用户侧标注改动都走这里：先写合并键，再 setAnnos；记账在提交后的 effect 里。
  // 不能把记账塞进 setAnnos 的 updater——v0.79 量过 updater 一次按键可能跑两遍。
  const editAnnos = (fn: (prev: PdfAnno[]) => PdfAnno[], key?: string) => {
    annoKeyRef.current = key
    setAnnos(fn)
  }

  useEffect(() => {
    if (annoResetRef.current) {
      annoResetRef.current = false
      annoPrevRef.current = annos
      annoKeyRef.current = undefined
      annoApplyRef.current = false
      annoHist.clear()
      bumpAnnoHist()
      return
    }
    if (annoApplyRef.current) {
      annoApplyRef.current = false
      annoPrevRef.current = annos
      annoKeyRef.current = undefined
      return
    }
    if (annoPrevRef.current !== annos) {
      // 被合并窗口吃掉的 pointermove/键入不改栈深，也就不必再为按钮可用态多刷一帧。
      if (annoHist.record(annoPrevRef.current, annoKeyRef.current)) bumpAnnoHist()
      annoPrevRef.current = annos
      annoKeyRef.current = undefined
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [annos])
  // 读侧的就绪账：内存里那份列表只有在这个 doc 上「整片读完并-publish 过」才是文件的视图；
  // 之前（正在加载…、逐页扫描中、读到一半失败、reload 换出新 doc 之后）它只是用户在窗口里的增量。
  // 记的是「哪一份 doc 已经读完」而不是「哪一份还在读」——初值为空，所以挂载后第一件事就是没读全。
  // 它是**状态**而不是直接写 ref：那句 setAnnosRead 与合并那一句在同一批更新里 ⇒ 开门的那一刻内存里已经是整片，
  // 而不会出现「账认了这份 doc、写回那一路读到的还是空片」的中间拍（实测差一枚 rAF ≈ 36ms）
  const [annosRead, setAnnosRead] = useState<PDFDocumentProxy | null>(null)
  const annosReadRef = useRef(annosRead)
  annosReadRef.current = annosRead
  // 在途的那一趟：一枚把手可能被连着按，而两趟同时跑会把同一批注解各收一次进内存（实测 4 → 7）。
  // 它记的是「这一份 doc 的读有没有人在跑 + 要不要收摊」，与上面那本就绪账是两件事（那本只认读完）
  const annosRunRef = useRef<{ doc: PDFDocumentProxy; cancelled: boolean } | null>(null)
  // 在途那一趟的**渲染期**形状（ref 不触发重渲染）：重试把手在重跑期间要真禁用，而不是「按了只是静默 no-op」
  const [annosScanning, setAnnosScanning] = useState(false)
  const toolRef = useRef(tool)
  toolRef.current = tool
  const selRef = useRef(selAnno)
  selRef.current = selAnno
  // 拖移中的注解：起点屏幕坐标 + 原始矩形/折线（增量换算 px→PDF pt）
  const dragRef = useRef<
    | { id: string; sx: number; sy: number; orig: AnnoRect[]; origPolys?: number[][][]; moved: boolean }
    | null
  >(null)
  const suppressClick = useRef('')
  // —— 表单（AcroForm）：widget 账 + 值账 ——
  // widget 从标注那趟逐页扫描里顺路收（同一次 getAnnotations，不为表单多付一趟全量解析）
  const [formWidgets, setFormWidgets] = useState<FormWidget[]>([])
  const formWidgetsRef = useRef(formWidgets)
  formWidgetsRef.current = formWidgets
  // v0.272：一次线性分桶，页面渲染只取桶。依赖数组只认整份数组的引用，选中/缩放等
  // 不换数组的 render 不会重建；拖标注每帧只重建这一份 Map，不再每页扫全表。
  const annosByPage = useMemo(() => groupByPage(annos), [annos])
  const linksByPage = useMemo(() => groupByPage(links), [links])
  const infoLinks = useMemo(() => linksByPage.get(curPage) ?? NO_LINKS, [linksByPage, curPage])
  // 标注整片读完之前，links 只是空片；不能把“还没读”说成“没有链接”。
  const linksPending = doc !== null && annosRead !== doc
  const annoFiltering = annoQuery.trim().length > 0 || annoKind !== 'all'
  const shownAnnos = useMemo(
    () => filterPdfAnnos(annos, annoQuery, annoKind),
    [annos, annoQuery, annoKind],
  )
  const annoCounts = useMemo(() => pdfAnnoKindCounts(annos), [annos])
  // 标注被删到一条不剩时把查询与类型一并复位：筛选条随 annos 隐藏，留着旧条件会让
  // 下一条新标注莫名落在“没有匹配”的空态里。
  useEffect(() => {
    if (annos.length === 0) {
      setAnnoQuery('')
      setAnnoKind('all')
    }
  }, [annos.length])
  const formsByPage = useMemo(() => groupByPage(formWidgets), [formWidgets])
  const editsByPage = useMemo(() => groupByPage(textEdits), [textEdits])
  // 值账：全限定名 → 当前值。初值来自文件，之后以用户的编辑为准；
  // 写回只写 touched 里点过名的字段——文件里的值 pdf.js 读不全的（密码框、富文本）一个字节都不动
  const [formValues, setFormValues] = useState<Record<string, string | boolean | string[]>>({})
  const formValuesRef = useRef(formValues)
  formValuesRef.current = formValues
  const touchedFormRef = useRef<Set<string>>(new Set())
  // 写回时攒下的账（表单失败、图章跳过），保存完成那句带着说
  const saveNotesRef = useRef<string[]>([])
  // —— 图章：装填好的图片（dataURL + 宽高比），drawTool='stamp' 时点页面即落章 ——
  const [stampImg, setStampImg] = useState<{ src: string; ratio: number } | null>(null)
  const stampImgRef = useRef(stampImg)
  stampImgRef.current = stampImg
  // —— 打印：在途门（栅格化大文档期间禁用再按）——
  const [printing, setPrinting] = useState(false)
  const markDirty = useApp((s) => s.markDirty)
  const scrollRef = useRef<HTMLDivElement>(null)
  const thumbsRef = useRef<HTMLDivElement>(null)
  const pagesRef = useRef<HTMLDivElement>(null)
  // v0.324 虚拟化：滚动位置用 rAF 节流 state，只重算可见区间，不每帧全量重渲染。
  const [scrollTop, setScrollTop] = useState(0)

  // 视口外预渲染的页数：滚动方向提前就绪，避免白闪。
  const VIRTUAL_BUFFER = 5
  // 每页累积偏移（px）：28px top padding + Σ(页高 + 16px gap）。
  // 用 sizes + scale 纯数学计算，不依赖 DOM getBoundingClientRect。
  // 注意：此处用 DEFAULT_PAGE_SIZE 而非 est（est 在下方定义，有 TDZ）。
  const pageOffsets = useMemo(() => {
    const total = doc?.numPages ?? 0
    if (total <= 0) return { tops: [] as number[], bottoms: [] as number[], height: 28 }
    const tops: number[] = new Array(total)
    const bottoms: number[] = new Array(total)
    let y = 28 // .pdf-scroll padding-top
    for (let i = 0; i < total; i++) {
      const sz = sizes[i + 1] ?? DEFAULT_PAGE_SIZE
      const h = Math.floor(sz.h * scale)
      tops[i] = y
      bottoms[i] = y + h
      y += h + 16 // gap
    }
    return { tops, bottoms, height: y - 16 + 60 } // + padding-bottom
  }, [doc?.numPages, sizes, scale])
  // 视口内页区间（0-based 闭区间）：二分首尾，只渲染这段 + 缓冲。
  const visibleRange = useMemo(() => {
    const { tops, bottoms } = pageOffsets
    const n = tops.length
    if (n === 0) return null
    const viewTop = scrollTop
    // 首次渲染 scrollRef.current 为 null 时用窗口高度兜住，否则首屏无页。
    const vh = scrollRef.current?.clientHeight ?? window.innerHeight
    const viewBottom = scrollTop + Math.max(vh, 800)
    // 首枚 bottom 越过视口顶的页
    let lo = 0, hi = n - 1, first = n
    while (lo <= hi) {
      const mid = (lo + hi) >> 1
      if (bottoms[mid] > viewTop) { first = mid; hi = mid - 1 }
      else lo = mid + 1
    }
    if (first >= n) return null
    // 末枚 top 仍在视口底内的页
    lo = first; hi = n - 1; let last = -1
    while (lo <= hi) {
      const mid = (lo + hi) >> 1
      if (tops[mid] < viewBottom) { last = mid; lo = mid + 1 }
      else hi = mid - 1
    }
    if (last < first) return null
    const bf = Math.max(0, first - VIRTUAL_BUFFER)
    const bl = Math.min(n - 1, last + VIRTUAL_BUFFER)
    return { first: bf, last: bl }
  }, [pageOffsets, scrollTop])
  const searchInputRef = useRef<HTMLInputElement>(null)
  const docRef = useRef<PDFDocumentProxy | null>(null)
  docRef.current = doc
  const scaleRef = useRef(scale)
  scaleRef.current = scale
  // 视口调度：每页一个槽位记录渲染任务/文字层/取消标记
  const slots = useRef(new Map<number, PageSlot>())
  // 位图缓存按插入序做 LRU（get 命中后 delete+set 提到队尾）
  const bmpCache = useRef(new Map<number, PageBitmap>())
  const bmpPx = (bmp: PageBitmap) => bmp.canvas.width * bmp.canvas.height
  const putBitmap = (n: number, bmp: PageBitmap) => {
    const c = bmpCache.current
    // 缩放档位或像素比一变，旧位图就永远命中不了，先清干净再存新的
    for (const [k, v] of c) if (v.scale !== bmp.scale || v.dpr !== bmp.dpr) c.delete(k)
    c.delete(n)
    c.set(n, bmp)
    let px = 0
    for (const v of c.values()) px += bmpPx(v)
    // A4 在 3× 缩放 + dpr 2 下单页位图就几十 MB，所以既限页数也限像素总量
    while (c.size > 1 && (c.size > BITMAP_CACHE_MAX || px > BITMAP_CACHE_PX)) {
      const k = c.keys().next().value as number
      px -= bmpPx(c.get(k) as PageBitmap)
      c.delete(k)
    }
  }
  const renderStats = useRef({ full: 0, hit: 0 })
  // 缩略图槽位：独立于主视图调度，侧栏收起/切走时整体清空重挂
  const thumbSlots = useRef(new Map<number, ThumbSlot>())
  const curPageRef = useRef(1)
  curPageRef.current = curPage

  // 本次打开是否走分段读取（冒烟断言用，不参与渲染）
  const rangeModeRef = useRef(false)

  // 加密 PDF 的密码闸门：pdf.js 错一次就再问一次、自己不会封顶，所以重试的次数由这道面板管着
  const [pwdAsk, setPwdAsk] = useState<{ reason: PwdReason; attempt: number } | null>(null)
  const [pwdInput, setPwdInput] = useState('')
  // 已交出去一个密码、等 pdf.js 的下一次反应（再问 / 打开 / 拒绝）——期间按钮全 disable，防连点重复投
  const [pwdBusy, setPwdBusy] = useState(false)
  const pwdUpdateRef = useRef<((v: string | Error) => void) | null>(null)
  const pwdAttemptRef = useRef(0)
  // 取消只能靠界面自己记：交回的错误串到不了归因层（实测 Name=PasswordException / code=1，与我们那句无关）
  const pwdCancelledRef = useRef(false)
  const pwdInputRef = useRef<HTMLInputElement>(null)

  // layout effect：被动效果排在「这一帧画完」之后，取文档要等一次真实绘制。这条 effect
  // 不量 DOM，提前跑只是把异步任务早发出去——同构建实测 heavy.pdf 首页 746 → 473ms。
  // （更早这里记的「~317ms」后来查明主要是外壳 Suspense 的兜底节流，不是被动效果排队；
  // 表格侧改 layout 时那一跳没动，因为卡的是外壳不是这条排队。两处账分开记。）
  useLayoutEffect(() => {
    if (!tab.path) return
    let disposed = false
    let openTask: PDFDocumentLoadingTask | null = null
    // 每轮打开从零计：上一轮的取消标记与试错次数不许带过来（重载与换标签都算新一轮）
    pwdCancelledRef.current = false
    pwdAttemptRef.current = 0
    pwdUpdateRef.current = null
    setPwdAsk(null)
    setPwdBusy(false)
    setPwdInput('')
    ;(async () => {
      try {
        const path = tab.path!
        const opts = {
          cMapUrl: '/pdfjs/cmaps/',
          cMapPacked: true,
          standardFontDataUrl: '/pdfjs/standard_fonts/',
        }
        // 首屏那次读（过 4MB 闸门的只喂文件头、没过的整本读一次）已由外壳在开标签那一刻发出去；
        // 取不到就自己发，不假设外壳一定先跑。闸门的判断只在 preparePdfSource 那一处，这里不重复判。
        const src = (await takePdf(path)) ?? (await preparePdfSource(path))
        if (disposed) return
        rangeModeRef.current = src.mode === 'range'
        openTask =
          src.mode === 'range'
            ? pdfjsLib.getDocument({ ...opts, range: src.transport })
            : pdfjsLib.getDocument({ ...opts, data: src.bytes })
        // 闸门必须挂在 await 之前（实测：晚一步 pdf.js 就直接按"没给密码"拒掉，面板永远不出现）。
        // 这里只把"下一次该怎么回话"存下来并亮出面板——绝不自动投密码，因为实测 pdf.js 错一次问一次、
        // 自己不封顶，整条重试链路的节奏只在界面上。
        openTask.onPassword = (updatePassword: (v: string | Error) => void, code: number) => {
          if (disposed) {
            updatePassword(new Error('已关闭'))
            return
          }
          pwdUpdateRef.current = updatePassword
          setPwdBusy(false)
          setPwdInput('')
          setPwdAsk({ reason: pwdReason(code), attempt: ++pwdAttemptRef.current })
        }
        const d = await openTask.promise
        if (disposed) {
          void d.destroy()
          return
        }
        pwdUpdateRef.current = null
        setPwdAsk(null)
        slots.current.clear()
        setSizes({})
        setCurPage(keepPageRef.current || 1)
        setDoc(d)
        setStatus('')
      } catch (e) {
        // 被换掉的那一趟（开发模式下的双挂载、换标签、重新打开都会）自己按过 Error 下去，
        // 这里的拒绝是**我们**按下去的结果，不是这一趟的真实结局。它绝不能再动状态：
        // 晚一步落地的话，它会把还活着的那一趟刚亮起来的密码面板抹掉（setPwdAsk(null)），
        // pdf.js 从此等不到回话——界面就卡在「正在加载…」上，看着像产品没接线。
        if (disposed) return
        console.error(e)
        setPwdAsk(null)
        pwdUpdateRef.current = null
        // 用户自己取消的那一句不带"失败"前缀，也不带原始信息（那是我们按下去的，不是它报的）
        setStatus(pwdCancelledRef.current ? pwdCancelledText() : failStatus(e, '加载失败'))
      }
    })()
    return () => {
      disposed = true
      // destroy 任务连带销毁文档与 transport（未完成的区间请求据此作废）
      void openTask?.destroy().catch(() => {})
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab.id, reloadKey])

  // v0.308：换文档先把属性面板复位——否则上一份 PDF 的标题会在新文件里
  // 被 Ctrl+S 当成“待写属性”写进去。
  useEffect(() => {
    infoLoadSeq.current += 1
    infoDocRef.current = null
    setPdfInfo(EMPTY_PDF_INFO)
    setPdfDraft(EMPTY_PDF_INFO)
    setPdfMarkInfo(null)
    setPdfXmp(null)
    setPdfXmpRaw(null)
    setPdfLang(null)
    setPdfLangError(false)
    docLangRef.current = null
    fontSeq.current += 1
    setFontUses(null)
    setFontLoading(false)
    setFontError('')
    setInfoError('')
    setInfoLoading(false)
    // 结构树是上一份 doc 的页对象产物，换文件必须作废；页面号重置由下面的加载 effect 负责。
    structSeq.current += 1
    setStructRaw(null)
    setStructError('')
    setStructLoading(false)
    setLayoutBlocks([])
    setLayoutTruncated(false)
    setLayoutTotal(0)
    setLayoutLoading(false)
    setLayoutError('')
  }, [doc])

  // v0.319：PageLabels 只在文档换载时取一次；读不到/没声明就静默退回物理页号。
  useEffect(() => {
    let dead = false
    setPageLabels(null)
    if (!doc) return () => { dead = true }
    void doc
      .getPageLabels()
      .then((labels) => {
        if (!dead) setPageLabels(Array.isArray(labels) ? labels : null)
      })
      .catch(() => {
        // 页标签是增强信息，失败不能影响正文/导航。
        if (!dead) setPageLabels(null)
      })
    return () => {
      dead = true
    }
  }, [doc])

  // v0.325：当前页变化时把页码框回填成物理页号；标签本身由旁边胶囊显示。
  useEffect(() => {
    setPageInput(String(curPage))
  }, [curPage])

  // v0.316：文档 /Lang 从第一页 TextContent.lang 读；只在属性页按需取一次，按 doc 缓存。
  const loadDocLang = async (d: PDFDocumentProxy): Promise<string> => {
    if (docLangRef.current?.doc === d) return docLangRef.current.lang
    const p = await d.getPage(1)
    const tc = await p.getTextContent()
    const lang = pdfDocumentLanguage(tc)
    docLangRef.current = { doc: d, lang }
    return lang
  }

  const loadPdfInfo = async (d: PDFDocumentProxy) => {
    const seq = ++infoLoadSeq.current
    setInfoLoading(true)
    setInfoError('')
    setPdfLang(null)
    setPdfLangError(false)
    try {
      const [meta, mark] = await Promise.all([
        d.getMetadata(),
        d.getMarkInfo().catch(() => null),
      ])
      if (seq !== infoLoadSeq.current) return
      const next = pdfInfoFromInfo(meta.info as Record<string, unknown>)
      let xmp: Record<string, unknown> | null = null
      let xmpRaw: string | null = null
      try {
        xmp = (meta.metadata?.getAll?.() as Record<string, unknown> | undefined) ?? null
        const raw = meta.metadata?.getRaw?.()
        xmpRaw = typeof raw === 'string' ? raw : null
      } catch {
        // XMP 解析失败不影响信息字典与 /MarkInfo 的展示。
        xmp = null
        xmpRaw = null
      }
      setPdfInfo(next)
      setPdfDraft(next)
      setPdfMarkInfo(mark)
      setPdfXmp(xmp)
      setPdfXmpRaw(xmpRaw)
      infoDocRef.current = d
      void loadDocLang(d)
        .then((lang) => {
          if (seq !== infoLoadSeq.current) return
          setPdfLang(lang)
          setPdfLangError(false)
        })
        .catch(() => {
          if (seq !== infoLoadSeq.current) return
          setPdfLang('')
          setPdfLangError(true)
        })
    } catch (e) {
      if (seq !== infoLoadSeq.current) return
      infoDocRef.current = null
      setPdfLang('')
      setPdfLangError(true)
      setInfoError(failStatus(e, '读取文档属性失败'))
    } finally {
      if (seq === infoLoadSeq.current) setInfoLoading(false)
    }
  }

  useEffect(() => {
    if (!doc || sideTab !== 'info' || infoDocRef.current === doc) return
    void loadPdfInfo(doc)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [doc, sideTab])

  const refreshPdfInfo = () => {
    if (!doc) return
    infoDocRef.current = null
    void loadPdfInfo(doc)
  }

  // v0.310：只读当前页的结构树。页码变了就作废旧请求；失败只报“读不到”，
  // 不把 null（未标记/该页无 StructParents）说成页面内容不可访问。
  const loadPdfStruct = async (d: PDFDocumentProxy, page: number) => {
    const seq = ++structSeq.current
    setStructLoading(true)
    setStructError('')
    setStructRaw(null)
    setLayoutBlocks([])
    setLayoutTruncated(false)
    setLayoutTotal(0)
    setLayoutLoading(false)
    setLayoutError('')
    try {
      const p = await d.getPage(page)
      if (seq !== structSeq.current) return
      const raw = await p.getStructTree()
      if (seq !== structSeq.current) return
      // 归一化只在属性页加载这一趟做一次，用来决定要不要走版面回退；
      // 帮手模块动态取，PDF 首开不背 pdf-struct。面板自己也会归一化同一份 raw。
      const tree = raw ? (await import('../lib/pdf-struct')).normalizePdfStructTree(raw) : null
      if (seq !== structSeq.current) return
      setStructRaw(raw)
      if (!tree) {
        // 未标记页：按文字项几何近似抽块。这里不是 OCR，也不生成结构树。
        setStructLoading(false)
        setLayoutLoading(true)
        try {
          const geoms = await loadPageGeom(d, page)
          if (seq !== structSeq.current) return
          const layout = layoutTextBlocks(geoms)
          setLayoutBlocks(layout.blocks)
          setLayoutTruncated(layout.truncated)
          setLayoutTotal(layout.totalBlocks)
        } catch (e) {
          if (seq === structSeq.current) setLayoutError(failStatus(e, '读取版面文字失败'))
        } finally {
          if (seq === structSeq.current) setLayoutLoading(false)
        }
      }
    } catch (e) {
      if (seq !== structSeq.current) return
      setStructError(failStatus(e, '读取页面结构失败'))
    } finally {
      if (seq === structSeq.current) setStructLoading(false)
    }
  }

  useEffect(() => {
    if (!doc || sideTab !== 'info') return
    void loadPdfStruct(doc, curPage)
    return () => {
      // 离开属性页/换页/刷新时作废在途读取，旧页的结构树不能落到新页上。
      structSeq.current += 1
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [doc, curPage, sideTab, structReload])

  useEffect(() => {
    if (!doc || sideTab !== 'info') return
    let dead = false
    const seq = ++fontSeq.current
    setFontLoading(true)
    setFontError('')
    setFontUses(null)
    void (async () => {
      try {
        const p = await doc.getPage(curPage)
        if (dead || seq !== fontSeq.current) return
        const tc = await p.getTextContent()
        if (dead || seq !== fontSeq.current) return
        const names = new Set<string>()
        for (const item of tc.items) {
          const fontName = (item as { fontName?: unknown }).fontName
          if (typeof fontName === 'string' && fontName.trim()) names.add(fontName.trim())
        }
        if (names.size) {
          // 字体对象要等 operator list 走一遍才在 commonObjs 里 resolved；
          // 失败也不影响文字层里的通用族回退。
          try {
            await p.getOperatorList()
          } catch {
            // 字体对象缺失时 pdfFontUsage 会退回 styles / fontName。
          }
        }
        if (dead || seq !== fontSeq.current) return
        const faces: Record<string, PdfFontFaceInfo> = {}
        for (const name of names) {
          try {
            const raw = p.commonObjs.get(name) as Record<string, unknown> | null
            if (!raw) continue
            faces[name] = {
              name: typeof raw.name === 'string' ? raw.name : undefined,
              loadedName: typeof raw.loadedName === 'string' ? raw.loadedName : undefined,
              fallbackName:
                typeof raw.fallbackName === 'string' ? raw.fallbackName : undefined,
              bold: raw.bold === true,
              italic: raw.italic === true,
              isType3Font: raw.isType3Font === true,
            }
          } catch {
            // 单个字体对象没准备好就只显示 fontName / styles 的通用族。
          }
        }
        if (dead || seq !== fontSeq.current) return
        setFontUses(pdfFontUsage(tc.items, tc.styles, faces))
      } catch (e) {
        if (!dead && seq === fontSeq.current) setFontError(failStatus(e, '读取页面字体失败'))
      } finally {
        if (!dead && seq === fontSeq.current) setFontLoading(false)
      }
    })()
    return () => {
      dead = true
      // 离开属性页/换页时作废旧请求；字体清单不能跨页落盘。
      fontSeq.current += 1
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [doc, curPage, sideTab])

  const refreshPdfStruct = () => {
    if (!doc || sideTab !== 'info') return
    setStructReload((n) => n + 1)
  }

  const setInfoField = (key: PdfInfoEditableKey, value: string) => {
    setPdfDraft((d) => ({ ...d, [key]: value }))
  }

  // 后台补齐每页尺寸（元数据级 getPage，快）：滚动条长度与占位高度尽早精确。
  // 攒批刷新：逐页 setSizes 会让全页占位随每页重渲染一次，批内合并为一次
  useEffect(() => {
    if (!doc) return
    let cancelled = false
    ;(async () => {
      let batch: Record<number, { w: number; h: number }> = {}
      let pending = 0
      const flush = () => {
        if (!pending) return
        const b = batch
        batch = {}
        pending = 0
        setSizes((s) => {
          const next = { ...s }
          for (const k in b) if (!next[k]) next[k] = b[k]
          return next
        })
      }
      for (let n = 1; n <= doc.numPages && !cancelled; n++) {
        const p = await doc.getPage(n)
        if (cancelled) return
        const v = p.getViewport({ scale: 1 })
        batch[n] = { w: v.width, h: v.height }
        if (++pending >= 8) flush()
      }
      flush()
    })().catch((e) => {
      // 扫尺寸是尽力而为：只在"不是因为关标签而销毁"时占状态栏，否则用户看到的是凭空冒出的失败
      if (!cancelled) {
        console.error(e)
        if (!isTeardown(e)) setStatus(failStatus(e, '页尺寸读取失败'))
      }
      cancelled = true
    })
    return () => {
      cancelled = true
    }
  }, [doc])

  useEffect(() => {
    slots.current.clear()
    bmpCache.current.clear()
    // 全文索引只按页号缓存，换文档不清会把上一本的文本当这一本命中
    pageTexts.current.clear()
    // 改字清单同理：上一本烧进去的文字与这一本无关（且页号会错位）
    pageGeoms.current.clear()
    setTextEdits([])
    setTeDraft(null)
    setTeInput('')
    teWritten.current = 0
    renderStats.current = { full: 0, hit: 0 }
    thumbSlots.current.clear()
    setQuery('')
    setMatches([])
    setActiveIdx(-1)
    setFindStatus({ scanning: null, counting: null, capped: false })
    setSearchOpen(false)
    setOutline([])
    setOutlineCollapsed(new Set())
    // "页面"是工作区而不是内容视图：页面操作后重载要留在原页签
    setSideTab((t) => (t === 'pages' ? t : 'thumbs'))
    annoResetRef.current = true
    setAnnos([])
    setLinks([])
    setAnnoQuery('')
    setAnnoKind('all')
    setPop(null)
    setNoteOpen('')
    setTool('text')
    setSelAnno(null)
  }, [doc])

  // 页面操作写盘后回到操作前的那一页（占位 DOM 由上一行 setDoc 触发渲染，等一帧再滚）
  useEffect(() => {
    if (!doc) return
    const n = keepPageRef.current
    if (!n) return
    keepPageRef.current = 0
    requestAnimationFrame(() => {
      scrollRef.current?.querySelector<HTMLElement>(`[data-page="${Math.min(n, doc.numPages)}"]`)?.scrollIntoView({ block: 'start' })
    })
  }, [doc])

  // 大纲：pdfjs getOutline 树递归拍平；目标页经 getDestination/getPageIndex 解析
  useEffect(() => {
    if (!doc) return
    let cancelled = false
    ;(async () => {
      try {
        const raw = await doc.getOutline()
        const flat: OutlineEntry[] = []
        const resolvePage = async (dest: unknown): Promise<number | null> => {
          try {
            const target = typeof dest === 'string' ? await doc.getDestination(dest) : dest
            if (!Array.isArray(target) || !target[0]) return null
            const idx = await doc.getPageIndex(target[0] as Parameters<PDFDocumentProxy['getPageIndex']>[0])
            return idx + 1
          } catch {
            return null
          }
        }
        const walk = async (items: { title?: string; dest?: unknown; items?: unknown[] }[], depth: number) => {
          for (const it of items) {
            if (cancelled || flat.length >= OUTLINE_MAX) return
            const page = await resolvePage(it.dest)
            flat.push({ title: it.title ?? '(未命名)', page, depth })
            if (Array.isArray(it.items)) await walk(it.items as typeof items, depth + 1)
          }
        }
        await walk(raw ?? [], 0)
        if (!cancelled) setOutline(flat)
      } catch (e) {
        console.error(e)
        if (!cancelled && !isTeardown(e)) setStatus(failStatus(e, '大纲读取失败'))
      }
    })()
    return () => {
      cancelled = true
    }
  }, [doc])

  // —— 标注读侧：导入既有 Highlight/Text 注解（PDF 左下原点 rect → 左上原点存储）——
  // 这一趟抽成一份具名函数而不是整段写在 effect 里：侧栏那枚「重试导入」要重跑的就是同一趟，
  // 而不是第二份实现（两份会分叉——一处说读全了，另一处还在读）
  const readAnnos = (d: PDFDocumentProxy, announce = false) => {
    // 幂等门直接借 v0.81 那本就绪账：这一份 doc 已经整片读完 ⇒ 不再读第二遍；
    // 在途的那一趟由 annosRunRef 认（连着按两下只跑一趟——两趟并跑会把同一批注解各收一次，实测 4 → 7）
    if (annosReadRef.current === d) return
    const running = annosRunRef.current
    if (running && running.doc === d && !running.cancelled) return
    const run = { doc: d, cancelled: false }
    annosRunRef.current = run
    // 置真不问 announce：首趟时把手还没渲染（annosPending 为 false），置了也无妨
    setAnnosScanning(true)
    // 失败那句要能说「读到第几页」：页号在 catch 那一刻是知道的（实测坏 /Pages 树那一件停在第 4 页）
    let page = 0
    // 重跑那几秒不能挂着上一趟的「读取失败」句装没事（实测 2300 页档冷趟重跑要秒级）：
    // 在途期间先说一句进行中的话，成功/失败句到点替换它；首趟（announce=false）不说话，加载期有「正在加载…」顶着
    if (announce) setStatus('正在重新导入标注…')
    ;(async () => {
      const out: PdfAnno[] = []
      // v0.309：/Link 与标注同一次 getAnnotations 顺路收；不另扫一遍整本。
      const linkOut: PdfLink[] = []
      // widget（AcroForm 的字段块）与标注同一次 getAnnotations 就有：顺路收，不为表单多付一趟
      const wOut: FormWidget[] = []
      for (let n = 1; n <= d.numPages && !run.cancelled; n++) {
        page = n
        const p = await d.getPage(n)
        if (run.cancelled) return
        // /Rect 是"未旋转 + 左下原点"，内存统一存"显示空间（已旋转 + 左上原点）"，先按 rotation:0 拿基准尺寸
        const rot = normRot(p.rotate ?? 0)
        const vp0 = p.getViewport({ scale: 1, rotation: 0 })
        const base = { w: vp0.width, h: vp0.height }
        // 注解点集：PDF 左下原点 → 未旋转左上 → 显示空间
        const dispPts = (pts: number[][]) =>
          toDisplayPoints([pts.map(([x, y]) => [x, base.h - y])], rot, base)[0]
        const list = (await p.getAnnotations({ intent: 'display' })) as {
          subtype?: string
          rect?: number[]
          color?: number[]
          contentsObj?: { str?: string }
          lineCoordinates?: number[]
          inkLists?: ArrayLike<ArrayLike<number>>
          url?: string
          unsafeUrl?: string
          dest?: unknown
          hidden?: boolean
        }[]
        for (const a of list) {
          if (!Array.isArray(a.rect) || a.rect.length < 4) continue
          const [x1, y1, x2, y2] = a.rect
          const tl = { x: x1, y: base.h - y2, w: x2 - x1, h: y2 - y1 }
          const r = toDisplayRect(tl, rot, base)
          const txt = a.contentsObj?.str ?? ''
          if (a.subtype === 'Link') {
            if (a.hidden === true) continue
            // 外部链接先过协议白名单；没有安全 URL 才尝试内部 /Dest。
            const url = sanitizePdfLinkUrl(a.url ?? a.unsafeUrl)
            const targetPage = url ? undefined : await resolvePdfDestPage(d, a.dest)
            if (url || targetPage) linkOut.push({ id: nid(), page: n, rects: [r], url, targetPage })
            continue
          }
          if (a.subtype === 'Highlight') {
            out.push({ id: nid(), kind: 'highlight', page: n, rects: [r], color: rgbHex(a.color), text: txt })
          } else if (a.subtype === 'Text') {
            out.push({ id: nid(), kind: 'note', page: n, rects: [r], color: rgbHex(a.color), content: txt })
          } else if (a.subtype === 'FreeText') {
            // 别人加的字（Acrobat 的打字机、WPS 的自由文本）读回来接着能改。
            // 字号从 /DA 那串默认外观里抠（"… 12 Tf"）；抠不出就按 12，不猜
            const da = (a as { defaultAppearance?: string }).defaultAppearance ?? ''
            const m = /([0-9]+(?:\.[0-9]+)?)\s+Tf/.exec(da)
            out.push({
              id: nid(),
              kind: 'textbox',
              page: n,
              rects: [r],
              color: rgbHex(a.color),
              content: txt,
              fs: m ? Number(m[1]) : undefined,
            })
          } else if (a.subtype === 'Square' || a.subtype === 'Circle') {
            out.push({
              id: nid(),
              kind: a.subtype === 'Square' ? 'rect' : 'ellipse',
              page: n,
              rects: [r],
              color: rgbHex(a.color),
            })
          } else if (a.subtype === 'Line') {
            // pdf.js 把 L 解析成 lineCoordinates=[x1,y1,x2,y2]（左下原点，实测非对象）；缺字段时按包围盒对角线兜底
            const lc = a.lineCoordinates
            const l = Array.isArray(lc) && lc.length >= 4 ? lc : [x1, y1, x2, y2]
            const pts = [dispPts([
              [l[0], l[1]],
              [l[2], l[3]],
            ])]
            out.push({ id: nid(), kind: 'line', page: n, rects: [bboxOf(pts)], polys: pts, color: rgbHex(a.color) })
          } else if (a.subtype === 'Ink') {
            if (!Array.isArray(a.inkLists) || !a.inkLists.length) continue
            const pts = a.inkLists.map((flat) => {
              const s: number[][] = []
              for (let i = 0; i + 1 < flat.length; i += 2) s.push([flat[i], flat[i + 1]])
              return dispPts(s)
            })
            out.push({ id: nid(), kind: 'ink', page: n, rects: [bboxOf(pts)], polys: pts, color: rgbHex(a.color) })
          } else if (a.subtype === 'Widget' && a.hidden !== true) {
            // 表单字段块：读不出名字/类型的在 helper 里就丢弃（hidden 的不给渲染）
            const w = widgetFromAnnotation(a as RawAnno, n, rot, base)
            if (w) wOut.push(w)
          }
        }
      }
      if (!run.cancelled) {
        // 收尾是「并」不是「替」：窗口内用户新画的那几枚已经在内存里，整片替换就把它们抹掉了
        // 导入是基线变化而不是一次编辑：先立 reset 旗，别把「文件里读出来的」记成可撤销的一步。
        annoResetRef.current = true
        setAnnos((cur) => [...out, ...cur])
        setLinks(linkOut)
        // 表单：widget 账整片替换；值账以文件为准重建、但用户点过名的字段保留他改的值
        // （与标注「并」的同一句天理：合并那半拍里用户的输入不许被旧文件洗掉）
        const ws = groupWidgets(wOut)
        setFormWidgets(ws)
        setFormValues((prev) => {
          const next: Record<string, string | boolean | string[]> = {}
          for (const w of ws) {
            if (w.type === 'radio') {
              if (w.value === true && next[w.name] === undefined) next[w.name] = w.onValue ?? ''
            } else if (w.type !== 'signature') {
              next[w.name] = w.value
            }
          }
          for (const nm of touchedFormRef.current) if (prev[nm] !== undefined) next[nm] = prev[nm]
          return next
        })
        // 从这一刻起这本账才认这一份 doc（写回那一处比的就是这个对象）；与上面那一句同批提交 ⇒ 账开的时候内存已经是整片
        setAnnosRead(d)
        // 只有重试那一路说这一句（自动那一趟成功时界面本来就没什么可宣布的）。它是**状态栏**上的话，
        // 所以「闸门开了」这件事从此在 release 上也看得见，不必再只靠 DEV-only 那枚 annosWritable
        if (announce)
          setStatus(
            out.length
              ? `标注已读全：${out.length} 枚，现在可以存回文件了`
              : '标注已读全：这份文件里没有可导入的标注，现在可以存回文件了'
          )
      }
    })().catch((e) => {
      // 标注导入是后台补做：拆除时的抛话不入账，其余要说——侧栏空着而不说为什么空，用户只能猜
      if (!run.cancelled) {
        console.error(e)
        if (!isTeardown(e)) setStatus(failStatus(e, page ? `标注读取失败（读到第 ${page} 页）` : '标注读取失败'))
      }
      // 读到一半就失败 ⇒ 这本账**故意不记这一份 doc**（读到的不是整片）：写回继续被拒，
      // 而拒的时候侧栏有「重试导入」那一枚把手可按——这一句替代 v0.81 的「直到重新打开这份文件」
    })
      .finally(() => {
        // 只收回自己那一趟：被清理作废的旧趟不能把正在跑的新趟的账抹掉（否则下一次点击又会双跑）。
        // 清把手也吃同一枚卫兵——旧趟被换掉之后不得把新趟的「在途」抹回 false
        if (annosRunRef.current === run) {
          annosRunRef.current = null
          setAnnosScanning(false)
        }
      })
  }

  useEffect(() => {
    setLinks([])
    if (doc) readAnnos(doc)
    return () => {
      const r = annosRunRef.current
      if (r && r.doc === doc) r.cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [doc])

  const pageEl = (n: number) =>
    scrollRef.current?.querySelector<HTMLElement>(`[data-page="${n}"]`) ?? null

  // —— 单页渲染：canvas + 文字层（--scale-factor 必须宿主提供，否则层塌 0×0）——
  const renderPage = async (n: number) => {
    const d = docRef.current
    const el = pageEl(n)
    if (!d || !el) return
    let slot = slots.current.get(n)
    if (slot && (slot.rendering || slot.done)) return
    slot = { cancelled: false, rendering: true, done: false, task: null, layer: null }
    slots.current.set(n, slot)
    const me = slot
    try {
      const p = await d.getPage(n)
      if (me.cancelled) return
      const viewport = p.getViewport({ scale: scaleRef.current })
      const canvas = el.querySelector('canvas')
      const ctx = canvas?.getContext('2d')
      if (!canvas || !ctx) return
      const dpr = window.devicePixelRatio || 1
      canvas.width = Math.floor(viewport.width * dpr)
      canvas.height = Math.floor(viewport.height * dpr)
      canvas.style.width = `${Math.floor(viewport.width)}px`
      canvas.style.height = `${Math.floor(viewport.height)}px`
      const hit = bmpCache.current.get(n)
      if (hit && hit.scale === viewport.scale && hit.dpr === dpr) {
        // 位图命中：回栅格化，直接贴回画布（文字层绑定 DOM，仍需重建）
        bmpCache.current.delete(n)
        bmpCache.current.set(n, hit)
        renderStats.current.hit++
        ctx.drawImage(hit.canvas, 0, 0)
      } else {
        renderStats.current.full++
        // annotationMode 0：pdf.js 不画标注，显示完全交给自绘覆盖层（避免双绘+保缓存语义）
        me.task = p.render({
          canvasContext: ctx,
          viewport,
          transform: dpr === 1 ? undefined : [dpr, 0, 0, dpr, 0, 0],
          annotationMode: 0,
        })
        await me.task.promise
        if (me.cancelled) return
        const snap = document.createElement('canvas')
        snap.width = canvas.width
        snap.height = canvas.height
        snap.getContext('2d')?.drawImage(canvas, 0, 0)
        putBitmap(n, { canvas: snap, scale: viewport.scale, dpr })
      }
      const layerEl = el.querySelector<HTMLElement>('.pdf-textlayer')
      if (layerEl) {
        layerEl.replaceChildren()
        layerEl.style.setProperty('--scale-factor', String(viewport.scale))
        me.layer = new TextLayer({
          textContentSource: p.streamTextContent(),
          container: layerEl,
          viewport,
        })
        await me.layer.render()
      }
      me.done = true
      applyRef.current()
    } catch (e) {
      const name = e instanceof Error ? e.name : ''
      if (!me.cancelled && name !== 'RenderingCancelledException' && !(e instanceof DOMException && e.name === 'AbortError')) {
        console.error(e)
        setStatus(failStatus(e, '渲染失败'))
      }
    } finally {
      me.rendering = false
      me.task = null
    }
  }

  // 远处页释放：取消任务与文字层、清画布，槽位移除，回视即重渲染
  const freePage = (n: number) => {
    const slot = slots.current.get(n)
    if (!slot) return
    slot.cancelled = true
    slot.task?.cancel()
    try {
      slot.layer?.cancel()
    } catch {
      /* 流未完成时 cancel 可能抛错，容器马上会被清空，忽略 */
    }
    slot.layer = null
    slots.current.delete(n)
    const el = pageEl(n)
    const canvas = el?.querySelector('canvas')
    if (canvas) {
      canvas.width = 0
      canvas.height = 0
      canvas.style.width = '0px'
      canvas.style.height = '0px'
    }
    el?.querySelector('.pdf-textlayer')?.replaceChildren()
  }

  // —— 视口调度：进入（含预渲染余量）即渲染，离开即释放 ——
  useEffect(() => {
    if (!doc || !scrollRef.current) return
    const io = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          const n = Number((e.target as HTMLElement).dataset.page)
          if (!n) continue
          if (e.isIntersecting) void renderPage(n)
          else freePage(n)
        }
      },
      { root: scrollRef.current, rootMargin: `${PRERENDER_MARGIN_PX}px 0px` },
    )
    scrollRef.current.querySelectorAll<HTMLElement>('[data-page]').forEach((el) => io.observe(el))
    return () => io.disconnect()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [doc])

  // —— 缩略图：固定小宽独立渲染，进视口即画、离开即释放（量小不上位图缓存）——
  const thumbEl = (n: number) =>
    thumbsRef.current?.querySelector<HTMLElement>(`[data-thumb="${n}"]`) ?? null
  const pageRowEl = (n: number) =>
    pagesRef.current?.querySelector<HTMLElement>(`[data-page-row="${n}"]`) ?? null

  const renderThumb = async (n: number) => {
    const d = docRef.current
    const el = thumbEl(n)
    if (!d || !el) return
    let slot = thumbSlots.current.get(n)
    if (slot && (slot.rendering || slot.done)) return
    slot = { rendering: true, done: false, task: null }
    thumbSlots.current.set(n, slot)
    const me = slot
    try {
      const p = await d.getPage(n)
      if (thumbSlots.current.get(n) !== me) return
      const viewport = p.getViewport({ scale: THUMB_W / p.getViewport({ scale: 1 }).width })
      const canvas = el.querySelector('canvas')
      const ctx = canvas?.getContext('2d')
      if (!canvas || !ctx) return
      const dpr = window.devicePixelRatio || 1
      canvas.width = Math.floor(viewport.width * dpr)
      canvas.height = Math.floor(viewport.height * dpr)
      canvas.style.width = `${Math.floor(viewport.width)}px`
      canvas.style.height = `${Math.floor(viewport.height)}px`
      me.task = p.render({
        canvasContext: ctx,
        viewport,
        transform: dpr === 1 ? undefined : [dpr, 0, 0, dpr, 0, 0],
      })
      await me.task.promise
      if (thumbSlots.current.get(n) !== me) return
      me.done = true
      me.task = null
    } catch (e) {
      const name = e instanceof Error ? e.name : ''
      if (name !== 'RenderingCancelledException' && !(e instanceof DOMException && e.name === 'AbortError')) {
        console.error(e)
      }
      if (thumbSlots.current.get(n) === me) thumbSlots.current.delete(n)
    } finally {
      me.rendering = false
    }
  }

  const freeThumb = (n: number) => {
    const slot = thumbSlots.current.get(n)
    if (!slot) return
    slot.task?.cancel()
    thumbSlots.current.delete(n)
    const el = thumbEl(n)
    const canvas = el?.querySelector('canvas')
    if (canvas) {
      canvas.width = 0
      canvas.height = 0
    }
  }

  // 侧栏可见性/页签切换：缩略图 DOM 随之挂载或移除，观察器整体重建
  useEffect(() => {
    if (!doc || !sideOpen || sideTab !== 'thumbs' || !thumbsRef.current) return
    thumbSlots.current.clear()
    const io = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          const n = Number((e.target as HTMLElement).dataset.thumb)
          if (!n) continue
          if (e.isIntersecting) void renderThumb(n)
          else freeThumb(n)
        }
      },
      { root: thumbsRef.current, rootMargin: '400px 0px' },
    )
    thumbsRef.current.querySelectorAll<HTMLElement>('[data-thumb]').forEach((el) => io.observe(el))
    return () => io.disconnect()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [doc, sideOpen, sideTab, doc?.numPages])

  // v0.307：当前页在缩略图/页列表里跟随。只算侧栏容器自己的 scrollTop，
  // 不再用 scrollIntoView——后者会连带滚动外层页面，长文档跳页时会把阅读位置拽走。
  useEffect(() => {
    if (!sideOpen || (sideTab !== 'thumbs' && sideTab !== 'pages')) return
    const host = sideTab === 'thumbs' ? thumbsRef.current : pagesRef.current
    const el = sideTab === 'thumbs' ? thumbEl(curPage) : pageRowEl(curPage)
    if (!host || !el) return
    const hr = host.getBoundingClientRect()
    const er = el.getBoundingClientRect()
    const next = thumbScrollTop({
      top: er.top - hr.top + host.scrollTop,
      height: er.height,
      scrollTop: host.scrollTop,
      viewport: host.clientHeight,
      margin: 8,
    })
    if (next !== null && Math.abs(next - host.scrollTop) > 1) host.scrollTop = next
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [curPage, sideOpen, sideTab, doc])

  // v0.280：侧栏行元素按数据缓存，换页只改旧/新两枚 active class。
  useEffect(() => {
    if (!sideOpen || (sideTab !== 'thumbs' && sideTab !== 'pages')) return
    const root = sideTab === 'thumbs' ? thumbsRef.current : pagesRef.current
    if (!root) return
    root.querySelectorAll('.pdf-thumb.active, .pdf-page-row.active').forEach((el) => el.classList.remove('active'))
    const target = root.querySelector<HTMLElement>(
      sideTab === 'thumbs' ? `[data-thumb="${curPage}"]` : `[data-page-row="${curPage}"]`,
    )
    target?.classList.add('active')
  }, [curPage, sideOpen, sideTab, doc?.numPages])

  // 缩放变化：占位尺寸由 style 重算；可见页释放后按新 scale 重画（done 槽位不重入，需先 free）
  useEffect(() => {
    if (!doc || !scrollRef.current) return
    const sr = scrollRef.current.getBoundingClientRect()
    // v0.277：页顶/页底单调，二分出首尾页，只给可见段发 free/render；
    // 不再把 2300 页逐一 getBoundingClientRect 过滤。
    const pages = scrollRef.current.children
    const range = visiblePageRange(
      pages.length,
      (i) => pages[i].getBoundingClientRect(),
      sr.top,
      sr.bottom,
      PRERENDER_MARGIN_PX,
    )
    const visible: number[] = []
    if (range) {
      for (let i = range.first; i <= range.last; i++) visible.push(i + 1)
    }
    visible.forEach((n) => freePage(n))
    queueMicrotask(() => visible.forEach((n) => void renderPage(n)))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scale, doc])

  // 当前页展示：顶边进入视口的最后一页 + 虚拟化滚动位置
  useEffect(() => {
    const el = scrollRef.current
    if (!el || !doc) return
    let raf = 0
    const onScroll = () => {
      cancelAnimationFrame(raf)
      raf = requestAnimationFrame(() => {
        // v0.324：虚拟化——滚动位置驱动可见区间重算，rAF 节流。
        setScrollTop(el.scrollTop)
        // v0.275：容器里只有页占位，children 顺序就是页序；页顶单调，
        // 二分定位当前页，不再从第 1 页逐页 getBoundingClientRect。
        // 虚拟化后 children 含占位 div，用 data-page 过滤真实页壳。
        const pages = el.querySelectorAll<HTMLElement>('[data-page]')
        const cur = pageAtViewportTop(
          pages.length,
          (i) => pages[i].getBoundingClientRect().top,
          el.getBoundingClientRect().top + 2,
        )
        setCurPage(cur)
      })
    }
    el.addEventListener('scroll', onScroll, { passive: true })
    setScrollTop(el.scrollTop)
    return () => {
      cancelAnimationFrame(raf)
      el.removeEventListener('scroll', onScroll)
    }
  }, [doc])

  // —— 全文搜索：文本索引按页惰性缓存，命中定位到页内文字层 span 区间 ——
  const loadPageText = async (d: PDFDocumentProxy, n: number, cache = true): Promise<PageText> => {
    const hit = pageTexts.current.get(n)
    if (hit) return hit
    const p = await d.getPage(n)
    const tc = await p.getTextContent()
    const items = (tc.items as { str?: string }[]).map((it) => it.str ?? '')
    const starts: number[] = []
    let acc = 0
    for (const s of items) {
      starts.push(acc)
      acc += s.length
    }
    const t: PageText = { items, full: items.join(''), starts }
    // v0.283：统计总数会扫完整本，未命中的页只数不囤——否则 2300 页全文会一直挂在缓存里
    if (cache) pageTexts.current.set(n, t)
    return t
  }

  // v0.318：只读当前页文字层与图片绘制 operator，判断是否需要 OCR。
  // 不跑 OCR、不读像素；打开 OCR 面板或换页时才做这一趟。
  const scanCurrentPage = async (d: PDFDocumentProxy, n: number) => {
    const seq = ++ocrScanSeq.current
    setOcrScanLoading(true)
    setOcrScan(null)
    setOcrScanError('')
    try {
      const p = await d.getPage(n)
      const [tc, ops] = await Promise.all([p.getTextContent(), p.getOperatorList()])
      if (seq !== ocrScanSeq.current) return
      let imageOps = 0
      for (const fn of ops.fnArray) {
        if (
          fn === OPS.paintImageXObject ||
          fn === OPS.paintInlineImageXObject ||
          fn === OPS.paintImageMaskXObject ||
          fn === OPS.paintImageMaskXObjectGroup ||
          fn === OPS.paintInlineImageXObjectGroup ||
          fn === OPS.paintImageXObjectRepeat ||
          fn === OPS.paintImageMaskXObjectRepeat
        ) {
          imageOps++
        }
      }
      setOcrScan(pdfPageScan(pdfPageTextChars(tc.items), imageOps))
    } catch (e) {
      if (seq === ocrScanSeq.current) setOcrScanError(failStatus(e, '检测本页文字层失败'))
    } finally {
      if (seq === ocrScanSeq.current) setOcrScanLoading(false)
    }
  }

  useEffect(() => {
    if (!ocrOpen || !doc) {
      ocrScanSeq.current += 1
      setOcrScan(null)
      setOcrScanLoading(false)
      setOcrScanError('')
      return
    }
    void scanCurrentPage(doc, curPage)
    return () => {
      // 关面板/换页/换文档时作废在途检测，旧页结果不能落到新页上。
      ocrScanSeq.current += 1
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ocrOpen, doc, curPage])
  // OCR 当前页：从页面 DOM 拿已渲染的 canvas（当前页一定在 DOM 里，比 LRU 位图缓存可靠），
  // 识别后写进 pageTexts —— 与 pdfjs 文字层同构，搜索因此立刻能搜到扫描件。
  const ocrCurrentPage = async () => {
    if (ocrBusy || !doc) return
    const el = scrollRef.current?.querySelector<HTMLElement>(`[data-page="${curPage}"]`)
    const canvas = el?.querySelector('canvas')
    if (!canvas || !canvas.width || !canvas.height) {
      setOcrInfo('当前页还没渲染好，稍等一下再识别')
      return
    }
    setOcrBusy(true)
    setOcrInfo('正在本地识别（不联网）…')
    try {
      const res = await recognizeCanvas(canvas, ocrLang)
      // v0.241：识别期间切走了标签，结果别再往已卸载的组件上写
      if (!aliveRef.current) return
      if (!res.text) {
        setOcrInfo('没识别到文字（这页可能是空白或纯图形）')
        setOcrText('')
        return
      }
      // 只有「原本没文字层」时才覆盖：有文字层说明是文本 PDF，不该被 OCR 结果顶掉
      const existing = pageTexts.current.get(curPage)
      if (!existing || !hasTextLayer(existing.items)) {
        pageTexts.current.set(curPage, ocrToPageText(res.text))
      }
      setOcrText(res.text)
      setOcrInfo(`识别完成 · 置信度 ${res.confidence}% · ${res.lang === 'chi_sim' ? '中文' : '英文'}${existing && hasTextLayer(existing.items) ? '（本页已有文字层，搜索仍用原文）' : '（搜索已可用）'}`)
    } catch (e) {
      setOcrInfo(`识别失败：${e instanceof Error ? e.message.slice(0, 120) : String(e)}`)
    } finally {
      setOcrBusy(false)
    }
  }

  const pageTexts = useRef(new Map<number, PageText>())
  const searchSeq = useRef(0)

  // 保存回调要读最新的清单，用 ref 而不是把 textEdits 塞依赖（那个 effect 会跟着每次输入重跑）
  const textEditsRef = useRef(textEdits)
  textEditsRef.current = textEdits
  // 已经烧进文件的条数。保存失败时不推进——否则下一次保存会漏掉没写成的那几条
  const teWritten = useRef(0)

  // —— 真·原地改字：每页文字项的几何（未旋转 PDF 空间的起点/基线/字号 + 显示空间的框）。
  // 与 pageTexts 分开缓存：那一份只存纯字符串给搜索用，这一份要多留 transform 才能定位
  const pageGeoms = useRef(new Map<number, TextItemGeom[]>())
  const loadPageGeom = async (d: PDFDocumentProxy, n: number): Promise<TextItemGeom[]> => {
    const hit = pageGeoms.current.get(n)
    if (hit) return hit
    const p = await d.getPage(n)
    const rot = normRot(p.rotate ?? 0)
    // rotation:0 拿未旋转基准尺寸：transform 的 e/f 就在这个空间里，不能再按旋转视口算
    const vp0 = p.getViewport({ scale: 1, rotation: 0 })
    const base = { w: vp0.width, h: vp0.height }
    const tc = await p.getTextContent()
    const out: TextItemGeom[] = []
    for (const raw of tc.items) {
      const it = raw as { str?: string; transform?: number[]; width?: number }
      // 双空间几何的算法在 pdf-geo.ts（textItemBox），node 侧有 pdfjs 互证测试；
      // 这里只做 pdf.js TextItem → 纯函数的适配
      const g = textItemBox(it.transform, it.width, it.str, rot, base)
      if (g) out.push(g)
    }
    pageGeoms.current.set(n, out)
    return out
  }

  /** 改字模式下点页面：命中最贴近点击点的文字项，弹出输入框 */
  const tePick = async (e: React.MouseEvent, n: number) => {
    const d = docRef.current
    const el = pageEl(n)
    if (!d || !el) return
    const r = el.getBoundingClientRect()
    const px = (e.clientX - r.left) / scaleRef.current
    const py = (e.clientY - r.top) / scaleRef.current
    setTeErr('')
    let geoms: TextItemGeom[]
    try {
      geoms = await loadPageGeom(d, n)
    } catch (err) {
      setTeErr(failRaw(err))
      return
    }
    // 命中多个（嵌套/相邻）时取面积最小的那个：最贴近用户点的那一格
    let best: TextItemGeom | null = null
    let bestArea = Infinity
    for (const g of geoms) {
      if (px < g.box.x || px > g.box.x + g.box.w || py < g.box.y || py > g.box.y + g.box.h) continue
      const a = g.box.w * g.box.h
      if (a < bestArea) {
        bestArea = a
        best = g
      }
    }
    if (!best) {
      setTeDraft(null)
      return
    }
    // 底色从已渲染的画布上采样：原文字后面是图或彩底时，白块会露馅
    const canvas = el.querySelector('canvas')
    const bg = sampleBackdrop(canvas, window.devicePixelRatio || 1, scaleRef.current, best.box)
    setTeDraft({
      page: n,
      box: best.box,
      from: best.str,
      bg,
      edit: { page: n, x: best.x, y: best.y, size: best.size, rot: normRot((await d.getPage(n)).rotate ?? 0) },
    })
    setTeInput(best.str)
  }

  /** 提交草稿：进待写清单（此时还没动文件，保存时才烧进去） */
  const teCommit = () => {
    if (!teDraft) return
    const text = teInput
    if (!text.trim()) {
      setTeErr('新文字不能为空')
      return
    }
    setTextEdits((prev) => [
      ...prev,
      { ...teDraft.edit, rect: teDraft.box, text, bg: teDraft.bg, from: teDraft.from },
    ])
    setTeDraft(null)
    setTeInput('')
    setTeErr('')
  }

  // v0.281：页壳吃稳定回调，点击时才读最新的 tePick；否则每次渲染换函数会把 memo 打穿
  const tePickRef = useRef(tePick)
  tePickRef.current = tePick
  const onPageTextPick = useCallback((e: React.MouseEvent<HTMLDivElement>, n: number) => {
    void tePickRef.current(e, n)
  }, [])

  const runSearch = async (raw: string, seq: number) => {
    const d = docRef.current
    const q = raw.trim().toLowerCase()
    if (!d || !q) {
      setMatches([])
      setActiveIdx(-1)
      setFindStatus({ scanning: null, counting: null, capped: false })
      return
    }
    const total = d.numPages
    const found: Match[] = []
    // 边扫边说话：700 页的件从零扫一遍实测 1.9~2.4s（并行到 16 路也只省到 1.9s，瓶颈在 pdf.js 逐页
    // getTextContent 的往返上，每页那串 toLowerCase+indexOf 全场只花 5ms），
    // 所以本轮不动"扫得快"，动的是"等的时候界面说的是什么"
    let lastAt = performance.now()
    let sinceHits = 0
    let sincePages = 0
    let capped = false
    // 只把第一条命中滚进视野一次：往后每次交进度都重定向一次就是抢用户的滚动
    let focused = false
    const focusFirst = () => {
      let idx = found.findIndex((m) => m.page >= curPageRef.current)
      if (idx === -1) idx = 0
      scrollToMatch(found, idx)
    }
    outer: for (let n = 1; n <= total; n++) {
      const t = await loadPageText(d, n)
      // 「这一趟已经作废」那道门打在写任何共享状态之前（v0.65 的规矩）：换词会另起一趟，
      // 组件卸载后这一趟也还在 await 上，晚到的那趟不许把界面抹回旧样子
      if (seq !== searchSeq.current || !aliveRef.current) return
      const hay = t.full.toLowerCase()
      let pos = hay.indexOf(q)
      while (pos !== -1) {
        const b = locate(t, pos)
        const e = locate(t, pos + q.length - 1)
        // 大小写折叠用 JS toLowerCase；命中原文按同样的长度切出来供替换定位
        found.push({
          page: n, bItem: b.item, bOff: b.off, eItem: e.item, eOff: e.off + q.length,
          from: t.full.slice(pos, pos + q.length),
        })
        sinceHits++
        if (found.length >= SEARCH_MAX_HITS) {
          capped = true
          break outer
        }
        pos = hay.indexOf(q, pos + q.length)
      }
      sincePages++
      if (shouldPublish(performance.now(), lastAt, sinceHits, sincePages)) {
        lastAt = performance.now()
        sinceHits = 0
        sincePages = 0
        setMatches([...found])
        setFindStatus({ scanning: { scanned: n, total }, counting: null, capped })
        if (!focused && found.length) {
          focused = true
          focusFirst()
        }
      }
    }
    if (seq !== searchSeq.current || !aliveRef.current) return
    setMatches(found)
    setFindStatus({ scanning: null, counting: null, capped })
    if (!found.length) {
      setActiveIdx(-1)
      return
    }
    // 命中一直等到扫完才出现（或中途只发过没命中的进度）时，这一趟的最后一次定位仍要说得出
    if (!focused) focusFirst()
  }

  /**
   * v0.283：用户主动「统计总数」。默认搜索在 500 条处截断以省时间；这里只数不存，
   * 从第 1 页扫到末页，matches 仍只保留前 500 条。换词/换文档/卸载任一处让 seq 变，
   * 这一趟在下一页 await 之后自行退出；取字失败则退回「500+」未知总数那一档，按钮可重试。
   */
  const countAllHits = async () => {
    const d = docRef.current
    const q = query.trim().toLowerCase()
    if (!d || !q || !findStatus.capped || findStatus.counting) return
    const seq = searchSeq.current
    const total = d.numPages
    let hits = 0
    let lastAt = performance.now()
    let sincePages = 0
    setFindStatus({ scanning: null, counting: { scanned: 0, total }, capped: true })
    try {
      for (let n = 1; n <= total; n++) {
        const t = await loadPageText(d, n, false)
        if (seq !== searchSeq.current || !aliveRef.current) return
        hits += countTextHits(t.full, q)
        sincePages++
        if (shouldPublish(performance.now(), lastAt, 0, sincePages)) {
          lastAt = performance.now()
          sincePages = 0
          setFindStatus({ scanning: null, counting: { scanned: n, total }, capped: true })
        }
      }
      if (seq !== searchSeq.current || !aliveRef.current) return
      setFindStatus({ scanning: null, counting: null, capped: true, totalHits: hits })
    } catch {
      if (seq !== searchSeq.current || !aliveRef.current) return
      setFindStatus({ scanning: null, counting: null, capped: true })
    }
  }

  /**
   * v0.176 查找替换：把命中转成 TextEdit 排进**既有改字队列**，保存时才真正写回。
   * 定位不了的一处如实跳过并报数，不假装成功；写回前页面仍显示原文，
   * 所以搜索结果保留、不擅自清空。
   */
  const replaceMatches = async (all: boolean) => {
    const d = docRef.current
    const to = replaceText.trim()
    if (!d || !query.trim() || !to || !matches.length) return
    const picked = matches[activeIdx >= 0 ? activeIdx : 0]
    const targets = all ? matches : picked ? [picked] : []
    if (!targets.length) return
    const plan = replacementPlan(targets.map((m) => ({ page: m.page, from: m.from })), to)
    const byPage = new Map<number, typeof plan>()
    for (const item of plan) {
      const list = byPage.get(item.page) ?? []
      list.push(item)
      byPage.set(item.page, list)
    }
    const edits: TextEdit[] = []
    let skipped = 0
    for (const [n, list] of byPage) {
      let geoms: TextItemGeom[]
      try {
        geoms = await loadPageGeom(d, n)
      } catch {
        skipped += list.length
        continue
      }
      const canvas = pageEl(n)?.querySelector('canvas') ?? null
      let rot = normRot(0)
      try {
        rot = normRot((await d.getPage(n)).rotate ?? 0)
      } catch {
        /* 读不到 /Rotate 就按 0 度 */
      }
      for (const item of list) {
        const g = locateReplace(geoms, item.from, item.occurrence)
        if (!g) {
          skipped++
          continue
        }
        // 底色从已渲染的画布采样；页面还没渲出来时兜白，不阻塞替换
        const bg = canvas
          ? sampleBackdrop(canvas, window.devicePixelRatio || 1, scaleRef.current, g.box)
          : '#ffffff'
        edits.push({
          page: n, x: g.x, y: g.y, size: g.size, rect: g.box, rot,
          text: item.to, bg, from: item.from,
        })
      }
    }
    if (edits.length) setTextEdits((prev) => [...prev, ...edits])
    setStatus(
      `已排队 ${edits.length} 处替换${skipped ? `，${skipped} 处定位失败跳过` : ''}；` +
        '保存（Ctrl+S）时写回，写回前页面仍显示原文',
    )
  }

  const gotoMatch = (delta: number) => {
    const n = matches.length
    if (!n) return
    scrollToMatch(matches, (activeIdx + delta + n) % n)
  }

  // 激活命中：改状态 + 滚到目标页；页文字层渲染完后 applyRef 补挂并居中
  const scrollToMatch = (list: Match[], idx: number) => {
    const m = list[idx]
    setActiveIdx(idx)
    pendingFocus.current = idx
    const el = pageEl(m.page)
    if (el) el.scrollIntoView({ block: 'start' })
    else void renderPage(m.page)
  }
  const pendingFocus = useRef(-1)

  // 命中项↔span 映射：文字层每文本项一个叶子 span（marked-content 包裹时取文档序叶子）
  const applyHighlights = () => {
    if (typeof Highlight === 'undefined' || !CSS.highlights) return
    CSS.highlights.delete('pdf-find')
    CSS.highlights.delete('pdf-find-active')
    const ms = matchesRef.current
    const act = activeRef.current
    if (!ms.length) return
    // 每页叶子 span 只走一遍（同页多命中复用）
    const spanCache = new Map<number, HTMLElement[]>()
    const spansFor = (n: number): HTMLElement[] => {
      let sp = spanCache.get(n)
      if (sp) return sp
      sp = []
      const layerEl = pageEl(n)?.querySelector<HTMLElement>('.pdf-textlayer')
      const walk = (el: Element) => {
        for (const c of el.children) {
          if (c.childElementCount === 0) sp!.push(c as HTMLElement)
          else walk(c)
        }
      }
      if (layerEl) walk(layerEl)
      spanCache.set(n, sp)
      return sp
    }
    const ranges: Range[] = []
    let activeRange: Range | null = null
    for (let i = 0; i < ms.length; i++) {
      const m = ms[i]
      if (!slots.current.has(m.page)) continue
      const spans = spansFor(m.page)
      const s0 = spans[m.bItem]
      const s1 = spans[m.eItem]
      if (!s0 || !s1) continue
      const r = document.createRange()
      try {
        r.setStart(s0.firstChild ?? s0, Math.min(m.bOff, s0.textContent?.length ?? 0))
        r.setEnd(s1.firstChild ?? s1, Math.min(m.eOff, s1.textContent?.length ?? 0))
      } catch {
        continue
      }
      ranges.push(r)
      if (i === act) activeRange = r
    }
    if (ranges.length) CSS.highlights.set('pdf-find', new Highlight(...ranges))
    if (activeRange) {
      CSS.highlights.set('pdf-find-active', new Highlight(activeRange))
      if (pendingFocus.current === act) {
        pendingFocus.current = -1
        activeRange.startContainer.parentElement?.scrollIntoView({ block: 'center' })
      }
    }
  }
  const applyRef = useRef(applyHighlights)
  applyRef.current = applyHighlights
  const matchesRef = useRef(matches)
  matchesRef.current = matches
  const activeRef = useRef(activeIdx)
  activeRef.current = activeIdx

  useEffect(() => {
    if (!doc) return
    const seq = ++searchSeq.current
    // 打字的那一刻起这一格就该说"正在搜索"：防抖的 200ms 里旧形状的界面写的是「无匹配」，
    // 而那一刻连一页都没扫过——那不是"没有"，那是"还没开始"。上一词的命中数也一起清掉，
    // 否则界面会把"上一个词的第 3 条"挂在"这一个词"的格子里。
    setMatches([])
    setActiveIdx(-1)
    setFindStatus(
      query.trim()
        ? { scanning: { scanned: 0, total: doc.numPages }, counting: null, capped: false }
        : { scanning: null, counting: null, capped: false }
    )
    const timer = setTimeout(() => void runSearch(query, seq), SEARCH_DEBOUNCE_MS)
    return () => clearTimeout(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query, doc])

  useEffect(() => {
    applyRef.current()
  }, [activeIdx, matches, searchOpen])

  // Ctrl+滚轮缩放（React onWheel 是 passive 不能 preventDefault，挂原生非被动监听）；
  // 多页连续滚动下普通滚轮交还原生行为，不再劫持翻页
  useEffect(() => {
    const el = scrollRef.current
    if (!el) return
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey) return
      e.preventDefault()
      setScale((s) => pdfScaleBy(s, e.deltaY < 0))
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [])

  const searchOpenRef = useRef(searchOpen)
  searchOpenRef.current = searchOpen
  // v0.262：Ctrl+A 的落点（定义在 doneRef 就绪之后，这里只存最新函数）
  const selectPageTextRef = useRef<() => void>(() => {})
  const gotoMatchRef = useRef(gotoMatch)
  gotoMatchRef.current = gotoMatch
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // v0.260：F3/Shift+F3 连续跳命中。用 ref 读最新状态，effect 不必重挂
      if (e.key === 'F3' && searchOpenRef.current && matchesRef.current.length) {
        e.preventDefault()
        gotoMatchRef.current(e.shiftKey ? -1 : 1)
        return
      }
      // v0.262：Ctrl+＋/－/0 缩放、Ctrl+A 全选本页文字。
      // 缩放四入口（按钮/滚轮/键盘/右键）共用 pdfScaleBy；Ctrl+A 在输入框里让给浏览器。
      if ((e.ctrlKey || e.metaKey) && !e.altKey) {
        if (e.key === '=' || e.key === '+') {
          e.preventDefault()
          zoomIn()
          return
        }
        if (e.key === '-' || e.key === '_') {
          e.preventDefault()
          zoomOut()
          return
        }
        if (e.key === '0') {
          e.preventDefault()
          setScale(1)
          return
        }
        if (e.key.toLowerCase() === 'a') {
          const el = document.activeElement as HTMLElement | null
          const tag = (el?.tagName ?? '').toLowerCase()
          if (tag !== 'input' && tag !== 'textarea' && el?.isContentEditable !== true) {
            e.preventDefault()
            selectPageTextRef.current()
            return
          }
        }
      }
      // v0.265：PageUp/PageDown 滚一屏、Home/End 到文档顶/底。不跳「下一页」——
      // 放大后一页比视口高，跳页会吃掉下半截。Ctrl/Alt/Shift 不认（Ctrl+PageUp/
      // PageDown 是外壳切标签）；输入框里的这几个键仍是文本/数值编辑，整段让开。
      if (!e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) {
        const el = document.activeElement as HTMLElement | null
        const tag = (el?.tagName ?? '').toLowerCase()
        if (tag !== 'input' && tag !== 'textarea' && tag !== 'select' && el?.isContentEditable !== true) {
          const host = scrollRef.current
          const target = host
            ? pageScrollTarget(e.key, host.scrollTop, host.clientHeight, host.scrollHeight)
            : null
          if (target !== null) {
            e.preventDefault()
            host!.scrollTo({ top: target })
            return
          }
        }
      }
      // v0.269：标注模式里 Ctrl+Z / Ctrl+Shift+Z / Ctrl+Y 只回放标注这一层。
      // 输入框/文本框里仍是原生文本撤销；不在标注模式时不抢键，交回外壳。
      if ((e.ctrlKey || e.metaKey) && !e.altKey && /^[zy]$/i.test(e.key) && toolRef.current === 'anno') {
        const el = document.activeElement as HTMLElement | null
        const tag = (el?.tagName ?? '').toLowerCase()
        if (tag !== 'input' && tag !== 'textarea' && tag !== 'select' && el?.isContentEditable !== true) {
          e.preventDefault()
          if (/^y$/i.test(e.key) || e.shiftKey) redoAnnoRef.current()
          else undoAnnoRef.current()
          return
        }
      }
      // v0.271：标注模式里 Ctrl+D 再制选中标注；没有选中项时不抢浏览器的 Ctrl+D。
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && /^d$/i.test(e.key) &&
        toolRef.current === 'anno' && !drawToolRef.current && selRef.current) {
        const el = document.activeElement as HTMLElement | null
        const tag = (el?.tagName ?? '').toLowerCase()
        if (tag !== 'input' && tag !== 'textarea' && tag !== 'select' && el?.isContentEditable !== true) {
          e.preventDefault()
          duplicateAnnoRef.current()
          return
        }
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') {
        e.preventDefault()
        setSearchOpen(true)
        searchInputRef.current?.focus()
      } else if (e.key === 'Escape' && searchOpenRef.current) {
        setSearchOpen(false)
        setQuery('')
      } else if (e.key === 'Escape' && drawToolRef.current) {
        setDrawTool(null)
      } else if (e.key === 'Escape' && selRef.current) {
        setSelAnno(null)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  // v0.262：右键菜单只在这时挂监听：点菜单外 / Esc / 页面滚动都收起，成对移除不常驻。
  useEffect(() => {
    if (!ctxMenu) return
    const close = () => setCtxMenu(null)
    const onDown = (e: PointerEvent) => {
      if (!(e.target as HTMLElement)?.closest('.doc-ctx-menu')) close()
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        close()
      }
    }
    const el = scrollRef.current
    window.addEventListener('pointerdown', onDown)
    window.addEventListener('keydown', onKey, true)
    el?.addEventListener('scroll', close, { passive: true })
    return () => {
      window.removeEventListener('pointerdown', onDown)
      window.removeEventListener('keydown', onKey, true)
      el?.removeEventListener('scroll', close)
    }
  }, [ctxMenu])

  // v0.288：缩略图菜单的点外/Esc/滚动收起。缩略图栏自己也会滚，所以两处 scroll 都听。
  useEffect(() => {
    if (!thumbMenu) return
    const close = () => setThumbMenu(null)
    const onDown = (e: PointerEvent) => {
      if (!(e.target as HTMLElement)?.closest('.pdf-thumb-menu')) close()
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        close()
      }
    }
    const el = scrollRef.current
    const thumbs = thumbsRef.current
    window.addEventListener('pointerdown', onDown)
    window.addEventListener('keydown', onKey, true)
    el?.addEventListener('scroll', close, { passive: true })
    thumbs?.addEventListener('scroll', close, { passive: true })
    return () => {
      window.removeEventListener('pointerdown', onDown)
      window.removeEventListener('keydown', onKey, true)
      el?.removeEventListener('scroll', close)
      thumbs?.removeEventListener('scroll', close)
    }
  }, [thumbMenu])

  // 离开缩略图栏时立即收起，避免菜单还指着一枚已经不可见的缩略图。
  useEffect(() => {
    if (!sideOpen || sideTab !== 'thumbs') setThumbMenu(null)
  }, [sideOpen, sideTab])

  // —— 标注重叠层：固定于页内，PDF pt × scale 换算，缩放天然跟随 ——

  // 选区 → 弹层：仅支持单页选区；行矩形按 rect.top 聚并
  useEffect(() => {
    const el = scrollRef.current
    if (!el) return
    const onUp = () => {
      if (toolRef.current !== 'text') return
      setTimeout(() => {
        const sel = document.getSelection()
        if (!sel || sel.rangeCount === 0 || sel.isCollapsed) {
          return
        }
        const range = sel.getRangeAt(0)
        const sp = (range.startContainer.parentElement ?? (range.startContainer as Element))?.closest?.('[data-page]')
        const ep = (range.endContainer.parentElement ?? (range.endContainer as Element))?.closest?.('[data-page]')
        if (!sp || sp !== ep) {
          setPop(null)
          return
        }
        const pe = sp as HTMLElement
        const n = Number(pe.dataset.page)
        const pr = pe.getBoundingClientRect()
        const sc = scaleRef.current
        const lines = new Map<number, { l: number; r: number; t: number; b: number }>()
        for (const r of Array.from(range.getClientRects())) {
          if (r.width < 0.5 || r.height < 0.5) continue
          const key = Math.round(r.top)
          const g = lines.get(key)
          if (g) {
            g.l = Math.min(g.l, r.left)
            g.r = Math.max(g.r, r.right)
          } else {
            lines.set(key, { l: r.left, r: r.right, t: r.top, b: r.bottom })
          }
        }
        const gs = [...lines.values()].sort((a, b) => a.t - b.t)
        if (!gs.length) return
        const rects: AnnoRect[] = gs.map((g) => ({
          x: (g.l - pr.left) / sc,
          y: (g.t - pr.top) / sc,
          w: (g.r - g.l) / sc,
          h: (g.b - g.t) / sc,
        }))
        setPop({ x: gs[0].l, y: gs[0].t, page: n, rects, text: sel.toString().trim().slice(0, 160), mode: 'menu', content: '' })
      }, 0)
    }
    const onHide = () => setPop(null)
    el.addEventListener('mouseup', onUp)
    el.addEventListener('scroll', onHide, { passive: true })
    return () => {
      el.removeEventListener('mouseup', onUp)
      el.removeEventListener('scroll', onHide)
    }
  }, [])

  const addHighlight = (color: string) => {
    if (!pop) return
    editAnnos((a) => [...a, { id: nid(), kind: 'highlight', page: pop.page, rects: pop.rects, color, text: pop.text }])
    markDirty(tab.id, true)
    document.getSelection()?.removeAllRanges()
    setPop(null)
  }

  const addNote = () => {
    if (!pop || !pop.content.trim()) {
      setPop(null)
      return
    }
    const last = pop.rects[pop.rects.length - 1]
    const r = { x: last.x + last.w + 2, y: last.y, w: 16, h: 16 }
    editAnnos((a) => [
      ...a,
      { id: nid(), kind: 'note', page: pop.page, rects: [r], color: ANNO_COLORS[0], text: pop.text, content: pop.content.trim() },
    ])
    markDirty(tab.id, true)
    document.getSelection()?.removeAllRanges()
    setPop(null)
  }

  const removeAnno = (id: string) => {
    editAnnos((a) => a.filter((x) => x.id !== id))
    markDirty(tab.id, true)
    setNoteOpen('')
    if (selRef.current === id) setSelAnno(null)
  }

  const updateNote = (id: string, content: string) => {
    editAnnos((a) => a.map((x) => (x.id === id ? { ...x, content } : x)), `note:${id}`)
    markDirty(tab.id, true)
  }

  const recolorAnno = (id: string, color: string) => {
    editAnnos((a) => a.map((x) => (x.id === id ? { ...x, color } : x)), `color:${id}`)
    markDirty(tab.id, true)
  }

  /** 改一枚标注上的任意几个字段（文本框用它改字与字号） */
  const updateAnno = (id: string, patch: Partial<PdfAnno>) => {
    editAnnos((a) => a.map((x) => (x.id === id ? { ...x, ...patch } : x)), `patch:${id}`)
    markDirty(tab.id, true)
  }

  // 方向键微调：矩形与折线一起平移；`nudge:<id>` 让按住的这一串只留一步撤销。
  const nudgeSelected = (id: string, dx: number, dy: number) => {
    if (!annosRef.current.some((a) => a.id === id)) return
    editAnnos((a) => a.map((x) => (x.id === id ? nudgeAnno(x, dx, dy) : x)), `nudge:${id}`)
    markDirty(tab.id, true)
  }
  nudgeAnnoRef.current = nudgeSelected

  // 再制：新 id + 右下错开 8pt；选中副本，连续 Ctrl+D 会一圈圈错开而不是叠死。
  const duplicateSelected = () => {
    const id = selRef.current
    if (!id) return
    const src = annosRef.current.find((a) => a.id === id)
    if (!src) return
    const nextId = nid()
    const copy = duplicateAnno(src, nextId)
    editAnnos((list) => [...list, copy])
    setSelAnno(nextId)
    setNoteOpen('')
    setTextBoxOpen('')
    setPop(null)
    markDirty(tab.id, true)
    doneRef.current?.show([], '已再制标注')
  }
  duplicateAnnoRef.current = duplicateSelected

  // 撤销/重做只回放标注这一层；页面几何与表单值不在快照里，也不该被这条历史假装覆盖。
  const applyAnnoHistory = (next: PdfAnno[], label: string) => {
    annoApplyRef.current = true
    setAnnos(next)
    // 撤销改色/拖动时别把仍在的选中项一起收掉；只有回放后那枚真没了才清。
    const keep = selRef.current
    if (!keep || !next.some((a) => a.id === keep)) setSelAnno(null)
    setNoteOpen('')
    setTextBoxOpen('')
    setPop(null)
    setDraft(null)
    markDirty(tab.id, true)
    doneRef.current?.show([], label)
    bumpAnnoHist()
  }

  const undoAnno = () => {
    const next = annoHist.undo(annosRef.current)
    if (!next) {
      doneRef.current?.show([], '没有可撤销的标注编辑')
      return
    }
    applyAnnoHistory(next, '已撤销标注编辑')
  }

  const redoAnno = () => {
    const next = annoHist.redo(annosRef.current)
    if (!next) {
      doneRef.current?.show([], '没有可重做的标注编辑')
      return
    }
    applyAnnoHistory(next, '已重做标注编辑')
  }

  undoAnnoRef.current = undoAnno
  redoAnnoRef.current = redoAnno

  // 表单值编辑：进了 touched 账才会在保存时写回文件
  const setFormValue = (name: string, v: string | boolean | string[]) => {
    touchedFormRef.current.add(name)
    setFormValues((s) => ({ ...s, [name]: v }))
    markDirty(tab.id, true)
  }

  // 图章装填：选图 → 读成 dataURL → 量宽高比 → 进入落章模式（再按一次或 Esc 收起）
  const pickStampAndArm = async () => {
    if (drawTool === 'stamp') {
      setDrawTool(null)
      setStampImg(null)
      return
    }
    const p = await pickStampImage()
    if (!p) return
    try {
      const bytes = await readBytes(p)
      const ext = p.toLowerCase().split('.').pop() ?? ''
      const mime = ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg' : 'image/png'
      const src = `data:${mime};base64,${bytesToBase64(bytes)}`
      const ratio = await new Promise<number>((res, rej) => {
        const im = new Image()
        im.onload = () => res(im.naturalWidth > 0 && im.naturalHeight > 0 ? im.naturalWidth / im.naturalHeight : 1)
        im.onerror = () => rej(new Error('图片解码不出来'))
        im.src = src
      })
      setStampImg({ src, ratio })
      setTool('anno')
      setDrawTool('stamp')
      setStatus('图章已装填：在页面上点击落章，可连盖多枚；Esc 收起')
    } catch (e) {
      setStatus(failStatus(e, '图章图片读不出来'))
    }
  }

  // 标注工具：pointerdown 即选中并预备拖移；位移超阈值才算拖（否则视作点击）
  const startAnnoDrag = (e: React.PointerEvent, id: string) => {
    if (tool !== 'anno' || e.button !== 0 || drawTool) return
    const a = annos.find((x) => x.id === id)
    if (!a) return
    e.stopPropagation()
    setSelAnno(id)
    setPop(null)
    dragRef.current = {
      id,
      sx: e.clientX,
      sy: e.clientY,
      orig: a.rects.map((r) => ({ ...r })),
      origPolys: a.polys?.map((s) => s.map((p) => [...p])),
      moved: false,
    }
  }

  // 形状绘制：在页面上按下起点，拖到终点抬手成一条标注（ink 逐点采样）；图章是点击即落，不拖
  const drawPointerDown = (e: React.PointerEvent) => {
    const kind = drawToolRef.current
    if (!kind || tool !== 'anno' || e.button !== 0) return
    const pe = (e.target as HTMLElement).closest('[data-page]') as HTMLElement | null
    if (!pe) return
    const n = Number(pe.dataset.page)
    const pr = pe.getBoundingClientRect()
    const sc = scaleRef.current
    const pt = [(e.clientX - pr.left) / sc, (e.clientY - pr.top) / sc]
    if (kind === 'stamp') {
      const img = stampImgRef.current
      if (!img) return
      // 落在点击点居中；宽固定、高按原图比例，落完可拖可删
      const w = STAMP_W_PT
      const h = w / img.ratio
      const r = { x: pt[0] - w / 2, y: pt[1] - h / 2, w, h }
      editAnnos((list) => [...list, { id: nid(), kind: 'stamp', page: n, rects: [r], color: ANNO_COLORS[0], data: img.src }])
      markDirty(tab.id, true)
      e.stopPropagation()
      return
    }
    if (kind === 'textbox') {
      // 文本框点击即落：宽固定、高按字号给一行半，落完自动进编辑态（不然用户得再点一次）
      const fs = TEXTBOX_FS_DEFAULT
      const w = TEXTBOX_W_PT
      const h = fs * 1.6
      const r = { x: pt[0], y: pt[1] - fs * 1.2, w, h }
      const id = nid()
      editAnnos((list) => [
        ...list,
        { id, kind: 'textbox', page: n, rects: [r], color: ANNO_COLORS[0], content: '', fs },
      ])
      markDirty(tab.id, true)
      setDrawTool(null)
      setSelAnno(id)
      setTextBoxOpen(id)
      e.stopPropagation()
      return
    }
    draftRef.current = { kind, page: n, sx: pt[0], sy: pt[1], polys: [[[...pt]]] }
    setDraft({ kind, page: n, polys: [[[...pt]]] })
    setPop(null)
    setSelAnno(null)
  }

  const drawPointerMove = (e: React.PointerEvent) => {
    const d = draftRef.current
    if (!d) return
    const pe = pageEl(d.page)
    if (!pe) return
    const pr = pe.getBoundingClientRect()
    const sc = scaleRef.current
    const x = +((e.clientX - pr.left) / sc).toFixed(1)
    const y = +((e.clientY - pr.top) / sc).toFixed(1)
    const stroke = d.polys[0]
    if (d.kind === 'ink') {
      const last = stroke[stroke.length - 1]
      if (Math.hypot(x - last[0], y - last[1]) < 1.5) return
      stroke.push([x, y])
    } else {
      stroke.length = 1
      stroke.push([x, y])
    }
    setDraft({ kind: d.kind, page: d.page, polys: d.polys.map((s) => s.map((p) => [...p])) })
  }

  const drawPointerUp = () => {
    const d = draftRef.current
    draftRef.current = null
    if (!d) return
    const stroke = d.polys[0]
    const min = d.kind === 'ink' ? 2 : 4
    if (stroke.length < 2 || Math.max(
      Math.abs(stroke[stroke.length - 1][0] - stroke[0][0]),
      Math.abs(stroke[stroke.length - 1][1] - stroke[0][1]),
    ) < min) {
      setDraft(null)
      return
    }
    const polys = d.polys.map((s) => s.map((p) => [...p]))
    editAnnos((list) => [...list, { id: nid(), kind: d.kind, page: d.page, rects: [bboxOf(polys)], polys, color: ANNO_COLORS[0] }])
    markDirty(tab.id, true)
    setDraft(null)
  }

  useEffect(() => {
    // v0.272：pointermove 只记最新点，rAF 每帧最多提交一次；抬手前 flush 最后一小段。
    const moveGate = createFrameGate<{ x: number; y: number }>((pt) => {
      const d = dragRef.current
      if (!d) return
      const dx = pt.x - d.sx
      const dy = pt.y - d.sy
      if (!d.moved && Math.hypot(dx, dy) < 3) return
      d.moved = true
      const sc = scaleRef.current
      editAnnos((list) =>
        list.map((a) =>
          a.id === d.id
            ? {
                ...a,
                rects: d.orig.map((r) => ({ ...r, x: +(r.x + dx / sc).toFixed(2), y: +(r.y + dy / sc).toFixed(2) })),
                polys: d.origPolys?.map((s) =>
                  s.map((p) => [+(p[0] + dx / sc).toFixed(2), +(p[1] + dy / sc).toFixed(2)]),
                ),
              }
            : a,
        ),
        `move:${d.id}`,
      )
      markDirty(tab.id, true)
    })
    const onMove = (e: PointerEvent) => {
      if (!dragRef.current) return
      moveGate.push({ x: e.clientX, y: e.clientY })
    }
    const onUp = () => {
      moveGate.flush()
      const d = dragRef.current
      if (!d) return
      if (d.moved) suppressClick.current = d.id
      dragRef.current = null
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    return () => {
      moveGate.cancel()
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Delete/Backspace 删除选中注解（输入框内除外）
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Delete' && e.key !== 'Backspace') return
      const id = selRef.current
      if (!id) return
      const t = e.target as HTMLElement
      if (t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement) return
      e.preventDefault()
      removeAnno(id)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // v0.270：选中标注后方向键微调 1pt、Shift 十倍。只在标注模式且没端起画笔时接管；
  // 输入框/下拉/可编辑区让位，带 Ctrl/Meta/Alt 的组合也放回外壳或系统。
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return
      const d = annoNudgeDelta(e.key, e.shiftKey)
      if (!d) return
      if (toolRef.current !== 'anno' || drawToolRef.current) return
      const id = selRef.current
      if (!id) return
      const t = e.target as HTMLElement
      if (t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement) return
      if (t instanceof HTMLSelectElement || t.isContentEditable) return
      e.preventDefault()
      nudgeAnnoRef.current(id, d.dx, d.dy)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  // —— 标注写回：pdf-lib 删旧自有注解（Highlight/Text/Square/…，留链接等）→ 按模型重加 → 覆盖原文件 ——
  // 页面操作（旋转/删除/合并）写盘前也要先把内存标注落进去，所以抽成函数给两处共用
  const writeAnnosTo = async (path: string, infoOverride?: PdfDocInfo) => {
      // 就绪账记的是「哪一份 doc 已经整片读完」：doc 还没来、正在逐页扫、读到一半失败、reload 换出新 doc——
      // 这几种在内存里都不是文件的视图，而这一趟是「整片清旧注解 + 按内存重加」，此刻写就是在覆盖文件
      // 两条写通道（Ctrl+S 那一路与工具条的页面操作）都只认这一处：抛出去，各自现成的 catch 会说这一句
      const d = docRef.current
      if (!d || annosReadRef.current !== d) throw new Error('标注还没读全，这一趟没写文件（现在存会抹掉还没读进来的标注），等读全再存')
      const list = annosRef.current
      const info = infoOverride ?? infoDraftForSaveRef.current
      // pdf-lib 1.17 无高层标注 API：用 context 手建 /Annot 字典（Highlight/Text 标准注解，其他阅读器可见）
      const { PDFDocument, PDFName, PDFDict, PDFHexString, PDFBool } = await import('pdf-lib')
      const bytes = await readBytes(path)
      const pdoc = await PDFDocument.load(bytes, { updateMetadata: false, parseSpeed: PDF_OBJECTS_PER_TICK })
      // v0.308：属性写回和标注同走这一趟，避免“属性已写、待保存的标注还在内存”的两套账。
      // Creator/Producer/日期不在这里改：那些是文件来源，不是用户可以自封的字段。
      if (info) {
        applyPdfInfo(pdoc, info)
      }
      const stampAccounts: string[] = []
      const teAccounts: string[] = []
      const pages = pdoc.getPages()

      // —— 真·原地改字：把待写的烧进内容流（盖原字形 + 同基线重画 + 必要时嵌字体）。
      // 只写没写过的：同一批再写一遍会拿底色把上一轮的新字也盖掉，虽不至于错但越叠越厚。
      // 计数在 writeBytes 成功之后才推进，保存失败时漏写的几条下次还在
      const teAll = textEditsRef.current
      const tePending = teAll.slice(teWritten.current)
      if (tePending.length) {
        try {
          const r = await applyTextEdits(pdoc, tePending)
          for (const pg of r.skipped) {
            teAccounts.push(`第 ${pg} 页有一处改字没写成（多半是系统里找不到中文字体）`)
          }
          teWritten.current += r.applied
          if (r.fontEmbedded) {
            teAccounts.push('改字嵌入了中文字体（子集，只多用几 KB）——字形与原文件用的字体不同，这是所有 PDF 编辑器共有的代价')
          }
        } catch (e) {
          // 改字失败不该把整个保存拖死：标注与表单值照写，这一条记账
          teAccounts.push(`改字没写进文件：${e instanceof Error ? e.message : String(e)}`)
        }
      }

      for (const pg of pages) {
        const arr = pg.node.Annots()
        if (!arr) continue
        for (let i = arr.size() - 1; i >= 0; i--) {
          const obj = pdoc.context.lookup(arr.get(i))
          if (!(obj instanceof PDFDict)) continue
          const st = obj.get(PDFName.of('Subtype'))
          const owned = ['Highlight', 'Text', 'Square', 'Circle', 'Line', 'Ink', 'FreeText']
          if (owned.some((s) => st === PDFName.of(s))) arr.remove(i)
        }
      }
      const colorArr = (h: string) => [
        parseInt(h.slice(1, 3), 16) / 255,
        parseInt(h.slice(3, 5), 16) / 255,
        parseInt(h.slice(5, 7), 16) / 255,
      ]
      for (const a of list) {
        const pg = pages[a.page - 1]
        if (!pg) continue
        // 内存存显示空间坐标，/Annot 要写回"未旋转 + 左下原点"：先按该页 /Rotate 反变换
        const sz = pg.getSize()
        const base = { w: sz.width, h: sz.height }
        const rot = normRot(pg.getRotation().angle)
        const height = base.h
        const rects = a.rects.map((r) => fromDisplayRect(r, rot, base))
        const polys = a.polys ? fromDisplayPoints(a.polys, rot, base) : undefined
        let arr = pg.node.Annots()
        if (!arr) {
          arr = pdoc.context.obj([])
          pg.node.set(PDFName.of('Annots'), arr)
        }
        if (a.kind === 'highlight') {
          const x0 = Math.min(...rects.map((r) => r.x))
          const y0 = Math.min(...rects.map((r) => r.y))
          const x1 = Math.max(...rects.map((r) => r.x + r.w))
          const y1 = Math.max(...rects.map((r) => r.y + r.h))
          const quads: number[] = []
          for (const r of rects) {
            const yt = height - r.y
            const yb = height - r.y - r.h
            quads.push(r.x, yt, r.x + r.w, yt, r.x, yb, r.x + r.w, yb)
          }
          arr.push(
            pdoc.context.register(
              pdoc.context.obj({
                Type: PDFName.of('Annot'),
                Subtype: PDFName.of('Highlight'),
                Rect: [x0, height - y1, x1, height - y0],
                QuadPoints: quads,
                C: colorArr(a.color),
                Contents: PDFHexString.fromText(a.text || ' '),
              }),
            ),
          )
        } else if (a.kind === 'note') {
          const r0 = rects[0]
          const yb = height - r0.y - r0.h
          arr.push(
            pdoc.context.register(
              pdoc.context.obj({
                Type: PDFName.of('Annot'),
                Subtype: PDFName.of('Text'),
                Rect: [r0.x, yb, r0.x + r0.w, yb + r0.h],
                C: colorArr(a.color),
                Name: PDFName.of('Comment'),
                Contents: PDFHexString.fromText(a.content || ' '),
              }),
            ),
          )
        } else if (a.kind === 'rect' || a.kind === 'ellipse') {
          const r = rects[0]
          arr.push(
            pdoc.context.register(
              pdoc.context.obj({
                Type: PDFName.of('Annot'),
                Subtype: PDFName.of(a.kind === 'rect' ? 'Square' : 'Circle'),
                Rect: [r.x, height - r.y - r.h, r.x + r.w, height - r.y],
                C: colorArr(a.color),
                Border: { S: PDFName.of('S'), W: 1.5 },
              }),
            ),
          )
        } else if (a.kind === 'line' || a.kind === 'ink') {
          const r = rects[0]
          const flip = (p: number[]) => [p[0], height - p[1]]
          const s0 = polys?.[0]
          if (a.kind === 'line' && s0 && s0.length >= 2) {
            arr.push(
              pdoc.context.register(
                pdoc.context.obj({
                  Type: PDFName.of('Annot'),
                  Subtype: PDFName.of('Line'),
                  Rect: [r.x, height - r.y - r.h, r.x + r.w, height - r.y],
                  L: [...flip(s0[0]), ...flip(s0[s0.length - 1])],
                  Head: PDFName.of('OpenA'),
                  Tail: PDFName.of('None'),
                  C: colorArr(a.color),
                  Border: { S: PDFName.of('S'), W: 2 },
                }),
              ),
            )
          } else if (a.kind === 'ink' && polys?.length) {
            arr.push(
              pdoc.context.register(
                pdoc.context.obj({
                  Type: PDFName.of('Annot'),
                  Subtype: PDFName.of('Ink'),
                  Rect: [r.x, height - r.y - r.h, r.x + r.w, height - r.y],
                  InkList: polys.map((s) => s.flatMap((p) => flip(p))),
                  C: colorArr(a.color),
                  Border: { S: PDFName.of('S'), W: 2 },
                }),
              ),
            )
          }
        } else if (a.kind === 'stamp') {
          // 图章：图片直接烙进页面内容流（embedPng/Jpg + drawImage），不是注解——
          // 其他阅读器打开就是页面上的一幅图，没有「注解层」可丢
          const r = rects[0]
          const payload = dataUrlToBytes(a.data ?? '')
          if (!payload || !payload.bytes.length) {
            stampAccounts.push('有一枚图章的图片数据读不出来，没写进文件')
          } else {
            try {
              const isPng = payload.mime === 'image/png'
              const embedded = isPng ? await pdoc.embedPng(payload.bytes) : await pdoc.embedJpg(payload.bytes)
              // 位置用未旋转包围盒（fromDisplayRect 已换算）；旋转页上图章按未旋转方向画，
              // 与屏幕方向可能差 90°/180°——这格账说出去，不让用户对着屏幕找不齐
              pg.drawImage(embedded, { x: r.x, y: height - r.y - r.h, width: r.w, height: r.h })
              if (rot !== 0) stampAccounts.push(`第 ${a.page} 页是旋转页：图章按未旋转方向画入，方向可能与屏幕差 ${rot}°`)
            } catch {
              stampAccounts.push('有一枚图章的图片编码不对（既不是有效 PNG 也不是 JPEG），没写进文件')
            }
          }
        } else if (a.kind === 'textbox') {
          // 文本框 → /FreeText 注解。两个刻意的选择：
          // 1. 不嵌字体：/DA 只写 "Helv <size> Tf"，字形由打开文件的阅读器自己配。
          //    嵌字体的代价是要带一份 CJK 字体（几 MB），换来的只是"在我们这儿画得准"；
          //    而不嵌的代价是别处可能换一种字体画（位置不变）。
          // 2. 用 PDFHexString 写 /Contents：UTF-16BE + BOM 是 PDF 对 Unicode 正文的标准写法，
          //    直接塞 PDFString 会被当 WinAnsi，中文落成乱码
          const r = rects[0]
          const fs = a.fs && a.fs > 0 ? a.fs : TEXTBOX_FS_DEFAULT
          let arr = pg.node.Annots()
          if (!arr) {
            arr = pdoc.context.obj([])
            pg.node.set(PDFName.of('Annots'), arr)
          }
          arr.push(
            pdoc.context.register(
              pdoc.context.obj({
                Type: PDFName.of('Annot'),
                Subtype: PDFName.of('FreeText'),
                Rect: [r.x, height - r.y - r.h, r.x + r.w, height - r.y],
                Contents: PDFHexString.fromText(a.content ?? ''),
                // 无边框无底色：只是往页面上加一段字，不该顺手画个框
                Border: { S: PDFName.of('S'), W: 0 },
                C: colorArr(a.color),
                DA: `/Helv ${fs} Tf ${colorArr(a.color).join(' ')} rg`,
              }),
            ),
          )
        }
      }
      // —— 表单值写回：只写用户点过名的字段（touched）——文件里的值 pdf.js 读不全的
      //（密码框、富文本、签名域）一个字节都不动。没有 AcroForm / 单字段失败都记账，不让整趟保存失败
      const accounts: string[] = [...stampAccounts, ...teAccounts]
      const touched = touchedFormRef.current
      if (touched.size) {
        try {
          const form = pdoc.getForm()
          const vals = formValuesRef.current
          const patch: Record<string, unknown> = {}
          for (const nm of touched) if (vals[nm] !== undefined) patch[nm] = vals[nm]
          for (const x of applyFormValues(form, patch)) accounts.push(`表单「${x.name}」没写进文件：${x.why}`)
          if (Object.keys(patch).length) {
            try {
              form.updateFieldAppearances()
            } catch {
              // 字段字体嵌不进（中文值遇上只认 WinAnsi 的内置字体是常态，验证腿实抓）：翻
              // NeedAppearances 开关，让打开文件的阅读器自己重画外观——值在文件里是准的
              form.acroForm.dict.set(PDFName.of('NeedAppearances'), PDFBool.True)
            }
          }
        } catch (e) {
          accounts.push(`表单值没写进文件：${e instanceof Error ? e.message : String(e)}`)
        }
      }
      saveNotesRef.current = accounts
      // updateFieldAppearances 必须关：调过 getForm() 之后 pdf-lib 的 save() 默认会给**所有**字段
      // 重画外观，字段值里有中文就抛 WinAnsi 编码错，连保存都过不去。外观由上面那段自己管：
      // ASCII 值当场画好，画不动的翻 NeedAppearances 交给阅读器
      const out = await pdoc.save({
        addDefaultPage: false,
        objectsPerTick: PDF_OBJECTS_PER_TICK,
        updateFieldAppearances: false,
      })
      await writeBytes(path, out)
      markDirty(tab.id, false)
      if (info) {
        setPdfInfo(info)
        setPdfDraft(info)
      }
  }
  const writeAnnosRef = useRef(writeAnnosTo)
  writeAnnosRef.current = writeAnnosTo

  const savePdfInfo = async () => {
    const path = tab.path
    if (!path || !doc || !infoDirty.length || infoSaving) return
    setInfoSaving(true)
    setStatus('正在写入文档属性…')
    try {
      const next = normalizePdfInfo(pdfDraft)
      await writeAnnosRef.current(path, next)
      setStatus('文档属性已写回')
      setTimeout(() => setStatus(''), 3000)
    } catch (e) {
      setStatus(failStatus(e, '文档属性写入失败'))
    } finally {
      setInfoSaving(false)
    }
  }

  // 「已保存」那句的收尾时钟（与表格头共用 lib/save-status.ts 那一份）
  const doneRef = useRef<ReturnType<typeof saveDoneTimer> | null>(null)
  if (!doneRef.current) doneRef.current = saveDoneTimer(setStatus)

  // v0.262：全选当前页的文字层。只选 pdf.js 铺出来的这一页，不跨页——
  // 跨页全选的 DOM Range 在逐页虚拟渲染下并不可靠，而且用户要的多半是「这一页的正文」。
  // 扫描件没有文字层（或还没铺好）时说清出路，不假装选中了 0 个字。
  const selectPageText = () => {
    const n = curPageRef.current
    const layer = pageEl(n)?.querySelector<HTMLElement>('.pdf-textlayer')
    if (!layer || !layer.textContent?.trim()) {
      setStatus('本页没有可选文字（扫描件可先用 OCR）')
      return
    }
    const range = document.createRange()
    range.selectNodeContents(layer)
    const sel = window.getSelection()
    if (!sel) return
    sel.removeAllRanges()
    sel.addRange(range)
    doneRef.current!.show([], `已选中第 ${n} 页文字`)
  }
  selectPageTextRef.current = selectPageText

  // —— 打印：逐页栅格化（144 DPI）→ 内存标注/图章/表单值画进位图（所见即所得）→
  // PrintToPdf 落盘一份打印版 PDF。逐张 canvas 立刻转 JPEG 释放位图，大文档才不至于攒爆内存 ——
  const doPrint = async () => {
    const d = docRef.current
    if (!d || printing) return
    const path = await pickSaveFile(`${baseName(tab.path ?? '') || 'document'}-打印版.pdf`, ['pdf'])
    if (!path) return
    setPrinting(true)
    setStatus('正在渲染页面用于打印…')
    const PRINT_SCALE = 2
    try {
      const overlay = document.createElement('div')
      overlay.className = 'pdf-print-overlay'
      const stampCache = new Map<string, HTMLImageElement>()
      const loadStamp = (src: string) =>
        stampCache.get(src) ??
        new Promise<HTMLImageElement>((res, rej) => {
          const im = new Image()
          im.onload = () => res(im)
          im.onerror = () => rej(new Error('图章图片解码不出来'))
          im.src = src
        }).then((im) => {
          stampCache.set(src, im)
          return im
        })
      let sizeMismatch = 0
      for (let n = 1; n <= d.numPages; n++) {
        const p = await d.getPage(n)
        // 显示方向（含 /Rotate）：打印出的就是屏幕上看到的方向
        const vp1 = p.getViewport({ scale: 1 })
        const vp = p.getViewport({ scale: PRINT_SCALE })
        if (n === 1) {
          // 纸张按首页定（一次打印作业只有一份 @page）：后面页尺寸不同的记一笔账
          if (Math.abs(vp1.width - sizes[1].w) > 0.5 || Math.abs(vp1.height - sizes[1].h) > 0.5) sizeMismatch++
        } else if (Math.abs(vp1.width - sizes[1].w) > 0.5 || Math.abs(vp1.height - sizes[1].h) > 0.5) {
          sizeMismatch++
        }
        const cv = document.createElement('canvas')
        cv.width = Math.floor(vp.width)
        cv.height = Math.floor(vp.height)
        const ctx = cv.getContext('2d')!
        ctx.fillStyle = '#fff'
        ctx.fillRect(0, 0, cv.width, cv.height)
        await p.render({ canvasContext: ctx, viewport: vp }).promise
        // 内存标注画进位图：屏幕坐标 × PRINT_SCALE，就是打印版上的位置
        const k = PRINT_SCALE
        for (const a of annosRef.current) {
          if (a.page !== n) continue
          ctx.save()
          if (a.kind === 'highlight') {
            ctx.globalAlpha = 0.35
            ctx.fillStyle = a.color
            for (const r of a.rects) ctx.fillRect(r.x * k, r.y * k, r.w * k, r.h * k)
          } else if (a.kind === 'note') {
            ctx.globalAlpha = 0.9
            ctx.fillStyle = a.color
            const r = a.rects[0]
            ctx.fillRect(r.x * k, r.y * k, r.w * k, r.h * k)
          } else if (isShape(a)) {
            ctx.strokeStyle = a.color
            ctx.lineWidth = 2 * k
            ctx.lineJoin = 'round'
            ctx.lineCap = 'round'
            if (a.kind === 'rect') {
              const r = a.rects[0]
              ctx.strokeRect(r.x * k, r.y * k, r.w * k, r.h * k)
            } else if (a.kind === 'ellipse') {
              const r = a.rects[0]
              ctx.beginPath()
              ctx.ellipse((r.x + r.w / 2) * k, (r.y + r.h / 2) * k, (r.w / 2) * k, (r.h / 2) * k, 0, 0, Math.PI * 2)
              ctx.stroke()
            } else {
              for (const s of a.polys ?? []) {
                if (s.length < 2) continue
                ctx.beginPath()
                ctx.moveTo(s[0][0] * k, s[0][1] * k)
                for (const [x, y] of s.slice(1)) ctx.lineTo(x * k, y * k)
                ctx.stroke()
              }
            }
          } else if (a.kind === 'stamp' && a.data) {
            try {
              const im = await loadStamp(a.data)
              const r = a.rects[0]
              ctx.drawImage(im, r.x * k, r.y * k, r.w * k, r.h * k)
            } catch {
              // 解不出来的图章跳过：少一枚章不能让整趟打印失败
            }
          }
          ctx.restore()
        }
        // 表单值画进位图：只画用户改过/文件里有的值；签名域只有虚线框
        ctx.textBaseline = 'middle'
        for (const w of formWidgetsRef.current) {
          if (w.page !== n) continue
          const r = w.rect
          ctx.save()
          if (w.type === 'text') {
            const v = formValuesRef.current[w.name]
            if (typeof v === 'string' && v) {
              ctx.fillStyle = '#111'
              ctx.font = `${Math.min(11, r.h * 0.62) * k}px "Segoe UI", sans-serif`
              const lines = w.multiline ? v.split(/\r?\n/) : [v]
              const lh = Math.min(11, r.h * 0.62) * k * 1.25
              lines.forEach((ln, i) => {
                const y = r.y * k + r.h * k * 0.5 + (i - (lines.length - 1) / 2) * lh
                if (y > 0 && y < cv.height) ctx.fillText(ln, r.x * k + 2, y, Math.max(r.w * k - 4, 1))
              })
            }
          } else if (w.type === 'checkbox' || w.type === 'radio') {
            if (formValuesRef.current[w.name] === true || (w.type === 'radio' && formValuesRef.current[w.name] === w.onValue)) {
              ctx.fillStyle = '#111'
              ctx.font = `${Math.min(r.h * k * 0.8, 16)}px sans-serif`
              ctx.textAlign = 'center'
              ctx.fillText('✓', (r.x + r.w / 2) * k, (r.y + r.h / 2) * k)
              ctx.textAlign = 'start'
            }
          } else if (w.type === 'dropdown' || w.type === 'list') {
            const v = formValuesRef.current[w.name]
            const vs = Array.isArray(v) ? v : typeof v === 'string' && v ? [v] : []
            if (vs.length) {
              const labels = vs.map((val) => w.options?.find((o) => o.v === val)?.label ?? val)
              ctx.fillStyle = '#111'
              ctx.font = `${Math.min(11, r.h * 0.62) * k}px "Segoe UI", sans-serif`
              ctx.fillText(labels.join('; '), r.x * k + 2, (r.y + r.h / 2) * k, Math.max(r.w * k - 4, 1))
            }
          }
          ctx.restore()
        }
        // 位图立刻转 JPEG 进 <img>，canvas 释放——300 页 A4@2x 的位图全留着要两三个 GB
        const img = document.createElement('img')
        img.src = cv.toDataURL('image/jpeg', 0.92)
        // 页间分页由页盒自己声明，A4 一页一张
        const box = document.createElement('div')
        box.className = 'pdf-print-page'
        box.style.width = `${vp1.width}pt`
        box.style.height = `${vp1.height}pt`
        img.style.width = '100%'
        img.style.height = '100%'
        box.appendChild(img)
        overlay.appendChild(box)
        cv.width = 0
        if (n % 10 === 0) setStatus(`正在渲染第 ${n}/${d.numPages} 页…`)
      }
      await exportPdfWithOverlay(path, overlay, {
        pageSizeInches: [sizes[1].w / 72, sizes[1].h / 72],
        marginsSides: [0, 0, 0, 0],
      })
      setStatus(
        sizeMismatch
          ? `打印版已导出：${baseName(path)}（注意：${sizeMismatch} 页尺寸与首页不同，被缩放到了首页那张纸上）`
          : `打印版已导出：${baseName(path)}，可直接用打印机打印这份文件`,
      )
    } catch (e) {
      setStatus(failStatus(e, '打印失败'))
    } finally {
      setPrinting(false)
    }
  }

  // 三句话挂在 saver 这一层，不挂进 writeAnnosTo：工具条的页面操作（pageOp）自己有「旋转…」那一句，
  // 装进共用的函数里就成了两头发话
  useEffect(() => {
    if (!tab.path) return
    const path = tab.path
    const done = doneRef.current!
    return registerSaver(tab.id, async () => {
      // 实测（v0.70 release）：12/300/2300 页三档的全程是 11 / 143~161 / 1071~1161ms，
      // 而这一路页内 longtask 观测器一条都没收到（门槛 50ms）⇒ 那 1.1 秒不是把一个长同步块摊在主线程上，
      // 门到点真说得出口：大件那句有 ~940ms 可看，前两档由同一枚门拦着不闪
      done.cancel()
      const busy = saveBusyTimer(setStatus)
      busy.arm()
      try {
        await writeAnnosRef.current(path)
        busy.cancel()
        // 账本（图章/表单写回的没做成项）随「已保存」那句一起说
        done.show(saveNotesRef.current)
      } catch (e) {
        // 失败那句必须顶掉「正在保存…」：这一趟已经停了，留着就是界面在说没在做的事。
        // 这一路原本连这句都没有——writeAnnosTo 不 catch，而 registry 的在途锁把抛错咽了下去
        busy.cancel()
        setStatus(failStatus(e, '保存失败'))
      }
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab.id, tab.path])

  // —— 页面级操作：先把内存标注写进文件（页序一变旧坐标就失去意义），改完重载，标注由 /Annots 重新导入 ——
  const pageOp = async (
    label: string,
    run: (path: string, pages: number[]) => Promise<string>,
    explicitPages?: number[],
    keepPage?: number,
  ) => {
    const path = tab.path
    if (!path || !doc || pageBusy) return
    const pages = [...pageSel]
      .filter((n) => n >= 1 && n <= doc.numPages)
      .sort((a, b) => a - b)
    const targets = explicitPages?.length
      ? explicitPages
      : pages.length
        ? pages
        : [Math.min(curPage, doc.numPages)]
    setPageBusy(true)
    setStatus(`${label}…`)
    try {
      await writeAnnosRef.current(path)
      keepPageRef.current = keepPage ?? curPage
      const msg = await run(path, targets)
      setPageSel(new Set())
      reloadDoc()
      setStatus(msg)
      setTimeout(() => setStatus(''), 3000)
    } catch (e) {
      // 失败的那一句不定时清除：三秒后抹掉就等于让用户读不完，也悬停不到原话
      setStatus(failStatus(e, `${label}失败`))
    } finally {
      setPageBusy(false)
    }
  }

  const reloadDoc = () => {
    setPop(null)
    setSelAnno(null)
    setNoteOpen('')
    setDrawTool(null)
    setReloadKey((k) => k + 1)
  }

  // 交出一个密码。空串不当密码用（喂进去只换来一次重新提问，白耗一轮）
  const submitPwd = (v?: string) => {
    const up = pwdUpdateRef.current
    if (!up || !pwdAsk || pwdBusy) return
    const val = v ?? pwdInput
    if (!val) return
    setPwdBusy(true)
    up(val)
  }

  // 取消：先记下这件事（错误串分不出用户取消与没给密码），再把闸门按下去
  const cancelPwd = () => {
    const up = pwdUpdateRef.current
    pwdCancelledRef.current = true
    pwdUpdateRef.current = null
    setPwdAsk(null)
    setPwdInput('')
    setStatus(pwdCancelledText())
    up?.(new Error('用户取消了密码输入'))
  }

  const opRotate = (delta: number) =>
    pageOp('旋转', async (path, pages) => {
      await rotatePagesInPlace(path, pages, delta)
      return `已旋转 ${pages.length} 页 ${delta > 0 ? '顺时针' : '逆时针'} 90°`
    })

  const opRemove = () =>
    pageOp('删除页面', async (path, pages) => {
      const left = await removePagesInPlace(path, pages)
      return `已删除 ${pages.length} 页，剩 ${left} 页`
    })

  // v0.196：插入空白页 / 复制选中页，都落在「选中页整体之后」；未选中时对当前页生效
  const opInsertBlank = () =>
    pageOp('插入空白页', async (path, pages) => {
      const total = await insertBlankPagesInPlace(path, pages, 1)
      return `已插入 1 页空白页，共 ${total} 页（尺寸取第 1 页）`
    })

  const opDuplicate = () =>
    pageOp('复制选中页', async (path, pages) => {
      const { total, copied } = await duplicatePagesInPlace(path, pages)
      return copied ? `已复制 ${copied} 页，共 ${total} 页` : '没有可复制的页'
    })

  // v0.189：页序重排。选中页整体平移一格，边界上不动；未选中时对当前页生效
  const opMove = (delta: number) =>
    pageOp(delta < 0 ? '上移页面' : '下移页面', async (path, pages) => {
      const { moved } = await movePagesInPlace(path, pages, delta)
      return moved
        ? `已${delta < 0 ? '上移' : '下移'} ${moved} 页（相邻选中页整体平移）`
        : '已在边界，页序未变'
    })

  // v0.285：缩略图拖到目标位置（0-based 页下标）。单页重排仍走已经验过页树搬运的
  // movePagesInPlace：delta = to - from，等价于把这一页逐格挪到目标位；落点页在重载后
  // 保持可见，而不是仍停在原来的页号（内容和页号已经错位）。
  // pageOp 的 explicitPages 让「选中了多页但只拖其中一页」时只搬被拖的那一页。
  const opMoveTo = (from: number, to: number) => {
    const total = doc?.numPages ?? 0
    if (pageBusy || from === to || from < 0 || to < 0 || from >= total || to >= total) return
    void pageOp(
      '拖动排序页面',
      async (path, pages) => {
        const { moved } = await movePagesInPlace(path, pages, to - from)
        return moved ? `已把第 ${from + 1} 页拖到第 ${to + 1} 位` : '页序未变'
      },
      [from + 1],
      to + 1,
    )
  }
  movePageToRef.current = opMoveTo

  const opExtract = async () => {
    if (!tab.path) return
    const stem = baseName(tab.path).replace(/\.pdf$/i, '')
    const out = await pickSaveFile(`${stem}-提取.pdf`, ['pdf'])
    if (!out) return
    await pageOp('提取页面', async (path, pages) => {
      const n = await extractPages(path, out, pages)
      return `已提取 ${n} 页到 ${baseName(out)}`
    })
  }

  const opMerge = async () => {
    if (!tab.path) return
    const files = await pickPdfFiles(true)
    if (!files.length) return
    await pageOp('合并 PDF', async (path) => {
      const total = await mergePdfs(path, files)
      return `已合并 ${files.length} 个文件，共 ${total} 页`
    })
  }

  const opSplit = async () => {
    if (!tab.path) return
    const dir = await pickDirectory()
    if (!dir) return
    await pageOp('拆分页面', async (path) => {
      const names = await splitPdf(path, dir)
      return `已拆成 ${names.length} 个单页文件（${baseName(path).replace(/\.pdf$/i, '')}-001.pdf 起）`
    })
  }

  const togglePage = useCallback((n: number) => {
    setPageSel((s) => {
      const next = new Set(s)
      if (next.has(n)) next.delete(n)
      else next.add(n)
      return next
    })
  }, [])

  // "1-3,5" 这类表达式一次性换成勾选集合；全空即清空选择
  const applySpec = () => {
    const pages = parsePageSpec(pageSpec, doc?.numPages ?? 0)
    setPageSel(new Set(pages ?? []))
    if (!pages && pageSpec.trim()) setStatus('页码写法无效，例：1-3,5')
  }

  const selA = selAnno ? (annos.find((a) => a.id === selAnno) ?? null) : null

  if (import.meta.env.DEV) {
    const w = window as unknown as Record<string, unknown>
    w.__oofPdf = {
      page: () => curPage,
      scale: () => scale,
      numPages: () => doc?.numPages ?? 0,
      scrollEl: () => scrollRef.current,
      matchCount: () => matches.length,
      activeIdx: () => activeIdx,
      matchPages: () => matches.map((m) => m.page),
      renderedPages: () => [...slots.current.keys()].sort((a, b) => a - b),
      // 搜索扫过几页的文本：真机腿判"扫完全程"的唯一硬判据（与 renderedPages 同一类缓存观测量）
      textPages: () => pageTexts.current.size,
      perf: () => ({ ...renderStats.current, cached: [...bmpCache.current.keys()] }),
      rangeMode: () => rangeModeRef.current,
      // 写回闸门那一句的取反：真机腿判「这一按该不该被拒」就吃这一枚（null doc 也算不许写）
      annosWritable: () => docRef.current !== null && annosReadRef.current === docRef.current,
      // 注入用（只有这一枚钩子是给腿而不是给界面的）：真机腿要造「读到第 N 页就失败、下一趟又能读全」
      // 这一档——那需要碰这一份 doc 本身，而它在产品里没有任何别的出口。拿到它之后腿改它的 getPage，
      // 于是失败可以只持续一趟，从而量到「重试真的开得了门」那一格（release 上没有这一档，只能由 dev 量）
      docProxy: () => doc,
      annos: () =>
        annos.map((a) => ({
          kind: a.kind,
          page: a.page,
          color: a.color,
          rects: a.rects.length,
          polys: a.polys?.map((s) => s.length),
          box: a.polys ? a.rects[0] : undefined,
          content: (a.content ?? a.text ?? '').slice(0, 60),
        })),
      shapes: () => annos.filter(isShape).map((a) => ({ kind: a.kind, page: a.page, color: a.color, box: a.rects[0] })),
      // 冒烟用：这一页的图元与文字（表格打印保真要核"图真的进去了、藏起来的值真的没进去"）
      // 图片对象要等解码完才量得到尺寸，所以拿到 objectId 后再等它落地
      pageProbe: async (n: number) => {
        const p = await doc?.getPage(n)
        if (!p) return null
        const [ops, txt] = await Promise.all([p.getOperatorList(), p.getTextContent()])
        let imageOps = 0
        const names = new Set<string>()
        for (let i = 0; i < ops.argsArray.length; i++) {
          const a = ops.argsArray[i] as unknown[]
          if (typeof a?.[0] === 'string' && a[0].startsWith('img_')) {
            imageOps++
            names.add(a[0])
          }
        }
        const holder = p as unknown as { objs?: { get?: (k: string) => unknown } }
        const images: { name: string; w: number; h: number }[] = []
        for (const name of names) {
          let box: { width?: number; height?: number } | undefined
          for (let i = 0; i < 12; i++) {
            // pdf.js 的 objs.get 对还没解码完的对象是直接抛异常的，不是返回 undefined
            try {
              box = holder.objs?.get?.(name) as { width?: number; height?: number } | undefined
            } catch {
              box = undefined
            }
            if (box?.width) break
            await new Promise((r) => setTimeout(r, 150))
          }
          images.push({ name, w: box?.width ?? 0, h: box?.height ?? 0 })
        }
        return {
          imageOps,
          uniqueImages: names.size,
          images,
          text: txt.items.map((t) => ('str' in t ? t.str : '')).join(' '),
        }
      },
      // 冒烟用：标注的显示空间几何原值（验证旋转/删页后几何是否跟着走对）
      geo: () => annos.map((a) => ({ kind: a.kind, page: a.page, r: a.rects[0], polys: a.polys })),
      drawTool: () => drawTool,
      draftPolys: () => draft?.polys.map((s) => s.length),
      pop: () => (pop ? { mode: pop.mode, page: pop.page, rects: pop.rects.length } : null),
      tool: () => tool,
      sel: () =>
        selA
          ? { id: selA.id, kind: selA.kind, color: selA.color, page: selA.page, x: +selA.rects[0].x.toFixed(1), y: +selA.rects[0].y.toFixed(1) }
          : null,
      sideInfo: () => ({
        open: sideOpen,
        tab: sideTab,
        outline: outline.length,
        outlinePages: outline.map((o) => o.page),
        thumbs: [...thumbSlots.current.keys()].sort((a, b) => a - b),
      }),
    }
    // 冒烟钩子：页面操作绕过对话框直接给路径/页号
    w.__oofPdfPages = {
      sel: () => [...pageSel].sort((a, b) => a - b),
      setSel: (xs: number[]) => setPageSel(new Set(xs)),
      rotate: (pages: number[], delta: number) => rotatePagesInPlace(tab.path!, pages, delta),
      move: (pages: number[], delta: number) => movePagesInPlace(tab.path!, pages, delta),
      remove: (pages: number[]) => removePagesInPlace(tab.path!, pages),
      extract: (out: string, pages: number[]) => extractPages(tab.path!, out, pages),
      merge: (files: string[]) => mergePdfs(tab.path!, files),
      split: (dir: string) => splitPdf(tab.path!, dir),
      reload: () => reloadDoc(),
      saveAnnos: () => writeAnnosRef.current(tab.path!),
      runOp: (pages: number[], kind: 'rotate' | 'remove') => {
        setPageSel(new Set(pages))
        return kind === 'rotate' ? opRotate(90) : opRemove()
      },
    }
    // 冒烟钩子：加密 PDF 的密码闸门。feed 直接交密码（绕开 React 状态时序），dom 读真渲染那几行
    w.__oofPdfPwd = {
      path: () => tab.path ?? '',
      ask: () => pwdAsk,
      busy: () => pwdBusy,
      cancelled: () => pwdCancelledRef.current,
      rangeMode: () => rangeModeRef.current,
      status: () => status,
      numPages: () => doc?.numPages ?? 0,
      feed: (s: string) => submitPwd(s),
      cancel: () => cancelPwd(),
      dom: () => {
        const card = document.querySelector('.pdf-pwd-card')
        if (!card) return null
        const ok = card.querySelector<HTMLButtonElement>('.pdf-pwd-ok')
        const cancel = card.querySelector<HTMLButtonElement>('.pdf-pwd-cancel')
        return {
          ask: card.querySelector('.pdf-pwd-ask')?.textContent ?? '',
          note: card.querySelector('.pdf-pwd-note')?.textContent ?? '',
          type: (card.querySelector('.pdf-pwd-input') as HTMLInputElement | null)?.type ?? '',
          okDisabled: ok?.disabled ?? null,
          cancelDisabled: cancel?.disabled ?? null,
        }
      },
    }
  }

  // 形状标注 → SVG 元素（坐标 ×scale，与 rects 同一 PDF pt 左上原点约定）
  const shapeNode = (a: PdfAnno) => {
    const S = scale
    const box = a.rects[0]
    const linePts = a.polys?.[0]
    const common = { stroke: a.color, fill: 'none', strokeWidth: 2, strokeLinecap: 'round' as const }
    const el =
      a.kind === 'rect' ? (
        <rect x={box.x * S} y={box.y * S} width={box.w * S} height={box.h * S} {...common} />
      ) : a.kind === 'ellipse' ? (
        <ellipse
          cx={(box.x + box.w / 2) * S}
          cy={(box.y + box.h / 2) * S}
          rx={(box.w / 2) * S}
          ry={(box.h / 2) * S}
          {...common}
        />
      ) : (
        <>
          {(a.polys ?? []).map((s, i) =>
            a.kind === 'line' && s.length >= 2 ? (
              <line key={i} x1={s[0][0] * S} y1={s[0][1] * S} x2={s[s.length - 1][0] * S} y2={s[s.length - 1][1] * S} {...common} />
            ) : (
              <polyline key={i} points={s.map((p) => `${p[0] * S},${p[1] * S}`).join(' ')} {...common} />
            ),
          )}
          {a.kind === 'line' && linePts && linePts.length >= 2 && (() => {
            const s = linePts
            const [x, y] = s[s.length - 1].map((v) => v * S)
            const [px, py] = s[s.length - 2].map((v) => v * S)
            const ang = Math.atan2(y - py, x - px)
            const L = 9
            return (
              <polygon
                points={`${x},${y} ${x - L * Math.cos(ang - 0.45)},${y - L * Math.sin(ang - 0.45)} ${x - L * Math.cos(ang + 0.45)},${y - L * Math.sin(ang + 0.45)}`}
                fill={a.color}
              />
            )
          })()}
        </>
      )
    return (
      <g key={a.id} data-anno={a.id} onPointerDown={(e) => startAnnoDrag(e, a.id)} onClick={(e) => e.stopPropagation()}>
        <g stroke="transparent" strokeWidth={14} fill="none">
          {el}
        </g>
        {el}
        {selAnno === a.id && (
          <rect
            className="pdf-anno-selbox"
            x={(box.x - 3) * S}
            y={(box.y - 3) * S}
            width={(box.w + 6) * S}
            height={(box.h + 6) * S}
          />
        )}
      </g>
    )
  }

  // 无障碍（v0.239）：图标按钮没有可读名，用 title 作 aria-label；切换态用 aria-pressed / aria-disabled 播报。
  const canUndoAnno = annoHist.canUndo()
  const canRedoAnno = annoHist.canRedo()
  const btn = (label: string, onClick: () => void, disabled = false, title?: string) => (
    <button key={label + title} type="button" className="tb-btn"
      onClick={onClick} disabled={disabled} title={title}
      aria-label={title || label} aria-disabled={disabled}>
      {label}
    </button>
  )

  // v0.184：跳页统一在这里钳制（与 Writer 打印预览共用 clampPage 单一事实源）。
  // 此前工具条里散着 Math.max / Math.min / 「越界就不跳」三种口径，首页/末页更没有入口
  const gotoPage = useCallback((n: number) => {
    const el = scrollRef.current?.querySelector<HTMLElement>(
      `[data-page="${clampPdfPage(n, docRef.current?.numPages ?? 1)}"]`,
    )
    el?.scrollIntoView({ block: 'start' })
  }, [])

  // v0.325：页码框提交。先认 PageLabels（iv / A-1），再认物理页号与 p.4；
  // 认不出就恢复当前页并说明，不把无效输入静默吞掉。
  const commitPageInput = useCallback(() => {
    const d = docRef.current
    if (!d) {
      setPageInput(String(curPage))
      return
    }
    const page = pdfPageFromInput(pageLabels, pageInput, d.numPages)
    if (page === null) {
      setStatus('页码或页标签无效')
      setPageInput(String(curPage))
      return
    }
    const target = clampPdfPage(page, d.numPages)
    setPageInput(String(target))
    gotoPage(target)
  }, [curPage, gotoPage, pageInput, pageLabels])

  // v0.309：链接热区。URL 已在读侧过白名单，这里不再二次解释；内部目标直接跳页。
  const openPdfLink = async (l: PdfLink) => {
    if (l.url) {
      try {
        await openUrl(l.url)
      } catch (e) {
        setStatus(failStatus(e, '打开链接失败'))
      }
      return
    }
    if (l.targetPage) gotoPage(l.targetPage)
  }

  // v0.185：自动缩放两档，与 Impress 共用 view-zoom 的 fitZoom。页面尺寸取
  // scale=1 的 viewport（**未缩放**的原始尺寸），容器扣掉内边距后交给纯函数；
  // fitZoom 给连续比例，这里只按 PDF 自己的 [0.5,3] 夹一次，不代档位制 UI 做决定
  const fitTo = async (mode: FitMode) => {
    const d = docRef.current
    const host = scrollRef.current
    if (!d || !host) return
    const p = await d.getPage(curPageRef.current)
    const vp = p.getViewport({ scale: 1 })
    const z = fitZoom(vp.width, vp.height, host.clientWidth, host.clientHeight, mode)
    setScale(Math.min(SCALE_MAX, Math.max(SCALE_MIN, z)))
  }

  const est = sizes[1] ?? DEFAULT_PAGE_SIZE
  const numPages = doc?.numPages ?? 0
  // v0.280：只建当前打开的那一栏；行元素只在页数/尺寸/选中集变化时重建。
  // curPage 只由上面的 effect 改两枚 active class，滚动换页不再重造 2300 行。
  // 建行时读 curPageRef，行重建后仍能直接带出当前页高亮。
  const thumbRows = useMemo(() => {
    if (!sideOpen || sideTab !== 'thumbs') return []
    return Array.from({ length: numPages }, (_, i) => i + 1).map((n) => {
      const sz = sizes[n] ?? est
      return (
        <div
          key={n}
          data-thumb={n}
          draggable={numPages > 1}
          title={numPages < 2 ? undefined : '拖动调整页序（单页）；多选整体平移请用「页面」栏 ↑/↓'}
          className={`pdf-thumb${n === curPageRef.current ? ' active' : ''}`}
          style={{ height: Math.floor((THUMB_W * sz.h) / sz.w) }}
          onDragStart={(e) => {
            if (pageBusyRef.current || numPages < 2) {
              e.preventDefault()
              return
            }
            pageDragFromRef.current = n - 1
            e.dataTransfer.effectAllowed = 'move'
            e.dataTransfer.setData('text/plain', String(n - 1))
          }}
          onDragOver={(e) => {
            if (pageDragFromRef.current === null) return
            e.preventDefault()
            e.dataTransfer.dropEffect = 'move'
            const prev = pageDropElRef.current
            if (prev && prev !== e.currentTarget) prev.classList.remove('pdf-thumb-drop')
            pageDropElRef.current = e.currentTarget
            e.currentTarget.classList.add('pdf-thumb-drop')
          }}
          onDrop={(e) => {
            const from = pageDragFromRef.current
            pageDragFromRef.current = null
            pageDropElRef.current?.classList.remove('pdf-thumb-drop')
            pageDropElRef.current = null
            if (from === null) return
            e.preventDefault()
            // drop 后 WebView 可能补发 click；窗口内的 click 不切页，免得落点被抢成当前页
            suppressPageClickUntilRef.current = performance.now() + 300
            movePageToRef.current(from, n - 1)
          }}
          onDragEnd={() => {
            pageDragFromRef.current = null
            pageDropElRef.current?.classList.remove('pdf-thumb-drop')
            pageDropElRef.current = null
          }}
          onClick={() => {
            if (performance.now() < suppressPageClickUntilRef.current) return
            gotoPage(n)
          }}
          onContextMenu={(e) => {
            e.preventDefault()
            e.stopPropagation()
            setCtxMenu(null)
            setThumbMenu({ x: e.clientX, y: e.clientY, page: n })
          }}
        >
          <canvas />
          <span className="pdf-thumb-no">{n}</span>
        </div>
      )
    })
  }, [sideOpen, sideTab, numPages, sizes, est, gotoPage])
  const pageRows = useMemo(() => {
    if (!sideOpen || sideTab !== 'pages') return []
    return Array.from({ length: numPages }, (_, i) => i + 1).map((n) => {
      const sz = sizes[n] ?? est
      const label = pdfPageLabelBadge(pageLabels, n)
      return (
        <div
          key={n}
          data-page-row={n}
          className={`pdf-page-row${n === curPageRef.current ? ' active' : ''}${pageSel.has(n) ? ' sel' : ''}`}
          onClick={() => togglePage(n)}
        >
          <input type="checkbox" checked={pageSel.has(n)} readOnly />
          <button
            className="pdf-page-jump"
            title="滚到此页"
            onClick={(e) => {
              e.stopPropagation()
              gotoPage(n)
            }}
          >
            第 {n} 页
          </button>
          {label && (
            <span className="pdf-page-label" title={`PDF 页标签：${label}`}>
              {label}
            </span>
          )}
          <span className="pdf-page-dim">
            {Math.round(sz.w)}×{Math.round(sz.h)}
          </span>
        </div>
      )
    })
  }, [sideOpen, sideTab, numPages, sizes, est, pageSel, pageLabels, gotoPage, togglePage])
  const nav = pageNav(curPage, numPages)
  const curPageLabel = pdfPageLabelBadge(pageLabels, curPage)
  // 闸门此刻关着（这一份 doc 还没整片读完）⇒ 写回会被拒，而侧栏要给用户一枚能办事的把手而不是让他猜。
  // 吃的是**状态** annosRead 而不是那枚渲染期镜像：这里要的是「界面此刻承不承认已读全」
  const annosPending = doc !== null && annosRead !== doc
  // v0.283：500 条截断的两种「不全」——总数还没数，或已经数出比已列更多。
  // 替换范围必须跟着这两档说实话，不能把「已列 500 条」写成「全部」。
  const cappedUnknown = findStatus.capped && findStatus.totalHits === undefined
  const replaceOnlyListed = cappedUnknown || (findStatus.totalHits ?? 0) > matches.length

  // v0.262：右键菜单执行口。菜单只列视图/文字动作，写盘类（旋转/删除/合并）留在侧栏。
  // 选中的文字在打开菜单那一刻已快照进 ctxMenu.text，按钮抢焦点也不影响复制。
  const copyCtxText = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text)
      doneRef.current!.show([], '已复制选中文字')
    } catch (err) {
      setStatus(failStatus(err, '复制失败'))
    }
  }
  const runCtx = (id: string, menu: { text: string }) => {
    switch (id) {
      case 'copy': void copyCtxText(menu.text); break
      case 'selectAllText': selectPageText(); break
      case 'zoomIn': zoomIn(); break
      case 'zoomOut': zoomOut(); break
      case 'actualSize': setScale(1); break
      case 'fitWidth': void fitTo('width'); break
      case 'fitPage': void fitTo('page'); break
      case 'prevPage': gotoPage(nav.prev); break
      case 'nextPage': gotoPage(nav.next); break
      case 'print': void doPrint(); break
    }
  }

  // v0.288：缩略图右键的显式页操作。每条都只针对右键落下的那一页，
  // 不用 pageSel 定目标，避免「侧栏里还选着 3 页」时误把整组搬走；
  // pageOp 成功后仍按它自己的口径清空选择并重载。
  const runThumbPageCtx = (id: string, page: number) => {
    const total = docRef.current?.numPages ?? 0
    if (!tab.path || page < 1 || page > total) return
    if (id === 'gotoPage') {
      gotoPage(page)
      return
    }
    if (pageBusyRef.current) return
    if (id === 'duplicatePage') {
      void pageOp(
        '复制此页',
        async (path, pages) => {
          const { total: after, copied } = await duplicatePagesInPlace(path, pages)
          return copied ? `已复制第 ${page} 页，共 ${after} 页` : '没有可复制的页'
        },
        [page],
        page,
      )
      return
    }
    if (id === 'insertBlankAfter') {
      void pageOp(
        '插入空白页',
        async (path, pages) => {
          const after = await insertBlankPagesInPlace(path, pages, 1)
          return `已在此页后插入 1 页空白页，共 ${after} 页`
        },
        [page],
        page,
      )
      return
    }
    if (id === 'rotateLeftPage' || id === 'rotateRightPage') {
      const delta = id === 'rotateLeftPage' ? -90 : 90
      void pageOp(
        '旋转此页',
        async (path, pages) => {
          await rotatePagesInPlace(path, pages, delta)
          return `已旋转第 ${page} 页 ${delta > 0 ? '顺时针' : '逆时针'} 90°`
        },
        [page],
        page,
      )
    }
  }

  return (
    <div className="editor-pane">
      <div className="editor-toolbar">
        <span className="editor-status" role="status" aria-live="polite" aria-atomic="true"
          title={statusTip(status)}>
          {statusText(status)}
        </span>
        <span className="editor-hint">PDF · 选文字加高亮/便签（Ctrl+S 存回文件，表单值与图章一并写回） · ✎ 标注：拖移/方向键微调（Shift 十倍）/Ctrl+D 再制/改色/删除，▭◯↗✏ 拖拽绘制，🖼 图章点击落章 · 🖨 打印 · PageUp/PageDown 翻页 · Home/End 首末 · Ctrl+滚轮 / Ctrl+＋－0 缩放 · Ctrl+A 全选本页文字 · Ctrl+F 搜索 · ☰ 侧栏</span>
      </div>
      <div className="pdf-toolbar">
        {btn('⏮', () => gotoPage(nav.first), !doc || !nav.canPrev, '首页（第 1 页）')}
        {btn('◀', () => gotoPage(nav.prev), !nav.canPrev, '上一页')}
        <span className="pdf-pageinfo">
          <input
            className="tb-input pdf-page-input"
            type="text"
            inputMode="text"
            spellCheck={false}
            aria-label="页码或页标签"
            title="输入物理页码或 PDF 页标签（如 4、iv、A-1 / p.4），回车或失焦跳转"
            placeholder={pageLabels?.length ? '页码/标签' : '页码'}
            value={pageInput}
            onFocus={(e) => e.currentTarget.select()}
            onChange={(e) => setPageInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault()
                commitPageInput()
              } else if (e.key === 'Escape') {
                setPageInput(String(curPage))
              }
            }}
            onBlur={commitPageInput}
          />
          / {numPages || '-'}
          {curPageLabel && (
            <span className="pdf-page-label" title={`PDF 页标签：${curPageLabel}`}>
              {curPageLabel}
            </span>
          )}
        </span>
        {btn('▶', () => gotoPage(nav.next), !nav.canNext, '下一页')}
        {btn('⏭', () => gotoPage(nav.last), !doc || !nav.canNext, `末页（第 ${nav.last} 页）`)}
        {/* 没打开成功（含刚取消密码）时唯一的出路入口：按同一轮路径重来一遍 */}
        {!doc && tab.path && btn('↻', () => reloadDoc(), false, '重新打开这份 PDF（设了密码的会再问一次）')}
        <span className="tb-sep" />
        {btn('－', zoomOut, scale <= SCALE_MIN + 0.001, '缩小（Ctrl+－）')}
        <span className="pdf-zoom">{Math.round(scale * 100)}%</span>
        {btn('＋', zoomIn, scale >= SCALE_MAX - 0.001, '放大（Ctrl+＋）')}
        {btn('100%', () => setScale(1), Math.abs(scale - 1) < 0.001, '实际大小（Ctrl+0）')}
        {btn('↔', () => void fitTo('width'), !doc, '适合页宽：按当前页宽铺满窗口')}
        {btn('⤢', () => void fitTo('page'), !doc, '适合整页：当前页连高一起装下')}
        <span className="tb-sep" />
        <span className="pdf-tools">
          <button
            className={`pdf-tool${tool === 'text' ? ' on' : ''}`}
            title="文字选择工具"
            onClick={() => {
              setTool('text')
              setDrawTool(null)
              setSelAnno(null)
            }}
          >
            T
          </button>
          <button
            className={`pdf-tool${tool === 'anno' ? ' on' : ''}`}
            title="标注编辑工具（点选/拖移/改色/删除）"
            onClick={() => {
              setTool('anno')
              setDrawTool(null)
            }}
          >
            ✎
          </button>
          <button
            className={`pdf-tool${tool === 'textedit' ? ' on' : ''}`}
            title="原地改字：点原文输入新文字，保存时烧进文件（不可撤销，动手前请备份）"
            onClick={() => {
              setTool(tool === 'textedit' ? 'text' : 'textedit')
              setDrawTool(null)
              setSelAnno(null)
              setTeDraft(null)
            }}
          >
            字
          </button>
          {tool === 'textedit' && (
            <>

              <span className="pdf-tools-note">
                点要改的字 → 输入新文字 → 保存后生效
                {textEdits.length > 0 && `（已排 ${textEdits.length} 处待写入）`}
              </span>
            </>
          )}
          {tool === 'anno' && (
            <>
              {(['rect', 'ellipse', 'line', 'ink'] as const).map((k) => (
                <button
                  key={k}
                  className={`pdf-tool${drawTool === k ? ' on' : ''}`}
                  title={`${SHAPE_LABEL[k]}（在页面拖拽绘制，Esc 退出）`}
                  onClick={() => setDrawTool(drawTool === k ? null : k)}
                >
                  {k === 'rect' ? '▭' : k === 'ellipse' ? '◯' : k === 'line' ? '↗' : '✏'}
                </button>
              ))}
              <button
                className={`pdf-tool${drawTool === 'stamp' ? ' on' : ''}`}
                title="图章：选一张图片，在页面上点击落章（可连盖，Esc 收起）"
                onClick={() => void pickStampAndArm()}
              >
                🖼
              </button>
              <span className="tb-sep" />
              <button
                className={`pdf-tool${drawTool === 'textbox' ? ' on' : ''}`}
                title="加字：在页面上点击落一个文本框，往 PDF 上加一段自己的字（叠在原文档之上，是一枚可被其他阅读器看到的批注）"
                onClick={() => setDrawTool(drawTool === 'textbox' ? null : 'textbox')}
              >
                🆎
              </button>
              <span className="tb-sep" />
              {btn('↶', undoAnno, !canUndoAnno, '撤销标注编辑 (Ctrl+Z)')}
              {btn('↷', redoAnno, !canRedoAnno, '重做标注编辑 (Ctrl+Shift+Z / Ctrl+Y)')}
              <span className="tb-sep" />
              {btn('⧉', duplicateSelected, !selAnno, '再制标注 (Ctrl+D)')}
            </>
          )}
        </span>
        <span className="tb-sep" />
        {btn('🖨', () => void doPrint(), !doc || printing, printing ? '正在渲染打印版…' : '打印（导出一份带标注/表单值的打印版 PDF）')}
        {btn('🔍', () => {
          setSearchOpen((v) => !v)
          if (!searchOpen) searchInputRef.current?.focus()
        }, !doc, '搜索 (Ctrl+F)')}
        {btn('☰', () => setSideOpen((v) => !v), !doc, '侧栏 (缩略图/大纲/标注)')}
        {btn('◉ OCR', () => setOcrOpen((v) => !v), !doc, ocrBusy ? '正在识别当前页…' : 'OCR：本地识别当前扫描页，结果可搜索、可复制（不联网）')}
        {ocrOpen && (
          <span className="pdf-ocr-panel" onClick={(e) => e.stopPropagation()}>
            <span className="pdf-ocr-head">
              <span>本地 OCR · 第 {curPage} 页</span>
              <select value={ocrLang} onChange={(e) => setOcrLang(e.target.value as OcrLang)} disabled={ocrBusy}>
                {OCR_LANGS.map((l) => <option key={l.value} value={l.value}>{l.label}</option>)}
              </select>
              <button className="tb-btn" onClick={() => void ocrCurrentPage()} disabled={ocrBusy || !doc}>
                {ocrBusy ? '识别中…' : '识别本页'}
              </button>
              <button className="tb-btn" onClick={() => { setOcrOpen(false); void disposeOcrWorker() }}>关闭</button>
            </span>
            <span
              className={`pdf-ocr-scan${ocrScan?.kind === 'scanned' ? ' warn' : ''}`}
              title="只按 pdf.js 文字项与页面图片绘制 operator 判断；不读像素、不做 OCR"
            >
              {ocrScanLoading
                ? '正在检测本页文字层与图片绘制…'
                : ocrScanError
                  ? ocrScanError
                  : ocrScan
                    ? ocrScan.kind === 'text'
                      ? `PDF 文字层：约 ${ocrScan.textChars} 字 · 图片绘制 ${ocrScan.imageOps} 次；已有文字层，OCR 按需使用`
                      : ocrScan.kind === 'scanned'
                        ? `PDF 文字层：无 · 图片绘制 ${ocrScan.imageOps} 次；疑似扫描页，建议用「识别本页」`
                        : 'PDF 文字层：无 · 未检测到图片绘制；可能空白页或纯矢量页'
                    : '打开面板后会检测本页文字层'}
            </span>
            <span className="pdf-ocr-info">{ocrInfo || '识别在当前页的位图上进行；语言包与引擎全部在本机，无网络请求。'}</span>
            {ocrText && <textarea className="pdf-ocr-text" readOnly value={ocrText} placeholder="识别出的文字（可复制）" />}
          </span>
        )}
        {searchOpen && (
          <span className="pdf-search">
            <input
              ref={searchInputRef}
              className="tb-input pdf-search-input"
              type="text"
              placeholder="搜索文字…"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault()
                  gotoMatch(e.shiftKey ? -1 : 1)
                }
              }}
            />
            <span
              className="pdf-search-count"
              title={
                findStatus.counting
                  ? '正在扫完全文统计总数；改搜索词可取消'
                  : cappedUnknown
                    ? '默认只保留前 500 条命中；点「统计总数」继续扫完全文'
                    : replaceOnlyListed
                      ? `全文共 ${findStatus.totalHits} 处，仅前 ${matches.length} 条可跳转`
                      : undefined
              }
            >
              {findCountText(
                {
                  scanning: findStatus.scanning,
                  counting: findStatus.counting,
                  hits: matches.length,
                  active: activeIdx,
                  capped: findStatus.capped,
                  totalHits: findStatus.totalHits,
                },
                query.trim() !== ''
              )}
            </span>
            {cappedUnknown &&
              btn(
                findStatus.counting ? '统计中…' : '统计总数',
                () => void countAllHits(),
                !doc || findStatus.counting !== null,
                '继续扫完剩余页，统计全文命中总数；大文件可能需要几秒，默认搜索不会自动扫'
              )}
            {btn('▲', () => gotoMatch(-1), !matches.length, '上一个匹配 (Shift+Enter)')}
            {btn('▼', () => gotoMatch(1), !matches.length, '下一个匹配 (Enter)')}
            <span className="pdf-replace">
              <input
                className="tb-input pdf-replace-input"
                type="text"
                placeholder="替换为…"
                value={replaceText}
                onChange={(e) => setReplaceText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    void replaceMatches(false)
                  }
                }}
              />
              {btn('替换', () => void replaceMatches(false), !matches.length || !replaceText.trim(), '把当前命中排进改字队列，保存时写回')}
              {btn(
                replaceOnlyListed ? `替换前 ${matches.length} 条` : '全部替换',
                () => void replaceMatches(true),
                !matches.length || !replaceText.trim(),
                replaceOnlyListed
                  ? `只替换已列出的 ${matches.length} 条；剩余命中未列入，不会一起改`
                  : '把全部命中排进改字队列，保存时写回'
              )}
            </span>
            {btn('✕', () => {
              setSearchOpen(false)
              setQuery('')
            }, false, '关闭搜索 (Esc)')}
          </span>
        )}
      </div>
      <div className="pdf-body">
        {sideOpen && (
          <div className="pdf-sidebar">
            <div className="pdf-side-tabs">
              <button
                className={`side-tab${sideTab === 'thumbs' ? ' on' : ''}`}
                onClick={() => setSideTab('thumbs')}
              >
                缩略图
              </button>
              <button
                className={`side-tab${sideTab === 'outline' ? ' on' : ''}`}
                onClick={() => setSideTab('outline')}
              >
                大纲
              </button>
              <button
                className={`side-tab${sideTab === 'annos' ? ' on' : ''}`}
                onClick={() => setSideTab('annos')}
              >
                标注{annos.length ? ` ${annos.length}` : ''}
              </button>
              <button
                className={`side-tab${sideTab === 'pages' ? ' on' : ''}`}
                onClick={() => setSideTab('pages')}
              >
                页面
              </button>
              <button
                className={`side-tab${sideTab === 'info' ? ' on' : ''}`}
                onClick={() => setSideTab('info')}
                title="文档属性与可访问性基线"
              >
                属性
              </button>
            </div>
            {sideTab === 'thumbs' ? (
              <div className="pdf-thumbs" ref={thumbsRef}>
                {thumbRows}
              </div>
            ) : sideTab === 'pages' ? (
              <div className="pdf-pages">
                <div className="pdf-pages-spec">
                  <input
                    className="tb-input pdf-spec-input"
                    type="text"
                    placeholder="按页码选中，如 1-3,5"
                    value={pageSpec}
                    onChange={(e) => setPageSpec(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') applySpec()
                    }}
                  />
                  {btn('选中', applySpec)}
                  {btn('清空', () => setPageSel(new Set()))}
                </div>
                <div className="pdf-pages-list" ref={pagesRef}>
                  {pageRows}
                </div>
                <div className="pdf-pages-acts">
                  {btn('⟲ 左转', () => opRotate(-90), pageBusy, '逆时针 90°（未选中时对当前页）')}
                  {btn('⟳ 右转', () => opRotate(90), pageBusy, '顺时针 90°（未选中时对当前页）')}
                  {btn('↑ 上移', () => opMove(-1), pageBusy, '选中页整体前移一位；未选中时对当前页生效')}
                  {btn('↓ 下移', () => opMove(1), pageBusy, '选中页整体后移一位；未选中时对当前页生效')}
                  {btn('插入空白页', opInsertBlank, pageBusy, '在选中页之后插入一页空白页；未选中时对当前页生效')}
                  {btn('复制选中页', opDuplicate, pageBusy, '把选中页复制到其后；未选中时复制当前页')}
                  {btn('删除页', opRemove, pageBusy)}
                  {btn('提取为新 PDF', opExtract, pageBusy)}
                  {btn('合并其他 PDF', opMerge, pageBusy)}
                  {btn('拆分为单页', opSplit, pageBusy)}
                </div>
                <div className="pdf-pages-hint">
                  {pageSel.size ? `已选 ${pageSel.size} 页` : '未选中页时对当前页生效'} ·
                  缩略图可直接拖动排序 · 操作直接覆盖原文件，页面上的标注跟随所在页
                </div>
              </div>
            ) : sideTab === 'info' ? (
              <div className="pdf-info">
                <div className="pdf-info-head">
                  <span>文档属性</span>
                  <button className="link-btn" onClick={refreshPdfInfo} disabled={infoLoading}>
                    刷新
                  </button>
                </div>
                {!doc ? (
                  <div className="pdf-outline-empty">文档还没加载完…</div>
                ) : infoLoading ? (
                  <div className="pdf-outline-empty">正在读取文档属性…</div>
                ) : infoError ? (
                  <div className="pdf-outline-empty">{infoError}</div>
                ) : (
                  <>
                    {PDF_INFO_EDITABLES.map((f) => (
                      <label className="pdf-info-row" key={f.key}>
                        <span>{f.label}</span>
                        {f.multiline ? (
                          <textarea
                            className="tb-input"
                            rows={2}
                            placeholder={f.placeholder}
                            aria-label={`文档${f.label}`}
                            value={pdfDraft[f.key]}
                            onChange={(e) => setInfoField(f.key, e.target.value)}
                          />
                        ) : (
                          <input
                            className="tb-input"
                            type="text"
                            placeholder={f.placeholder}
                            aria-label={`文档${f.label}`}
                            value={pdfDraft[f.key]}
                            onChange={(e) => setInfoField(f.key, e.target.value)}
                          />
                        )}
                      </label>
                    ))}
                    <div className="pdf-info-meta">
                      <div><span>格式</span><b>{pdfInfo.formatVersion || '未知'}</b></div>
                      <div><span>页数</span><b>{doc?.numPages ?? '—'}</b></div>
                      <div><span>创建</span><b>{pdfDateLabel(pdfInfo.creationDate) || '—'}</b></div>
                      <div><span>修改</span><b>{pdfDateLabel(pdfInfo.modDate) || '—'}</b></div>
                      <div><span>创建者</span><b>{pdfInfo.creator || '—'}</b></div>
                      <div><span>生成器</span><b>{pdfInfo.producer || '—'}</b></div>
                      <div><span>线性化</span><b>{pdfInfo.linearized ? '是' : '否'}</b></div>
                    </div>
                    <div className="pdf-info-a11y">
                      <div className="pdf-info-a11y-head">可访问性基线</div>
                      <div className={infoAccess.hasTitle ? 'ok' : 'warn'}>标题：{infoAccess.hasTitle ? '已填' : '为空'}</div>
                      <div className={infoAccess.marked ? 'ok' : 'warn'}>结构标记：{infoAccess.marked ? '已标记' : '未标记'}</div>
                      <div
                        className={pdfLangError ? 'warn' : pdfLang ? 'ok' : 'warn'}
                        title="/Lang 取自第一页 getTextContent().lang；只读，不验证 BCP-47"
                      >
                        文档语言（/Lang）：{pdfLangError ? '读取失败' : pdfLang === null ? '读取中…' : pdfLang || '未声明'}
                      </div>
                      {infoAccess.suspects && <div className="warn">标记内容含 Suspects</div>}
                      <p>只读信息字典、/MarkInfo 与第一页 /Lang；PDF/UA 还需要完整结构树、替代文本与一致性校验，这里不冒充合规认证。</p>
                      <div className="pdf-info-std">
                        <div className="pdf-info-std-head">标准声明（XMP）</div>
                        <div className={infoStd.pdfa ? 'ok' : ''}>PDF/A：{infoStd.pdfa || '未声明'}</div>
                        <div className={infoStd.pdfua ? 'ok' : ''}>PDF/UA：{infoStd.pdfua || '未声明'}</div>
                        <p>只读 XMP 声明；不验证结构树、语言、替代文本、字体嵌入或一致性。</p>
                      </div>
                    </div>
                    <div className="pdf-info-fonts">
                      <div className="pdf-info-fonts-head">当前页字体</div>
                      {fontLoading ? (
                        <div className="pdf-outline-empty">正在读取当前页字体…</div>
                      ) : fontError ? (
                        <div className="pdf-outline-empty">{fontError}</div>
                      ) : fontUses === null ? (
                        <div className="pdf-outline-empty">正在读取当前页字体…</div>
                      ) : fontUses.length ? (
                        <div className="pdf-font-list">
                          {fontUses.map((f) => (
                            <div className="pdf-font-row" key={f.fontName}>
                              <div className="pdf-font-line">
                                <span className="pdf-font-name" title={f.fontName}>
                                  {f.label}
                                </span>
                                {f.subset && (
                                  <span
                                    className="pdf-font-badge"
                                    title="字体名带六位大写子集前缀；不表示已检查字体文件"
                                  >
                                    子集
                                  </span>
                                )}
                                {f.type3 && (
                                  <span className="pdf-font-badge" title="Type3 字体；字形可能由页面内容绘制">
                                    Type3
                                  </span>
                                )}
                                {f.bold && <span className="pdf-font-badge">粗</span>}
                                {f.italic && <span className="pdf-font-badge">斜</span>}
                              </div>
                              <div className="pdf-font-meta">
                                {f.family ? `${f.family} · ` : ''}
                                {f.chars} 字 / {f.runs} 段
                                {f.maxSize
                                  ? ` · 高 ${f.minSize === f.maxSize ? f.minSize : `${f.minSize}–${f.maxSize}`}`
                                  : ''}
                              </div>
                            </div>
                          ))}
                        </div>
                      ) : (
                        <div className="pdf-outline-empty">这一页没有可抽取的文字层。</div>
                      )}
                      <p className="pdf-font-hint">
                        按当前页文字层与 pdf.js 字体对象统计；字体名、粗斜体与 Type3
                        标记只读，不判断字体文件是否嵌入，也不做子集校验。扫描件不做 OCR。
                      </p>
                    </div>
                    <div className="pdf-info-links">
                      <div className="pdf-info-links-head">
                        本页链接{infoLinks.length ? ` ${infoLinks.length}` : ''}
                      </div>
                      {infoLinks.length ? (
                        <div className="pdf-info-link-list">
                          {infoLinks.map((l) => {
                            const target = pdfLinkTargetLabel(l, pageLabels)
                            return (
                              <button
                                key={l.id}
                                type="button"
                                className={`pdf-info-link${hotLink === l.id ? ' hot' : ''}`}
                                title={l.url ? `打开链接：${target}` : `跳到 ${target}`}
                                aria-label={`${l.url ? '外部链接' : '页内链接'}：${target}`}
                                onMouseEnter={() => setHotLink(l.id)}
                                onMouseLeave={() => setHotLink((cur) => (cur === l.id ? null : cur))}
                                onFocus={() => setHotLink(l.id)}
                                onBlur={() => setHotLink((cur) => (cur === l.id ? null : cur))}
                                onClick={() => void openPdfLink(l)}
                              >
                                <span className={`pdf-link-kind${l.url ? ' ext' : ''}`}>
                                  {l.url ? '外部' : '页内'}
                                </span>
                                <span className="pdf-link-text">{target}</span>
                              </button>
                            )
                          })}
                        </div>
                      ) : linksPending ? (
                        <div className="pdf-outline-empty">
                          {annosScanning ? '链接读取中…' : '链接尚未读全'}
                        </div>
                      ) : (
                        <div className="pdf-outline-empty">本页没有链接</div>
                      )}
                      <p className="pdf-info-link-hint">
                        悬停或聚焦清单行会点亮页面热区；只读当前页 /Link 热区，
                        外链已过 http/https/mailto/tel 白名单，页内目标复用 PageLabels。
                      </p>
                    </div>
                    <Suspense fallback={null}>
                      <PdfStructPanel
                        page={curPage}
                        raw={structRaw}
                        loading={structLoading}
                        error={structError}
                        onRefresh={refreshPdfStruct}
                        layoutBlocks={layoutBlocks}
                        layoutLoading={layoutLoading}
                        layoutError={layoutError}
                        layoutTruncated={layoutTruncated}
                        layoutTotal={layoutTotal}
                      />
                    </Suspense>
                    <div className="pdf-info-actions">
                      <button
                        className="tb-btn"
                        disabled={!infoDirty.length || infoSaving}
                        onClick={() => void savePdfInfo()}
                        title="把四个可编辑字段写回 PDF；会先保存待写的标注、改字与表单值"
                      >
                        {infoSaving ? '写入中…' : infoDirty.length ? `写回 (${infoDirty.length})` : '写回'}
                      </button>
                      <button
                        className="tb-btn"
                        disabled={!infoDirty.length || infoSaving}
                        onClick={() => setPdfDraft(pdfInfo)}
                      >
                        还原
                      </button>
                    </div>
                    <div className="pdf-info-hint">
                      写回会先保存待写的标注、改字与表单值，并直接覆盖原文件；建议先备份。
                    </div>
                  </>
                )}
              </div>
            ) : sideTab === 'annos' ? (
              <>
                {annosPending &&
                  btn(
                    '↻ 重试导入标注',
                    () => {
                      if (doc) readAnnos(doc, true)
                    },
                    annosScanning,
                    '标注没读全的这段时间里存盘与页面操作都会被拒（现在写是在覆盖文件）。点这里重跑导入；正在读时按它不会另起一趟，已经读全了也不会重读'
                  )}
                {annos.length > 0 && (
                  <div className="pdf-annos-tools" title="按原文、内容、类型或页码筛选：只影响侧栏显示，不改动 PDF 与页面标注">
                    <input
                      className="tb-input pdf-outline-search"
                      type="text"
                      placeholder="筛选标注文字/类型/页码"
                      aria-label="筛选标注"
                      value={annoQuery}
                      onChange={(e) => setAnnoQuery(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Escape') {
                          e.preventDefault()
                          e.stopPropagation()
                          setAnnoQuery('')
                        }
                      }}
                    />
                    <select
                      className="tb-select pdf-annos-kind"
                      value={annoKind}
                      aria-label="按标注类型筛选"
                      onChange={(e) => setAnnoKind(e.target.value as PdfAnnoFilterKind)}
                    >
                      {PDF_ANNO_FILTER_KINDS.map((k) => (
                        <option key={k} value={k}>
                          {k === 'all' ? '全部' : PDF_ANNO_KIND_LABEL[k]} ({annoCounts[k]})
                        </option>
                      ))}
                    </select>
                    {annoFiltering && (
                      <button
                        className="pdf-outline-search-clear"
                        type="button"
                        title="清空标注筛选"
                        onClick={() => {
                          setAnnoQuery('')
                          setAnnoKind('all')
                        }}
                      >
                        ✕
                      </button>
                    )}
                  </div>
                )}
                {annoFiltering && (
                  <div className="pdf-outline-count">命中 {shownAnnos.length} / 共 {annos.length} 条标注</div>
                )}
                {annos.length ? (
                  shownAnnos.length ? (
                    <div className="pdf-annos">
                      {shownAnnos.map((a) => (
                        <div key={a.id} className={`pdf-anno-item${selAnno === a.id ? ' sel' : ''}`}>
                          <span className="pdf-anno-dot" style={{ background: a.color }} />
                          <button
                            className="pdf-anno-jump"
                            title={isShape(a) ? SHAPE_LABEL[a.kind] : a.kind === 'note' ? (a.content ?? '') : (a.text ?? '')}
                            onClick={() => {
                              setTool('anno')
                              setDrawTool(null)
                              setSelAnno(a.id)
                              gotoPage(a.page)
                            }}
                          >
                            <span className="pdf-anno-page">P{a.page}</span>
                            <span className="pdf-anno-sum">{isShape(a) ? SHAPE_LABEL[a.kind] : a.kind === 'note' ? a.content : a.text || '(高亮)'}</span>
                          </button>
                          <button className="pdf-anno-del" title="删除标注" onClick={() => removeAnno(a.id)}>
                            ✕
                          </button>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <div className="pdf-outline-empty">
                      {annoQuery.trim() ? `没有匹配「${annoQuery.trim()}」的标注` : '该类型暂无标注'}
                    </div>
                  )
                ) : (
                  <div className="pdf-outline-empty">选中文字后可加高亮或便签</div>
                )}
              </>
            ) : outline.length ? (
              <>
                <div className="pdf-outline-tools" title="按标题收窄大纲：只影响侧栏显示，不改变 PDF 与跳转目标">
                  <input
                    className="tb-input pdf-outline-search"
                    type="text"
                    placeholder="筛选大纲标题"
                    aria-label="筛选大纲标题"
                    value={outlineQuery}
                    onChange={(e) => setOutlineQuery(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Escape') {
                        e.stopPropagation()
                        setOutlineQuery('')
                      }
                    }}
                  />
                  {!outlineFiltering && outlineParents.length > 0 && (
                    <button
                      className="pdf-outline-fold-all"
                      type="button"
                      title={outlineAllCollapsed ? '展开全部章节' : '折叠全部章节'}
                      onClick={() =>
                        setOutlineCollapsed((cur) => toggleAllPdfOutlineCollapsed(outline, cur))
                      }
                    >
                      {outlineAllCollapsed ? '全展开' : '全折叠'}
                    </button>
                  )}
                  {outlineFiltering && (
                    <button
                      className="pdf-outline-search-clear"
                      type="button"
                      title="清空大纲筛选"
                      onClick={() => setOutlineQuery('')}
                    >
                      ✕
                    </button>
                  )}
                </div>
                {outlineFiltering && (
                  <div className="pdf-outline-count">
                    命中 {shownOutline.length} / 共 {outline.length} 条大纲
                  </div>
                )}
                {outlineFiltering ? (
                  shownOutline.length ? (
                    <div className="pdf-outline">
                      {shownOutline.map((o, i) => {
                        const target = pdfPageTargetLabel(pageLabels, o.page)
                        const label = o.page === null ? '' : pdfPageLabelBadge(pageLabels, o.page)
                        return (
                          <button
                            key={i}
                            className={`pdf-outline-item${o.page === curPage ? ' active' : ''}`}
                            style={{ paddingLeft: 8 + o.depth * 14 + 18 }}
                            disabled={o.page === null}
                            title={o.page === null ? '无跳转目标' : `第 ${o.page} 页${label ? ` · 标签 ${label}` : ''}`}
                            onClick={() => {
                              if (o.page !== null) gotoPage(o.page)
                            }}
                          >
                            <span className="pdf-outline-title">{o.title}</span>
                            {o.page !== null && target && (
                              <span className="pdf-outline-target">{target}</span>
                            )}
                          </button>
                        )
                      })}
                    </div>
                  ) : (
                    <div className="pdf-outline-empty">没有匹配「{outlineQuery.trim()}」的大纲</div>
                  )
                ) : (
                  <div className="pdf-outline">
                    {visibleOutline.map((row) => {
                      const o = row.entry
                      const target = pdfPageTargetLabel(pageLabels, o.page)
                      const label = o.page === null ? '' : pdfPageLabelBadge(pageLabels, o.page)
                      return (
                        <div
                          key={row.index}
                          className="pdf-outline-row"
                          style={{ paddingLeft: 8 + o.depth * 14 }}
                        >
                          {row.hasChildren ? (
                            <button
                              type="button"
                              className="pdf-outline-fold"
                              title={row.collapsed ? '展开子标题' : '收起子标题'}
                              aria-label={row.collapsed ? '展开子标题' : '收起子标题'}
                              aria-expanded={!row.collapsed}
                              onClick={() =>
                                setOutlineCollapsed((cur) =>
                                  togglePdfOutlineCollapsed(cur, row.index),
                                )
                              }
                            >
                              {row.collapsed ? '▸' : '▾'}
                            </button>
                          ) : (
                            <span className="pdf-outline-fold-spacer" aria-hidden="true" />
                          )}
                          <button
                            className={`pdf-outline-item${o.page === curPage ? ' active' : ''}`}
                            style={{ paddingLeft: 0 }}
                            disabled={o.page === null}
                            title={o.page === null ? '无跳转目标' : `第 ${o.page} 页${label ? ` · 标签 ${label}` : ''}`}
                            onClick={() => {
                              if (o.page !== null) gotoPage(o.page)
                            }}
                          >
                            <span className="pdf-outline-title">{o.title}</span>
                            {o.page !== null && target && (
                              <span className="pdf-outline-target">{target}</span>
                            )}
                          </button>
                        </div>
                      )
                    })}
                  </div>
                )}
              </>
            ) : (
              <div className="pdf-outline-empty">此 PDF 无大纲</div>
            )}
          </div>
        )}
        <div
          className="pdf-scroll"
          ref={scrollRef}
          onContextMenu={(e) => {
            // 输入类控件保留浏览器自己的右键菜单（改字/表单/搜索框）
            const t = e.target as HTMLElement
            if (t.closest('input, textarea, .pdf-anno-edit, .pdf-te-pop')) return
            if (!docRef.current) return
            e.preventDefault()
            const sel = window.getSelection()
            const anchor = sel && sel.rangeCount > 0 ? sel.getRangeAt(0).commonAncestorContainer : null
            const inside = !!anchor && !!scrollRef.current?.contains(anchor)
            const text = inside && sel && !sel.isCollapsed ? sel.toString().trim() : ''
            setPop(null)
            setThumbMenu(null)
            setCtxMenu({ x: e.clientX, y: e.clientY, text })
          }}
          onPointerDown={drawPointerDown}
          onPointerMove={drawPointerMove}
          onPointerUp={drawPointerUp}
          onPointerCancel={drawPointerUp}
          onClick={(e) => {
            if (tool !== 'anno') return
            const t = e.target as HTMLElement
            if (!t.closest('[data-anno]') && !t.closest('.pdf-anno-edit')) setSelAnno(null)
          }}
        >
          {doc && visibleRange && (() => {
            const { first, last } = visibleRange
            const nodes: React.ReactNode[] = []
            // 上方占位 div：保持滚动总高度正确，不建 canvas/textlayer
            for (let i = 0; i < first; i++) {
              const pn = i + 1
              const psz = sizes[pn] ?? est
              nodes.push(
                <div
                  key={`ph-${pn}`}
                  data-page={pn}
                  className="pdf-page pdf-page-ph"
                  style={{ height: Math.floor(psz.h * scale) }}
                />,
              )
            }
            // 可见页：渲染 PdfPageShell + 覆盖层
            for (let i = first; i <= last; i++) {
              const n = i + 1
              const sz = sizes[n] ?? est
              const pageAnnos = annosByPage.get(n) ?? NO_ANNOS
              const pageForms = formsByPage.get(n) ?? NO_FORMS
              const pageEdits = editsByPage.get(n) ?? NO_EDITS
              const pageLinks = linksByPage.get(n) ?? NO_LINKS
              const hasOverlay = pageHasOverlay(
                n,
                pageAnnos.length,
                pageForms.length,
                pageEdits.length,
                teDraft?.page,
                draft?.page,
                selA?.page,
                tool,
              ) || pageLinks.length > 0
              nodes.push(
                <PdfPageShell
                  key={n}
                  n={n}
                  width={Math.floor(sz.w * scale)}
                  height={Math.floor(sz.h * scale)}
                  tool={tool}
                  onTextPick={tool === 'textedit' ? onPageTextPick : null}
                >
                  {hasOverlay && (
                    <>
                  {pageLinks.map((l) =>
                    l.rects.map((r, i) => (
                      <button
                        key={`${l.id}-${i}`}
                        type="button"
                        className={`pdf-link${hotLink === l.id ? ' hot' : ''}`}
                        style={{
                          left: r.x * scale,
                          top: r.y * scale,
                          width: Math.max(r.w * scale, 2),
                          height: Math.max(r.h * scale, 2),
                        }}
                        title={l.url ? `打开链接：${l.url}` : `跳到第 ${l.targetPage} 页`}
                        aria-label={l.url ? `打开链接 ${l.url}` : `跳到第 ${l.targetPage} 页`}
                        onClick={(e) => {
                          e.preventDefault()
                          e.stopPropagation()
                          void openPdfLink(l)
                        }}
                      />
                    )),
                  )}
                  {tool === 'textedit' && teDraft && teDraft.page === n && (
                    <div
                      className="pdf-te-draft"
                      style={{
                        left: teDraft.box.x * scale,
                        top: teDraft.box.y * scale,
                        width: teDraft.box.w * scale,
                        height: teDraft.box.h * scale,
                      }}
                    />
                  )}
                  {pageEdits.map((e, i) => (
                      <div
                        key={`te-${i}`}
                        className="pdf-te-pending"
                        title={`将「${e.from}」改为「${e.text}」（保存后生效）`}
                        style={{
                          left: e.rect.x * scale,
                          top: e.rect.y * scale,
                          width: e.rect.w * scale,
                          height: e.rect.h * scale,
                        }}
                      />
                    ))}
                  {tool === 'textedit' && teDraft && teDraft.page === n && (
                    <div
                      className="pdf-te-pop"
                      onMouseDown={(e) => e.stopPropagation()}
                      style={{
                        left: teDraft.box.x * scale,
                        top: (teDraft.box.y + teDraft.box.h) * scale + 6,
                      }}
                    >
                      <div className="pdf-te-row">
                        <span className="tb-label">原文</span>
                        <span className="pdf-te-from">{teDraft.from || '（空）'}</span>
                      </div>
                      <div className="pdf-te-row">
                        <input
                          className="pdf-te-input"
                          value={teInput}
                          autoFocus
                          placeholder="输入新文字"
                          onChange={(e) => setTeInput(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') teCommit()
                            if (e.key === 'Escape') setTeDraft(null)
                            e.stopPropagation()
                          }}
                        />
                      </div>
                      {teErr && <div className="pdf-te-err">{teErr}</div>}
                      <div className="pdf-te-row pdf-te-btns">
                        <button onClick={teCommit}>排队</button>
                        <button onClick={() => setTeDraft(null)}>取消</button>
                      </div>
                      <div className="pdf-te-hint">
                        保存后才真正改进文件；中文会嵌入系统字体（子集），字形可能与原文件不同
                      </div>
                    </div>
                  )}
                  {pageAnnos.map((a) =>
                    a.kind === 'highlight' ? (
                      a.rects.map((r, i) => (
                        <div
                          key={a.id + '-' + i}
                          className={`pdf-anno-hl${selAnno === a.id ? ' sel' : ''}`}
                          data-anno={a.id}
                          onPointerDown={(e) => startAnnoDrag(e, a.id)}
                          style={{ left: r.x * scale, top: r.y * scale, width: r.w * scale, height: r.h * scale, background: a.color }}
                        />
                      ))
                    ) : a.kind === 'note' ? (
                      <div
                        key={a.id}
                        data-anno={a.id}
                        className={`pdf-anno-note${selAnno === a.id ? ' sel' : ''}`}
                        style={{ left: a.rects[0].x * scale, top: a.rects[0].y * scale }}
                        title={a.content}
                        onPointerDown={(e) => startAnnoDrag(e, a.id)}
                        onClick={() => {
                          if (suppressClick.current === a.id) {
                            suppressClick.current = ''
                            return
                          }
                          if (tool === 'anno') setSelAnno(a.id)
                          else setNoteOpen(noteOpen === a.id ? '' : a.id)
                        }}
                      >
                        🗒
                        {noteOpen === a.id && (
                          <div className="pdf-note-pop" onMouseDown={(e) => e.stopPropagation()}>
                            <textarea
                              className="pdf-note-ta"
                              value={a.content ?? ''}
                              placeholder="便签内容…"
                              onChange={(e) => updateNote(a.id, e.target.value)}
                            />
                            <div className="pdf-note-acts">
                              {btn('删除', () => removeAnno(a.id))}
                              {btn('完成', () => setNoteOpen(''))}
                            </div>
                          </div>
                        )}
                      </div>
                    ) : a.kind === 'textbox' ? (
                      <div
                        key={a.id}
                        data-anno={a.id}
                        className={`pdf-anno-textbox${selAnno === a.id ? ' sel' : ''}`}
                        style={{
                          left: a.rects[0].x * scale,
                          top: a.rects[0].y * scale,
                          width: a.rects[0].w * scale,
                          minHeight: a.rects[0].h * scale,
                          color: a.color,
                          fontSize: (a.fs ?? TEXTBOX_FS_DEFAULT) * scale,
                        }}
                        onPointerDown={(e) => startAnnoDrag(e, a.id)}
                        onClick={() => {
                          if (suppressClick.current === a.id) {
                            suppressClick.current = ''
                            return
                          }
                          if (tool === 'anno') setSelAnno(a.id)
                          setTextBoxOpen(textBoxOpen === a.id ? '' : a.id)
                        }}
                        onDoubleClick={() => setTextBoxOpen(a.id)}
                        title={a.content || '（空文本框）'}
                      >
                        {a.content || '双击加字…'}
                        {textBoxOpen === a.id && (
                          <div className="pdf-note-pop" onMouseDown={(e) => e.stopPropagation()}>
                            <textarea
                              className="pdf-note-ta"
                              value={a.content ?? ''}
                              placeholder="要加到页面上的字…"
                              autoFocus
                              onChange={(e) => updateAnno(a.id, { content: e.target.value })}
                            />
                            <div className="pdf-note-acts">
                              {btn('删除', () => {
                                setTextBoxOpen('')
                                removeAnno(a.id)
                              })}
                              {btn('完成', () => setTextBoxOpen(''))}
                            </div>
                          </div>
                        )}
                      </div>
                    ) : a.kind === 'stamp' ? (
                      <img
                        key={a.id}
                        src={a.data}
                        alt="图章"
                        draggable={false}
                        data-anno={a.id}
                        className={`pdf-anno-stamp${selAnno === a.id ? ' sel' : ''}`}
                        style={{
                          left: a.rects[0].x * scale,
                          top: a.rects[0].y * scale,
                          width: a.rects[0].w * scale,
                          height: a.rects[0].h * scale,
                        }}
                        onPointerDown={(e) => startAnnoDrag(e, a.id)}
                      />
                    ) : null,
                  )}
                  {pageForms.map((w, wi) => {
                    const v = formValues[w.name]
                    const st = {
                      left: w.rect.x * scale,
                      top: w.rect.y * scale,
                      width: w.rect.w * scale,
                      height: w.rect.h * scale,
                    }
                    const key = `${w.name}@${w.page}#${wi}`
                    const cls = `pdf-form${w.readOnly ? ' ro' : ''}`
                    if (w.type === 'text') {
                      const common = {
                        style: st,
                        value: typeof v === 'string' ? v : '',
                        maxLength: w.maxLen,
                        readOnly: w.readOnly,
                        onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) =>
                          setFormValue(w.name, e.target.value),
                        onPointerDown: (e: React.PointerEvent) => e.stopPropagation(),
                      }
                      return w.multiline ? (
                        <textarea key={key} className={`${cls} pdf-form-ta`} {...common} />
                      ) : (
                        <input key={key} type="text" className={`${cls} pdf-form-tx`} {...common} />
                      )
                    }
                    if (w.type === 'checkbox')
                      return (
                        <input
                          key={key}
                          type="checkbox"
                          className={`${cls} pdf-form-chk`}
                          style={st}
                          checked={v === true}
                          disabled={w.readOnly}
                          onChange={(e) => setFormValue(w.name, e.target.checked)}
                          onPointerDown={(e) => e.stopPropagation()}
                        />
                      )
                    if (w.type === 'radio')
                      return (
                        <input
                          key={key}
                          type="radio"
                          name={`frm-${w.name}`}
                          className={`${cls} pdf-form-chk`}
                          style={st}
                          checked={v === w.onValue}
                          disabled={w.readOnly}
                          onChange={() => setFormValue(w.name, w.onValue ?? '')}
                          onPointerDown={(e) => e.stopPropagation()}
                        />
                      )
                    if (w.type === 'dropdown' || w.type === 'list') {
                      const opts = w.options ?? []
                      const vs = Array.isArray(v) ? v : typeof v === 'string' && v ? [v] : []
                      // 自定义输入的当前值不在选项里时补一个 option 兜住，不然 select 显示不出来
                      const items = [...opts, ...vs.filter((x) => !opts.some((o) => o.v === x)).map((x) => ({ v: x, label: x }))]
                      return (
                        <select
                          key={key}
                          className={`${cls} pdf-form-sel`}
                          style={st}
                          multiple={w.type === 'list'}
                          disabled={w.readOnly}
                          value={w.type === 'list' ? vs : (vs[0] ?? '')}
                          onChange={(e) => {
                            if (w.type === 'list') setFormValue(w.name, Array.from(e.target.selectedOptions).map((o) => o.value))
                            else setFormValue(w.name, e.target.value)
                          }}
                          onPointerDown={(e) => e.stopPropagation()}
                        >
                          {w.type === 'dropdown' && <option value="" />}
                          {items.map((o) => (
                            <option key={o.v} value={o.v}>
                              {o.label}
                            </option>
                          ))}
                        </select>
                      )
                    }
                    if (w.type === 'signature')
                      return (
                        <div key={key} className="pdf-form-sig" style={st}>
                          签名域
                        </div>
                      )
                    return null
                  })}
                  {(pageAnnos.some(isShape) || (draft && draft.page === n)) && (
                    <svg
                      className={`pdf-anno-svg${drawTool ? ' drawing' : ''}`}
                      width={Math.floor(sz.w * scale)}
                      height={Math.floor(sz.h * scale)}
                    >
                      {pageAnnos.filter(isShape).map(shapeNode)}
                      {draft && draft.page === n && (
                        <g opacity={0.65}>
                          {draft.kind === 'rect' && (() => {
                            const b = bboxOf(draft.polys)
                            return (
                              <rect
                                x={b.x * scale}
                                y={b.y * scale}
                                width={b.w * scale}
                                height={b.h * scale}
                                stroke={ANNO_COLORS[0]}
                                fill="none"
                                strokeWidth={2}
                              />
                            )
                          })()}
                          {draft.kind === 'ellipse' && (() => {
                            const b = bboxOf(draft.polys)
                            return (
                              <ellipse
                                cx={(b.x + b.w / 2) * scale}
                                cy={(b.y + b.h / 2) * scale}
                                rx={(b.w / 2) * scale}
                                ry={(b.h / 2) * scale}
                                stroke={ANNO_COLORS[0]}
                                fill="none"
                                strokeWidth={2}
                              />
                            )
                          })()}
                          {(draft.kind === 'line' || draft.kind === 'ink') && (
                            <polyline
                              points={draft.polys[0].map((p) => `${p[0] * scale},${p[1] * scale}`).join(' ')}
                              stroke={ANNO_COLORS[0]}
                              fill="none"
                              strokeWidth={2}
                            />
                          )}
                        </g>
                      )}
                    </svg>
                  )}
                  {tool === 'anno' && selA && selA.page === n && (
                    <div
                      className="pdf-anno-pop pdf-anno-edit"
                      style={{
                        left: (selA.rects[selA.rects.length - 1].x + selA.rects[selA.rects.length - 1].w / 2) * scale,
                        top: Math.max(4, selA.rects[0].y * scale - 44),
                      }}
                      onMouseDown={(e) => e.stopPropagation()}
                    >
                      {ANNO_COLORS.map((c) => (
                        <button
                          key={c}
                          className={`pdf-anno-swatch${c === selA.color ? ' on' : ''}`}
                          style={{ background: c }}
                          title="改为该颜色"
                          onClick={() => recolorAnno(selA.id, c)}
                        />
                      ))}
                      {selA.kind === 'note' && (
                        <button
                          className="tb-btn"
                          title="查看/编辑便签内容"
                          onClick={() => setNoteOpen(noteOpen === selA.id ? '' : selA.id)}
                        >
                          🗒
                        </button>
                      )}
                      {selA.kind === 'textbox' && (
                        <>
                          <button
                            className="tb-btn"
                            title="编辑这段字"
                            onClick={() => setTextBoxOpen(textBoxOpen === selA.id ? '' : selA.id)}
                          >
                            🆎
                          </button>
                          <select
                            className="tb-select"
                            title="字号（PDF 点）。写进 /DA，由打开文件的阅读器按它画"
                            value={String(selA.fs ?? TEXTBOX_FS_DEFAULT)}
                            onChange={(e) => {
                              const fs = Number(e.target.value)
                              updateAnno(selA.id, {
                                fs,
                                // 高度跟着字号走：框太矮会被阅读器截断，太高又会挡住底下的原文
                                rects: [{ ...selA.rects[0], h: fs * 1.6 }],
                              })
                            }}
                          >
                            {[8, 9, 10, 11, 12, 14, 16, 18, 24, 36].map((fs) => (
                              <option key={fs} value={fs}>
                                {fs}pt
                              </option>
                            ))}
                          </select>
                        </>
                      )}
                      <button
                        className="tb-btn"
                        title="删除标注 (Del)"
                        onClick={() => {
                          removeAnno(selA.id)
                          setSelAnno(null)
                        }}
                      >
                        🗑
                      </button>
                      <button className="tb-btn" title="取消选中 (Esc)" onClick={() => setSelAnno(null)}>
                        ✕
                      </button>
                    </div>
                  )}
                    </>
                  )}
                </PdfPageShell>
              )
            }
            // 下方占位 div
            for (let i = last + 1; i < numPages; i++) {
              const pn = i + 1
              const psz = sizes[pn] ?? est
              nodes.push(
                <div
                  key={`ph-${pn}`}
                  data-page={pn}
                  className="pdf-page pdf-page-ph"
                  style={{ height: Math.floor(psz.h * scale) }}
                />,
              )
            }
            return nodes
          })()}
        </div>
      </div>
      {ctxMenu && (() => {
        const items: CtxItem[] = pdfContextItems({
          hasSelection: !!ctxMenu.text,
          hasDoc: !!doc,
          canZoomIn: scale < SCALE_MAX - 0.001,
          canZoomOut: scale > SCALE_MIN + 0.001,
          atActualSize: Math.abs(scale - 1) < 0.001,
          hasPrev: nav.canPrev,
          hasNext: nav.canNext,
        })
        const pos = clampMenuPos(ctxMenu.x, ctxMenu.y, window.innerWidth, window.innerHeight, 220, 430)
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
      {thumbMenu && (() => {
        const items = pdfPageContextItems({
          page: thumbMenu.page,
          total: numPages,
          hasDoc: !!doc,
          busy: pageBusy,
        })
        const pos = clampMenuPos(thumbMenu.x, thumbMenu.y, window.innerWidth, window.innerHeight, 218, 230)
        return (
          <div className="doc-ctx-menu pdf-thumb-menu" style={{ left: pos.x, top: pos.y }}>
            <div className="pdf-thumb-menu-head">第 {thumbMenu.page} 页 · 写回原文件</div>
            {items.map((it) => it.separator ? (
              <div key={it.id} className="doc-ctx-sep" />
            ) : (
              <button type="button"
                key={it.id}
                className="doc-ctx-item"
                disabled={it.disabled}
                onClick={() => {
                  setThumbMenu(null)
                  runThumbPageCtx(it.id, thumbMenu.page)
                }}
              >
                {it.label}
              </button>
            ))}
          </div>
        )
      })()}
      {pwdAsk && (
        <div className="pdf-pwd-mask" role="dialog" aria-modal="true" aria-label="输入 PDF 密码">
          <div className="pdf-pwd-card">
            <div className="pdf-pwd-title">{baseName(tab.path ?? '') || '这份 PDF'}</div>
            <div className="pdf-pwd-ask">{pwdPromptText(pwdAsk.reason, pwdAsk.attempt)}</div>
            <div className="pdf-pwd-row">
              <input
                ref={pwdInputRef}
                className="tb-input pdf-pwd-input"
                type="password"
                placeholder="打开密码"
                value={pwdInput}
                disabled={pwdBusy}
                onChange={(e) => setPwdInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    submitPwd()
                  } else if (e.key === 'Escape') {
                    e.preventDefault()
                    cancelPwd()
                  }
                }}
                autoFocus
              />
              <button className="tb-btn pdf-pwd-ok" disabled={pwdBusy || !pwdInput} onClick={() => submitPwd()}>
                打开
              </button>
              <button className="tb-btn pdf-pwd-cancel" disabled={pwdBusy} onClick={cancelPwd}>
                取消
              </button>
            </div>
            <div className="pdf-pwd-note">{PWD_MEMORY_NOTE}</div>
          </div>
        </div>
      )}
      {pop && (
        <div className="pdf-anno-pop" style={{ left: pop.x, top: Math.max(8, pop.y - 46) }} onMouseDown={(e) => e.preventDefault()}>
          {pop.mode === 'menu' ? (
            <>
              {ANNO_COLORS.map((c) => (
                <button key={c} className="pdf-anno-swatch" style={{ background: c }} title="高亮" onClick={() => addHighlight(c)} />
              ))}
              <button className="tb-btn" title="添加便签" onClick={() => setPop({ ...pop, mode: 'note' })}>
                📝
              </button>
              <button className="tb-btn" title="忽略" onClick={() => setPop(null)}>
                ✕
              </button>
            </>
          ) : (
            <>
              <input
                className="tb-input pdf-note-input"
                placeholder="便签内容…"
                value={pop.content}
                onChange={(e) => setPop({ ...pop, content: e.target.value })}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    addNote()
                  }
                }}
                autoFocus
              />
              <button className="tb-btn" onClick={addNote}>
                加
              </button>
              <button className="tb-btn" onClick={() => setPop({ ...pop, mode: 'menu' })}>
                ←
              </button>
            </>
          )}
        </div>
      )}
    </div>
  )
}

export default PdfViewer
