// v0.308 守卫：PDF 文档属性面板 / 可访问性基线 / 元数据写回。
// v0.316 扩：第一页 TextContent.lang 的文档 /Lang 只读读取。
//
// 借鉴 Weavon embedded PDF engine 把信息字典、/MarkInfo 与 PDF/UA 状态当一等状态
// 的做法；这里只钉可读取、可编辑、可写回的那一层，不冒充 PDF/UA 合规认证。

import fs from 'node:fs'
import {
  EMPTY_PDF_INFO,
  PDF_INFO_EDITABLES,
  applyPdfInfo,
  normalizePdfInfo,
  pdfDateLabel,
  pdfDocumentLanguage,
  pdfInfoAccessibility,
  pdfInfoDirtyFields,
  pdfInfoFromInfo,
  pdfKeywordsToArray,
} from '../src/lib/pdf-info.ts'

const ok = []
const bad = []
const check = (name, cond, extra = '') => (cond ? ok : bad).push(name + (extra ? ` — ${extra}` : ''))
const eq = (name, got, want) => check(name, JSON.stringify(got) === JSON.stringify(want), `得到 ${JSON.stringify(got)} / 期望 ${JSON.stringify(want)}`)
const read = (p) => fs.readFileSync(new URL(p, import.meta.url), 'utf8')

const ui = read('../src/components/PdfViewer.tsx')
const css = read('../src/components/PdfViewer.css')

// ---- 1. 信息字典映射 ---------------------------------------------------
{
  const src = {
    Title: '年度报告',
    Author: '张三',
    Subject: '预算与现金流',
    Keywords: '预算, 审计',
    Creator: 'Word',
    Producer: 'Weavon 0.2',
    CreationDate: "D:20261206103000+08'00'",
    ModDate: "D:20261206120000+08'00'",
    PDFFormatVersion: '1.7',
    IsLinearized: true,
  }
  const info = pdfInfoFromInfo(src)
  eq('标题', info.title, '年度报告')
  eq('作者', info.author, '张三')
  eq('主题', info.subject, '预算与现金流')
  eq('关键词', info.keywords, '预算, 审计')
  eq('创建者', info.creator, 'Word')
  eq('生成器', info.producer, 'Weavon 0.2')
  eq('创建日期', info.creationDate, "D:20261206103000+08'00'")
  eq('修改日期', info.modDate, "D:20261206120000+08'00'")
  eq('格式版本', info.formatVersion, '1.7')
  eq('线性化', info.linearized, true)
  eq('不修改输入', src.Title, '年度报告')
}

// ---- 2. 缺项、数组与非常规值 -------------------------------------------
{
  const empty = pdfInfoFromInfo({})
  eq('空对象标题为空', empty.title, '')
  eq('空对象线性化 false', empty.linearized, false)
  eq('null 全空', pdfInfoFromInfo(null), EMPTY_PDF_INFO)
  eq('undefined 全空', pdfInfoFromInfo(undefined), EMPTY_PDF_INFO)
  eq('数组关键词合并', pdfInfoFromInfo({ Keywords: ['预算', '审计'] }).keywords, '预算, 审计')
  eq('数字转文本', pdfInfoFromInfo({ Title: 2026 }).title, '2026')
  eq('布尔转文本', pdfInfoFromInfo({ Author: true }).author, 'true')
  eq('字符串 true 也算线性化', pdfInfoFromInfo({ IsLinearized: 'true' }).linearized, true)
  eq('false 不算线性化', pdfInfoFromInfo({ IsLinearized: false }).linearized, false)
  eq('未知对象为空', pdfInfoFromInfo({ Title: { a: 1 } }).title, '')
}

