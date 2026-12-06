// v0.310 守卫：当前页 tagged PDF 结构树只读面板。
//
// Weavon 的 PDF 输入侧会读 /StructTreeRoot；本项目只借“读得到就展示”的基线，
// 不生成结构树、不写 /StructTreeRoot，也不冒充 PDF/UA 合规。

import fs from 'node:fs'
import {
  collapseAllPdfStruct,
  normalizePdfStructTree,
  pdfStructLeafCountLabel,
  pdfStructParentKeys,
  pdfStructRoleLabel,
  pdfStructSummary,
  togglePdfStructCollapsed,
  visiblePdfStructRows,
} from '../src/lib/pdf-struct.ts'

const ok = []
const bad = []
const check = (name, cond, extra = '') => (cond ? ok : bad).push(name + (extra ? ` — ${extra}` : ''))
const eq = (name, got, want) => check(name, JSON.stringify(got) === JSON.stringify(want), `得到 ${JSON.stringify(got)} / 期望 ${JSON.stringify(want)}`)
const read = (p) => fs.readFileSync(new URL(p, import.meta.url), 'utf8')

const ui = read('../src/components/PdfViewer.tsx')
const css = read('../src/index.css')

const sample = {
  role: 'Root',
  children: [
    {
      role: 'Document',
      alt: '年度报告',
      lang: 'zh-CN',
      bbox: [0, 0, 595, 842],
      children: [
        { role: 'H1', children: [{ type: 'content', id: 'p1_mc0' }] },
        { role: 'P', children: [{ type: 'content', id: 'p1_mc1' }, { type: 'content', id: 'p1_mc2' }] },
        {
          role: 'Table',
          children: [
            { role: 'TR', children: [{ role: 'TD', children: [{ type: 'content', id: 'p1_mc3' }] }] },
            { type: 'object', id: 'obj-1' },
            { type: 'annotation', id: 'anno-1' },
          ],
        },
        { role: 'Figure', alt: '柱状图', children: [{ type: 'content', id: 'p1_mc4' }] },
      ],
    },
  ],
}

// ---- 1. 归一化 ---------------------------------------------------------
{
  eq('null 无树', normalizePdfStructTree(null), null)
  eq('undefined 无树', normalizePdfStructTree(undefined), null)
  eq('字符串无树', normalizePdfStructTree('Root'), null)
  eq('数组无树', normalizePdfStructTree([]), null)
  eq('缺 role 无树', normalizePdfStructTree({ children: [] }), null)
  eq('空 role 无树', normalizePdfStructTree({ role: '   ', children: [] }), null)
  const root = normalizePdfStructTree({ role: ' Root ' })
  eq('单节点 role 去空白', root?.role, 'Root')
  eq('缺 children 为空', root?.children, [])
  eq('缺省内容计数为 0', [root?.contentCount, root?.objectCount, root?.annotationCount], [0, 0, 0])

  const tree = normalizePdfStructTree(sample)
  eq('根节点保留', tree?.role, 'Root')
  eq('文档节点保留', tree?.children[0].role, 'Document')
  eq('文档 Alt 去空白', tree?.children[0].alt, '年度报告')
  eq('文档 Lang 去空白', tree?.children[0].lang, 'zh-CN')
  eq('文档 bbox 复制', tree?.children[0].bbox, [0, 0, 595, 842])
  eq('H1 保留', tree?.children[0].children[0].role, 'H1')
  eq('H1 内容叶计数', tree?.children[0].children[0].contentCount, 1)
  eq('P 两枚内容叶', tree?.children[0].children[1].contentCount, 2)
  eq('Table 保留', tree?.children[0].children[2].role, 'Table')
  eq('Table 对象叶计数', tree?.children[0].children[2].objectCount, 1)
  eq('Table 注解叶计数', tree?.children[0].children[2].annotationCount, 1)
  eq('Table 结构子节点不被叶计数污染', tree?.children[0].children[2].children.length, 1)
  eq('TR 保留', tree?.children[0].children[2].children[0].role, 'TR')
  eq('TD 保留', tree?.children[0].children[2].children[0].children[0].role, 'TD')
  eq('Figure Alt', tree?.children[0].children[3].alt, '柱状图')
  eq('叶子内容不建节点', tree?.children[0].children[0].children.length, 0)
  check('输入不被改写', sample.children[0].children[1].children.length === 2)
}

