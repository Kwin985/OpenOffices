// v0.283 PDF 搜索「500+ → 可统计总数」断言。
//
// 默认搜索仍在 500 条处截断（大文件不能因为一次搜索就整本重扫）；新增的是一条
// 用户主动触发的「统计总数」：只数不存，扫完全文后把真实总数写进计数格，同时
// 把「全部替换」改口成「替换前 500 条」，不把已列条数说成全部。
//
// 跑法：npx vite-node scripts/test-pdf-search-count.mjs

import fs from 'node:fs'
import { countTextHits, findCountText } from '../src/lib/pdf-search.ts'

const ok = []
const bad = []
const check = (name, cond, extra = '') => (cond ? ok : bad).push(name + (extra ? ` — ${extra}` : ''))
const eq = (name, got, want) => check(name, got === want, `得到 ${JSON.stringify(got)} / 期望 ${JSON.stringify(want)}`)
const read = (p) => fs.readFileSync(new URL(p, import.meta.url), 'utf8')

const st = (over = {}) => ({
  scanning: null,
  counting: null,
  capped: false,
  hits: 0,
  active: 0,
  ...over,
})

// ---- 0. 纯函数：countTextHits 与搜索同口径 -------------------------------
{
  eq('大小写折叠后计数', countTextHits('AbC abc ABC', 'abc'), 3)
  eq('非重叠计数与搜索一致', countTextHits('aaaa', 'aa'), 2)
  eq('单字符重叠按非重叠位推进', countTextHits('aaaa', 'a'), 4)
  eq('空查询为 0', countTextHits('abc', ''), 0)
  eq('全空白查询为 0', countTextHits('abc', '   '), 0)
  eq('无命中为 0', countTextHits('abc', 'z'), 0)
  eq('查询两侧空白先裁掉', countTextHits('a b a', ' a '), 2)
  eq('Unicode 大小写折叠', countTextHits('Ä ä Ä', 'ä'), 3)
}

// ---- 1. 纯函数：扫描中 ----------------------------------------------------
{
  eq('扫描起始不谎报无匹配', findCountText(st({ scanning: { scanned: 0, total: 100 } }), true), '正在搜索…')
  eq('扫描无命中报页进度', findCountText(st({ scanning: { scanned: 5, total: 100 } }), true), '正在搜索 5/100 页…')
  eq(
    '扫描有命中带当前条数',
    findCountText(st({ scanning: { scanned: 12, total: 100 }, hits: 3, active: 1 }), true),
    '2/3 · 已扫 12/100 页'
  )
  eq('空查询仍是空串', findCountText(st(), false), '')
  eq('空查询即使有扫描进度也先报扫描', findCountText(st({ scanning: { scanned: 3, total: 9 } }), false), '正在搜索 3/9 页…')
}

// ---- 2. 纯函数：500 条截断与总数 -----------------------------------------
{
  eq('撞上限且未统计保留加号', findCountText(st({ capped: true, hits: 500, active: 1 }), true), '2/500+')
  eq(
    '统计中保留定位与页进度',
    findCountText(
      st({ capped: true, counting: { scanned: 120, total: 2300 }, hits: 500, active: 1 }),
      true
    ),
    '2/500 · 正在统计总数（已扫 120/2300 页）…'
  )
  eq(
    '统计中的零页进度也能说',
    findCountText(st({ capped: true, counting: { scanned: 0, total: 10 }, hits: 2, active: 0 }), true),
    '1/2 · 正在统计总数（已扫 0/10 页）…'
  )
  eq(
    '总数大于已列时明说只有前 500 条可跳转',
    findCountText(st({ capped: true, totalHits: 1234, hits: 500, active: 0 }), true),
    '1/500 · 共 1234 处（仅前 500 条可跳转）'
  )
  eq(
    '总数正好等于已列时不加误导后缀',
    findCountText(st({ capped: true, totalHits: 500, hits: 500, active: 499 }), true),
    '500/500 · 共 500 处'
  )
  eq(
    '总数小于已列时按实际总数说',
    findCountText(st({ totalHits: 3, hits: 3, active: 2 }), true),
    '3/3 · 共 3 处'
  )
  eq('统计完成但零命中仍是 无匹配', findCountText(st({ totalHits: 0 }), true), '无匹配')
  eq('无命中且未查询不凭空否定', findCountText(st(), true), '无匹配')
}

