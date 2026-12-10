// v0.314 守卫：PDF/A、PDF/UA 的 XMP 声明读取。
//
// Weavon 的 embedded PDF engine 会写 PDF/A-2u、PDF/UA-1 的标记与 XMP；这里只读
// pdf.js Metadata.getAll() 给出的元素字段，并用 getRaw() 补读属性形式；不验证
// 合规，也不写回任何元数据。

import fs from 'node:fs'
import {
  pdfStandardClaimsFromRawXmp,
  pdfStandardClaimsFromXmp,
} from '../src/lib/pdf-standards.ts'

const ok = []
const bad = []
const check = (name, cond, extra = '') => (cond ? ok : bad).push(name + (extra ? ` — ${extra}` : ''))
const eq = (name, got, want) =>
  check(name, JSON.stringify(got) === JSON.stringify(want), `得到 ${JSON.stringify(got)} / 期望 ${JSON.stringify(want)}`)
const read = (p) => fs.readFileSync(new URL(p, import.meta.url), 'utf8')

const ui = read('../src/components/PdfViewer.tsx')
const css = read('../src/components/PdfViewer.css')

// ---- 1. 空值与单标准 ------------------------------------------------
{
  const empty = { pdfa: '', pdfua: '' }
  eq('null 无声明', pdfStandardClaimsFromXmp(null), empty)
  eq('空对象无声明', pdfStandardClaimsFromXmp({}), empty)
  eq('空字符串 part 无声明', pdfStandardClaimsFromXmp({ 'pdfaid:part': '', 'pdfuaid:part': ' ' }), empty)
}

{
  eq(
    'PDF/A-2u',
    pdfStandardClaimsFromXmp({ 'pdfaid:part': '2', 'pdfaid:conformance': 'U' }),
    { pdfa: 'PDF/A-2u', pdfua: '' },
  )
  eq(
    'PDF/A-1b',
    pdfStandardClaimsFromXmp({ 'pdfaid:part': '1', 'pdfaid:conformance': 'b' }),
    { pdfa: 'PDF/A-1b', pdfua: '' },
  )
  eq(
    'PDF/UA-1',
    pdfStandardClaimsFromXmp({ 'pdfuaid:part': '1' }),
    { pdfa: '', pdfua: 'PDF/UA-1' },
  )
  eq(
    'PDF/A + PDF/UA',
    pdfStandardClaimsFromXmp({
      'pdfaid:part': '2',
      'pdfaid:conformance': 'U',
      'pdfuaid:part': '1',
    }),
    { pdfa: 'PDF/A-2u', pdfua: 'PDF/UA-1' },
  )
}

// ---- 2. 大小写、空白、数字与坏值 --------------------------------------
{
  eq(
    '键名大小写不敏感',
    pdfStandardClaimsFromXmp({ 'PDFAID:Part': '2', 'PdfAid:Conformance': 'u' }),
    { pdfa: 'PDF/A-2u', pdfua: '' },
  )
  eq(
    '值首尾空白清理',
    pdfStandardClaimsFromXmp({ 'pdfaid:part': ' 2 ', 'pdfaid:conformance': ' U ' }),
    { pdfa: 'PDF/A-2u', pdfua: '' },
  )
  eq(
    '数字 part 可用',
    pdfStandardClaimsFromXmp({ 'pdfaid:part': 2, 'pdfuaid:part': 1 }),
    { pdfa: 'PDF/A-2', pdfua: 'PDF/UA-1' },
  )
  eq(
    '缺 conformance 只报 part',
    pdfStandardClaimsFromXmp({ 'pdfaid:part': '2' }),
    { pdfa: 'PDF/A-2', pdfua: '' },
  )
  eq(
    '非数字 part 不冒充',
    pdfStandardClaimsFromXmp({ 'pdfaid:part': 'two', 'pdfuaid:part': 'x' }),
    { pdfa: '', pdfua: '' },
  )
  eq(
    'part 0 不冒充',
    pdfStandardClaimsFromXmp({ 'pdfaid:part': '0', 'pdfuaid:part': '0' }),
    { pdfa: '', pdfua: '' },
  )
  eq(
    '数组值不冒充',
    pdfStandardClaimsFromXmp({ 'pdfaid:part': ['2'], 'pdfuaid:part': ['1'] }),
    { pdfa: '', pdfua: '' },
  )
}

{
  const input = { 'pdfaid:part': '2', 'pdfaid:conformance': 'U', 'pdfuaid:part': '1' }
  const before = JSON.stringify(input)
  pdfStandardClaimsFromXmp(input)
  eq('不改写 XMP 输入', JSON.stringify(input), before)
}