{
  const root = normalizePdfStructTree({
    role: 'Root',
    children: [
      { role: 'P', alt: '   ', lang: ' ', bbox: [0, 0, 1] },
      { role: 'P', bbox: [0, 0, '1', 2] },
      { role: 'P', bbox: [0, 0, Number.NaN, 2] },
      { role: 'P', bbox: [0, 0, 10, 20] },
      null,
      'content',
      { type: 'unknown' },
      { role: '  ', type: 'content' },
    ],
  })
  eq('空 Alt 不保留', root?.children[0].alt, undefined)
  eq('空 Lang 不保留', root?.children[0].lang, undefined)
  eq('短 bbox 不保留', root?.children[0].bbox, undefined)
  eq('非数字 bbox 不保留', root?.children[1].bbox, undefined)
  eq('NaN bbox 不保留', root?.children[2].bbox, undefined)
  eq('合法 bbox 保留', root?.children[3].bbox, [0, 0, 10, 20])
  eq('非对象/空 role 子项不进结构', root?.children.length, 4)
  eq('空 role 的 content 叶仍计数', root?.contentCount, 1)
}

{
  // 超深输入只截断递归，不爆栈；root 深度 0，保留到 depth 64，共 65 层。
  let node = { role: 'Leaf', children: [] }
  for (let i = 0; i < 80; i++) node = { role: `N${i}`, children: [node] }
  const deep = normalizePdfStructTree(node)
  eq('超深树仍有根', deep?.role, 'N79')
  eq('超深树截断到 65 层', pdfStructSummary(deep).maxDepth, 65)
}

// ---- 2. 汇总 -----------------------------------------------------------
{
  eq('空树汇总为零', pdfStructSummary(null), {
    total: 0,
    maxDepth: 0,
    altCount: 0,
    langCount: 0,
    contentCount: 0,
    objectCount: 0,
    annotationCount: 0,
  })
  const s = pdfStructSummary(normalizePdfStructTree(sample))
  eq('结构节点总数', s.total, 8)
  eq('最大深度', s.maxDepth, 5)
  eq('Alt 节点数', s.altCount, 2)
  eq('Lang 节点数', s.langCount, 1)
  eq('内容叶总数', s.contentCount, 5)
  eq('对象叶总数', s.objectCount, 1)
  eq('注解叶总数', s.annotationCount, 1)
}