// ---- 3. 纯函数：计数格优先级 ---------------------------------------------
{
  eq(
    '扫描优先于统计（异常并发时也不说错话）',
    findCountText(st({ scanning: { scanned: 1, total: 2 }, counting: { scanned: 1, total: 2 } }), true),
    '正在搜索 1/2 页…'
  )
  eq(
    '有总数时不再显示加号',
    findCountText(st({ capped: true, totalHits: 600, hits: 500, active: 0 }), true).includes('+') === false,
    true
  )
}

// ---- 4. 接线：FindStatus 与 countAllHits ---------------------------------
{
  const src = read('../src/components/PdfViewer.tsx')
  const lib = read('../src/lib/pdf-search.ts')
  check('FindStatus 有 counting', /counting: \{ scanned: number; total: number \} \| null/.test(lib))
  check('FindStatus 有 totalHits', /totalHits\?: number/.test(lib))
  check('初始状态包含 counting: null', /useState<FindStatus>\(\{ scanning: null, counting: null, capped: false \}\)/.test(src))
  check('搜索完成状态清空 counting', /setFindStatus\(\{ scanning: null, counting: null, capped \}\)/.test(src))
  check('搜索进度状态清空 counting', /setFindStatus\(\{ scanning: \{ scanned: n, total \}, counting: null, capped \}\)/.test(src))

  const start = src.indexOf('const countAllHits = async () => {')
  const end = src.indexOf('const replaceMatches', start)
  const block = start >= 0 && end > start ? src.slice(start, end) : ''
  check('存在 countAllHits', start >= 0)
  check('统计前有 capped/未在统计闸门', /if \(!d \|\| !q \|\| !findStatus\.capped \|\| findStatus\.counting\) return/.test(block))
  check('统计从第 1 页扫到末页', /for \(let n = 1; n <= total; n\+\+\)/.test(block))
  check('统计只数不 push Match', !/found\.push|matches\.push|setMatches/.test(block))
  check('统计取字走不写缓存的路径', /loadPageText\(d, n, false\)/.test(block))
  check('统计计数走 countTextHits 纯函数', /hits \+= countTextHits\(t\.full, q\)/.test(block))
  check('不再手写 indexOf 计数', !/let pos = hay\.indexOf/.test(block))
  check('计数函数已导出', /export function countTextHits\(full: string, rawQuery: string\): number/.test(lib))
  check('取字函数有 cache 开关', /const loadPageText = async \(d: PDFDocumentProxy, n: number, cache = true\)/.test(src))
  check('每页 await 后检查作废与卸载', (block.match(/seq !== searchSeq\.current \|\| !aliveRef\.current/g) ?? []).length >= 2)
  check('统计使用 shouldPublish 报进度', /shouldPublish\(performance\.now\(\), lastAt, 0, sincePages\)/.test(block))
  check('统计完成写 totalHits', /setFindStatus\(\{ scanning: null, counting: null, capped: true, totalHits: hits \}\)/.test(block))
  check('取字失败退回未知总数且按钮可重试', /catch \{[\s\S]{0,180}setFindStatus\(\{ scanning: null, counting: null, capped: true \}\)/.test(block))
}

// ---- 5. 接线：工具栏入口与替换范围 --------------------------------------
{
  const src = read('../src/components/PdfViewer.tsx')
  check('cappedUnknown 判据', /const cappedUnknown = findStatus\.capped && findStatus\.totalHits === undefined/.test(src))
  check('replaceOnlyListed 判据', /const replaceOnlyListed = cappedUnknown \|\| \(findStatus\.totalHits \?\? 0\) > matches\.length/.test(src))
  check('统计总数按钮只在 cappedUnknown 时出现', /\{cappedUnknown &&[\s\S]{0,120}btn\(/.test(src))
  check('按钮接 countAllHits 且统计中禁用', /btn\([\s\S]{0,260}countAllHits[\s\S]{0,160}findStatus\.counting !== null/.test(src))
  check('计数格传 counting 与 totalHits', /counting: findStatus\.counting,[\s\S]{0,220}totalHits: findStatus\.totalHits/.test(src))
  check('替换全部按已列范围改口', /replaceOnlyListed \? `替换前 \$\{matches\.length\} 条` : '全部替换'/.test(src))
  check('计数格有截断/总数说明 title', /默认只保留前 500 条命中/.test(src) && /仅前 \$\{matches\.length\} 条可跳转/.test(src))
  check('默认搜索上限仍是 500', /const SEARCH_MAX_HITS = 500/.test(src))
}

console.log(`通过 ${ok.length} 项` + (bad.length ? `，**失败 ${bad.length} 项**` : '，失败 0 项'))
for (const b of bad) console.log(`FAIL ${b}`)
if (bad.length) process.exitCode = 1
