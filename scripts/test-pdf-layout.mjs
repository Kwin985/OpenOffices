// v0.311 守卫：未标记 PDF 的版面块回退。
//
// Weavon 对未标记页面按版式抽块；本项目只借“文字项几何 → 近似版面块”这一层，
// 不做 OCR、不生成结构树，也不保证多栏阅读顺序。

import fs from 'node:fs'
import { layoutTextBlocks } from '../src/lib/pdf-layout.ts'

const ok = []
const bad = []
const check = (name, cond, extra = '') => (cond ? ok : bad).push(name + (extra ? ` — ${extra}` : ''))
const eq = (name, got, want) => check(name, JSON.stringify(got) === JSON.stringify(want), `得到 ${JSON.stringify(got)} / 期望 ${JSON.stringify(want)}`)
const read = (p) => fs.readFileSync(new URL(p, import.meta.url), 'utf8')

const ui = read('../src/components/PdfViewer.tsx')
const panel = read('../src/components/PdfStructPanel.tsx')
const css = read('../src/components/PdfViewer.css')

/** 显示空间 TextItemGeom：左上原点，box 是包围盒 */
const item = (str, x, y, o = {}) => {
  const size = o.size ?? 12
  const w = o.w ?? Math.max(size * 0.5, str.length * size * 0.6)
  const h = o.h ?? size
  return { x, y, size, box: { x, y, w, h }, str }
}

// ---- 1. 空输入与过滤 ---------------------------------------------------
{
  eq('空数组无块', layoutTextBlocks([]), { blocks: [], truncated: false, totalBlocks: 0 })
  eq('空白项无块', layoutTextBlocks([item('   ', 0, 0)]), { blocks: [], truncated: false, totalBlocks: 0 })
  eq('零宽项丢弃', layoutTextBlocks([item('x', 0, 0, { w: 0 })]).totalBlocks, 0)
  eq('NaN 丢弃', layoutTextBlocks([{ ...item('x', 0, 0), box: { x: NaN, y: 0, w: 10, h: 10 } }]).totalBlocks, 0)
  const input = [item('B', 0, 30), item('A', 0, 0)]
  const before = input.map((v) => v.str)
  layoutTextBlocks(input)
  eq('不修改输入顺序', input.map((v) => v.str), before)
}

// ---- 2. 单块、行内空格与 CJK ------------------------------------------
{
  const one = layoutTextBlocks([item('Hello', 10, 20, { w: 30 })])
  eq('单块数量', one.totalBlocks, 1)
  eq('单块不截断', one.truncated, false)
  eq('单块文字', one.blocks[0].text, 'Hello')
  eq('单块行', one.blocks[0].lines, ['Hello'])
  eq('单块包围盒', [one.blocks[0].x, one.blocks[0].y, one.blocks[0].w, one.blocks[0].h], [10, 20, 30, 12])
  eq('单块项数', one.blocks[0].itemCount, 1)
  eq('单块字号', one.blocks[0].size, 12)
  eq('单块 id', one.blocks[0].id, 'b1')

  const spaced = layoutTextBlocks([item('Hello', 0, 10, { w: 28 }), item('world', 34, 10, { w: 30 })])
  eq('行内间隙补空格', spaced.blocks[0].text, 'Hello world')
  eq('行内两文字项', spaced.blocks[0].itemCount, 2)

  const cjk = layoutTextBlocks([item('你', 0, 10, { w: 12 }), item('好', 12, 10, { w: 12 })])
  eq('CJK 相邻不补空格', cjk.blocks[0].text, '你好')

  const explicit = layoutTextBlocks([item('Hello ', 0, 10, { w: 34 }), item('world', 36, 10, { w: 30 })])
  eq('已有空格不重复', explicit.blocks[0].text, 'Hello world')

  const far = layoutTextBlocks([item('Hello', 0, 10, { w: 30 }), item('World', 80, 10, { w: 30 })])
  eq('大水平间隙拆块', far.blocks.map((b) => b.text), ['Hello', 'World'])
}