// ---- 2b. 原文回退：属性形式与元素形式 --------------------------------
{
  const attr = `<x:xmpmeta xmlns:x="adobe:ns:meta/">
    <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
      <rdf:Description rdf:about=""
        xmlns:pdfaid="http://www.aiim.org/pdfa/ns/id/"
        xmlns:pdfuaid="http://www.aiim.org/pdfua/ns/id/"
        pdfaid:part="2" pdfaid:conformance="U" pdfuaid:part="1"/>
    </rdf:RDF>
  </x:xmpmeta>`
  eq(
    '属性形式补读',
    pdfStandardClaimsFromRawXmp(attr),
    { pdfa: 'PDF/A-2u', pdfua: 'PDF/UA-1' },
  )
  eq(
    '属性形式单引号',
    pdfStandardClaimsFromRawXmp(`<rdf:Description pdfaid:part='1' pdfaid:conformance='b'/>`),
    { pdfa: 'PDF/A-1b', pdfua: '' },
  )
  eq(
    '元素形式可读',
    pdfStandardClaimsFromRawXmp(`<rdf:Description>
      <pdfaid:part>2</pdfaid:part>
      <pdfaid:conformance>U</pdfaid:conformance>
      <pdfuaid:part>1</pdfuaid:part>
    </rdf:Description>`),
    { pdfa: 'PDF/A-2u', pdfua: 'PDF/UA-1' },
  )
  eq('原文空值', pdfStandardClaimsFromRawXmp(null), { pdfa: '', pdfua: '' })
  eq(
    '原文坏 part 不冒充',
    pdfStandardClaimsFromRawXmp(`<rdf:Description pdfaid:part="0" pdfuaid:part="two"/>`),
    { pdfa: '', pdfua: '' },
  )
  eq(
    '注释里的声明不算',
    pdfStandardClaimsFromRawXmp(`<!-- <pdfaid:part>2</pdfaid:part> --><rdf:Description/>`),
    { pdfa: '', pdfua: '' },
  )
  eq(
    '正文里的仿写不算',
    pdfStandardClaimsFromRawXmp(`<rdf:Description><dc:description>see pdfaid:part="2"</dc:description></rdf:Description>`),
    { pdfa: '', pdfua: '' },
  )
  eq(
    '对象缺项时用原文补 PDF/UA',
    pdfStandardClaimsFromXmp(
      { 'pdfaid:part': '1', 'pdfaid:conformance': 'B' },
      `<rdf:Description pdfuaid:part="1"/>`,
    ),
    { pdfa: 'PDF/A-1b', pdfua: 'PDF/UA-1' },
  )
  eq(
    '对象声明优先于原文',
    pdfStandardClaimsFromXmp(
      { 'pdfaid:part': '1', 'pdfaid:conformance': 'B' },
      `<rdf:Description pdfaid:part="2" pdfaid:conformance="U"/>`,
    ),
    { pdfa: 'PDF/A-1b', pdfua: '' },
  )
}

// ---- 3. UI 接线 -----------------------------------------------------
{
  check('引入 XMP 纯函数', /import \{ pdfStandardClaimsFromXmp \} from '\.\.\/lib\/pdf-standards'/.test(ui))
  check('XMP 状态', /const \[pdfXmp, setPdfXmp\] = useState<Record<string, unknown> \| null>\(null\)/.test(ui))
  check('XMP 原文状态', /const \[pdfXmpRaw, setPdfXmpRaw\] = useState<string \| null>\(null\)/.test(ui))
  check(
    '标准声明 useMemo',
    /const infoStd = useMemo\(\s*\(\) => pdfStandardClaimsFromXmp\(pdfXmp, pdfXmpRaw\),\s*\[pdfXmp, pdfXmpRaw\],\s*\)/.test(ui),
  )
  check(
    '换文档复位 XMP',
    /setPdfMarkInfo\(null\)[\s\S]{0,80}setPdfXmp\(null\)[\s\S]{0,40}setPdfXmpRaw\(null\)/.test(ui),
  )
  check('读取 Metadata.getAll', /meta\.metadata\?\.getAll\?\.\(\)/.test(ui))
  check('读取 Metadata.getRaw', /meta\.metadata\?\.getRaw\?\.\(\)/.test(ui))
  check('XMP 解析失败不拖垮属性', /XMP 解析失败不影响信息字典/.test(ui))
  check('落 XMP 状态', /setPdfXmp\(xmp\)/.test(ui))
  check('落 XMP 原文', /setPdfXmpRaw\(xmpRaw\)/.test(ui))
  check('显示 PDF/A', /PDF\/A：\{infoStd\.pdfa \|\| '未声明'\}/.test(ui))
  check('显示 PDF/UA', /PDF\/UA：\{infoStd\.pdfua \|\| '未声明'\}/.test(ui))
  check('标准声明标题', /标准声明（XMP）/.test(ui))
  check('不验证合规声明', /不验证结构树、语言、替代文本、字体嵌入或一致性/.test(ui))
  check(
    'XMP 不参与写回',
    !/writeAnnosTo[\s\S]{0,3000}pdfXmp/.test(
      ui.slice(ui.indexOf('const writeAnnosTo'), ui.indexOf('const writeAnnosTo') + 3000),
    ),
  )
}

// ---- 4. CSS ---------------------------------------------------------
{
  check('标准声明块', /\.pdf-info-std \{/.test(css))
  check('标准声明标题样式', /\.pdf-info-std-head \{/.test(css))
  check('标准声明成功色', /\.pdf-info-std \.ok \{/.test(css))
}

console.log(`\nPDF 标准声明：${ok.length}/${ok.length + bad.length} 通过`)
if (bad.length) {
  console.log('\n失败：')
  for (const b of bad) console.log(' - ' + b)
  process.exitCode = 1
}
