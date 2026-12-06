/**
 * 鸿蒙端的 PDF 导出：把 `#oof-print-host` 里的打印覆盖层按纸张尺寸分页，
 * 逐页栅格化后写入 PDF。
 *
 * 桌面版走 WebView2 的 PrintToPdf（矢量、分页由排版引擎负责）；ArkWeb 没有
 * 等价的原生打印落盘接口，这里用「整层截图 + 按内容高度切片」实现同样的一份
 * 文件：页数、纸张、四边边距与调用方给的一致，文字/图形为位图。
 */
import { toPng } from 'html-to-image'
import { PDFDocument } from 'pdf-lib'
import { base64ToBytes } from './bridge'
import { writeFile } from './fs'

export interface ExportPdfOptions {
  margins?: [number, number, number, number]
  page?: [number, number] | null
}

const CSS_DPI = 96
const PIXEL_RATIO = 2

async function waitForImages(root: HTMLElement): Promise<void> {
  const images = Array.from(root.querySelectorAll('img'))
  await Promise.all(
    images.map((img) => (img.complete ? Promise.resolve() : img.decode().catch(() => undefined))),
  )
  if (document.fonts?.ready) await document.fonts.ready.catch(() => undefined)
}

async function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image()
    img.onload = () => resolve(img)
    img.onerror = () => reject(new Error('打印层截图解码失败'))
    img.src = src
  })
}

/** 把一张大图的指定纵向区间切成独立 JPEG（白底，避免透明变黑）。 */
function sliceToJpeg(source: HTMLImageElement, sourceY: number, sourceHeight: number): string {
  const canvas = document.createElement('canvas')
  canvas.width = source.naturalWidth
  canvas.height = sourceHeight
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('无法创建 PDF 画布')
  ctx.fillStyle = '#ffffff'
  ctx.fillRect(0, 0, canvas.width, canvas.height)
  ctx.drawImage(
    source,
    0,
    sourceY,
    source.naturalWidth,
    sourceHeight,
    0,
    0,
    source.naturalWidth,
    sourceHeight,
  )
  return canvas.toDataURL('image/jpeg', 0.92)
}

export async function exportPdfFromOverlay(filePath: string, opts: ExportPdfOptions): Promise<void> {
  const host = document.getElementById('oof-print-host')
  const overlay = host?.firstElementChild
  if (!host || !(overlay instanceof HTMLElement)) {
    throw new Error('找不到打印覆盖层，无法导出 PDF')
  }
  if (!filePath) throw new Error('导出 PDF 缺少目标路径')

  const margins = opts.margins ?? [0.5, 0.6, 0.5, 0.6]
  const [top, right, bottom, left] = margins
  const [pageWidthIn, pageHeightIn] = opts.page ?? [8.27, 11.69] // A4 竖版
  const contentWidthCss = Math.max(240, Math.round((pageWidthIn - left - right) * CSS_DPI))

  const hostStyleBefore = host.getAttribute('style') ?? ''
  const overlayWidthBefore = overlay.style.width
  const overlayBackgroundBefore = overlay.style.background
  host.style.cssText =
    `display:block;position:fixed;left:-200000px;top:0;width:${contentWidthCss}px;` +
    'background:#ffffff;z-index:-1;pointer-events:none;'
  overlay.style.width = `${contentWidthCss}px`
  overlay.style.background = '#ffffff'

  try {
    await waitForImages(overlay)
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
    )
    const contentHeightCss = Math.max(1, Math.ceil(overlay.scrollHeight))
    const dataUrl = await toPng(overlay, {
      cacheBust: true,
      pixelRatio: PIXEL_RATIO,
      width: contentWidthCss,
      height: contentHeightCss,
      backgroundColor: '#ffffff',
    })
    const image = await loadImage(dataUrl)
    if (image.naturalHeight < 1) throw new Error('打印层高度为 0，无法分页')

    const pdf = await PDFDocument.create()
    const pageWidthPt = pageWidthIn * 72
    const pageHeightPt = pageHeightIn * 72
    const contentWidthPt = Math.max(1, (pageWidthIn - left - right) * 72)
    const contentHeightPt = Math.max(1, (pageHeightIn - top - bottom) * 72)
    const pageHeightPx = Math.max(1, Math.round(contentHeightPt / 72 * CSS_DPI * PIXEL_RATIO))

    let sourceY = 0
    while (sourceY < image.naturalHeight) {
      const sliceHeight = Math.min(pageHeightPx, image.naturalHeight - sourceY)
      const jpeg = sliceToJpeg(image, sourceY, sliceHeight)
      const embedded = await pdf.embedJpg(base64ToBytes(jpeg.split(',')[1] ?? jpeg))
      const page = pdf.addPage([pageWidthPt, pageHeightPt])
      const drawnHeightPt = (sliceHeight / (CSS_DPI * PIXEL_RATIO)) * 72
      page.drawImage(embedded, {
        x: left * 72,
        y: pageHeightPt - top * 72 - drawnHeightPt,
        width: contentWidthPt,
        height: drawnHeightPt,
      })
      sourceY += sliceHeight
    }

    const bytes = await pdf.save()
    await writeFile(filePath, bytes)
  } finally {
    host.setAttribute('style', hostStyleBefore)
    overlay.style.width = overlayWidthBefore
    overlay.style.background = overlayBackgroundBefore
  }
}
