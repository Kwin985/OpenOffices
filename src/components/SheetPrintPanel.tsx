import { useState } from 'react'
import type { PrintHfPayload, PrintMarginsPayload, SheetPrintPayload } from '../lib/fs'
import {
  EMPTY_HF,
  HF_CODES,
  PAPER_OPTIONS,
  addBreak,
  draftOf,
  draftPaperNotes,
  hfSlotsToText,
  hfTextToSlots,
  inchToMm,
  mmToInch,
  paperMm,
  rectToSqref,
  removeBreak,
  spanToSqref,
  sqrefToRect,
  sqrefToSpan,
  validateDraft,
} from '../lib/sheet-print-ui'
import type { HfSlots } from '../lib/sheet-print-ui'
import { columnLetter } from '../lib/sheet-print-setup'

type HfSec = 'header' | 'footer'
type HfVariant = 'odd' | 'even' | 'first'
type HfSlot = keyof typeof EMPTY_HF

export interface PrintSelection {
  r1: number
  c1: number
  r2: number
  c2: number
}

interface Props {
  sheetName: string
  initial: SheetPrintPayload | null
  maxRows: number
  maxCols: number
  selection: PrintSelection | null
  sheetAlive: boolean
  onConfirm: (p: SheetPrintPayload) => void
  onClear: () => void
  onClose: () => void
  onHint: (msg: string) => void
}

const MARGIN_FIELDS: Array<[keyof PrintMarginsPayload, string]> = [
  ['top', '上'],
  ['bottom', '下'],
  ['left', '左'],
  ['right', '右'],
  ['header', '页眉区'],
  ['footer', '页脚区'],
]

function numVal(raw: string): number | null {
  return raw === '' ? null : Number(raw)
}

