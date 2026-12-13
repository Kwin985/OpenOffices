// v0.357 守卫：表格命令注册表 CLI + MCP stdio（对标 GridCraft agent-native）。
// 跑法：npx vite-node scripts/test-sheet-cli.mjs
//
// 结构测试：编出 sheet-cli 二进制，用真实 xlsx 夹具驱动 CLI 子命令与 MCP 协议，
// 断言命令自描述、读写往返、公式求值、循环检测、MCP tools/call 全链路。

import { spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import JSZip from 'jszip'

const ok = []
const bad = []
const check = (name, cond, extra = '') => (cond ? ok : bad).push(name + (cond || !extra ? '' : ` — ${extra}`))

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const BIN = process.env.SHEET_CLI ?? join(ROOT, 'src-tauri/target/debug', process.platform === 'win32' ? 'sheet-cli.exe' : 'sheet-cli')

// 干净 clone 上没有预构建二进制时按需 cargo build（cargo 自身有增量缓存）。
// 显式给了 SHEET_CLI 就一律信它；已存在也不重建。
function ensureBinary() {
  if (process.env.SHEET_CLI) {
    if (!existsSync(process.env.SHEET_CLI)) {
      console.error(`SHEET_CLI 指向的文件不存在：${process.env.SHEET_CLI}`)
      process.exit(1)
    }
    return
  }
  if (existsSync(BIN)) return
  const manifest = join(ROOT, 'src-tauri/Cargo.toml')
  console.log('SHEETCLI|sheet-cli 未构建，先 cargo build --bin sheet-cli（仅此一次）…')
  const r = spawnSync('cargo', ['build', '--manifest-path', manifest, '--bin', 'sheet-cli'], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 600_000,
  })
  if (r.error || r.status !== 0) {
    console.error('SHEETCLI|cargo build 失败：' + (r.error?.message || (r.stderr || '').slice(-800)))
    process.exit(1)
  }
  if (!existsSync(BIN)) {
    console.error('SHEETCLI|构建成功但没找到二进制：' + BIN)
    process.exit(1)
  }
}
ensureBinary()

// 用 rust_xlsxwriter 造夹具不方便（那是 Rust 侧），这里手搓一份最小 xlsx：
// A1=2, A2=3, B1 公式 =A1+A2（带缓存 5）
async function makeXlsx() {
  const NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'
  const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
  const z = new JSZip()
  z.file('[Content_Types].xml', `<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>`)
  z.file('_rels/.rels', `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL}/officeDocument" Target="xl/workbook.xml"/></Relationships>`)
  z.file('xl/workbook.xml', `<?xml version="1.0"?><workbook xmlns="${NS}" xmlns:r="${REL}"><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>`)
  z.file('xl/_rels/workbook.xml.rels', `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`)
  z.file('xl/worksheets/sheet1.xml', `<?xml version="1.0"?><worksheet xmlns="${NS}"><sheetData><row r="1"><c r="A1"><v>2</v></c><c r="B1"><f>A1+A2</f><v>5</v></c></row><row r="2"><c r="A2"><v>3</v></c></row></sheetData></worksheet>`)
  const dir = mkdtempSync(join(tmpdir(), 'sheetcli-'))
  const path = join(dir, 'book.xlsx')
  writeFileSync(path, await z.generateAsync({ type: 'nodebuffer', compression: 'STORE' }))
  return path
}

// 查找函数夹具：A1:C3 竖表（首列名字键）+ D1:F3 横表（首行名字键）。
// 字符串格用 inlineStr，数字格用 <v>。
async function makeLookupXlsx() {
  const NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'
  const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
  const z = new JSZip()
  z.file('[Content_Types].xml', `<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>`)
  z.file('_rels/.rels', `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL}/officeDocument" Target="xl/workbook.xml"/></Relationships>`)
  z.file('xl/workbook.xml', `<?xml version="1.0"?><workbook xmlns="${NS}" xmlns:r="${REL}"><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>`)
  z.file('xl/_rels/workbook.xml.rels', `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`)
  const sc = (ref, s) => `<c r="${ref}" t="inlineStr"><is><t>${s}</t></is></c>`
  const nc = (ref, n) => `<c r="${ref}"><v>${n}</v></c>`
  const row = (r, inner) => `<row r="${r}">${inner}</row>`
  const cells = [
    row(1, sc('A1', 'Apple') + nc('B1', 10) + sc('C1', 'red') + sc('D1', 'Apple') + sc('E1', 'Banana') + sc('F1', 'Cherry')),
    row(2, sc('A2', 'Banana') + nc('B2', 20) + sc('C2', 'yellow') + nc('D2', 10) + nc('E2', 20) + nc('F2', 30)),
    row(3, sc('A3', 'Cherry') + nc('B3', 30) + sc('C3', 'red') + sc('D3', 'red') + sc('E3', 'yellow') + sc('F3', 'red')),
  ].join('')
  z.file('xl/worksheets/sheet1.xml', `<?xml version="1.0"?><worksheet xmlns="${NS}"><sheetData>${cells}</sheetData></worksheet>`)
  const dir = mkdtempSync(join(tmpdir(), 'sheetcli-lookup-'))
  const path = join(dir, 'book.xlsx')
  writeFileSync(path, await z.generateAsync({ type: 'nodebuffer', compression: 'STORE' }))
  return path
}

