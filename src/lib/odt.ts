// ODT（OpenDocument 文本）导出/导入：ProseMirror JSON ⇄ content.xml，零新依赖（JSZip + DOMParser）。
// 范围：批注走 ODF 1.2 的 office:annotation(…annotation-end) 位置配对往返（v0.86）；目录节点不写 ODT；
// 脚注/尾注走 ODF 1.2 的 text:footnote(REFERENCE) 内联写法；
// 图片以 dataURL 内嵌进 Pictures/；页眉页脚/页码走 master-page。

import {
  DEFAULT_COL_GAP,
  detectPageFormat,
  pageNumberParts,
  resolvePage,
  type DocMeta,
  type DocProps,
  type DocComment,
  type DocxStyleInfo,
  type PageMargin,
  type PageBorders,
  type PageSetup,
  type PMNode,
} from './docx'
import { bdAttr, borderParts, CELL_EDGES, cssBorder, rgb2hex, TALIGN_ATTR, type CellEdge } from './cell-style'
import {
  condLadderAppearance,
  condLadderMargin,
  condLadderRowHeight,
  condLookBits,
  mergedTableOf,
  tableEdgeFor,
} from './table-cond'
import { encodeNoteText } from './note-extension'
import { embedHtml, inlineFlatten, unwrapEmbed, type EmbedHtml } from './ole'
import { ruleOf, type LineRule } from './paragraph-style'
import { toLetterSpacingPt } from './char-spacing'

const OD_MIME = 'application/vnd.oasis.opendocument.text'

// mm → ODF 长度字面量（cm 两位小数）
const mm2cm = (mm: number) => `${(mm / 10).toFixed(2)}cm`

/** 页面边框（v0.193）：docx 的 `w:val` 四档 ↔ ODF 的 fo:border 线型 */
const OOXML_TO_ODF_BORDER: Record<string, string> = {
  single: 'solid', dotted: 'dotted', dashed: 'dashed', double: 'double',
}
const ODF_TO_OOXML_BORDER: Record<string, string> = {
  solid: 'single', dotted: 'dotted', dashed: 'dashed', double: 'double',
}
const ODF_LEN_PT: Record<string, number> = { pt: 1, cm: 28.3465, mm: 2.83465 }

/**
 * `PageBorders` → `style:page-layout-properties` 上的属性串。
 * 没设边框就返回空串（默认路径一个属性都不发，别污染没有边框的 .odt）。
 * `w:sz`（八分之一磅）直接除 8 得 pt，四档线型与 `pageBorderCss` 同一套口径；
 * `w:space`（磅）写 ODF 的 fo:padding。屏上是 CSS 近似、ODF 是四边同值，
 * 这两层边界与 docx 链一致。
 */
export function odtPageBorderAttrs(b: PageBorders | undefined): string {
  if (!b) return ''
  const style = OOXML_TO_ODF_BORDER[b.style] ?? 'solid'
  const pt = b.size / 8
  const color = /^[0-9a-fA-F]{6}$/.test(b.color) ? b.color : '000000'
  return `fo:border="${pt}pt ${style} #${color}"` + (b.space ? ` fo:padding="${b.space}pt"` : '')
}

/**
 * ODF 页面边框反解：只认「宽度 + 四档线型 + #rrggbb」这一形，
 * 认不出就返回 undefined（宁可没有边框，也别给模型造一个错档位）。
 * 第三方件常写 cm/mm，按 ODF 换算折回 pt；四边分写时只认 top 那一枚。
 */
export function parseOdtPageBorderAttrs(a: {
  border?: string | null
  borderTop?: string | null
  padding?: string | null
  paddingTop?: string | null
}): PageBorders | undefined {
  const v = (a.border || a.borderTop || '').trim()
  const m = /^([\d.]+)(pt|cm|mm)?\s+(solid|dotted|dashed|double)\s+#([0-9a-fA-F]{6})$/.exec(v)
  if (!m) return undefined
  const len = Number(m[1]) * (ODF_LEN_PT[m[2] || 'pt'] ?? 1)
  if (!Number.isFinite(len) || len <= 0) return undefined
  const out: PageBorders = {
    style: ODF_TO_OOXML_BORDER[m[3]] ?? 'single',
    color: m[4],
    size: Math.max(2, Math.min(96, Math.round(len * 8))),
  }
  const pv = (a.padding || a.paddingTop || '').trim()
  const pm = /^([\d.]+)(pt|cm|mm)?$/.exec(pv)
  if (pm) {
    const space = Math.round(Number(pm[1]) * (ODF_LEN_PT[pm[2] || 'pt'] ?? 1))
    if (Number.isFinite(space) && space > 0 && space <= 31) out.space = space
  }
  return out
}

// CSS px → ODF 长度：缩进写 cm，三位小数以免往返掉精度（32px ≈ 0.847cm）
const px2cm = (px: number) => `${(px / 37.795).toFixed(3)}cm`
// CSS px → ODF 长度：段前段后与绝对行距写 pt（px↔pt 是精确换算，cm 第三位小数就会磨掉零点几 px）
const px2pt = (px: number) => `${Math.round(px * 75) / 100}pt`
/** ODF 承认的四边框线型；inset/outset 之类翻成 solid，至少宽度与颜色还在 */
const ODF_BORDER_STYLE: Record<string, string> = { solid: 'solid', dashed: 'dashed', dotted: 'dotted', double: 'double' }
/** 规范边框串（`1px solid #8899aa`）→ fo:border-* 的值（宽度用 pt：px↔pt 换算是精确的） */
function odtBorder(v: string): string {
  const p = borderParts(v)
  if (!p) return 'none'
  const style = ODF_BORDER_STYLE[p.style] ?? 'solid'
  return `${Math.round(p.px * 75) / 100}pt ${style} ${p.hex}`
}
/**
 * fo:border-* 的值 → 规范边框串。
 * 第三方 ODF 的宽度多写 cm（本应用写 pt），cssBorder 只认 px/pt，故先把长度档位换成 px。
 * 这里不走 len2px：它按整数 px 取整，会把 0.5pt 的细线（0.67px）抬成 1px，
 * 而边框宽度正是往返要保真的量，故保留两位小数。
 */