// ---- 3. 关键词拆分 -----------------------------------------------------
{
  eq('英文逗号', pdfKeywordsToArray('预算, 审计'), ['预算', '审计'])
  eq('中文逗号', pdfKeywordsToArray('预算，审计'), ['预算', '审计'])
  eq('分号', pdfKeywordsToArray('预算; 审计'), ['预算', '审计'])
  eq('中文分号', pdfKeywordsToArray('预算；审计'), ['预算', '审计'])
  eq('换行', pdfKeywordsToArray('预算\n审计'), ['预算', '审计'])
  eq('混合分隔', pdfKeywordsToArray('预算, 审计；年度\n现金流'), ['预算', '审计', '年度', '现金流'])
  eq('保留词组内空格', pdfKeywordsToArray('annual budget, cash flow'), ['annual budget', 'cash flow'])
  eq('去首尾空白', pdfKeywordsToArray('  预算  ,  审计  '), ['预算', '审计'])
  eq('空串', pdfKeywordsToArray(''), [])
  eq('只有分隔符', pdfKeywordsToArray(' , ， ; '), [])
  eq('重复不自动去重', pdfKeywordsToArray('预算, 预算'), ['预算', '预算'])
}

// ---- 4. 归一化与变更字段 -----------------------------------------------
{
  const base = { ...EMPTY_PDF_INFO, title: ' 报告 ', author: ' 张三 ', subject: ' 主题 ', keywords: ' 预算, 审计 ', creator: 'Word' }
  const norm = normalizePdfInfo(base)
  eq('标题去空白', norm.title, '报告')
  eq('作者去空白', norm.author, '张三')
  eq('主题去空白', norm.subject, '主题')
  eq('关键词去空白', norm.keywords, '预算, 审计')
  eq('只读字段原样', norm.creator, 'Word')
  eq('归一化不改原对象', base.title, ' 报告 ')
  eq('四个可编辑字段顺序', PDF_INFO_EDITABLES.map((f) => f.key), ['title', 'author', 'subject', 'keywords'])
  eq('主题是多行', PDF_INFO_EDITABLES.find((f) => f.key === 'subject')?.multiline, true)
  eq('无变更', pdfInfoDirtyFields(base, base), [])
  eq('首尾空白不算变更', pdfInfoDirtyFields(base, { ...base, title: '报告', author: '张三', subject: '主题', keywords: '预算, 审计' }), [])
  eq('只改标题', pdfInfoDirtyFields(base, { ...base, title: '新报告' }), ['title'])
  eq('改四个字段', pdfInfoDirtyFields(base, { ...base, title: 'A', author: 'B', subject: 'C', keywords: 'D' }), ['title', 'author', 'subject', 'keywords'])
  eq('只读字段变化不计', pdfInfoDirtyFields(base, { ...base, creator: '别的', producer: '别的', modDate: 'D:2026' }), [])
  eq('大小写算变更', pdfInfoDirtyFields(base, { ...base, title: '报告a' }), ['title'])
}

// ---- 5. 写入口：applyPdfInfo ------------------------------------------
{
  const calls = []
  const pdoc = {
    setTitle: (v) => calls.push(['title', v]),
    setAuthor: (v) => calls.push(['author', v]),
    setSubject: (v) => calls.push(['subject', v]),
    setKeywords: (v) => calls.push(['keywords', v]),
  }
  applyPdfInfo(pdoc, { ...EMPTY_PDF_INFO, title: '报告', author: '张三', subject: '预算', keywords: '年度, 审计' })
  eq('写标题/作者/主题/关键词', calls, [
    ['title', '报告'],
    ['author', '张三'],
    ['subject', '预算'],
    ['keywords', ['年度', '审计']],
  ])
  calls.length = 0
  applyPdfInfo(pdoc, EMPTY_PDF_INFO)
  eq('空属性也写四个 setter', calls.map((c) => c[0]), ['title', 'author', 'subject', 'keywords'])
  eq('空关键词为空数组', calls[3][1], [])
  calls.length = 0
  const withCreator = { ...EMPTY_PDF_INFO, title: 'A', creator: 'Word', producer: 'X' }
  applyPdfInfo(pdoc, withCreator)
  eq('只读字段不进入 setter 参数', calls.find((c) => c[0] === 'title')?.[1], 'A')
  check('只调用四个可编辑 setter', calls.every((c) => ['title', 'author', 'subject', 'keywords'].includes(c[0])))

  // 真 pdf-lib 往返：中文标题/作者/主题/关键词必须原样读回。
  const { PDFDocument } = await import('pdf-lib')
  const d = await PDFDocument.create()
  d.addPage()
  applyPdfInfo(d, { ...EMPTY_PDF_INFO, title: '年度报告', author: '张三', subject: '预算与现金流', keywords: '年度, 审计' })
  const bytes = await d.save({ updateFieldAppearances: false })
  const re = await PDFDocument.load(bytes)
  eq('pdf-lib 读回中文标题', re.getTitle(), '年度报告')
  eq('pdf-lib 读回中文作者', re.getAuthor(), '张三')
  eq('pdf-lib 读回中文主题', re.getSubject(), '预算与现金流')
  eq('pdf-lib 读回关键词', re.getKeywords(), '年度 审计')
  const round = pdfInfoFromInfo({
    Title: re.getTitle(),
    Author: re.getAuthor(),
    Subject: re.getSubject(),
    Keywords: re.getKeywords(),
  })
  eq('往返后仍能映射', [round.title, round.author, round.subject, round.keywords], ['年度报告', '张三', '预算与现金流', '年度 审计'])
}

