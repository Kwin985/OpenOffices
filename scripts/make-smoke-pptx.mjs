import fs from 'node:fs'
import path from 'node:path'
import PptxGenJS from 'pptxgenjs'

const pptx = new PptxGenJS()
pptx.layout = 'LAYOUT_WIDE'
const slide = pptx.addSlide()
slide.addText('ArtsOffice Harmony PPTX smoke test', { x: 0.6, y: 0.6, w: 8, h: 0.8, fontSize: 28, bold: true, color: '1F4E79' })
slide.addText('打开、编辑、保存流程验证。', { x: 0.6, y: 1.6, w: 8, h: 0.6, fontSize: 16 })
const out = path.join(process.env.TEMP, 'artsoffice-smoke.pptx')
await pptx.writeFile({ fileName: out })
console.log(out, fs.statSync(out).size)