function odfBorderCss(v: string | null | undefined): string | null {
  if (!v) return null
  const s = v.trim()
  if (!s || s === 'none' || s === 'hidden') return 'none'
  const m = s.match(/^(-?[\d.]+)(cm|mm|in|"|pt|px)?(.*)$/)
  if (!m) return cssBorder(s)
  const n = Number(m[1])
  const unit = m[2] ?? ''
  const px =
    unit === 'mm' ? n * 3.7795
    : unit === 'in' || unit === '"' ? n * 96
    : unit === 'pt' ? (n * 96) / 72
    : unit === 'px' ? n
    : n * 37.795
  return cssBorder(`${Math.round(px * 100) / 100}px${m[3]}`)
}
/** ODF 长度 → CSS px（保留两位小数）；行距/段间距正是往返要保的量，取整会把 0.67px 抬成 1px */
function lenPx(v: string | null | undefined): number | undefined {
  if (!v) return undefined
  const m = v.trim().match(/^(-?[\d.]+)(cm|mm|in|"|pt|px)?$/)
  if (!m) return undefined
  const n = Number(m[1])
  if (!Number.isFinite(n)) return undefined
  const px =
    m[2] === 'mm' ? n * 3.7795
    : m[2] === 'in' || m[2] === '"' ? n * 96
    : m[2] === 'pt' ? (n * 96) / 72
    : m[2] === 'px' ? n
    : n * 37.795
  return Math.round(px * 100) / 100
}
/** ODF 长度 → CSS px；负值照收（悬挂缩进就是负的 fo:text-indent），0 按「没有缩进」 */
function len2px(v: string | null | undefined): number | undefined {
  const px = lenPx(v)
  return px === undefined || px === 0 ? undefined : Math.round(px)
}

/**
 * fo:padding 简写 → 四边各一枚 px，序为 top/right/bottom/left（就是 CELL_EDGES 那一序）。
 * CSS 的折叠规则：1 值四边同，2 值给上下/左右，3 值中间那枚管左右。
 * 任一段不是纯长度就整条算「没说」——混了线型或颜色的串不是边距简写。
 */
function expandPadding(v: string | null | undefined): number[] | undefined {
  if (!v) return undefined
  const parts = v.trim().split(/\s+/).filter(Boolean)
  if (!parts.length || parts.length > 4) return undefined
  const a: number[] = []
  for (const p of parts) {
    const px = lenPx(p)
    if (px === undefined) return undefined
    a.push(px)
  }
  const fold = a.length === 1 ? [0, 0, 0, 0] : a.length === 2 ? [0, 1, 0, 1] : a.length === 3 ? [0, 1, 2, 1] : [0, 1, 2, 3]
  return fold.map((i) => a[i])
}
/** CSS 属性值 → ODF 的 fo:text-align（start/center/end/justify） */
const FO_ALIGN: Record<string, string> = { left: 'start', center: 'center', right: 'end', justify: 'justify' }
/** ODF 的 fo:text-align → CSS 值（本编辑器的 textAlign 属性吃 CSS 词） */
const CSS_ALIGN: Record<string, string> = { start: 'left', center: 'center', end: 'right', justify: 'justify' }

function num(v: unknown): number {
  const n = typeof v === 'number' ? v : Number.parseInt(String(v ?? ''), 10)
  return Number.isFinite(n) ? n : 0
}

/** 数值属性 → 数字；null/NaN 一律算「没声明」。**0 是真值**，所以不能用 num() 或 if(v) 判 */
function owned(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined
}

/**
 * 具名段落样式：它们记的是「这一类段落」的默认排版，不是某一格的直接格式。
 * 本应用把 H1..H4/PC/PQ 和派生的 PSn 一起写进 content.xml 的 automatic-styles，只按"自动样式"分不开，
 * 故按名字排除（PQ 的 fo:border-left 若当成段落边框，导出再开就成了双份）；
 * 第三方文件的具名样式在 styles.xml 的 office:styles 里，读侧另外收。
 */
const FIXED_PARA_STYLES = new Set([
  'Standard',
  'Text_20_Body',
  'Default_20_Paragraph_20_Style',
  'PBK',
  'Header',
  'Footer',
  'PC',
  'PQ',
  'H1',
  'H2',
  'H3',
  'H4',
])

/**
 * CSS 字体列表 → ODF 的拉丁/中日韩两个槽。
 * 'Times New Roman', '宋体' 里前一个是拉丁名、后一个是中文名（保真导入就是这个排法）。
 */
function splitFont(family: string): { latin: string; cjk?: string } {
  const names = family
    .split(',')
    .map((s) => s.trim().replace(/^['"]|['"]$/g, ''))
    .filter(Boolean)
  const cjk = names.find((n) => /[㐀-䶿一-鿿぀-ヿ가-힯]/.test(n))
  return { latin: names.find((n) => n !== cjk) ?? names[0] ?? '', cjk }
}
// ODF 长度字面量 → mm；无法解析回 undefined。单位榜由 Word 门面裁定：同一张纸写成 cm/mm/in/pt/px/pc 六臂纸账相同，em/ex/%、0 与负数一律按「没说」
function cm2mm(v: string | null | undefined): number | undefined {
  if (!v) return undefined
  const m = v.match(/^([\d.]+)\s*(cm|mm|in|"|pt|px|pc)?$/)
  if (!m) return undefined
  const n = Number(m[1])
  if (!Number.isFinite(n) || n <= 0) return undefined
  if (m[2] === 'in') return n * 25.4
  if (m[2] === 'mm') return n
  if (m[2] === 'pt') return (n * 25.4) / 72
  if (m[2] === 'px') return (n * 25.4) / 96
  if (m[2] === 'pc') return (n * 25.4) / 6
  return n * 10
}

function esc(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

/** 列表几何载荷 → 四格原值（逐格 decodeURIComponent，坏转义按原串保形） */
function decodeListGeom(raw: string): string[] {
  return raw.split('|').map((x) => {
    try {
      return decodeURIComponent(x)
    } catch {
      return x
    }
  })
}

/**
 * 下划线三格 ↔ docx 的线型词（v0.225）。ODF 把线型/粗细拆成 style + type + width 三枚，
 * docx 的 `w:u/@w:val` 是一门十八档的枚举（thick/dashedHeavy/dotDash…）；两边共用
 * `data-u` 六格载荷的第一格，所以这里按「看得见的形状」对 nearest 档，不做逐字直译。
 * ODF 的 slash/xslash/plus 在 Word 那门枚举里没有对应物，退 solid（形状不同，但至少线还在）。
 */
const U_ODF_TO_DOCX: Record<string, string> = {
  solid: 'single', thin: 'single', dotted: 'dotted', dashed: 'dash',
  double: 'double', wavy: 'wave', bold: 'thick', thick: 'thick',
  slash: 'single', xslash: 'single', plus: 'single',
}
const U_DOCX_TO_ODF: Record<string, string> = {
  single: 'solid', words: 'solid', dotted: 'dotted', dottedheavy: 'dotted',
  dash: 'dashed', dashedheavy: 'dashed', dashlong: 'dashed', dashlongheavy: 'dashed',
  dotdash: 'dashed', dashdotheavy: 'dashed', dotdotdash: 'dashed', dashdotdotheavy: 'dashed',
  wave: 'wavy', wavyheavy: 'wavy', wavydouble: 'double', double: 'double',
  thick: 'bold', none: 'none',
}

/** ODF 的 underline-color → 载荷两格（屏上色、字面色）；非 hex 的颜色关键词整串保留 */
function uColorPair(c: string | null): [string, string] {
  const v = (c || '').trim()
  if (!v || v.toLowerCase() === 'auto' || v.toLowerCase() === 'font-color') return ['', '']
  const hex = /^#?([0-9a-f]{6})$/i.exec(v)
  // hex 两格都发：屏上色给 charExtra 画 CSS，字面色给写手回写盘的原生槽
  if (hex) return [`#${hex[1].toLowerCase()}`, hex[1].toUpperCase()]
  return ['', v]
}

/**
 * 合并的语言串 → ODF 的 language + country 两枚属性（v0.224）。
 * docx 的 `w:lang` 把语言装一个格（`zh-CN`），ODF 拆两格发；只有尾段长得像地区码
 * （两字母全大写，或 ISO 639-2/UN M.49 的三位数字）才拆，其余形状整串进 language——
 * 宁可保形也不造一枚非法的 fo:country。返回串自带前导空格，调用处直接拼接。
 */
function langPair(langAttr: string, countryAttr: string, tag: string): string {
  const m = /^([A-Za-z]{2,3})[-_]([A-Z]{2}|\d{3})$/.exec(tag.trim())
  if (!m) return ` ${langAttr}="${esc(tag.trim())}"`
  return ` ${langAttr}="${esc(m[1])}" ${countryAttr}="${esc(m[2])}"`
}

/**
 * 文档属性五格 → ODF `meta.xml`（v0.191）。
 *
 * docx 侧 v0.188 已做 `DocMeta.docProps` 的读写链，ODT 侧此前**根本不发
 * meta.xml**——导入别人的 .odt 另存一次，标题/作者/关键词全没。这里走 ODF
 * 标准的 office:document-meta / office:meta，只发非空格（没话说的件不发空元素）；
 * keyword 允许重复多枚，本实现只发一枚整体串，见 README 诚实边界。
 */
export function odtMetaXml(props?: DocProps): string {
  const el = (tag: string, v?: string) => (v ? `<${tag}>${esc(v)}</${tag}>` : '')
  return `<?xml version="1.0" encoding="UTF-8"?>` +
    `<office:document-meta xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" ` +
    `xmlns:dc="http://purl.org/dc/elements/1.1/" ` +
    `xmlns:meta="urn:oasis:names:tc:opendocument:xmlns:meta:1.0" office:version="1.2">` +
    `<office:meta>` +
    el('dc:title', props?.title) +
    el('dc:subject', props?.subject) +
    el('dc:creator', props?.creator) +
    el('meta:keyword', props?.keywords) +
    el('dc:description', props?.description) +
    `</office:meta></office:document-meta>`
}

/** `meta.xml` → 五格。字符串定位，不按标签名编译动态正则；实体按 esc() 的逆序解 */
export function parseOdtMetaProps(xml: string): DocProps | undefined {
  const unesc = (s: string) => s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')
  const grab = (tag: string) => {
    const i = xml.indexOf(`<${tag}`)
    if (i < 0) return ''
    const gt = xml.indexOf('>', i)
    const close = xml.indexOf(`</${tag}>`, gt)
    if (gt < 0 || close < 0) return ''
    return unesc(xml.slice(gt + 1, close)).replace(/\s+/g, ' ').trim()
  }
  const out: DocProps = {}
  const title = grab('dc:title')
  const subject = grab('dc:subject')
  const creator = grab('dc:creator')
  const keywords = grab('meta:keyword')
  const description = grab('dc:description')
  if (title) out.title = title
  if (subject) out.subject = subject
  if (creator) out.creator = creator
  if (keywords) out.keywords = keywords
  if (description) out.description = description
  return Object.keys(out).length ? out : undefined
}

interface ImageEntry {
  file: string
  mime: string
  bytes: Uint8Array
}

const NS =
  'xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" ' +
  'xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" ' +
  'xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" ' +
  'xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0" ' +
  'xmlns:xlink="http://www.w3.org/1999/xlink" ' +
  'xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" ' +
  'xmlns:svg="urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0" ' +
  'xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" ' +
  'xmlns:dc="http://purl.org/dc/elements/1.1/"'

/**
 * 命名表样式按位置展开后给到某一格的那一层（v0.122）。
 * 格子自己的直接格式压在它上面（见 cStyle），所以这里只填"没人喊价"的那些槽。
 * 边框是 CSS 边框串（与节点上的直接格式同格式），边距是 px，bg 是 #rrggbb。
 */
interface CellStyleBase {
  bTop?: string
  bRight?: string
  bBottom?: string
  bLeft?: string
  pTop?: number
  pRight?: number
  pBottom?: number
  pLeft?: number
  bg?: string
}

/** 表样式的格边距四槽 ↔ 四边：`padTopPx` 那一族键名按边拼 */
const PAD_KEY = { top: 'padTopPx', right: 'padRightPx', bottom: 'padBottomPx', left: 'padLeftPx' } as const
/** 边名 → 首字母大写（拼 `bTop`/`pTop` 那一族键，别拼出 `btop`） */
const capEdge = (e: CellEdge) => (e[0].toUpperCase() + e.slice(1)) as 'Top' | 'Right' | 'Bottom' | 'Left'

class OdtBuilder {
  charStyles = new Map<string, string>() // 样式键 JSON → 样式名
  paraStyles = new Map<string, string>() // 段落直接格式键 JSON → 段落自动样式名
  cellStyles = new Map<string, string>() // 单元格样式键 JSON → 自动样式名（ce1…）
  rowStyles = new Map<string, string>() // 行样式键 JSON → 自动样式名（ro1…）
  tableStyles = new Map<string, string>() // 表格样式键 JSON → 自动样式名（TS1…）
  // 键是 `字符 NUL 专字`——只按字符建键就会把「同一枚 ◆ 换一口字体」并成一档
  bulletStyles = new Map<string, { name: string; ch: string; font: string }>()
  images = new Map<string, ImageEntry>() // src → entry
  /** 列表标签几何档（v0.228）：载荷 → 名字；第一层用原几何，更深层沿用写手默认宽度 */
  private listGeomStyles = new Map<string, string>()
  private imageSeq = 0
  private paraSeq = 0
  private cellSeq = 0
  private rowSeq = 0
  private tableSeq = 0
  /** 脚注/尾注各自一套编号与 text:id 前缀（ODF 的 id 要引用与正文两处对上，编号按文档顺序现算） */
  private noteSeq: Record<'footnote' | 'endnote', number> = { footnote: 0, endnote: 0 }
  /** 当前开着的批注（office:annotation…annotation-end 位置配对；cid 变了才关开，atom 节点不打断区间） */
  private openAnn: number | null = null
  /** 已写过区间的 cid：ODT 与 Word 同一条规则——同一 cid 全局只写一组 annotation，续挂段不再重锚 */
  private usedAnn = new Set<number>()

  /**
   * 单元格直接格式（四边边框 + 四边内边距 + 底纹 + 竖排对齐）→ table-cell 家族自动样式。
   * ODF 的表格单元格样式必须走 `style:family="table-cell"`，不能像 HTML 那样写内联。
   * 边框宽度用 pt 而不是 cm：px↔pt 是 ×4/3 的精确换算，cm 保留两位小数会把 1px 变成 1.13px。
   */
  private cStyle(cell: PMNode, base?: CellStyleBase): string {
    const o: Record<string, string> = {}
    for (const edge of CELL_EDGES) {
      // 逐格直接格式优先于表样式展开出来的那一层（与 Word「直接格式压样式」同一条纪律）
      const own = cell.attrs?.[bdAttr(edge)]
      const v = typeof own === 'string' && own ? own : base?.[`b${capEdge(edge)}` as keyof CellStyleBase]
      if (typeof v !== 'string' || !v) continue
      o[`b${edge}`] = v === 'none' ? 'none' : odtBorder(v)
    }
    // 边距走 cm 三位小数：0.001cm = 0.038px，往返误差不到 0.02px，不必像边框那样换 pt。
    // 0 是真值（Word 的上下边距常就是 0），所以那道闸按「有限非负数」而不是按真值判
    for (const edge of CELL_EDGES) {
      const own = cell.attrs?.[`pad${edge[0].toUpperCase()}${edge.slice(1)}`]
      const v =
        typeof own === 'number' && Number.isFinite(own) && own >= 0
          ? own
          : base?.[`p${capEdge(edge)}` as keyof CellStyleBase]
      if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) continue
      o[`p${edge}`] = px2cm(v)
    }
    const ownBg = cell.attrs?.background
    const bg = typeof ownBg === 'string' && ownBg ? ownBg : base?.bg
    if (typeof bg === 'string' && bg) o.bg = bg
    const va = cell.attrs?.vAlign
    if (va === 'top' || va === 'middle' || va === 'bottom') o.va = va
    if (!Object.keys(o).length) return ''
    const key = JSON.stringify(o)
    let name = this.cellStyles.get(key)
    if (!name) {
      name = `ce${++this.cellSeq}`
      this.cellStyles.set(key, name)
    }
    return name
  }

  private cellStyleXml(): string {
    let out = ''
    for (const [key, name] of this.cellStyles) {
      const s = JSON.parse(key) as Record<string, string>
      let tp = ''
      for (const edge of CELL_EDGES) {
        if (s[`b${edge}`]) tp += ` fo:border-${edge}="${esc(s[`b${edge}`])}"`
      }
      for (const edge of CELL_EDGES) {
        if (s[`p${edge}`]) tp += ` fo:padding-${edge}="${s[`p${edge}`]}"`
      }
      if (s.bg) tp += ` fo:background-color="${esc(s.bg)}"`
      if (s.va) tp += ` style:vertical-align="${s.va}"`
      out += `<style:style style:name="${name}" style:family="table-cell"><style:table-cell-properties${tp}/></style:style>`
    }
    return out
  }

  /**
   * 行高（tableRow 的 rowHeight，模型里就是下限语义）→ table-row 家族自动样式。
   * 写 `style:min-row-height` 而不是 `style:row-height`：Word 读 ODT 时把后者一律折成
   * `w:hRule="exact"`（三臂同形），exact 会把比它高的内容裁进行底下——同一段三段内容的格，
   * 不给字面时这行占 44.8 磅，row-height="0.1cm"（=2.83 磅）把它压成 2.85 磅、41.95 磅正文
   * 推进下一行（字节还在，屏上没了）。
   * min-row-height 配 use-optimal-row-height="true" 落的是不带 hRule 的 w:trHeight
   * （OOXML 缺省即 atLeast），Word 门面活口 HeightRule=1，与我们的下限语义同形且不裁。
   */
  private rStyle(row: PMNode, condH?: number): string {
    // 行上没写直接行高时才认条件层那一档（与 docx 侧"先认 direct 再认条件"同序）
    let h = Number(row.attrs?.rowHeight)
    if (!Number.isFinite(h) || h <= 0) h = condH ?? Number.NaN
    if (!Number.isFinite(h) || h <= 0) return ''
    const key = JSON.stringify({ h: Math.round(h * 100) / 100 })
    let name = this.rowStyles.get(key)
    if (!name) {
      name = `ro${++this.rowSeq}`
      this.rowStyles.set(key, name)
    }
    return name
  }

  private rowStyleXml(): string {
    let out = ''
    for (const [key, name] of this.rowStyles) {
      const s = JSON.parse(key) as { h: number }
      out +=
        `<style:style style:name="${name}" style:family="table-row">` +
        `<style:table-row-properties style:min-row-height="${px2cm(s.h)}" style:use-optimal-row-height="true"/>` +
        `</style:style>`
    }
    return out
  }

  /**
   * 表格缩进（Word 的 w:tblInd 那一档）→ table 家族自动样式。
   * ODF 里整张表的左边距就是 `fo:margin-left`，表宽本应用不锁（版式表恒为满宽减缩进），
   * 所以只写 margin-left，导入侧按同一属性读回。
   */
  private tStyle(node: PMNode, al?: string): string {
    const ml = Number(node.attrs?.marginLeft)
    const align = al === 'center' || al === 'right' ? al : ''
    if ((!Number.isFinite(ml) || ml <= 0) && !align) return ''
    const key = JSON.stringify({ ml: Math.round(ml * 100) / 100, al: align })
    let name = this.tableStyles.get(key)
    if (!name) {
      name = `TS${++this.tableSeq}`
      this.tableStyles.set(key, name)
    }
    return name
  }

  private tableStyleXml(): string {
    let out = ''
    for (const [key, name] of this.tableStyles) {
      const s = JSON.parse(key) as { ml: number; al: string }
      // 表样式带了 align 就用它（center/right），否则维持 margins；缩进为 0 时不写 margin-left
      const align = s.al ? `table:align="${s.al}"` : 'table:align="margins"'
      const ml = s.ml > 0 ? ` fo:margin-left="${px2cm(s.ml)}"` : ''
      out +=
        `<style:style style:name="${name}" style:family="table">` +
        `<style:table-properties ${align}${ml}/></style:style>`
    }
    return out
  }

  constructor(private meta?: DocMeta) {}

  /**
   * 命名表样式 → 这一格的展开结果（v0.122）。
   *
   * ODF 没有 Word 那种「条件层」概念，命名表样式的定义（表级六边 / 格边距 / 默认格底纹，
   * 加 `w:tblStylePr` 那十二型）只能在出口这一层**按位置摊成逐格硬格式**再写出去。
   * 阶梯与尊卑一律走 `table-cond` 那批共享函数——与 docx 渲染（docx-fidelity）、CSS 层（doc-style-css）
   * 同源，不会三处各跑一套算法而慢慢跑偏。
   * 这里只填"样式说了话"的槽，格子自己的直接格式由 cStyle 压在上面。
   */
  private cellBase(
    t: NonNullable<DocxStyleInfo['table']>,
    look: Record<string, boolean>,
    ri: number,
    isLastRow: boolean,
    gc: number,
    colspan: number,
    cols: number,
  ): CellStyleBase {
    const cond = t.cond
    const o: Record<string, string | number> = {}
    const app = condLadderAppearance(look, ri, isLastRow, gc, colspan, cols)
    // 边框：表级六边先按位置落（首行吃 bdTop、其余行吃 bdInsideH，竖线同理），条件边框再逐边压上去
    const edges = tableEdgeFor(t, ri, isLastRow, gc, colspan, cols)
    const cEdge: Partial<Record<CellEdge, string>> = {}
    for (const ty of app) {
      const b = cond?.[ty]?.borders
      if (!b) continue
      for (const e of CELL_EDGES) {
        const v = b[e]
        if (v && cEdge[e] === undefined) cEdge[e] = v
      }
    }
    for (const e of CELL_EDGES) {
      const v = cEdge[e] ?? edges[e]
      if (v) o[`b${capEdge(e)}`] = v
    }
    // 底纹：默认格底纹打底，条件底纹取梯子上第一枚说话的那一型（角型压一切）
    let bg = t.background
    for (const ty of app) {
      const c = cond?.[ty]?.background
      if (c) {
        bg = c
        break
      }
    }
    if (bg) o.bg = bg
    // 边距：条件层压表级（表级是样式基座、条件层是再压一层），故先算条件层再让表级兜底。
    // 条件层内部按边距族梯子（行>角>列）逐边先到先得。
    const basePad: Partial<Record<CellEdge, number>> = {}
    if (t.padTopPx !== undefined) basePad.top = t.padTopPx
    if (t.padRightPx !== undefined) basePad.right = t.padRightPx
    if (t.padBottomPx !== undefined) basePad.bottom = t.padBottomPx
    if (t.padLeftPx !== undefined) basePad.left = t.padLeftPx
    const cPad: Partial<Record<CellEdge, number>> = {}
    for (const ty of condLadderMargin(look, ri, isLastRow)) {
      const c = cond?.[ty]
      if (!c) continue
      for (const e of CELL_EDGES) {
        const v = c[PAD_KEY[e]]
        if (v !== undefined && cPad[e] === undefined) cPad[e] = v
      }
    }
    for (const e of CELL_EDGES) {
      const v = cPad[e] ?? basePad[e]
      if (v !== undefined) o[`p${capEdge(e)}`] = v
    }
    return o as CellStyleBase
  }

  /** 这一行的条件行高（仅行型条件带；行上没写直接行高时这一档才上场） */
  private condRowHeight(
    t: NonNullable<DocxStyleInfo['table']>,
    look: Record<string, boolean>,
    ri: number,
    isLastRow: boolean,
  ): number | undefined {
    if (!t.cond || !Object.keys(t.cond).length) return undefined
    for (const ty of condLadderRowHeight(look, ri, isLastRow)) {
      const v = t.cond[ty]?.rowHeightPx
      if (v !== undefined && v > 0) return v
    }
    return undefined
  }

  /**
   * 段落直接格式（对齐 + 缩进 + 行距段距 + 底纹边框）→ 派生自动样式名。
   * ODF 一个段落只认一个 text:style-name，「居中 + 首行缩进两字符」这类组合只能另起一条样式，
   * 父样式指回基础样式（Standard/H1/PQ），同样的组合复用同一个名字。
   * leftAdd：基础样式自带的左边距（PQ 的 0.8cm），节点上的缩进是在它之外的增量。
   * dropLeft：左缩进交给 text:list-style 管（列表项节点上那份多半是从 docx 层级继承来的，再写就是双份）。
   */
  private pStyle(
    node: PMNode,
    base: string,
    opts: { leftAdd?: number; dropLeft?: boolean } = {},
  ): string {
    const align = String(node.attrs?.textAlign ?? '')
    const raw = opts.dropLeft ? 0 : Math.max(0, num(node.attrs?.indentLeft)) + (opts.leftAdd ?? 0)
    const right = Math.max(0, num(node.attrs?.indentRight))
    const first = num(node.attrs?.indentFirst)
    const bl = opts.leftAdd ?? 0
    const lh = owned(node.attrs?.lineHeight)
    const lr = typeof node.attrs?.lineRule === 'string' ? node.attrs.lineRule : ''
    const sb = owned(node.attrs?.spaceBefore)
    const sa = owned(node.attrs?.spaceAfter)
    const bg = typeof node.attrs?.background === 'string' ? node.attrs.background : ''
    const bd: Partial<Record<CellEdge, string>> = {}
    for (const edge of CELL_EDGES) {
      const v = node.attrs?.[bdAttr(edge)]
      if (typeof v === 'string' && v) bd[edge] = v
    }
    // 判空一律用 !== undefined：段后距 0 是"压掉样式那段间距"的真值，用 if 会静默丢掉
    if (
      !align &&
      raw <= bl &&
      !right &&
      !first &&
      lh === undefined &&
      sb === undefined &&
      sa === undefined &&
      !bg &&
      Object.keys(bd).length === 0
    )
      return base
    const key = JSON.stringify({ base, align, left: raw, right, first, bl, lh, lr, sb, sa, bg, bd })
    let name = this.paraStyles.get(key)
    if (!name) {
      name = `PS${++this.paraSeq}`
      this.paraStyles.set(key, name)
    }
    return name
  }

  private paraStyleXml(): string {
    let out = ''
    for (const [key, name] of this.paraStyles) {
      const s = JSON.parse(key) as {
        base?: string
        align?: string
        left?: number
        right?: number
        first?: number
        bl?: number
        lh?: number
        lr?: string
        sb?: number
        sa?: number
        bg?: string
        bd?: Partial<Record<CellEdge, string>>
      }
      let pp = ''
      const align = FO_ALIGN[s.align ?? '']
      if (align) pp += ` fo:text-align="${align}"`
      // 父样式链已经给到的左边距不必重写
      if ((s.left ?? 0) > (s.bl ?? 0)) pp += ` fo:margin-left="${px2cm(s.left ?? 0)}"`
      if (s.right) pp += ` fo:margin-right="${px2cm(s.right)}"`
      if (s.first) pp += ` fo:text-indent="${px2cm(s.first)}"`
      if (s.sb !== undefined) pp += ` fo:margin-top="${px2pt(s.sb)}"`
      if (s.sa !== undefined) pp += ` fo:margin-bottom="${px2pt(s.sa)}"`
      if (s.lh !== undefined) {
        // 倍数写百分比 + proportional；固定值/最小值写 pt，两档在 ODF 里分得清（CSS 分不出）
        pp +=
          ruleOf(s.lh, (s.lr || undefined) as LineRule | undefined) === 'auto'
            ? ` fo:line-height="${Math.round(s.lh * 100)}%" style:line-height="proportional"`
            : ` fo:line-height="${px2pt(s.lh)}" style:line-height="${s.lr === 'atLeast' ? 'minimum' : 'fixed'}"`
      }
      if (s.bg) pp += ` fo:background-color="${s.bg}"`
      for (const edge of CELL_EDGES) {
        const v = s.bd?.[edge]
        if (v) pp += ` fo:border-${edge}="${odtBorder(v)}"`
      }
      out +=
        `<style:style style:name="${name}" style:family="paragraph" style:parent-style-name="${s.base || 'Standard'}">` +
        `<style:paragraph-properties${pp}/></style:style>`
    }
    return out
  }

  private charStyleXml(): string {
    let out = ''
    for (const [key, name] of this.charStyles) {
      const m = JSON.parse(key) as Record<string, unknown>
      let tp = ''
      if (m.bl) tp += ' fo:font-weight="bold"'
      if (m.it) tp += ' fo:font-style="italic"'
      if (m.ul) {
        const raw = typeof m.u === 'string' ? m.u : ''
        if (raw) {
          const [val = 'single', screen = '', lit = ''] = raw.split(';')
          const low = val.toLowerCase()
          const style = U_DOCX_TO_ODF[low] || 'solid'
          const typ = low === 'double' || low === 'wavydouble' ? 'double' : 'single'
          const width = low === 'thick' ? 'bold' : 'auto'
          tp += ` style:text-underline-style="${style}" style:text-underline-type="${typ}" style:text-underline-width="${width}"`
          const col = lit || screen
          if (col) {
            // 六位 hex 补 # 前缀；不依赖捕获组（那玩意儿容易被编辑器/补丁误吞，
            // 上一版就因为丢了括号把 #FF0000 写成 #undefined）
            const isHex = /^#?[0-9a-f]{6}$/i.test(col)
            tp += ` style:text-underline-color="${esc(isHex ? `#${col.replace(/^#/, '')}` : col)}"`
          }
        } else {
          tp += ' style:text-underline-style="solid" style:text-underline-type="single" style:text-underline-width="auto"'
        }
      }
      if (m.st) tp += ' style:text-line-through-style="solid" style:text-line-through-type="single"'
      // 字体族拆拉丁/中日韩两槽；code 与 fam 都写 style:font-name，同元素重复属性会让 XML 解析失败
      const font = m.fam ? splitFont(String(m.fam)) : m.code ? { latin: 'Courier New' } : null
      if (font?.latin) tp += ` style:font-name="${esc(font.latin)}"`
      if (font?.cjk) tp += ` style:font-name-asian="${esc(font.cjk)}"`
      // fontSize 存 px，ODF 习惯 pt
      if (m.sz) tp += ` fo:font-size="${Math.round((Number(m.sz) * 72) / 96)}pt"`
      // 字符间距只走 fo:letter-spacing 这一条通道：Word 16.0 门面认它（character style /
      // paragraph style / styles.xml 具名样式三层都读得到，负数与 cm 也读得到），
      // 而 style:letter-spacing、loext:letter-spacing、loext:letter-spacing-padding|tracking 四写全不进账。
      // 0 在这一头写得出去且 Word 读作缺省（0pt 与无声明同形），与 docx 那一头的「0 落不下」是两笔形状差。
      if (m.ls) tp += ` fo:letter-spacing="${esc(String(m.ls))}"`
      if (m.cl) tp += ` fo:color="${esc(String(m.cl))}"`
      if (m.bg) tp += ` fo:background-color="${esc(String(m.bg))}"`
      // 58%/-25% 是 LibreOffice 自己写上下标时用的偏移档位，跟着它才不会被判成自定义位置
      if (m.sp) tp += ' style:text-position="super 58%"'
      else if (m.sb) tp += ' style:text-position="sub -25%"'
      // locale 三件套（v0.224）：ODF 一个语言拆 language+country 两格发。合并串只在
      // 「尾段是两字母地区码或三位数字码」时才拆（zh-CN → zh + CN）；zh-Hans 这类
      // 变体不拆——塞进 fo:country 是造非法值，整串落 fo:language 让读侧自己保形。
      if (m.lang) tp += langPair('fo:language', 'fo:country', String(m.lang))
      if (m.langEa) tp += langPair('style:language-asian', 'style:country-asian', String(m.langEa))
      if (m.langBidi) tp += langPair('style:language-complex', 'style:country-complex', String(m.langBidi))
      // 复杂文字字号：模型存半点，ODF 习惯 pt（24 半点 → 12pt）
      if (Number(m.szcs) > 0) tp += ` style:font-size-complex="${Number(m.szcs) / 2}pt"`
      // 字符缩放：模型存整数百分比，ODF 发带 % 的字面
      if (Number(m.scale) > 0) tp += ` style:text-scale="${Number(m.scale)}%"`
      out += `<style:style style:name="${name}" style:family="text"><style:text-properties${tp}/></style:style>`
    }
    return out
  }

  /** 一枚自定义符面加一口专字 ↔ 一枚档名：`LB` + 字符码位十六进制（`◆` → `LB25C6`，多字符逐码位以 `-` 相连），
   * 带专字时再接 `_F` + 字体名逐码位十六进制（`Symbol` → `LB25C6_F53-79-6D-62-6F-6C`）。
   * 两段各用 `-` 分组而组间以 `_F` 分界，故 (字符, 字体) 与档名一一对应；同 (字符, 字体) 复用同档。 */
  /**
   * 列表标签几何档（v0.228）：模型上的 `data-oo-listgeom` 载荷 → 一份专属 text:list-style。
   * 只把**第一层**换成源几何，更深层仍用写手默认宽度——载荷本身只有那一层的信息，
   * 拿它铺满整棵嵌套树是拿一层说的话替别层做主（v0.219 的同款纪律）。
   * 名字按载荷去重（同几何的列表共用一档），autoStyles 直接吐出登记好的整段 XML。
   */
  private listGeomStyleName(raw: string, kind: 'bullet' | 'number', ch: string, font: string, fmt: string): string {
    const hit = this.listGeomStyles.get(raw)
    if (hit) return hit
    const name = `LG${this.listGeomStyles.size + 1}`
    const [suffix = '', space = '', minw = '', mode = ''] = decodeListGeom(raw)
    const levels = Array.from({ length: 10 }, (_, i) => i + 1)
      .map((l) => {
        const first = l === 1
        // 没后缀就一枚也不发：自定义档补出默认 "." 等于替源件说话，二次读回载荷首格就变了
        const suf = first && kind === 'number' && suffix ? ` style:num-suffix="${esc(suffix)}"` : ''
        const props =
          (first && space ? ` text:space-before="${esc(space)}"` : '') +
          (first && minw ? ` text:min-label-width="${esc(minw)}"` : '') +
          ` text:list-level-position-and-space-mode="${first && mode ? esc(mode) : 'label-alignment'}"`
        // label-width-and-position 那一档靠上面三枚长度说话，不再挂 label-alignment 子元素
        const align =
          first && mode === 'label-width-and-position'
            ? ''
            : `<style:list-level-label-alignment text:label-followed-by="listtab" fo:text-indent="-0.6cm" fo:margin-left="${(0.6 * l).toFixed(2)}cm"/>`
        const fontAttr = kind === 'bullet' && font ? `<style:text-properties style:font-name="${esc(font)}"/>` : ''
        return kind === 'bullet'
          ? `<text:list-level-style-bullet text:level="${l}" text:bullet-char="${esc(ch)}"><style:list-level-properties${props}>${align}</style:list-level-properties>${fontAttr}</text:list-level-style-bullet>`
          : `<text:list-level-style-number text:level="${l}"${suf} style:num-format="${esc(fmt)}"><style:list-level-properties${props}>${align}</style:list-level-properties></text:list-level-style-number>`
      })
      .join('')
    this.listGeomStyles.set(raw, `<text:list-style style:name="${name}">${levels}</text:list-style>`)
    return name
  }

  private bulletStyleName(ch: string, font: string): string {
    const hit = this.bulletStyles.get(ch + '\u0000' + font)
    if (hit) return hit.name
    const cps = (s: string) => Array.from(s, (c) => (c.codePointAt(0) ?? 0).toString(16).toUpperCase())
    const name = 'LB' + cps(ch).join('-') + (font ? '_F' + cps(font).join('-') : '')
    this.bulletStyles.set(ch + '\u0000' + font, { name, ch, font })
    return name
  }

  private autoStyles(): string {
    const headings = [1, 2, 3, 4]
      .map(
        (l) =>
          `<style:style style:name="H${l}" style:family="paragraph" style:parent-style-name="Standard"><style:text-properties fo:font-size="${22 - l * 3}pt" fo:font-weight="bold" fo:color="#111827"/></style:style>`,
      )
      .join('')
    const pc = `<style:style style:name="PC" style:family="paragraph" style:parent-style-name="Standard"><style:paragraph-properties fo:background-color="#f3f4f6" fo:margin-left="0.4cm"/><style:text-properties style:font-name="Courier New" fo:font-size="9.5pt"/></style:style>`
    const pq = `<style:style style:name="PQ" style:family="paragraph" style:parent-style-name="Standard"><style:paragraph-properties fo:margin-left="0.8cm" fo:border-left="0.06cm solid #d1d5db" fo:padding-left="0.3cm"/></style:style>`
    // 脚注/尾注正文段落：小一号字，Word 与 LO 的脚注文本都短正文两档
    const fn = `<style:style style:name="FN" style:family="paragraph" style:parent-style-name="Standard"><style:text-properties fo:font-size="9pt"/></style:style>`
    const aligns = this.paraStyleXml()
    // 列表档的层：读手按套壳深度取档（见 listShape），自家件的嵌套深度没有上限，
    // 所以这一族要铺满 ODF 世界里的通用宽度——真件 113 枚档里 89 枚铺 1..10、24 枚铺 1..9，
    // 而只铺 1..3 的话第四层往后就查无该层，有序嵌套会被读成项目符。
    const lv = Array.from({ length: 10 }, (_, i) => i + 1)
    const bulletStyle = (name: string, ch: string, font: string) =>
      `<text:list-style style:name="${name}">${lv
        .map(
          (l) =>
            `<text:list-level-style-bullet text:level="${l}" text:bullet-char="${esc(ch)}"><style:list-level-properties text:list-level-position-and-space-mode="label-alignment"><style:list-level-label-alignment text:label-followed-by="listtab" fo:text-indent="-0.6cm" fo:margin-left="${(0.6 * l).toFixed(2)}cm"/></style:list-level-properties>` +
            // 专字发在层元素自己的 `style:text-properties` 上：真件可达 bullet 层 19/19 就住这一枚子档（b45 c2|D）
            (font ? `<style:text-properties style:font-name="${esc(font)}"/>` : '') +
            `</text:list-level-style-bullet>`,
        )
        .join('')}</text:list-style>`
    const lb = bulletStyle('LB', '•', '')
    // 模型里出现过自定义符面才长出来的档：autoStyles 在 blocks 之后求值（见 build），所以这张表已经填满
    const lbCustom = Array.from(this.bulletStyles.values(), (b) => bulletStyle(b.name, b.ch, b.font)).join('')
    const numStyle = (name: string, fmt: string) =>
      `<text:list-style style:name="${name}">${lv
        .map(
          (l) =>
            `<text:list-level-style-number text:level="${l}" style:num-suffix="." style:num-format="${fmt}"><style:list-level-properties text:list-level-position-and-space-mode="label-alignment"><style:list-level-label-alignment text:label-followed-by="listtab" fo:text-indent="-0.7cm" fo:margin-left="${(0.7 * l).toFixed(2)}cm"/></style:list-level-properties></text:list-level-style-number>`,
        )
        .join('')}</text:list-style>`
    // 型别住在档名里而不住在列表身上：`<ol type>` 的那四种字面各有自己的一枚档，
    // 而读手本来就按档取层 ⇒ 写侧发哪枚档，号面就是什么型（PM 的 `attrs.type` 曾一字不吃）。
    const lo =
      numStyle('LO', '1') + numStyle('LA', 'A') + numStyle('La', 'a') + numStyle('LI', 'I') + numStyle('Li', 'i')
    return (
      this.charStyleXml() +
      this.cellStyleXml() +
      this.rowStyleXml() +
      this.tableStyleXml() +
      headings +
      pc +
      pq +
      fn +
      aligns +
      lb +
      lbCustom +
      lo +
      // 列表几何专属档：autoStyles 在 blocks 之后求值（见 build），此刻这张表已经填满
      Array.from(this.listGeomStyles.values()).join('')
    )
  }

  private registerImage(src: string): ImageEntry | null {
    const hit = this.images.get(src)
    if (hit) return hit
    const dm = src.match(/^data:([^;]+);base64,(.*)$/)
    if (!dm) return null
    try {
      const bin = atob(dm[2])
      const bytes = new Uint8Array(bin.length)
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
      const ext =
        dm[1] === 'image/jpeg' ? 'jpg' : dm[1] === 'image/svg+xml' ? 'svg' : (dm[1].split('/')[1] ?? 'png')
      const entry: ImageEntry = { file: `Pictures/odt${++this.imageSeq}.${ext}`, mime: dm[1], bytes }
      this.images.set(src, entry)
      return entry
    } catch {
      return null
    }
  }

  /**
   * 批注区间的开与收：正文/作者来自 meta.comments（author 进 dc:creator，多行正文换 text:line-break，
   * 与脚注正文同一条规则）。ODF 靠 office:name 配对，写上它比只靠位置稳。
   */
  private openAnnEl(cid: number): string {
    const c = this.meta?.comments?.find((x) => x.id === cid)
    const creator = c?.author ? `<dc:creator>${esc(c.author)}</dc:creator>` : ''
    // 批注日期（v0.226）：读手一直把 ODF 1.2 的 `dc:date` 子元素收进 DocComment.date，
    // 写手却只发 dc:creator——另存一次作者还在、时间没了。docx 的批注四枚（id/author/
    // date/initials）里 initials 在 ODF 没有对应槽（dc:creator 是整名），date 有槽就得发。
    const date = c?.date ? `<dc:date>${esc(c.date)}</dc:date>` : ''
    const body = (c?.text ?? '').split('\n').map(esc).join('<text:line-break/>')
    return `<office:annotation office:name="ooc${cid}">${creator}${date}<text:p text:style-name="FN">${body}</text:p></office:annotation>`
  }

  private closeAnnEl(cid: number): string {
    return `<office:annotation-end office:name="ooc${cid}"/>`
  }

  inline(nodes: PMNode[]): string {
    let out = ''
    // 书签（v0.227）：连续挂着同一枚 bookmark mark 的文本节点合成一段 ODF 区间；
    // 点书签由读手用零宽空格 + point 标记承载，写手认出后发回无内容的 text:bookmark。
    let openBm = ''
    const closeBm = () => {
      if (openBm) {
        out += `<text:bookmark-end text:name="${esc(openBm)}"/>`
        openBm = ''
      }
    }
    for (const n of nodes) {
      if (n.type !== 'text') closeBm()
      if (n.type === 'text') {
        const bmRaw = (n.marks ?? []).find((k) => k.type === 'bookmark')?.attrs?.name
        if (typeof bmRaw === 'string' && bmRaw) {
          const cut = bmRaw.lastIndexOf(';')
          const nm = cut >= 0 ? bmRaw.slice(0, cut) : bmRaw
          if (nm) {
            const point = (n.marks ?? []).find((k) => k.type === 'bookmark')?.attrs?.point === true
            if (point && (n.text ?? '') === '\u200b') {
              closeBm()
              out += `<text:bookmark text:name="${esc(nm)}"/>`
              continue
            }
            if (openBm !== nm) {
              closeBm()
              openBm = nm
              out += `<text:bookmark-start text:name="${esc(nm)}"/>`
            }
          }
        } else closeBm()
        const cid = (n.marks ?? []).find((k) => k.type === 'comment')?.attrs?.cid as number | undefined
        if (this.openAnn != null && (!cid || cid !== this.openAnn)) {
          out += this.closeAnnEl(this.openAnn)
          this.openAnn = null
        }
        if (typeof cid === 'number' && cid !== this.openAnn && !this.usedAnn.has(cid)) {
          out += this.openAnnEl(cid)
          this.usedAnn.add(cid)
          this.openAnn = cid
        }
        let inner = esc(n.text ?? '')
        const marks = n.marks ?? []
        const at = (t: string) => marks.find((k) => k.type === t)?.attrs
        const markKey = {
          bl: marks.some((k) => k.type === 'bold'),
          it: marks.some((k) => k.type === 'italic'),
          ul: marks.some((k) => k.type === 'underline'),
          st: marks.some((k) => k.type === 'strike'),
          code: marks.some((k) => k.type === 'code'),
          cl: (at('textStyle')?.color ?? at('color')?.color) as string | undefined,
          bg: at('highlight')?.color as string | undefined,
          fam: (at('textStyle')?.fontFamily ?? at('fontFamily')?.fontFamily) as string | undefined,
          sz: parseInt(String(at('textStyle')?.fontSize ?? at('fontSize')?.fontSize ?? ''), 10) || undefined,
          // 字符间距：模型存规范化 pt 串，这里只认同一份闸（历史 .odoc 里可能是别的写法）。
          // 键名用 ls —— sp 已经被上标占了，两族挤一枚键会互相顶掉。
          ls: toLetterSpacingPt(at('textStyle')?.letterSpacing as string | null | undefined) ?? undefined,
          // ODF 的上下标是一个属性两值（style:text-position="super 58%"），故两个布尔键分开记
          sp: marks.some((k) => k.type === 'superscript'),
          sb: marks.some((k) => k.type === 'subscript'),
          // locale 三件套 / 复杂文字字号 / 字符缩放（v0.224）：docx 读手发成 charExtra mark
          // 的五枚 data-*，此前 ODT 写手不认这枚 mark ⇒ 存 .odt 时整族消失。值域与
          // charStyleXml 的发法一一对应：lang 合并串（zh-CN）在发侧拆回 language+country。
          lang: (at('charExtra')?.lang ?? undefined) as string | undefined,
          langEa: (at('charExtra')?.langEa ?? undefined) as string | undefined,
          langBidi: (at('charExtra')?.langBidi ?? undefined) as string | undefined,
          szcs: (at('charExtra')?.szcs ?? undefined) as number | undefined,
          scale: (at('charExtra')?.scale ?? undefined) as number | undefined,
          // 下划线三格（v0.225）：charExtra 的 data-u 六格载荷原样进键；有载荷时按它
          // 写出线型/粗细/颜色，没载荷时才用旧的 solid/single/auto 死档。
          u: (at('charExtra')?.u ?? undefined) as string | undefined,
        }
        const hasAny = Object.values(markKey).some(Boolean)
        if (hasAny) {
          const key = JSON.stringify(markKey)
          let name = this.charStyles.get(key)
          if (!name) {
            name = `C${this.charStyles.size + 1}`
            this.charStyles.set(key, name)
          }
          inner = `<text:span text:style-name="${name}">${inner}</text:span>`
        }
        const link = at('link')
        const href = link?.href as string | undefined
        if (href) {
          // v0.194：ODF 的 <text:a> 有 xlink:title（链接提示）与
          // office:target-frame-name（目标框架）两枚标准属性，正好对应 docx 的
          // w:tooltip / w:tgtFrame。PM link mark 自带 title/target 两格，
          // 此前 ODT 写手只发 href、读手只读 href，另存一次就把这两枚抹掉了。
          // 只发非空格：没说过的件不写空属性（Office 命名空间已在根声明）。
          const title = typeof link?.title === 'string' && link.title ? ` xlink:title="${esc(link.title)}"` : ''
          const target = typeof link?.target === 'string' && link.target ? ` office:target-frame-name="${esc(link.target)}"` : ''
          inner = `<text:a xlink:type="simple" xlink:href="${esc(href)}"${title}${target}>${inner}</text:a>`
        }
        out += inner
      } else if (n.type === 'hardBreak') {
        closeBm()
        out += '<text:line-break/>'
      } else if (n.type === 'image') {
        const src = (n.attrs?.src as string) ?? ''
        if (!src) continue
        // 宽度属性是像素（UI 设定），换算成 ODF 长度；缺省回退 4.5in
        const pw = Number(n.attrs?.width)
        const wAttr = `svg:width="${Number.isFinite(pw) && pw > 0 ? mm2cm(pw * 25.4 / 96) : '4.5in'}"`
        const ph = Number(n.attrs?.height)
        const hAttr = Number.isFinite(ph) && ph > 0 ? ` svg:height="${mm2cm(ph * 25.4 / 96)}"` : ''
        const entry = this.registerImage(src)
        if (entry) {
          out += `<draw:frame draw:name="${entry.file}" text:anchor-type="as-char" ${wAttr}${hAttr}><draw:image xlink:href="${entry.file}" xlink:type="simple" xlink:show="embed" xlink:actuate="onLoad"/></draw:frame>`
        } else if (!src.startsWith('data:')) {
          out += `<draw:frame text:anchor-type="as-char" ${wAttr}${hAttr}><draw:image xlink:href="${esc(src)}" xlink:type="simple"/></draw:frame>`
        }
      } else if (n.type === 'note') {
        // ODF 1.2：引用与正文是同一段落里相邻的两个元素，靠同一个 text:id 配对。
        // 编号写进 citation 的字面量而不是留空——本导出每次重算文档顺序，所以字面量不会过期，
        // 而只吃字面量的老阅读器（LO 早期版本、一些在线预览）也能显示出圈号。
        const kind: 'footnote' | 'endnote' = n.attrs?.kind === 'endnote' ? 'endnote' : 'footnote'
        const text = typeof n.attrs?.text === 'string' ? n.attrs.text : ''
        const seq = ++this.noteSeq[kind]
        const id = `${kind === 'endnote' ? 'ooen' : 'oofn'}${seq}`
        const ref = kind === 'endnote' ? 'text:endnote-reference' : 'text:footnote-reference'
        const bodyEl = kind === 'endnote' ? 'text:endnote' : 'text:footnote'
        const cite = kind === 'endnote' ? 'text:endnote-citation' : 'text:footnote-citation'
        const body = text.split('\n').map(esc).join('<text:line-break/>')
        out += `<${ref} text:id="${id}"/><${bodyEl} text:id="${id}"><text:p text:style-name="FN"><${cite}>${seq}</${cite}>${body}</text:p></${bodyEl}>`
      } else if (n.content) {
        out += this.inline(n.content)
      }
    }
    closeBm()
    if (this.openAnn != null) {
      out += this.closeAnnEl(this.openAnn)
      this.openAnn = null
    }
    return out
  }

  blocks(nodes: PMNode[]): string {
    let out = ''
    for (const n of nodes) {
      switch (n.type) {
        case 'heading': {
          const level = Math.min(4, Math.max(1, Number(n.attrs?.level ?? 1)))
          const sn = this.pStyle(n, `H${level}`)
          out += `<text:h text:style-name="${sn}" text:outline-level="${level}">${this.inline(n.content ?? [])}</text:h>`
          break
        }
        case 'paragraph': {
          const sn = this.pStyle(n, '')
          out += `<text:p${sn ? ` text:style-name="${sn}"` : ''}>${this.inline(n.content ?? [])}</text:p>`
          break
        }
        case 'codeBlock': {
          const text = (n.content ?? []).map((x) => x.text ?? '').join('')
          out += `<text:p text:style-name="PC">${text.split('\n').map(esc).join('<text:line-break/>')}</text:p>`
          break
        }
        case 'blockquote':
          for (const c of n.content ?? []) {
            if (c.type === 'paragraph') {
              // PQ 自带 0.8cm 左边距：用户再缩进要在这个基础上加，否则派生样式会盖掉引用缩进
              out += `<text:p text:style-name="${this.pStyle(c, 'PQ', { leftAdd: 30 })}">${this.inline(c.content ?? [])}</text:p>`
            } else {
              out += this.blocks([c])
            }
          }
          break
        case 'bulletList': {
          // 符面与专字同住在档名里而不住在列表身上（与 b42 的型别同一条路子）：模型带着它们就注册一枚专属档。
          // 写手不设闸——读侧那枚私有区/引号的取舍归读侧，模型里有什么就发什么。
          // 字符空而字体非空时字体不发：没有符面可挂的一口字族，发出去就是一枚没人读的档。
          const ch = String(n.attrs?.bulletChar ?? '')
          const font = String(n.attrs?.bulletFont ?? '')
          const raw = typeof n.attrs?.listGeom === 'string' && n.attrs.listGeom ? (n.attrs.listGeom as string) : ''
          const name = raw
            ? this.listGeomStyleName(raw, 'bullet', ch || '•', font, '')
            : ch
              ? this.bulletStyleName(ch, font)
              : 'LB'
          out += `<text:list text:style-name="${name}">${this.listItems(n.content ?? [])}</text:list>`
          break
        }
        case 'orderedList': {
          // 型别挑档名、起号写在第一枚项上（LO 真件的写法），两枚都落不了才回 `LO` 而不写起号
          const fmt = String(n.attrs?.type ?? '')
          const st = String(n.attrs?.start ?? '')
          const raw = typeof n.attrs?.listGeom === 'string' && n.attrs.listGeom ? (n.attrs.listGeom as string) : ''
          const name = raw
            ? this.listGeomStyleName(raw, 'number', '', '', fmt || '1')
            : { A: 'LA', a: 'La', I: 'LI', i: 'Li' }[fmt] ?? 'LO'
          const sv = /^-?[0-9]+$/.test(st) && st !== '1' ? st : undefined
          out += `<text:list text:style-name="${name}">${this.listItems(n.content ?? [], sv)}</text:list>`
          break
        }
        case 'table':
          out += this.table(n)
          break
        case 'image':
          // TipTap 允许图片作为顶层节点，包一层段落写出
          out += `<text:p>${this.inline([n])}</text:p>`
          break
        case 'pageBreak':
          // 空段落带 fo:break-before="page"：本段落在新页起始，正文随之续排
          out += `<text:p text:style-name="PBK"/>`
          break
        case 'toc':
          break // 目录是实时汇总节点，ODT 不写占位
        default:
          if (n.content) out += this.blocks(n.content)
      }
    }
    return out
  }

  private listItems(nodes: PMNode[], start?: string): string {
    let out = ''
    for (const li of nodes) {
      if (li.type !== 'listItem') continue
      const inner = (li.content ?? [])
        .map((c) => {
          if (c.type !== 'paragraph') return this.blocks([c])
          const sn = this.pStyle(c, '', { dropLeft: true })
          return `<text:p${sn ? ` text:style-name="${sn}"` : ''}>${this.inline(c.content ?? [])}</text:p>`
        })
        .join('')
      // 起号的家在文档流里而不在档里：ODF 只认第一枚直属项上那一个，写在后面的会被读手当噪声
      const sv = start === undefined || out !== '' ? '' : ` text:start-value="${start}"`
      out += `<text:list-item${sv}>${inner}</text:list-item>`
    }
    return out
  }

  private table(node: PMNode): string {
    const rows = (node.content ?? []).filter((r) => r.type === 'tableRow')
    if (!rows.length) return ''
    // 预铺覆盖矩阵：合并区非左上角格子写 covered 占位（列序与 xlsx/ods 同一套语义）
    const covered = new Set<string>()
    const spans = new Map<string, { cs: number; rs: number }>()
    const grid: { col: number; cell: PMNode }[][] = []
    rows.forEach((row, ri) => {
      const line: { col: number; cell: PMNode }[] = []
      let c = 0
      for (const cell of row.content ?? []) {
        if (cell.type !== 'tableCell' && cell.type !== 'tableHeader') continue
        while (covered.has(`${ri},${c}`)) c++
        const cs = Number(cell.attrs?.colspan ?? 1) || 1
        const rs = Number(cell.attrs?.rowspan ?? 1) || 1
        line.push({ col: c, cell })
        if (cs > 1 || rs > 1) spans.set(`${ri},${c}`, { cs, rs })
        for (let dr = 0; dr < rs; dr++)
          for (let dc = 0; dc < cs; dc++) if (dr || dc) covered.add(`${ri + dr},${c + dc}`)
        c += cs
      }
      grid.push(line)
    })
    // 后续行可能只写到部分列：补齐 covered 占位由 while+set 逻辑自然处理
    // 列数按"最右那一格的右缘"算（跨列的格把右缘推远），条件层的末列判据吃的是这个数
    let cols = 0
    for (const line of grid)
      for (const it of line) {
        const cs = Number(it.cell.attrs?.colspan ?? 1) || 1
        cols = Math.max(cols, it.col + cs)
      }
    // 命名表样式（v0.122）：表节点上的 tStyle 是 w:tblStyle 的身份，样式定义随 meta 带进来。
    // 没套样式时 mergedTableOf 返回空对象，下面的展开自然全空，与改版前逐字同形。
    const t = mergedTableOf(this.meta?.styles, String(node.attrs?.tStyle ?? ''))
    const look = condLookBits(t.cond)
    const hasT = Object.keys(t).length > 0
    const last = grid.length - 1
    // 表级对齐（v0.223）：表自己说的 `talign` 压过命名表样式带的 al（与 docx 侧
    // 「表级直接格式 > 样式层」同一顺序），两处都空时才落 `table:align="margins"`。
    const ts = this.tStyle(
      node,
      node.attrs?.talign === 'center' || node.attrs?.talign === 'right' ? (node.attrs.talign as string) : t.align,
    )
    let out = `<table:table${ts ? ` table:style-name="${ts}"` : ''}>`
    grid.forEach((line, ri) => {
      let rowXml = ''
      // 行右缘不能取「最右那格的**左**边」：末格跨出去的那几列、以及被上一行的纵向合并
      // 整段盖住的尾巴，都不在 line 里，按左边当界会一枚占位都不发。ODF 的格位按行内
      // 元素序算，少了占位格后头的格子就左移一格（v0.222 与 ods.rs 同一条）。
      let rowEnd = 0
      for (const it of line) rowEnd = Math.max(rowEnd, it.col + (spans.get(`${ri},${it.col}`)?.cs ?? 1))
      for (let k = 0; k < cols; k++) if (covered.has(`${ri},${k}`)) rowEnd = Math.max(rowEnd, k + 1)
      let c = 0
      while (c < rowEnd) {
        if (covered.has(`${ri},${c}`)) {
          rowXml += '<table:covered-table-cell/>'
          c++
          continue
        }
        const item = line.find((x) => x.col === c)
        if (!item) {
          rowXml += '<table:table-cell/>'
          c++
          continue
        }
        const sp = spans.get(`${ri},${c}`)
        const colspan = sp?.cs ?? 1
        const base = hasT ? this.cellBase(t, look, ri, ri === last, c, colspan, cols) : undefined
        const cellStyle = this.cStyle(item.cell, base)
        const attrs = `${sp ? ` table:number-columns-spanned="${sp.cs}" table:number-rows-spanned="${sp.rs}"` : ''}${
          cellStyle ? ` table:style-name="${cellStyle}"` : ''
        }`
        const body = (item.cell.content ?? [])
          .map((x) => {
            if (x.type !== 'paragraph') return this.blocks([x])
            const sn = this.pStyle(x, '')
            return `<text:p${sn ? ` text:style-name="${sn}"` : ''}>${this.inline(x.content ?? [])}</text:p>`
          })
          .join('')
        rowXml += `<table:table-cell${attrs}>${body}</table:table-cell>`
        // 跨出去的列各补一枚 covered 占位：`c += colspan` 会把它们整段跳过，
        // 那些位置在 ODF 里就没有格元素了（LibreOffice 自己的输出也是逐枚补）
        for (let k = 1; k < colspan; k++) rowXml += '<table:covered-table-cell/>'
        c += colspan
      }
      const rn = this.rStyle(rows[ri], hasT ? this.condRowHeight(t, look, ri, ri === last) : undefined)
      out += `<table:table-row${rn ? ` table:style-name="${rn}"` : ''}>${rowXml}</table:table-row>`
    })
    out += '</table:table>'
    return out
  }

  private stylesXml(): string {
    const headText = this.meta?.headerText?.trim()
    const headFirstText = this.meta?.headerTextFirst?.trim()
    const footText = this.meta?.footerText?.trim()
    const footFirstText = this.meta?.footerTextFirst?.trim()
    const withHeadPage = this.meta?.headerPageNumber
    const withFootPage = this.meta?.footerPageNumber
    const headPn = pageNumberParts(this.meta?.headerPageNumberFormat ?? this.meta?.pageNumberFormat)
    const footPn = pageNumberParts(this.meta?.footerPageNumberFormat ?? this.meta?.pageNumberFormat)
    // ODF 页码/总页数字段：缓存值写 1 / 3，应用打开后自行重算
    const pageField = `<text:page-number text:select-page="current">1</text:page-number>`
    const totalField = `<text:page-count>3</text:page-count>`
    const pageRun = (pn: { before: string; after: string; total: boolean }): string =>
      `${esc(pn.before)}${pageField}${esc(pn.after)}${pn.total ? ` / ${totalField}` : ''}`
    // v0.355：页眉/页脚串里的 \n 拆成多枚 text:p；页码只跟最后一段，
    // 与 docx 写手同判，避免页码被挤到中间行。
    const hfBody = (
      text: string | undefined,
      withPageNumber: boolean,
      style: 'Header' | 'Footer',
      pn: { before: string; after: string; total: boolean }
    ): string => {
      if (!text && !withPageNumber) return ''
      const lines = text ? text.split(/\r?\n/) : ['']
      return lines
        .map((line, i) => {
          const last = i === lines.length - 1
          if (last && withPageNumber) {
            const body = line ? `${esc(line)} · ${pageRun(pn)}` : pageRun(pn)
            return `<text:p text:style-name="${style}">${body}</text:p>`
          }
          return `<text:p text:style-name="${style}">${esc(line)}</text:p>`
        })
        .join('')
    }
    const footerBody = (text: string | undefined, withPageNumber: boolean): string =>
      hfBody(text, withPageNumber, 'Footer', footPn)
    const headerBody = (text: string | undefined, withPageNumber: boolean): string =>
      hfBody(text, withPageNumber, 'Header', headPn)
    const headerXml = (text: string | undefined, tag = 'header', withPageNumber = false): string => {
      const body = headerBody(text, withPageNumber)
      return body ? `<style:${tag}>${body}</style:${tag}>` : ''
    }
    const footerXml = (body: string, tag = 'footer'): string =>
      body ? `<style:${tag}>${body}</style:${tag}>` : ''
    const master = `<style:master-page style:name="Standard" style:page-layout-name="pm1">${
      headerXml(headText, 'header', !!withHeadPage)
    }${headFirstText ? headerXml(headFirstText, 'header-first', !!withHeadPage) : ''}${footerXml(
      footerBody(footText, !!withFootPage)
    )}${footFirstText ? footerXml(footerBody(footFirstText, !!withFootPage), 'footer-first') : ''}</style:master-page>`
    const stylesNS = NS.split(' ')
      .filter((p) => /office|style|text|fo/.test(p))
      .join(' ')
    const pg = resolvePage(this.meta?.page)
    const borderAttrs = odtPageBorderAttrs(pg.pageBorders)
    const pageProps =
      `<style:page-layout-properties ` +
      `fo:page-width="${mm2cm(pg.w)}" fo:page-height="${mm2cm(pg.h)}" ` +
      // v0.351：ODT 的纸张方向是 page-layout-properties 上的 style:print-orientation；
      // 与 docx 写手同一条判据（显式 orient 优先，没声明时宽>高即横版）。
      (pg.orient === 'landscape' || (pg.orient !== 'portrait' && pg.w > pg.h)
        ? `style:print-orientation="landscape" `
        : '') +
      `fo:margin-top="${mm2cm(pg.margin.top)}" fo:margin-bottom="${mm2cm(pg.margin.bottom)}" ` +
      `fo:margin-left="${mm2cm(pg.margin.left)}" fo:margin-right="${mm2cm(pg.margin.right)}" ` +
      (borderAttrs ? `${borderAttrs} ` : '') +
      `style:num-format="1"/>`
    // 多栏：ODF 的栏数写在 page-layout 的 style:columns，栏分隔子元素个数 = 栏数-1（等宽用 rel-width="*"）
    const columns =
      pg.cols > 1
        ? `<style:columns fo:column-count="${pg.cols}" fo:column-gap="${mm2cm(pg.colGap)}">` +
          `<style:column style:rel-width="*" fo:break-before="auto"/></style:columns>`
        : ''
    return (
      `<?xml version="1.0" encoding="UTF-8"?><office:document-styles ${stylesNS} office:version="1.2">` +
      `<office:styles>` +
      `<style:style style:name="Standard" style:family="paragraph"><style:paragraph-properties fo:margin-top="0cm" fo:margin-bottom="0.2cm"/></style:style>` +
      `<style:style style:name="Text_20_Body" style:family="paragraph" style:parent-style-name="Standard"/>` +
      `<style:style style:name="PBK" style:family="paragraph" style:parent-style-name="Standard"><style:paragraph-properties fo:break-before="page" fo:margin-top="0cm" fo:margin-bottom="0cm"/></style:style>` +
      `<style:style style:name="Header" style:family="paragraph" style:parent-style-name="Standard"><style:paragraph-properties fo:text-align="end"/><style:text-properties fo:font-size="9pt" fo:color="#6b7280"/></style:style>` +
      `<style:style style:name="Footer" style:family="paragraph" style:parent-style-name="Standard"><style:paragraph-properties fo:text-align="center"/><style:text-properties fo:font-size="9pt" fo:color="#6b7280"/></style:style>` +
      `</office:styles>` +
      `<office:automatic-styles><style:page-layout style:name="pm1">${pageProps}${columns}</style:page-layout></office:automatic-styles>` +
      `<office:master-styles>${master}</office:master-styles>` +
      `</office:document-styles>`
    )
  }

  private manifestXml(): string {
    let entries =
      `<manifest:file-entry manifest:full-path="/" manifest:media-type="${OD_MIME}"/>` +
      `<manifest:file-entry manifest:full-path="content.xml" manifest:media-type="text/xml"/>` +
      `<manifest:file-entry manifest:full-path="styles.xml" manifest:media-type="text/xml"/>` +
      `<manifest:file-entry manifest:full-path="meta.xml" manifest:media-type="text/xml"/>`
    for (const e of this.images.values()) {
      entries += `<manifest:file-entry manifest:full-path="${e.file}" manifest:media-type="${e.mime}"/>`
    }
    return `<?xml version="1.0" encoding="UTF-8"?><manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0" manifest:version="1.2">${entries}</manifest:manifest>`
  }

  build(rootContent: PMNode[]): { content: string; styles: string; manifest: string } {
    // 先跑 blocks：charStyles 在行内渲染时才注册，autoStyles 必须后置求值
    const body = this.blocks(rootContent)
    const content =
      `<?xml version="1.0" encoding="UTF-8"?><office:document-content ${NS} office:version="1.2">` +
      `<office:automatic-styles>${this.autoStyles()}</office:automatic-styles>` +
      `<office:body><office:text>${body}</office:text></office:body>` +
      `</office:document-content>`
    return { content, styles: this.stylesXml(), manifest: this.manifestXml() }
  }
}

export async function prosemirrorToOdtBytes(json: PMNode, meta?: DocMeta): Promise<Uint8Array> {
  const { default: JSZip } = await import('jszip')
  const builder = new OdtBuilder(meta)
  const parts = builder.build(json.content ?? [])
  const zip = new JSZip()
  // mimetype 必须为首条且不压缩
  zip.file('mimetype', OD_MIME, { compression: 'STORE' })
  zip.file('META-INF/manifest.xml', parts.manifest)
  zip.file('content.xml', parts.content)
  zip.file('styles.xml', parts.styles)
  // v0.191：文档属性随 .odt 往返（与 docx 的 DocMeta.docProps 同一份模型）
  zip.file('meta.xml', odtMetaXml(meta?.docProps))
  for (const e of builder.images.values()) zip.file(e.file, e.bytes)
  return zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' }) as Promise<Uint8Array>
}

// ———— 导入 ————

interface StyleInfo {
  bold?: boolean
  italic?: boolean
  underline?: boolean
  strike?: boolean
  color?: string
  bg?: string
  mono?: boolean
  fam?: string
  szPx?: number
  /** 字符间距，规范化成 `"Npt"` */
  ls?: string
  sup?: boolean
  sub?: boolean
  /**
   * locale 三件套 + 复杂文字字号 + 字符缩放（v0.224）：
   * docx 读手把 w:lang 三枚发成 `data-lang` / `data-lang-ea` / `data-lang-bidi`、
   * w:szCs 发 `data-szcs`、w:w 发 `data-scale`（`charExtra` mark 接），ODT 侧此前
   * 一枚都不读——打开 .odt 时拼写/断行语言、复杂文字字号、字符缩放整族消失。
   * ODF 把一个语言拆成 language + country 两格发，读时合并成 docx 的 `"zh-CN"` 形状；
   * `szCs` 存半点（12pt → 24），`scale` 存整数百分比（120% → 120）。
   * 三族都屏上不兑现（CSS 无对应物），只往返——与 docx 链同一口径。
   */
  lang?: string
  langEa?: string
  langBidi?: string
  szCs?: number
  scale?: number
  /**
   * 下划线三格（v0.225）：ODF 的 `style:text-underline-style` / `-width` / `-color`
   * 在 docx 链有六格载荷（`data-u` = 线型;屏上色;字面色;主题三枚）。此前 ODT 读手
   * 只读 type/style 两枚同义属性中的一枚，线型细节与颜色整族丢；写手也只发死板的
   * solid/single/auto。这里把三格折成 docx 的线型词与颜色，复用 charExtra 的 u 槽。
   */
  uVal?: string
  uColor?: string
  uColorLit?: string
}

function pick(el: Element, localName: string): Element | null {
  for (const c of Array.from(el.children)) if (c.localName === localName) return c
  return null
}

/**
 * `fo:font-size` 字面 → px；**只吃带单位后缀的字面**。
 * 那枚换算尺（run 级那一枝在 `resolveStyle` 里）是按尾部正则分枝的，`90%` 会一路掉进「其余按 pt 折」
 * 而变成 120px——百分比在规格里是「相对父级字号」，折它需要链上求值次序，是另一笔账而不是这一枝的账。
 * 真件 77 枚段落级链上带字面的 394 段里恰有 5 段踩 `90%`/`130%`（b43 c9 的字面单位榜），
 * 所以这里明确返回 0：单位不认得就不发，也不许它顺手回退到文档默认层（把 90% 换成默认号是假账）。
 */
function fontSizePx(sz: string | null | undefined): number {
  const t = (sz ?? '').trim()
  if (!/(pt|mm|cm|px)$/.test(t)) return 0
  const v = parseFloat(t)
  if (!Number.isFinite(v) || v <= 0) return 0
  return /cm$/.test(t) ? Math.round(v * 37.8) : /mm$/.test(t) ? Math.round(v * 3.78) : /px$/.test(t) ? Math.round(v) : Math.round((v * 96) / 72)
}

/**
 * 表的外壳不是内容而是包装：ODF 1.1 遗留的三枚复数外壳 `table:table-columns`（列集）、
 * `table:table-header-rows` / `table:table-footer-rows`（页首/页尾重复的行集）把自己的孩子挡在表的外面，
 * 而规格里那些孩子就是表自己的列与行，排在宿主序列里外壳所在的那一格（真件 19 张表 251 枚带宽容器的列、
 * 3 枚表头行 78 字因这一层整枚不落，见 b36 c8/c9）。外壳一层不嵌套，故只展一层；
 * 外壳自己带的属性（样式、跨度计数）不吃——本轮只认它「包装」这一件事。
 */
function unwrapTableKids(el: Element): Element[] {
  const out: Element[] = []
  for (const c of Array.from(el.children)) {
    if (c.localName === 'table-columns' || c.localName === 'table-header-rows' || c.localName === 'table-footer-rows') {
      for (const k of Array.from(c.children)) out.push(k)
    } else out.push(c)
  }
  return out
}

/**
 * 列表那一族的包装层：`text:list` 的直接子里除 `text:list-item` 与嵌套 `text:list` 外还有这两型，
 * 规格上它们装的是块（段、标题、更深一层的列表…）而不是列表项——头那些排在本列表所有项之前，
 * 尾那些排之后。名字闸只放这两型：`list-item` 进了这一层就会丢掉 `<li>` 那一格。
 */
const LIST_WRAPPERS = new Set(['list-header', 'list-footer'])

/** 后代里首个指定 local name 的元素（不含自身）：draw:frame 与内容之间还隔着一层的情形 */
function findLocal(el: Element, localName: string): Element | null {
  // v0.181：直接遍历 HTMLCollection 早停，不再先 Array.from 物化整棵子树
  const all = el.getElementsByTagName('*')
  for (let i = 0; i < all.length; i++) if (all[i].localName === localName) return all[i]
  return null
}

/**
 * 一枚 `draw:frame` 的替身说明：`svg:desc`（长描述）与 `svg:title`（短标题）。
 * 只吃框的直接子——规格上题注住这一层，真件 77 枚里带题注的 3 枚也全在直接子上（更深的一枚都没有）。
 * 去首尾空白后为空串的不算账（真件里这样的空元素有 10 枚）。
 */
function frameCaptions(el: Element): { alt: string; title: string } {
  const read = (name: string) =>
    Array.from(el.children)
      .find((c) => c.localName === name)
      ?.textContent?.replace(/\s+/g, ' ')
      .trim() ?? ''
  return { alt: read('desc'), title: read('title') }
}

/** 需要加括号才不歧义的片段（与 docx 侧 ommlLinear 同一条规则，两套标记语言翻成同一种线性写法） */
function mathGrouped(s: string): string {
  return /[\s/^_()+*\-]/.test(s) ? `(${s})` : s
}

const MATH_LEAF = new Set(['mi', 'mn', 'mo', 'mtext', 'ms'])

/**
 * MathML（呈现标记那一层）→ 线性文本。ODF 的公式存在 Objects/objectN/content.xml 里，
 * 本编辑器没有承载结构的节点，至少把字与运算关系留在文档里。
 * `annotation`/`annotation-xml` 里是 StarOffice 源码或 LaTeX 串，不是要显示的文字，一律跳过。
 */
function mathmlLinear(el: Element): string {
  const t = el.localName
  if (t === 'annotation' || t === 'annotation-xml') return ''
  if (MATH_LEAF.has(t)) return el.textContent ?? ''
  const kids = Array.from(el.children)
  const at = (i: number) => (kids[i] ? mathmlLinear(kids[i]) : '')
  switch (t) {
    case 'mfrac':
      return `${mathGrouped(at(0))}/${mathGrouped(at(1))}`
    case 'msup':
      return `${mathGrouped(at(0))}^${at(1)}`
    case 'msub':
      return `${mathGrouped(at(0))}_${mathGrouped(at(1))}`
    case 'msubsup':
      return `${mathGrouped(at(0))}_${mathGrouped(at(1))}^${at(2)}`
    case 'munder':
      return `${mathGrouped(at(0))}_${mathGrouped(at(1))}`
    case 'mover':
      return `${mathGrouped(at(0))}^${at(1)}`
    case 'munderover':
      return `${mathGrouped(at(0))}_${mathGrouped(at(1))}^${at(2)}`
    case 'msqrt':
      return `√(${kids.map(mathmlLinear).join('')})`
    case 'mroot':
      // MathML 的 mroot 是「被开方数在前、次数在后」，与 OOXML 的 m:rad 正好相反
      return `${mathGrouped(at(1))}√(${mathGrouped(at(0))})`
    case 'semantics':
      // semantics 的第一个孩子才是要显示的那份，后面是等价写法与注释
      return kids.length ? mathmlLinear(kids[0]) : ''
    case 'mtable':
      return kids.map(mathmlLinear).join(' ; ')
    case 'mtr':
      return kids.map(mathmlLinear).join(' , ')
    default:
      return kids.map(mathmlLinear).join('')
  }
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

// master-page 的档（`style:header` / `style:footer`）里，规格上住着三种各不相同的东西：
//   ① 作者写的字面——住在一枚枚块容器（`text:p` / `text:h`）里，块与块之间是段界；
//   ② 显式空白——`text:s`（可带 `text:c` 计数）、`text:tab`、`text:line-break`，元素本身没有子文本；
//   ③ 域——`text:page-number` / `text:date` / `text:variable-get` 那一族，其子文本是宿主每次排版现算的缓存。
// `textContent` 把三种吞成一串：段界被抹平（真件 77 枚里 3 件的 meta 出现跨段粘连）、显式空白一个字不现形、
// 缓存则原样上屏（页码与日期就是这一条进来的）。这里按元素走：一枚块容器出一行，行内认得 ②，遇到 ③ 整棵跳过。
// 段界只能落成空格——这两枚串目前唯一的出口是 @page 的 `content:`（DocEditor 走 JSON.stringify，
// 换行与制表在那儿都会变成字面字母），要真·多行得先给 DocMeta 开槽，那是另一轮。
// 名单只按元素名判，故与 `draw:title` / `svg:desc` 同名（图内题注是框外的外账）的那几枚 meta 域
// （title / subject / keywords / description）留在名单外：真件语料里档内一枚都没有，宁可窄而不错。
const HF_FIELD = new Set([
  'page-number',
  'page-count',
  'page',
  'pages',
  'page-name',
  'page-echo',
  'date',
  'time',
  'creation-date',
  'creation-time',
  'modification-date',
  'modification-time',
  'print-date',
  'print-time',
  'editor',
  'language',
  'country',
  'initial-creator',
  'creator',
  'revision-number',
  'publication-mode',
  'supplier',
  'category',
  'abbreviation',
  'subtitle',
  'variable-get',
  'variable-set',
  'user-variable-get',
  'user-variable-set',
  'expression',
  'conditional-text',
  'placeholder',
  'selection',
  'has-change',
  'database-display',
  'database-name',
  'database-row-number',
  'database-row-count',
  'dde-item',
  'dde-location',
  'url',
  'url-field',
  'url-text',
  'chapter',
  'chapter-mark',
  'sequence',
  'script',
])

// 行内取字：XML 排版空白压成一格，作者显式点出来的空白（text:s 的计数、tab、换行）留着
const hfLine = (el: Element): string => {
  let s = ''
  const walk = (n: Node) => {
    for (const k of Array.from(n.childNodes)) {
      if (k.nodeType === 3) {
        s += (k.textContent ?? '').replace(/\s+/g, ' ')
        continue
      }
      if (k.nodeType !== 1) continue
      const e = k as Element
      const t = e.localName
      if (HF_FIELD.has(t)) continue
      if (t === 's') {
        const c = Number(e.getAttribute('text:c') ?? '1')
        s += ' '.repeat(c >= 1 ? Math.min(c, 12) : 1)
        continue
      }
      if (t === 'tab' || t === 'line-break') {
        // v0.355：text:line-break 是段内换行，回读成 \n，别再压成空格
        s += t === 'line-break' ? '\n' : ' '
        continue
      }
      walk(e)
    }
  }
  walk(el)
  return s.replace(/^\s+/, '').replace(/\s+$/, '')
}

const hfText = (el: Element | null | undefined): string => {
  if (!el) return ''
  const lines: string[] = []
  for (const b of Array.from(el.getElementsByTagNameNS('*', '*'))) {
    if (b.localName !== 'p' && b.localName !== 'h') continue
    // v0.355：空段也留一行，否则「A\n\nB」回读会塌成「A\nB」
    lines.push(hfLine(b))
  }
  return lines.join('\n').replace(/^\n+|\n+$/g, '')
}

// 页码档里的作者字面残骸：缓存既已按域元素整棵跳过，「第 页」「- -」「/ 」这类包裹符
// 就没了数字上下文，只能按 token 剥；v0.356 起不再把纯数字当残骸，作者自己的 2024 要留住。
// v0.355：逐行剥，保住多段页眉的 \n。
const stripPageTokens = (t: string) =>
  t
    .split('\n')
    .map((line) =>
      line
        .split(/\s+/)
        .filter((x) => x && x !== '第' && x !== '页' && x !== '共' && x !== '·' && x !== '-' && x !== '/')
        .join(' ')
    )
    .join('\n')

export async function odtToHtml(
  bytes: Uint8Array,
  opts?: { cacheDesc?: boolean },
): Promise<{ html: string; meta: DocMeta; warnings: string[] }> {
  // v0.181：cdoc（content.xml）与 sdoc（styles.xml）此前被
  // `Array.from(getElementsByTagName('*'))` 各物化 3~5 次，每次新建一整份数组。
  // 导入期间这两棵树不再变，各物化一次复用即可；其余子树只查一次，不缓存
  // （给它们挂 WeakMap 是纯亏损）。`cacheDesc: false` 保留改前路径，让 A/B 两腿
  // 同源、只差这一个参数（v0.180 的纪律，不依赖会过期的手工 git archive 副本）。
  /** cdoc / sdoc 是 Document，其余子树是 Element——两者都有 getElementsByTagName */
  const descOf = (el: Element | Document): Element[] => Array.from(el.getElementsByTagName('*'))
  const { default: JSZip } = await import('jszip')
  const zip = await JSZip.loadAsync(bytes)
  const contentText = await zip.file('content.xml')?.async('string')
  if (!contentText) throw new Error('odt 缺少 content.xml')
  const stylesText = (await zip.file('styles.xml')?.async('string')) ?? ''
  const metaText = (await zip.file('meta.xml')?.async('string')) ?? ''
  const parser = new DOMParser()
  const cdoc = parser.parseFromString(contentText, 'text/xml')
  // 解析失败时 DOMParser 不抛错，只给一棵 parsererror 树：不挡的话整篇是"打开了一份空白文档"，
  // 用户看不出是文件坏了；抛出去让界面能说"加载失败：……"
  const perr = cdoc.getElementsByTagName('parsererror')[0]
  if (perr) throw new Error(`content.xml 不是合法的 XML：${(perr.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 160)}`)
  const sdoc = stylesText ? parser.parseFromString(stylesText, 'text/xml') : null

  // 缓存腿预物化两棵树；对照腿（cacheDesc:false）不预物化，保持与改前逐字同形
  const cdocAll = opts?.cacheDesc === false ? null : descOf(cdoc)
  const sdocAll = opts?.cacheDesc === false || !sdoc ? null : descOf(sdoc)
  const allDescOf = (el: Element | Document, cache?: Element[] | null): Element[] => cache ?? descOf(el)

  /** 与 docx 保真导入同一套边界账：同类只记一条，出口写成「文案×N」，显示在状态栏而不是静默丢 */
  const warnCount = new Map<string, number>()
  const warn = (m: string) => warnCount.set(m, (warnCount.get(m) ?? 0) + 1)

  // 批注：文档顺序编号进 DocComment；openCids 记「已开未关」的区间（annotation-end 位置配对弹最后一枚，
  // 跨段续挂——mark 不能跨块，下一段开头要补一枚 span，与 docx 保真导入同一条规则）。
  // 点批注（没有配对 annotation-end 的）进 pointCids：只锚到本段段尾，不跨段续挂。
  const comments: DocComment[] = []
  const openCids: number[] = []
  const pointCids: number[] = []
  const endNames = new Set(
    allDescOf(cdoc, cdocAll)
      .filter((x) => x.localName === 'annotation-end')
      .map((x) => x.getAttribute('office:name') ?? ''),
  )
  // 书签区间（v0.227）：与批注同一套「跨段续挂」——mark 不能跨块，本段开着的书签
  // 段末收 span、下一段开头再开一枚同名 span，名字留在 openBms 里。
  const openBms: string[] = []
  // mark 不能跨块：本段渲染前后把仍开着的区间各补一枚 span（cid 留在 openCids，下一段再开）
  const annWrap = (inner: string) => {
    const pre =
      openBms.map((n) => `<span data-oo-bookmark="${esc(n)};">`).join('') +
      openCids.map((c) => `<span data-oo-comment="${c}">`).join('')
    const post =
      '</span>'.repeat(pointCids.length) +
      '</span>'.repeat(openCids.length) +
      '</span>'.repeat(openBms.length)
    pointCids.length = 0
    return pre + inner + post
  }

  const styles = new Map<string, Element>() // name → style:style / default-style
  /** `text:list-style` 的档表：档名 → 层（`text:level`，1 起）→ 该层的读数。
   * ODF 把这枚记在**每一层**上（`text:list-level-style-number` / `-bullet` 各带自己的 `text:level`；
   * 真件 1,016 枚层元素全是 `text:level` 而 0 枚写 `style:level`，后者是 `text:outline-level-style` 那一族的名字），
   * 一枚档名压成一颗 bool 就把「这一层是编号」当成了「档里有一层是编号」。 */
  /** 一层的读数：`num` 是编号还是项目符号，`fmt` 是 `style:num-format` 的字面（原样），
   * `start` 是 `text:start-value` 的字面，`bullet` 是 `text:bullet-char` 的字面，
   * `font` 是那一层自己的 `style:text-properties@style:font-name` 字面（只有项目符号层吃它）——
   * 「是编号」与「号长什么样」是两件事（b41），「是项目符号」与「符号长什么样」同样是两件事（b44），
   * 「符号长什么样」与「这一枚符该用哪一口字体画」同样是两件事（这一笔）。 */
  /** v0.228：几何四格——`suffix`（编号后缀）、`space`（标签到正文的距离）、
   * `minw`（标签最小宽）、`mode`（定位模式）。ODF 1.2 的合法性核过 RNG：
   * 最小宽叫 `text:min-label-width`，不是 `style:min-label-width`（普查夹具那枚是假红）。 */
  type ListLevel = {
    num: boolean
    fmt: string
    start: string
    bullet: string
    font: string
    suffix: string
    space: string
    minw: string
    mode: string
  }
  const listLevels = new Map<string, Map<number, ListLevel>>()
  /** styles.xml 的 office:styles 里那批具名样式（Text Body、Heading 1…）：它们的排版是文档默认，不是某段的直接格式 */
  const namedStyles = new Set<string>()
  /** 文档默认层那一枚 `fo:font-size` 字面：`style:default-style style:family="paragraph"` 的孩子写的才是「本文档正文多大」，
   * 而下面那趟建表只收 `localName === 'style'`（具名档），所以这一层此前对读手整层不可达（真件 74/77 枚带它，b43 c6）。 */
  let paraDefaultSize = ''
  for (const d of [cdoc, sdoc]) {
    if (!d) continue
    for (const el of allDescOf(d, d === cdoc ? cdocAll : sdocAll)) {
      if (el.localName === 'style') {
        const name = el.getAttribute('style:name')
        if (name && !styles.has(name)) styles.set(name, el)
        if (name && el.parentElement?.localName === 'styles') namedStyles.add(name)
      } else if (el.localName === 'default-style' && el.getAttribute('style:family') === 'paragraph') {
        // 只认 family="paragraph" 那一枚：graphic/table/table-cell 那几枚同带 text-properties 而定的是图与格（c6 的 family 榜）
        const sz = pick(el, 'text-properties')?.getAttribute('fo:font-size')
        if (sz && !paraDefaultSize) paraDefaultSize = sz
      } else if (el.localName === 'list-style') {
        const name = el.getAttribute('style:name')
        if (!name) continue
        const lv = new Map<number, ListLevel>()
        for (const x of allDescOf(el)) {
          const num = x.localName === 'list-level-style-number'
          if (!num && x.localName !== 'list-level-style-bullet') continue
          // 专字只从这一层自己的直接孩子里取：编号层不吃（真件可达 number 层 0/37 带 text-properties，b45 c2|D），
          // 父样式链与档级默认字体也不吃（那是另一族）；asian/complex/generic 三枚同名属性本轮不吃。
          const tp = num ? null : pick(x, 'text-properties')
          const lp = pick(x, 'list-level-properties')
          lv.set(Number(x.getAttribute('text:level') ?? '1') || 1, {
            num,
            fmt: x.getAttribute('style:num-format') ?? '',
            start: x.getAttribute('text:start-value') ?? '',
            bullet: x.getAttribute('text:bullet-char') ?? '',
            font: tp?.getAttribute('style:font-name') ?? '',
            // 列表标签几何（v0.228）：四枚各归各家——后缀在层元素上，另三枚在
            // style:list-level-properties 子元素里（ODF 1.2 RNG 17.19 核过）
            suffix: num ? x.getAttribute('style:num-suffix') ?? '' : '',
            space: lp?.getAttribute('text:space-before') ?? '',
            minw: lp?.getAttribute('text:min-label-width') ?? '',
            mode: lp?.getAttribute('text:list-level-position-and-space-mode') ?? '',
          })
        }
        listLevels.set(name, lv) // 同名档后出现的算赢家——与基座那枚 bool 的 `set` 同一口径
      }
    }
  }

  /** `style:num-format` 的字面里，HTML `<ol type>` 够得着的那四种（`1` 是十进制而不发 type——HTML 默认即它）。 */
  const OL_TYPE = new Set(['A', 'a', 'I', 'i'])
  /** 项目符号层的 `text:bullet-char` ⇒ `<ul>` 上一枚行内 `list-style-type`。
   * 闸管的是「这串字面能不能安全进 CSS 单引号串」：引号与反斜杠会把串截断，
   * C0/C1 控制字符会让整条声明被 CSS 解析器整枚丢掉（发了等于没发，还多一枚假出口）。
   * 私有区（U+E000–U+F8FF）照发（b51 裁定）：c3 证字面活着、b51 的 s1|3.3 量到屏上有墨且字形哈希 ≠ 默认符面，
   * 拒它就把字体那一账一并吞掉（b50 立案）。取舍落在装机面缺字体时的回退形状未量（未量第 2 枚）。
   * 整串仍限 BMP：码点超出 BMP 者不发（本轮语料非 BMP 档枚=0，拒它无成本读数）。
   * 与宿主默认同值（`•`）照发：不发就把「档里写了 •」与「档里没写」两臂读成同一串，尺就没牙了。 */
  const bulletCss = (ch: string): string => {
    if (!ch || /['"\\]/.test(ch)) return ''
    for (const c of Array.from(ch)) {
      const cp = c.codePointAt(0) ?? 0
      if (cp < 0x20 || (cp >= 0x7f && cp <= 0x9f)) return ''
      if (cp > 0xffff) return ''
      // 私有区（U+E000–U+F8FF）放行：b51 量到屏上有墨（s1|3.3 字形哈希 ≠ 默认符面），吞账在这一族上是「不发字符连带不发字体」
    }
    return ` style="list-style-type:'${ch}'"`
  }
  /** 专字（`style:font-name`）走 `data-*` 而**不走行内 `font-family`**：b45 的 S 族量到行内 `font-family`
   * 挂在 `<ul>` 上确实换得出符面字形，但连带把 `li` 正文字族一同拖走（子树 10 对直属 4）；
   * 只换符面不拖正文的那条通道是 `::marker{font-family}` 规则。b47 量到「家在（`styleCssOf`）而形状不含符面族、
   * 且 ODT 读手压根不喂 `meta.styles` 那一层」，b49 把两处一起接上：这一枚属性先记下字体名，
   * 下面 meta 装配把它填成清单里的第四型，规则由 `lib/doc-style-css.ts` 的 list 枝出。
   * 闸与 `bulletCss` 同形（空串、引号与反斜杠、C0/C1 控制符都不发）；字体名可以含空格与中日韩，照吃。 */
  const bulletFonts = new Set<string>()
  const bulletFontAttr = (font: string): string => {
    if (!font || /['"\\]/.test(font)) return ''
    for (const c of Array.from(font)) {
      const cp = c.codePointAt(0) ?? 0
      if (cp < 0x20 || (cp >= 0x7f && cp <= 0x9f)) return ''
    }
    // 唯一写入点：榜与「HTML 里真挂了这枚属性的那些口」天然同致，不必再实现第二道闸
    bulletFonts.add(font)
    return ` data-oo-bullet-font="${escapeHtml(font)}"`
  }
  /** 这一枚 `text:list` 出什么形状：`ol` / `ul` 加 `<ol>` 的两枚可选属性。
   * 层由套壳深度决定（ODF 没有「我是第几层」的属性可指），而嵌套列表通常只在外层点名，
   * 所以无名者向最近的有名祖先借档名，再按自己那一层取读数。落处三档：
   *  - 项目符号、图符、档表查无该层 ⇒ `ul`（b40 那一笔的账），其中项目符号层带得着的 `text:bullet-char`
   *    经 `bulletCss` 上到 `ul` 的行内样式（这一笔的账）；
   *  - 编号层的 `style:num-format` 落不进上面那五种字面（空串、`001, 002, 003, ...` 那种自定义列、
   *    单字符…）⇒ 也 `ul`：门面 f0 在空串那一层报 `ns=255`（ArabicHidden，一位数字都不发），
   *    而自定义列与单字符的号面在 HTML 里没有宿主——造不出号就不装出一个号来；
   *  - `text:start-value` 是整数才发 `start`（含 0 与负数），而它住两家——本 list 第一枚直属
   *    `text:list-item` 上的盖过档里那一层（编号层元素）上的。门面 f0 记这两家的口径不一样：
   *    档级那家把号记进 `at`（`at=3`、`at=0` 都在），项级那家只在号面 `lab` 上兑现
   *    （`lab=7.`／`0.`／`-2.`）而 `at` 照旧报 1 ⇒ 项级那一枚在门面上读不到 `at`，只能读 `lab`。 */
  /** 列表标签几何四格 → 载荷属性（v0.228）：逐格 encodeURIComponent，引号/竖线都进不了属性串 */
  const geomAttrOf = (lv: ListLevel | undefined): string => {
    if (!lv) return ''
    const cells = [lv.suffix, lv.space, lv.minw, lv.mode]
    if (!cells.some(Boolean)) return ''
    return ` data-oo-listgeom="${cells.map((x) => encodeURIComponent(x)).join('|')}"`
  }

  const listShape = (el: Element): { tag: 'ol' | 'ul'; attrs: string } => {
    let name = el.getAttribute('text:style-name') ?? ''
    let level = 1
    for (let n = el.parentElement; n; n = n.parentElement) {
      if (n.localName !== 'list') continue
      level++
      if (!name) name = n.getAttribute('text:style-name') ?? ''
    }
    const lv = listLevels.get(name)?.get(level)
    if (!lv?.num) {
      // 字体属性与字符出口各自过各自的闸：字符那一臂被拒（非 BMP、控制符、引号）不再顺带吞掉字体那一账（b50 立案的吞账落点）
      return {
        tag: 'ul',
        attrs: bulletCss(lv?.bullet ?? '') + bulletFontAttr(lv?.font ?? '') + geomAttrOf(lv),
      }
    }
    if (lv.fmt !== '1' && !OL_TYPE.has(lv.fmt)) return { tag: 'ul', attrs: geomAttrOf(lv) }
    let attrs = (lv.fmt === '1' ? '' : ' type="' + lv.fmt + '"') + geomAttrOf(lv)
    // 文档流点名的起号盖过档里那一层的定义：真件两家都住，而本 list 的第一枚直属项离结果更近
    const itemStart =
      Array.from(el.children).find((c) => c.localName === 'list-item')?.getAttribute('text:start-value') ?? ''
    if (/^-?[0-9]+$/.test(itemStart)) attrs += ' start="' + itemStart + '"'
    else if (/^-?[0-9]+$/.test(lv.start)) attrs += ' start="' + lv.start + '"'
    return { tag: 'ol', attrs }
  }

  const resolveStyle = (name: string | null | undefined, depth = 0): StyleInfo => {
    if (!name || depth > 5) return {}
    const el = styles.get(name)
    if (!el) return {}
    const out: StyleInfo = resolveStyle(el.getAttribute('style:parent-style-name'), depth + 1)
    const tp = pick(el, 'text-properties') ?? el
    if (tp.getAttribute('fo:font-weight') === 'bold') out.bold = true
    if (tp.getAttribute('fo:font-style') === 'italic') out.italic = true
    // 两枚兜底用 `||` 而不是 `??`：`getAttribute` 缺属性时浏览器返回 null、而测试用的
    // `@xmldom/xmldom` 返回空串——`??` 在 xmldom 下整枚兜底失效，于是「只写 -style 不写
    // -type」的合法 ODF（LibreOffice 两个都写，别家不一定）在测试里读不到下划线/删除线，
    // 浏览器里却读得到。用 `||` 让两边量到同一件事（v0.222）。
    const ul = tp.getAttribute('style:text-underline-type') || tp.getAttribute('style:text-underline-style')
    if (ul && ul !== 'none') out.underline = true
    // 下划线三格（v0.225）：线型按 style（word 的斜杠/加号退 solid），type=double 优先；
    // width=bold/thick 只在单线时改线型档（thick），免得覆盖 dotted/dashed 的形状。
    // 载荷形状与 docx 读手逐字一致（六格，后三格主题槽留空），charExtra mark 直接接。
    if (ul && ul !== 'none') {
      const style = (tp.getAttribute('style:text-underline-style') || '').toLowerCase()
      const typ = (tp.getAttribute('style:text-underline-type') || '').toLowerCase()
      const width = (tp.getAttribute('style:text-underline-width') || '').toLowerCase()
      let val = U_ODF_TO_DOCX[style] || (typ === 'double' ? 'double' : 'single')
      if (typ === 'double') val = 'double'
      if ((width === 'bold' || width === 'thick') && val === 'single') val = 'thick'
      const [screen, lit] = uColorPair(tp.getAttribute('style:text-underline-color'))
      out.uVal = val
      if (screen) out.uColor = screen
      if (lit) out.uColorLit = lit
    }
    const lt = tp.getAttribute('style:text-line-through-type') || tp.getAttribute('style:text-line-through-style')
    if (lt && lt !== 'none') out.strike = true
    const color = tp.getAttribute('fo:color')
    if (color && color !== 'inherit') out.color = color
    const pp = pick(el, 'paragraph-properties')
    const bg = tp.getAttribute('fo:background-color') ?? pp?.getAttribute('fo:background-color')
    if (bg && bg !== 'transparent' && bg !== 'inherit') out.bg = bg
    // 字族兜底（v0.222 立案，v0.224 补）：LibreOffice 写 `style:font-name`，但第三方程式
    // 可能只写 `fo:font-family`（CSS 同名的 ODF 化身）。兜底链一律 `||`——`??` 在 xmldom
    // 下对缺属性返回空串、整条失效（教训㊿）。`fo:font-family` 允许带引号的族名（`'Liberation Serif'`），
    // 配对引号剥掉再进 fam。
    const font =
      tp.getAttribute('style:font-name') ||
      tp.getAttribute('fo:font-name') ||
      tp.getAttribute('fo:font-family') ||
      tp.getAttribute('style:font-name-asian')
    if (font && /courier|mono|consolas|menlo/i.test(font)) out.mono = true
    if (font) out.fam = font.replace(/^['"](.*)['"]$/, '$1')
    const sz = tp.getAttribute('fo:font-size')
    if (sz) {
      const v = parseFloat(sz)
      // 导出统一写 pt；宽松兼容 cm/mm 与无前缀（px）写法
      if (Number.isFinite(v) && v > 0)
        out.szPx = /cm$/.test(sz) ? Math.round(v * 37.8) : /mm$/.test(sz) ? Math.round(v * 3.78) : /px$/.test(sz) ? Math.round(v) : Math.round((v * 96) / 72)
    }
    const ls = tp.getAttribute('fo:letter-spacing')
    if (ls) {
      // normal 不是「没声明」而是「说了没有间距」：Word 门面在声明 normal 的词上读 0，整枚不写才跟着祖先那一档；
      // 屏上 normal 与 0pt 等宽，而模型那头只留得下数（parseHTML 把 normal 整枚剥掉），所以这一档落 0pt 而不是落 normal 这个词。
      if (ls.trim().toLowerCase() === 'normal') out.ls = '0pt'
      // pt/px 直接进 char-spacing 那扇门（先折一趟 px 会把 0.05pt 变成 0.0525pt），其余单位走 lenPx 那枝梯子
      let v = toLetterSpacingPt(ls)
      if (!v) {
        const px = lenPx(ls)
        if (px !== undefined) v = toLetterSpacingPt(`${px}px`)
      }
      if (v) out.ls = v
    }
    const pos = tp.getAttribute('style:text-position')
    if (pos) {
      // ODF 一条属性同时表方向与偏移（super 58% / sub -25%），normal 表示回到基线
      const w = pos.trim().toLowerCase()
      out.sup = w.startsWith('super')
      out.sub = w.startsWith('sub')
    }
    // locale 三件套（v0.224）：language + country 是一个语言的两个格，合并成 docx 的
    // `"zh-CN"` 形状（缺国只发语言）；asian/complex 两套对应 w:lang 的 eastAsia/bidi。
    // 屏上不兑现，只随 data-* 往返——与 docx 读手同一口径。
    const langOf = (l: string | null, c: string | null): string => {
      const la = (l || '').trim()
      const co = (c || '').trim()
      return la ? (co ? `${la}-${co}` : la) : ''
    }
    const lang = langOf(tp.getAttribute('fo:language'), tp.getAttribute('fo:country'))
    if (lang) out.lang = lang
    const langEa = langOf(tp.getAttribute('style:language-asian'), tp.getAttribute('style:country-asian'))
    if (langEa) out.langEa = langEa
    const langBidi = langOf(tp.getAttribute('style:language-complex'), tp.getAttribute('style:country-complex'))
    if (langBidi) out.langBidi = langBidi
    // 字符缩放（v0.224）：`style:text-scale` 是百分比，docx 的 `w:w` 同义（120% ↔ 120）。
    // 非正数与不认得的写法按没说走。
    const scale = tp.getAttribute('style:text-scale')
    if (scale) {
      const v = parseFloat(scale)
      if (Number.isFinite(v) && v > 0) out.scale = Math.round(v)
    }
    // 复杂文字字号（v0.224）：`style:font-size-complex` ↔ docx 的 `w:szCs`（半点）。
    // 沿用 run 级字号的同一把单位尺，最后折半点（px → pt ×2）。
    const szc = tp.getAttribute('style:font-size-complex')
    if (szc) {
      const v = parseFloat(szc)
      if (Number.isFinite(v) && v > 0)
        out.szCs = /cm$/.test(szc)
          ? Math.round(v * 37.8 * 1.5)
          : /mm$/.test(szc)
            ? Math.round(v * 3.78 * 1.5)
            : /px$/.test(szc)
              ? Math.round(v * 1.5)
              : Math.round(v * 2)
    }
    return out
  }

  /** 样式名 → 从祖先到自己的样式元素链（派生样式要连父样式一起看） */
  const styleChain = (name: string | null | undefined): Element[] => {
    const out: Element[] = []
    let el = name ? styles.get(name) : undefined
    for (let guard = 0; el && guard < 6; guard++) {
      out.unshift(el)
      el = styles.get(el.getAttribute('style:parent-style-name') ?? '')
    }
    return out
  }

  /** 段落基准字号（px）：沿样式链**自下往上**取第一枚写得着的 `fo:font-size`（自己赢，与 `resolveStyle` 同一方向）；
   * 链走到头也没写才由文档默认层兜底。取到字面而单位不认得（`90%` 那一族）就当「这一层有人定了而定得不吃」，
   * 直接落 0 而不再往上找、也不回退兜底——往上找会把「自己 90% + 父 12pt」读成 12pt，那是一枚没写过的号。 */
  const paraFontSizePx = (name: string | null | undefined, useDefault: boolean): number => {
    const chain = styleChain(name)
    for (let i = chain.length - 1; i >= 0; i--) {
      const raw = pick(chain[i], 'text-properties')?.getAttribute('fo:font-size') ?? ''
      if (!raw) continue
      return fontSizePx(raw)
    }
    return useDefault ? fontSizePx(paraDefaultSize) : 0
  }

  /**
   * 段落基准字号的出口：包一枚 run 级 span。
   * 为什么落 run 而不落块：块上那一枚 `font-size` 进不了编辑器——段落节点是逐属性白名单（`pStyle`/`lineHeight`/
   * `spaceBefore`… 没有 fontSize），实测把 `<p style="font-size:16px">` 过一遍真 schema 与真 `Editor.setContent`
   * 两头都整枚丢，而 `<span style="font-size:16px">` 两头都活得下来（b43 c8 七臂）；docx 那一族的段落基准字号
   * 走的也正是这一枝（`baseRunProps` → `cssOf` 发 run 级 `font-size`）。段内自带的 run 由内层赢，包外层不抢它。
   */
  const baseRunWrap = (name: string | null | undefined, inner: string, useDefault = true): string => {
    if (!inner) return inner
    const px = paraFontSizePx(name, useDefault)
    return px ? `<span style="font-size: ${px}px">${inner}</span>` : inner
  }

  /** 段落直接格式：对齐 + 缩进（本应用把它写成派生自动样式，第三方文件同理） */
  interface ParaFormat {
    align?: string
    leftPx?: number
    rightPx?: number
    firstPx?: number
    /** 行距：倍数（rule=auto）或 px（exact/atLeast） */
    lh?: number
    lr?: LineRule
    sb?: number
    sa?: number
    bg?: string
    bd?: Partial<Record<CellEdge, string>>
  }

  const resolvePara = (name: string | null | undefined): ParaFormat => {
    const out: ParaFormat = {}
    const bd = () => (out.bd ??= {})
    for (const el of styleChain(name)) {
      const pp = pick(el, 'paragraph-properties')
      if (!pp) continue
      const al = pp.getAttribute('fo:text-align')
      if (al) out.align = CSS_ALIGN[al] ?? out.align
      const ml = len2px(pp.getAttribute('fo:margin-left'))
      if (ml !== undefined) out.leftPx = ml
      const mr = len2px(pp.getAttribute('fo:margin-right'))
      if (mr !== undefined) out.rightPx = mr
      const ti = len2px(pp.getAttribute('fo:text-indent'))
      if (ti !== undefined) out.firstPx = ti
      // 下面这几项只从"这一段的样式"取：具名样式（Standard/PQ/H1…）里的那些是整篇的默认，
      // 摊到每一段上就等于把默认值写成直接格式，导出再开会长出一整篇的显式行距
      const sn = String(el.getAttribute('style:name'))
      if (namedStyles.has(sn) || FIXED_PARA_STYLES.has(sn)) continue
      const sh = lenPx(pp.getAttribute('fo:margin-top'))
      if (sh !== undefined) out.sb = sh
      const sv = lenPx(pp.getAttribute('fo:margin-bottom'))
      if (sv !== undefined) out.sa = sv
      const lv = pp.getAttribute('fo:line-height')
      if (lv) {
        const t = lv.trim().toLowerCase()
        if (t.endsWith('%')) {
          const n = Number.parseFloat(t)
          if (Number.isFinite(n) && n > 0) {
            out.lh = Math.round(n) / 100
            out.lr = 'auto'
          }
        } else {
          const px = lenPx(t)
          if (px !== undefined && px > 0) {
            out.lh = px
            // ODF 1.2 的 method 优先；老文件只有 style:line-height（proportional/fixed/minimum/leading）
            const m = (pp.getAttribute('style:line-height-method') ?? pp.getAttribute('style:line-height') ?? '')
              .trim()
              .toLowerCase()
            out.lr = m === 'minimum' ? 'atLeast' : 'exact'
          }
        }
      }
      const bg = pp.getAttribute('fo:background-color')
      if (bg && !/^(auto|transparent|inherit|none)$/.test(bg.trim().toLowerCase())) out.bg = rgb2hex(bg) ?? bg.trim()
      // 四边各一条 fo:border-<edge>，简写 fo:border 是「四边同值」的兜底
      const bs = pp.getAttribute('fo:border')
      for (const edge of CELL_EDGES) {
        const v = odfBorderCss(pp.getAttribute(`fo:border-${edge}`) ?? bs)
        if (v) bd()[edge] = v
      }
    }
    return out
  }

  /**
   * 段落 → 行内 style（textAlign / Indent / ParagraphStyle 三个扩展都按行内样式解析）。
   * minusLeft 是容器本身已经给出的左边距（blockquote 即 PQ 的 0.8cm），只把超出的那一档落成缩进属性。
   */
  const paraStyle = (name: string | null | undefined, minusLeft = 0): string => {
    const p = resolvePara(name)
    const bits: string[] = []
    if (p.align && p.align !== 'left') bits.push(`text-align: ${p.align}`)
    const left = (p.leftPx ?? 0) - minusLeft
    if (left > 0) bits.push(`margin-left: ${left}px`)
    if (p.rightPx) bits.push(`margin-right: ${p.rightPx}px`)
    if (p.firstPx) bits.push(`text-indent: ${p.firstPx}px`)
    if (p.lh !== undefined) bits.push(p.lr === 'auto' || p.lr === undefined ? `line-height: ${p.lh}` : `line-height: ${p.lh}px`)
    // 「最小值」与「固定值」在 CSS 里同为绝对行高，只有 OOXML 分这两档，靠自定义属性带回去
    if (p.lr === 'atLeast') bits.push('--oof-lr: atLeast')
    if (p.sb !== undefined) bits.push(`margin-top: ${p.sb}px`)
    if (p.sa !== undefined) bits.push(`margin-bottom: ${p.sa}px`)
    if (p.bg) bits.push(`background-color: ${p.bg}`)
    for (const edge of CELL_EDGES) {
      const v = p.bd?.[edge]
      if (v) bits.push(`border-${edge}: ${v}`)
    }
    return bits.length ? ` style="${bits.join('; ')}"` : ''
  }

  /**
   * 单元格样式（table-cell 家族）→ td 的行内 style。
   * CellStyle 扩展就是按 border 四边、background-color、vertical-align 这几条行内属性取值的，
   * 而 ODF 侧它们只能住在样式里（表格单元格不给内联），这里就是两者之间的桥。
   */
  const cellStyleCss = (name: string | null | undefined): string => {
    const o: Record<string, string> = {}
    for (const el of styleChain(name)) {
      const tp = pick(el, 'table-cell-properties')
      if (!tp) continue
      // 四边各有一条 fo:border-<edge>，简写 fo:border 是「四边同值」的兜底
      const shorthand = tp.getAttribute('fo:border')
      for (const edge of CELL_EDGES) {
        const v = odfBorderCss(tp.getAttribute(`fo:border-${edge}`) ?? shorthand)
        if (v) o[`border-${edge}`] = v
      }
      const bg = tp.getAttribute('fo:background-color')
      if (bg && !/^(auto|transparent|inherit)$/.test(bg.trim().toLowerCase()))
        o['background-color'] = rgb2hex(bg) ?? bg.trim()
      // 边距：四边各一条 fo:padding-<edge>，fo:padding 简写是兜底（逐边那份压过简写）；0 也上账
      const pd = expandPadding(tp.getAttribute('fo:padding'))
      CELL_EDGES.forEach((edge, i) => {
        const v = lenPx(tp.getAttribute(`fo:padding-${edge}`)) ?? pd?.[i]
        if (v !== undefined && v >= 0) o[`padding-${edge}`] = `${v}px`
      })
      const va = tp.getAttribute('style:vertical-align')?.trim().toLowerCase()
      if (va === 'top' || va === 'bottom') o['vertical-align'] = va
      else if (va === 'middle' || va === 'center') o['vertical-align'] = 'middle'
    }
    return Object.keys(o).length ? ` style="${Object.entries(o).map(([k, v]) => `${k}: ${v}`).join('; ')}"` : ''
  }

  /** 表格样式（table 家族）的 fo:margin-left → 缩进；表宽由 CellStyle 的 renderHTML 自己收 */
  const tableAttrsOf = (name: string | null | undefined): string => {
    let ml: number | undefined
    let al = ''
    for (const el of styleChain(name)) {
      const tp = pick(el, 'table-properties')
      const v = len2px(tp?.getAttribute('fo:margin-left'))
      if (v !== undefined) ml = v
      // 表级对齐（v0.223）：`table:align` 是 ODF 里「整表靠哪边」的那一枚。
      // 此前只读 `fo:margin-left`，一个方向都没读 ⇒ LibreOffice 里居中的表导入后贴左。
      // `margins`（两侧都留版心边距）与 `left` 都和缺省同形，两者不出属性——发了等于
      // 凭空多一枚声明，下游还得再判一次「这是不是默认值」。链上自己赢，子样式说的压父。
      const a = (tp?.getAttribute('table:align') ?? '').toLowerCase()
      if (a === 'center' || a === 'right') al = a
      else if (a === 'left' || a === 'margins') al = ''
    }
    const css = ml && ml > 0 ? ` style="margin-left: ${ml}px"` : ''
    return `${css}${al ? ` ${TALIGN_ATTR}="${al}"` : ''}`
  }

  /**
   * 列样式（table-column 家族）→ 列宽 px。ODF 的列宽不挂在 `<table:table-column>` 元素上，
   * 而是挂在它自己的自动样式里（`style:table-column-properties/@style:column-width`）。
   * 同层的 `style:rel-column-width`（scale / proportional / 正整数百分比）不是长度 ⇒ 按「没说」记，
   * 宽度留给模型与浏览器自己分配。
   */
  const columnWidthPx = (name: string | null | undefined): number | undefined => {
    let w: number | undefined
    for (const el of styleChain(name)) {
      const cp = pick(el, 'table-column-properties')
      const v = lenPx(cp?.getAttribute('style:column-width'))
      if (v !== undefined && v > 0) w = v
    }
    return w
  }

  /**
   * 行样式（table-row 家族）→ 行高 px，出 `<tr style="height: Npx">`（CellStyle 的 rowHeight 就吃这一枚）。
   * ODF 这一头有四枚字面并存，全部收进模型同一枚下限，优先级 row-height > min-row-height >
   * fo:minimum-row-height > fo:min-height（同一枚样式里取先命中的那一档，与 Word 门面
   * 「两档并存时 row-height 压过 minimum」同形；样式链上则后代压过祖先，与其余样式通道一致）。
   * 其中只有 style:row-height 与 style:min-row-height 是 Word 读得进的（fo: 那两枚在它门面 0 进账），
   * 读侧仍放宽是为了第三方文件的现实；row-height 那档在 Word 侧是精确档，读进来按下限记是模型既有裁决。
   */
  const rowHeightPx = (name: string | null | undefined): number | undefined => {
    let h: number | undefined
    for (const el of styleChain(name)) {
      const rp = pick(el, 'table-row-properties')
      if (!rp) continue
      for (const k of ['style:row-height', 'style:min-row-height', 'fo:minimum-row-height', 'fo:min-height']) {
        const v = lenPx(rp.getAttribute(k))
        if (v !== undefined && v > 0) {
          h = v
          break
        }
      }
    }
    return h
  }

  const htmlOfStyle = (si: StyleInfo, inner: string): string => {
    let html = inner
    if (si.mono) html = `<code>${html}</code>`
    // 底色走 `<mark data-color>`：这是 docx 读手（`docx-fidelity.ts`）发的同一枚形状，
    // TipTap 的 Highlight 只按 `<mark>` 解析。此前这里发的是行内 `background-color` 的
    // `<span>`，schema 认不出 ⇒ 高亮在「HTML → 模型」那一步就没了（写手侧一直是好的，
    // `charStyleXml` 会把 highlight mark 的色写成 `fo:background-color`，两头对不上）。
    if (si.bg)
      html = `<mark data-color="${si.bg}" style="background-color: ${si.bg}; color: inherit">${html}</mark>`
    const css: string[] = []
    if (si.fam) css.push(`font-family: ${si.fam}`)
    if (si.szPx) css.push(`font-size: ${si.szPx}px`)
    if (si.color) css.push(`color: ${si.color}`)
    if (si.ls) css.push(`letter-spacing: ${si.ls}`)
    // 字体族/字号/字色/字距同挂 textStyle mark，必须合成一个 span，不能嵌套两层同类 mark。
    // locale 三件套/复杂文字字号/字符缩放（v0.224）也搭同一枚 span——它们没有 CSS 形状，
    // 走 data-* 由 charExtra mark 接（与 docx 读手发的形状逐字相同）；只有 data 没有 css
    // 时 span 照发（style 为空串合法），否则语言在「HTML → 模型」那一步就没车坐。
    const dataAttrs =
      (si.lang ? ` data-lang="${esc(si.lang)}"` : '') +
      (si.langEa ? ` data-lang-ea="${esc(si.langEa)}"` : '') +
      (si.langBidi ? ` data-lang-bidi="${esc(si.langBidi)}"` : '') +
      (si.szCs != null ? ` data-szcs="${si.szCs}"` : '') +
      (si.scale != null ? ` data-scale="${si.scale}"` : '') +
      // 下划线三格（v0.225）：与 docx 读手同一枚 data-u 六格载荷，charExtra mark 接住后
      // 屏上会画出线型与颜色（`<u>` 保留 underline mark 的语义，不另造一套 CSS）。
      (si.uVal ? ` data-u="${esc([si.uVal, si.uColor ?? '', si.uColorLit ?? '', '', '', ''].join(';'))}"` : '')
    if (css.length || dataAttrs) html = `<span style="${css.join('; ')}"${dataAttrs}>${html}</span>`
    if (si.strike) html = `<s>${html}</s>`
    if (si.underline) html = `<u>${html}</u>`
    if (si.italic) html = `<em>${html}</em>`
    if (si.bold) html = `<strong>${html}</strong>`
    // 上下标套在最外层：superscript/subscript 是独立 mark，与加粗同层不会互相吞掉
    if (si.sup) html = `<sup>${html}</sup>`
    else if (si.sub) html = `<sub>${html}</sub>`
    return html
  }

  /**
   * 脚注/尾注正文表：`text:id` → 正文元素。
   * 三种外壳都收：ODF 1.2 的 `text:footnote` / `text:endnote`，与旧版（ODF 1.0/1.1、一些转换器）
   * 的单一 `text:note`（靠 `text:note-class` 分辨类型，正文再套一层 `text:note-body`）。
   * 建全表而不是"找下一个兄弟"：引用与正文按规范相邻，但第三方文件里位置未必守规矩。
   */
  const noteBodies = new Map<string, Element>()
  // 同一趟预扫里收「被独立引用枚配走的那些 id」：老式内联锚要不要自己出正文，取决于本件有没有别处已经在配它
  const refClaimed = new Set<string>()
  for (const el of allDescOf(cdoc, cdocAll)) {
    if (el.localName === 'footnote-reference' || el.localName === 'endnote-reference' || el.localName === 'note-reference') {
      const id = el.getAttribute('text:id')
      if (id) refClaimed.add(id)
      continue
    }
    if (el.localName === 'footnote' || el.localName === 'endnote' || el.localName === 'note') {
      const id = el.getAttribute('text:id')
      if (id && !noteBodies.has(id)) noteBodies.set(id, el)
    }
  }

  /**
   * 索引壳的名字族（ODF §2.1.4 的七型）：壳自己是一枚**块容器**，正文住在 `text:index-body` 那一层。
   * 文档流与注正文两处同吃这一族，所以名单只写这一处（撤一名就两处一起哑）。
   * `text:<名>-source`、`text:index-title-template`、`text:bibliography-entry-template` 是**生成规格**不吃：
   * 真件里 source 的 `index-title-template` 自己就带一枚 `text:p`（c3），吃了它就是拿模板当正文、多出双份。
   */
  const INDEX_SHELLS = [
    'table-of-content',
    'bibliography',
    'alphabetical-index',
    'illustration-index',
    'object-index',
    'list-of-table-index',
    'user-index',
  ]
  /** 壳的正文容器：异形件（标题与条目直接挂在壳下）没有这一枚 ⇒ 整壳不吃，而不是把壳的孩子当块 */
  const indexBodyOf = (el: Element): Element | null => pick(el, 'index-body')

  /**
   * 注正文按文档顺序摊成行：`p`/`h` 各一行，`list` 递归进 `list-item`（真件 ooo77837-1 的 13 字住这一层，
   * 而主文对同一形状本来就有出口）。index 壳与主文同吃（b37 前这里写的是「明不吃」——当时主文对这些壳
   * 出的字=0，那正是缺口本身而不是理由；真件 3 枚壳里 2 枚住注体、568 字走的就是这一枝）。
   */
  function noteBlockLines(holder: Element): string[] {
    const lines: string[] = []
    for (const c of Array.from(holder.children)) {
      if (c.localName === 'p' || c.localName === 'h') lines.push(notePlainText(c))
      else if (c.localName === 'list') {
        for (const k of Array.from(c.children)) {
          // 头尾包装层在注里同样是包装（块界的账与主文同一口径），摊一层进注的行序列
          if (k.localName === 'list-item' || k.localName === 'list' || LIST_WRAPPERS.has(k.localName))
            lines.push(...noteBlockLines(k))
        }
      }
      // 壳的孩子不属于注，属于壳里那一枚 index-body（生成规格在这一层照旧不出账）
      else if (INDEX_SHELLS.includes(c.localName)) {
        const body = indexBodyOf(c)
        if (body) lines.push(...noteBlockLines(body))
      } else if (c.localName === 'index-title') lines.push(...noteBlockLines(c))
    }
    return lines
  }

  /** 正文元素内的段落文本（不含 citation 的那个数字）；段间与段内换行都归一成 \n，与 docx 侧同一套约定 */
  function noteBodyText(body: Element): string {
    const holder = Array.from(body.children).find((c) => c.localName === 'note-body') ?? body
    const lines = noteBlockLines(holder)
    // 一枚认得的块都没有才整体兜底（真语料 c1 兜底路径 0 枚撞，这一枝只是给异形件留的门）
    return (lines.length ? lines : [notePlainText(holder)]).join('\n')
  }

  function notePlainText(el: Element): string {
    let s = ''
    for (const c of Array.from(el.childNodes)) {
      if (c.nodeType === 3) s += c.nodeValue ?? ''
      else if (c.nodeType === 1) {
        const e = c as Element
        // citation 里是字面编号（老格式必须写），跟着正文读就会漏进用户文字
        if (/(^|-)citation$/.test(e.localName)) continue
        if (e.localName === 's') s += ' '.repeat(Math.max(1, Number(e.getAttribute('text:c') ?? 1)))
        else if (e.localName === 'tab') s += '    '
        else if (e.localName === 'line-break') s += '\n'
        else s += notePlainText(e)
      }
    }
    return s
  }

  /** 标记节点：正文只进 data 属性，序号交给 CSS counter（与 docx 保真导入写的完全同一个 span） */
  function noteSpanHtml(kind: 'footnote' | 'endnote', text: string): string {
    // 先编码换行（属性值里的 LF 会被解析器归一成空格），再转义 & < > "
    const a = encodeNoteText(text)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
    return `<span class="doc-note" data-oo-note-kind="${kind}" data-oo-note-text="${a}"></span>`
  }

  /**
   * 嵌入对象摊出来的**块级**正文。draw:frame 住在段落里，而表格一类必须是块（段内嵌表会被
   * ProseMirror 的内容表达式整块丢掉，等于字又没了），所以先攒在这里，由产出段落的那几处接在
   * 自己后面成为兄弟块。单元格里的对象不攒：改走 inlineFlatten 压成行文本。
   */
  const embedBlocks: string[] = []
  let inCell = 0
  const tail = (): string => embedBlocks.splice(0).join('')

  const imgCache = new Map<string, Promise<string>>()
  const imageDataUrl = (href: string): Promise<string> => {
    if (href.startsWith('data:')) return Promise.resolve(href)
    const hit = imgCache.get(href)
    if (hit) return hit
    const p = (async () => {
      const f = zip.file(href.replace(/^\.\//, ''))
      if (!f) return ''
      const b = await f.async('base64')
      const ext = href.split('.').pop()?.toLowerCase() ?? 'png'
      const mime = ext === 'svg' ? 'image/svg+xml' : ext === 'jpg' ? 'image/jpeg' : `image/${ext}`
      return `data:${mime};base64,${b}`
    })()
    imgCache.set(href, p)
    return p
  }

  /** 嵌入对象的正文：公式部件（Objects/objectN/content.xml）里有 MathML，其它对象没有可读文字 */
  const objectText = async (href: string): Promise<string> => {
    const base = href.replace(/^\.\//, '').replace(/\/$/, '')
    for (const p of [`${base}/content.xml`, base]) {
      const f = zip.file(p)
      if (!f) continue
      const doc = parser.parseFromString(await f.async('string'), 'text/xml')
      const root = doc.documentElement
      if (!root || doc.querySelector('parsererror')) continue
      // 只认有呈现标记的那类；剩下是 StarOffice 源码或二进制注释，塞进正文等于凭空造字
      if (allDescOf(root).some((x) => MATH_LEAF.has(x.localName))) return mathmlLinear(root)
      return ''
    }
    return ''
  }

  /** office:mime-type → 一个带扩展名的名字：unwrapEmbed 的主判据是魔数，扩展名只用来补文本与 CSV 那两类 */
  const MIME_NAME: Record<string, string> = {
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'doc.docx',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'sheet.xlsx',
    'application/vnd.ms-excel': 'sheet.xls',
    'application/msword': 'doc.doc',
    'text/csv': 'data.csv',
    'text/plain': 'text.txt',
  }
  /** 目录型对象里属于 ODF 自己的部件：剩下的那一个才是原生文件 */
  const ODF_OWN = new Set(['mimetype', 'content.xml', 'styles.xml', 'meta.xml', 'settings.xml', 'preview.wmf'])

  /**
   * 嵌入对象的**内容**。ODF 把外来件放成两种形状：老的是 `<office:binary-data>` 内联 base64，
   * 新的是 `Objects/objN/` 一个目录（里面是原生文件，或者整套迷你 ODF）。两种都先解出字节，
   * 再交给 lib/ole 那一套容器分派（CFB → `\x01Ole10Native` → 内层文件）。
   * 迷你 ODF 包不在这一版展开：它的样式表与本页的不是同一份，硬接等于假装能读。
   */
  const embedOfObject = async (obj: Element): Promise<EmbedHtml | null> => {
    let bytes: Uint8Array | null = null
    let name = MIME_NAME[(obj.getAttribute('office:mime-type') ?? '').toLowerCase()] ?? ''
    const inline = (findLocal(obj, 'binary-data')?.textContent ?? '').replace(/\s+/g, '')
    if (inline.length > 8) {
      try {
        const s = atob(inline)
        bytes = new Uint8Array(s.length)
        for (let i = 0; i < s.length; i++) bytes[i] = s.charCodeAt(i)
      } catch {
        return null
      }
    }
    if (!bytes) {
      const base = (obj.getAttribute('xlink:href') ?? '').replace(/^\.\//, '').replace(/\/$/, '')
      if (!base) return null
      for (const n of Object.keys(zip.files)) {
        if (!n.startsWith(base + '/') || n.endsWith('/') || zip.file(n) === null) continue
        const rel = n.slice(base.length + 1)
        if (ODF_OWN.has(rel) || rel.includes('/')) continue
        bytes = await zip.file(n)!.async('uint8array')
        if (!name) name = rel
        break
      }
    }
    if (!bytes) return null
    const content = unwrapEmbed(bytes, name || '嵌入对象')
    if (!content) return null
    return embedHtml(content, 0)
  }

  async function renderInline(el: Element): Promise<string> {
    let out = ''
    for (const child of Array.from(el.childNodes)) {
      if (child.nodeType === 3) {
        out += escapeHtml(child.nodeValue ?? '')
      } else if (child.nodeType === 1) {
        const e = child as Element
        switch (e.localName) {
          case 's':
            out += ' '.repeat(Math.max(1, Number(e.getAttribute('text:c') ?? 1)))
            break
          case 'tab':
            out += '    '
            break
          case 'line-break':
            out += '<br/>'
            break
          case 'span':
            out += htmlOfStyle(resolveStyle(e.getAttribute('text:style-name')), await renderInline(e))
            break
          case 'a': {
            // v0.194：把 ODF 的 xlink:title / office:target-frame-name 读回 HTML
            // <a title/target>，TipTap 的 link mark 自带这两格，于是与 docx 链共用；
            // 用 esc（含引号转义）而不是 escapeHtml（只转 & < >）写新增属性，属性值不会被写坏；
            // href 仍走原来的 escapeHtml，没设这两枚的件产出与改前逐字相同。
            const title = e.getAttribute('xlink:title') ?? ''
            const target = e.getAttribute('office:target-frame-name') ?? ''
            out += `<a href="${escapeHtml(e.getAttribute('xlink:href') ?? '')}"` +
              (title ? ` title="${esc(title)}"` : '') +
              (target ? ` target="${esc(target)}"` : '') +
              `>${await renderInline(e)}</a>`
            break
          }
          case 'bookmark': {
            // 点书签（v0.227）：ODF 是一枚没有内容的 text:bookmark。PM 的 mark 挂不住空文本，
            // 这里用零宽空格给它安家并带一枚 point 标记；写手见到这一对就发回点书签。
            const name = e.getAttribute('text:name') ?? ''
            if (name)
              out += `<span data-oo-bookmark="${esc(name)};" data-oo-bookmark-point="1">&#8203;</span>`
            break
          }
          case 'bookmark-start': {
            const name = e.getAttribute('text:name') ?? ''
            if (name) {
              openBms.push(name)
              out += `<span data-oo-bookmark="${esc(name)};">`
            }
            break
          }
          case 'bookmark-end': {
            const name = e.getAttribute('text:name') ?? ''
            const at = name ? openBms.lastIndexOf(name) : -1
            if (at >= 0) {
              openBms.splice(at, 1)
              out += '</span>'
            }
            break
          }
          case 'annotation': {
            // 批注本体：收进 DocComment（作者/日期/正文），正文不摊进段落；区间从此处包 span
            // 不收 e 的孩子——批注的 text:p 是内容不是正文，掉进 default 递归就会整段漏进文档（v0.86 前置实测量到的污染格）
            const bodyPs = allDescOf(e).filter((x) => x.localName === 'p' && x.namespaceURI?.includes('text'))
            const text = bodyPs.length
              ? bodyPs.map((p) => (p.textContent ?? '').replace(/\s+/g, ' ').trim()).filter(Boolean).join('\n')
              : (e.textContent ?? '').replace(/\s+/g, ' ').trim()
            const cid = comments.length + 1
            // dc:creator / dc:date 是 annotation 的子元素（ODF 1.2），不是属性——按元素收
            const dcEl = (name: string) =>
              allDescOf(e).find(
                (x) => x.localName === name && (x.namespaceURI ?? '').includes('purl.org/dc'),
              )?.textContent?.trim() || undefined
            comments.push({
              id: cid,
              author: dcEl('creator'),
              date: dcEl('date'),
              text,
            })
            const name = e.getAttribute('office:name') ?? ''
            if (name && !endNames.has(name)) pointCids.push(cid)
            else openCids.push(cid)
            out += `<span data-oo-comment="${cid}">`
            break
          }
          case 'annotation-end': {
            const cid = openCids.pop()
            if (cid != null) out += '</span>'
            break
          }
          case 'frame':
            out += await frameHtml(e)
            break
          case 'noscript':
            break
          case 'footnote-reference':
          case 'endnote-reference':
          case 'note-reference': {
            // 旧版把类型记在 text:note-class 上，新版拆成两个元素名；两种都认
            const cls = (e.getAttribute('text:note-class') ?? '').toLowerCase()
            const kind: 'footnote' | 'endnote' =
              e.localName === 'endnote-reference' || cls === 'endnote' ? 'endnote' : 'footnote'
            const body = noteBodies.get(e.getAttribute('text:id') ?? '')
            // 有号没正文（损坏件或被截断的转换）就不产标记：留一枚空圈号会在下一次导出时长成一条真空白脚注
            if (body) out += noteSpanHtml(kind, noteBodyText(body))
            break
          }
          case 'footnote':
          case 'endnote':
            break // 新版正文与引用是同一段里相邻的两枚，出口已在上面那一枝；再摊进段落就成了"脚注文字混进正文"
          case 'note': {
            // 老式内联锚（ODF 1.0/1.1 与不少转换器）：`text:note` 自己就住在正文流里，正文套在自己的 `text:note-body` 里，
            // 而这一档压根不发独立引用枚——不给它出口，注文在屏上一枚都不会出现。
            if (refClaimed.has(e.getAttribute('text:id') ?? '')) break // 本件另有引用枚配过同一枚 id：正文已出过，这里再出就是双份
            const cls = (e.getAttribute('text:note-class') ?? '').toLowerCase()
            out += noteSpanHtml(cls === 'endnote' ? 'endnote' : 'footnote', noteBodyText(e))
            break
          }
          default:
            out += await renderInline(e)
        }
      }
    }
    return out
  }

  /**
   * 一枚 `draw:frame` 的正文——行内和块级两处共用同一个出口。框里装的是同类的一件东西：
   * 位图 / 文本框 / 嵌入对象（公式走这条）；谁都没有就是纯图形，只出告警不出字。
   */
  async function frameHtml(e: Element): Promise<string> {
    let imgEl: Element | null = null
    for (const d of allDescOf(e)) {
      if (d.localName === 'image') {
        imgEl = d
        break
      }
    }
    const src = imgEl ? await imageDataUrl(imgEl.getAttribute('xlink:href') ?? '') : ''
    if (src) {
      const wmm = cm2mm(e.getAttribute('svg:width'))
      // 题注走属性通道不走正文通道：一张图说它自己是什么，不是流里多出的一撮字。
      const { alt, title } = frameCaptions(e)
      const cap = (alt ? ` alt="${esc(alt)}"` : '') + (title ? ` title="${esc(title)}"` : '')
      return wmm
        ? `<img src="${src}"${cap} style="width:${Math.round((wmm / 25.4) * 96)}px"/>`
        : `<img src="${src}"${cap}/>`
    }
    // 文本框：正文原来整块消失（比版式没保真严重一级），现在展平进所在段落，行与行之间用换行连
    const box = findLocal(e, 'text-box')
    if (box) {
      const lines: string[] = []
      for (const p of Array.from(box.children)) {
        if (!['p', 'h', 'list'].includes(p.localName)) continue
        const s = (await renderInline(p)).replace(/<br\/?>/g, ' ')
        if (s.trim()) lines.push(s)
      }
      if (lines.length) {
        warn('文本框内容已展平为文字（位置与文字环绕未保留）')
        return lines.join('<br/>')
      }
      warn('空文本框未导入')
      return ''
    }
    const obj = findLocal(e, 'object') ?? findLocal(e, 'embed') ?? findLocal(e, 'animate')
    if (obj) {
      // objectText 取的是 href 那个迷你 ODF 包里的正文，只有 href 才可能是公式
      const href = obj.getAttribute('xlink:href') ?? ''
      const s = href ? await objectText(href) : ''
      if (s) {
        warn('公式已线性化为文本，结构不保真')
        return escapeHtml(s)
      }
      // 内联 base64（<office:binary-data>）那种老写法根本没有 href，
      // 所以取内容这一趟不能压在 href 后面，否则它永远走不到
      const body = await embedOfObject(obj)
      if (body?.html) {
        for (const n of body.notes) warn(n)
        if (inCell) return inlineFlatten(body.html)
        embedBlocks.push(body.html)
        return ''
      }
      for (const n of body?.notes ?? []) warn(n)
      warn('嵌入对象（draw:object）未导入')
      return ''
    }
    if (findLocal(e, 'chart') || allDescOf(e).some((d) => d.localName === 'chart'))
      warn('图表对象未导入')
    else warn('矢量图形（draw:frame 无位图）未导入')
    return ''
  }

  async function renderChildrenBlocks(el: Element): Promise<string> {
    let out = ''
    for (const child of Array.from(el.children)) {
      if (['s', 'tab', 'line-break', 'span', 'a'].includes(child.localName)) {
        // 容器里直接散落的行内容（list-item/table-cell 均可能）
        out += `<p>${annWrap(await renderInline(el))}</p>${tail()}`
        return out
      }
      out += await renderBlock(child)
    }
    return out
  }

  async function renderBlock(el: Element): Promise<string> {
    switch (el.localName) {
      case 'h': {
        const level = Math.min(4, Math.max(1, Number(el.getAttribute('text:outline-level') ?? 1)))
        const sn = el.getAttribute('text:style-name')
        // 派生样式（PSn）挂在 H1..H4 之下，对齐与缩进照旧从样式链上取
        const hbrk = styleChain(sn).some(
          (x) => pick(x, 'paragraph-properties')?.getAttribute('fo:break-before') === 'page'
        )
        return `${hbrk ? '<div data-oo-pagebreak="1"></div>' : ''}<h${level}${paraStyle(sn)}>${baseRunWrap(
          sn,
          annWrap(await renderInline(el)),
          false,
        )}</h${level}>${tail()}`
      }
      case 'p': {
        const sn = el.getAttribute('text:style-name')
        const chain = styleChain(sn)
        const names = chain.map((x) => x.getAttribute('style:name'))
        // 分页符：本编辑器写 PBK，第三方按段落样式里的 break-before 识别
        if (
          names.includes('PBK') ||
          chain.some((x) => pick(x, 'paragraph-properties')?.getAttribute('fo:break-before') === 'page')
        ) {
          // 标记与该块自己的字是两件事：空分页段（自家写手发的就是空段）只出标记，多出 `<p></p>` 会让往返多出一枚凭空的空段；
          // 带字的分页段（只在第三方件里现形）两头都出——从前这一枝 return 掉整枚段而把字丢了。
          const inner = await renderInline(el)
          return inner.trim() === ''
            ? `<div data-oo-pagebreak="1"></div>`
            : `<div data-oo-pagebreak="1"></div><p${paraStyle(sn)}>${baseRunWrap(sn, annWrap(inner))}</p>${tail()}`
        }
        if (names.includes('PC')) return `<pre><code>${await renderInline(el)}</code></pre>${tail()}`
        if (names.includes('PQ'))
          return `<blockquote><p${paraStyle(sn, 30)}>${baseRunWrap(sn, annWrap(await renderInline(el)))}</p></blockquote>${tail()}`
        return `<p${paraStyle(sn)}>${baseRunWrap(sn, annWrap(await renderInline(el)))}</p>${tail()}`
      }
      case 'list': {
        const shape = listShape(el)
        // 包装层里的块各按文档序吃一遍：头排在本列表之前、尾排之后；外壳自己的属性不吃，空壳一枚不出
        let headHtml = ''
        let footHtml = ''
        for (const w of Array.from(el.children)) {
          if (!LIST_WRAPPERS.has(w.localName)) continue
          const isHead = w.localName === 'list-header'
          for (const b of Array.from(w.children)) {
            const h = await renderBlock(b)
            if (isHead) headHtml += h
            else footHtml += h
          }
        }
        const items: string[] = []
        for (const child of Array.from(el.children)) {
          if (child.localName === 'list-item') {
            items.push(`<li>${await renderChildrenBlocks(child)}</li>`)
          } else if (child.localName === 'list') {
            const nested = await renderBlock(child)
            if (items.length) items[items.length - 1] += nested
            else items.push(`<li>${nested}</li>`)
          }
        }
        return `${headHtml}<${shape.tag}${shape.attrs}>${items.join('')}</${shape.tag}>${footHtml}`
      }
      case 'table': {
        const rows: string[] = []
        // 外壳先摊平（列集与页首/页尾行集的孩子就是表自己的列与行，文档序不变）
        const kids = unwrapTableKids(el)
        // 列宽槽表：一枚 `<table:table-column>` 按 `table:number-columns-repeated` 占连续多槽，
        // 首行每格按 colspan 吃同宽度的那几枚槽 ⇒ 宽度出在首行格子的 colwidth 上（docx 侧同名属性）。
        const slots: (number | undefined)[] = []
        for (const c of kids) {
          if (c.localName !== 'table-column') continue
          const rep = Math.max(1, Math.round(Number(c.getAttribute('table:number-columns-repeated') ?? 1)) || 1)
          const w = columnWidthPx(c.getAttribute('table:style-name'))
          for (let k = 0; k < rep; k++) slots.push(w)
        }
        /** 这格那一刀的宽度账：连续 cs 枚槽全有账才出这一刀（抵出槽外的槽按「没账」走）；出整数 px（模型取 colwidth 用 parseInt，小数会被砍） */
        const colwidthOf = (gc: number, cs: number): string => {
          if (cs < 1) return ''
          const out: number[] = []
          for (let k = 0; k < cs; k++) {
            const v = slots[gc + k]
            if (v === undefined) return ''
            const px = Math.round(v)
            if (px < 1) return ''
            out.push(px)
          }
          return ` colwidth="${out.join(',')}"`
        }
        inCell++ // 单元格里放不下第二层表：嵌入正文改压成行内文本，别让它整块被内容表达式丢掉
        let ri = 0
        for (const r of kids) {
          if (r.localName !== 'table-row') continue
          const cells: string[] = []
          let gc = 0
          for (const c of Array.from(r.children)) {
            // 首行的 covered 是前一格 colspan 的占位填充件（真件三张可裁的表上「跨度之和==槽数」而「跨度之和+covered」多出，
            // 见 a5b），它自己不再占一枚槽；首行之上没有行，所以这一行里的 covered 不可能来自纵向合并。
            if (c.localName === 'covered-table-cell') continue
            if (c.localName !== 'table-cell') continue
            const cs = Number(c.getAttribute('table:number-columns-spanned') ?? 1)
            const rs = Number(c.getAttribute('table:number-rows-spanned') ?? 1)
            // 首行的重复格（number-columns-repeated>1）在这一排被压成一枚 td，HTML 网格压根没有那些槽 ⇒ 不出账
            const rep = Number(c.getAttribute('table:number-columns-repeated') ?? 1)
            const cw = ri === 0 && rep === 1 ? colwidthOf(gc, cs) : ''
            gc += cs
            const attrs = `${cs > 1 ? ` colspan="${cs}"` : ''}${rs > 1 ? ` rowspan="${rs}"` : ''}${cw}${cellStyleCss(c.getAttribute('table:style-name'))}`
            cells.push(`<td${attrs}>${await renderChildrenBlocks(c)}</td>`)
          }
          ri += 1
          const rh = rowHeightPx(r.getAttribute('table:style-name'))
          rows.push(`<tr${rh !== undefined ? ` style="height: ${rh}px"` : ''}>${cells.join('')}</tr>`)
        }
        inCell--
        return `<table${tableAttrsOf(el.getAttribute('table:style-name'))}><tbody>${rows.join('')}</tbody></table>`
      }
      case 'body':
      case 'text':
      case 'section':
        // 文本节是块容器不是排版单位：孩子平铺进同一股流。
        // `text:display="none"` / 隐藏条件那一档本轮不设求值器（条件要读文档设置），内容照落，门面上 Word 也是这么落的。
        return await renderChildrenBlocks(el)
      case 'frame': {
        // 住在文档流里的框是一枚块而不是一撮散落的行内容：一框一块，框内段留在自己那块里。
        // 空产出不造空块（与分页段同一口径）——纯图形只出告警，落一枚空 `<p>` 等于凭空造段。
        const inner = await frameHtml(el)
        const t = tail()
        return inner.trim() === '' && t === '' ? '' : `<p>${inner}</p>${t}`
      }
      case 'index-title':
        // 标题枚住在 index-body 里、自己是一枚装 p/h 的壳：文档序天然在条目之前，不另立「标题必须在最前」那条话外之音
        return await renderChildrenBlocks(el)
      default: {
        // 索引壳是块容器而不是排版单位：正文容器 `text:index-body` 的孩子平铺进同一股流（与文本节同一口径）。
        // 只有生成规格而没有正文容器的壳 ⇒ 零产出（空产出不造空块，与分页段/块级框同一口径）。
        const idxBody = INDEX_SHELLS.includes(el.localName) ? indexBodyOf(el) : null
        return idxBody ? await renderChildrenBlocks(idxBody) : ''
      }
    }
  }

  const body = cdoc.getElementsByTagNameNS('*', 'body')[0]
  const otext = body ? pick(body, 'text') : null
  const html = otext ? `${await renderChildrenBlocks(otext)}${tail()}` : ''

  // —— meta：styles.xml 的 master-page 头脚 + v0.191 的 meta.xml 文档属性
  const meta: DocMeta = {}
  const docProps = parseOdtMetaProps(metaText)
  if (docProps) meta.docProps = docProps
  if (comments.length) meta.comments = comments
  // 列表符面的专字（b49）：把「这枚符该用哪一口字体」从 ul 上的一枚属性升格成命名样式清单的第四型（kind='list'），
  // 好让 lib/doc-style-css.ts 出那条 scoped 的 `::marker{font-family}` 规则——行内字族会连带拖走 li 正文（b45/b46 口径）。
  // 一口字体一枚条目、序按文档流首现；一枚都没有时 `styles` 键照旧不在场（不发空数组，免得下游把「没有」读成「有一份空清单」）。
  if (bulletFonts.size) {
    meta.styles = Array.from(bulletFonts, (font) => ({
      id: `oo-bullet:${font}`,
      name: `符面专字 ${font}`,
      kind: 'list' as const,
      run: { font },
      para: {},
    }))
  }
  if (sdoc) {
    const master = allDescOf(sdoc, sdocAll).find((x) => x.localName === 'master-page')
    const plain = (n: Element | null | undefined) => (n ? (n.textContent ?? '').replace(/\s+/g, ' ').trim() : '')
    const header = master ? pick(master, 'header') : null
    const footer = master ? pick(master, 'footer') : null
    // v0.353：页眉与页脚各认一枚页码槽；v0.354 起两枚各带格式，common 只做旧档兜底。
    if (header) {
      const kids = allDescOf(header)
      const hasPage = kids.some((x) => x.localName === 'page-number')
      const hasCount = kids.some((x) => x.localName === 'page-count')
      const raw = plain(header)
      let head = hfText(header)
      if (hasPage) {
        meta.headerPageNumber = true
        meta.headerPageNumberFormat = detectPageFormat(raw, hasCount)
        meta.pageNumberFormat = meta.headerPageNumberFormat
        head = stripPageTokens(head)
      }
      if (head) meta.headerText = head
    }
    if (footer) {
      const kids = allDescOf(footer)
      const hasPage = kids.some((x) => x.localName === 'page-number')
      const hasCount = kids.some((x) => x.localName === 'page-count')
      // 页码格式的判据问的是「数字住在哪些包裹符之间」（第 1 页 / -1- / 1 / 2），那是排版结构而不是正文，
      // 故探针仍吃含缓存的原串；上屏的那枚走 hfText，一个字也不抄缓存。
      const raw = plain(footer)
      let foot = hfText(footer)
      if (hasPage) {
        meta.footerPageNumber = true
        meta.footerPageNumberFormat = detectPageFormat(raw, hasCount)
        meta.pageNumberFormat = meta.footerPageNumberFormat
        foot = stripPageTokens(foot)
      }
      if (foot) meta.footerText = foot
    }
    // 首页另版那一层（b39）：规格上 master-page 的档有三种角色——默认、首页、左页，而首页那一枚装的是
    // **另一份作者字面**而不是默认那份的影子（真件 5 件 7 枚里 6 枚与基档字面不同）。取字仍走 `hfText` 那把尺。
    // 两枚决定记在案：① `pick` 只看 localName 不看命名空间，故 LibreOffice 写 `loext:header-first` 的那一族
    // 一并接住（真件 4 枚 58 字；规格里没有这一族，Word 16.0 整枚丢弃，但它们是作者打的字且 LibreOffice 自己认得回读）；
    // ② 变体档里若住着页码/总页数域，只剥页码缓存而保留作者字面（v0.352 起；此前整枚不吃是因为
    // DocMeta 只有基档那一枚 `footerPageNumber`——v0.353 起页眉/页脚各有一枚页码槽，首页另版仍复用基档开关）。
    // 只从基档那一枚 master-page 上取，跨枚不回退；`-left`/`-right` 偶数页那一层本轮明不吃（77 枚真件里
    // 声明镜像版式的 0 件：`style:extra-page-layout` 与 `fo:break-before="left"` 各 0 枚）。
    const hfVar = (el: Element | null | undefined): string => {
      if (!el) return ''
      const f = allDescOf(el)
      const text = hfText(el)
      return f.some((x) => x.localName === 'page-number' || x.localName === 'page-count')
        ? stripPageTokens(text)
        : text
    }
    const headFirst = hfVar(master ? pick(master, 'header-first') : null)
    if (headFirst) meta.headerTextFirst = headFirst
    const footFirst = hfVar(master ? pick(master, 'footer-first') : null)
    if (footFirst) meta.footerTextFirst = footFirst
    // 页面设置：page-layout-properties 的纸张与四边距 + style:columns 的分栏
    // 「这张纸」取哪一枚：ODF 由 master-page 的 style:page-layout-name 指定，而 styles.xml 文档序的第一枚
    // page-layout-properties 常是 <style:default-page-layout> 的孩子（真件 77 枚里 11 枚如此，那一枚六枚长度字面全缺）。
    // 引名查不到才回退旧行为（文档序第一枚）：缺引名的外部件不会因此从有账变没账。
    const firstPlp = allDescOf(sdoc, sdocAll).find((x) => x.localName === 'page-layout-properties')
    const plpName = master?.getAttribute('style:page-layout-name')
    const plpEl = plpName
      ? allDescOf(sdoc, sdocAll).find(
          (x) => x.localName === 'page-layout' && x.getAttribute('style:name') === plpName
        )
      : undefined
    const plp = (plpEl ? pick(plpEl, 'page-layout-properties') : null) ?? firstPlp
    const pw = cm2mm(plp?.getAttribute('fo:page-width') ?? null)
    const ph = cm2mm(plp?.getAttribute('fo:page-height') ?? null)
    // v0.351：ODF 的 style:print-orientation 与 fo:page-width/height 分开存；
    // 只认两档字面，脏值不发（宁可不写方向，也不把纸翻错）。
    const orientRaw = plp?.getAttribute('style:print-orientation') ?? null
    const orient = orientRaw === 'portrait' || orientRaw === 'landscape' ? orientRaw : undefined
    const page: PageSetup = {}
    if (orient) page.orient = orient
    // v0.193：页面边框（page-layout-properties 的 fo:border / fo:padding）。
    // 读回来就进 DocMeta.page.pageBorders，DocEditor 的页面设置面板与 docx 写手共用这一格。
    const pageBorders = parseOdtPageBorderAttrs({
      border: plp?.getAttribute('fo:border') ?? null,
      borderTop: plp?.getAttribute('fo:border-top') ?? null,
      padding: plp?.getAttribute('fo:padding') ?? null,
      paddingTop: plp?.getAttribute('fo:padding-top') ?? null,
    })
    if (pageBorders) page.pageBorders = pageBorders
    if (pw && ph) {
      const near = (a: number, b: number) => Math.abs(a - b) < 1.5
      const isA4 = (near(pw, 210) && near(ph, 297)) || (orient === 'landscape' && near(pw, 297) && near(ph, 210))
      const isLetter = (near(pw, 215.9) && near(ph, 279.4)) || (orient === 'landscape' && near(pw, 279.4) && near(ph, 215.9))
      const size = isA4 ? 'A4' : isLetter ? 'Letter' : 'custom'
      const r1 = (v: number) => Math.round(v * 10) / 10
      const margin: Partial<PageMargin> = {}
      const mt = cm2mm(plp?.getAttribute('fo:margin-top') ?? null)
      const mb = cm2mm(plp?.getAttribute('fo:margin-bottom') ?? null)
      const ml = cm2mm(plp?.getAttribute('fo:margin-left') ?? null)
      const mr = cm2mm(plp?.getAttribute('fo:margin-right') ?? null)
      if (mt) margin.top = r1(mt)
      if (mb) margin.bottom = r1(mb)
      if (ml) margin.left = r1(ml)
      if (mr) margin.right = r1(mr)
      page.size = size
      if (size === 'custom') {
        page.w = r1(pw)
        page.h = r1(ph)
      }
      if (Object.keys(margin).length) page.margin = margin
    }
    const colsEl = allDescOf(sdoc, sdocAll).find((x) => x.localName === 'columns')
    const cn = Number(colsEl?.getAttribute('fo:column-count') ?? 1)
    if (cn > 1) {
      page.cols = Math.min(4, cn)
      // LibreOffice 可能只写 fo:column-gap 或 style:distance（后者为栏间距）
      const gap = cm2mm(colsEl?.getAttribute('fo:column-gap') ?? colsEl?.getAttribute('style:distance') ?? null)
      if (gap && Math.abs(gap - DEFAULT_COL_GAP) > 0.6) page.colGap = Math.round(gap * 10) / 10
    }
    if (Object.keys(page).length) meta.page = page
  }
  return {
    html,
    meta,
    warnings: [...warnCount].map(([m, n]) => (n > 1 ? `${m}×${n}` : m)),
  }
}
