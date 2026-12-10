// v0.310 守卫：当前页 tagged PDF 结构树只读面板。
// v0.317 扩：Table/TR/TH/TD 的表头覆盖统计。
//
// Weavon 的 PDF 输入侧会读 /StructTreeRoot；本项目只借“读得到就展示”的基线，
// 不生成结构树、不写 /StructTreeRoot，也不冒充 PDF/UA 合规。

import fs from 'node:fs'
import {
  collapseAllPdfStruct,
  normalizePdfStructTree,
  pdfStructFigureAltStats,
  pdfStructHeadingJumpKeys,
  pdfStructHeadingLevel,
  pdfStructHeadingStats,
  pdfStructIsFigure,
  pdfStructIsList,
  pdfStructIsTable,
  pdfStructLeafCountLabel,
  pdfStructListItemMissing,
  pdfStructListStats,
  pdfStructParentKeys,
  pdfStructRoleLabel,
  pdfStructSummary,
  pdfStructTableHasHeader,
  pdfStructTableStats,
  togglePdfStructCollapsed,
  visiblePdfStructRows,
} from '../src/lib/pdf-struct.ts'

const ok = []
const bad = []
const check = (name, cond, extra = '') => (cond ? ok : bad).push(name + (extra ? ` — ${extra}` : ''))
const eq = (name, got, want) => check(name, JSON.stringify(got) === JSON.stringify(want), `得到 ${JSON.stringify(got)} / 期望 ${JSON.stringify(want)}`)
const read = (p) => fs.readFileSync(new URL(p, import.meta.url), 'utf8')

const ui = read('../src/components/PdfViewer.tsx')
const panel = read('../src/components/PdfStructPanel.tsx')
const css = read('../src/components/PdfViewer.css')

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

// ---- 2b. Figure 的 Alt 覆盖 ------------------------------------------
{
  const zero = { figures: 0, withAlt: 0, missingAlt: 0 }
  eq('空树图 Alt 为零', pdfStructFigureAltStats(null), zero)
  eq('无图树图 Alt 为零', pdfStructFigureAltStats(normalizePdfStructTree({ role: 'Root' })), zero)

  const sampleTree = normalizePdfStructTree(sample)
  eq('样例一张图有 Alt', pdfStructFigureAltStats(sampleTree), {
    figures: 1,
    withAlt: 1,
    missingAlt: 0,
  })

  const mixed = normalizePdfStructTree({
    role: 'Root',
    children: [
      { role: 'Figure', alt: '柱状图' },
      { role: 'Figure' },
      { role: 'figure', alt: '  折线图  ' },
      { role: 'Fig', alt: '不是标准 Figure' },
      { role: 'P', alt: '段落替代文本' },
      {
        role: 'Div',
        children: [{ role: 'Figure', alt: '嵌套图' }, { role: 'Figure' }],
      },
    ],
  })
  eq('图节点大小写不敏感', pdfStructFigureAltStats(mixed), {
    figures: 5,
    withAlt: 3,
    missingAlt: 2,
  })
  eq('Figure 判定去空白', pdfStructIsFigure(' Figure '), true)
  eq('Figure 判定小写', pdfStructIsFigure('figure'), true)
  eq('Fig 不是 Figure', pdfStructIsFigure('Fig'), false)
  eq('空角色不是 Figure', pdfStructIsFigure(''), false)

  const blankAlt = {
    role: 'Figure',
    alt: '   ',
    children: [],
    contentCount: 0,
    objectCount: 0,
    annotationCount: 0,
  }
  eq('空白 Alt 算缺', pdfStructFigureAltStats(blankAlt), {
    figures: 1,
    withAlt: 0,
    missingAlt: 1,
  })

  const before = JSON.stringify(sample)
  pdfStructFigureAltStats(normalizePdfStructTree(sample))
  eq('图 Alt 统计不改输入', JSON.stringify(sample), before)
}