// ---- 3. 行、段落与多栏 -------------------------------------------------
{
  const twoLines = layoutTextBlocks([item('First', 0, 10, { w: 30 }), item('Second', 0, 28, { w: 40 })])
  eq('相近两行并块', twoLines.totalBlocks, 1)
  eq('两行文字', twoLines.blocks[0].text, 'First\nSecond')
  eq('两行 lines', twoLines.blocks[0].lines, ['First', 'Second'])
  eq('两行包围盒高度', twoLines.blocks[0].h, 30)

  const paragraphGap = layoutTextBlocks([item('First', 0, 10, { w: 30 }), item('Second', 0, 70, { w: 40 })])
  eq('大垂直间隙拆块', paragraphGap.totalBlocks, 2)
  eq('两块文字', paragraphGap.blocks.map((b) => b.text), ['First', 'Second'])

  const columns = layoutTextBlocks([
    item('Left', 0, 10, { w: 60 }),
    item('Right', 200, 10, { w: 60 }),
    item('left2', 0, 28, { w: 60 }),
    item('right2', 200, 28, { w: 60 }),
  ])
  eq('两栏分块', columns.totalBlocks, 2)
  eq('左栏两行', columns.blocks[0].lines, ['Left', 'left2'])
  eq('右栏两行', columns.blocks[1].lines, ['Right', 'right2'])
  eq('左栏项数', columns.blocks[0].itemCount, 2)
  eq('右栏项数', columns.blocks[1].itemCount, 2)

  const columnRerun = layoutTextBlocks([
    item('Right', 200, 9, { w: 60 }),
    item('Left', 0, 10, { w: 60 }),
  ])
  eq('右栏先到、左栏回退不拼行', columnRerun.totalBlocks, 2)
  eq('回退两行各自成块', columnRerun.blocks.map((b) => b.lines), [['Right'], ['Left']])
}

{
  const cells = layoutTextBlocks([
    item('A1', 0, 10, { w: 30 }),
    item('B1', 100, 10, { w: 30 }),
    item('A2', 0, 28, { w: 30 }),
    item('B2', 100, 28, { w: 30 }),
  ])
  eq('表格两列分块', cells.totalBlocks, 2)
  eq('表格左列', cells.blocks[0].lines, ['A1', 'A2'])
}

// ---- 4. 截断与顺序 -----------------------------------------------------
{
  const three = [item('Top', 0, 10), item('Mid', 0, 80), item('Bottom', 0, 150)]
  const blocked = layoutTextBlocks(three, { maxBlocks: 2 })
  eq('maxBlocks 截断块数', blocked.blocks.length, 2)
  eq('maxBlocks 报截断', blocked.truncated, true)
  eq('maxBlocks 总块数', blocked.totalBlocks, 3)
  eq('截断后 id 连续', blocked.blocks.map((b) => b.id), ['b1', 'b2'])
  eq('maxBlocks 0 至少一块', layoutTextBlocks(three, { maxBlocks: 0 }).blocks.length, 1)
}

{
  const one = layoutTextBlocks([item('Hello world', 0, 10, { w: 80 })], { maxChars: 3 })
  eq('maxChars 块文字截断', one.blocks[0].text, 'Hel…')
  eq('maxChars 行保留全文', one.blocks[0].lines, ['Hello world'])
  eq('maxChars 报截断', one.truncated, true)
  eq('maxChars 0 保留一字', layoutTextBlocks([item('Hello', 0, 10)], { maxChars: 0 }).blocks[0].text, 'H…')
}

{
  const sorted = layoutTextBlocks([item('B', 200, 10), item('A', 0, 70), item('C', 0, 10)])
  eq('块按上到下、左到右排', sorted.blocks.map((b) => b.text), ['C', 'B', 'A'])
}

