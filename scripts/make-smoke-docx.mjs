import fs from 'node:fs'
import path from 'node:path'
import { Document, Packer, Paragraph, TextRun } from 'docx'

const doc = new Document({
  sections: [
    {
      children: [
        new Paragraph({ children: [new TextRun({ text: 'ArtsOffice Harmony DOCX smoke test', bold: true, size: 32 })] }),
        new Paragraph({ children: [new TextRun('打开、编辑、保存流程验证。')] }),
      ],
    },
  ],
})
const bytes = await Packer.toBuffer(doc)
const out = path.join(process.env.TEMP, 'artsoffice-smoke.docx')
fs.writeFileSync(out, bytes)
console.log(out, bytes.length)
