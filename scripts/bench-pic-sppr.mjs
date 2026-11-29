// 一次性量化探针（v0.244 立项用）：patchPicSppr 的 O(N²) 到底有多严重。
// 跑法：npx vite-node scripts/bench-pic-sppr-probe.mjs
import JSZip from 'jszip'

const { patchPicSppr } = await import('../src/lib/docx.ts')

const drawing = (id) => `<w:p><w:r><w:drawing><wp:inline><wp:docPr id="${id}" name="图${id}"/><a:graphic><a:graphicData><pic:pic><pic:blipFill><a:blip r:embed="rId1"/></pic:blipFill><pic:spPr><a:prstGeom prst="rect"/><a:noFill/></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>`

const bytesFor = async (n) => {
  const zip = new JSZip()
  const body = `<w:document xmlns:w="x" xmlns:wp="x" xmlns:a="x" xmlns:pic="x" xmlns:r="x"><w:body>${Array.from({ length: n }, (_, i) => drawing(i + 1)).join('')}</w:body></w:document>`
  zip.file('word/document.xml', body)
  return new Uint8Array(await zip.generateAsync({ type: 'arraybuffer', compression: 'STORE' }))
}

for (const n of [10, 50, 100, 200, 400]) {
  const bytes = await bytesFor(n)
  const items = Array.from({ length: n }, (_, i) => ({ docPrId: String(i + 1), blipRot: '1' }))
  const t0 = performance.now()
  await patchPicSppr(bytes, items)
  const ms = performance.now() - t0
  console.log(`N=${String(n).padStart(3)}  ${ms.toFixed(1).padStart(8)}ms   (${(ms / n).toFixed(2)}ms/张)`)
}
