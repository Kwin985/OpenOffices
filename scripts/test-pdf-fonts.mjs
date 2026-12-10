// v0.323 守卫：当前页字体使用面板。
//
// Weavon embedded engine 会写 Unicode 字体子集；本项目只把 pdf.js 文字层与字体
// 对象读得到的信息汇总成清单，不判断字体文件是否嵌入，也不冒充子集校验。

import fs from 'node:fs'
import { pdfFontSubsetName, pdfFontUsage } from '../src/lib/pdf-fonts.ts'

const ok = []
const bad = []
const check = (name, cond, extra = '') => (cond ? ok : bad).push(name + (extra ? ` — ${extra}` : ''))
const eq = (name, got, want) =>
  check(name, JSON.stringify(got) === JSON.stringify(want), `得到 ${JSON.stringify(got)} / 期望 ${JSON.stringify(want)}`)
const read = (p) => fs.readFileSync(new URL(p, import.meta.url), 'utf8')
const ui = read('../src/components/PdfViewer.tsx')
const css = read('../src/components/PdfViewer.css')

// ---- 1. 子集前缀 -------------------------------------------------------
{
  eq('普通字体名不是子集', pdfFontSubsetName('Helvetica'), {
    label: 'Helvetica',
    subset: false,
  })
  eq('字体名去首尾空白', pdfFontSubsetName('  Helvetica  '), {
    label: 'Helvetica',
    subset: false,
  })
  eq('六位大写前缀识别子集', pdfFontSubsetName('ABCDEF+SimSun'), {
    label: 'SimSun',
    subset: true,
  })
  eq('子集前缀后的空白也去掉', pdfFontSubsetName('ABCDEF+  SimSun  '), {
    label: 'SimSun',
    subset: true,
  })
  eq('五位前缀不算子集', pdfFontSubsetName('ABCDE+Font'), {
    label: 'ABCDE+Font',
    subset: false,
  })
  eq('小写前缀不算子集', pdfFontSubsetName('abcdef+Font'), {
    label: 'abcdef+Font',
    subset: false,
  })
  eq('空子集名退回原名', pdfFontSubsetName('ABCDEF+'), {
    label: 'ABCDEF+',
    subset: false,
  })
  eq('空字体名', pdfFontSubsetName(''), { label: '', subset: false })
}

// ---- 2. 按 fontName 汇总 ----------------------------------------------
{
  eq('null 无字体', pdfFontUsage(null), [])
  eq('undefined 无字体', pdfFontUsage(undefined), [])
  eq('空数组无字体', pdfFontUsage([]), [])
  eq('非数组无字体', pdfFontUsage({ items: [] }), [])

  const items = [
    { str: 'Hello', fontName: 'f1', height: 12 },
    { str: ' world', fontName: 'f1', height: 14 },
    { str: '   ', fontName: 'f1', height: 10 },
    { str: 'Serif', fontName: 'f2', height: 11 },
    { str: '!', fontName: 'f3' },
    null,
    7,
    { str: 42, fontName: 'f1' },
  ]
  const styles = {
    f1: { fontFamily: 'sans-serif' },
    f2: { fontFamily: 'serif' },
    f3: { fontFamily: 'monospace' },
    fx: { fontFamily: 'sans-serif' },
  }
  const faces = {
    f1: { name: 'Helvetica', fallbackName: 'sans-serif', bold: true },
    f2: { name: 'ABCDEF+Times', fallbackName: 'serif', italic: true },
    f3: { isType3Font: true },
  }
  eq('字体汇总与排序', pdfFontUsage(items, styles, faces), [
    {
      fontName: 'f1',
      label: 'Helvetica',
      family: 'sans-serif',
      chars: 10,
      runs: 2,
      minSize: 12,
      maxSize: 14,
      bold: true,
      italic: false,
      type3: false,
      subset: false,
    },
    {
      fontName: 'f2',
      label: 'Times',
      family: 'serif',
      chars: 5,
      runs: 1,
      minSize: 11,
      maxSize: 11,
      bold: false,
      italic: true,
      type3: false,
      subset: true,
    },
    {
      fontName: 'f3',
      label: 'monospace',
      family: 'monospace',
      chars: 1,
      runs: 1,
      minSize: 0,
      maxSize: 0,
      bold: false,
      italic: false,
      type3: true,
      subset: false,
    },
  ])

  eq(
    'faces 缺失时退回 styles 通用族',
    pdfFontUsage([{ str: 'A', fontName: 'fx', height: 9 }], styles, null),
    [
      {
        fontName: 'fx',
        label: 'sans-serif',
        family: 'sans-serif',
        chars: 1,
        runs: 1,
        minSize: 9,
        maxSize: 9,
        bold: false,
        italic: false,
        type3: false,
        subset: false,
      },
    ],
  )
  eq(
    '未知字体用内部名',
    pdfFontUsage([{ str: 'A', fontName: 'g9' }], null, null),
    [
      {
        fontName: 'g9',
        label: 'g9',
        family: '',
        chars: 1,
        runs: 1,
        minSize: 0,
        maxSize: 0,
        bold: false,
        italic: false,
        type3: false,
        subset: false,
      },
    ],
  )
  eq(
    '缺 fontName 用占位名',
    pdfFontUsage([{ str: 'A' }], null, null).map((f) => f.fontName),
    ['(未知字体)'],
  )
  eq(
    '非法高度归零',
    pdfFontUsage([
      { str: 'A', fontName: 'f', height: -1 },
      { str: 'B', fontName: 'f', height: Number.NaN },
      { str: 'C', fontName: 'f', height: Number.POSITIVE_INFINITY },
    ]).map((f) => [f.minSize, f.maxSize]),
    [[0, 0]],
  )
  eq(
    'loadedName 作为字体名回退',
    pdfFontUsage([{ str: 'A', fontName: 'f' }], null, { f: { loadedName: 'LoadedFont' } })[0]
      ?.label,
    'LoadedFont',
  )
  eq(
    'name 优先于 loadedName',
    pdfFontUsage([{ str: 'A', fontName: 'f' }], null, {
      f: { name: 'RealFont', loadedName: 'LoadedFont' },
    })[0]?.label,
    'RealFont',
  )
  eq(
    '空白文字不计字符/段数',
    pdfFontUsage([{ str: ' \t\n ', fontName: 'f' }]),
    [],
  )

  const before = JSON.stringify(items)
  pdfFontUsage(items, styles, faces)
  eq('字体统计不改输入', JSON.stringify(items), before)
}