// ---- 6. 日期与可访问性 -------------------------------------------------
{
  eq('PDF 日期带时区', pdfDateLabel("D:20261206103000+08'00'"), '2026-12-06 10:30')
  eq('PDF 日期无秒', pdfDateLabel('D:202612061030'), '2026-12-06 10:30')
  eq('PDF 日期只有日', pdfDateLabel('D:20261206'), '2026-12-06 00:00')
  eq('普通日期原样', pdfDateLabel('2026-12-06'), '2026-12-06')
  eq('空日期', pdfDateLabel('   '), '')
  eq('畸形日期原样', pdfDateLabel('D:2026'), 'D:2026')

  const info = { ...EMPTY_PDF_INFO, title: '报告' }
  eq('标题已填', pdfInfoAccessibility(info, { Marked: true }).hasTitle, true)
  eq('标题空白算空', pdfInfoAccessibility({ ...info, title: '   ' }, null).hasTitle, false)
  eq('Marked true', pdfInfoAccessibility(info, { Marked: true }).marked, true)
  eq('MarkInfo null', pdfInfoAccessibility(info, null).marked, false)
  eq('MarkInfo 空对象', pdfInfoAccessibility(info, {}).marked, false)
  eq('Suspects true', pdfInfoAccessibility(info, { Suspects: true }).suspects, true)
  eq('Suspects 缺省 false', pdfInfoAccessibility(info, { Marked: true }).suspects, false)

  eq('文档语言 null 为空', pdfDocumentLanguage(null), '')
  eq('文档语言 undefined 为空', pdfDocumentLanguage(undefined), '')
  eq('文档语言缺 lang 为空', pdfDocumentLanguage({}), '')
  eq('文档语言去首尾空白', pdfDocumentLanguage({ lang: '  zh-CN  ' }), 'zh-CN')
  eq('文档语言保留 BCP-47', pdfDocumentLanguage({ lang: 'zh-Hans-CN' }), 'zh-Hans-CN')
  eq('文档语言空串', pdfDocumentLanguage({ lang: '   ' }), '')
  eq('文档语言非字符串不硬转', pdfDocumentLanguage({ lang: 42 }), '')
  eq('文档语言 null 值', pdfDocumentLanguage({ lang: null }), '')
}