// ---- 3. 折叠与拍平 -----------------------------------------------------
{
  const tree = normalizePdfStructTree(sample)
  eq('空树没有父键', pdfStructParentKeys(null), [])
  eq('单节点没有父键', pdfStructParentKeys(normalizePdfStructTree({ role: 'Root' })), [])
  eq('父键按路径列出', pdfStructParentKeys(tree), ['0', '0.0', '0.0.2', '0.0.2.0'])

  const all = visiblePdfStructRows(tree, new Set())
  eq('默认全部展开行数', all.rows.length, 8)
  eq('不截断', all.truncated, false)
  eq('根行 key', all.rows[0].key, '0')
  eq('根行深度', all.rows[0].depth, 0)
  eq('根行有子', all.rows[0].hasChildren, true)
  eq('文档行深度', all.rows[1].depth, 1)
  eq('H1 行 key', all.rows[2].key, '0.0.0')
  eq('Table 行有子', all.rows.find((r) => r.node.role === 'Table')?.hasChildren, true)
  eq('Figure 行无子', all.rows.find((r) => r.node.role === 'Figure')?.hasChildren, false)

  const rootFolded = visiblePdfStructRows(tree, new Set(['0']))
  eq('折叠根只留根行', rootFolded.rows.length, 1)
  eq('折叠根不展开', rootFolded.rows[0].key, '0')

  const docFolded = visiblePdfStructRows(tree, new Set(['0.0']))
  eq('折叠文档留根与文档', docFolded.rows.map((r) => r.node.role), ['Root', 'Document'])

  const tableFolded = visiblePdfStructRows(tree, new Set(['0.0.2']))
  eq('折叠 Table 留 Table 不留 TR', tableFolded.rows.map((r) => r.node.role), ['Root', 'Document', 'H1', 'P', 'Table', 'Figure'])

  const limited = visiblePdfStructRows(tree, new Set(), 3)
  eq('limit 截断行数', limited.rows.length, 3)
  eq('limit 报截断', limited.truncated, true)
  eq('limit 等于总数不截断', visiblePdfStructRows(tree, new Set(), 8).truncated, false)
  eq('limit 0 至少一行', visiblePdfStructRows(tree, new Set(), 0).rows.length, 1)
  eq('空树拍平为空', visiblePdfStructRows(null, new Set()), { rows: [], truncated: false })
}

{
  const tree = normalizePdfStructTree(sample)
  const one = togglePdfStructCollapsed(new Set(), '0.0')
  eq('折叠写入一个新集合', [...one], ['0.0'])
  const two = togglePdfStructCollapsed(one, '0.0')
  eq('再折叠一次删除', [...two], [])
  eq('输入集合不被改写', [...one], ['0.0'])
  const all = collapseAllPdfStruct(tree)
  eq('全折叠含所有父键', [...all], ['0', '0.0', '0.0.2', '0.0.2.0'])
  eq('全折叠不含叶节点', all.has('0.0.2.0.0'), false)
  eq('空树全折叠为空', [...collapseAllPdfStruct(null)], [])
}

// ---- 4. 角色与叶子文案 -------------------------------------------------
{
  eq('Root 中文', pdfStructRoleLabel('Root'), '根')
  eq('P 中文', pdfStructRoleLabel('P'), '段落')
  eq('H1 中文', pdfStructRoleLabel('H1'), '标题 1')
  eq('Table 中文', pdfStructRoleLabel('Table'), '表格')
  eq('Figure 中文', pdfStructRoleLabel('Figure'), '图')
  eq('Formula 中文', pdfStructRoleLabel('Formula'), '公式')
  eq('未知角色原样', pdfStructRoleLabel('VendorRole'), 'VendorRole')
  eq('空角色原样', pdfStructRoleLabel(''), '')

  const n = normalizePdfStructTree(sample)?.children[0].children[2]
  eq('多类叶子计数文案', n && pdfStructLeafCountLabel(n), '对象 1 · 注解 1')
  eq('单种叶子文案', pdfStructLeafCountLabel({ role: 'P', children: [], contentCount: 2, objectCount: 0, annotationCount: 0 }), '内容 2')
  eq('无叶子文案为空', pdfStructLeafCountLabel({ role: 'P', children: [], contentCount: 0, objectCount: 0, annotationCount: 0 }), '')
}

