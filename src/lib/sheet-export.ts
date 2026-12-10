import type { WorkbookPayload } from './fs'
import { renderChartPng } from './chart'
import { exportPdfWithOverlay, measurePrintLayout } from './pdfprint'
import { sheetsToPrintHtml } from './sheet-print'
import { applyVerticalPads, measureSheetPrint } from './sheet-print-measure'
import { planSheetFit } from './sheet-print-setup'
import type { SheetFit } from './sheet-print-setup'

export interface SheetPrintContext {
  dateText: string
  fileName?: string
}

/**
 * 表格导出 PDF 的整条纸面流水线：图表的位图、分页 HTML、量行高、压页高档、
 * 写居中留白，最后交给 PrintToPdf。只在用户按「导出 PDF」时动态取，
 * 首开表格不需要 sheet-print / sheet-print-setup / sheet-cf-print 这一叠。
 */
export async function exportSheetPdf(
  path: string,
  payload: WorkbookPayload,
  printCtx: SheetPrintContext,
): Promise<string[]> {
  // 图表住在浮动图片里，画布上的东西 PrintToPdf 抓不到：按 VChart 现渲染的位图贴回网格
  const chartImages: (string | undefined)[][] = []
  for (const s of payload.sheets) {
    const list: (string | undefined)[] = []
    for (const c of s.charts ?? []) {
      try {
        list.push(await renderChartPng(c))
      } catch {
        list.push(undefined)
      }
    }
    chartImages.push(list)
  }

  let res = sheetsToPrintHtml(payload, chartImages, printCtx)
  let box = document.createElement('div')
  box.innerHTML = res.html

  // 「缩放到 N 页高」与「上下居中」要按**实测的行高**说话，而实测只能在挂起来之后拿到，
  // 于是来回几趟：按计划缩放建一次 → 量 → 压出页高档重建 → 量稳了才把居中留白写回同一份 DOM。
  // 每一趟都**重新量**才落笔（留白只认最终缩放那一份实测），所以压完还得再量一趟；
  // 不需要这一层的表（没勾这两样）一趟就过，导出仍旧一次建、一次量都没有
  let fitNotes: string[] = []
  if (res.plans.some((p) => p.fitToHeightPages || p.vCentered)) {
    const zooms: (number | null)[] = res.plans.map(() => null)
    // 页高档那句要说在**压它的那一趟**：压完再量的那一趟只会说"这档已经够了"，账就丢了。
    // 每张表占一格、后面的趟覆盖前面的（同一张只会缩到更低一档，留最后一档才是实话）；
    // 居中的账反过来，只在最终缩放定下之后量出来的那一份才算数
    const squeezeNotes: (string[] | null)[] = res.plans.map(() => null)
    let centerNotes: string[] = []
    let settled = false
    for (let pass = 0; pass < 5 && !settled; pass++) {
      const measures = await measurePrintLayout(box, measureSheetPrint)
      const fits: (SheetFit | null)[] = measures.map((m, i) => {
        const plan = res.plans[i]
        if (!m || !plan) return null
        return planSheetFit(m, plan, {
          capacityHeightPx: res.job.capacityHeightPx,
          measuredZoom: zooms[i] ?? plan.zoom,
        })
      })
      fits.forEach((f, i) => {
        const tall = (f?.notes ?? []).filter((n) => n.includes('页高'))
        if (tall.length) squeezeNotes[i] = tall
      })
      centerNotes = fits.flatMap((f) => (f?.notes ?? []).filter((n) => !n.includes('页高')))
      if (!fits.some((f) => f?.zoom != null)) {
        applyVerticalPads(box, fits)
        settled = true
        break
      }
      fits.forEach((f, i) => {
        if (f?.zoom != null) zooms[i] = f.zoom
      })
      res = sheetsToPrintHtml(payload, chartImages, printCtx, { zooms })
      box = document.createElement('div')
      box.innerHTML = res.html
    }
    if (!settled) {
      squeezeNotes.push(['压了五趟还没把行数压进目标页数，纸上按最后一趟的缩放排、不按上下居中排'])
    }
    fitNotes = [...squeezeNotes.flatMap((n) => n ?? []), ...centerNotes]
  }

  const notes = [...res.notes, ...fitNotes]
  const job = res.job
  try {
    await exportPdfWithOverlay(path, box, {
      // 纸面、四边距、页眉页脚都由打印计划说话（文件里声明过就照它，没声明沿用表格历史的 A4 横向）
      pageSizeInches: job.pageSizeInches,
      marginsSides: job.margins,
      pageStyle: job.pageStyle,
    })
    return notes
  } finally {
    box.innerHTML = ''
  }
}
