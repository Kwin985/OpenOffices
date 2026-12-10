import type { PageBorders, PageSetup } from '../lib/docx-light'
import './DocPagePanel.css'

/** resolvePage 的只读投影：面板只读版面几何，不碰写回。 */
type ResolvedPage = {
  w: number
  h: number
  margin: { top: number; right: number; bottom: number; left: number }
  cols: number
  colGap: number
  colsLayout?: { equalWidth?: boolean; widths?: { w: number; space?: number }[] }
}

type Props = {
  page: PageSetup
  eff: ResolvedPage
  contentWidth: number
  hasPage: boolean
  onPatch: (p: Partial<PageSetup>) => void
  onReset: () => void
  defaultBorders: PageBorders
  borderStyles: readonly string[]
}

export default function DocPagePanel({
  page,
  eff,
  contentWidth,
  hasPage,
  onPatch,
  onReset,
  defaultBorders,
  borderStyles,
}: Props) {
  const orientation = page.orient ?? (eff.w > eff.h ? 'landscape' : 'portrait')
  const setOrientation = (next: 'portrait' | 'landscape') => {
    if (page.size === 'custom') {
      const isLandscape = eff.w > eff.h
      const nextLandscape = next === 'landscape'
      onPatch({
        orient: next,
        ...(isLandscape === nextLandscape ? {} : { w: eff.h, h: eff.w }),
      })
      return
    }
    onPatch({ orient: next })
  }
  return (
        <div className="doc-pg-panel">
          <label className="doc-hf-field">
            纸张
            <select
              className="tb-select"
              value={page.size ?? 'A4'}
              onChange={(e) => {
                const v = e.target.value as 'A4' | 'Letter' | 'custom'
                if (v === 'custom') onPatch({ size: 'custom', w: Math.round(eff.w * 10) / 10, h: Math.round(eff.h * 10) / 10 })
                else onPatch({ size: v, w: undefined, h: undefined })
              }}
            >
              <option value="A4">A4（210×297mm）</option>
              <option value="Letter">Letter（216×279mm）</option>
              <option value="custom">自定义</option>
            </select>
          </label>
          <label className="doc-hf-field" title="纸张方向：预设纸型只切展示宽高，自定义纸型会交换宽高；随 docx w:pgSz/@w:orient 往返">
            方向
            <select
              className="tb-select"
              value={orientation}
              onChange={(e) => setOrientation(e.target.value as 'portrait' | 'landscape')}
            >
              <option value="portrait">纵向</option>
              <option value="landscape">横向</option>
            </select>
          </label>
          {(page.size ?? 'A4') === 'custom' && (
            <>
              <label className="doc-hf-field">
                宽
                <input
                  className="tb-input doc-num"
                  type="number"
                  step="0.5"
                  value={Math.round(eff.w * 10) / 10}
                  onChange={(e) => Number.isFinite(e.target.valueAsNumber) && e.target.valueAsNumber > 0 && onPatch({ w: e.target.valueAsNumber })}
                />
                mm
              </label>
              <label className="doc-hf-field">
                高
                <input
                  className="tb-input doc-num"
                  type="number"
                  step="0.5"
                  value={Math.round(eff.h * 10) / 10}
                  onChange={(e) => Number.isFinite(e.target.valueAsNumber) && e.target.valueAsNumber > 0 && onPatch({ h: e.target.valueAsNumber })}
                />
                mm
              </label>
            </>
          )}
          <span className="tb-sep" />
          {(['top', 'right', 'bottom', 'left'] as const).map((side) => (
            <label key={side} className="doc-hf-field">
              {{ top: '上', right: '右', bottom: '下', left: '左' }[side]}
              <input
                className="tb-input doc-num"
                type="number"
                step="0.5"
                value={Math.round(eff.margin[side] * 10) / 10}
                onChange={(e) =>
                  Number.isFinite(e.target.valueAsNumber) &&
                  e.target.valueAsNumber >= 0 &&
                  onPatch({ margin: { ...eff.margin, [side]: e.target.valueAsNumber } })
                }
              />
            </label>
          ))}
          <label className="doc-hf-field" title="装订线宽度（mm）：写回 w:pgMar/@w:gutter；屏上不排，只随 docx 往返">
            装订线
            <input
              className="tb-input doc-num"
              type="number"
              step="0.5"
              min="0"
              value={page.gutter ?? ''}
              placeholder="无"
              onChange={(e) => {
                const v = e.target.valueAsNumber
                onPatch({ gutter: e.target.value === '' || !Number.isFinite(v) || v < 0 ? undefined : v })
              }}
            />
            mm
          </label>
          <label className="doc-hf-field" title="页眉距纸边（mm）：写回 w:pgMar/@w:header；留空按上边距与 12.7mm 取小">
            页眉距边
            <input
              className="tb-input doc-num"
              type="number"
              step="0.5"
              min="0"
              value={page.header ?? ''}
              placeholder="自动"
              onChange={(e) => {
                const v = e.target.valueAsNumber
                onPatch({ header: e.target.value === '' || !Number.isFinite(v) || v < 0 ? undefined : v })
              }}
            />
            mm
          </label>
          <label className="doc-hf-field" title="页脚距纸边（mm）：写回 w:pgMar/@w:footer；留空按下边距与 12.7mm 取小">
            页脚距边
            <input
              className="tb-input doc-num"
              type="number"
              step="0.5"
              min="0"
              value={page.footer ?? ''}
              placeholder="自动"
              onChange={(e) => {
                const v = e.target.valueAsNumber
                onPatch({ footer: e.target.value === '' || !Number.isFinite(v) || v < 0 ? undefined : v })
              }}
            />
            mm
          </label>
          <span className="tb-sep" />
          <label className="doc-hf-field">
            分栏
            <select
              className="tb-select"
              value={String(eff.cols)}
              onChange={(e) => {
                const v = Number(e.target.value)
                onPatch({ cols: v > 1 ? v : undefined, ...(v > 1 ? {} : { colGap: undefined }) })
              }}
            >
              <option value="1">不分栏</option>
              <option value="2">两栏</option>
              <option value="3">三栏</option>
            </select>
          </label>
          {eff.cols > 1 && (
            <label className="doc-hf-field">
              栏距
              <input
                className="tb-input doc-num"
                type="number"
                step="0.5"
                min="0"
                value={Math.round(eff.colGap * 10) / 10}
                onChange={(e) =>
                  Number.isFinite(e.target.valueAsNumber) &&
                  e.target.valueAsNumber >= 0 &&
                  onPatch({ colGap: e.target.valueAsNumber })
                }
              />
              mm
            </label>
          )}
          {eff.cols > 1 && (
            <label
              className="doc-hf-field"
              title="Word 的不等宽分栏：逐栏宽按缇原值写回 w:col。屏上 CSS columns 只能等宽，这里只管 docx 往返"
            >
              不等宽
              <input
                type="checkbox"
                checked={!!eff.colsLayout?.widths?.length}
                onChange={(e) => {
                  if (!e.target.checked) {
                    onPatch({ colsLayout: undefined })
                    return
                  }
                  const widths = eff.colsLayout?.widths?.length
                    ? eff.colsLayout.widths
                    : Array.from({ length: eff.cols }, () => ({
                        w: Math.round(((contentWidth) * 15) / eff.cols),
                      }))
                  onPatch({ colsLayout: { equalWidth: false, widths } })
                }}
              />
            </label>
          )}
          {eff.cols > 1 && !!eff.colsLayout?.widths?.length && (
            <span className="doc-hf-field" title="缇原值，直接写回 w:col/@w:w；屏上仍按等宽显示">
              栏宽(缇)
              {eff.colsLayout!.widths!.map((c, i) => (
                <input
                  key={i}
                  className="tb-input doc-num"
                  type="number"
                  step="1"
                  min="1"
                  style={{ width: 72, marginRight: 4 }}
                  value={c.w}
                  onChange={(ev) => {
                    const v = ev.target.valueAsNumber
                    if (!Number.isFinite(v) || v <= 0) return
                    const widths = eff.colsLayout!.widths!.map((x, j) =>
                      j === i ? { ...x, w: Math.round(v) } : x,
                    )
                    onPatch({ colsLayout: { ...eff.colsLayout, widths } })
                  }}
                />
              ))}
            </span>
          )}
          <span className="tb-sep" />
          <label className="doc-hf-field" title="本节页码型别：写回 w:pgNumType/@w:fmt；屏上页码由域算，这里管 Word 里的显示格式">
            页码格式
            <select
              className="tb-select"
              value={page.pageNum?.fmt ?? ''}
              onChange={(e) => onPatch({ pageNum: { ...page.pageNum, fmt: e.target.value || undefined } })}
            >
              <option value="">（默认 1,2,3）</option>
              <option value="decimal">1, 2, 3</option>
              <option value="lowerRoman">i, ii, iii</option>
              <option value="upperRoman">I, II, III</option>
              <option value="lowerLetter">a, b, c</option>
              <option value="upperLetter">A, B, C</option>
            </select>
          </label>
          <label className="doc-hf-field" title="本节起始页码：写回 w:pgNumType/@w:start；留空表示接着上一节排">
            起始页
            <input
              className="tb-input doc-num"
              type="number"
              min="1"
              value={page.pageNum?.start ?? ''}
              placeholder="接续"
              onChange={(e) => {
                const v = e.target.valueAsNumber
                onPatch({ pageNum: { ...page.pageNum, start: e.target.value === '' || !Number.isFinite(v) || v < 1 ? undefined : Math.floor(v) } })
              }}
            />
          </label>
          <span className="doc-pg-borders" title="页面边框：走 docx 包原生槽，随 .odoc 与 docx 往返；v0.192 起屏上纸面与打印预览同步显示">
            <label className="tb-check">
              <input
                type="checkbox"
                checked={!!page.pageBorders}
                onChange={(e) => onPatch({ pageBorders: e.target.checked ? { ...defaultBorders } : undefined })}
              />
              页面边框
            </label>
            {page.pageBorders && (
              <>
                <select
                  className="tb-select"
                  value={page.pageBorders.style}
                  onChange={(e) => onPatch({ pageBorders: { ...page.pageBorders!, style: e.target.value } })}
                  title="线型（只认四档，其它档位导入时宁缺毋滥）"
                >
                  {borderStyles.map((s) => <option key={s} value={s}>{s}</option>)}
                </select>
                <input
                  className="tb-input doc-color"
                  type="color"
                  value={`#${page.pageBorders.color}`}
                  onChange={(e) => onPatch({ pageBorders: { ...page.pageBorders!, color: e.target.value.replace(/^#/, '').toUpperCase() } })}
                  title="边框颜色"
                />
                <input
                  className="tb-input doc-num"
                  type="number"
                  min={2}
                  max={96}
                  step={2}
                  value={page.pageBorders.size}
                  onChange={(e) => onPatch({ pageBorders: { ...page.pageBorders!, size: Math.max(2, Math.min(96, Number(e.target.value) || 4)) } })}
                  title="线宽（w:sz，八分之一磅，2–96）"
                />
              </>
            )}
          </span>
          {hasPage && (
            <button type="button" className="tb-btn" onClick={onReset} title="恢复 A4 + 默认边距 + 不分栏">重置</button>
          )}
        </div>
  )
}