// ---- 5. UI 接线 --------------------------------------------------------
{
  check('引入版面纯函数', /layoutTextBlocks, type PdfLayoutBlock/.test(ui))
  check('版面块状态', /const \[layoutBlocks, setLayoutBlocks\] = useState<PdfLayoutBlock\[\]>\(\[\]\)/.test(ui))
  check('版面截断状态', /const \[layoutTruncated, setLayoutTruncated\] = useState\(false\)/.test(ui))
  check('版面总块数状态', /const \[layoutTotal, setLayoutTotal\] = useState\(0\)/.test(ui))
  check('版面加载状态', /const \[layoutLoading, setLayoutLoading\] = useState\(false\)/.test(ui))
  check('版面错误状态', /const \[layoutError, setLayoutError\] = useState\(''\)/.test(ui))
  check('换文档清版面块', /setLayoutBlocks\(\[\]\)[\s\S]{0,120}setLayoutTruncated\(false\)[\s\S]{0,120}setLayoutLoading\(false\)/.test(ui))
  check('读取结构树后判断回退', /const tree = raw \? \(await import\('\.\.\/lib\/pdf-struct'\)\)\.normalizePdfStructTree\(raw\) : null[\s\S]{0,120}if \(!tree\)/.test(ui))
  check('无结构树才抽文字几何', /if \(!tree\)[\s\S]{0,400}const geoms = await loadPageGeom\(d, page\)/.test(ui))
  check('版面纯函数接线', /const layout = layoutTextBlocks\(geoms\)/.test(ui))
  check('落版面块与截断', /setLayoutBlocks\(layout\.blocks\)[\s\S]{0,120}setLayoutTruncated\(layout\.truncated\)[\s\S]{0,120}setLayoutTotal\(layout\.totalBlocks\)/.test(ui))
  check('截断提示区分块数与文字', /layoutTotal > layoutBlocks\.length[\s\S]{0,160}只显示前 \$\{layoutBlocks\.length\} \/ \$\{layoutTotal\} 块/.test(panel))
  check('版面错误单独落账', /setLayoutError\(failStatus\(e, '读取版面文字失败'\)\)/.test(ui))
  check('版面请求同样吃序号守卫', /const geoms = await loadPageGeom\(d, page\)[\s\S]{0,120}seq !== structSeq\.current/.test(ui))
  check('回退区标题', /按版面抽到 \{layoutBlocks\.length\} 块/.test(panel))
  check('明确不是结构树/OCR', /不是结构树\/OCR/.test(panel))
  check('块列表渲染', /layoutBlocks\.map\(\(b, i\) =>/.test(panel))
  check('块文字与项数', /className="pdf-layout-text" title=\{b\.text\}[\s\S]{0,100}\{b\.text\}[\s\S]{0,160}\{b\.itemCount\} 项/.test(panel))
  check('无文字层不做 OCR', /这一页没有可抽取的文字层（可能是扫描件；不做 OCR）/.test(panel))
  check('阅读顺序不保证', /阅读顺序也不保证/.test(panel))
  check('无结构树免责声明保留', /不推断内容不可访问/.test(panel))
  check('版面回退不参与写回', !/writeAnnosTo[\s\S]{0,3000}layoutBlocks/.test(ui.slice(ui.indexOf('const writeAnnosTo'), ui.indexOf('const writeAnnosTo') + 3000)))
  check('结构树接口仍只调一次', (ui.match(/getStructTree/g) ?? []).length === 1)
}

// ---- 6. CSS ------------------------------------------------------------
{
  check('版面列表容器', /\.pdf-layout-list \{/.test(css))
  check('列表独立滚动', /\.pdf-layout-list \{[\s\S]{0,120}overflow: auto/.test(css))
  check('块行布局', /\.pdf-layout-block \{[\s\S]{0,160}display: flex/.test(css))
  check('块文字三行截断', /\.pdf-layout-text \{[\s\S]{0,260}-webkit-line-clamp: 3/.test(css))
  check('块文字换行', /\.pdf-layout-text \{[\s\S]{0,220}white-space: pre-wrap/.test(css))
  check('项数标注', /\.pdf-layout-meta \{/.test(css))
}

console.log(`\nPDF 版面块：${ok.length}/${ok.length + bad.length} 通过`)
if (bad.length) {
  console.log('\n失败：')
  for (const b of bad) console.log(' - ' + b)
  process.exitCode = 1
}