// ---- 3. UI 接线 -------------------------------------------------------
{
  check('引入字体模块', /from '\.\.\/lib\/pdf-fonts'/.test(ui))
  check('字体状态', /const \[fontUses, setFontUses\] = useState<PdfFontUse\[\] \| null>\(null\)/.test(ui))
  check('字体加载状态', /const \[fontLoading, setFontLoading\] = useState\(false\)/.test(ui))
  check('字体错误状态', /const \[fontError, setFontError\] = useState\(''\)/.test(ui))
  check('字体请求序号', /const fontSeq = useRef\(0\)/.test(ui))
  check('只在属性页读取字体', /if \(!doc \|\| sideTab !== 'info'\) return[\s\S]{0,120}fontSeq\.current/.test(ui))
  check('读文字层', /const tc = await p\.getTextContent\(\)/.test(ui))
  check('读 operator list 以解析字体对象', /await p\.getOperatorList\(\)/.test(ui))
  check('读 commonObjs 字体对象', /p\.commonObjs\.get\(name\)/.test(ui))
  check('字体汇总走纯函数', /pdfFontUsage\(tc\.items, tc\.styles, faces\)/.test(ui))
  check('换页作废旧字体请求', /fontSeq\.current \+= 1/.test(ui))
  check('显示当前页字体标题', /当前页字体/.test(ui))
  check('字体行映射', /fontUses\.map\(\(f\) =>/.test(ui))
  check('显示子集标记', /f\.subset[\s\S]{0,180}子集/.test(ui))
  check('显示 Type3 标记', /f\.type3[\s\S]{0,180}Type3/.test(ui))
  check('显示粗体标记', /f\.bold && <span className="pdf-font-badge">粗<\/span>/.test(ui))
  check('显示斜体标记', /f\.italic && <span className="pdf-font-badge">斜<\/span>/.test(ui))
  check('显示字符/段数', /\{f\.chars\} 字 \/ \{f\.runs\} 段/.test(ui))
  check('不判断字体嵌入', /不判断字体文件是否嵌入/.test(ui))
  check('扫描件不做 OCR', /扫描件不做 OCR/.test(ui))
}

// ---- 4. CSS ------------------------------------------------------------
{
  check('字体面板容器', /\.pdf-info-fonts \{/.test(css))
  check('字体名省略号', /\.pdf-font-name \{[\s\S]{0,180}text-overflow: ellipsis/.test(css))
  check('字体标记样式', /\.pdf-font-badge \{[\s\S]{0,160}white-space: nowrap/.test(css))
  check('字体统计省略号', /\.pdf-font-meta \{[\s\S]{0,160}text-overflow: ellipsis/.test(css))
}

console.log(`\nPDF 字体使用：${ok.length}/${ok.length + bad.length} 通过`)
if (bad.length) {
  console.log('\n失败：')
  for (const b of bad) console.log(' - ' + b)
  process.exitCode = 1
}
