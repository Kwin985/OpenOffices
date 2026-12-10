/**
 * Writer 首开轻模块：docx 页面/批注/样式口径中不依赖 docx 写包的那一半。
 *
 * 这些纯函数与常量被编辑器首屏直接使用；真正读写 .docx 的代码仍在 ./docx，由
 * DocEditor 在打开/另存 docx 时按需加载。两边共用同一份定义，避免页面设置算出
 * 两套数。
 */
import type { CellEdge } from './cell-style'

// 批注条目：text 为批注内容，正文用 comment mark(cid) 锚定；docx 往返写 word/comments.xml
export interface DocComment {
  id: number
  author?: string
  /** 作者姓名缩写（w:comment/@w:initials，v0.154）：与 author 同属批注身份链，UI 暂不显示 */
  initials?: string
  date?: string
  text: string
  resolved?: boolean
}

export interface DocCommentFilter {
  openOnly?: boolean
  author?: string
  query?: string
  anchorText?: ReadonlyMap<number, { text?: string }>
}

/**
 * 批注侧栏筛选（v0.195）：只看未解决 / 按作者 / 按内容或锚文本搜索。
 * 纯函数，空条件不筛；作者名按侧栏显示口径归一（没写 author 的显示「我」），
 * 筛选与显示不能两套房。query 同时匹配批注正文与首个锚文本，大小写不敏感，
 * 正则元字符按字面；anchorText 只提供锚文本，不改批注对象。
 */
export function filterDocComments(
  comments: DocComment[],
  opts: DocCommentFilter = {},
): DocComment[] {
  const { openOnly, author, query, anchorText } = opts
  const q = query?.trim().toLowerCase() ?? ''
  if (!openOnly && !author && !q) return comments
  return comments.filter((c) => {
    if (openOnly && c.resolved) return false
    if (author && (c.author || '我') !== author) return false
    if (!q) return true
    const anchor = anchorText?.get(c.id)?.text ?? ''
    return `${c.text ?? ''}\n${anchor}`.toLowerCase().includes(q)
  })
}

/** 当前有几项批注筛选生效：只看未解决、作者、查询各算一项；空白不算。 */
export function docCommentFilterCount(filter: DocCommentFilter = {}): number {
  let n = 0
  if (filter.openOnly) n += 1
  if (filter.author?.trim()) n += 1
  if (filter.query?.trim()) n += 1
  return n
}

/** 页面设置：mm 存储；size=custom 时用 w/h，margin 缺项回退默认 */
export interface PageMargin {
  top: number
  right: number
  bottom: number
  left: number
}

/**
 * 页面边框（v0.190）：四边统一一套值，走 docx 包 `sections[].properties.borders`
 * 原生槽（包自己发 `<w:pgBorders>`，不手拼 XML）。屏上不画，只随 .odoc / docx 往返。
 */
export interface PageBorders {
  /** OOXML `w:val` 字面，只认 `PAGE_BORDER_STYLES` 里的档位 */
  style: string
  /** hex，不带 `#` */
  color: string
  /** `w:sz`，八分之一磅（2..96） */
  size: number
  /** `w:space`，磅（0..31） */
  space?: number
}
export const PAGE_BORDER_STYLES = ['single', 'dotted', 'dashed', 'double'] as const
export const DEFAULT_PAGE_BORDERS: PageBorders = { style: 'single', color: '000000', size: 4, space: 1 }

/**
 * 页面边框 → 屏上纸面的 CSS `border` 值（v0.192）。
 *
 * v0.190 做的读写链只随 docx 往返、屏上不画；本轮把纸面也画出来（教训㉓：
 * 补外壳观感收益高于长尾）。`w:sz` 是八分之一磅，pt→px 按 96/72 折算即 sz/6，
 * 最小 1px；只认四档线型、脏色回落黑。打印时 `.doc-page` 的内联 border 优先级
 * 高于 `@media print` 里的 `border:none`，所以打印预览也带着框。
 */
export function pageBorderCss(pb?: PageBorders): string | undefined {
  if (!pb) return undefined
  const line: Record<string, string> = { single: 'solid', dotted: 'dotted', dashed: 'dashed', double: 'double' }
  const style = line[pb.style] ?? 'solid'
  const color = /^[0-9A-Fa-f]{6}$/.test(pb.color) ? `#${pb.color}` : '#000000'
  const px = Math.max(1, Math.round((Number.isFinite(pb.size) ? pb.size : 4) / 6))
  return `${px}px ${style} ${color}`
}