// 跨表引用夹具：两张表。Sheet1 A1:A3 = 10/20/30；Sheet2 空（供跨表求值）。
async function makeCrossSheetXlsx() {
  const NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'
  const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
  const z = new JSZip()
  z.file('[Content_Types].xml', `<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>`)
  z.file('_rels/.rels', `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL}/officeDocument" Target="xl/workbook.xml"/></Relationships>`)
  z.file('xl/workbook.xml', `<?xml version="1.0"?><workbook xmlns="${NS}" xmlns:r="${REL}"><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/><sheet name="Sheet2" sheetId="2" r:id="rId2"/></sheets></workbook>`)
  z.file('xl/_rels/workbook.xml.rels', `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL}/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="${REL}/worksheet" Target="worksheets/sheet2.xml"/></Relationships>`)
  z.file('xl/worksheets/sheet1.xml', `<?xml version="1.0"?><worksheet xmlns="${NS}"><sheetData><row r="1"><c r="A1"><v>10</v></c></row><row r="2"><c r="A2"><v>20</v></c></row><row r="3"><c r="A3"><v>30</v></c></row></sheetData></worksheet>`)
  z.file('xl/worksheets/sheet2.xml', `<?xml version="1.0"?><worksheet xmlns="${NS}"><sheetData></sheetData></worksheet>`)
  const dir = mkdtempSync(join(tmpdir(), 'sheetcli-cross-'))
  const path = join(dir, 'book.xlsx')
  writeFileSync(path, await z.generateAsync({ type: 'nodebuffer', compression: 'STORE' }))
  return path
}

const binExists = existsSync(BIN)
check('sheet-cli 二进制已就绪', binExists, BIN)
function run(args, input) {
  return spawnSync(BIN, args, {
    input,
    encoding: 'utf8',
    timeout: 15000,
  })
}