// ---- 2c. Table 的 TH 表头覆盖 ----------------------------------------
{
  const zero = { tables: 0, withHeader: 0, missingHeader: 0, rows: 0, headerCells: 0, dataCells: 0 }
  eq('空树表头为零', pdfStructTableStats(null), zero)
  eq('无表树表头为零', pdfStructTableStats(normalizePdfStructTree({ role: 'Root' })), zero)

  const sampleTree = normalizePdfStructTree(sample)
  eq('样例表没有 TH', pdfStructTableStats(sampleTree), {
    tables: 1,
    withHeader: 0,
    missingHeader: 1,
    rows: 1,
    headerCells: 0,
    dataCells: 1,
  })
  eq('样例表判缺表头', sampleTree ? pdfStructTableHasHeader(sampleTree.children[0].children[2]) : null, false)

  const withHeader = normalizePdfStructTree({
    role: 'Root',
    children: [
      {
        role: 'Table',
        children: [
          { role: 'THead', children: [{ role: 'TR', children: [{ role: 'TH' }, { role: 'TH' }] }] },
          { role: 'TBody', children: [{ role: 'TR', children: [{ role: 'TD' }] }] },
        ],
      },
    ],
  })
  eq('有 TH 的表头覆盖', pdfStructTableStats(withHeader), {
    tables: 1,
    withHeader: 1,
    missingHeader: 0,
    rows: 2,
    headerCells: 2,
    dataCells: 1,
  })
  eq('有 TH 判有表头', withHeader ? pdfStructTableHasHeader(withHeader.children[0]) : null, true)

  const nested = normalizePdfStructTree({
    role: 'Root',
    children: [
      {
        role: 'Table',
        children: [
          { role: 'TR', children: [{ role: 'TD' }] },
          { role: 'Table', children: [{ role: 'TR', children: [{ role: 'TH' }] }] },
        ],
      },
    ],
  })
  eq('嵌套表分开统计', pdfStructTableStats(nested), {
    tables: 2,
    withHeader: 1,
    missingHeader: 1,
    rows: 2,
    headerCells: 1,
    dataCells: 1,
  })
  eq(
    '外层不拿嵌套表的 TH',
    nested ? pdfStructTableHasHeader(nested.children[0]) : null,
    false,
  )
  eq(
    '内层有自己的 TH',
    nested ? pdfStructTableHasHeader(nested.children[0].children[1]) : null,
    true,
  )

  const outside = normalizePdfStructTree({
    role: 'Root',
    children: [
      { role: 'TH' },
      { role: 'Table', children: [{ role: 'TR', children: [{ role: 'TD' }] }] },
    ],
  })
  eq('表外 TH 不算表头', pdfStructTableStats(outside), {
    tables: 1,
    withHeader: 0,
    missingHeader: 1,
    rows: 1,
    headerCells: 0,
    dataCells: 1,
  })

  const divHeader = normalizePdfStructTree({
    role: 'Table',
    children: [{ role: 'Div', children: [{ role: 'TH' }] }],
  })
  eq('表内深层 TH 算表头', pdfStructTableStats(divHeader), {
    tables: 1,
    withHeader: 1,
    missingHeader: 0,
    rows: 0,
    headerCells: 1,
    dataCells: 0,
  })

  eq('Table 判定去空白', pdfStructIsTable(' Table '), true)
  eq('Table 判定小写', pdfStructIsTable('table'), true)
  eq('TTable 不是 Table', pdfStructIsTable('TTable'), false)
  eq('空角色不是 Table', pdfStructIsTable(''), false)

  const before = JSON.stringify(sample)
  pdfStructTableStats(normalizePdfStructTree(sample))
  eq('表头统计不改输入', JSON.stringify(sample), before)
}

