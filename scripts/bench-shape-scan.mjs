// 一次性量化探针（v0.244）：pptx 每形状 7+ 次 firstDesc 在大 deck 下是否真的慢。
// 跑法：npx vite-node scripts/bench-shape-scan-probe.mjs
import JSZip from 'jszip'
import { pptxBytesToDeck } from '../src/lib/pptx-import.ts'

const P = 'http://schemas.openxmlformats.org/presentationml/2006/main'
const A = 'http://schemas.openxmlformats.org/drawingml/2006/main'
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const PKG = 'http://schemas.openxmlformats.org/package/2006/relationships'
const THEME = `<a:theme xmlns:a="${A}"><a:themeElements><a:clrScheme name="T"><a:dk1><a:srgbClr val="111111"/></a:dk1><a:lt1><a:srgbClr val="FFFFFF"/></a:lt1><a:dk2><a:srgbClr val="44546A"/></a:dk2><a:lt2><a:srgbClr val="E7E6E6"/></a:lt2><a:accent1><a:srgbClr val="4472C4"/></a:accent1><a:accent2><a:srgbClr val="ED7D31"/></a:accent2><a:accent3><a:srgbClr val="A5A5A5"/></a:accent3><a:accent4><a:srgbClr val="FFC000"/></a:accent4><a:accent5><a:srgbClr val="5B9BD5"/></a:accent5><a:accent6><a:srgbClr val="70AD47"/></a:accent6><a:hlink><a:srgbClr val="0563C1"/></a:hlink><a:folHlink><a:srgbClr val="954F72"/></a:folHlink></a:clrScheme><a:fontScheme name="F"><a:majorFont><a:latin typeface="Calibri"/></a:majorFont><a:minorFont><a:latin typeface="Calibri"/></a:minorFont></a:fontScheme></a:themeElements></a:theme>`
const MASTER = `<p:sldMaster xmlns:p="${P}" xmlns:a="${A}" xmlns:r="${R}"><p:cSld><p:spTree/></p:cSld><p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink" dk1="dk1" lt1="lt1" dk2="dk2" lt2="lt2"/></p:sldMaster>`
const MASTER_RELS = `<Relationships xmlns="${PKG}"><Relationship Id="rId1" Type="${R}/theme" Target="../theme/theme1.xml"/></Relationships>`

// 一枚「缺 rPr/defRPr/bodyPr/pPr」的形状：那几次 firstDesc 全子树走完（最坏口径）
const shape = (id, deep) => {
  const filler = deep ? `<a:effectLst><a:outerShdw blurRad="400" dist="200"><a:srgbClr val="000000"/></a:outerShdw></a:effectLst><a:ln w="10000"><a:solidFill><a:srgbClr val="FF0000"/></a:solidFill></a:ln>` : ''
  return `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="S${id}"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr>${filler}</p:spPr><p:txBody><a:p><a:r><a:t>形状 ${id}</a:t></a:r></a:p></p:txBody></p:sp>`
}
const slideXml = (n, perSlide) => `<p:sld xmlns:p="${P}" xmlns:a="${A}" xmlns:r="${R}"><p:cSld><p:spTree>${Array.from({length:perSlide},(_,i)=>shape(i+2+n*1000,true)).join('')}</p:spTree></p:cSld></p:sld>`
const SLIDE_RELS = `<Relationships xmlns="${PKG}"/>`

async function fixture(pages, perSlide) {
  const zip = new JSZip()
  zip.file('ppt/theme/theme1.xml', THEME)
  zip.file('ppt/slideMasters/slideMaster1.xml', MASTER)
  zip.file('ppt/slideMasters/_rels/slideMaster1.xml.rels', MASTER_RELS)
  for (let i = 1; i <= pages; i++) {
    zip.file(`ppt/slides/slide${i}.xml`, slideXml(i, perSlide))
    zip.file(`ppt/slides/_rels/slide${i}.xml.rels`, SLIDE_RELS)
  }
  return new Uint8Array(await zip.generateAsync({ type: 'arraybuffer', compression: 'STORE' }))
}
const median = (xs) => [...xs].sort((a,b)=>a-b)[Math.floor(xs.length/2)]
for (const [pages, per] of [[10,10],[40,10],[120,10],[40,40],[40,120]]) {
  const bytes = await fixture(pages, per)
  await pptxBytesToDeck(bytes)
  const times = []
  for (let r=0;r<3;r++){ const t=performance.now(); await pptxBytesToDeck(bytes); times.push(performance.now()-t) }
  console.log(`页=${String(pages).padStart(3)} 每页形状=${String(per).padStart(3)} (共${String(pages*per).padStart(5)}): ${median(times).toFixed(1).padStart(8)}ms`)
}