export interface PageSetup {
  size?: 'A4' | 'Letter' | 'custom'
  /** 页面边框（v0.190）：四边统一；屏上不画，只往返 */
  pageBorders?: PageBorders
  w?: number
  h?: number
  margin?: Partial<PageMargin>
  /** 装订线（v0.147，mm）：w:pgMar/@w:gutter。屏上不排页码边，只随页面设置往返 */
  gutter?: number
  /** 页眉/页脚距纸边（v0.147，mm）：w:pgMar/@w:header 与 @w:footer，缺省按上下边距取小 */
  header?: number
  footer?: number
  /** 文档网格（v0.147）：w:docGrid 的档位与行间距（linePitch 缇）。屏上不兑现，只往返。
   *  v0.152 补 charSpace（每字符网格宽度，缇）——与 linePitch 同住 w:docGrid 上的第三枚 */
  docGrid?: { type?: string; linePitch?: number; charSpace?: number }
  /** 纸张方向（v0.147）：w:pgSz/@w:orient。缺省按宽高比推（宽>高即横版）；
   *  预设纸型的 resolvePage 以显式 orient 交换宽高，自定义纸型仍由 w/h 决定 */
  orient?: 'portrait' | 'landscape'
  /** 分栏数（1=不分栏）；与 colGap（mm）一起贯穿视图/打印/docx/odt */
  cols?: number
  colGap?: number
  /**
   * 不等宽分栏（v0.182）：`w:cols/@w:equalWidth=0` 与逐枚 `w:col/@w:w|@w:space`。
   * 缇原值，屏上 CSS columns 只能等宽、不兑现，只用于 docx 往返；包的
   * `column.children: Column[]` 是原生槽，post-pack 不用动。
   */
  colsLayout?: { equalWidth?: boolean; widths?: { w: number; space?: number }[] }
  /**
   * 节起法与纸型档位号（v0.183）：`w:type/@w:val` 与 `w:pgSz/@w:code`。
   * 两枚都是屏上零兑现的元信息，但写好写回能让 Word 记住「这一节是接着排、
   * 用户选的是 A4 那一格」。包的两个原生槽直接吃这两个值，原样透传不换算。
   */
  sectionType?: string
  paperCode?: string
  /**
   * 页码型别与起始值（v0.170）：`w:pgNumType/@w:fmt|@w:start`。屏上没有分页视图，
   * 页码是域算的，但纸面上「这一节从 iii 开始、用罗马数字」是实打实的设置
   */
  pageNum?: { fmt?: string; start?: number }
}

/**
 * 节属性原文（v0.147）：body 末尾 `w:sectPr` 的 pgSz/pgMar/cols/docGrid，单位仍是缇
 * （与 OOXML 同，不做换算——换算是调用方那一头的事）。
 *
 * 这一族原本由 `docxToDocMeta` 用正则读（正则不进 attr 漏斗，保真账本上是盲区：
 * 读是读了，账上没有）。v0.147 起改由读手（docx-fidelity）走 attr 读、随 `DocxImport`
 * 出来，调用方折成 `PageSetup` 合并进 meta——同一份数只有一个读数出处
 */
export interface DocxSection {
  w?: number
  h?: number
  orient?: 'portrait' | 'landscape'
  margin?: { top?: number; right?: number; bottom?: number; left?: number; header?: number; footer?: number; gutter?: number }
  cols?: number
  colGap?: number
  /** v0.182：不等宽分栏逐栏表（缇原值），与 PageSetup.colsLayout 同形，只往返不屏现 */
  colsLayout?: { equalWidth?: boolean; widths?: { w: number; space?: number }[] }
  docGrid?: { type?: string; linePitch?: number; charSpace?: number }
  /** v0.183：节起法 `w:type/@w:val` 与纸型档位号 `w:pgSz/@w:code`，原值直传只往返 */
  sectionType?: string
  paperCode?: string
  /** 页码型别与起始值（v0.170）：`w:pgNumType` 的两枚属性，原样带回 `PageSetup.pageNum` */
  pageNum?: { fmt?: string; start?: number }
}