if (binExists) {
  const fixture = await makeXlsx()

  // --- CLI 子命令 ---
  const cmds = run(['commands'])
  check('commands 子命令退出 0', cmds.status === 0, cmds.stderr?.slice(0, 120))
  const cmdList = JSON.parse(cmds.stdout || '[]')
  check('commands 含 13 条命令', cmdList.length >= 13)
  check('commands 含排序/筛选', ['range.sort', 'range.filter'].every((x) => cmdList.some((c) => c.id === x)))
  check('commands 含批量写 range.write', cmdList.some((c) => c.id === 'range.write'))
  check('commands 含全表重算 workbook.recalc', cmdList.some((c) => c.id === 'workbook.recalc'))
  check('commands 自描述含 id/label', cmdList.every((c) => c.id && c.label))

  const fns = run(['functions'])
  check('functions 含 SUM', (fns.stdout || '').includes('SUM'))
  const fnList = JSON.parse(fns.stdout || '[]')
  check('functions 扩到 130 枚', fnList.length >= 130, `实得 ${fnList.length}`)
  check('functions 含新函数 SUMIF/MID/IFERROR', ['SUMIF', 'MID', 'IFERROR'].every((x) => fnList.includes(x)))
  check('functions 含查找族 VLOOKUP/HLOOKUP/INDEX/MATCH/XLOOKUP', ['VLOOKUP', 'HLOOKUP', 'INDEX', 'MATCH', 'XLOOKUP'].every((x) => fnList.includes(x)))
  check('functions 含日期时间补全 TIME/HOUR/MINUTE/SECOND/TODAY/NOW/WEEKNUM/NETWORKDAYS/WORKDAY/YEARFRAC', ['TIME', 'HOUR', 'MINUTE', 'SECOND', 'TODAY', 'NOW', 'WEEKNUM', 'NETWORKDAYS', 'WORKDAY', 'YEARFRAC'].every((x) => fnList.includes(x)))
  check('functions 含统计二期 RANK/QUARTILE/PERCENTILE/GEOMEAN/HARMEAN/COMBIN/PERMUT/CORREL/SLOPE/INTERCEPT', ['RANK', 'QUARTILE', 'PERCENTILE', 'GEOMEAN', 'HARMEAN', 'COMBIN', 'PERMUT', 'CORREL', 'SLOPE', 'INTERCEPT'].every((x) => fnList.includes(x)))
  check('functions 含统计三期 NORMDIST/NORMSDIST/NORMINV/NORMSINV/BINOMDIST/POISSON/EXPONDIST/FORECAST/RSQ/GAMMALN', ['NORMDIST', 'NORMSDIST', 'NORMINV', 'NORMSINV', 'BINOMDIST', 'POISSON', 'EXPONDIST', 'FORECAST', 'RSQ', 'GAMMALN'].every((x) => fnList.includes(x)))
  check('functions 含统计族 MEDIAN/STDEV/VAR/LARGE/SMALL', ['MEDIAN', 'STDEV', 'VAR', 'LARGE', 'SMALL'].every((x) => fnList.includes(x)))
  check('functions 含多条件聚合 COUNTIFS/SUMIFS/AVERAGEIF', ['COUNTIFS', 'SUMIFS', 'AVERAGEIF'].every((x) => fnList.includes(x)))
  check('functions 含文本族 FIND/SEARCH/SUBSTITUTE/REPLACE/REPT/EXACT/TEXTJOIN/T', ['FIND', 'SEARCH', 'SUBSTITUTE', 'REPLACE', 'REPT', 'EXACT', 'TEXTJOIN', 'T'].every((x) => fnList.includes(x)))
  check('functions 含日期族 DATE/YEAR/MONTH/DAY/WEEKDAY/DATEDIF/EDATE/EOMONTH', ['DATE', 'YEAR', 'MONTH', 'DAY', 'WEEKDAY', 'DATEDIF', 'EDATE', 'EOMONTH'].every((x) => fnList.includes(x)))
  check('functions 含财务族 FV/PV/PMT/NPER/RATE/NPV/IRR', ['FV', 'PV', 'PMT', 'NPER', 'RATE', 'NPV', 'IRR'].every((x) => fnList.includes(x)))
  check('functions 含数学扩展 PI/EXP/LN/LOG/CEILING/FLOOR/TRUNC/SIGN/PRODUCT/GCD/LCM', ['PI', 'EXP', 'LN', 'LOG', 'CEILING', 'FLOOR', 'TRUNC', 'SIGN', 'PRODUCT', 'GCD', 'LCM'].every((x) => fnList.includes(x)))
  check('functions 含逻辑/信息族 IFS/SWITCH/CHOOSE/XOR/ISNUMBER/ISTEXT/ISERROR/ISEVEN/ISODD/N/NA', ['IFS', 'SWITCH', 'CHOOSE', 'XOR', 'ISNUMBER', 'ISTEXT', 'ISERROR', 'ISEVEN', 'ISODD', 'N', 'NA'].every((x) => fnList.includes(x)))

  const info = run(['info', fixture])
  check('info 退出 0', info.status === 0, info.stderr?.slice(0, 120))
  const infoObj = JSON.parse(info.stdout || '{}')
  check('info 读出 Sheet1', infoObj.sheets?.[0]?.name === 'Sheet1')
  check('info 报 3 个单元格', infoObj.sheets?.[0]?.cells === 3)

  const read = run(['read', fixture, 'Sheet1', 'A1:A2'])
  check('read 退出 0', read.status === 0, read.stderr?.slice(0, 120))
  const readObj = JSON.parse(read.stdout || '{}')
  check('read 返回值矩阵 2 行', readObj.values?.length === 2)
  check('read A1=2', readObj.values?.[0]?.[0] === 2)

  const ev = run(['eval', fixture, 'Sheet1', '=A1+A2'])
  check('eval 退出 0', ev.status === 0, ev.stderr?.slice(0, 120))
  const evObj = JSON.parse(ev.stdout || '{}')
  check('eval A1+A2=5', evObj.result === 5)

  const evFn = run(['eval', fixture, 'Sheet1', '=SUM(A1:A2)+1'])
  check('eval 函数+范围 =6', JSON.parse(evFn.stdout || '{}').result === 6)

  // 公式格 B1 有缓存值 5、公式 =A1+A2 也算 5 —— 重算口径一致
  const evB = run(['eval', fixture, 'Sheet1', '=B1*2'])
  check('eval 依赖公式格重算 =10', JSON.parse(evB.stdout || '{}').result === 10)

  // --- v0.359 扩展函数（数学/文本/逻辑/条件统计）---
  const evalOf = (f) => JSON.parse(run(['eval', fixture, 'Sheet1', f]).stdout || '{}').result
  check('POWER =4', evalOf('=POWER(A1,2)') === 4)
  check('LEFT 文本 =He', evalOf('=LEFT("Hello",2)') === 'He')
  check('UPPER =HELLO', evalOf('=UPPER("hello")') === 'HELLO')
  check('AND 逻辑 =true', evalOf('=AND(A1>0,A2>0)') === true)
  check('IFERROR 兜住除零 =9', evalOf('=IFERROR(1/0,9)') === 9)
  check('COUNTIF 条件计数 =1', evalOf('=COUNTIF(A1:A2,">2")') === 1)
  check('SUMIF 条件求和 =3', evalOf('=SUMIF(A1:A2,">2")') === 3)

  // --- v0.361 查找引用函数（VLOOKUP/HLOOKUP/INDEX/MATCH）---
  const lf = await makeLookupXlsx()
  const evalLookup = (f) => {
    const r = run(['eval', lf, 'Sheet1', f])
    return { status: r.status, val: JSON.parse(r.stdout || '{}').result }
  }
  check('VLOOKUP 精确 =20', evalLookup('=VLOOKUP("Banana",A1:C3,2)').val === 20)
  check('VLOOKUP 文本列 =red', evalLookup('=VLOOKUP("Cherry",A1:C3,3)').val === 'red')
  check('VLOOKUP 近似 =20', evalLookup('=VLOOKUP("Blueberry",A1:C3,2,TRUE)').val === 20)
  check('VLOOKUP 找不到报 #N/A', evalLookup('=VLOOKUP("Durian",A1:C3,2)').val?.error === '#N/A')
  check('VLOOKUP 越界报 #REF!', evalLookup('=VLOOKUP("Apple",A1:C3,9)').val?.error === '#REF!')
  check('HLOOKUP 横表 =yellow', evalLookup('=HLOOKUP("Banana",D1:F3,3,FALSE)').val === 'yellow')
  check('INDEX 二维 =20', evalLookup('=INDEX(A1:C3,2,2)').val === 20)
  check('INDEX 单列省略列号 =20', evalLookup('=INDEX(B1:B3,2)').val === 20)
  check('MATCH 精确 =3', evalLookup('=MATCH("Cherry",A1:A3,0)').val === 3)
  check('MATCH 找不到报 #N/A', evalLookup('=MATCH("Durian",A1:A3,0)').val?.error === '#N/A')

  // --- v0.362 排序与筛选（range.sort / range.filter）---
  // 夹具 A1:B3 = Apple/10, Banana/20, Cherry/30
  const sortAsc = JSON.parse(run(['sort', lf, 'Sheet1', 'A1:B3', '2']).stdout || '{}')
  check('sort 按第2列升序首行 =10', sortAsc.rows?.[0]?.[1] === 10)
  check('sort 按第2列升序末行 =30', sortAsc.rows?.[2]?.[1] === 30)
  const sortDesc = JSON.parse(run(['sort', lf, 'Sheet1', 'A1:B3', '2', '1']).stdout || '{}')
  check('sort 降序首行 =30', sortDesc.rows?.[0]?.[1] === 30)
  const sortByText = JSON.parse(run(['sort', lf, 'Sheet1', 'A1:B3', '1']).stdout || '{}')
  check('sort 按文本列首行 =Apple', sortByText.rows?.[0]?.[0] === 'Apple')
  const filt = JSON.parse(run(['filter', lf, 'Sheet1', 'A1:B3', '2', '>15']).stdout || '{}')
  check('filter B>15 命中 2 行', filt.count === 2)
  check('filter 命中首行 =Banana', filt.rows?.[0]?.[0] === 'Banana')
  const filtEq = JSON.parse(run(['filter', lf, 'Sheet1', 'A1:B3', '1', '=Cherry']).stdout || '{}')
  check('filter A=Cherry 命中 1 行', filtEq.count === 1)

  // --- v0.363 统计聚合 + 多条件聚合 ---
  // lf 夹具 B1:B3 = 10,20,30
  const evalLf = (f) => JSON.parse(run(['eval', lf, 'Sheet1', f]).stdout || '{}').result
  check('MEDIAN(10,20,30) =20', evalLf('=MEDIAN(B1:B3)') === 20)
  check('LARGE(B1:B3,1) =30', evalLf('=LARGE(B1:B3,1)') === 30)
  check('SMALL(B1:B3,1) =10', evalLf('=SMALL(B1:B3,1)') === 10)
  check('LARGE 越界 k 报 #NUM!', evalLf('=LARGE(B1:B3,9)')?.error === '#NUM!')
  // 样本方差：10,20,30 均值 20，Σdev²=200，VAR.S=100
  check('VAR(B1:B3) =100', Math.abs(evalLf('=VAR(B1:B3)') - 100) < 1e-9)
  check('STDEV(B1:B3) =10', Math.abs(evalLf('=STDEV(B1:B3)') - 10) < 1e-9)
  // 多条件聚合：COUNTIFS 条件全满足；AVERAGEIF 按文本条件
  check('COUNTIFS(B1:B3,">15") 单条件 =2', evalLf('=COUNTIFS(B1:B3,">15")') === 2)
  check('COUNTIFS(B>15 且 B<25) =1', evalLf('=COUNTIFS(B1:B3,">15",B1:B3,"<25")') === 1)
  check('AVERAGEIF A=Cherry 取 B 均值 =30', evalLf('=AVERAGEIF(A1:A3,"=Cherry",B1:B3)') === 30)
  check('SUMIFS 求和区 B、条件 B>15 =50', evalLf('=SUMIFS(B1:B3,B1:B3,">15")') === 50)

  // --- v0.364 文本函数族 ---
  check('FIND "an" 于 Banana =2', evalLf('=FIND("an",A2)') === 2)
  check('FIND 找不到报 #VALUE!', evalLf('=FIND("z",A2)')?.error === '#VALUE!')
  check('SEARCH 不区分大小写 "AN" =2', evalLf('=SEARCH("AN",A2)') === 2)
  check('SUBSTITUTE Banana a→o 全换', evalLf('=SUBSTITUTE(A2,"a","o")') === 'Bonono')
  check('REPLACE Banana 1~3→X', evalLf('=REPLACE(A2,1,3,"X")') === 'Xana')
  check('REPT "ab"×2 =abab', evalLf('=REPT("ab",2)') === 'abab')
  check('REPT 负数报 #VALUE!', evalLf('=REPT("x",-1)')?.error === '#VALUE!')
  check('EXACT 区分大小写', evalLf('=EXACT("a","A")') === false)
  check('TEXTJOIN 区域 a|c', evalLf('=TEXTJOIN("|",TRUE,A1:A3)') === 'Apple|Banana|Cherry')
  check('T 数字返回空串', evalLf('=T(42)') === '')

  // --- v0.365 日期函数族 ---
  check('DATE(2024,1,1) 序列号 =45292', evalLf('=DATE(2024,1,1)') === 45292)
  check('YEAR(DATE(2024,1,15)) =2024', evalLf('=YEAR(DATE(2024,1,15))') === 2024)
  check('MONTH(DATE(2024,1,15)) =1', evalLf('=MONTH(DATE(2024,1,15))') === 1)
  check('DAY(DATE(2024,1,15)) =15', evalLf('=DAY(DATE(2024,1,15))') === 15)
  check('DATE(1900,3,1) 虚构闰日 =61', evalLf('=DATE(1900,3,1)') === 61)
  check('WEEKDAY(2024-01-15,2) 周一 =1', evalLf('=WEEKDAY(DATE(2024,1,15),2)') === 1)
  check('DAYS 差 =14', evalLf('=DAYS(DATE(2024,1,15),DATE(2024,1,1))') === 14)
  check('DATEDIF 整年 =4', evalLf('=DATEDIF(DATE(2020,1,1),DATE(2024,1,15),"Y")') === 4)
  check('EDATE 1-31 加1月 =2/29', evalLf('=DAY(EDATE(DATE(2024,1,31),1))') === 29)
  check('EOMONTH 2024-02 =29', evalLf('=DAY(EOMONTH(DATE(2024,2,1),0))') === 29)

  // --- v0.366 财务函数族 ---
  const closeFin = (a, b) => typeof a === 'number' && Math.abs(a - b) < 1e-3
  check('FV 年金终值为正', evalLf('=FV(0.05,10,-100)') > 0)
  // PV 年金：100 每期 10 期 5% ≈ 772.17
  check('PV(0.05,10,-100) ≈772.17', closeFin(evalLf('=PV(0.05,10,-100)'), 772.173))
  // PMT：10000 本金 10 期 5% 付款为负
  check('PMT(0.05,10,10000) < 0', evalLf('=PMT(0.05,10,10000)') < 0)
  // NPER 零利率：1000/100 = 10
  check('NPER(0,100,-1000) =10', closeFin(evalLf('=NPER(0,100,-1000)'), 10))
  // NPV 零利率求和
  check('NPV(0,100,200,300) =600', closeFin(evalLf('=NPV(0,100,200,300)'), 600))
  // NPV 单期 10% 折现 110 → 100
  check('NPV(0.1,110) =100', closeFin(evalLf('=NPV(0.1,110)'), 100))
  // IRR：现金流在 lf 夹具之外，用内联区域不便——改用单值构造验证收敛性（列表 A1:A3=Apple 文本不适用）
  // 这里用 RATE 反解：PMT 已知时 RATE 应约 5%
  const pmtFin = evalLf('=PMT(0.05,10,10000)')
  check('RATE 反解 ≈5%', closeFin(evalLf(`=RATE(10,${pmtFin},10000)`), 0.05))

  // --- v0.369 数学函数族扩展（lf 夹具 B1:B3 = 10,20,30）---
  const closeM = (a, b) => typeof a === 'number' && Math.abs(a - b) < 1e-6
  check('PI() ≈3.14159', Math.abs(evalLf('=PI()') - Math.PI) < 1e-9)
  check('EXP(0) =1', closeM(evalLf('=EXP(0)'), 1))
  check('LN(1) =0', closeM(evalLf('=LN(1)'), 0))
  check('LOG(100) =2', closeM(evalLf('=LOG(100)'), 2))
  check('LN(-1) 报 #NUM!', evalLf('=LN(-1)')?.error === '#NUM!')
  check('CEILING(7,5) =10', closeM(evalLf('=CEILING(7,5)'), 10))
  check('FLOOR(7,5) =5', closeM(evalLf('=FLOOR(7,5)'), 5))
  check('TRUNC(-2.7) =-2', closeM(evalLf('=TRUNC(-2.7)'), -2))
  check('SIGN(0) =0', closeM(evalLf('=SIGN(0)'), 0))
  check('PRODUCT(B1:B3) =6000', closeM(evalLf('=PRODUCT(B1:B3)'), 6000))
  check('SUMSQ(B1:B3) =1400', closeM(evalLf('=SUMSQ(B1:B3)'), 1400))
  check('QUOTIENT(12,5) =2', closeM(evalLf('=QUOTIENT(12,5)'), 2))
  check('GCD(12,18) =6', closeM(evalLf('=GCD(12,18)'), 6))
  check('LCM(12,18) =36', closeM(evalLf('=LCM(12,18)'), 36))
  check('ROUNDUP(2.1) =3', closeM(evalLf('=ROUNDUP(2.1)'), 3))
  check('ROUNDDOWN(2.9) =2', closeM(evalLf('=ROUNDDOWN(2.9)'), 2))

  // --- v0.371 逻辑/信息函数族 ---
  check('IFS 命中第2条件 =mid', evalLf('=IFS(1>10,"big",1>0,"mid")') === 'mid')
  check('IFS 全不中报 #N/A', evalLf('=IFS(1>10,"big")')?.error === '#N/A')
  check('SWITCH 匹配 =five', evalLf('=SWITCH(5,1,"one",5,"five","other")') === 'five')
  check('SWITCH 默认 =other', evalLf('=SWITCH(9,1,"one",2,"two","other")') === 'other')
  check('CHOOSE(2,,) =b', evalLf('=CHOOSE(2,"a","b","c")') === 'b')
  check('XOR 奇数真 =true', evalLf('=XOR(TRUE,FALSE,FALSE)') === true)
  check('XOR 偶数真 =false', evalLf('=XOR(TRUE,TRUE)') === false)
  check('IFNA 接 #N/A =99', closeM(evalLf('=IFNA(NA(),99)'), 99))
  check('IFNA 不接 #DIV/0!', evalLf('=IFNA(1/0,99)')?.error === '#DIV/0!')
  check('ISNUMBER(10) =true', evalLf('=ISNUMBER(10)') === true)
  check('ISTEXT("x") =true', evalLf('=ISTEXT("x")') === true)
  check('ISERROR(1/0) =true', evalLf('=ISERROR(1/0)') === true)
  check('ISEVEN(4) =true', evalLf('=ISEVEN(4)') === true)
  check('ISODD(3) =true', evalLf('=ISODD(3)') === true)
  check('N(TRUE) =1', closeM(evalLf('=N(TRUE)'), 1))

  // --- v0.372 查找引用二期：XLOOKUP / ROW / COLUMN / ROWS / COLUMNS ---
  check('XLOOKUP 精确 =20', closeM(evalLf('=XLOOKUP("Banana",A1:A3,B1:B3)'), 20))
  check('XLOOKUP 找不到报 #N/A', evalLf('=XLOOKUP("Durian",A1:A3,B1:B3)')?.error === '#N/A')
  check('XLOOKUP not_found 原样返回「无」', evalLf('=XLOOKUP("Durian",A1:A3,B1:B3,"无")') === '无')
  check('XLOOKUP 近似 ≤ =20', closeM(evalLf('=XLOOKUP("Blueberry",A1:A3,B1:B3,"x",-1)'), 20))
  check('XLOOKUP 水平查找 =20', closeM(evalLf('=XLOOKUP("Banana",D1:F1,D2:F2)'), 20))
  check('ROW(A5) =5', closeM(evalLf('=ROW(A5)'), 5))
  check('COLUMN(B1) =2', closeM(evalLf('=COLUMN(B1)'), 2))
  check('ROWS(B1:B3) =3', closeM(evalLf('=ROWS(B1:B3)'), 3))
  check('COLUMNS(A1:C1) =3', closeM(evalLf('=COLUMNS(A1:C1)'), 3))

  // --- v0.373 日期时间族补全 ---
  check('TIME(12,0,0) =0.5', closeM(evalLf('=TIME(12,0,0)'), 0.5))
  check('TIME(27,0,0) 24h 取模 =0.125', closeM(evalLf('=TIME(27,0,0)'), 0.125))
  check('HOUR(0.75) =18', closeM(evalLf('=HOUR(0.75)'), 18))
  check('MINUTE(TIME(14,15,0)) =15', closeM(evalLf('=MINUTE(TIME(14,15,0))'), 15))
  check('SECOND(TIME(14,15,30)) =30', closeM(evalLf('=SECOND(TIME(14,15,30))'), 30))
  check('WEEKNUM(DATE(2026,1,4)) =2', closeM(evalLf('=WEEKNUM(DATE(2026,1,4))'), 2))
  check('WEEKNUM type2 周一起算 =2', closeM(evalLf('=WEEKNUM(DATE(2026,1,5),2)'), 2))
  check('NETWORKDAYS 周一到周五 =5', closeM(evalLf('=NETWORKDAYS(DATE(2026,1,5),DATE(2026,1,9))'), 5))
  check('NETWORKDAYS 负区间 =-5', closeM(evalLf('=NETWORKDAYS(DATE(2026,1,9),DATE(2026,1,5))'), -5))
  check('WORKDAY 周五+1 跳周末 =46034', closeM(evalLf('=WORKDAY(DATE(2026,1,9),1)'), 46034))
  check('YEARFRAC basis0 半年 =0.5', closeM(evalLf('=YEARFRAC(DATE(2026,1,1),DATE(2026,7,1))'), 0.5))
  check('YEARFRAC basis3 =181/365', closeM(evalLf('=YEARFRAC(DATE(2026,1,1),DATE(2026,7,1),3)'), 181 / 365))
  check('TODAY 不早于 2026', evalLf('=TODAY()') >= evalLf('=DATE(2026,1,1)'))
  check('NOW ≥ TODAY', evalLf('=NOW()') >= evalLf('=TODAY()'))

  // --- v0.374 统计族二期 ---
  check('RANK(20,B1:B3) =2', closeM(evalLf('=RANK(20,B1:B3)'), 2))
  check('QUARTILE(B1:B3,1) 插值 =15', closeM(evalLf('=QUARTILE(B1:B3,1)'), 15))
  check('PERCENTILE(B1:B3,0.5) =20', closeM(evalLf('=PERCENTILE(B1:B3,0.5)'), 20))
  check('GEOMEAN(1,4,16) =4', closeM(evalLf('=GEOMEAN(1,4,16)'), 4))
  check('HARMEAN(1,2,4) =12/7', closeM(evalLf('=HARMEAN(1,2,4)'), 12 / 7))
  check('COMBIN(5,2) =10', closeM(evalLf('=COMBIN(5,2)'), 10))
  check('PERMUT(5,2) =20', closeM(evalLf('=PERMUT(5,2)'), 20))
  check('CORREL 自相关 =1', closeM(evalLf('=CORREL(B1:B3,B1:B3)'), 1))
  check('SLOPE 自回归 =1', closeM(evalLf('=SLOPE(B1:B3,B1:B3)'), 1))
  check('INTERCEPT 自回归 =0', closeM(evalLf('=INTERCEPT(B1:B3,B1:B3)'), 0))

  // --- v0.375 统计族三期：分布与预测 ---
  check('NORMSDIST(0) =0.5', closeM(evalLf('=NORMSDIST(0)'), 0.5))
  check('NORMDIST(0,0,1,0) 密度 =0.39894', closeM(evalLf('=NORMDIST(0,0,1,0)'), 0.3989422804014327))
  check('NORMDIST(1,0,1,1) CDF =0.84134', closeM(evalLf('=NORMDIST(1,0,1,1)'), 0.8413447460685429))
  check('NORMSINV(0.5) =0', closeM(evalLf('=NORMSINV(0.5)'), 0))
  check('NORMINV 反解 =1', closeM(evalLf('=NORMINV(0.8413447460685429,0,1)'), 1))
  check('BINOMDIST(2,5,0.5,0) =0.3125', closeM(evalLf('=BINOMDIST(2,5,0.5,0)'), 0.3125))
  check('BINOMDIST(2,5,0.5,1) 累计 =0.5', closeM(evalLf('=BINOMDIST(2,5,0.5,1)'), 0.5))
  check('POISSON(2,3,0) =0.22404', closeM(evalLf('=POISSON(2,3,0)'), 0.22404180765538775))
  check('POISSON(2,3,1) 累计 =0.42319', closeM(evalLf('=POISSON(2,3,1)'), 0.42319008112684364))
  check('EXPONDIST(1,2,0) =2e^-2', closeM(evalLf('=EXPONDIST(1,2,0)'), 0.2706705664732254))
  check('EXPONDIST(1,2,1) 累计 =1-e^-2', closeM(evalLf('=EXPONDIST(1,2,1)'), 0.8646647167633873))
  check('FORECAST 自回归外推 =6', closeM(evalLf('=FORECAST(6,B1:B3,B1:B3)'), 6))
  check('RSQ 自相关 =1', closeM(evalLf('=RSQ(B1:B3,B1:B3)'), 1))
  check('GAMMALN(5) =ln24', closeM(evalLf('=GAMMALN(5)'), 3.1780538303479458))
  check('NORMSINV(0) 报 #NUM!', evalLf('=NORMSINV(0)')?.error === '#NUM!')

  // --- v0.367 跨表引用 ---
  const xbook = await makeCrossSheetXlsx()
  const evalX = (sheet, f) => JSON.parse(run(['eval', xbook, sheet, f]).stdout || '{}').result
  check('跨表单格 Sheet1!A1 =10', evalX('Sheet2', '=Sheet1!A1') === 10)
  check('跨表区域求和 SUM(Sheet1!A1:A3) =60', evalX('Sheet2', '=SUM(Sheet1!A1:A3)') === 60)
  check('跨表+本地运算 Sheet1!A2*2 =40', evalX('Sheet2', '=Sheet1!A2*2') === 40)
  check('跨表引用不存在的表报错', (() => {
    const r = run(['eval', xbook, 'Sheet2', '=Nope!A1'])
    return r.status !== 0
  })())

  // --- 快速填充（v0.358）---
  const flashExamples = JSON.stringify([['Doe, John', 'John Doe'], ['Smith, Ann', 'Ann Smith']])
  const flashSources = JSON.stringify(['Lee, Bruce', 'King, Martin'])
  const flash = run(['flash', flashExamples, flashSources])
  check('flash 退出 0', flash.status === 0, flash.stderr?.slice(0, 120))
  const flashObj = JSON.parse(flash.stdout || '{}')
  check('flash 反推重排规则', (flashObj.rule || '').includes('重排'))
  check('flash 填充第 1 行 =Bruce Lee', flashObj.filled?.[0] === 'Bruce Lee')
  check('flash 填充第 2 行 =Martin King', flashObj.filled?.[1] === 'Martin King')
  const flashCase = JSON.parse(
    run(['flash', JSON.stringify([['abc', 'ABC']]), JSON.stringify(['hello']) ]).stdout || '{}'
  )
  check('flash 大小写规则 =HELLO', flashCase.filled?.[0] === 'HELLO')
  const flashBad = run(['flash', JSON.stringify([['a', 'X'], ['b', '?']]), JSON.stringify(['c'])])
  check('flash 例子矛盾时报错（status≠0）', flashBad.status !== 0)

  // set 会写回同一文件，做一次独立夹具
  const fixture2 = await makeXlsx()
  const set = run(['set', fixture2, 'Sheet1', 'C1', '42'])
  check('set 退出 0', set.status === 0, set.stderr?.slice(0, 120))
  const readAfter = JSON.parse(run(['read', fixture2, 'Sheet1', 'C1']).stdout || '{}')
  check('set 后读回 42', readAfter.values?.[0]?.[0] === 42)

  // --- v0.368 批量写 range.write ---
  // 在 fixture2 的 C3 起写 2x2 值矩阵，再写一处公式，读回核对
  const fixtures3 = await makeXlsx()
  const wr = run(['write', fixtures3, 'Sheet1', 'C3', JSON.stringify([[1, 2], [3, 4]])])
  check('write 退出 0', wr.status === 0, wr.stderr?.slice(0, 120))
  const wrObj = JSON.parse(wr.stdout || '{}')
  check('write 写 4 格', wrObj.written === 4)
  check('write 覆盖 C3:D4', wrObj.covered === 'C3:D4')
  const wrRead = JSON.parse(run(['read', fixtures3, 'Sheet1', 'C3:D4']).stdout || '{}')
  check('write 后读回 C3=1', wrRead.values?.[0]?.[0] === 1)
  check('write 后读回 D4=4', wrRead.values?.[1]?.[1] === 4)
  // 批量写公式：E1 = "=C3+D3"，值应现算为 1+2=3
  run(['write', fixtures3, 'Sheet1', 'E1', JSON.stringify([['=C3+D3']])])
  const wrEval = JSON.parse(run(['eval', fixtures3, 'Sheet1', '=E1']).stdout || '{}')
  check('write 写公式后求值 =3', wrEval.result === 3)

  // --- v0.370 全表重算 workbook.recalc ---
  // fixtures3 有 E1 公式格（=C3+D3），recalc 后缓存写回，读格时无需现算即得 3
  const recalc = run(['recalc', fixtures3])
  check('recalc 退出 0', recalc.status === 0, recalc.stderr?.slice(0, 120))
  const recalcObj = JSON.parse(recalc.stdout || '{}')
  check('recalc 公式格 ≥1', recalcObj.formula_cells >= 1)
  check('recalc 写回缓存格 ≥1', recalcObj.written >= 1)
  // 读回 E1 应为 3（缓存已写）
  const recalcRead = JSON.parse(run(['read', fixtures3, 'Sheet1', 'E1']).stdout || '{}')
  check('recalc 后读回 E1=3', recalcRead.values?.[0]?.[0] === 3)

  // --- MCP stdio 协议 ---
  const rpc = (id, method, params) =>
    JSON.stringify({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) })
  const session = [
    rpc(1, 'initialize'),
    rpc(2, 'tools/list'),
    rpc(3, 'tools/call', { name: 'session.open', arguments: { path: fixture } }),
    rpc(4, 'tools/call', { name: 'range.read', arguments: { sheet: 'Sheet1', range: 'A1' } }),
    rpc(5, 'tools/call', { name: 'formula.eval', arguments: { sheet: 'Sheet1', formula: '=A1+A2' } }),
    rpc(6, 'tools/call', { name: 'no.such', arguments: {} }),
  ].join('\n') + '\n'

  const mcp = run(['mcp'], session)
  check('MCP 退出 0', mcp.status === 0, mcp.stderr?.slice(0, 120))
  const lines = (mcp.stdout || '').trim().split('\n').filter(Boolean)
  check('MCP 每条请求一条响应（6 条）', lines.length === 6, `实得 ${lines.length}`)
  let resps = []
  try {
    resps = lines.map((l) => JSON.parse(l))
  } catch {
    bad.push('MCP 响应是合法 JSON')
  }
  if (resps.length === 6) {
    check('MCP 响应都有 jsonrpc=2.0', resps.every((r) => r.jsonrpc === '2.0'))
    check('MCP id 回显正确', resps.map((r) => r.id).join(',') === '1,2,3,4,5,6')
    check('initialize 返回协议版本', resps[0].result?.protocolVersion === '2024-11-05')
    check('tools/list 列出命令', Array.isArray(resps[1].result?.tools) && resps[1].result.tools.length >= 8)
    check('session.open 成功', typeof resps[2].result?.content?.[0]?.text === 'string')
    const readText = resps[3].result?.content?.[0]?.text
    check('MCP range.read 结果含值', readText?.includes('values'))
    const evalText = resps[4].result?.content?.[0]?.text
    let evalVal = null
    try {
      evalVal = JSON.parse(evalText).result
    } catch {
      /* 下方断言会记失败 */
    }
    check('MCP formula.eval 结果 =5', evalVal === 5, `实得 ${evalText}`)
    check('未知工具报 -32601', resps[5].error?.code === -32601)
  }
} else {
  bad.push('请先编译 sheet-cli: cd src-tauri && cargo build --bin sheet-cli')
}

console.log(`\n=== sheet-cli 守卫：${ok.length} 通过 / ${bad.length} 失败 ===`)
for (const b of bad) console.log('  FAIL', b)
if (bad.length) process.exit(1)