// ---- 5. UI 接线 --------------------------------------------------------
{
  check('引入结构模块', /from '\.\.\/lib\/pdf-struct'/.test(ui))
  check('结构树状态', /const \[structTree, setStructTree\] = useState<PdfStructNode \| null>\(null\)/.test(ui))
  check('加载状态', /const \[structLoading, setStructLoading\] = useState\(false\)/.test(ui))
  check('错误状态', /const \[structError, setStructError\] = useState\(''\)/.test(ui))
  check('折叠状态', /const \[structCollapsed, setStructCollapsed\] = useState<Set<string>>\(\(\) => new Set\(\)\)/.test(ui))
  check('刷新计数', /const \[structReload, setStructReload\] = useState\(0\)/.test(ui))
  check('汇总走纯函数', /pdfStructSummary\(structTree\)/.test(ui))
  check('父键走纯函数', /pdfStructParentKeys\(structTree\)/.test(ui))
  check('拍平走纯函数', /visiblePdfStructRows\(structTree, structCollapsed\)/.test(ui))
  check('全折叠判定', /structParents\.every\(\(k\) => structCollapsed\.has\(k\)\)/.test(ui))
  check('换文档作废结构请求', /structSeq\.current \+= 1[\s\S]{0,220}setStructTree\(null\)/.test(ui))
  check('只读当前页结构', /const raw = await p\.getStructTree\(\)/.test(ui))
  check('结构树归一化', /const tree = normalizePdfStructTree\(raw\)[\s\S]{0,80}setStructTree\(tree\)/.test(ui))
  check('结构请求序号守卫', /seq !== structSeq\.current/.test(ui))
  check('只在属性页加载', /if \(!doc \|\| sideTab !== 'info'\) return[\s\S]{0,160}loadPdfStruct\(doc, curPage\)/.test(ui))
  check('页码变化重载', /\[doc, curPage, sideTab, structReload\]/.test(ui))
  check('手动刷新递增', /setStructReload\(\(n\) => n \+ 1\)/.test(ui))
  check('全折叠按钮', /structAllCollapsed \? '全展开' : '全折叠'/.test(ui))
  check('折叠按钮走纯函数', /togglePdfStructCollapsed\(cur, row\.key\)/.test(ui))
  check('显示角色中文', /pdfStructRoleLabel\(row\.node\.role\)/.test(ui))
  check('显示 Alt', /row\.node\.alt[\s\S]{0,200}Alt: \{row\.node\.alt\}/.test(ui))
  check('显示 Lang', /row\.node\.lang[\s\S]{0,160}\{row\.node\.lang\}/.test(ui))
  check('显示叶子计数', /pdfStructLeafCountLabel\(row\.node\)/.test(ui))
  check('空结构不冒充不可访问', /没有结构树[\s\S]{0,160}不推断内容不可访问/.test(ui))
  check('截断提示', /只显示前 \{structView\.rows\.length\} 行/.test(ui))
  check('不写结构树声明', /不生成标记、不写结构树/.test(ui))
  check('整本只读一次结构树接口', (ui.match(/getStructTree/g) ?? []).length === 1)
  check('结构树不参与标注写回', !/writeAnnosTo[\s\S]{0,3000}structTree/.test(ui.slice(ui.indexOf('const writeAnnosTo'), ui.indexOf('const writeAnnosTo') + 3000)))
  check('结构树不参与页面叠加层', !/pageHasOverlay[\s\S]{0,300}structTree/.test(ui))
}

// ---- 6. CSS ------------------------------------------------------------
{
  check('结构面板容器', /\.pdf-struct \{/.test(css))
  check('结构行缩进布局', /\.pdf-struct-row \{[\s\S]{0,160}display: flex/.test(css))
  check('结构树可滚动', /\.pdf-struct-tree \{[\s\S]{0,120}overflow: auto/.test(css))
  check('折叠按钮样式', /\.pdf-struct-fold,[\s\S]{0,80}\.pdf-struct-fold-spacer/.test(css))
  check('Alt 省略号', /\.pdf-struct-alt \{[\s\S]{0,180}text-overflow: ellipsis/.test(css))
  check('叶子计数右对齐', /\.pdf-struct-counts \{[\s\S]{0,120}margin-left: auto/.test(css))
}

console.log(`\nPDF 结构树：${ok.length}/${ok.length + bad.length} 通过`)
if (bad.length) {
  console.log('\n失败：')
  for (const b of bad) console.log(' - ' + b)
  process.exitCode = 1
}