// ---- 2d. List 的 Lbl/LBody 覆盖 --------------------------------------
{
  const zero = {
    lists: 0,
    items: 0,
    withLabel: 0,
    missingLabel: 0,
    withBody: 0,
    missingBody: 0,
  }
  eq('空树列表为零', pdfStructListStats(null), zero)
  eq('无列表树列表为零', pdfStructListStats(normalizePdfStructTree({ role: 'Root' })), zero)

  const tree = normalizePdfStructTree({
    role: 'Root',
    children: [
      {
        role: 'L',
        children: [
          { role: 'LI', children: [{ role: 'Lbl' }, { role: 'LBody' }] },
          { role: 'LI', children: [{ role: 'LBody' }] },
          { role: 'LI', children: [{ role: 'Lbl' }] },
          { role: 'LI' },
        ],
      },
      {
        role: 'L',
        children: [
          {
            role: 'LI',
            children: [
              { role: 'Lbl' },
              {
                role: 'LBody',
                children: [
                  {
                    role: 'L',
                    children: [
                      { role: 'LI', children: [{ role: 'Lbl' }, { role: 'LBody' }] },
                      { role: 'LI', children: [{ role: 'LBody' }] },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      },
    ],
  })
  eq('列表项与标签/正文覆盖', pdfStructListStats(tree), {
    lists: 3,
    items: 7,
    withLabel: 4,
    missingLabel: 3,
    withBody: 5,
    missingBody: 2,
  })

  eq('L 判定去空白', pdfStructIsList(' L '), true)
  eq('L 判定小写', pdfStructIsList('l'), true)
  eq('LI 不是 L', pdfStructIsList('LI'), false)
  eq('LBody 不是 L', pdfStructIsList('LBody'), false)
  eq('空角色不是 L', pdfStructIsList(''), false)

  const both = normalizePdfStructTree({
    role: 'LI',
    children: [{ role: ' lbl ' }, { role: 'LBody' }],
  })
  eq('LI 同时有 Lbl 与 LBody', pdfStructListItemMissing(both), {
    missingLabel: false,
    missingBody: false,
  })
  const noLabel = normalizePdfStructTree({ role: 'LI', children: [{ role: 'LBody' }] })
  eq('LI 缺 Lbl', pdfStructListItemMissing(noLabel), {
    missingLabel: true,
    missingBody: false,
  })
  const emptyItem = normalizePdfStructTree({ role: 'li' })
  eq('空 LI 两样都缺', pdfStructListItemMissing(emptyItem), {
    missingLabel: true,
    missingBody: true,
  })
  const wrapped = normalizePdfStructTree({
    role: 'LI',
    children: [{ role: 'Div', children: [{ role: 'Lbl' }] }],
  })
  eq('包在 Div 里的 Lbl 不算直属', pdfStructListItemMissing(wrapped), {
    missingLabel: true,
    missingBody: true,
  })
  eq('非 LI 不判定', pdfStructListItemMissing(normalizePdfStructTree({ role: 'L' })), null)
  eq('null 不判定', pdfStructListItemMissing(null), null)

  const before = JSON.stringify(tree)
  pdfStructListStats(tree)
  pdfStructListItemMissing(both)
  eq('列表统计不改输入', JSON.stringify(tree), before)
}

// ---- 2e. Heading 的层级跳级 ------------------------------------------
{
  const zero = {
    headings: 0,
    h1: 0,
    h2: 0,
    h3: 0,
    h4: 0,
    h5: 0,
    h6: 0,
    generic: 0,
    firstLevel: 0,
    jumps: 0,
  }
  eq('空树标题为零', pdfStructHeadingStats(null), zero)
  eq('无标题树标题为零', pdfStructHeadingStats(normalizePdfStructTree({ role: 'Root' })), zero)

  const tree = normalizePdfStructTree({
    role: 'Root',
    children: [
      {
        role: 'Document',
        children: [
          { role: 'H1' },
          { role: 'H2' },
          { role: 'H4' },
          { role: 'H3' },
          { role: 'H' },
          { role: 'H6' },
          { role: 'H5' },
          { role: 'P' },
        ],
      },
    ],
  })
  eq('标题级别计数与跳级', pdfStructHeadingStats(tree), {
    headings: 6,
    h1: 1,
    h2: 1,
    h3: 1,
    h4: 1,
    h5: 1,
    h6: 1,
    generic: 1,
    firstLevel: 1,
    jumps: 2,
  })
  eq('跳级标题路径', [...pdfStructHeadingJumpKeys(tree)], ['0.0.2', '0.0.5'])

  eq('H1 判定去空白', pdfStructHeadingLevel(' H1 '), 1)
  eq('h6 判定小写', pdfStructHeadingLevel('h6'), 6)
  eq('单独 H 为 0 级', pdfStructHeadingLevel('H'), 0)
  eq('H7 不是标题级别', pdfStructHeadingLevel('H7'), null)
  eq('H10 不是标题级别', pdfStructHeadingLevel('H10'), null)
  eq('P 不是标题', pdfStructHeadingLevel('P'), null)
  eq('空角色不是标题', pdfStructHeadingLevel(''), null)

  const startsDeep = normalizePdfStructTree({
    role: 'Root',
    children: [{ role: 'H3' }],
  })
  eq('首个 H3 不算跳级', pdfStructHeadingStats(startsDeep), {
    ...zero,
    headings: 1,
    h3: 1,
    firstLevel: 3,
  })

  const descending = normalizePdfStructTree({
    role: 'Root',
    children: [{ role: 'H3' }, { role: 'H2' }, { role: 'H1' }],
  })
  eq('逐级下降不算跳级', pdfStructHeadingStats(descending).jumps, 0)

  const genericBridge = normalizePdfStructTree({
    role: 'Root',
    children: [{ role: 'H1' }, { role: 'H' }, { role: 'H3' }],
  })
  eq('单独 H 不重置跳级序列', pdfStructHeadingStats(genericBridge).jumps, 1)
  eq('单独 H 不计入 headings', pdfStructHeadingStats(genericBridge).headings, 2)
  eq('空树没有跳级键', [...pdfStructHeadingJumpKeys(null)], [])

  const before = JSON.stringify(tree)
  pdfStructHeadingStats(tree)
  pdfStructHeadingJumpKeys(tree)
  eq('标题统计不改输入', JSON.stringify(tree), before)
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
  check('引入结构模块', /from '\.\.\/lib\/pdf-struct'/.test(panel))
  check('父层只存原始结构树', /const \[structRaw, setStructRaw\] = useState<unknown>\(null\)/.test(ui))
  check('加载状态', /const \[structLoading, setStructLoading\] = useState\(false\)/.test(ui))
  check('错误状态', /const \[structError, setStructError\] = useState\(''\)/.test(ui))
  check('折叠状态', /const \[collapsed, setCollapsed\] = useState<Set<string>>\(\(\) => new Set\(\)\)/.test(panel))
  check('刷新计数', /const \[structReload, setStructReload\] = useState\(0\)/.test(ui))
  check('汇总走纯函数', /pdfStructSummary\(tree\)/.test(panel))
  check('图 Alt 覆盖走纯函数', /pdfStructFigureAltStats\(tree\)/.test(panel))
  check('表头覆盖走纯函数', /pdfStructTableStats\(tree\)/.test(panel))
  check('表节点缺表头判定', /pdfStructTableHasHeader\(row\.node\)/.test(panel))
  check('列表覆盖走纯函数', /pdfStructListStats\(tree\)/.test(panel))
  check('标题统计走纯函数', /pdfStructHeadingStats\(tree\)/.test(panel))
  check('标题跳级键走纯函数', /pdfStructHeadingJumpKeys\(tree\)/.test(panel))
  check('LI 缺失判定', /pdfStructListItemMissing\(row\.node\)/.test(panel))
  check('显示表数', /表 \{table\.tables\}/.test(panel))
  check('显示缺表头', /缺表头 \{table\.missingHeader\}/.test(panel))
  check('显示列表数', /列表 \{list\.lists\}/.test(panel))
  check('显示缺标签', /缺标签 \{list\.missingLabel\}/.test(panel))
  check('显示缺正文', /缺正文 \{list\.missingBody\}/.test(panel))
  check('显示标题数', /标题 \{heading\.headings\}/.test(panel))
  check('显示跳级数', /跳级 \{heading\.jumps\}/.test(panel))
  check(
    'LI 缺 Lbl 胶囊',
    /pdf-struct-list-missing[\s\S]{0,160}缺 Lbl/.test(panel),
  )
  check(
    'LI 缺正文胶囊',
    /title="LI 的直属子节点没有 LBody[\s\S]{0,80}缺正文/.test(panel),
  )
  check(
    '标题跳级胶囊',
    /headingJumps\.has\(row\.key\)[\s\S]{0,240}pdf-struct-heading-jump[\s\S]{0,240}跳级/.test(panel),
  )
  check(
    '表节点缺表头胶囊',
    /tableMissing\.has\(row\.key\)[\s\S]{0,220}pdf-struct-table-missing[\s\S]{0,260}缺表头/.test(panel),
  )
  check('缺表头不冒充 PDF/UA 失败', /缺表头[\s\S]{0,40}不推断整份 PDF\/UA 失败/.test(panel))
  check('表头只按 Table 子树 TH 统计', /表头只按 Table 子树里的 TH 统计/.test(panel))
  check('列表只按 LI 直属 Lbl/LBody 统计', /列表只按 L→LI 的直属 Lbl\/LBody/.test(panel))
  check('标题只按 H1-H6 顺序统计', /标题只按 H1-H6 的深度优先顺序统计跳级/.test(panel))
  check('单独 H 不计级', /单独 H 不计级/.test(panel))
  check('列表缺失不冒充 PDF/UA 失败', /缺 Alt \/ 缺表头 \/ 缺 Lbl \/ 缺正文不推断整份 PDF\/UA 失败/.test(panel))
  check('父键走纯函数', /pdfStructParentKeys\(tree\)/.test(panel))
  check('拍平走纯函数', /visiblePdfStructRows\(tree, collapsed\)/.test(panel))
  check('全折叠判定', /parents\.every\(\(k\) => collapsed\.has\(k\)\)/.test(panel))
  check('换文档作废结构请求', /structSeq\.current \+= 1[\s\S]{0,220}setStructRaw\(null\)/.test(ui))
  check('只读当前页结构', /const raw = await p\.getStructTree\(\)/.test(ui))
  check('结构树归一化', /await import\('\.\.\/lib\/pdf-struct'\)\)\.normalizePdfStructTree\(raw\)/.test(ui) && /setStructRaw\(raw\)/.test(ui) && /normalizePdfStructTree\(raw\)/.test(panel))
  check('结构请求序号守卫', /seq !== structSeq\.current/.test(ui))
  check('只在属性页加载', /if \(!doc \|\| sideTab !== 'info'\) return[\s\S]{0,160}loadPdfStruct\(doc, curPage\)/.test(ui))
  check('页码变化重载', /\[doc, curPage, sideTab, structReload\]/.test(ui))
  check('手动刷新递增', /setStructReload\(\(n\) => n \+ 1\)/.test(ui))
  check('全折叠按钮', /allCollapsed \? '全展开' : '全折叠'/.test(panel))
  check('折叠按钮走纯函数', /togglePdfStructCollapsed\(cur, row\.key\)/.test(panel))
  check('显示角色中文', /pdfStructRoleLabel\(row\.node\.role\)/.test(panel))
  check('显示 Alt', /row\.node\.alt[\s\S]{0,200}Alt: \{row\.node\.alt\}/.test(panel))
  check('显示图数', /图 \$\{figureAlt\.figures\}/.test(panel))
  check('显示缺 Alt', /缺 Alt \{figureAlt\.missingAlt\}/.test(panel))
  check(
    '图节点缺 Alt 胶囊',
    /pdfStructIsFigure\(row\.node\.role\) && !row\.node\.alt[\s\S]{0,220}pdf-struct-alt-missing[\s\S]{0,160}缺 Alt/.test(panel),
  )
  check('缺 Alt 不冒充 PDF/UA 失败', /缺 Alt \/ 缺表头 \/ 缺 Lbl \/ 缺正文不推断整份 PDF\/UA 失败/.test(panel))
  check('显示 Lang', /row\.node\.lang[\s\S]{0,160}\{row\.node\.lang\}/.test(panel))
  check('显示叶子计数', /pdfStructLeafCountLabel\(row\.node\)/.test(panel))
  check('空结构不冒充不可访问', /没有结构树[\s\S]{0,160}不推断内容不可访问/.test(panel))
  check('截断提示', /只显示前 \{view\.rows\.length\} 行/.test(panel))
  check('不写结构树声明', /不生成标记、不写结构树/.test(panel))
  check('整本只读一次结构树接口', (ui.match(/\.getStructTree\(/g) ?? []).length === 1 && !/\.getStructTree\(/.test(panel))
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
  check('缺 Alt 胶囊样式', /\.pdf-struct-alt-missing \{[\s\S]{0,180}color: var\(--ppt\)/.test(css))
  check('缺表头胶囊样式', /\.pdf-struct-table-missing \{[\s\S]{0,180}color: var\(--ppt\)/.test(css))
  check('缺列表结构胶囊样式', /\.pdf-struct-list-missing \{[\s\S]{0,180}color: var\(--ppt\)/.test(css))
  check('标题跳级胶囊样式', /\.pdf-struct-heading-jump \{[\s\S]{0,180}color: var\(--ppt\)/.test(css))
  check('叶子计数右对齐', /\.pdf-struct-counts \{[\s\S]{0,120}margin-left: auto/.test(css))
}

console.log(`\nPDF 结构树：${ok.length}/${ok.length + bad.length} 通过`)
if (bad.length) {
  console.log('\n失败：')
  for (const b of bad) console.log(' - ' + b)
  process.exitCode = 1
}
