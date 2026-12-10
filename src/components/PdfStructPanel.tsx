import { useEffect, useMemo, useState } from 'react'
import type { PdfLayoutBlock } from '../lib/pdf-layout'
import { classifyPdfLayoutBlocks, pdfLayoutKindLabel } from '../lib/pdf-layout-kinds'
import {
  collapseAllPdfStruct,
  normalizePdfStructTree,
  pdfStructFigureAltStats,
  pdfStructHeadingJumpKeys,
  pdfStructHeadingStats,
  pdfStructIsFigure,
  pdfStructIsTable,
  pdfStructLeafCountLabel,
  pdfStructListItemMissing,
  pdfStructListStats,
  pdfStructParentKeys,
  pdfStructRoleLabel,
  pdfStructSummary,
  pdfStructTableHasHeader,
  pdfStructTableStats,
  togglePdfStructCollapsed,
  visiblePdfStructRows,
} from '../lib/pdf-struct'

interface Props {
  /** 当前页号（1-based），只用于标题与空态文案。 */
  page: number
  /** pdf.js `getStructTree()` 的原始返回值；归一化在这一层做，父组件首开不背结构树帮手。 */
  raw: unknown
  loading: boolean
  error: string
  onRefresh: () => void
  /** 没有结构树时的版面回退块，由父组件按当前页文字项抽好。 */
  layoutBlocks: PdfLayoutBlock[]
  layoutLoading: boolean
  layoutError: string
  layoutTruncated: boolean
  layoutTotal: number
}

/**
 * 属性页里的「当前页结构」面板（v0.348）。
 * 只在属性页打开时由 PdfViewer lazy 取；结构树归一化、统计、折叠状态与整段 JSX
 * 都不再跟着 PDF 首开 chunk 走。只读，不生成也不写回结构树。
 */