export default function SheetPrintPanel({
  sheetName,
  initial,
  maxRows,
  maxCols,
  selection,
  sheetAlive,
  onConfirm,
  onClear,
  onClose,
  onHint,
}: Props) {
  const [draft, setDraft] = useState<SheetPrintPayload>(() => draftOf(initial))
  const [areaText, setAreaText] = useState(() => rectToSqref(initial?.printArea ?? null))
  const [titleRowsText, setTitleRowsText] = useState(() => spanToSqref('rows', initial?.titleRows ?? null))
  const [titleColsText, setTitleColsText] = useState(() => spanToSqref('cols', initial?.titleCols ?? null))
  const [breakRow, setBreakRow] = useState('')
  const [breakCol, setBreakCol] = useState('')
  const [hfVariant, setHfVariant] = useState<HfVariant>('odd')
  const [hfFocus, setHfFocus] = useState<HfSlot>('center')

  const hadSetup = !!initial
  const patchDraft = (p: Partial<SheetPrintPayload>) => setDraft((d) => ({ ...d, ...p }))

  const areaChanged = (raw: string) => {
    setAreaText(raw)
    patchDraft({ printArea: raw.trim() ? sqrefToRect(raw) : null })
  }

  const titleRowsChanged = (raw: string) => {
    setTitleRowsText(raw)
    patchDraft({ titleRows: raw.trim() ? sqrefToSpan(raw, 'rows') : null })
  }

  const titleColsChanged = (raw: string) => {
    setTitleColsText(raw)
    patchDraft({ titleCols: raw.trim() ? sqrefToSpan(raw, 'cols') : null })
  }

  /** 用当前选区填一处：打印区域吃整个选区，重复标题行/列只吃选区的首行/首列 */
  const useSelection = (what: 'area' | 'titleRows' | 'titleCols') => {
    if (!selection) {
      onHint('先在表里选一块区域')
      return
    }
    const { r1, c1, r2, c2 } = selection
    if (what === 'area') {
      const text = rectToSqref({ startRow: r1, startColumn: c1, endRow: r2, endColumn: c2 })
      setAreaText(text)
      patchDraft({ printArea: sqrefToRect(text) })
    } else if (what === 'titleRows') {
      const text = spanToSqref('rows', [r1, r1])
      setTitleRowsText(text)
      patchDraft({ titleRows: [r1, r1] })
    } else {
      const text = spanToSqref('cols', [c1, c1])
      setTitleColsText(text)
      patchDraft({ titleCols: [c1, c1] })
    }
  }

  const addBreakAt = (kind: 'rows' | 'cols') => {
    const raw = kind === 'rows' ? breakRow : breakCol
    const at = Number(raw) - 1
    if (raw.trim() === '' || !Number.isInteger(at)) {
      onHint(kind === 'rows' ? '行号要填整数' : '列号要填整数（B 就是 2）')
      return
    }
    const max = kind === 'rows' ? maxRows : maxCols
    const cur = kind === 'rows' ? draft.rowBreaks : draft.colBreaks
    const res = addBreak(cur, at, max)
    if (res.note) {
      onHint(res.note)
      return
    }
    patchDraft(kind === 'rows' ? { rowBreaks: res.list } : { colBreaks: res.list })
    if (kind === 'rows') setBreakRow('')
    else setBreakCol('')
  }

  const patchHf = (sec: HfSec, slot: HfSlot, text: string) =>
    setDraft((d) => {
      const box: PrintHfPayload = { ...(d[sec] ?? {}) }
      const slots = hfTextToSlots(box[hfVariant])
      slots[slot] = text
      box[hfVariant] = hfSlotsToText(slots)
      return { ...d, [sec]: box }
    })

  // 插入要在新状态上算，不能拿渲染期那份 draft 闭包：连着按两枚格式码（同一批更新里）
  // 若各自从旧 draft 起算，后一枚会把前一枚顶掉——冒烟阶段一次插两码就是测这个
  const insertHfCode = (sec: HfSec, code: string) =>
    setDraft((d) => {
      const box: PrintHfPayload = { ...(d[sec] ?? {}) }
      const slots = hfTextToSlots(box[hfVariant])
      slots[hfFocus] = slots[hfFocus] + code
      box[hfVariant] = hfSlotsToText(slots)
      return { ...d, [sec]: box }
    })

  /** 边距两头各说各的话：界面是毫米，文件是英寸，来回只走这两枚函数 */
  const mmVal = (inch: number | null | undefined) =>
    inch == null || !Number.isFinite(inch) ? '' : String(inchToMm(inch))

  const patchMargin = (key: keyof PrintMarginsPayload, raw: string) => {
    const v = numVal(raw)
    patchDraft({ margins: { ...(draft.margins ?? {}), [key]: v == null ? null : mmToInch(v) } })
  }

  const printErrors = (): string[] => {
    const errs: string[] = []
    if (areaText.trim() && !draft.printArea) errs.push('打印区域要写成 A1:E18 这样（$ 可省），留空＝不设打印区域')
    if (titleRowsText.trim() && !draft.titleRows) errs.push('重复标题行要写成 1:2 这样（整行的区间，不是格子）')
    if (titleColsText.trim() && !draft.titleCols) errs.push('重复标题列要写成 A:B 这样（整列的区间）')
    return [...errs, ...validateDraft(draft, { maxRows, maxCols })]
  }

  const draftErrs = printErrors()
  const paperNow = paperMm(draft.paperSize)
  const paperNotes = draftPaperNotes(draft)
  const hfSlots: Record<HfSec, HfSlots> = {
    header: hfTextToSlots(draft.header?.[hfVariant]),
    footer: hfTextToSlots(draft.footer?.[hfVariant]),
  }

  const hfRow = (sec: HfSec, label: string) => (
    <div className="print-hf-row">
      <span className="print-hf-label">{label}</span>
      {(['left', 'center', 'right'] as HfSlot[]).map((slot) => (
        <input
          key={slot}
          className={`print-hf print-hf-${slot}`}
          placeholder={slot === 'left' ? '左' : slot === 'center' ? '中' : '右'}
          value={hfSlots[sec][slot]}
          onFocus={() => setHfFocus(slot)}
          onChange={(e) => patchHf(sec, slot, e.target.value)}
        />
      ))}
      <span className="print-hf-codes">
        {HF_CODES.map((c) => (
          <button
            key={c.code}
            className="tool-btn"
            title={`往当前框里插入 ${c.code}（${c.label}）`}
            onClick={() => insertHfCode(sec, c.code)}
          >
            {c.label}
          </button>
        ))}
      </span>
    </div>
  )

  const breakChips = (list: number[] | undefined, kind: 'rows' | 'cols') =>
    (list ?? []).map((i) => (
      <span key={`${kind}${i}`} className="print-chip">
        {kind === 'rows' ? `第 ${i + 1} 行开始新页` : `${columnLetter(i)} 列开始新页`}
        <button
          className="print-chip-x"
          title="删掉这个分页符"
          onClick={() =>
            patchDraft(
              kind === 'rows'
                ? { rowBreaks: removeBreak(list, i) }
                : { colBreaks: removeBreak(list, i) },
            )
          }
        >
          ×
        </button>
      </span>
    ))

  const confirm = () => {
    if (!sheetAlive) {
      onHint(`「${sheetName}」这张表已经不在了，先关掉这个面板`)
      return
    }
    if (draftErrs.length) {
      onHint(draftErrs[0])
      return
    }
    onConfirm(draft)
  }

  return (
    <div className="print-pop">
      <div className="print-pop-title">
        页面设置 · {sheetName}
        <span className="print-pop-sub">
          {hadSetup ? '文件里带着纸面设置' : '这张表还没声明纸面设置，下面是我们打印用的默认纸'}
        </span>
      </div>
      <div className="print-pop-grid">
        <fieldset className="print-sec">
          <legend>纸张</legend>
          <label>
            方向
            <select
              value={draft.orientation ?? 'portrait'}
              onChange={(e) => patchDraft({ orientation: e.target.value })}
            >
              <option value="portrait">竖版</option>
              <option value="landscape">横版</option>
            </select>
          </label>
          <label>
            纸张
            <select
              value={String(draft.paperSize ?? 9)}
              onChange={(e) => patchDraft({ paperSize: Number(e.target.value) })}
            >
              {PAPER_OPTIONS.map((o) => (
                <option key={o.code} value={String(o.code)}>{o.label}</option>
              ))}
            </select>
          </label>
          <div className="print-pop-hint">
            {paperNow
              ? `竖版 ${paperNow[0]} × ${paperNow[1]} mm · 纸号 ${draft.paperSize}`
              : `纸号 ${draft.paperSize} 我们量不出尺寸，纸上按默认纸排`}
          </div>
        </fieldset>
        <fieldset className="print-sec">
          <legend>缩放</legend>
          <label className="print-inline">
            <input
              type="radio"
              name="print-scale-mode"
              checked={!draft.fitToPage}
              onChange={() => patchDraft({ fitToPage: false })}
            />
            调整为
            <input
              className="print-num"
              type="number"
              min={10}
              max={400}
              disabled={!!draft.fitToPage}
              value={draft.scale ?? ''}
              onChange={(e) => patchDraft({ scale: numVal(e.target.value) })}
            />
            %
          </label>
          <label className="print-inline">
            <input
              type="radio"
              name="print-scale-mode"
              checked={!!draft.fitToPage}
              onChange={() => patchDraft({ fitToPage: true })}
            />
            缩放到
            <input
              className="print-num"
              type="number"
              min={0}
              max={99}
              disabled={!draft.fitToPage}
              value={draft.fitToWidth ?? ''}
              onChange={(e) => patchDraft({ fitToWidth: numVal(e.target.value) })}
            />
            页宽 ×
            <input
              className="print-num"
              type="number"
              min={0}
              max={99}
              disabled={!draft.fitToPage}
              value={draft.fitToHeight ?? ''}
              onChange={(e) => patchDraft({ fitToHeight: numVal(e.target.value) })}
            />
            页高
          </label>
          <label>
            页面顺序
            <select
              value={draft.pageOrder ?? 'downThenOver'}
              onChange={(e) => patchDraft({ pageOrder: e.target.value })}
            >
              <option value="downThenOver">先向下再向右</option>
              <option value="overThenDown">先向右再向下</option>
            </select>
          </label>
        </fieldset>
        <fieldset className="print-sec">
          <legend>边距（毫米）</legend>
          <div className="print-margin-grid">
            {MARGIN_FIELDS.map(([key, label]) => (
              <label key={key} className="print-margin">
                {label}
                <input
                  type="number"
                  step="0.1"
                  value={mmVal(draft.margins?.[key])}
                  onChange={(e) => patchMargin(key, e.target.value)}
                />
              </label>
            ))}
          </div>
        </fieldset>
        <fieldset className="print-sec">
          <legend>这张纸上还要什么</legend>
          <div className="print-checks">
            <label>
              <input type="checkbox" checked={!!draft.gridLines} onChange={(e) => patchDraft({ gridLines: e.target.checked })} />
              打印网格线
            </label>
            <label>
              <input type="checkbox" checked={!!draft.headings} onChange={(e) => patchDraft({ headings: e.target.checked })} />
              打印行列标题
            </label>
            <label>
              <input type="checkbox" checked={!!draft.hCentered} onChange={(e) => patchDraft({ hCentered: e.target.checked })} />
              水平居中
            </label>
            <label>
              <input type="checkbox" checked={!!draft.vCentered} onChange={(e) => patchDraft({ vCentered: e.target.checked })} />
              垂直居中
            </label>
            <label>
              <input
                type="checkbox"
                checked={!!draft.oddEven}
                onChange={(e) => {
                  patchDraft({ oddEven: e.target.checked })
                  // 取消勾选后偶数页那版就没地方看了，把视线拉回奇数页，别让下拉停在一档灰上
                  if (!e.target.checked) setHfVariant('odd')
                }}
              />
              奇偶页另版
            </label>
            <label>
              <input
                type="checkbox"
                checked={!!draft.firstDiffers}
                onChange={(e) => {
                  patchDraft({ firstDiffers: e.target.checked })
                  if (!e.target.checked) setHfVariant('odd')
                }}
              />
              首页另版
            </label>
          </div>
          <label className="print-inline">
            起始页码
            <input
              className="print-num"
              type="number"
              min={1}
              value={draft.firstPageNumber ?? ''}
              onChange={(e) => patchDraft({ firstPageNumber: numVal(e.target.value) })}
            />
            <span className="print-pop-hint">留空＝自动</span>
          </label>
        </fieldset>
        <fieldset className="print-sec">
          <legend>打印区域与重复标题</legend>
          <label className="print-inline">
            打印区域
            <input value={areaText} placeholder="$A$1:$E$18（留空＝整张表）" onChange={(e) => areaChanged(e.target.value)} />
            <button className="tool-btn" onClick={() => useSelection('area')}>用当前选区</button>
          </label>
          <label className="print-inline">
            重复标题行
            <input className="print-short" value={titleRowsText} placeholder="1:2" onChange={(e) => titleRowsChanged(e.target.value)} />
            <button className="tool-btn" onClick={() => useSelection('titleRows')}>用选区首行</button>
          </label>
          <label className="print-inline">
            重复标题列
            <input className="print-short" value={titleColsText} placeholder="A:B" onChange={(e) => titleColsChanged(e.target.value)} />
            <button className="tool-btn" onClick={() => useSelection('titleCols')}>用选区首列</button>
          </label>
        </fieldset>
        <fieldset className="print-sec">
          <legend>手动分页符</legend>
          <div className="print-chips">
            {breakChips(draft.rowBreaks, 'rows')}
            {breakChips(draft.colBreaks, 'cols')}
            {!(draft.rowBreaks?.length || draft.colBreaks?.length) && (
              <span className="print-pop-hint">还没有：这一张纸由分页自己定</span>
            )}
          </div>
          <label className="print-inline">
            在第 N 行上方
            <input className="print-num" type="number" min={2} value={breakRow} onChange={(e) => setBreakRow(e.target.value)} />
            <button className="tool-btn" onClick={() => addBreakAt('rows')}>分页</button>
          </label>
          <label className="print-inline">
            在第 N 列左侧
            <input className="print-num" type="number" min={2} value={breakCol} onChange={(e) => setBreakCol(e.target.value)} />
            <button className="tool-btn" onClick={() => addBreakAt('cols')}>分页</button>
          </label>
          <div className="print-pop-hint">N 是「这一行/列自己开始新的一页」，与 Excel 写在文件里的 brk@id 同一个说法</div>
        </fieldset>
      </div>
      <fieldset className="print-sec print-sec-wide">
        <legend>页眉页脚</legend>
        <label className="print-inline">
          看哪一版
          <select value={hfVariant} onChange={(e) => setHfVariant(e.target.value as HfVariant)}>
            <option value="odd">奇数页</option>
            <option value="even" disabled={!draft.oddEven}>偶数页</option>
            <option value="first" disabled={!draft.firstDiffers}>首页</option>
          </select>
          <span className="print-pop-hint">先在框里点一下定位，再按格式码按钮往里插</span>
        </label>
        {hfRow('header', '页眉')}
        {hfRow('footer', '页脚')}
        <div className="print-checks">
          <label>
            <input
              type="checkbox"
              checked={draft.scaleWithDoc !== false}
              onChange={(e) => patchDraft({ scaleWithDoc: e.target.checked ? null : false })}
            />
            页眉页脚随文档缩放
          </label>
          <label>
            <input
              type="checkbox"
              checked={draft.alignWithMargins !== false}
              onChange={(e) => patchDraft({ alignWithMargins: e.target.checked ? null : false })}
            />
            与页边距对齐
          </label>
        </div>
        <div className="print-pop-hint">
          两枚都是 Excel 的默认勾：勾着＝不往文件里写。缩放那一档我们照 Excel 把页眉字号一起乘；
          取消「与页边距对齐」后我们铺到纸张边缘，Excel 铺到的是打印机的可打印区（窄一圈）
        </div>
      </fieldset>
      {draftErrs.length > 0 && (
        <ul className="print-pop-errs">
          {draftErrs.map((e) => (
            <li key={e}>{e}</li>
          ))}
        </ul>
      )}
      {paperNotes.length > 0 && (
        <div className="print-pop-notes">
          <div className="print-pop-notes-title">这几条会写进文件（别人在 Excel 里打印生效），我们的 PDF 上照下面说的兑现：</div>
          <ul>
            {paperNotes.map((n) => (
              <li key={n}>{n}</li>
            ))}
          </ul>
        </div>
      )}
      <div className="chart-pop-actions">
        <button
          className="tool-btn tool-btn-primary"
          disabled={draftErrs.length > 0 || !sheetAlive}
          onClick={confirm}
        >
          确定
        </button>
        {hadSetup && (
          <button className="tool-btn" onClick={onClear}>清除这张表的设置</button>
        )}
        <button className="tool-btn" onClick={onClose}>取消</button>
      </div>
      {!sheetAlive && <div className="print-pop-errs">「{sheetName}」这张表已经不在了，先关掉这个面板</div>}
    </div>
  )
}
