import { useState, type Dispatch, type SetStateAction } from 'react'
import './DocStylePanel.css'
import {
  BUILTIN_STYLE_IDS,
  TABLE_COND_LABEL,
  TABLE_COND_TYPES,
  type DocxStyleInfo,
  type TableCond,
  type TableCondType,
} from '../lib/docx-light'
import type { BorderSide, CellEdge } from '../lib/cell-style'

export type StyleBorderSel = { style: string; pt: number; hex: string }

type Props = {
  styles: DocxStyleInfo[]
  bdSel: StyleBorderSel
  setBdSel: Dispatch<SetStateAction<StyleBorderSel>>
  onPatchStyle: (id: string, p: Partial<DocxStyleInfo>) => void
  onAddParagraph: () => void
  onAddCharacter: () => void
  onAddTable: () => void
  onRemoveStyle: (id: string) => void
  borderStyles: { css: string; label: string }[]
  borderWidths: readonly number[]
  cellEdges: readonly CellEdge[]
  edgeLabel: Record<CellEdge, string>
  borderCss: (style: string, pt: number, hex: string) => string
  borderParts: (v: string | null | undefined) => BorderSide | null
}

const TABLE_BD_KEYS = ['bdTop', 'bdRight', 'bdBottom', 'bdLeft', 'bdInsideH', 'bdInsideV'] as const
type TableBdKey = (typeof TABLE_BD_KEYS)[number]
const TABLE_BD_LABEL: Record<TableBdKey, string> = {
  bdTop: '上',
  bdRight: '右',
  bdBottom: '下',
  bdLeft: '左',
  bdInsideH: '内横',
  bdInsideV: '内竖',
}

const btn = (label: string, onClick: () => void, active = false, title?: string) => (
  <button
    key={label + title}
    type="button"
    className={`tb-btn${active ? ' tb-active' : ''}`}
    onClick={onClick}
    title={title}
    aria-label={title || label}
    aria-pressed={active || undefined}
  >
    {label}
  </button>
)