/**
 * 节属性原文（缇）→ PageSetup（mm）。与 `docxToDocMeta` 里那条正则腿同口径（尺寸档
 * 判定、分栏缺省回落、一位小数），两腿读的是同一份数——那条腿留给不跑读手的导入路径
 */
export function pageSetupOf(s: DocxSection): PageSetup {
  // 缇 → 毫米留两位（v0.158）：一位小数是**不可逆**的——1800 缇 = 31.7499…（浮点上差一点
  // 到不了 31.75），一位小数截成 31.7，回算只剩 1797；851 缇（15.0105）截成 15.0 回算 850。
  // 两位小数把往返误差压到 0.3 缇以内，取整后都能回到原值。毫米是 UI 上那一栏的单位，
  // 多一位只让显示多一位，语义不变
  const rmm = (v?: number) => (v === undefined ? undefined : Math.round(v * 100) / 100)
  const mm = (t?: number) => (t === undefined || !(t > 0) ? undefined : rmm(t / MM_TWIPS))
  const page: PageSetup = {}
  if (s.pageNum) page.pageNum = { ...s.pageNum }
  // v0.183：两枚都是字面值（不是尺寸），不做 mm / 缇换算
  if (s.sectionType) page.sectionType = s.sectionType
  if (s.paperCode) page.paperCode = s.paperCode
  const pw = mm(s.w)
  const ph = mm(s.h)
  if (pw && ph) {
    const near = (a: number, b: number) => Math.abs(a - b) < 1
    // 横版 A4/Letter 的 pgSz 会写成 297×210 / 279.4×215.9；只有显式 orient=landscape
    // 时才把它认回预设档，否则保持 custom 用 w/h 说话——否则没有 orient 的横版自定件
    // 会被 resolvePage 当成竖版 A4 而翻回去。
    const isA4 = (near(pw, 210) && near(ph, 297)) || (s.orient === 'landscape' && near(pw, 297) && near(ph, 210))
    const isLetter = (near(pw, 215.9) && near(ph, 279.4)) || (s.orient === 'landscape' && near(pw, 279.4) && near(ph, 215.9))
    const size = isA4 ? 'A4' : isLetter ? 'Letter' : 'custom'
    const margin: Partial<PageMargin> = {}
    const tm = mm(s.margin?.top)
    const rm = mm(s.margin?.right)
    const bm = mm(s.margin?.bottom)
    const lm = mm(s.margin?.left)
    if (tm !== undefined) margin.top = tm
    if (rm !== undefined) margin.right = rm
    if (bm !== undefined) margin.bottom = bm
    if (lm !== undefined) margin.left = lm
    page.size = size
    if (size === 'custom') {
      page.w = rmm(pw)
      page.h = rmm(ph)
    }
    if (Object.keys(margin).length) page.margin = margin
  }
  // 方向：Word 的 orient 与宽高比一般同向，两样都说话时以 orient 为准（它是显式声明）
  if (s.orient) page.orient = s.orient
  const g = mm(s.margin?.gutter)
  if (g !== undefined) page.gutter = g
  const hd = mm(s.margin?.header)
  if (hd !== undefined) page.header = hd
  const ft = mm(s.margin?.footer)
  if (ft !== undefined) page.footer = ft
  if (s.cols && s.cols > 1) {
    page.cols = Math.min(4, s.cols)
    const gap = mm(s.colGap)
    if (gap && Math.abs(gap - DEFAULT_COL_GAP) > 0.6) page.colGap = gap
  }
  // v0.182：逐栏表是缇原值，不做 mm 换算（换算误差会写成源件没说过的话）
  if (s.colsLayout) page.colsLayout = s.colsLayout
  if (s.docGrid && Object.keys(s.docGrid).length) page.docGrid = s.docGrid
  return page
}

/** 页码呈现格式：仅影响页脚里的页码域写法（默认 cn=第 N 页，与 v0.30~v0.32 文件兼容） */
export type PageNumberFormat = 'plain' | 'cn' | 'dash' | 'ofTotal'

export const PAGE_NUMBER_FORMATS: { id: PageNumberFormat; label: string }[] = [
  { id: 'plain', label: '1' },
  { id: 'cn', label: '第 1 页' },
  { id: 'dash', label: '- 1 -' },
  { id: 'ofTotal', label: '1 / 3（含总页数）' },
]