// ---- 6. 接线：PdfViewer 与 CSS -----------------------------------------
{
  check('引入 pdf-info 纯函数', /from '\.\.\/lib\/pdf-info'/.test(ui))
  check('侧栏页签含 info', /'thumbs' \| 'outline' \| 'annos' \| 'pages' \| 'info'/.test(ui))
  check('侧栏有属性按钮', /sideTab === 'info' \? ' on' : ''[\s\S]{0,160}>[\s\S]{0,40}属性/.test(ui))
  check('读元数据与 MarkInfo 并行', /Promise\.all\(\[[\s\S]{0,120}d\.getMetadata\(\)[\s\S]{0,120}d\.getMarkInfo\(\)\.catch\(\(\) => null\)/.test(ui))
  check('语言走 TextContent.lang', /pdfDocumentLanguage\(tc\)/.test(ui))
  check('语言取第一页', /d\.getPage\(1\)[\s\S]{0,80}getTextContent\(\)/.test(ui))
  check('语言按 doc 缓存', /docLangRef\.current\?\.doc === d/.test(ui))
  check('属性页触发语言读取', /void loadDocLang\(d\)/.test(ui))
  check('语言读取状态', /const \[pdfLang, setPdfLang\] = useState<string \| null>\(null\)/.test(ui))
  check('语言错误状态', /const \[pdfLangError, setPdfLangError\] = useState\(false\)/.test(ui))
  check('换文档复位语言', /setPdfLang\(null\)[\s\S]{0,80}setPdfLangError\(false\)/.test(ui))
  check('显示文档语言', /文档语言（\/Lang）：\{pdfLangError \? '读取失败' : pdfLang === null \? '读取中…' : pdfLang \|\| '未声明'\}/.test(ui))
  check('语言不验证 BCP-47', /只读，不验证 BCP-47/.test(ui))
  check('读取有旧请求序号守卫', /seq !== infoLoadSeq\.current/.test(ui))
  check('换文档复位属性', /infoDocRef\.current = null[\s\S]{0,160}setPdfInfo\(EMPTY_PDF_INFO\)[\s\S]{0,160}setPdfDraft\(EMPTY_PDF_INFO\)/.test(ui))
  check('属性面板按字段表渲染', /PDF_INFO_EDITABLES\.map\(\(f\) =>/.test(ui))
  check('编辑写到 draft', /setInfoField\(f\.key, e\.target\.value\)/.test(ui))
  check('主题走 textarea', /f\.multiline \?[\s\S]{0,160}<textarea/.test(ui))
  check('写回按钮有变更数', /infoDirty\.length \? `写回 \(\$\{infoDirty\.length\}\)` : '写回'/.test(ui))
  check('写回调用统一保存链', /writeAnnosRef\.current\(path, next\)/.test(ui))
  check('保存前归一化', /const next = normalizePdfInfo\(pdfDraft\)/.test(ui))
  check('writeAnnosTo 接收可选属性', /const writeAnnosTo = async \(path: string, infoOverride\?: PdfDocInfo\)/.test(ui))
  check('Ctrl+S 走同一份待写属性', /const info = infoOverride \?\? infoDraftForSaveRef\.current/.test(ui))
  check('写回走 applyPdfInfo', /applyPdfInfo\(pdoc, info\)/.test(ui))
  check('写入口不直接散调 setter', !/pdoc\.setTitle\(|pdoc\.setAuthor\(|pdoc\.setSubject\(|pdoc\.setKeywords\(/.test(ui))
  check('不写 Creator/Producer', !/pdoc\.setCreator\(|pdoc\.setProducer\(/.test(ui))
  check('成功后同步快照', /setPdfInfo\(info\)[\s\S]{0,80}setPdfDraft\(info\)/.test(ui))
  check('可访问性只报标题与标记', /标题：\{infoAccess\.hasTitle \? '已填' : '为空'\}/.test(ui) && /结构标记：\{infoAccess\.marked \? '已标记' : '未标记'\}/.test(ui))
  check('不冒充 PDF/UA 合规', /PDF\/UA 还需要完整结构树、替代文本与一致性校验，这里不冒充合规认证/.test(ui))
  check('面板样式存在', /\.pdf-info \{/.test(css) && /\.pdf-info-row \{/.test(css) && /\.pdf-info-a11y \{/.test(css))
}

console.log(`\nPDF 文档属性：${ok.length}/${ok.length + bad.length} 通过`)
if (bad.length) {
  console.log('\n失败：')
  for (const b of bad) console.log(' - ' + b)
  process.exitCode = 1
}