export default function PdfStructPanel({
  page,
  raw,
  loading,
  error,
  onRefresh,
  layoutBlocks,
  layoutLoading,
  layoutError,
  layoutTruncated,
  layoutTotal,
}: Props) {
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set())
  // 新页/新树进来先把折叠状态清掉；旧页的展开状态不能落到新页上。
  useEffect(() => setCollapsed(new Set()), [page, raw])

  const tree = useMemo(() => (raw ? normalizePdfStructTree(raw) : null), [raw])
  const summary = useMemo(() => pdfStructSummary(tree), [tree])
  const figureAlt = useMemo(() => pdfStructFigureAltStats(tree), [tree])
  const table = useMemo(() => pdfStructTableStats(tree), [tree])
  const list = useMemo(() => pdfStructListStats(tree), [tree])
  const heading = useMemo(() => pdfStructHeadingStats(tree), [tree])
  const headingJumps = useMemo(() => pdfStructHeadingJumpKeys(tree), [tree])
  const parents = useMemo(() => pdfStructParentKeys(tree), [tree])
  const view = useMemo(() => visiblePdfStructRows(tree, collapsed), [tree, collapsed])
  const tableMissing = useMemo(
    () =>
      new Set(
        view.rows
          .filter((row) => pdfStructIsTable(row.node.role) && !pdfStructTableHasHeader(row.node))
          .map((row) => row.key),
      ),
    [view.rows],
  )
  const allCollapsed =
    parents.length > 0 && (collapsed.has('0') || parents.every((k) => collapsed.has(k)))

  const layoutKinds = useMemo(() => classifyPdfLayoutBlocks(layoutBlocks), [layoutBlocks])
  const layoutKindById = useMemo(
    () => new Map(layoutKinds.items.map((item) => [item.id, item])),
    [layoutKinds],
  )

  return (
    <div className="pdf-struct">
      <div className="pdf-struct-head">
        <span>当前页结构</span>
        <span className="pdf-struct-head-acts">
          {parents.length > 0 && (
            <button
              className="link-btn"
              onClick={() =>
                setCollapsed(allCollapsed ? new Set() : tree ? collapseAllPdfStruct(tree) : new Set())
              }
            >
              {allCollapsed ? '全展开' : '全折叠'}
            </button>
          )}
          <button className="link-btn" onClick={onRefresh} disabled={loading}>
            刷新
          </button>
        </span>
      </div>
      {loading ? (
        <div className="pdf-outline-empty">正在读取第 {page} 页结构…</div>
      ) : error ? (
        <div className="pdf-outline-empty">{error}</div>
      ) : !tree ? (
        <>
          <div className="pdf-struct-empty">
            第 {page} 页没有结构树。可能是未标记 PDF，或这一页没有 /StructParents；
            这里只报读不到，不推断内容不可访问。
          </div>
          {layoutLoading ? (
            <div className="pdf-struct-empty">正在按版面抽块…</div>
          ) : layoutError ? (
            <div className="pdf-struct-empty">{layoutError}</div>
          ) : layoutBlocks.length ? (
            <>
              <div className="pdf-struct-sum">
                按版面抽到 {layoutBlocks.length} 块（近似顺序，不是结构树/OCR）
              </div>
              <div className="pdf-layout-counts">
                启发式标签（当前显示）：标题 {layoutKinds.counts.heading} · 列表{' '}
                {layoutKinds.counts.list} · 表格 {layoutKinds.counts.table} · 正文{' '}
                {layoutKinds.counts.paragraph}
              </div>
              <div className="pdf-layout-list">
                {layoutBlocks.map((b, i) => {
                  const tag = layoutKindById.get(b.id)
                  return (
                    <div className="pdf-layout-block" key={b.id}>
                      <span className="pdf-layout-index">{i + 1}</span>
                      {tag && (
                        <span
                          className={`pdf-layout-kind pdf-layout-kind-${tag.kind}`}
                          title={
                            tag.kind === 'heading'
                              ? `按字号推断的标题（第 ${tag.level} 级），不是结构树`
                              : tag.kind === 'table'
                                ? '按并排短块与纵向对齐推断的疑似表格，不是结构树'
                                : '按行首标记与版面启发式判断，不是结构树'
                          }
                        >
                          {pdfLayoutKindLabel(tag.kind)}
                        </span>
                      )}
                      <span className="pdf-layout-text" title={b.text}>
                        {b.text}
                      </span>
                      <span className="pdf-layout-meta">{b.itemCount} 项</span>
                    </div>
                  )
                })}
              </div>
              {layoutTruncated && (
                <div className="pdf-struct-more">
                  {layoutTotal > layoutBlocks.length
                    ? `只显示前 ${layoutBlocks.length} / ${layoutTotal} 块；`
                    : '过长的块内文字已截断。'}
                </div>
              )}
              <p className="pdf-struct-hint">
                按 pdf.js 文字项位置近似分块；标题/列表/正文/表格按字号、行首标记与
                并排短块启发式判断，表格可能漏判或误判。扫描件无文字层时不做 OCR，
                阅读顺序也不保证。
              </p>
            </>
          ) : (
            <div className="pdf-struct-empty">
              这一页没有可抽取的文字层（可能是扫描件；不做 OCR）。
            </div>
          )}
        </>
      ) : (
        <>
          <div className="pdf-struct-sum">
            第 {page} 页 · {summary.total} 个节点 · 深度 {summary.maxDepth}
            {summary.altCount ? ` · Alt ${summary.altCount}` : ''}
            {summary.langCount ? ` · Lang ${summary.langCount}` : ''}
            {figureAlt.figures ? ` · 图 ${figureAlt.figures}` : ''}
            {figureAlt.missingAlt ? (
              <span title="role=Figure 且没有 /Alt 的节点数">
                {' '}· 缺 Alt {figureAlt.missingAlt}
              </span>
            ) : ''}
            {table.tables ? (
              <span
                title={`Table ${table.tables} · 行 ${table.rows} · TH ${table.headerCells} · TD ${table.dataCells}；Table 子树内没有 TH 记为缺表头`}
              >
                {' '}· 表 {table.tables}
              </span>
            ) : ''}
            {table.missingHeader ? (
              <span title="Table 子树内没有自己的 TH；不等于整份 PDF/UA 失败">
                {' '}· 缺表头 {table.missingHeader}
              </span>
            ) : ''}
            {list.lists ? (
              <span
                title={`列表 ${list.lists} · 项 ${list.items} · Lbl ${list.withLabel} · LBody ${list.withBody}；LI 直属子节点没有 Lbl/LBody 记为缺`}
              >
                {' '}· 列表 {list.lists}
              </span>
            ) : ''}
            {list.missingLabel ? (
              <span title="LI 的直属子节点没有 Lbl；不等于整份 PDF/UA 失败">
                {' '}· 缺标签 {list.missingLabel}
              </span>
            ) : ''}
            {list.missingBody ? (
              <span title="LI 的直属子节点没有 LBody；不等于整份 PDF/UA 失败">
                {' '}· 缺正文 {list.missingBody}
              </span>
            ) : ''}
            {heading.headings ? (
              <span
                title={`H1 ${heading.h1} · H2 ${heading.h2} · H3 ${heading.h3} · H4 ${heading.h4} · H5 ${heading.h5} · H6 ${heading.h6}；首级 H${heading.firstLevel}`}
              >
                {' '}· 标题 {heading.headings}
              </span>
            ) : ''}
            {heading.jumps ? (
              <span title="按结构树深度优先顺序，标题层级一次跳超过一级；不等于整份 PDF/UA 失败">
                {' '}· 跳级 {heading.jumps}
              </span>
            ) : ''}
          </div>
          <div className="pdf-struct-tree">
            {view.rows.map((row) => {
              const leaf = pdfStructLeafCountLabel(row.node)
              const liMissing = pdfStructListItemMissing(row.node)
              return (
                <div
                  className="pdf-struct-row"
                  key={row.key}
                  style={{ paddingLeft: 6 + row.depth * 10 }}
                >
                  {row.hasChildren ? (
                    <button
                      type="button"
                      className="pdf-struct-fold"
                      aria-expanded={!collapsed.has(row.key)}
                      title={collapsed.has(row.key) ? '展开结构节点' : '折叠结构节点'}
                      onClick={() => setCollapsed((cur) => togglePdfStructCollapsed(cur, row.key))}
                    >
                      {collapsed.has(row.key) ? '▸' : '▾'}
                    </button>
                  ) : (
                    <span className="pdf-struct-fold-spacer" aria-hidden="true" />
                  )}
                  <span className="pdf-struct-role" title={row.node.role}>
                    {pdfStructRoleLabel(row.node.role)}
                  </span>
                  {row.node.lang && (
                    <span className="pdf-struct-lang" title="语言">
                      {row.node.lang}
                    </span>
                  )}
                  {row.node.alt && (
                    <span className="pdf-struct-alt" title={row.node.alt}>
                      Alt: {row.node.alt}
                    </span>
                  )}
                  {pdfStructIsFigure(row.node.role) && !row.node.alt && (
                    <span
                      className="pdf-struct-alt-missing"
                      title="Figure 节点没有 /Alt；不等于整份 PDF/UA 失败"
                    >
                      缺 Alt
                    </span>
                  )}
                  {tableMissing.has(row.key) && (
                    <span
                      className="pdf-struct-table-missing"
                      title="Table 子树里没有自己的 TH；不等于整份 PDF/UA 失败"
                    >
                      缺表头
                    </span>
                  )}
                  {liMissing?.missingLabel && (
                    <span
                      className="pdf-struct-list-missing"
                      title="LI 的直属子节点没有 Lbl；不等于整份 PDF/UA 失败"
                    >
                      缺 Lbl
                    </span>
                  )}
                  {liMissing?.missingBody && (
                    <span
                      className="pdf-struct-list-missing"
                      title="LI 的直属子节点没有 LBody；不等于整份 PDF/UA 失败"
                    >
                      缺正文
                    </span>
                  )}
                  {headingJumps.has(row.key) && (
                    <span
                      className="pdf-struct-heading-jump"
                      title="相对前一个 H1-H6 跳超过一级；不等于整份 PDF/UA 失败"
                    >
                      跳级
                    </span>
                  )}
                  {leaf && <span className="pdf-struct-counts">{leaf}</span>}
                </div>
              )
            })}
          </div>
          {view.truncated && (
            <div className="pdf-struct-more">
              只显示前 {view.rows.length} 行；完整结构树请用专门的 PDF/UA 工具查看。
            </div>
          )}
          <p className="pdf-struct-hint">
            只读当前页 /StructTreeRoot 基线；不生成标记、不写结构树，完整 PDF/UA
            校验与语言覆盖仍不在承诺内。图 Alt 只按 role=Figure 与 /Alt 统计，
            表头只按 Table 子树里的 TH 统计；列表只按 L→LI 的直属 Lbl/LBody
            统计。标题只按 H1-H6 的深度优先顺序统计跳级，单独 H 不计级；
            缺 Alt / 缺表头 / 缺 Lbl / 缺正文不推断整份 PDF/UA 失败。
          </p>
        </>
      )}
    </div>
  )
}