// 页码格式的"屏幕/打印"两种渲染：CSS counter 用于 @page margin box，域用于 docx/odt
export function pageNumberParts(f: PageNumberFormat | undefined): { before: string; after: string; total: boolean } {
  switch (f) {
    case 'plain':
      return { before: '', after: '', total: false }
    case 'dash':
      return { before: '- ', after: ' -', total: false }
    case 'ofTotal':
      return { before: '', after: '', total: true }
    default:
      return { before: '第 ', after: ' 页', total: false }
  }
}

export const PAGE_SIZES_MM = { A4: [210, 297], Letter: [215.9, 279.4] } as const
export const DEFAULT_PAGE_MARGIN: PageMargin = { top: 20, right: 22, bottom: 20, left: 22 }
export const DEFAULT_COL_GAP = 8
export const MM_PX = 96 / 25.4

export const MM_TWIPS = 1440 / 25.4

export const PX_TWIP = 15

export function resolvePage(p?: PageSetup): {
  w: number
  h: number
  margin: PageMargin
  cols: number
  colGap: number
  /** 装订线（mm，v0.147）；没写是 undefined——与「装订线 0」不同，后者不占版心 */
  gutter?: number
  /** 页眉/页脚距纸边（mm，v0.147）；没写时写侧按上下边距取小 */
  header?: number
  footer?: number
  orient?: 'portrait' | 'landscape'
  docGrid?: { type?: string; linePitch?: number; charSpace?: number }
  /** v0.183：节起法与纸型档位号，原值透传给包的原生槽 */
  sectionType?: string
  paperCode?: string
  pageNum?: { fmt?: string; start?: number }
  colsLayout?: { equalWidth?: boolean; widths?: { w: number; space?: number }[] }
  /** v0.190：页面边框，原值透传给包的 borders 原生槽 */
  pageBorders?: PageBorders
} {
  const preset = p?.size === 'Letter' ? PAGE_SIZES_MM.Letter : PAGE_SIZES_MM.A4
  let w = p?.size === 'custom' && p.w ? p.w : preset[0]
  let h = p?.size === 'custom' && p.h ? p.h : preset[1]
  // 预设纸型的显式方向：A4/Letter 默认是竖版，横版只换展示宽高，不把 size 改成 custom。
  // 自定义纸型已经用 w/h 说了实际几何，方向不再二次交换（否则导入的横版会再翻一次）。
  if (p?.size !== 'custom' && p?.orient === 'landscape') [w, h] = [h, w]
  const cols = Math.min(4, Math.max(1, Math.round(p?.cols ?? 1)))
  return {
    w,
    h,
    margin: { ...DEFAULT_PAGE_MARGIN, ...p?.margin },
    cols,
    colGap: p?.colGap ?? DEFAULT_COL_GAP,
    ...(p?.gutter !== undefined ? { gutter: p.gutter } : {}),
    ...(p?.header !== undefined ? { header: p.header } : {}),
    ...(p?.footer !== undefined ? { footer: p.footer } : {}),
    ...(p?.orient ? { orient: p.orient } : {}),
    ...(p?.docGrid ? { docGrid: p.docGrid } : {}),
    ...(p?.pageNum ? { pageNum: p.pageNum } : {}),
    ...(p?.colsLayout ? { colsLayout: p.colsLayout } : {}),
    ...(p?.sectionType ? { sectionType: p.sectionType } : {}),
    ...(p?.paperCode ? { paperCode: p.paperCode } : {}),
    ...(p?.pageBorders ? { pageBorders: p.pageBorders } : {}),
  }
}

type ResolvedPage = ReturnType<typeof resolvePage>

/**
 * 版心宽度（twips）：页宽减左右边距，多栏时再扣栏间距按栏数分。
 * 这是「一张表到底有多宽」的唯一一处算法——docx 写侧的等分与界面上的精确列宽都吃它，
 * 两边各算一份迟早会分叉（屏上 1:1、字节里另一套）。
 */
export function contentTwipsOf(pg: ResolvedPage): number {
  const tw = (mm: number) => Math.round(mm * MM_TWIPS)
  return Math.max(
    1,
    Math.floor((tw(pg.w) - tw(pg.margin.left) - tw(pg.margin.right) - tw(pg.colGap) * (pg.cols - 1)) / pg.cols),
  )
}

