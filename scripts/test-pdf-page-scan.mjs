// v0.318 守卫：当前页文字层 / 图片对象检测（Weavon PdfPageFallback 思路）。
//
// 只判断“文本页 / 疑似扫描页 / 空白或纯矢量页”，不跑 OCR、不读像素；
// 真正的识别仍由 PdfViewer 的本地 OCR 按钮按需触发。

import fs from 'node:fs'
import {
  pdfPageScan,
  pdfPageTextChars,
} from '../src/lib/pdf-page-scan.ts'

const ok = []
const bad = []
const check = (name, cond, extra = '') => (cond ? ok : bad).push(name + (extra ? ` — ${extra}` : ''))
const eq = (name, got, want) => check(name, JSON.stringify(got) === JSON.stringify(want), `得到 ${JSON.stringify(got)} / 期望 ${JSON.stringify(want)}`)
const read = (p) => fs.readFileSync(new URL(p, import.meta.url), 'utf8')

const ui = read('../src/components/PdfViewer.tsx')
const css = read('../src/components/Workspace.css')

// ---- 1. 纯函数 ---------------------------------------------------------
{
  eq('文字项 null 为零', pdfPageTextChars(null), 0)
  eq('文字项 undefined 为零', pdfPageTextChars(undefined), 0)
  eq('文字项空数组为零', pdfPageTextChars([]), 0)
  eq('空白字符串不计数', pdfPageTextChars([{ str: ' \n\t ' }]), 0)
  eq('缺 str 不计数', pdfPageTextChars([{}, { str: 42 }, { str: null }]), 0)
  eq('中英文非空白计数', pdfPageTextChars([{ str: ' A ' }, { str: '中 文' }]), 3)
  eq('多枚文字项累加', pdfPageTextChars([{ str: 'abc' }, { str: ' de ' }]), 5)

  eq('无文字无图是空白/矢量', pdfPageScan(0, 0), {
    kind: 'graphics',
    textChars: 0,
    imageOps: 0,
  })
  eq('无文字有图是疑似扫描页', pdfPageScan(0, 3), {
    kind: 'scanned',
    textChars: 0,
    imageOps: 3,
  })
  eq('有文字是文本页', pdfPageScan(12, 0), {
    kind: 'text',
    textChars: 12,
    imageOps: 0,
  })
  eq('文字加图片仍是文本页', pdfPageScan(12, 4), {
    kind: 'text',
    textChars: 12,
    imageOps: 4,
  })
  eq('负数夹到零', pdfPageScan(-5, -2), {
    kind: 'graphics',
    textChars: 0,
    imageOps: 0,
  })
  eq('小数向下取整', pdfPageScan(1.9, 2.8), {
    kind: 'text',
    textChars: 1,
    imageOps: 2,
  })
  eq('NaN 与 Infinity 归零', pdfPageScan(Number.NaN, Number.POSITIVE_INFINITY), {
    kind: 'graphics',
    textChars: 0,
    imageOps: 0,
  })
}

// ---- 2. UI 接线 --------------------------------------------------------
{
  check('引入页面检测模块', /from '\.\.\/lib\/pdf-page-scan'/.test(ui))
  check('检测结果状态', /const \[ocrScan, setOcrScan\] = useState<PdfPageScan \| null>\(null\)/.test(ui))
  check('检测加载状态', /const \[ocrScanLoading, setOcrScanLoading\] = useState\(false\)/.test(ui))
  check('检测错误状态', /const \[ocrScanError, setOcrScanError\] = useState\(''\)/.test(ui))
  check('检测请求序号', /const ocrScanSeq = useRef\(0\)/.test(ui))
  check('只在 OCR 面板打开时检测', /if \(!ocrOpen \|\| !doc\) \{[\s\S]{0,120}ocrScanSeq\.current \+= 1/.test(ui))
  check('换页重跑检测', /void scanCurrentPage\(doc, curPage\)/.test(ui))
  check('并行取文字与图元', /Promise\.all\(\[p\.getTextContent\(\), p\.getOperatorList\(\)\]\)/.test(ui))
  check('统计图片绘制 operator', /OPS\.paintImageXObject[\s\S]{0,260}OPS\.paintInlineImageXObject/.test(ui))
  check('页面类型走纯函数', /pdfPageScan\(pdfPageTextChars\(tc\.items\), imageOps\)/.test(ui))
  check('检测请求序号守卫', /seq !== ocrScanSeq\.current/.test(ui))
  check('卸载/换页作废检测', /ocrScanSeq\.current \+= 1[\s\S]{0,80}\}/.test(ui))
  check('显示疑似扫描页提示', /疑似扫描页，建议用「识别本页」/.test(ui))
  check('显示已有文字层提示', /已有文字层，OCR 按需使用/.test(ui))
  check('显示空白/矢量页提示', /可能空白页或纯矢量页/.test(ui))
  check('检测不读像素', /不读像素、不做 OCR/.test(ui))
  const scanFnStart = ui.indexOf('const scanCurrentPage')
  const scanFnEnd = ui.indexOf('useEffect', scanFnStart)
  check(
    '检测不自动 OCR',
    scanFnStart >= 0 &&
      scanFnEnd > scanFnStart &&
      !/recognizeCanvas|ocrCurrentPage\(/.test(ui.slice(scanFnStart, scanFnEnd)),
  )
}

// ---- 3. CSS ------------------------------------------------------------
{
  check('检测行样式', /\.pdf-ocr-scan \{[\s\S]{0,120}color: var\(--text-2\)/.test(css))
  check('扫描页警示色', /\.pdf-ocr-scan\.warn \{[\s\S]{0,80}color: var\(--ppt\)/.test(css))
}

console.log(`\nPDF 页面检测：${ok.length}/${ok.length + bad.length} 通过`)
if (bad.length) {
  console.log('\n失败：')
  for (const b of bad) console.log(' - ' + b)
  process.exitCode = 1
}