export default function DocStylePanel({
  styles,
  bdSel,
  setBdSel,
  onPatchStyle,
  onAddParagraph,
  onAddCharacter,
  onAddTable,
  onRemoveStyle,
  borderStyles,
  borderWidths,
  cellEdges,
  edgeLabel,
  borderCss,
  borderParts,
}: Props) {
  const [condOpenId, setCondOpenId] = useState<string | null>(null)
  const [condType, setCondType] = useState<TableCondType>('firstRow')
  return (
    <div className="doc-style-panel">
      <div className="doc-style-head">
        <span className="editor-hint">
          命名样式：定义一改，挂着该样式的段落/表格全文即时变；存盘导出写入 Word 样式表。
          段落/字符/表格三类各在自己的维度上，手调格式（行距、逐格边框等）永远优先于样式，套用不清手调。
        </span>
        <button className="tb-btn" onClick={onAddParagraph} title="新建一枚本文档的段落样式（自动命名 ooS1…），编辑后可在「样式」下拉里套用">
          新建段落样式
        </button>
        <button className="tb-btn" onClick={onAddCharacter} title="新建一枚字符样式（v0.113）：套到选中的文字上，只改字号/粗斜/颜色这类文字外观">
          新建字符样式
        </button>
        <button className="tb-btn" onClick={onAddTable} title="新建一枚表格样式（v0.114）：套到整张表上，管表线型/默认格边距/格底纹与表内文字，逐格手调仍优先">
          新建表格样式
        </button>
      </div>
      {styles.length === 0 && (
        <span className="editor-status">这份文档还没有命名样式——「新建样式」起一枚，或用带样式表的 docx 导入自动带进来</span>
      )}
      {styles.map((s) => {
        const builtin = BUILTIN_STYLE_IDS.test(s.id)
        const num = (v: string) => (v === '' ? undefined : Number(v))
        const conds = s.kind === 'table' ? (s.table?.cond ?? {}) : {}
        const condKeys = TABLE_COND_TYPES.filter((t) => conds[t])
        /** 条件层改动（v0.116）：动某一块只动那一块，不动同级其它部位 */
        const patchCond = (type: TableCondType, p: Partial<TableCond> | null) =>
          onPatchStyle(s.id, {
            table: {
              ...(s.table ?? {}),
              cond: p === null ? { ...conds, [type]: undefined } : { ...conds, [type]: { ...(conds[type] ?? {}), ...p } },
            },
          })
        return (
          <>
          <div
            key={s.id}
            className="doc-style-row"
            title={builtin ? `${s.name}（${s.id}）：库内置样式，屏幕呈现与导出都走 Word 内置定义，这里只读` : `${s.id}${s.basedOn ? `，基于 ${s.basedOn}` : ''}`}
          >
            {builtin ? (
              <span className="doc-style-name">
                {s.name}
                <i className="doc-style-tag">内置</i>
              </span>
            ) : s.kind === 'list' ? (
              <>
                <span className="doc-style-name">
                  {s.name}
                  <i className="doc-style-tag">符面</i>
                </span>
                <button
                  className="tb-btn doc-style-del"
                  onClick={() => onRemoveStyle(s.id)}
                  title="删除这条列表符面专字：只去掉屏幕上的 ::marker 规则，文档内容不动"
                >
                  删
                </button>
              </>
            ) : (
              <>
                <input
                  className="tb-input doc-style-name"
                  value={s.name}
                  onChange={(e) => onPatchStyle(s.id, { name: e.target.value.trim() || s.id })}
                />
                <label className="doc-style-field" title="字号（像素，1px=0.75pt）">
                  <input
                    className="tb-input doc-style-num"
                    type="number"
                    step="0.5"
                    min="5"
                    value={s.run.sizePx ?? ''}
                    placeholder="字号"
                    onChange={(e) => onPatchStyle(s.id, { run: { ...s.run, sizePx: num(e.target.value) } })}
                  />
                </label>
                <label className="doc-style-chk" title="粗体">
                  <input
                    type="checkbox"
                    checked={!!s.run.bold}
                    onChange={(e) => onPatchStyle(s.id, { run: { ...s.run, bold: e.target.checked || undefined } })}
                  />
                  粗
                </label>
                <label className="doc-style-chk" title="斜体">
                  <input
                    type="checkbox"
                    checked={!!s.run.italic}
                    onChange={(e) => onPatchStyle(s.id, { run: { ...s.run, italic: e.target.checked || undefined } })}
                  />
                  斜
                </label>
                <input
                  className="doc-style-color"
                  type="color"
                  title="文字颜色"
                  value={/^#[0-9a-f]{6}$/i.test(s.run.color ?? '') ? s.run.color! : '#000000'}
                  onChange={(e) => onPatchStyle(s.id, { run: { ...s.run, color: e.target.value } })}
                />
                {s.kind === 'character' ? (
                  <i className="doc-style-tag">字符</i>
                ) : s.kind === 'table' ? (
                  <>
                    <i className="doc-style-tag">表格</i>
                    <span className="tb-sep" />
                    {(() => {
                      const t = s.table ?? {}
                      const patchT = (p: Partial<NonNullable<DocxStyleInfo['table']>>) =>
                        onPatchStyle(s.id, { table: { ...t, ...p } })
                      const css = borderCss(bdSel.style, bdSel.pt, bdSel.hex)
                      const on = (k: TableBdKey) => borderParts(t[k]) !== null
                      const toggle = (k: TableBdKey) => patchT({ [k]: on(k) ? undefined : css })
                      const padNum = (k: 'padTopPx' | 'padRightPx' | 'padBottomPx' | 'padLeftPx', v: string) => {
                        const n = Number(v)
                        patchT({ [k]: v === '' || !Number.isFinite(n) || n < 0 ? undefined : n })
                      }
                      return (
                        <>
                          <select
                            className="tb-select"
                            value={bdSel.style}
                            title="边框线型：先选它，再点要加的边"
                            onChange={(e) => setBdSel({ ...bdSel, style: e.target.value })}
                          >
                            {borderStyles.map((o) => (
                              <option key={o.css} value={o.css}>
                                {o.label}
                              </option>
                            ))}
                          </select>
                          <select
                            className="tb-select"
                            value={String(bdSel.pt)}
                            title="边框粗细（磅，Word 边框对话框的那几档）"
                            onChange={(e) => setBdSel({ ...bdSel, pt: Number(e.target.value) })}
                          >
                            {borderWidths.map((p) => (
                              <option key={p} value={String(p)}>
                                {p} 磅
                              </option>
                            ))}
                          </select>
                          <label className="tb-color" title="边框颜色">
                            色
                            <input type="color" value={bdSel.hex} onChange={(e) => setBdSel({ ...bdSel, hex: e.target.value })} />
                          </label>
                          {TABLE_BD_KEYS.map((k) =>
                            btn(
                              TABLE_BD_LABEL[k],
                              () => toggle(k),
                              on(k),
                              `${on(k) ? '去掉' : '加上'}${TABLE_BD_LABEL[k]}（表级那一层，逐格手调的边框压得住它）`,
                            ),
                          )}
                          <select
                            className="tb-select"
                            value={t.align ?? ''}
                            title="整张表的水平位置（w:jc）"
                            onChange={(e) => patchT({ align: e.target.value || undefined })}
                          >
                            <option value="">表位置</option>
                            <option value="left">左</option>
                            <option value="center">居中</option>
                            <option value="right">右</option>
                          </select>
                          <label className="tb-color" title="默认格底纹（样式自己的 w:tcPr/w:shd，逐格底纹优先）">
                            格底
                            <input
                              type="color"
                              value={/^#[0-9a-f]{6}$/i.test(t.background ?? '') ? t.background! : '#ffffff'}
                              onChange={(e) => patchT({ background: e.target.value })}
                            />
                          </label>
                          {btn('无底', () => patchT({ background: undefined }), false, '清掉默认格底纹')}
                          {(['上', '右', '下', '左'] as const).map((lab, i) => {
                            const key = (['padTopPx', 'padRightPx', 'padBottomPx', 'padLeftPx'] as const)[i]
                            return (
                              <label key={key} className="doc-style-field" title={`格边距·${lab}（像素）`}>
                                <input
                                  className="tb-input doc-style-num"
                                  type="number"
                                  step="1"
                                  min="0"
                                  value={t[key] ?? ''}
                                  placeholder={`边${lab}`}
                                  onChange={(e) => padNum(key, e.target.value)}
                                />
                              </label>
                            )
                          })}
                          {btn(
                            `条件 ${condKeys.length}`,
                            () => setCondOpenId(condOpenId === s.id ? null : s.id),
                            condOpenId === s.id,
                            '条件层（v0.116）：按部位再压一层——首行加粗、奇偶行底纹、四角这一类',
                          )}
                        </>
                      )
                    })()}
                  </>
                ) : (
                  <>
                <select
                  className="tb-select"
                  value={s.para.align ?? ''}
                  title="对齐"
                  onChange={(e) => onPatchStyle(s.id, { para: { ...s.para, align: e.target.value || undefined } })}
                >
                  <option value="">对齐</option>
                  <option value="left">左</option>
                  <option value="center">中</option>
                  <option value="right">右</option>
                  <option value="justify">两端</option>
                </select>
                <input
                  className="tb-input doc-style-num"
                  type="number"
                  step="0.05"
                  min="0"
                  value={s.para.lineHeight ?? ''}
                  placeholder="行距"
                  title={s.para.lineRule === 'exact' || s.para.lineRule === 'atLeast' ? '绝对行距（像素）' : '行距倍数'}
                  onChange={(e) => onPatchStyle(s.id, { para: { ...s.para, lineHeight: num(e.target.value) } })}
                />
                <select
                  className="tb-select"
                  value={s.para.lineRule ?? 'auto'}
                  title="行距规则"
                  onChange={(e) => onPatchStyle(s.id, { para: { ...s.para, lineRule: (e.target.value || 'auto') as DocxStyleInfo['para']['lineRule'] } })}
                >
                  <option value="auto">倍</option>
                  <option value="exact">固定</option>
                  <option value="atLeast">最小</option>
                </select>
                <input
                  className="tb-input doc-style-num"
                  type="number"
                  step="1"
                  min="0"
                  value={s.para.spaceBeforePx ?? ''}
                  placeholder="段前"
                  title="段前距（像素）"
                  onChange={(e) => onPatchStyle(s.id, { para: { ...s.para, spaceBeforePx: num(e.target.value) } })}
                />
                <input
                  className="tb-input doc-style-num"
                  type="number"
                  step="1"
                  min="0"
                  value={s.para.spaceAfterPx ?? ''}
                  placeholder="段后"
                  title="段后距（像素）"
                  onChange={(e) => onPatchStyle(s.id, { para: { ...s.para, spaceAfterPx: num(e.target.value) } })}
                />
                  </>
                )}
                <button                       className="tb-btn doc-style-del" onClick={() => onRemoveStyle(s.id)} title="删除此样式，并摘掉全文对它的引用">
                  删
                </button>
              </>
            )}
          </div>
          {!builtin && s.kind === 'table' && condOpenId === s.id && (
            <div className="doc-tblcond-panel">
              <div className="doc-tblcond-row">
                <select
                  className="tb-select"
                  value={condType}
                  title="要加哪个部位"
                  onChange={(e) => setCondType(e.target.value as TableCondType)}
                >
                  {TABLE_COND_TYPES.filter((t) => !conds[t]).map((t) => (
                    <option key={t} value={t}>
                      {TABLE_COND_LABEL[t]}
                    </option>
                  ))}
                </select>
                <button
                  className="tb-btn"
                  disabled={!condType || !!conds[condType]}
                  onClick={() => condType && patchCond(condType, {})}
                  title="加一块条件：Word 的「表样式」对话框里也是先勾部位再调样子"
                >
                  加这个部位
                </button>
                <span className="editor-hint">
                  按部位压一层：位置由行列现算（奇数行就是第 1、3、5…行），手调的逐格格式永远在上面。
                  导出时连带给表写上 <code>w:tblLook</code> 这枚闸门：没有它，Word 认不出这些部位。
                </span>
              </div>
              {condKeys.length === 0 && <span className="editor-status">还没有条件层；上面选一个部位加上</span>}
              {condKeys.map((type) => {
                const c = conds[type]!
                const patchC = (p: Partial<TableCond>) => patchCond(type, p)
                const padNumC = (k: keyof TableCond, v: string) => {
                  const n = Number(v)
                  patchC({ [k]: v === '' || !Number.isFinite(n) || n < 0 ? undefined : n })
                }
                return (
                  <div key={type} className="doc-tblcond-row">
                    <span className="doc-tblcond-name" title={`w:tblStylePr w:type="${type}"`}>
                      {TABLE_COND_LABEL[type]}
                    </span>
                    <label className="tb-color" title="这一部位的格底纹">
                      底
                      <input
                        type="color"
                        value={/^#[0-9a-f]{6}$/i.test(c.background ?? '') ? c.background! : '#ffffff'}
                        onChange={(e) => patchC({ background: e.target.value })}
                      />
                    </label>
                    <button className="tb-btn" onClick={() => patchC({ background: undefined })} title="不给底纹">
                      无底
                    </button>
                    <label className="doc-style-chk" title="这一部位的文字加粗">
                      <input type="checkbox" checked={!!c.bold} onChange={(e) => patchC({ bold: e.target.checked || undefined })} />
                      粗
                    </label>
                    {(['上', '右', '下', '左'] as const).map((lab, i) => {
                      const key = (['padTopPx', 'padRightPx', 'padBottomPx', 'padLeftPx'] as const)[i]
                      return (
                        <label key={key} className="doc-style-field" title={`格边距·${lab}（像素）`}>
                          <input
                            className="tb-input doc-style-num"
                            type="number"
                            step="1"
                            min="0"
                            value={c[key] ?? ''}
                            placeholder={`边${lab}`}
                            onChange={(e) => padNumC(key, e.target.value)}
                          />
                        </label>
                      )
                    })}
                    <span className="tb-sep" />
                    {cellEdges.map((edge) => {
                      const on = borderParts(c.borders?.[edge] ?? '') !== null
                      const toggleBd = () => {
                        const css = borderCss(bdSel.style, bdSel.pt, bdSel.hex)
                        const next = { ...(c.borders ?? {}) }
                        if (on) delete next[edge]
                        else next[edge] = css
                        patchC({ borders: next })
                      }
                      return btn(
                        edgeLabel[edge] ?? edge,
                        toggleBd,
                        on,
                        `${on ? '去掉' : '加上'}${edgeLabel[edge] ?? edge}的边框（线型/粗细/颜色按上方「表格」那支笔来）`,
                      )
                    })}
                    <label className="doc-style-field" title="这一部位的行高（px，仅行型条件 firstRow/lastRow/奇数行/偶数行 在 Word 里生效）">
                      <input
                        className="tb-input doc-style-num"
                        type="number"
                        step="1"
                        min="0"
                        value={c.rowHeightPx ?? ''}
                        placeholder="行高"
                        onChange={(e) => {
                          const n = Number(e.target.value)
                          patchC({
                            rowHeightPx: e.target.value === '' || !Number.isFinite(n) || n < 0 ? undefined : n,
                          })
                        }}
                      />
                    </label>
                    <button className="tb-btn doc-style-del" onClick={() => patchCond(type, null)} title="去掉这一部位">
                      删
                    </button>
                  </div>
                )
              })}
            </div>
          )}
          </>
        )
      })}
    </div>
  )
}