/** 版心宽度（px 整数，与写侧 gridTw 的 px↔twips 同一处换算） */
export function contentPxOf(pg: ResolvedPage): number {
  return Math.floor(contentTwipsOf(pg) / PX_TWIP)
}

export const TABLE_COND_TYPES = [
  'firstRow',
  'lastRow',
  'firstColumn',
  'lastColumn',
  'band1Vert',
  'band2Vert',
  'band1Horz',
  'band2Horz',
  'nwCell',
  'neCell',
  'swCell',
  'seCell',
] as const
export type TableCondType = (typeof TABLE_COND_TYPES)[number]

/** 一块条件里本体支持的那几样：默认格底纹与格边距住 `w:tcPr`，粗体住 `w:rPr` */
export interface TableCond {
  background?: string
  bold?: boolean
  padTopPx?: number
  padRightPx?: number
  padBottomPx?: number
  padLeftPx?: number
  /** 条件格边框（`w:tcBorders`，住 `w:tcPr` 内）：每条边是 CSS 边框串，与表级 `bdTop` 同格式 */
  borders?: Partial<Record<CellEdge, string>>
  /** 条件行高（`w:trPr`/`w:trHeight`，仅行型条件 firstRow/lastRow/band*Horz 有效）：px；
   *  Word 的 exact（超高裁内容）CSS 表达不了，按最小行高读入并标记 */
  rowHeightPx?: number
  rowHeightExact?: boolean
}

/** 条件格的中文名（Word「表样式」对话框那十二个勾位，band 就是"镶边"） */
export const TABLE_COND_LABEL: Record<TableCondType, string> = {
  firstRow: '首行',
  lastRow: '末行',
  firstColumn: '首列',
  lastColumn: '末列',
  band1Vert: '奇数列',
  band2Vert: '偶数列',
  band1Horz: '奇数行',
  band2Horz: '偶数行',
  nwCell: '左上角',
  neCell: '右上角',
  swCell: '左下角',
  seCell: '右下角',
}

/** 认 `w:type` 那串：Word 写的是 `firstRow` 这种驼峰，大小写差一级也算同一型，返回规范（驼峰）那枚 */
export function asTableCondType(v: string | undefined): TableCondType | undefined {
  if (!v) return undefined
  const low = v.trim().toLowerCase()
  return TABLE_COND_TYPES.find((t) => t.toLowerCase() === low)
}

