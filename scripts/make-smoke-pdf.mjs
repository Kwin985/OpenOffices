import fs from 'node:fs'
import path from 'node:path'
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib'

const doc = await PDFDocument.create()
const page = doc.addPage([595, 842])
const font = await doc.embedFont(StandardFonts.Helvetica)
page.drawText('ArtsOffice Harmony PDF smoke test', { x: 60, y: 760, size: 20, font, color: rgb(0.1, 0.3, 0.8) })
page.drawText('Page 1 - rendered by pdf.js inside ArkWeb', { x: 60, y: 720, size: 12, font })
const bytes = await doc.save()
const out = path.join(process.env.TEMP, 'artsoffice-smoke.pdf')
fs.writeFileSync(out, bytes)
console.log(out, bytes.length)