export interface DocxStyleInfo {
  /** OOXML 的 w:styleId；导出按它写回 w:pStyle/w:rStyle，样式表定义也按它命名 */
  id: string
  name: string
  basedOn?: string
  /** 样式种类（v0.113）：'paragraph'（缺省，旧 meta 无此键）/ 'character' / 'table'（v0.114）/
   * 'list'（b49：ODT 列表符面的专字那一层，只有 `run.font` 而没有任何段落排版——它不进任何写手，
   * 只被 lib/doc-style-css.ts 的 list 枝读成一条 scoped 的 `::marker{font-family}` 规则） */
  kind?: 'paragraph' | 'character' | 'table' | 'list'
  /** 标题级别（1..9，outlineLvl+1），非标题没有 */
  level?: number
  /**
   * 样式元数据三枚（v0.146）：uiPriority 是 Word 样式库里的排序档位（w:uiPriority/@w:val），
   * link 指着配对的反向样式（段落↔字符，w:link/@w:val），customStyle 是「用户自建」标记
   * （w:style/@w:customStyle，onOff——false 是显式关，与没写不同结果）。屏上不兑现，只往返
   */
  uiPriority?: number
  link?: string
  customStyle?: boolean
  /**
   * 样式身份两枚（v0.150）：`w:next/@w:val` 是「回车后接着用哪个样式」（Word 里
   * 「样式→后续段落样式」那一项），`w:rsid/@w:val` 是这份样式定义最后被谁改过（
   * 修订会话号）。两枚都不改屏上排版；rsid 是流水号、屏上零语义，但它在真件里的
   * 字面量不小，且丢了会让 Word 的「合并文档」对不上账，所以照收照写
   */
  next?: string
  rsid?: string
  /**
   * 样式的别名（v0.155）：`w:aliases/@w:val`，逗号分隔的「也叫什么」。Word 的中文名
   * 常挂在这里（样式 id 是英文、面板上显示中文）。屏上不兑现、随补丁往返：丢了只剩英文名
   */
  aliases?: string
  run: {
    font?: string
    /**
     * 主题字体引用名（v0.161）：`w:asciiTheme` / `w:eastAsiaTheme` / `w:hAnsiTheme` /
     * `w:cstheme` 四枚的原值。与 `font`（解析后的具名字体）**同时写回**——只写解析值
     * 等于把「跟着主题走」改成「钉死某套字体」，换主题时文档不再跟着变。
     */
    fontTheme?: { ascii?: string; eastAsia?: string; hAnsi?: string; cs?: string }
    sizePx?: number
    bold?: boolean
    italic?: boolean
    underline?: boolean
    strike?: boolean
    color?: string
  }
  para: {
    align?: string
    marginLeftPx?: number
    marginRightPx?: number
    /**
     * 本层样式 pPr 上**显式写过** `w:ind/@w:left="0"` / `w:right="0"`（v0.185）。
     * Word 里显式 0 是「压掉上一层样式链继承来的缩进」，与「没写」语义不同；
     * 屏上两者都是零缩进，所以 marginLeftPx/marginRightPx 一律不设。这一对布尔
     * 只往返、不上屏，写手按 styleId 在 styles.xml 里把那枚显式 0 补回来。
     */
    indLeftZero?: boolean
    indRightZero?: boolean
    textIndentPx?: number
    lineHeight?: number
    lineRule?: 'auto' | 'exact' | 'atLeast'
    spaceBeforePx?: number
    spaceAfterPx?: number
    /** 大纲级别 0..8：level 存在时恒为 level-1，单列出来是给没有标题名分级的自定义样式用 */
    outlineLevel?: number
  }
  /**
   * 表样式快照（v0.114，仅 kind='table'）：表级那一层说了什么。
   * 边框沿用单元格那套规范串（`"0.67px solid #8899aa"`，`'none'` 是显式无边，缺省是没声明），
   * 六条边分别是外框四边与内部横竖线（`w:tblBorders` 的六个槽）；格边距是 px；
   * align 是整张表的水平位置（`w:jc`），background 是**默认格底纹**（样式自己的 `w:tcPr/w:shd`，
   * 逐格 w:shd 仍优先——与任意层直接格式压样式同一条纪律）。
   */
  table?: {
    bdTop?: string
    bdRight?: string
    bdBottom?: string
    bdLeft?: string
    bdInsideH?: string
    bdInsideV?: string
    padTopPx?: number
    padRightPx?: number
    padBottomPx?: number
    padLeftPx?: number
    align?: string
    background?: string
    /**
     * 条件层（v0.116）：按部位再压一层——首行/末行/首列/末列/奇行偶行/四个角。
     * 每块只管格底纹、格边距与粗体这三样（`w:tcPr/w:shd`、`w:tcPr/w:tcMar`、`w:rPr/w:b`）；
     * 落到哪一格按位置算（见 doc-style-css 的 condRules）。空对象等于没开票：不写它那枚 `w:tblStylePr`。
     */
    cond?: Partial<Record<TableCondType, TableCond>>
    /**
     * 条件层闸门原文（v0.147）：表样式 `w:tblPr/w:tblLook` 的三枚——`val` 是 Word 存的
     * 那份四位闸门原值（十六进制串），`noHBand`/`noVBand` 是隔行/隔列带不套的 onOff。
     * 有它就照抄，没有才由 cond 反推（condLookBits）——反推出来的与原文不一定同
     */
    look?: { val?: string; noHBand?: boolean; noVBand?: boolean }
  }
}

export interface DocProps {
  title?: string
  subject?: string
  creator?: string
  keywords?: string
  description?: string
}

/** 源件没写 core.xml、或手造新文档时的回落值（与历史行为逐字一致） */
export const DEFAULT_DOC_PROPS: DocProps = {
  creator: 'OpenOffices',
  title: 'OpenOffices 文档',
}

export function docPropsOf(meta: { docProps?: DocProps } | undefined): DocProps {
  return { ...DEFAULT_DOC_PROPS, ...(meta?.docProps ?? {}) }
}

export const BUILTIN_STYLE_IDS = /^(Heading[1-6]|Title|Strong|ListParagraph|FootnoteText|EndnoteText|Hyperlink)$/i