// v0.357 守卫：表格命令注册表 CLI + MCP stdio（对标 GridCraft agent-native）。
// 跑法：npx vite-node scripts/test-sheet-cli.mjs
//
// 结构测试：编出 sheet-cli 二进制，用真实 xlsx 夹具驱动 CLI 子命令与 MCP 协议，
// 断言命令自描述、读写往返、公式求值、循环检测、MCP tools/call 全链路。

import { spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync, existsSync, readFileSync } from 'node:fs'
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
  z.file('[Content_Types].xml', `<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>`)
  z.file('_rels/.rels', `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL}/officeDocument" Target="xl/workbook.xml"/></Relationships>`)
  z.file('xl/workbook.xml', `<?xml version="1.0"?><workbook xmlns="${NS}" xmlns:r="${REL}"><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>`)
  z.file('xl/_rels/workbook.xml.rels', `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`)
  // v0.426：读侧 formulas 走 read_xlsx_styles，缺 xl/styles.xml 会整表不解析（U3 的 <f> 就丢了），
  // 所以手写模板必须带一份最小样式表——makeXlsx 的公式是经 write 命令重写补齐的，这里没有 writer 过手。
  z.file('xl/styles.xml', `<?xml version="1.0"?><styleSheet xmlns="${NS}"><fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf/></cellStyleXfs><cellXfs count="1"><xf/></cellXfs></styleSheet>`)
  const sc = (ref, s) => `<c r="${ref}" t="inlineStr"><is><t>${s}</t></is></c>`
  const nc = (ref, n) => `<c r="${ref}"><v>${n}</v></c>`
  const bc = (ref, b) => `<c r="${ref}" t="b"><v>${b ? 1 : 0}</v></c>`
  const row = (r, inner) => `<row r="${r}">${inner}</row>`
  const cells = [
    row(1, sc('A1', 'Apple') + nc('B1', 10) + sc('C1', 'red') + sc('D1', 'Apple') + sc('E1', 'Banana') + sc('F1', 'Cherry') + nc('G1', 1) + nc('H1', 2) + nc('I1', 10) + nc('J1', 0.25) + sc('K1', 'Name') + sc('L1', 'Score') + sc('M1', 'Group') + sc('O1', 'Group') + sc('Q1', 'Name') + sc('R1', 'Group') + sc('S1', 'Score') + sc('T1', 'Group') + nc('V1', 10) + nc('W1', 20) + nc('AD1', 3) + nc('AE1', 6) + nc('AF1', 6) + nc('AG1', 20) + nc('AH1', 3) + nc('AI1', 2) + nc('AJ1', 6) + nc('AK1', 10) + nc('AL1', 1) + sc('AM1', 'http://contoso.sharepoint.com/Finance/Profit 和遗失 Statement.xlsx')),
    row(2, sc('A2', 'Banana') + nc('B2', 20) + sc('C2', 'yellow') + nc('D2', 10) + nc('E2', 20) + nc('F2', 30) + nc('G2', 2) + nc('H2', 4) + bc('I2', true) + nc('J2', 0.75) + sc('K2', 'Alice') + nc('L2', 10) + sc('M2', 'red') + sc('O2', 'red') + sc('Q2', 'B*') + sc('R2', 'red') + sc('S2', '>=20') + sc('T2', 'green') + nc('U2', 10) + nc('V2', 20) + nc('W2', 20) + nc('AD2', 4) + nc('AE2', 19) + nc('AF2', 7) + nc('AG2', 28) + nc('AH2', 4) + nc('AI2', 3) + nc('AJ2', 5) + nc('AK2', 20) + sc('AL2', '9')),
    row(3, sc('A3', 'Cherry') + nc('B3', 30) + sc('C3', 'red') + sc('D3', 'red') + sc('E3', 'yellow') + sc('F3', 'red') + nc('G3', 2) + nc('H3', 4) + sc('I3', '5') + sc('K3', 'Bob') + nc('L3', 20) + sc('M3', 'blue') + sc('R3', 'blue') + sc('S3', '&lt;=20') + `<c r="U3"><f>1/0</f><v>0</v></c>` + nc('V3', 30) + nc('W3', 20) + nc('AD3', 5) + nc('AE3', 3) + nc('AF3', 9) + nc('AG3', 31) + nc('AH3', 5) + nc('AI3', 9) + nc('AJ3', 11) + nc('AK3', 30) + bc('AL3', true)),
    row(4, nc('G4', 4) + nc('H4', 8) + sc('I4', 'abc') + sc('K4', 'Cara') + nc('L4', 20) + sc('M4', 'red') + nc('U4', 30) + nc('AD4', 8) + nc('AE4', 2) + nc('AF4', 15) + nc('AG4', 38) + nc('AH4', 2) + nc('AI4', 1) + nc('AJ4', 7) + nc('AK4', 40) + nc('AL4', 3)),
    row(5, nc('G5', 8) + nc('H5', 10) + bc('I5', false) + nc('AD5', 9) + nc('AE5', 14) + nc('AF5', 21) + nc('AG5', 40) + nc('AH5', 3) + nc('AI5', 8) + nc('AJ5', 5)),
    row(6, nc('AD6', 1) + nc('AE6', 4) + nc('AH6', 4) + nc('AI6', 7) + nc('AJ6', 4)), row(7, nc('AD7', 2) + nc('AE7', 5) + nc('AH7', 5) + nc('AI7', 5) + nc('AJ7', 4)),
    row(8, nc('AD8', 4) + nc('AE8', 17) + nc('AH8', 6)), row(9, nc('AD9', 5) + nc('AE9', 1) + nc('AH9', 4)),
    row(10, nc('AH10', 7)),
  ].join('')
  z.file('xl/worksheets/sheet1.xml', `<?xml version="1.0"?><worksheet xmlns="${NS}"><sheetData>${cells}</sheetData></worksheet>`)
  const dir = mkdtempSync(join(tmpdir(), 'sheetcli-lookup-'))
  const path = join(dir, 'book.xlsx')
  writeFileSync(path, await z.generateAsync({ type: 'nodebuffer', compression: 'STORE' }))
  return path
}

// v0.427：1904 日期系统夹具——workbook.xml 带 <workbookPr date1904="1"/>。
// A1 = 44620（1904 系 DATE(2026,3,1)）、C1 供写盘往返。
async function make1904Xlsx() {
  const NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'
  const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
  const z = new JSZip()
  z.file('[Content_Types].xml', `<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>`)
  z.file('_rels/.rels', `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL}/officeDocument" Target="xl/workbook.xml"/></Relationships>`)
  z.file('xl/workbook.xml', `<?xml version="1.0"?><workbook xmlns="${NS}" xmlns:r="${REL}"><workbookPr date1904="1"/><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>`)
  z.file('xl/_rels/workbook.xml.rels', `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`)
  z.file('xl/styles.xml', `<?xml version="1.0"?><styleSheet xmlns="${NS}"><fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf/></cellStyleXfs><cellXfs count="1"><xf/></cellXfs></styleSheet>`)
  z.file('xl/worksheets/sheet1.xml', `<?xml version="1.0"?><worksheet xmlns="${NS}"><sheetData><row r="1"><c r="A1"><v>44620</v></c><c r="B1"><v>10</v></c></row></sheetData></worksheet>`)
  const dir = mkdtempSync(join(tmpdir(), 'sheetcli-1904-'))
  const path = join(dir, 'book1904.xlsx')
  writeFileSync(path, await z.generateAsync({ type: 'nodebuffer', compression: 'STORE' }))
  return path
}

// v0.428：条件统计/SUBTOTAL 嵌套/CELL 格式四键夹具。
// A1:A4 = Apple/Banana/Cherry/avocado；D1:D3 = 1/2/3，D4 = SUBTOTAL(9,D1:D3) 公式格（缓存 6）；
// F1 s=1（numFmt 0.00% + 左对齐）、F2 s=2（$#,##0_);[Red]($#,##0) + 右对齐）、F3 s=3（m/d/yy）。
async function makeCriteriaXlsx() {
  const NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'
  const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
  const z = new JSZip()
  z.file('[Content_Types].xml', `<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>`)
  z.file('_rels/.rels', `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL}/officeDocument" Target="xl/workbook.xml"/></Relationships>`)
  z.file('xl/workbook.xml', `<?xml version="1.0"?><workbook xmlns="${NS}" xmlns:r="${REL}"><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>`)
  z.file('xl/_rels/workbook.xml.rels', `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`)
  z.file('xl/styles.xml', `<?xml version="1.0"?><styleSheet xmlns="${NS}"><fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><numFmts count="3"><numFmt numFmtId="164" formatCode="0.00%"/><numFmt numFmtId="165" formatCode="$#,##0_);[Red]($#,##0)"/><numFmt numFmtId="166" formatCode="m/d/yy"/></numFmts><cellStyleXfs count="1"><xf/></cellStyleXfs><cellXfs count="4"><xf/><xf numFmtId="164" applyNumberFormat="1" applyAlignment="1"><alignment horizontal="left"/></xf><xf numFmtId="165" applyNumberFormat="1" applyAlignment="1"><alignment horizontal="right"/></xf><xf numFmtId="166" applyNumberFormat="1"/></cellXfs></styleSheet>`)
  const sc = (ref, s) => `<c r="${ref}" t="inlineStr"><is><t>${s}</t></is></c>`
  const nc = (ref, n, s) => `<c r="${ref}"${s ? ` s="${s}"` : ''}><v>${n}</v></c>`
  const row = (r, inner) => `<row r="${r}">${inner}</row>`
  const cells = [
    row(1, sc('A1', 'Apple') + nc('D1', 1) + nc('F1', 0.25, 1)),
    row(2, sc('A2', 'Banana') + nc('D2', 2) + nc('F2', 1234.5, 2)),
    row(3, sc('A3', 'Cherry') + nc('D3', 3) + nc('F3', 45, 3)),
    row(4, sc('A4', 'avocado') + `<c r="D4"><f>SUBTOTAL(9,D1:D3)</f><v>6</v></c>`),
  ].join('')
  z.file('xl/worksheets/sheet1.xml', `<?xml version="1.0"?><worksheet xmlns="${NS}"><sheetData>${cells}</sheetData></worksheet>`)
  const dir = mkdtempSync(join(tmpdir(), 'sheetcli-criteria-'))
  const path = join(dir, 'bookcriteria.xlsx')
  writeFileSync(path, await z.generateAsync({ type: 'nodebuffer', compression: 'STORE' }))
  return path
}

// v0.431：条件统计日期字符串条件 + 255 字符限制 + 数据库条件夹具。
// A1:A4 = 45657/45658/45659/"notes"（2024-12-31/2025-01-01/2025-01-02/文本），B1:B4 = 10/20/30/40；
// C1:C4 = "2025-01-01"/"2025-01-02"/"hello"/<空>；数据库 A6:B8，条件 D6:E7。
async function makeCriteriaDateXlsx() {
  const NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'
  const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
  const z = new JSZip()
  z.file('[Content_Types].xml', `<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>`)
  z.file('_rels/.rels', `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL}/officeDocument" Target="xl/workbook.xml"/></Relationships>`)
  z.file('xl/workbook.xml', `<?xml version="1.0"?><workbook xmlns="${NS}" xmlns:r="${REL}"><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>`)
  z.file('xl/_rels/workbook.xml.rels', `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`)
  z.file('xl/styles.xml', `<?xml version="1.0"?><styleSheet xmlns="${NS}"><fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf/></cellStyleXfs><cellXfs count="1"><xf/></cellXfs></styleSheet>`)
  const sc = (ref, s) => `<c r="${ref}" t="inlineStr"><is><t>${s}</t></is></c>`
  const nc = (ref, n) => `<c r="${ref}"><v>${n}</v></c>`
  const row = (r, inner) => `<row r="${r}">${inner}</row>`
  const cells = [
    row(1, nc('A1', 45657) + nc('B1', 10) + sc('C1', '2025-01-01')),
    row(2, nc('A2', 45658) + nc('B2', 20) + sc('C2', '2025-01-02')),
    row(3, nc('A3', 45659) + nc('B3', 30) + sc('C3', 'hello')),
    row(4, sc('A4', 'notes') + nc('B4', 40)),
    row(6, sc('A6', 'Date') + sc('B6', 'Amount') + sc('D6', 'Date') + sc('E6', 'Amount')),
    row(7, nc('A7', 45658) + nc('B7', 100) + sc('D7', '>=2025/1/1')),
    row(8, nc('A8', 45659) + nc('B8', 200)),
  ].join('')
  z.file('xl/worksheets/sheet1.xml', `<?xml version="1.0"?><worksheet xmlns="${NS}"><sheetData>${cells}</sheetData></worksheet>`)
  const dir = mkdtempSync(join(tmpdir(), 'sheetcli-criteria-date-'))
  const path = join(dir, 'bookcriteriadate.xlsx')
  writeFileSync(path, await z.generateAsync({ type: 'nodebuffer', compression: 'STORE' }))
  return path
}

// v0.432：逻辑族条件求值夹具。A1=TRUE, A2="ignore", A3=真空白, A4="x", A5=10, A6=FALSE。
async function makeLogicXlsx() {
  const NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'
  const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
  const z = new JSZip()
  z.file('[Content_Types].xml', `<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>`)
  z.file('_rels/.rels', `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL}/officeDocument" Target="xl/workbook.xml"/></Relationships>`)
  z.file('xl/workbook.xml', `<?xml version="1.0"?><workbook xmlns="${NS}" xmlns:r="${REL}"><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>`)
  z.file('xl/_rels/workbook.xml.rels', `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`)
  z.file('xl/styles.xml', `<?xml version="1.0"?><styleSheet xmlns="${NS}"><fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf/></cellStyleXfs><cellXfs count="1"><xf/></cellXfs></styleSheet>`)
  const sc = (ref, s) => `<c r="${ref}" t="inlineStr"><is><t>${s}</t></is></c>`
  const nc = (ref, n) => `<c r="${ref}"><v>${n}</v></c>`
  const bc = (ref, b) => `<c r="${ref}" t="b"><v>${b ? 1 : 0}</v></c>`
  const row = (r, inner) => `<row r="${r}">${inner}</row>`
  const cells = [
    row(1, bc('A1', true) + nc('B1', 0)),
    row(2, sc('A2', 'ignore') + nc('B2', 5)),
    // 第 3 行 A3 真空白
    row(4, sc('A4', 'x')),
    row(5, nc('A5', 10)),
    row(6, bc('A6', false)),
  ].join('')
  z.file('xl/worksheets/sheet1.xml', `<?xml version="1.0"?><worksheet xmlns="${NS}"><sheetData>${cells}</sheetData></worksheet>`)
  const dir = mkdtempSync(join(tmpdir(), 'sheetcli-logic-'))
  const path = join(dir, 'booklogic.xlsx')
  writeFileSync(path, await z.generateAsync({ type: 'nodebuffer', compression: 'STORE' }))
  return path
}

// v0.433：文本族索引/分隔符夹具。A1="-", A2="_", B1="  a\t b  "（含真实 tab）。
async function makeTextIndexXlsx() {
  const NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'
  const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
  const z = new JSZip()
  z.file('[Content_Types].xml', `<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>`)
  z.file('_rels/.rels', `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL}/officeDocument" Target="xl/workbook.xml"/></Relationships>`)
  z.file('xl/workbook.xml', `<?xml version="1.0"?><workbook xmlns="${NS}" xmlns:r="${REL}"><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>`)
  z.file('xl/_rels/workbook.xml.rels', `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`)
  z.file('xl/styles.xml', `<?xml version="1.0"?><styleSheet xmlns="${NS}"><fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf/></cellStyleXfs><cellXfs count="1"><xf/></cellXfs></styleSheet>`)
  const sc = (ref, s) => `<c r="${ref}" t="inlineStr"><is><t>${s}</t></is></c>`
  const row = (r, inner) => `<row r="${r}">${inner}</row>`
  const cells = [
    row(1, sc('A1', '-') + sc('B1', '  a&#9; b  ')),
    row(2, sc('A2', '_')),
  ].join('')
  z.file('xl/worksheets/sheet1.xml', `<?xml version="1.0"?><worksheet xmlns="${NS}"><sheetData>${cells}</sheetData></worksheet>`)
  const dir = mkdtempSync(join(tmpdir(), 'sheetcli-textindex-'))
  const path = join(dir, 'booktextindex.xlsx')
  writeFileSync(path, await z.generateAsync({ type: 'nodebuffer', compression: 'STORE' }))
  return path
}

// v0.429：查找引用族 Excel/GridCraft 语义夹具。
// A1:A5=2/10/10/30/50，B1:B5=a..e；C1:C5 降序 50..10；D1:E3 文本键表；
// F1:F3=0.3/0.30000000000000004/0.4；G1:G5=100..500；H1:J2 横表。
async function makeSearchXlsx() {
  const NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'
  const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
  const z = new JSZip()
  z.file('[Content_Types].xml', `<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>`)
  z.file('_rels/.rels', `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL}/officeDocument" Target="xl/workbook.xml"/></Relationships>`)
  z.file('xl/workbook.xml', `<?xml version="1.0"?><workbook xmlns="${NS}" xmlns:r="${REL}"><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>`)
  z.file('xl/_rels/workbook.xml.rels', `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`)
  z.file('xl/styles.xml', `<?xml version="1.0"?><styleSheet xmlns="${NS}"><fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf/></cellStyleXfs><cellXfs count="1"><xf/></cellXfs></styleSheet>`)
  const sc = (ref, s) => `<c r="${ref}" t="inlineStr"><is><t>${s}</t></is></c>`
  const nc = (ref, n) => `<c r="${ref}"><v>${n}</v></c>`
  const row = (r, inner) => `<row r="${r}">${inner}</row>`
  const cells = [
    row(1, nc('A1', 2) + sc('B1', 'a') + nc('C1', 50) + sc('D1', 'Apple') + nc('E1', 10) + nc('F1', 0.3) + nc('G1', 100) + nc('H1', 2) + sc('I1', 'x') + nc('J1', 30)),
    row(2, nc('A2', 10) + sc('B2', 'b') + nc('C2', 40) + sc('D2', 'Banana') + nc('E2', 20) + nc('F2', 0.30000000000000004) + nc('G2', 200) + sc('H2', 'co') + sc('I2', 'de') + sc('J2', 're')),
    row(3, nc('A3', 10) + sc('B3', 'c') + nc('C3', 30) + sc('D3', 'Cherry') + nc('E3', 30) + nc('F3', 0.4) + nc('G3', 300)),
    row(4, nc('A4', 30) + sc('B4', 'd') + nc('C4', 20) + nc('G4', 400)),
    row(5, nc('A5', 50) + sc('B5', 'e') + nc('C5', 10) + nc('G5', 500)),
  ].join('')
  z.file('xl/worksheets/sheet1.xml', `<?xml version="1.0"?><worksheet xmlns="${NS}"><sheetData>${cells}</sheetData></worksheet>`)
  const dir = mkdtempSync(join(tmpdir(), 'sheetcli-search-'))
  const path = join(dir, 'booksearch.xlsx')
  writeFileSync(path, await z.generateAsync({ type: 'nodebuffer', compression: 'STORE' }))
  return path
}

// v0.430：XLOOKUP/XMATCH 二分与空白格语义夹具。
// A1:A5 升序 10..50 / B1:B5 a..e；C1:C5 降序 50..10；
// E1:E5 = 0 / <真空白> / 10 / "x" / TRUE，F1:F5 = 100..500；
// G1:G5 升序含重复键 10/20/30/30/50；
// H1:H5 Excel 升序 10/20/TRUE/<真空白>/<真空白>，I1:I5 = 100..500；
// J1:J3 = Apple/Banana/Cherry，K1:K3 = 10/20/30。
async function makeXBinaryXlsx() {
  const NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'
  const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
  const z = new JSZip()
  z.file('[Content_Types].xml', `<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>`)
  z.file('_rels/.rels', `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL}/officeDocument" Target="xl/workbook.xml"/></Relationships>`)
  z.file('xl/workbook.xml', `<?xml version="1.0"?><workbook xmlns="${NS}" xmlns:r="${REL}"><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>`)
  z.file('xl/_rels/workbook.xml.rels', `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`)
  z.file('xl/styles.xml', `<?xml version="1.0"?><styleSheet xmlns="${NS}"><fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf/></cellStyleXfs><cellXfs count="1"><xf/></cellXfs></styleSheet>`)
  const sc = (ref, s) => `<c r="${ref}" t="inlineStr"><is><t>${s}</t></is></c>`
  const nc = (ref, n) => `<c r="${ref}"><v>${n}</v></c>`
  const bc = (ref, b) => `<c r="${ref}" t="b"><v>${b ? 1 : 0}</v></c>`
  const row = (r, inner) => `<row r="${r}">${inner}</row>`
  const cells = [
    row(1, nc('A1', 10) + sc('B1', 'a') + nc('C1', 50) + nc('E1', 0) + nc('F1', 100) + nc('G1', 10) + nc('H1', 10) + nc('I1', 100) + sc('J1', 'Apple') + nc('K1', 10)),
    row(2, nc('A2', 20) + sc('B2', 'b') + nc('C2', 40) + nc('F2', 200) + nc('G2', 20) + nc('H2', 20) + nc('I2', 200) + sc('J2', 'Banana') + nc('K2', 20)),
    row(3, nc('A3', 30) + sc('B3', 'c') + nc('C3', 30) + nc('E3', 10) + nc('F3', 300) + nc('G3', 30) + bc('H3', true) + nc('I3', 300) + sc('J3', 'Cherry') + nc('K3', 30)),
    row(4, nc('A4', 40) + sc('B4', 'd') + nc('C4', 20) + sc('E4', 'x') + nc('F4', 400) + nc('G4', 30) + nc('I4', 400)),
    row(5, nc('A5', 50) + sc('B5', 'e') + nc('C5', 10) + bc('E5', true) + nc('F5', 500) + nc('G5', 50) + nc('I5', 500)),
  ].join('')
  z.file('xl/worksheets/sheet1.xml', `<?xml version="1.0"?><worksheet xmlns="${NS}"><sheetData>${cells}</sheetData></worksheet>`)
  const dir = mkdtempSync(join(tmpdir(), 'sheetcli-xbin-'))
  const path = join(dir, 'bookxbin.xlsx')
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
  check('commands 含 51 条命令', cmdList.length >= 51, `实得 ${cmdList.length}`)
  check('commands 含命名区域族', ['name.set', 'name.list', 'name.delete'].every((x) => cmdList.some((c) => c.id === x)))
  check('commands 含冻结窗格族', ['freeze.get', 'freeze.set', 'freeze.clear'].every((x) => cmdList.some((c) => c.id === x)))
  check('commands 含自动筛选族', ['filter.get', 'filter.set', 'filter.clear'].every((x) => cmdList.some((c) => c.id === x)))
  check('commands 含工作簿起点/CSV/单格', ['workbook.create', 'workbook.exportCsv', 'cell.get'].every((x) => cmdList.some((c) => c.id === x)))
  check('commands 含排序/筛选', ['range.sort', 'range.filter'].every((x) => cmdList.some((c) => c.id === x)))
  check('commands 含批量写 range.write', cmdList.some((c) => c.id === 'range.write'))
  check('commands 含区域格式 range.format', cmdList.some((c) => c.id === 'range.format'))
  check('commands 含清扫与替换', ['range.clear', 'range.replace'].every((x) => cmdList.some((c) => c.id === x)))
  check('commands 含区域复制', cmdList.some((c) => c.id === 'range.copy'))
  check('commands 含布局族', ['range.merge', 'range.unmerge', 'rows.set', 'cols.set'].every((x) => cmdList.some((c) => c.id === x)))
  check('commands 含批注与链接族', ['note.set', 'note.list', 'link.set', 'link.list'].every((x) => cmdList.some((c) => c.id === x)))
  check('commands 含数据验证族', ['validation.set', 'validation.list', 'validation.clear'].every((x) => cmdList.some((c) => c.id === x)))
  check('commands 含条件格式族', ['condfmt.add', 'condfmt.list', 'condfmt.clear'].every((x) => cmdList.some((c) => c.id === x)))
  check('commands 含打印设置族', ['print.get', 'print.set', 'print.clear'].every((x) => cmdList.some((c) => c.id === x)))
  check('commands 含工作表结构族', ['sheet.add', 'sheet.rename', 'sheet.delete', 'sheet.duplicate', 'sheet.move'].every((x) => cmdList.some((c) => c.id === x)))
  check('commands 含全表重算 workbook.recalc', cmdList.some((c) => c.id === 'workbook.recalc'))
  check('commands 自描述含 id/label', cmdList.every((c) => c.id && c.label))

  const fns = run(['functions'])
  check('functions 含 SUM', (fns.stdout || '').includes('SUM'))
  const fnList = JSON.parse(fns.stdout || '[]')
  check('functions 扩到 482 枚', fnList.length >= 482, `实得 ${fnList.length}`)
  check('functions 含 FORECAST.ETS 族', ['FORECAST.ETS', 'FORECAST.ETS.CONFINT', 'FORECAST.ETS.SEASONALITY', 'FORECAST.ETS.STAT'].every((x) => fnList.includes(x)))
  check('functions 含引用与随机族 INDIRECT/OFFSET/AREAS/CELL/RAND/RANDBETWEEN', ['INDIRECT', 'OFFSET', 'AREAS', 'CELL', 'RAND', 'RANDBETWEEN'].every((x) => fnList.includes(x)))
  check('functions 含新函数 SUMIF/MID/IFERROR', ['SUMIF', 'MID', 'IFERROR'].every((x) => fnList.includes(x)))
  check('functions 含查找族 VLOOKUP/HLOOKUP/INDEX/MATCH/XLOOKUP', ['VLOOKUP', 'HLOOKUP', 'INDEX', 'MATCH', 'XLOOKUP'].every((x) => fnList.includes(x)))
  check('functions 含日期时间补全 TIME/HOUR/MINUTE/SECOND/TODAY/NOW/WEEKNUM/NETWORKDAYS/WORKDAY/YEARFRAC', ['TIME', 'HOUR', 'MINUTE', 'SECOND', 'TODAY', 'NOW', 'WEEKNUM', 'NETWORKDAYS', 'WORKDAY', 'YEARFRAC'].every((x) => fnList.includes(x)))
  check('functions 含统计二期 RANK/QUARTILE/PERCENTILE/GEOMEAN/HARMEAN/COMBIN/PERMUT/CORREL/SLOPE/INTERCEPT', ['RANK', 'QUARTILE', 'PERCENTILE', 'GEOMEAN', 'HARMEAN', 'COMBIN', 'PERMUT', 'CORREL', 'SLOPE', 'INTERCEPT'].every((x) => fnList.includes(x)))
  check('functions 含统计三期 NORMDIST/NORMSDIST/NORMINV/NORMSINV/BINOMDIST/POISSON/EXPONDIST/FORECAST/RSQ/GAMMALN', ['NORMDIST', 'NORMSDIST', 'NORMINV', 'NORMSINV', 'BINOMDIST', 'POISSON', 'EXPONDIST', 'FORECAST', 'RSQ', 'GAMMALN'].every((x) => fnList.includes(x)))
  check('functions 含数学/三角二期 SIN/COS/TAN/ASIN/ACOS/ATAN/ATAN2/RADIANS/DEGREES/EVEN/ODD/FACT/MROUND/LOG10/SUMPRODUCT', ['SIN', 'COS', 'TAN', 'ASIN', 'ACOS', 'ATAN', 'ATAN2', 'RADIANS', 'DEGREES', 'EVEN', 'ODD', 'FACT', 'MROUND', 'LOG10', 'SUMPRODUCT'].every((x) => fnList.includes(x)))
  check('functions 含条件聚合二期/LOOKUP/统计四期 AVERAGEIFS/MAXIFS/MINIFS/LOOKUP/AVEDEV/DEVSQ/TRIMMEAN/PERCENTRANK/SKEW/KURT', ['AVERAGEIFS', 'MAXIFS', 'MINIFS', 'LOOKUP', 'AVEDEV', 'DEVSQ', 'TRIMMEAN', 'PERCENTRANK', 'SKEW', 'KURT'].every((x) => fnList.includes(x)))
  check('functions 含财务二期 IPMT/PPMT/SLN/SYD/DDB/EFFECT/NOMINAL/CUMIPMT/CUMPRINC/FVSCHEDULE', ['IPMT', 'PPMT', 'SLN', 'SYD', 'DDB', 'EFFECT', 'NOMINAL', 'CUMIPMT', 'CUMPRINC', 'FVSCHEDULE'].every((x) => fnList.includes(x)))
  check('functions 含工程族一期 BIN2DEC/DEC2BIN/HEX2DEC/DEC2HEX/OCT2DEC/DEC2OCT/BIN2HEX/BIN2OCT/HEX2BIN/HEX2OCT/OCT2BIN/OCT2HEX/BITAND/BITOR/BITXOR', ['BIN2DEC', 'DEC2BIN', 'HEX2DEC', 'DEC2HEX', 'OCT2DEC', 'DEC2OCT', 'BIN2HEX', 'BIN2OCT', 'HEX2BIN', 'HEX2OCT', 'OCT2BIN', 'OCT2HEX', 'BITAND', 'BITOR', 'BITXOR'].every((x) => fnList.includes(x)))
  check('functions 含信息地址族 ADDRESS/TYPE/ERROR.TYPE/ISREF/ISNA/ISERR/ISFORMULA/FORMULATEXT/SHEET/SHEETS', ['ADDRESS', 'TYPE', 'ERROR.TYPE', 'ISREF', 'ISNA', 'ISERR', 'ISFORMULA', 'FORMULATEXT', 'SHEET', 'SHEETS'].every((x) => fnList.includes(x)))
  check('functions 含文本族三期 CHAR/CODE/UNICHAR/UNICODE/CLEAN/FIXED/NUMBERVALUE/DOLLAR/VALUETOTEXT/ARRAYTOTEXT', ['CHAR', 'CODE', 'UNICHAR', 'UNICODE', 'CLEAN', 'FIXED', 'NUMBERVALUE', 'DOLLAR', 'VALUETOTEXT', 'ARRAYTOTEXT'].every((x) => fnList.includes(x)))
  check('functions 含数学族三期 SINH/COSH/TANH/ASINH/ACOSH/ATANH/SUMX2MY2/SUMX2PY2/SUMXMY2/MULTINOMIAL', ['SINH', 'COSH', 'TANH', 'ASINH', 'ACOSH', 'ATANH', 'SUMX2MY2', 'SUMX2PY2', 'SUMXMY2', 'MULTINOMIAL'].every((x) => fnList.includes(x)))
  check('functions 含工程族二期 BASE/DECIMAL/BITLSHIFT/BITRSHIFT/DELTA/GESTEP/ERF/ERFC + SQRTPI/FACTDOUBLE', ['BASE', 'DECIMAL', 'BITLSHIFT', 'BITRSHIFT', 'DELTA', 'GESTEP', 'ERF', 'ERFC', 'SQRTPI', 'FACTDOUBLE'].every((x) => fnList.includes(x)))
  check('functions 含方向43 TEXT/VALUE/PROPER/TEXTBEFORE/TEXTAFTER/COUNTA/COUNTBLANK/ROMAN/ARABIC/SERIESSUM', ['TEXT', 'VALUE', 'PROPER', 'TEXTBEFORE', 'TEXTAFTER', 'COUNTA', 'COUNTBLANK', 'ROMAN', 'ARABIC', 'SERIESSUM'].every((x) => fnList.includes(x)))
  check('functions 含方向44 COT/COTH/SEC/SECH/CSC/CSCH/ACOT/ACOTH/CEILING.MATH/FLOOR.MATH', ['COT', 'COTH', 'SEC', 'SECH', 'CSC', 'CSCH', 'ACOT', 'ACOTH', 'CEILING.MATH', 'FLOOR.MATH'].every((x) => fnList.includes(x)))
  check('functions 含方向45 复数族 COMPLEX/IMAGINARY/IMREAL/IMABS/IMARGUMENT/IMCONJUGATE/IMSUM/IMSUB/IMPRODUCT/IMDIV', ['COMPLEX', 'IMAGINARY', 'IMREAL', 'IMABS', 'IMARGUMENT', 'IMCONJUGATE', 'IMSUM', 'IMSUB', 'IMPRODUCT', 'IMDIV'].every((x) => fnList.includes(x)))
  check('functions 含方向47 复数收尾+取整新版+GAMMA', ['IMTAN', 'IMCOT', 'IMSEC', 'IMCSC', 'IMSECH', 'IMCSCH', 'ISO.CEILING', 'CEILING.PRECISE', 'FLOOR.PRECISE', 'GAMMA'].every((x) => fnList.includes(x)))
  check('functions 含方向48 贝塞尔/误差/正态/威布尔', ['BESSELI', 'BESSELJ', 'BESSELK', 'BESSELY', 'ERF.PRECISE', 'ERFC.PRECISE', 'GAUSS', 'PHI', 'WEIBULL', 'WEIBULL.DIST'].every((x) => fnList.includes(x)))
  check('functions 含方向51 新版命名分布族', ['GAMMA.DIST', 'GAMMA.INV', 'BETA.DIST', 'BETA.INV', 'CHISQ.DIST', 'CHISQ.DIST.RT', 'CHISQ.INV', 'CHISQ.INV.RT', 'T.DIST', 'T.DIST.RT'].every((x) => fnList.includes(x)))
  check('functions 含方向52 F/t 逆分布与离散分布', ['F.DIST', 'F.DIST.RT', 'F.INV', 'F.INV.RT', 'T.INV', 'T.INV.2T', 'POISSON.DIST', 'BINOM.DIST', 'EXPON.DIST', 'NORM.S.DIST'].every((x) => fnList.includes(x)))
  check('functions 含方向53 别名/区间/置信半宽', ['NORM.S.INV', 'LOGNORM.INV', 'LOGNORM.DIST', 'HYPGEOM.DIST', 'NEGBINOM.DIST', 'POISSON.DIST.RANGE', 'BINOM.DIST.RANGE', 'CONFIDENCE.NORM', 'CONFIDENCE.T', 'T.DIST.2T'].every((x) => fnList.includes(x)))
  check('functions 含方向54 二项逆/标准化/协方差', ['NORM.DIST', 'NORM.INV', 'BINOM.INV', 'CRITBINOM', 'STANDARDIZE', 'FISHER', 'FISHERINV', 'COVARIANCE.P', 'COVARIANCE.S', 'FORECAST.LINEAR'].every((x) => fnList.includes(x)))
  check('functions 含方向55 分位数与排名新名', ['STDEV.S', 'STDEV.P', 'VAR.S', 'VAR.P', 'PERCENTILE.INC', 'PERCENTILE.EXC', 'QUARTILE.INC', 'QUARTILE.EXC', 'RANK.EQ', 'RANK.AVG'].every((x) => fnList.includes(x)))
  check('functions 含方向56 折旧与债券族', ['DB', 'VDB', 'INTRATE', 'DISC', 'RECEIVED', 'PRICEDISC', 'TBILLYIELD', 'TBILLPRICE', 'TBILLEQ', 'RRI'].every((x) => fnList.includes(x)))
  check('functions 含方向57 付息日历/应计利息', ['COUPDAYBS', 'COUPDAYS', 'COUPDAYSNC', 'COUPNUM', 'COUPPCD', 'COUPNCD', 'ACCRINT', 'ACCRINTM', 'ISPMT', 'PDURATION'].every((x) => fnList.includes(x)))
  check('functions 含方向58 固定收益证券', ['PRICE', 'YIELD', 'DURATION', 'MDURATION', 'YIELDMAT', 'YIELDDISC', 'ODDFPRICE', 'ODDFYIELD', 'DOLLARDE', 'DOLLARFR'].every((x) => fnList.includes(x)))
  check('functions 含方向59 统计兼容族', ['MODE.SNGL', 'PERCENTRANK.INC', 'PERCENTRANK.EXC', 'AVERAGEA', 'MAXA', 'MINA', 'PROB', 'COVAR', 'PEARSON', 'ISNONTEXT'].every((x) => fnList.includes(x)))
  check('functions 含方向60 数据库/聚合/ISO周', ['DGET', 'DSUM', 'DAVERAGE', 'DCOUNT', 'DCOUNTA', 'DMAX', 'DMIN', 'SUBTOTAL', 'AGGREGATE', 'ISOWEEKNUM'].every((x) => fnList.includes(x)))
  check('functions 含方向61 统计推断/兼容/XMATCH', ['STDEVA', 'STDEVPA', 'VARA', 'VARPA', 'Z.TEST', 'T.TEST', 'F.TEST', 'CHISQ.TEST', 'XMATCH', 'WEIBULL.INV'].every((x) => fnList.includes(x)))
  check('functions 含方向62 现代标量', ['PERCENTOF', 'SINPI', 'COSPI', 'TANPI', 'COMBINA', 'PERMUTATIONA', 'STEYX', 'SKEW.P', 'KURT.P', 'ENCODEURL'].every((x) => fnList.includes(x)))
  check('functions 含方向63 数据库收尾与统计兼容旧名', ['DPRODUCT', 'DSTDEV', 'DSTDEVP', 'DVAR', 'DVARP', 'BETAINV', 'CHITEST', 'FTEST', 'TTEST', 'ZTEST'].every((x) => fnList.includes(x)))
  check('functions 含方向64 兼容收尾', ['CONCATENATE', 'TRUE', 'FALSE', 'TINV', 'FINV', 'GAMMALN.PRECISE', 'PRICEMAT', 'AMORLINC', 'AMORDEGRC', 'CONVERT'].every((x) => fnList.includes(x)))
  check('functions 含方向65 字节文本与 ODDL', ['LENB', 'LEFTB', 'RIGHTB', 'MIDB', 'REPLACEB', 'FINDB', 'SEARCHB', 'ECMA.CEILING', 'ODDLPRICE', 'ODDLYIELD'].every((x) => fnList.includes(x)))
  check('functions 含方向66 本地化与正则', ['ASC', 'JIS', 'DBCS', 'BAHTTEXT', 'PHONETIC', 'USDOLLAR', 'EUROCONVERT', 'REGEXTEST', 'REGEXEXTRACT', 'REGEXREPLACE'].every((x) => fnList.includes(x)))
  check('functions 含方向67 信息矩阵Web与Cube', ['INFO', 'HYPERLINK', 'MDETERM', 'FILTERXML', 'WEBSERVICE', 'CUBEKPIMEMBER', 'CUBEMEMBER', 'CUBEMEMBERPROPERTY', 'CUBERANKEDMEMBER', 'CUBESET', 'CUBESETCOUNT', 'CUBEVALUE'].every((x) => fnList.includes(x)))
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
  check('VLOOKUP 精确找不到报 #N/A', evalLookup('=VLOOKUP("Durian",A1:C3,2,FALSE)').val?.error === '#N/A')
  check('VLOOKUP 省略第4参默认近似 =30', evalLookup('=VLOOKUP("Durian",A1:C3,2)').val === 30)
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
  // --- v0.391 数学/三角二期 ---
  check('SIN(PI()/2) =1', closeM(evalLf('=SIN(PI()/2)'), 1))
  check('COS(PI()) =-1', closeM(evalLf('=COS(PI())'), -1))
  check('TAN(PI()/4) =1', closeM(evalLf('=TAN(PI()/4)'), 1))
  check('ASIN(1) =π/2', closeM(evalLf('=ASIN(1)'), Math.PI / 2))
  check('ATAN2(1,1) =π/4（Excel 参数序 x,y）', closeM(evalLf('=ATAN2(1,1)'), Math.PI / 4))
  check('ASIN(2) 报 #NUM!', evalLf('=ASIN(2)')?.error === '#NUM!')
  check('ATAN2(0,0) 报 #DIV/0!', evalLf('=ATAN2(0,0)')?.error === '#DIV/0!')
  check('RADIANS(180) =π', closeM(evalLf('=RADIANS(180)'), Math.PI))
  check('DEGREES(PI()) =180', closeM(evalLf('=DEGREES(PI())'), 180))
  check('EVEN(1.5) =2', evalLf('=EVEN(1.5)') === 2)
  check('EVEN(-1) =-2', evalLf('=EVEN(-1)') === -2)
  check('ODD(1.5) =3', evalLf('=ODD(1.5)') === 3)
  check('ODD(0) =1', evalLf('=ODD(0)') === 1)
  check('FACT(5) =120', evalLf('=FACT(5)') === 120)
  check('FACT(-1) 报 #NUM!', evalLf('=FACT(-1)')?.error === '#NUM!')
  check('MROUND(10,3) =9', evalLf('=MROUND(10,3)') === 9)
  check('MROUND(1,-2) 报 #NUM!', evalLf('=MROUND(1,-2)')?.error === '#NUM!')
  check('LOG10(1000) =3（分词器修 LOG10( 旧坑）', closeM(evalLf('=LOG10(1000)'), 3))
  check('SUMPRODUCT(B1:B3,B1:B3) =1400', closeM(evalLf('=SUMPRODUCT(B1:B3,B1:B3)'), 1400))
  check('SUMPRODUCT 长度不等报 #VALUE!', evalLf('=SUMPRODUCT(B1:B3,B1:B2)')?.error === '#VALUE!')
  // --- v0.393 条件聚合二期 + LOOKUP + 统计四期 ---
  check('AVERAGEIFS B 按 A=Cherry =30', closeM(evalLf('=AVERAGEIFS(B1:B3,A1:A3,"Cherry")'), 30))
  check('AVERAGEIFS 无命中报 #DIV/0!', evalLf('=AVERAGEIFS(B1:B3,A1:A3,"Peach")')?.error === '#DIV/0!')
  check('MAXIFS A<>Cherry =20', closeM(evalLf('=MAXIFS(B1:B3,A1:A3,"<>Cherry")'), 20))
  check('MINIFS A<>Cherry =10', closeM(evalLf('=MINIFS(B1:B3,A1:A3,"<>Cherry")'), 10))
  check('MINIFS 无命中 =0', closeM(evalLf('=MINIFS(B1:B3,A1:A3,"Peach")'), 0))
  check('LOOKUP(25,B1:B3) =20', closeM(evalLf('=LOOKUP(25,B1:B3)'), 20))
  check('LOOKUP 越界报 #N/A', evalLf('=LOOKUP(5,B1:B3)')?.error === '#N/A')
  check('AVEDEV(1,2,3,4) =1', closeM(evalLf('=AVEDEV(1,2,3,4)'), 1))
  check('DEVSQ(1,2,3,4) =5', closeM(evalLf('=DEVSQ(1,2,3,4)'), 5))
  check('SKEW(1,2,3,4,5) =0', closeM(evalLf('=SKEW(1,2,3,4,5)'), 0))
  check('KURT(1,2,3,4,5) =-1.2', closeM(evalLf('=KURT(1,2,3,4,5)'), -1.2))
  check('KURT n<4 报 #DIV/0!', evalLf('=KURT(1,2,3)')?.error === '#DIV/0!')
  const fixture17 = await makeXlsx()
  run(['write', fixture17, 'Sheet1', 'A1:A10', JSON.stringify([[1], [2], [3], [4], [5], [6], [7], [8], [9], [10]])])
  const eval17 = (f) => JSON.parse(run(['eval', fixture17, 'Sheet1', f]).stdout || '{}').result
  check('TRIMMEAN(A1:A10,0.2) =5.5', closeM(eval17('=TRIMMEAN(A1:A10,0.2)'), 5.5))
  check('PERCENTRANK(A1:A10,3) =0.222', closeM(eval17('=PERCENTRANK(A1:A10,3)'), 0.222))
  check('PERCENTRANK 越界报 #N/A', eval17('=PERCENTRANK(A1:A10,0)')?.error === '#N/A')
  // --- v0.394 财务族二期 ---
  check('IPMT(0.1/12,1,36,8000) =-66.6667', closeM(evalLf('=IPMT(0.1/12,1,36,8000)'), -66.6666666667))
  check('IPMT+PPMT 同分期等于 PMT', closeM(evalLf('=IPMT(0.1/12,1,36,8000)+PPMT(0.1/12,1,36,8000)'), evalLf('=PMT(0.1/12,36,8000)')))
  check('SLN(30000,7500,10) =2250', evalLf('=SLN(30000,7500,10)') === 2250)
  check('SYD(30000,7500,10,1) =4090.909', closeM(evalLf('=SYD(30000,7500,10,1)'), 4090.909090909091))
  check('DDB(2400,300,10,1) =480', evalLf('=DDB(2400,300,10,1)') === 480)
  check('DDB(2400,300,10,10) =22.1225', closeM(evalLf('=DDB(2400,300,10,10)'), 22.1225472))
  check('EFFECT(0.0525,4) ≈0.053543', closeM(evalLf('=EFFECT(0.0525,4)'), 0.053543))
  check('NOMINAL(EFFECT(0.05,4),4) ≈0.05', closeM(evalLf('=NOMINAL(EFFECT(0.05,4),4)'), 0.05))
  let cumIp = 0
  let cumPp = 0
  for (let p = 1; p <= 12; p++) {
    cumIp += evalLf(`=IPMT(0.09/12,${p},360,125000)`)
    cumPp += evalLf(`=PPMT(0.09/12,${p},360,125000)`)
  }
  check('CUMIPMT(1..12) 与逐期 IPMT 同和', closeM(evalLf('=CUMIPMT(0.09/12,360,125000,1,12,0)'), cumIp))
  check('CUMPRINC(1..12) 与逐期 PPMT 同和', closeM(evalLf('=CUMPRINC(0.09/12,360,125000,1,12,0)'), cumPp))
  check('CUMIPMT rate=0 报 #NUM!', evalLf('=CUMIPMT(0,360,125000,1,12,0)')?.error === '#NUM!')
  check('FVSCHEDULE(1,A1:A3) =24（fixture17 的 1..3）', closeM(eval17('=FVSCHEDULE(1,A1:A3)'), 24))

  // --- v0.395 工程族一期：进制转换 + 位运算 ---
  check('BIN2DEC("1100100") =100', evalLf('=BIN2DEC("1100100")') === 100)
  check('BIN2DEC 10 位补码 -1', evalLf('=BIN2DEC("1111111111")') === -1)
  check('BIN2DEC 负边界 -512', evalLf('=BIN2DEC("1000000000")') === -512)
  check('BIN2DEC 非法字符报 #NUM!', evalLf('=BIN2DEC("2")')?.error === '#NUM!')
  check('DEC2BIN(9) =1001', evalLf('=DEC2BIN(9)') === '1001')
  check('DEC2BIN(9,6) 补零 =001001', evalLf('=DEC2BIN(9,6)') === '001001')
  check('DEC2BIN(-100) 补码 =1110011100', evalLf('=DEC2BIN(-100)') === '1110011100')
  check('DEC2BIN(512) 越界 #NUM!', evalLf('=DEC2BIN(512)')?.error === '#NUM!')
  check('HEX2DEC("FF") =255', evalLf('=HEX2DEC("FF")') === 255)
  check('HEX2DEC 40 位补码 -1', evalLf('=HEX2DEC("FFFFFFFFFF")') === -1)
  check('DEC2HEX(100,4) =0064', evalLf('=DEC2HEX(100,4)') === '0064')
  check('DEC2HEX(-54) =FFFFFFFFCA', evalLf('=DEC2HEX(-54)') === 'FFFFFFFFCA')
  check('OCT2DEC("54") =44', evalLf('=OCT2DEC("54")') === 44)
  check('OCT2DEC 30 位补码 -1', evalLf('=OCT2DEC("7777777777")') === -1)
  check('DEC2OCT(-100) =7777777634', evalLf('=DEC2OCT(-100)') === '7777777634')
  check('BIN2HEX("11111011",4) =00FB', evalLf('=BIN2HEX("11111011",4)') === '00FB')
  check('BIN2OCT("1001") =11', evalLf('=BIN2OCT("1001")') === '11')
  check('HEX2BIN("F",8) =00001111', evalLf('=HEX2BIN("F",8)') === '00001111')
  check('HEX2BIN("FFFFF") 超范围 #NUM!', evalLf('=HEX2BIN("FFFFF")')?.error === '#NUM!')
  check('HEX2OCT("F",3) =017', evalLf('=HEX2OCT("F",3)') === '017')
  check('OCT2BIN("3") =11', evalLf('=OCT2BIN("3")') === '11')
  check('OCT2HEX("100") =40', evalLf('=OCT2HEX("100")') === '40')
  check('OCT2HEX("7777777777") =FFFFFFFFFF', evalLf('=OCT2HEX("7777777777")') === 'FFFFFFFFFF')
  check('BITAND(13,25) =9', evalLf('=BITAND(13,25)') === 9)
  check('BITOR(23,10) =31', evalLf('=BITOR(23,10)') === 31)
  check('BITXOR(5,3) =6', evalLf('=BITXOR(5,3)') === 6)
  check('BITAND 负数 #NUM!', evalLf('=BITAND(-1,1)')?.error === '#NUM!')
  check('BITAND 超 2^48-1 #NUM!', evalLf('=BITAND(281474976710656,1)')?.error === '#NUM!')
  check('BITAND 缺参 #VALUE!', evalLf('=BITAND(1)')?.error === '#VALUE!')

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

  // --- v0.376 区域格式 range.format + range.read styles ---
  const fixture4 = await makeXlsx()
  const styleArg = JSON.stringify({
    bold: true,
    italic: true,
    fontSize: 14,
    fontColor: '#FF0000',
    fillColor: '#abc',
    numberFormat: '0.00',
    horizontalAlign: 'center',
    verticalAlign: 'middle',
    wrapText: true,
    border: { style: 'thin', color: '#0000FF' },
  })
  const fmt = run(['format', fixture4, 'Sheet1', 'A1:B2', styleArg])
  check('format 退出 0', fmt.status === 0, fmt.stderr?.slice(0, 160))
  const fmtObj = JSON.parse(fmt.stdout || '{}')
  check('format 覆盖 4 格', fmtObj.cells === 4)
  check('format 覆盖 A1:B2', fmtObj.covered === 'A1:B2')
  check('format 回 10 个字段', Array.isArray(fmtObj.fields) && fmtObj.fields.length === 10, `实得 ${fmtObj.fields}`)
  const fmtRead = JSON.parse(run(['read', fixture4, 'Sheet1', 'A1:B2', 'styles']).stdout || '{}')
  const s11 = fmtRead.styles?.[0]?.[0] ?? {}
  check('styles A1 粗体', s11.bl === true)
  check('styles A1 斜体', s11.it === true)
  check('styles A1 字号 14', s11.fs === 14)
  check('styles A1 字色小写', s11.cl === '#ff0000')
  check('styles A1 底色展开 #abc', s11.bg === '#aabbcc')
  check('styles A1 数字格式', s11.nf === '0.00')
  check('styles A1 水平居中', s11.ho === 'center')
  check('styles A1 垂直居中', s11.vo === 'middle')
  check('styles A1 自动换行', s11.wb === true)
  check('styles A1 四边细线', ['t', 'r', 'b', 'l'].every((k) => s11.bd?.[k]?.s === 'thin'))
  check('styles A1 边框色', s11.bd?.t?.c === '#0000ff')
  check('styles 空格 B2 也带格式', fmtRead.styles?.[1]?.[1]?.bl === true)
  // 存盘后重开：样式要还在（format 子命令写后即 save）
  const reopenRead = JSON.parse(run(['read', fixture4, 'Sheet1', 'A1:B2', 'styles']).stdout || '{}')
  check('重开后 A1 粗体仍在', reopenRead.styles?.[0]?.[0]?.bl === true)
  check('重开后 A1 底色仍在', reopenRead.styles?.[0]?.[0]?.bg === '#aabbcc')
  check('重开后 A1 数字格式仍在', reopenRead.styles?.[0]?.[0]?.nf === '0.00')
  check('重开后 A1 边框仍在', reopenRead.styles?.[0]?.[0]?.bd?.t?.s === 'thin')
  // 格式落到原本空着的 B2：样式要留，但值不能被写成空串（读回仍按空格 = 0）
  const blankVal = JSON.parse(run(['read', fixture4, 'Sheet1', 'B2']).stdout || '{}').values?.[0]?.[0]
  check('格式化空格读回仍是空（0）', blankVal === 0, `实得 ${JSON.stringify(blankVal)}`)
  // 显式 null 只清说到的字段
  const clear = run(['format', fixture4, 'Sheet1', 'A1', JSON.stringify({ bold: null, border: null })])
  check('format 清除退出 0', clear.status === 0, clear.stderr?.slice(0, 160))
  const cleared = JSON.parse(run(['read', fixture4, 'Sheet1', 'A1', 'styles']).stdout || '{}')
  const c11 = cleared.styles?.[0]?.[0] ?? {}
  check('清除后无粗体', c11.bl === undefined)
  check('清除后无边框', c11.bd === undefined)
  check('清除后字号留着', c11.fs === 14)
  check('清除后底色留着', c11.bg === '#aabbcc')
  // 非法字段要报错而不是悄悄吞掉
  const badFmt = run(['format', fixture4, 'Sheet1', 'A1', JSON.stringify({ horizontalAlign: 'middle' })])
  check('非法对齐报错（status≠0）', badFmt.status !== 0)
  const emptyFmt = run(['format', fixture4, 'Sheet1', 'A1', JSON.stringify({})])
  check('空格式报错（status≠0）', emptyFmt.status !== 0)

  // --- v0.378 区域清扫与查找替换 ---
  const fixture6 = await makeXlsx()
  run(['format', fixture6, 'Sheet1', 'A1', JSON.stringify({ fillColor: '#abc', bold: true })])
  const clr1 = run(['clear', fixture6, 'Sheet1', 'A1', 'contents'])
  check('clear contents 退出 0', clr1.status === 0, clr1.stderr?.slice(0, 160))
  check('clear contents 回 1 格', JSON.parse(clr1.stdout || '{}').cells === 1)
  check('clear contents 清掉值', JSON.parse(run(['read', fixture6, 'Sheet1', 'A1']).stdout || '{}').values?.[0]?.[0] === 0)
  check('clear contents 留下样式', JSON.parse(run(['read', fixture6, 'Sheet1', 'A1', 'styles']).stdout || '{}').styles?.[0]?.[0]?.bg === '#aabbcc')
  const clr2 = run(['clear', fixture6, 'Sheet1', 'A1', 'formats'])
  check('clear formats 清掉样式', JSON.parse(run(['read', fixture6, 'Sheet1', 'A1', 'styles']).stdout || '{}').styles?.[0]?.[0] === null)
  check('clear 非法 what 报错', run(['clear', fixture6, 'Sheet1', 'A1', 'colors']).status !== 0)
  // 替换
  run(['write', fixture6, 'Sheet1', 'A1:B2', JSON.stringify([['Apple', 'apple pie'], ['APPLE', '=A1']])])
  const rep1 = run(['replace', fixture6, 'Sheet1', 'A1:B2', 'apple', 'Pear'])
  check('replace 退出 0', rep1.status === 0, rep1.stderr?.slice(0, 160))
  check('replace 默认不区分大小写、命中 3 处', JSON.parse(rep1.stdout || '{}').replacements === 3)
  const vals6 = JSON.parse(run(['read', fixture6, 'Sheet1', 'A1:B2']).stdout || '{}').values
  check('replace 改写 A1', vals6?.[0]?.[0] === 'Pear')
  check('replace 改写半截 A2', vals6?.[0]?.[1] === 'Pear pie')
  check('replace 改写全大写 A3', vals6?.[1]?.[0] === 'Pear')
  const rep2 = run(['replace', fixture6, 'Sheet1', 'A1:B2', 'pear pie', 'Tart', '0', '1'])
  check('replace wholeCell 只命中整格', JSON.parse(rep2.stdout || '{}').replacements === 1)
  const rep3 = run(['replace', fixture6, 'Sheet1', 'A1:B1', 'Pear', 'Plum', '1'])
  check('replace matchCase 只命中原样', JSON.parse(rep3.stdout || '{}').replacements === 1)
  const rep4 = run(['replace', fixture6, 'Sheet1', 'B2', 'A1', 'B1', '0', '0', '1'])
  check('replace 可改公式', JSON.parse(rep4.stdout || '{}').replacements === 1)
  check('replace 空 find 报错', run(['replace', fixture6, 'Sheet1', 'A1', '', 'x']).status !== 0)

  // --- v0.388 区域复制 ---
  const fixture15 = await makeXlsx()
  run(['write', fixture15, 'Sheet1', 'A1:B2', JSON.stringify([['甲', 90], ['乙', '=A1']])])
  run(['format', fixture15, 'Sheet1', 'A1:B1', JSON.stringify({ bold: true })])
  run(['note', fixture15, 'Sheet1', 'A1', '源批注'])
  run(['link', fixture15, 'Sheet1', 'B1', 'https://example.com'])
  run(['merge', fixture15, 'Sheet1', 'A1:B1'])
  run(['addsheet', fixture15, 'Data'])
  const rc1 = run(['rangecopy', fixture15, 'Sheet1', 'A1:B2', 'Data', 'D4'])
  check('rangecopy 退出 0', rc1.status === 0, rc1.stderr?.slice(0, 160))
  const rc1j = JSON.parse(rc1.stdout || '{}')
  check('rangecopy all 回目标区', rc1j.covered === 'D4:E5' && rc1j.cells === 4 && rc1j.notes === 1 && rc1j.links === 1 && rc1j.merges === 1)
  const d4 = JSON.parse(run(['cell', fixture15, 'Data', 'D4']).stdout || '{}')
  check('跨表复制值/样式/批注', d4.value === '甲' && d4.style?.bl === true && d4.note?.text === '源批注')
  const e4 = JSON.parse(run(['cell', fixture15, 'Data', 'E4']).stdout || '{}')
  check('跨表复制链接', e4.link?.url === 'https://example.com')
  const e5 = JSON.parse(run(['cell', fixture15, 'Data', 'E5']).stdout || '{}')
  check('跨表复制公式原样', e5.formula === '=A1')
  run(['format', fixture15, 'Data', 'G4', JSON.stringify({ italic: true })])
  const rc2 = run(['rangecopy', fixture15, 'Sheet1', 'A1:B2', 'Data', 'G4', 'values'])
  check('rangecopy values 退出 0', rc2.status === 0, rc2.stderr?.slice(0, 160))
  check('values 只搬值/公式', JSON.parse(rc2.stdout || '{}').notes === 0 && JSON.parse(rc2.stdout || '{}').merges === 0)
  const g4 = JSON.parse(run(['cell', fixture15, 'Data', 'G4']).stdout || '{}')
  check('values 留下目标样式', g4.value === '甲' && g4.style?.it === true && !g4.note)
  run(['set', fixture15, 'Data', 'J4', '保留'])
  const rc3 = run(['rangecopy', fixture15, 'Sheet1', 'A1:B2', 'Data', 'J4', 'formats'])
  check('rangecopy formats 退出 0', rc3.status === 0, rc3.stderr?.slice(0, 160))
  const j4 = JSON.parse(run(['cell', fixture15, 'Data', 'J4']).stdout || '{}')
  check('formats 留下目标值', j4.value === '保留' && j4.style?.bl === true)
  const rc4 = run(['rangecopy', fixture15, 'Sheet1', 'A1:B2', 'Sheet1', 'B2', 'values'])
  check('同表重叠复制退出 0', rc4.status === 0, rc4.stderr?.slice(0, 160))
  check('同表重叠复制不扫掉源', JSON.parse(run(['cell', fixture15, 'Sheet1', 'B2']).stdout || '{}').value === '甲')
  run(['merge', fixture15, 'Sheet1', 'A3:B3'])
  const rc5 = JSON.parse(run(['rangecopy', fixture15, 'Sheet1', 'A3', 'Data', 'M4']).stdout || '{}')
  check('半截合并区不复制', rc5.merges === 0 && rc5.skippedMerges === 1)
  run(['merge', fixture15, 'Data', 'P5:Q5'])
  const rc6 = run(['rangecopy', fixture15, 'Sheet1', 'A1:B2', 'Data', 'P4'])
  check('复制先摘目标旧合并', rc6.status === 0)
  check('目标旧合并已摘', run(['merge', fixture15, 'Data', 'P5:Q5']).status === 0)
  check('rangecopy 非法 what 报错', run(['rangecopy', fixture15, 'Sheet1', 'A1', 'Data', 'B2', 'wat']).status !== 0)
  check('rangecopy 缺目标报错', run(['rangecopy', fixture15, 'Sheet1', 'A1']).status !== 0)
  check('rangecopy 目标越界报错', run(['rangecopy', fixture15, 'Sheet1', 'A1', 'Data', 'A1048577']).status !== 0)
  check('rangecopy 源越界报错', run(['rangecopy', fixture15, 'Sheet1', 'A1048577:B1048577', 'Data', 'C1']).status !== 0)
  check('rangecopy 未知目标表报错', run(['rangecopy', fixture15, 'Sheet1', 'A1', 'NoSuch', 'B2']).status !== 0)

  // --- v0.392 range.copy adjust：按 Excel 剪贴板语义平移公式相对引用 ---
  const fixture16 = await makeXlsx()
  run(['write', fixture16, 'Sheet1', 'A1:E1', JSON.stringify([[10, '=A1*2', '=$A$1+$A1+A$1', '="A1"&A1', '=A1+1']])])
  const adj = run(['rangecopy', fixture16, 'Sheet1', 'B1:E1', 'Sheet1', 'B3', 'all', 'adjust'])
  check('rangecopy adjust 退出 0', adj.status === 0, adj.stderr?.slice(0, 160))
  const adjj = JSON.parse(adj.stdout || '{}')
  check('adjust 回 adjust=true 与 formulasShifted=4', adjj.adjust === true && adjj.formulasShifted === 4)
  const fa = (cell) => JSON.parse(run(['cell', fixture16, 'Sheet1', cell]).stdout || '{}').formula
  check('adjust 相对引用平移 =A3*2', fa('B3') === '=A3*2')
  check('adjust $ 锁定 =$A$1+$A3+A$1', fa('C3') === '=$A$1+$A3+A$1')
  check('adjust 字符串字面量不动 ="A1"&A3', fa('D3') === '="A1"&A3')
  check('adjust 普通公式 =A3+1', fa('E3') === '=A3+1')
  const adj3 = JSON.parse(run(['rangecopy', fixture16, 'Sheet1', 'B1', 'Sheet1', 'F1', 'values']).stdout || '{}')
  check('无 adjust 默认原样搬', adj3.adjust === false && adj3.formulasShifted === 0 && fa('F1') === '=A1*2')
  const adj2 = run(['rangecopy', fixture16, 'Sheet1', 'C1', 'Sheet1', 'B1', 'values', 'adjust'])
  check('adjust 越界写 #REF!', adj2.status === 0 && fa('B1') === '=$A$1+$A1+#REF!')
  const refErr = JSON.parse(run(['eval', fixture16, 'Sheet1', '=#REF!']).stdout || '{}')
  check('错误字面量 #REF! 可求值', refErr.result?.error === '#REF!')

  // --- v0.396 信息/地址族二期 ---
  const eval16 = (f) => JSON.parse(run(['eval', fixture16, 'Sheet1', f]).stdout || '{}').result
  check('ADDRESS(2,3) =$C$2', eval16('=ADDRESS(2,3)') === '$C$2')
  check('ADDRESS(2,3,2) =C$2', eval16('=ADDRESS(2,3,2)') === 'C$2')
  check('ADDRESS(2,3,1,FALSE) =R2C3', eval16('=ADDRESS(2,3,1,FALSE)') === 'R2C3')
  check('ADDRESS 带表名 =Sheet1!$C$2', eval16('=ADDRESS(2,3,1,TRUE,"Sheet1")') === 'Sheet1!$C$2')
  check('ADDRESS(0,1) 报 #VALUE!', eval16('=ADDRESS(0,1)')?.error === '#VALUE!')
  check('TYPE(1) =1', eval16('=TYPE(1)') === 1)
  check('TYPE("a") =2', eval16('=TYPE("a")') === 2)
  check('TYPE(TRUE) =4', eval16('=TYPE(TRUE)') === 4)
  check('TYPE(#DIV/0!) =16', eval16('=TYPE(#DIV/0!)') === 16)
  check('ERROR.TYPE(#DIV/0!) =2', eval16('=ERROR.TYPE(#DIV/0!)') === 2)
  check('ERROR.TYPE(#N/A) =7', eval16('=ERROR.TYPE(#N/A)') === 7)
  check('ERROR.TYPE 非错误 #N/A', eval16('=ERROR.TYPE(1)')?.error === '#N/A')
  check('ISREF(A1) =true', eval16('=ISREF(A1)') === true)
  check('ISREF(1) =false', eval16('=ISREF(1)') === false)
  check('ISNA(#N/A) =true', eval16('=ISNA(#N/A)') === true)
  check('ISNA(1) =false', eval16('=ISNA(1)') === false)
  check('ISERR(#DIV/0!) =true', eval16('=ISERR(#DIV/0!)') === true)
  check('ISERR(#N/A) =false', eval16('=ISERR(#N/A)') === false)
  check('ISFORMULA(F1) =true', eval16('=ISFORMULA(F1)') === true)
  check('ISFORMULA(A1) =false', eval16('=ISFORMULA(A1)') === false)
  check('FORMULATEXT(F1) =A1*2', eval16('=FORMULATEXT(F1)') === '=A1*2')
  check('FORMULATEXT(A1) 无公式 #N/A', eval16('=FORMULATEXT(A1)')?.error === '#N/A')
  check('SHEET() =1', eval16('=SHEET()') === 1)
  check('SHEETS() =1', eval16('=SHEETS()') === 1)
  check('SHEET("Sheet1") =1', eval16('=SHEET("Sheet1")') === 1)
  check('SHEET 未知表 #N/A', eval16('=SHEET("Nope")')?.error === '#N/A')

  // --- v0.397 文本族三期 ---
  check('CHAR(65) =A', evalLf('=CHAR(65)') === 'A')
  check('CODE("A") =65', evalLf('=CODE("A")') === 65)
  check('UNICHAR(9731) =☃', evalLf('=UNICHAR(9731)') === '☃')
  check('UNICODE("中") =20013', evalLf('=UNICODE("中")') === 20013)
  check('CLEAN 去控制字符', evalLf('=CLEAN("a\u0007b")') === 'ab')
  check('FIXED(1234.567) =1,234.57', evalLf('=FIXED(1234.567)') === '1,234.57')
  check('FIXED(1234.567,-1) =1,230', evalLf('=FIXED(1234.567,-1)') === '1,230')
  check('FIXED 关千分位 =1234.57', evalLf('=FIXED(1234.567,2,TRUE)') === '1234.57')
  check('FIXED 负数 =-1,234.57', evalLf('=FIXED(-1234.567,2)') === '-1,234.57')
  check('DOLLAR(1234.567) =$1,234.57', evalLf('=DOLLAR(1234.567)') === '$1,234.57')
  check('DOLLAR 负数括号 =($1,234.57)', evalLf('=DOLLAR(-1234.567,2)') === '($1,234.57)')
  check('NUMBERVALUE 欧式分隔 =2500.27', closeM(evalLf('=NUMBERVALUE("2.500,27",",",".")'), 2500.27))
  check('NUMBERVALUE 百分号 =0.035', closeM(evalLf('=NUMBERVALUE("3.5%")'), 0.035))
  check('VALUETOTEXT("hi") =hi', evalLf('=VALUETOTEXT("hi")') === 'hi')
  check('VALUETOTEXT 严格加引号', evalLf('=VALUETOTEXT("hi",1)') === '"hi"')
  check('VALUETOTEXT(TRUE) =TRUE', evalLf('=VALUETOTEXT(TRUE,1)') === 'TRUE')
  check('ARRAYTOTEXT 严格 =\"x\"', evalLf('=ARRAYTOTEXT("x",1)') === '"x"')
  check('ARRAYTOTEXT(B1:B2) =10, 20', evalLf('=ARRAYTOTEXT(B1:B2)') === '10, 20')

  // --- v0.398 数学族三期 ---
  check('SINH(1) ≈1.175201', closeM(evalLf('=SINH(1)'), 1.1752011936438014))
  check('COSH(1) ≈1.543081', closeM(evalLf('=COSH(1)'), 1.5430806348152437))
  check('TANH(1) ≈0.761594', closeM(evalLf('=TANH(1)'), 0.7615941559557649))
  check('ASINH(1) ≈0.881374', closeM(evalLf('=ASINH(1)'), 0.881373587019543))
  check('ACOSH(2) ≈1.316958', closeM(evalLf('=ACOSH(2)'), 1.3169578969248166))
  check('ATANH(0.5) ≈0.549306', closeM(evalLf('=ATANH(0.5)'), 0.5493061443340549))
  check('ACOSH(0.5) 报 #NUM!', evalLf('=ACOSH(0.5)')?.error === '#NUM!')
  check('ATANH(1) 报 #NUM!', evalLf('=ATANH(1)')?.error === '#NUM!')
  check('SINH(1000) 溢出 #NUM!', evalLf('=SINH(1000)')?.error === '#NUM!')
  check('SUMX2MY2 1..5 vs 2..6 =-35', eval17('=SUMX2MY2(A1:A5,A2:A6)') === -35)
  check('SUMX2PY2 1..5 vs 2..6 =145', eval17('=SUMX2PY2(A1:A5,A2:A6)') === 145)
  check('SUMXMY2 1..5 vs 2..6 =5', eval17('=SUMXMY2(A1:A5,A2:A6)') === 5)
  check('SUMX2MY2 长度不等 #VALUE!', eval17('=SUMX2MY2(A1:A5,A1:A4)')?.error === '#VALUE!')
  check('MULTINOMIAL(2,3,4) =1260', evalLf('=MULTINOMIAL(2,3,4)') === 1260)
  check('MULTINOMIAL(3) =1', evalLf('=MULTINOMIAL(3)') === 1)
  check('MULTINOMIAL 负数 #NUM!', evalLf('=MULTINOMIAL(-1,2)')?.error === '#NUM!')

  // --- v0.399 工程族二期 + 数学零散 ---
  check('BASE(15,2) =1111', evalLf('=BASE(15,2)') === '1111')
  check('BASE(100,16) =64', evalLf('=BASE(100,16)') === '64')
  check('BASE(15,2,10) 补零', evalLf('=BASE(15,2,10)') === '0000001111')
  check('BASE(35,36) =Z', evalLf('=BASE(35,36)') === 'Z')
  check('BASE 进制越界 #NUM!', evalLf('=BASE(15,37)')?.error === '#NUM!')
  check('BASE 负数 #NUM!', evalLf('=BASE(-1,2)')?.error === '#NUM!')
  check('DECIMAL("FF",16) =255', evalLf('=DECIMAL("FF",16)') === 255)
  check('DECIMAL("z",36) =35', evalLf('=DECIMAL("z",36)') === 35)
  check('DECIMAL 非法字符 #NUM!', evalLf('=DECIMAL("G",16)')?.error === '#NUM!')
  check('DECIMAL 空串 #NUM!', evalLf('=DECIMAL("",2)')?.error === '#NUM!')
  check('BITLSHIFT(4,2) =16', evalLf('=BITLSHIFT(4,2)') === 16)
  check('BITRSHIFT(13,2) =3', evalLf('=BITRSHIFT(13,2)') === 3)
  check('BITLSHIFT 负位移反向 =4', evalLf('=BITLSHIFT(16,-2)') === 4)
  check('BITLSHIFT 超 2^48-1 #NUM!', evalLf('=BITLSHIFT(1,48)')?.error === '#NUM!')
  check('BITLSHIFT 缺参 #VALUE!', evalLf('=BITLSHIFT(4)')?.error === '#VALUE!')
  check('DELTA(5,5) =1', evalLf('=DELTA(5,5)') === 1)
  check('DELTA(5,4) =0', evalLf('=DELTA(5,4)') === 0)
  check('DELTA 文本 #VALUE!', evalLf('=DELTA("5",5)')?.error === '#VALUE!')
  check('GESTEP(5,4) =1', evalLf('=GESTEP(5,4)') === 1)
  check('GESTEP(-1) =0', evalLf('=GESTEP(-1)') === 0)
  check('ERF(1) ≈0.842701', closeM(evalLf('=ERF(1)'), 0.8427007929497149))
  check('ERF(0.5,1) ≈0.322201', closeM(evalLf('=ERF(0.5,1)'), 0.3222009151366684))
  check('ERFC(1) ≈0.157299', closeM(evalLf('=ERFC(1)'), 0.15729920705028513))
  check('ERFC(-1) ≈1.842701', closeM(evalLf('=ERFC(-1)'), 1.8427007929497149))
  check('SQRTPI(1) ≈1.772454', closeM(evalLf('=SQRTPI(1)'), 1.7724538509055159))
  check('SQRTPI 负数 #NUM!', evalLf('=SQRTPI(-1)')?.error === '#NUM!')
  check('FACTDOUBLE(6) =48', evalLf('=FACTDOUBLE(6)') === 48)
  check('FACTDOUBLE(7) =105', evalLf('=FACTDOUBLE(7)') === 105)
  check('FACTDOUBLE(0) =1', evalLf('=FACTDOUBLE(0)') === 1)
  check('FACTDOUBLE(300) 仍有限', closeM(evalLf('=FACTDOUBLE(300)'), 8.154414069380598e307))
  check('FACTDOUBLE 溢出 #NUM!', evalLf('=FACTDOUBLE(400)')?.error === '#NUM!')

  // --- v0.400 文本转换 + 计数补齐 + 罗马数字 + SERIESSUM ---
  check('TEXT(1234.567,"0.00") =1234.57', evalLf('=TEXT(1234.567,"0.00")') === '1234.57')
  check('TEXT 千分位 =1,234.57', evalLf('=TEXT(1234.567,"#,##0.00")') === '1,234.57')
  check('TEXT 百分号 =29%', evalLf('=TEXT(0.285,"0%")') === '29%')
  check('TEXT 全#整数位省略 =.50', evalLf('=TEXT(0.5,"#.00")') === '.50')
  check('TEXT 尾逗号缩放 =1.2', evalLf('=TEXT(1234567,"0.0,,")') === '1.2')
  check('TEXT 负数分段 =(1234.50)', evalLf('=TEXT(-1234.5,"0.00;(0.00)")') === '(1234.50)')
  check('TEXT 日期 =2024-01-01', evalLf('=TEXT(45292,"yyyy-mm-dd")') === '2024-01-01')
  check('TEXT 时间 =12:00', evalLf('=TEXT(0.5,"hh:mm")') === '12:00')
  check('TEXT 12 小时制 =6:00 PM', evalLf('=TEXT(0.75,"h:mm AM/PM")') === '6:00 PM')
  check('TEXT 文本段 =abc!', evalLf('=TEXT("abc","0.00;0.00;0.00;@!")') === 'abc!')
  check('TEXT 五段非法 #VALUE!', evalLf('=TEXT(1,"0;0;0;0;0")')?.error === '#VALUE!')
  check('TEXT 缺参 #VALUE!', evalLf('=TEXT(1)')?.error === '#VALUE!')
  check('VALUE("1,234.5") =1234.5', evalLf('=VALUE("1,234.5")') === 1234.5)
  check('VALUE("3.5%") =0.035', closeM(evalLf('=VALUE("3.5%")'), 0.035))
  check('VALUE("2024-01-01") =45292', evalLf('=VALUE("2024-01-01")') === 45292)
  check('VALUE("1:30 PM") ≈0.5625', closeM(evalLf('=VALUE("1:30 PM")'), 0.5625))
  check('VALUE 认不出 #VALUE!', evalLf('=VALUE("abc")')?.error === '#VALUE!')
  check('PROPER 首字母大写', evalLf('=PROPER("hello world")') === 'Hello World')
  check('TEXTBEFORE =a', evalLf('=TEXTBEFORE("a-b-c","-")') === 'a')
  check('TEXTAFTER 负实例 =c', evalLf('=TEXTAFTER("a-b-c","-",-1)') === 'c')
  check('TEXTBEFORE 越界 #N/A', evalLf('=TEXTBEFORE("a-b-c","-",3)')?.error === '#N/A')
  check('TEXTBEFORE 空分隔符 #VALUE!', evalLf('=TEXTBEFORE("abc","")')?.error === '#VALUE!')
  check('ROMAN(499) =CDXCIX', evalLf('=ROMAN(499)') === 'CDXCIX')
  check('ROMAN(499,4) =ID', evalLf('=ROMAN(499,4)') === 'ID')
  check('ROMAN(2024) =MMXXIV', evalLf('=ROMAN(2024)') === 'MMXXIV')
  check('ROMAN 越界 #VALUE!', evalLf('=ROMAN(4000)')?.error === '#VALUE!')
  check('ARABIC("MCMXII") =1912', evalLf('=ARABIC("MCMXII")') === 1912)
  check('ARABIC 空串 =0', evalLf('=ARABIC("")') === 0)
  check('ARABIC 非法 #VALUE!', evalLf('=ARABIC("ABC")')?.error === '#VALUE!')
  check('SERIESSUM 标量系数 =3', evalLf('=SERIESSUM(2,0,1,3)') === 3)

  // 计数补齐要认「真空格 vs 空文本」：A4 是公式算出的 ""，A5 根本没有记录
  const fixture19 = await makeXlsx()
  run(['write', fixture19, 'Sheet1', 'A1:A4', JSON.stringify([[10], ['abc'], [0], ['=""']])])
  run(['write', fixture19, 'Sheet1', 'B1:B3', JSON.stringify([[1], [2], [3]])])
  const eval19 = (f) => JSON.parse(run(['eval', fixture19, 'Sheet1', f]).stdout || '{}').result
  check('COUNTA 含空文本公式 =4', eval19('=COUNTA(A1:A5)') === 4)
  check('COUNTBLANK 真空+空文本 =2', eval19('=COUNTBLANK(A1:A5)') === 2)
  check('COUNTBLANK 前三格 =0', eval19('=COUNTBLANK(A1:A3)') === 0)
  check('COUNT 只数数值格 =2', eval19('=COUNT(A1:A5)') === 2)
  check('COUNT 标量含文本数字与逻辑 =3', eval19('=COUNT(1,"2",TRUE,"x")') === 3)
  check('ISBLANK 真空格 =true', eval19('=ISBLANK(A5)') === true)
  check('ISBLANK 数值 0 =false', eval19('=ISBLANK(A3)') === false)
  check('ISNUMBER 真空格 =false', eval19('=ISNUMBER(A5)') === false)
  check('ISTEXT 真空格 =false', eval19('=ISTEXT(A5)') === false)
  check('SERIESSUM 区域系数 =17', eval19('=SERIESSUM(2,0,1,B1:B3)') === 17)

  // --- v0.401 三角补齐 + CEILING.MATH/FLOOR.MATH ---
  check('COT(PI()/4) ≈1', closeM(evalLf('=COT(PI()/4)'), 1))
  check('COT(0) 报 #DIV/0!', evalLf('=COT(0)')?.error === '#DIV/0!')
  check('COTH(1) ≈1.313035', closeM(evalLf('=COTH(1)'), 1.3130352854993312))
  check('COTH(0) 报 #DIV/0!', evalLf('=COTH(0)')?.error === '#DIV/0!')
  check('SEC(1) ≈1.850816', closeM(evalLf('=SEC(1)'), 1.8508157176809255))
  check('SECH(1) ≈0.648054', closeM(evalLf('=SECH(1)'), 0.6480542736638855))
  check('CSC(1) ≈1.188395', closeM(evalLf('=CSC(1)'), 1.1883951057781212))
  check('CSC(0) 报 #DIV/0!', evalLf('=CSC(0)')?.error === '#DIV/0!')
  check('CSCH(1) ≈0.850918', closeM(evalLf('=CSCH(1)'), 0.8509181282393216))
  check('CSCH(0) 报 #DIV/0!', evalLf('=CSCH(0)')?.error === '#DIV/0!')
  check('ACOT(2) ≈0.463648', closeM(evalLf('=ACOT(2)'), 0.4636476090008061))
  check('ACOT(0) =π/2', closeM(evalLf('=ACOT(0)'), Math.PI / 2))
  check('ACOT(-2) ≈2.677945', closeM(evalLf('=ACOT(-2)'), 2.677945044588987))
  check('ACOTH(2) ≈0.549306', closeM(evalLf('=ACOTH(2)'), 0.5493061443340549))
  check('ACOTH(1) 报 #NUM!', evalLf('=ACOTH(1)')?.error === '#NUM!')
  check('CEILING.MATH(24.3,5) =25', closeM(evalLf('=CEILING.MATH(24.3,5)'), 25))
  check('CEILING.MATH(6.7) =7', closeM(evalLf('=CEILING.MATH(6.7)'), 7))
  check('CEILING.MATH(-8.1,2) =-8', closeM(evalLf('=CEILING.MATH(-8.1,2)'), -8))
  check('CEILING.MATH(-5.5,2,-1) =-6', closeM(evalLf('=CEILING.MATH(-5.5,2,-1)'), -6))
  check('CEILING.MATH(5,0) =0', closeM(evalLf('=CEILING.MATH(5,0)'), 0))
  check('CEILING.MATH 非数值 #VALUE!', evalLf('=CEILING.MATH("x")')?.error === '#VALUE!')
  check('FLOOR.MATH(24.3,5) =20', closeM(evalLf('=FLOOR.MATH(24.3,5)'), 20))
  check('FLOOR.MATH(-8.1,2) =-10', closeM(evalLf('=FLOOR.MATH(-8.1,2)'), -10))
  check('FLOOR.MATH(-5.5,2,-1) =-4', closeM(evalLf('=FLOOR.MATH(-5.5,2,-1)'), -4))
  check('FLOOR.MATH(0.3,0.1) ≈0.3', closeM(evalLf('=FLOOR.MATH(0.3,0.1)'), 0.3))
  check('FLOOR.MATH 非数值 #VALUE!', evalLf('=FLOOR.MATH("x")')?.error === '#VALUE!')

  // --- v0.402 复数族基础 ---
  check('COMPLEX(3,4) =3+4i', evalLf('=COMPLEX(3,4)') === '3+4i')
  check('COMPLEX(3,-4) =3-4i', evalLf('=COMPLEX(3,-4)') === '3-4i')
  check('COMPLEX(3,4,"j") =3+4j', evalLf('=COMPLEX(3,4,"j")') === '3+4j')
  check('COMPLEX(0,-1) =-i', evalLf('=COMPLEX(0,-1)') === '-i')
  check('COMPLEX(3) =3', evalLf('=COMPLEX(3)') === '3')
  check('COMPLEX 大写后缀 #VALUE!', evalLf('=COMPLEX(3,4,"I")')?.error === '#VALUE!')
  check('IMAGINARY("3+4i") =4', evalLf('=IMAGINARY("3+4i")') === 4)
  check('IMREAL("3+4i") =3', evalLf('=IMREAL("3+4i")') === 3)
  check('IMABS("3+4i") =5', evalLf('=IMABS("3+4i")') === 5)
  check('IMARGUMENT("3+4i") ≈0.9273', closeM(evalLf('=IMARGUMENT("3+4i")'), 0.9272952180016122))
  check('IMARGUMENT("0") #DIV/0!', evalLf('=IMARGUMENT("0")')?.error === '#DIV/0!')
  check('IMCONJUGATE("3+4i") =3-4i', evalLf('=IMCONJUGATE("3+4i")') === '3-4i')
  check('IMSUM("3+4i","1-2i") =4+2i', evalLf('=IMSUM("3+4i","1-2i")') === '4+2i')
  check('IMSUB("3+4i","1-2i") =2+6i', evalLf('=IMSUB("3+4i","1-2i")') === '2+6i')
  check('IMPRODUCT("3+4i","1-2i") =11-2i', evalLf('=IMPRODUCT("3+4i","1-2i")') === '11-2i')
  check('IMDIV("3+4i","1-2i") =-1+2i', evalLf('=IMDIV("3+4i","1-2i")') === '-1+2i')
  check('IMDIV 分母 0 #NUM!', evalLf('=IMDIV("3+4i","0")')?.error === '#NUM!')
  check('IMAGINARY("abc") #NUM!', evalLf('=IMAGINARY("abc")')?.error === '#NUM!')

  // --- v0.403 复数族二期：指数/对数/幂/平方根/三角 ---
  check('IMSQRT("1+i") MS 文档值', evalLf('=IMSQRT("1+i")') === '1.09868411346781+0.455089860562227i')
  check('IMSQRT("4") =2', evalLf('=IMSQRT("4")') === '2')
  check('IMSQRT("-4") =2i', evalLf('=IMSQRT("-4")') === '2i')
  check('IMLN("3+4i") MS 文档值', evalLf('=IMLN("3+4i")') === '1.6094379124341+0.927295218001612i')
  check('IMLN("0") #NUM!', evalLf('=IMLN("0")')?.error === '#NUM!')
  check('IMLOG10("3+4i") 实部≈0.6990', (() => { const m = /^([-\d.]+)/.exec(evalLf('=IMLOG10("3+4i")') || ''); return m && closeM(parseFloat(m[1]), 0.6989700043360189) })())
  check('IMLOG2("3+4i") 实部≈2.3219', (() => { const m = /^([-\d.]+)/.exec(evalLf('=IMLOG2("3+4i")') || ''); return m && closeM(parseFloat(m[1]), 2.321928094887362) })())
  check('IMEXP("0") =1', evalLf('=IMEXP("0")') === '1')
  check('IMPOWER("3+4i",2) =-7+24i', evalLf('=IMPOWER("3+4i",2)') === '-7+24i')
  check('IMPOWER("3+4i",-1) =0.12-0.16i', evalLf('=IMPOWER("3+4i",-1)') === '0.12-0.16i')
  check('IMPOWER 非数值指数 #VALUE!', evalLf('=IMPOWER("3+4i","x")')?.error === '#VALUE!')
  check('IMSIN("0") =0', evalLf('=IMSIN("0")') === '0')
  check('IMCOS("0") =1', evalLf('=IMCOS("0")') === '1')
  check('IMSINH("0") =0', evalLf('=IMSINH("0")') === '0')
  check('IMCOSH("0") =1', evalLf('=IMCOSH("0")') === '1')
  check('IMSQRT("bad") #NUM!', evalLf('=IMSQRT("bad")')?.error === '#NUM!')

  // --- v0.404 复数族收尾 + 取整新版三兄弟 + GAMMA ---
  check('IMTAN("4+3i") 逐字对齐 MS 文档', evalLf('=IMTAN("4+3i")') === '0.00490825806749606+1.00070953606723i')
  check('IMCOT("3+4i") ≈-0.0001876-1.0006444i', (() => { const m = /^([-\d.]+)([+-])([\d.]+)i$/.exec(evalLf('=IMCOT("3+4i")') || ''); return m && closeM(parseFloat(m[1]), -0.000187588) && closeM((m[2] === '-' ? -1 : 1) * parseFloat(m[3]), -1.000644392) })())
  check('IMSEC("3+4i") 虚部为正', (() => { const v = evalLf('=IMSEC("3+4i")') || ''; return /\+0\.005164/.test(v) })())
  check('IMCSC("3+4i") 虚部为正', (() => { const v = evalLf('=IMCSC("3+4i")') || ''; return /\+0\.036275/.test(v) })())
  check('IMSECH("3+4i") 虚部为正', (() => { const v = evalLf('=IMSECH("3+4i")') || ''; return /\+0\.075224/.test(v) })())
  check('IMCSCH("3+4i") 虚部为正', (() => { const v = evalLf('=IMCSCH("3+4i")') || ''; return /\+0\.075489/.test(v) })())
  check('IMTAN(TRUE) #VALUE!', evalLf('=IMTAN(TRUE)')?.error === '#VALUE!')
  check('IMCOT("0") #NUM!', evalLf('=IMCOT("0")')?.error === '#NUM!')
  check('ISO.CEILING(-4.3) =-4', evalLf('=ISO.CEILING(-4.3)') === -4)
  check('ISO.CEILING(4.3,-2) =6', evalLf('=ISO.CEILING(4.3,-2)') === 6)
  check('CEILING.PRECISE(5,0) =0', evalLf('=CEILING.PRECISE(5,0)') === 0)
  check('FLOOR.PRECISE(-3.2,-1) =-4', evalLf('=FLOOR.PRECISE(-3.2,-1)') === -4)
  check('FLOOR.PRECISE(0.3,0.1) =0.3', evalLf('=FLOOR.PRECISE(0.3,0.1)') === 0.3)
  check('GAMMA(5) =24', evalLf('=GAMMA(5)') === 24)
  check('GAMMA(0.5) ≈1.77245', closeM(evalLf('=GAMMA(0.5)'), 1.77245385090552))
  check('GAMMA(-1.5) ≈2.36327', closeM(evalLf('=GAMMA(-1.5)'), 2.36327180120735))
  check('GAMMA(0) #NUM!', evalLf('=GAMMA(0)')?.error === '#NUM!')

  // --- v0.405 贝塞尔四枚 + ERF/ERFC 精确版 + GAUSS/PHI + WEIBULL 双名 ---
  check('BESSELI(1.5,1) ≈0.98167', closeM(evalLf('=BESSELI(1.5,1)'), 0.9816664285779076))
  check('BESSELJ(1.9,2) ≈0.32993', closeM(evalLf('=BESSELJ(1.9,2)'), 0.3299257276923872))
  check('BESSELK(1.5,1) ≈0.27739', closeM(evalLf('=BESSELK(1.5,1)'), 0.2773878004567821))
  check('BESSELY(2.5,1) ≈0.14592', closeM(evalLf('=BESSELY(2.5,1)'), 0.1459181379667859))
  check('BESSELJ(1,-1) #NUM!', evalLf('=BESSELJ(1,-1)')?.error === '#NUM!')
  check('BESSELK(0,1) #NUM!', evalLf('=BESSELK(0,1)')?.error === '#NUM!')
  check('ERF.PRECISE(0.745) ≈0.70793', closeM(evalLf('=ERF.PRECISE(0.745)'), 0.7079289200957377))
  check('ERFC.PRECISE(0.745) ≈0.29207', closeM(evalLf('=ERFC.PRECISE(0.745)'), 0.29207107990426234))
  check('GAUSS(2) ≈0.47725', closeM(evalLf('=GAUSS(2)'), 0.4772498680518208))
  check('PHI(2) ≈0.05399', closeM(evalLf('=PHI(2)'), 0.05399096651318806))
  check('WEIBULL(2.5,1.5,2.5,TRUE) ≈0.63212', closeM(evalLf('=WEIBULL(2.5,1.5,2.5,TRUE)'), 0.6321205588285577))
  check('WEIBULL(2.5,1.5,2.5,FALSE) ≈0.22073', closeM(evalLf('=WEIBULL(2.5,1.5,2.5,FALSE)'), 0.2207276647028654))
  check('WEIBULL.DIST 与 WEIBULL 同值', evalLf('=WEIBULL.DIST(2.5,1.5,2.5,1)') === evalLf('=WEIBULL(2.5,1.5,2.5,TRUE)'))
  check('WEIBULL 形状为 0 报 #NUM!', evalLf('=WEIBULL(1,0,2.5,TRUE)')?.error === '#NUM!')

  // --- v0.406 日期/财务/对数正态补充 ---
  const serialOf = (y, m, day) => Math.round((Date.UTC(y, m - 1, day) - Date.UTC(1899, 11, 30)) / 86400000)
  check('DATEVALUE("2026-01-05") =DATE(2026,1,5)', evalLf('=DATEVALUE("2026-01-05")') === serialOf(2026, 1, 5))
  check('TIMEVALUE("13:30:00") =0.5625', evalLf('=TIMEVALUE("13:30:00")') === 0.5625)
  check('DATEVALUE(1) #VALUE!', evalLf('=DATEVALUE(1)')?.error === '#VALUE!')
  check('DAYS360 美国口径 =60', evalLf('=DAYS360(DATE(2026,1,1),DATE(2026,2,28))') === 60)
  check('DAYS360 欧洲口径 =57', evalLf('=DAYS360(DATE(2026,1,1),DATE(2026,2,28),TRUE)') === 57)
  check('NETWORKDAYS.INTL 默认周末 =5', evalLf('=NETWORKDAYS.INTL(DATE(2026,1,5),DATE(2026,1,9))') === 5)
  check('NETWORKDAYS.INTL 周一休 =4', evalLf('=NETWORKDAYS.INTL(DATE(2026,1,5),DATE(2026,1,9),12)') === 4)
  check('NETWORKDAYS.INTL 串口径 =5', evalLf('=NETWORKDAYS.INTL(DATE(2026,1,5),DATE(2026,1,9),"0000011")') === 5)
  check('WORKDAY.INTL 周五+1 =下周一', evalLf('=WORKDAY.INTL(DATE(2026,1,9),1)') === serialOf(2026, 1, 12))
  check('WORKDAY.INTL 周一休跳周六', evalLf('=WORKDAY.INTL(DATE(2026,1,9),1,12)') === serialOf(2026, 1, 10))
  check('NETWORKDAYS.INTL 非法码 #NUM!', evalLf('=NETWORKDAYS.INTL(DATE(2026,1,5),DATE(2026,1,9),99)')?.error === '#NUM!')

  const finFx = await makeXlsx()
  run(['write', finFx, 'Sheet1', 'A1:D1', JSON.stringify([[-10000, 2750, 4250, 3250]])])
  run(['write', finFx, 'Sheet1', 'A2:D2', JSON.stringify([[serialOf(2008, 1, 1), serialOf(2008, 3, 1), serialOf(2008, 10, 30), serialOf(2009, 2, 15)]])])
  const evalFin = (f) => JSON.parse(run(['eval', finFx, 'Sheet1', f]).stdout || '{}').result
  check('XNPV(0.09) ≈-382.66', closeM(evalFin('=XNPV(0.09,A1:D1,A2:D2)'), -382.66007140899865))
  check('XIRR ≈0.03379', closeM(evalFin('=XIRR(A1:D1,A2:D2)'), 0.0337913776450417))
  check('XNPV(-1) #NUM!', evalFin('=XNPV(-1,A1:D1,A2:D2)')?.error === '#NUM!')

  const mirrFx = await makeXlsx()
  run(['write', mirrFx, 'Sheet1', 'A1:F1', JSON.stringify([[-120000, 39000, 30000, 21000, 37000, 46000]])])
  const evalMirr = (f) => JSON.parse(run(['eval', mirrFx, 'Sheet1', f]).stdout || '{}').result
  check('MIRR ≈0.12609', closeM(evalMirr('=MIRR(A1:F1,0.1,0.12)'), 0.1260941303659051))
  check('LOGINV(0.5,0,1) =1', evalLf('=LOGINV(0.5,0,1)') === 1)
  check('LOGNORMDIST(1,0,0.8) =0.5', closeM(evalLf('=LOGNORMDIST(1,0,0.8)'), 0.5))
  check('LOGINV(0,0,1) #NUM!', evalLf('=LOGINV(0,0,1)')?.error === '#NUM!')

  // --- v0.407 统计分布族 ---
  check('GAMMADIST(2,3,2,TRUE) ≈0.08030', closeM(evalLf('=GAMMADIST(2,3,2,TRUE)'), 0.0803013970713942))
  check('GAMMADIST(2,3,2,FALSE) ≈0.09197', closeM(evalLf('=GAMMADIST(2,3,2,FALSE)'), 0.09196986029286064))
  check('GAMMAINV(0.7,3,2) ≈7.231', closeM(evalLf('=GAMMAINV(0.7,3,2)'), 7.231135331731975))
  check('GAMMADIST(负数) #NUM!', evalLf('=GAMMADIST(-1,3,2,TRUE)')?.error === '#NUM!')
  check('GAMMAINV(1,...) #NUM!', evalLf('=GAMMAINV(1,3,2)')?.error === '#NUM!')
  check('BETADIST(0.5,2,3) =0.6875', closeM(evalLf('=BETADIST(0.5,2,3)'), 0.6875))
  check('BETADIST(0.7,2,3,0,10) ≈0.02673', closeM(evalLf('=BETADIST(0.7,2,3,0,10)'), 0.02672802999999999))
  check('BETADIST(越界) #NUM!', evalLf('=BETADIST(1.5,2,3)')?.error === '#NUM!')
  check('CHIDIST(10,5) ≈0.07524', closeM(evalLf('=CHIDIST(10,5)'), 0.07523524614651206))
  check('CHIINV(0.05,5) ≈11.0705', closeM(evalLf('=CHIINV(0.05,5)'), 11.070497693516348))
  check('CHIDIST(负数) #NUM!', evalLf('=CHIDIST(-1,5)')?.error === '#NUM!')
  check('TDIST(2,10,1) ≈0.03669', closeM(evalLf('=TDIST(2,10,1)'), 0.036694017385370224))
  check('TDIST(2,10,2) ≈0.07339', closeM(evalLf('=TDIST(2,10,2)'), 0.07338803477074045))
  check('TDIST(负数) #NUM!', evalLf('=TDIST(-2,10,2)')?.error === '#NUM!')
  check('TDIST(尾数非法) #NUM!', evalLf('=TDIST(2,10,3)')?.error === '#NUM!')
  check('FDIST(3,5,10) ≈0.06556', closeM(evalLf('=FDIST(3,5,10)'), 0.0655575620938442))
  check('FDIST(负数) #NUM!', evalLf('=FDIST(-1,5,10)')?.error === '#NUM!')
  check('HYPGEOMDIST(3,10,5,20) ≈0.34830', closeM(evalLf('=HYPGEOMDIST(3,10,5,20)'), 0.3482972136222903))
  check('HYPGEOMDIST(越界) #NUM!', evalLf('=HYPGEOMDIST(8,10,5,20)')?.error === '#NUM!')
  check('NEGBINOMDIST(3,2,0.5) =0.125', closeM(evalLf('=NEGBINOMDIST(3,2,0.5)'), 0.125))
  check('CONFIDENCE(0.05,10,100) ≈1.95996', closeM(evalLf('=CONFIDENCE(0.05,10,100)'), 1.9599639845400545))
  check('CONFIDENCE(alpha=1) #NUM!', evalLf('=CONFIDENCE(1,10,100)')?.error === '#NUM!')

  // --- v0.408 新版命名分布族 ---
  check('GAMMA.DIST(2,3,2,TRUE) ≈0.08030', closeM(evalLf('=GAMMA.DIST(2,3,2,TRUE)'), 0.0803013970713942))
  check('GAMMA.DIST(2,3,2,FALSE) ≈0.09197', closeM(evalLf('=GAMMA.DIST(2,3,2,FALSE)'), 0.09196986029286064))
  check('GAMMA.INV(0.7,3,2) ≈7.231', closeM(evalLf('=GAMMA.INV(0.7,3,2)'), 7.231135331731975))
  check('GAMMA.DIST(负数) #NUM!', evalLf('=GAMMA.DIST(-1,3,2,TRUE)')?.error === '#NUM!')
  check('BETA.DIST(0.5,2,3,TRUE) =0.6875', closeM(evalLf('=BETA.DIST(0.5,2,3,TRUE)'), 0.6875))
  check('BETA.DIST(0.5,2,3,FALSE) =1.5', closeM(evalLf('=BETA.DIST(0.5,2,3,FALSE)'), 1.5))
  check('BETA.DIST(0.7,2,3,TRUE,0,10) ≈0.02673', closeM(evalLf('=BETA.DIST(0.7,2,3,TRUE,0,10)'), 0.02672802999999999))
  check('BETA.INV(0.6875,2,3) =0.5', closeM(evalLf('=BETA.INV(0.6875,2,3)'), 0.5))
  check('BETA.INV(0.02673,2,3,0,10) =0.7', closeM(evalLf('=BETA.INV(0.02672802999999999,2,3,0,10)'), 0.7))
  check('BETA.DIST(越界) #NUM!', evalLf('=BETA.DIST(1.5,2,3,TRUE)')?.error === '#NUM!')
  check('CHISQ.DIST(10,5,TRUE) ≈0.92476', closeM(evalLf('=CHISQ.DIST(10,5,TRUE)'), 0.924764753853488))
  check('CHISQ.DIST(10,5,FALSE) ≈0.02833', closeM(evalLf('=CHISQ.DIST(10,5,FALSE)'), 0.02833455534173446))
  check('CHISQ.DIST.RT(10,5) ≈0.07524', closeM(evalLf('=CHISQ.DIST.RT(10,5)'), 0.07523524614651206))
  check('CHISQ.INV(0.05,5) ≈1.1455', closeM(evalLf('=CHISQ.INV(0.05,5)'), 1.1454762260617697))
  check('CHISQ.INV.RT(0.05,5) ≈11.0705', closeM(evalLf('=CHISQ.INV.RT(0.05,5)'), 11.070497693516348))
  check('CHISQ.DIST.RT(INV.RT) 回代', closeM(evalLf('=CHISQ.DIST.RT(CHISQ.INV.RT(0.05,5),5)'), 0.05))
  check('CHISQ.DIST(负数) #NUM!', evalLf('=CHISQ.DIST(-1,5,TRUE)')?.error === '#NUM!')
  check('T.DIST(2,10,TRUE) ≈0.96331', closeM(evalLf('=T.DIST(2,10,TRUE)'), 0.9633059826146297))
  check('T.DIST(2,10,FALSE) ≈0.06115', closeM(evalLf('=T.DIST(2,10,FALSE)'), 0.06114576632121823))
  check('T.DIST.RT(2,10) ≈0.03669', closeM(evalLf('=T.DIST.RT(2,10)'), 0.036694017385370224))
  check('T.DIST(-2,10,TRUE) ≈0.03669', closeM(evalLf('=T.DIST(-2,10,TRUE)'), 0.036694017385370224))
  check('T.DIST(df=0) #NUM!', evalLf('=T.DIST(2,0,TRUE)')?.error === '#NUM!')

  // --- v0.409 方向52：F/t 逆分布、离散分布、指数与标准正态 ---
  check('F.DIST(2,5,10,TRUE) ≈0.164195', closeM(evalLf('=F.DIST(2,5,10,TRUE)'), 0.16419495089973873))
  check('F.DIST(2,5,10,FALSE) ≈0.162006', closeM(evalLf('=F.DIST(2,5,10,FALSE)'), 0.16200574218011515))
  check('F.DIST.RT(2,5,10) ≈0.835805', closeM(evalLf('=F.DIST.RT(2,5,10)'), 0.8358050491002613))
  check('F.DIST + F.DIST.RT =1', evalLf('=F.DIST(2,5,10,TRUE)+F.DIST.RT(2,5,10)') === 1)
  check('F.INV 回代累计=0.05', closeM(evalLf('=F.DIST(F.INV(0.05,5,10),5,10,TRUE)'), 0.05))
  check('F.INV.RT 回代右尾=0.05', closeM(evalLf('=F.DIST.RT(F.INV.RT(0.05,5,10),5,10)'), 0.05))
  check('F.DIST(-1) #NUM!', evalLf('=F.DIST(-1,5,10,TRUE)')?.error === '#NUM!')
  check('T.INV 回代左尾=0.05', closeM(evalLf('=T.DIST(T.INV(0.05,10),10,TRUE)'), 0.05))
  check('T.INV.2T 回代双尾=0.05', closeM(evalLf('=2*T.DIST.RT(T.INV.2T(0.05,10),10)'), 0.05))
  check('T.INV.2T 微软样例', closeM(evalLf('=T.INV.2T(0.546449,60)'), 0.606533076))
  check('T.INV(0.5,10) =0', evalLf('=T.INV(0.5,10)') === 0)
  check('T.INV.2T(1) #NUM!', evalLf('=T.INV.2T(1,10)')?.error === '#NUM!')
  check('POISSON.DIST 累计 ≈0.433470', closeM(evalLf('=POISSON.DIST(3,4,TRUE)'), 0.43347012036670884))
  check('POISSON.DIST 密度 ≈0.195367', closeM(evalLf('=POISSON.DIST(3,4,FALSE)'), 0.19536681481316456))
  check('POISSON.DIST(0,0,TRUE) =1', evalLf('=POISSON.DIST(0,0,TRUE)') === 1)
  check('POISSON.DIST(-1) #NUM!', evalLf('=POISSON.DIST(-1,4,TRUE)')?.error === '#NUM!')
  check('BINOM.DIST 累计 ≈0.382281', closeM(evalLf('=BINOM.DIST(3,10,0.4,TRUE)'), 0.38228060159999994))
  check('BINOM.DIST 密度 ≈0.214991', closeM(evalLf('=BINOM.DIST(3,10,0.4,FALSE)'), 0.21499084799999998))
  check('BINOM.DIST(0,10,0,TRUE) =1', evalLf('=BINOM.DIST(0,10,0,TRUE)') === 1)
  check('BINOM.DIST(10,10,1,TRUE) =1', evalLf('=BINOM.DIST(10,10,1,TRUE)') === 1)
  check('BINOM.DIST(11,10) #NUM!', evalLf('=BINOM.DIST(11,10,0.4,TRUE)')?.error === '#NUM!')
  check('EXPON.DIST 累计 ≈0.632121', closeM(evalLf('=EXPON.DIST(2,0.5,TRUE)'), 0.6321205588285577))
  check('EXPON.DIST 密度 ≈0.183940', closeM(evalLf('=EXPON.DIST(2,0.5,FALSE)'), 0.18393972058572117))
  check('EXPON.DIST(lambda=0) #NUM!', evalLf('=EXPON.DIST(1,0,TRUE)')?.error === '#NUM!')
  check('NORM.S.DIST(1.5,TRUE) ≈0.933193', closeM(evalLf('=NORM.S.DIST(1.5,TRUE)'), 0.9331927987311419))
  check('NORM.S.DIST(1.5,FALSE) ≈0.129518', closeM(evalLf('=NORM.S.DIST(1.5,FALSE)'), 0.12951759566589174))
  check('NORM.S.DIST(0) =0.5', evalLf('=NORM.S.DIST(0)') === 0.5)

  // --- v0.410 方向53：新版别名、闭区间概率与置信半宽 ---
  check('NORM.S.INV(0.9) ≈1.281552', closeM(evalLf('=NORM.S.INV(0.9)'), 1.2815515655446004))
  check('NORM.S.INV 回代=0.9', closeM(evalLf('=NORM.S.DIST(NORM.S.INV(0.9),TRUE)'), 0.9))
  check('NORM.S.INV(0) #NUM!', evalLf('=NORM.S.INV(0)')?.error === '#NUM!')
  check('LOGNORM.INV(0.5,0,1) =1', evalLf('=LOGNORM.INV(0.5,0,1)') === 1)
  check('LOGNORM.DIST 累计 ≈0.755891', closeM(evalLf('=LOGNORM.DIST(2,0,1,TRUE)'), 0.7558914042144173))
  check('LOGNORM.DIST 密度 ≈0.156874', closeM(evalLf('=LOGNORM.DIST(2,0,1,FALSE)'), 0.1568740192789811))
  check('HYPGEOM.DIST ≈0.348297', closeM(evalLf('=HYPGEOM.DIST(3,10,5,20)'), 0.3482972136222903))
  check('NEGBINOM.DIST ≈0.125', closeM(evalLf('=NEGBINOM.DIST(3,2,0.5)'), 0.125))
  check('NEGBINOM.DIST(p=1) #NUM!', evalLf('=NEGBINOM.DIST(3,2,1)')?.error === '#NUM!')
  check('POISSON.DIST.RANGE(2,4,3) ≈0.616115', closeM(evalLf('=POISSON.DIST.RANGE(2,4,3)'), 0.6161149710523163))
  check('BINOM.DIST.RANGE(10,.4,2,4) ≈0.586746', closeM(evalLf('=BINOM.DIST.RANGE(10,0.4,2,4)'), 0.586745856))
  check('POISSON.DIST.RANGE(0,0,0) =1', evalLf('=POISSON.DIST.RANGE(0,0,0)') === 1)
  check('POISSON.DIST.RANGE 下界大于上界 #NUM!', evalLf('=POISSON.DIST.RANGE(4,2,3)')?.error === '#NUM!')
  check('BINOM.DIST.RANGE 上界越界 #NUM!', evalLf('=BINOM.DIST.RANGE(10,0.4,2,11)')?.error === '#NUM!')
  check('CONFIDENCE.NORM ≈0.554362', closeM(evalLf('=CONFIDENCE.NORM(0.05,2,50)'), 0.5543615297398712))
  check('CONFIDENCE.T ≈1.430714', closeM(evalLf('=CONFIDENCE.T(0.05,2,10)'), 1.4307138119051444))
  check('CONFIDENCE.T(n=1) #NUM!', evalLf('=CONFIDENCE.T(0.05,2,1)')?.error === '#NUM!')
  check('T.DIST.2T(2,10) ≈0.073388', closeM(evalLf('=T.DIST.2T(2,10)'), 0.07338803477074045))
  check('T.DIST.2T(df=0) #NUM!', evalLf('=T.DIST.2T(2,0)')?.error === '#NUM!')

  // --- v0.411 方向54：分布别名、二项逆函数、标准化与协方差/预测 ---
  check('NORM.DIST 累计 ≈0.691462', closeM(evalLf('=NORM.DIST(2,1,2,TRUE)'), 0.6914624612740131))
  check('NORM.DIST 密度 ≈0.176033', closeM(evalLf('=NORM.DIST(2,1,2,FALSE)'), 0.17603266338214932))
  check('NORM.INV(0.9,1,2) ≈3.563103', closeM(evalLf('=NORM.INV(0.9,1,2)'), 3.5631031310892008))
  check('NORM.INV 回代累计=0.9', closeM(evalLf('=NORM.DIST(NORM.INV(0.9,1,2),1,2,TRUE)'), 0.9))
  check('NORM.DIST(sd=0) #NUM!', evalLf('=NORM.DIST(2,1,0,TRUE)')?.error === '#NUM!')
  check('BINOM.INV(10,.4,.5) =4', evalLf('=BINOM.INV(10,0.4,0.5)') === 4)
  check('CRITBINOM 与 BINOM.INV 同义', evalLf('=CRITBINOM(10,0.4,0.5)') === 4)
  check('BINOM.INV 首次达到 alpha', evalLf('=BINOM.INV(10,0.4,0.2)') === 3)
  check('BINOM.INV(alpha=0) =0', evalLf('=BINOM.INV(10,0.4,0)') === 0)
  check('BINOM.INV(alpha=1) =n', evalLf('=BINOM.INV(10,0.4,1)') === 10)
  check('BINOM.INV(p=0) =0', evalLf('=BINOM.INV(10,0,0.5)') === 0)
  check('BINOM.INV(p=1) =n', evalLf('=BINOM.INV(10,1,0.5)') === 10)
  check('BINOM.INV(p>1) #NUM!', evalLf('=BINOM.INV(10,1.1,0.5)')?.error === '#NUM!')
  check('STANDARDIZE(8,5,3) =1', evalLf('=STANDARDIZE(8,5,3)') === 1)
  check('STANDARDIZE(sd=0) #NUM!', evalLf('=STANDARDIZE(8,5,0)')?.error === '#NUM!')
  check('FISHER(0.5) ≈0.549306', closeM(evalLf('=FISHER(0.5)'), 0.5493061443340548))
  check('FISHERINV 回代=0.5', closeM(evalLf('=FISHERINV(FISHER(0.5))'), 0.5))
  check('FISHERINV(1000) 稳定为1', evalLf('=FISHERINV(1000)') === 1)
  check('FISHER(1) #NUM!', evalLf('=FISHER(1)')?.error === '#NUM!')
  check('COVARIANCE.P(B,B) ≈66.666667', closeM(evalLf('=COVARIANCE.P(B1:B3,B1:B3)'), 200 / 3))
  check('COVARIANCE.S(B,B) =100', evalLf('=COVARIANCE.S(B1:B3,B1:B3)') === 100)
  check('COVARIANCE.S 单点 #DIV/0!', evalLf('=COVARIANCE.S(B1:B1,B1:B1)')?.error === '#DIV/0!')
  check('FORECAST.LINEAR(4) =4', evalLf('=FORECAST.LINEAR(4,B1:B3,B1:B3)') === 4)

  // --- v0.412 方向55：INC/EXC 分位数与并列平均排名 ---
  check('VAR.S(B1:B3) =100', evalLf('=VAR.S(B1:B3)') === 100)
  check('VAR.P(B1:B3) ≈66.666667', closeM(evalLf('=VAR.P(B1:B3)'), 200 / 3))
  check('STDEV.S(B1:B3) =10', evalLf('=STDEV.S(B1:B3)') === 10)
  check('STDEV.P(B1:B3) ≈8.164966', closeM(evalLf('=STDEV.P(B1:B3)'), Math.sqrt(200 / 3)))
  check('STDEV.S 单点 #DIV/0!', evalLf('=STDEV.S(B1:B1)')?.error === '#DIV/0!')
  check('PERCENTILE.INC 与 PERCENTILE 同义', evalLf('=PERCENTILE.INC(B1:B3,0.25)') === evalLf('=PERCENTILE(B1:B3,0.25)'))
  check('PERCENTILE.EXC(0.5) =20', evalLf('=PERCENTILE.EXC(B1:B3,0.5)') === 20)
  check('QUARTILE.INC(1) =15', evalLf('=QUARTILE.INC(B1:B3,1)') === 15)
  check('QUARTILE.EXC(1) =10', evalLf('=QUARTILE.EXC(B1:B3,1)') === 10)
  check('QUARTILE.EXC(3) =30', evalLf('=QUARTILE.EXC(B1:B3,3)') === 30)
  check('QUARTILE.INC 小数截断', evalLf('=QUARTILE.INC(B1:B3,1.9)') === 15)
  check('PERCENTILE.EXC(0) #NUM!', evalLf('=PERCENTILE.EXC(B1:B3,0)')?.error === '#NUM!')
  check('PERCENTILE.EXC(1) #NUM!', evalLf('=PERCENTILE.EXC(B1:B3,1)')?.error === '#NUM!')
  check('QUARTILE.EXC(0) #NUM!', evalLf('=QUARTILE.EXC(B1:B3,0)')?.error === '#NUM!')
  check('QUARTILE.EXC(4) #NUM!', evalLf('=QUARTILE.EXC(B1:B3,4)')?.error === '#NUM!')
  check('RANK.EQ(20) =2', evalLf('=RANK.EQ(20,B1:B3)') === 2)
  check('RANK.AVG 无并列时同 RANK.EQ', evalLf('=RANK.AVG(20,B1:B3)') === 2)
  const rankDir = mkdtempSync(join(tmpdir(), 'sheetcli-rank-'))
  const rankFixture = join(rankDir, 'rank.xlsx')
  writeFileSync(rankFixture, readFileSync(lf))
  run(['write', rankFixture, 'Sheet1', 'A1:A5', JSON.stringify([[10], [20], [20], [30], [40]])])
  const evalRank = (f) => JSON.parse(run(['eval', rankFixture, 'Sheet1', f]).stdout || '{}').result
  check('RANK.EQ 并列取最优名次', evalRank('=RANK.EQ(20,A1:A5)') === 3)
  check('RANK.AVG 并列取平均名次', evalRank('=RANK.AVG(20,A1:A5)') === 3.5)
  check('RANK.EQ 升序并列', evalRank('=RANK.EQ(20,A1:A5,1)') === 2)
  check('RANK.AVG 升序并列', evalRank('=RANK.AVG(20,A1:A5,1)') === 2.5)
  check('RANK.AVG 不在列表 #N/A', evalRank('=RANK.AVG(99,A1:A5)')?.error === '#N/A')

  // --- v0.413 方向56：折旧、贴现与短期国债 ---
  check('DB(1) =36900', closeM(evalLf('=DB(100000,10000,5,1)'), 36900))
  check('DB(5) 收尾到残值', closeM(evalLf('=DB(100000,10000,5,5)'), 5853.2181921))
  check('DB 首期按月折算', closeM(evalLf('=DB(100000,10000,5,1,6)'), 18450))
  check('DB 期数非法 #NUM!', evalLf('=DB(100000,10000,5,0)')?.error === '#NUM!')
  check('VDB 默认余额递减', closeM(evalLf('=VDB(100000,10000,5,1,3)'), 38400))
  check('VDB 自动切直线法', closeM(evalLf('=VDB(100000,10000,5,1,3,0.5)'), 36000))
  check('VDB 禁止切换', closeM(evalLf('=VDB(100000,10000,5,1,3,0.5,1)'), 17100))
  check('VDB 小数期', closeM(evalLf('=VDB(100000,10000,5,0,0.5)'), 20000))
  check('VDB 区间非法 #NUM!', evalLf('=VDB(100000,10000,5,2,1)')?.error === '#NUM!')
  check('INTRATE 30/360', closeM(evalLf('=INTRATE(DATE(2026,1,1),DATE(2027,1,1),10000,11000,0)'), 0.1))
  check('DISC 以赎回额为分母', closeM(evalLf('=DISC(DATE(2026,1,1),DATE(2026,7,1),5,10000,0)'), 0.001))
  check('RECEIVED 到期收回金额', closeM(evalLf('=RECEIVED(DATE(2026,1,1),DATE(2026,7,1),10000,5,0)'), 10000 / (1 - 5 * 180 / 360 / 100)))
  check('PRICEDISC 30/360 =9750', closeM(evalLf('=PRICEDISC(DATE(2026,1,1),DATE(2026,7,1),5,10000,0)'), 9750))
  check('PRICEDISC 实际/360', closeM(evalLf('=PRICEDISC(DATE(2026,1,1),DATE(2026,7,1),5,10000,2)'), 10000 * (1 - 5 * 181 / 360 / 100)))
  check('DISC 日期倒置 #NUM!', evalLf('=DISC(DATE(2026,7,1),DATE(2026,1,1),5,10000,0)')?.error === '#NUM!')
  check('TBILLPRICE 短期', closeM(evalLf('=TBILLPRICE(DATE(2026,1,1),DATE(2026,7,1),0.05)'), 100 * (1 - 0.05 * 181 / 360)))
  check('TBILLYIELD 短期', closeM(evalLf('=TBILLYIELD(DATE(2026,1,1),DATE(2026,7,1),75)'), (100 / 75 - 1) * 360 / 181))
  check('TBILLEQ 短期', closeM(evalLf('=TBILLEQ(DATE(2026,1,1),DATE(2026,7,1),0.05)'), 100 * 0.05 * 181 / (360 - 0.05 * 181)))
  check('TBILLPRICE 长期 365 口径', closeM(evalLf('=TBILLPRICE(DATE(2026,1,1),DATE(2027,1,1),0.05)'), 95))
  check('TBILLPRICE 同日 #NUM!', evalLf('=TBILLPRICE(DATE(2026,1,1),DATE(2026,1,1),0.05)')?.error === '#NUM!')
  check('RRI 等效年增长率', closeM(evalLf('=RRI(10,1000,2000)'), Math.pow(2, 0.1) - 1))
  check('RRI 期数零 #NUM!', evalLf('=RRI(0,1000,2000)')?.error === '#NUM!')

  // --- v0.414 方向57：付息日历与应计利息 ---
  check('COUPPCD 到期日反推', closeM(evalLf('=COUPPCD(DATE(2026,5,15),DATE(2026,12,31),2,1)'), evalLf('=DATE(2025,12,31)')))
  check('COUPNCD 到期日反推', closeM(evalLf('=COUPNCD(DATE(2026,5,15),DATE(2026,12,31),2,1)'), evalLf('=DATE(2026,6,30)')))
  check('COUPDAYBS =135', evalLf('=COUPDAYBS(DATE(2026,5,15),DATE(2026,12,31),2,1)') === 135)
  check('COUPDAYSNC =46', evalLf('=COUPDAYSNC(DATE(2026,5,15),DATE(2026,12,31),2,1)') === 46)
  check('COUPDAYS =181', evalLf('=COUPDAYS(DATE(2026,5,15),DATE(2026,12,31),2,1)') === 181)
  check('COUPNUM =2', evalLf('=COUPNUM(DATE(2026,5,15),DATE(2026,12,31),2,1)') === 2)
  check('COUPDAYS 非法频率 #NUM!', evalLf('=COUPDAYS(DATE(2026,5,15),DATE(2026,12,31),3)')?.error === '#NUM!')
  check('COUPDAYS 日期倒置 #NUM!', evalLf('=COUPDAYS(DATE(2027,1,1),DATE(2026,12,31),2)')?.error === '#NUM!')
  check('ACCRINT 实际/实际', closeM(evalLf('=ACCRINT(DATE(2026,1,1),DATE(2026,6,30),DATE(2026,5,15),0.05,1000,2,1)'), 1000 * 0.05 * 134 / 180 / 2))
  check('ACCRINTM 到期一次付息', closeM(evalLf('=ACCRINTM(DATE(2026,1,1),DATE(2026,5,15),DATE(2026,12,31),0.05,1000,1)'), 1000 * 0.05 * 230 / 365))
  check('ISPMT 首期', closeM(evalLf('=ISPMT(0.1,1,12,100000)'), -10000))
  check('ISPMT 末期', closeM(evalLf('=ISPMT(0.1,12,12,100000)'), -10000 * (1 - 0.1 * 11 / 12)))
  check('PDURATION 等效期数', closeM(evalLf('=PDURATION(0.1,1000,2000)'), Math.log(2) / Math.log(1.1)))
  check('PDURATION 零利率 #NUM!', evalLf('=PDURATION(0,1000,2000)')?.error === '#NUM!')

  // --- v0.415 方向58：固定收益证券与小数报价 ---
  check('PRICE 付息日平价', closeM(evalLf('=PRICE(DATE(2026,6,30),DATE(2027,6,30),0.05,0.05,100,2,0)'), 100))
  check('YIELD 由平价回代票息', closeM(evalLf('=YIELD(DATE(2026,6,30),DATE(2027,6,30),0.05,100,100,2,0)'), 0.05))
  check('DURATION 两期马氏久期', closeM(evalLf('=DURATION(DATE(2026,6,30),DATE(2027,6,30),0.05,0.05,100,2,0)'), (0.5 * 2.5 / 1.025 + 102.5 / 1.025 ** 2) / 100))
  check('MDURATION 修正久期', closeM(evalLf('=MDURATION(DATE(2026,6,30),DATE(2027,6,30),0.05,0.05,100,2,0)'), (0.5 * 2.5 / 1.025 + 102.5 / 1.025 ** 2) / 100 / 1.025))
  check('YIELDMAT 到期收益率', closeM(evalLf('=YIELDMAT(DATE(2026,1,1),DATE(2027,1,1),DATE(2026,1,1),0.1,1000,1100,0)'), 0.1))
  check('YIELDDISC 贴现收益率', closeM(evalLf('=YIELDDISC(DATE(2026,1,1),DATE(2027,1,1),DATE(2026,1,1),0.1,1000,1100,0)'), 1 / 11))
  check('ODDFPRICE 不规则首期', (() => { const v = evalLf('=ODDFPRICE(DATE(2026,5,15),DATE(2027,3,31),DATE(2026,1,15),DATE(2026,7,15),0.05,0.05,100,2,1)'); return Number.isFinite(v) && v > 90 && v < 110 })())
  check('ODDFYIELD 正收益率回代', closeM(evalLf('=ODDFYIELD(DATE(2026,5,15),DATE(2027,3,31),DATE(2026,1,15),DATE(2026,7,15),0.05,ODDFPRICE(DATE(2026,5,15),DATE(2027,3,31),DATE(2026,1,15),DATE(2026,7,15),0.05,0.06,100,2,1),100,2,1)'), 0.06))
  check('DOLLARDE 小数转报价', closeM(evalLf('=DOLLARDE(1.125,8)'), 1.015625))
  check('DOLLARDE 半单位换算', closeM(evalLf('=DOLLARDE(1.5,2)'), 1.25))
  check('DOLLARFR 报价转小数', closeM(evalLf('=DOLLARFR(1.5,8)'), 5))
  check('DOLLARDE 分母截断', closeM(evalLf('=DOLLARDE(1.5,2.9)'), 1.25))
  check('DOLLARDE 零分母 #NUM!', evalLf('=DOLLARDE(1.5,0.5)')?.error === '#NUM!')
  check('PRICE 同日 #NUM!', evalLf('=PRICE(DATE(2026,1,1),DATE(2026,1,1),0.05,0.05,100,2,1)')?.error === '#NUM!')
  check('YIELD 负价格 #NUM!', evalLf('=YIELD(DATE(2026,1,1),DATE(2027,1,1),0.05,-1,100,2,1)')?.error === '#NUM!')
  check('PRICE 非法频率 #NUM!', evalLf('=PRICE(DATE(2026,1,1),DATE(2027,1,1),0.05,0.05,100,3,1)')?.error === '#NUM!')
  check('ODDFPRICE 首付息早于发行 #NUM!', evalLf('=ODDFPRICE(DATE(2026,5,15),DATE(2027,3,31),DATE(2026,7,15),DATE(2026,7,15),0.05,0.05,100,2,1)')?.error === '#NUM!')

  // --- v0.416 方向59：统计兼容族 ---
  check('MODE.SNGL 重复众数', closeM(evalLf('=MODE.SNGL(G1:G5)'), 2))
  check('PERCENTRANK.INC 插值', closeM(evalLf('=PERCENTRANK.INC(G1:G5,3)'), 0.625))
  check('PERCENTRANK.EXC 排除端点', closeM(evalLf('=PERCENTRANK.EXC(G1:G5,3)'), 0.416))
  check('PERCENTRANK.EXC 截断有效位', closeM(evalLf('=PERCENTRANK.EXC(G1:G5,3,5)'), 0.41666))
  check('PERCENTRANK.INC 最小端点', closeM(evalLf('=PERCENTRANK.INC(G1:G5,1)'), 0))
  check('PERCENTRANK.EXC 端点 #NUM!', evalLf('=PERCENTRANK.EXC(G1:G5,1)')?.error === '#NUM!')
  check('AVERAGEA 直接参数计逻辑与数字文本', closeM(evalLf('=AVERAGEA(1,TRUE,"5","abc")'), 7 / 3))
  check('AVERAGEA 区域忽略文本', closeM(evalLf('=AVERAGEA(I1:I5)'), 11 / 3))
  check('MAXA 区域计逻辑', closeM(evalLf('=MAXA(I1:I5)'), 10))
  check('MINA 区域计逻辑', closeM(evalLf('=MINA(I1:I5)'), 0))
  check('PROB 区间加权', closeM(evalLf('=PROB(G1:G2,J1:J2,1,2)'), 1.75))
  check('PROB 无命中为零', closeM(evalLf('=PROB(G1:G2,J1:J2,3,4)'), 0))
  check('PROB 概率越界 #NUM!', evalLf('=PROB(1,1.1,0,2)')?.error === '#NUM!')
  check('COVAR 总体协方差', closeM(evalLf('=COVAR(G1:G5,H1:H5)'), 6.96))
  check('PEARSON 等价 CORREL', closeM(evalLf('=PEARSON(G1:G5,H1:H5)'), evalLf('=CORREL(G1:G5,H1:H5)')))
  check('ISNONTEXT 数字为真', evalLf('=ISNONTEXT(1)') === true)
  check('ISNONTEXT 文本为假', evalLf('=ISNONTEXT("1")') === false)
  check('ISNONTEXT 错误为假', evalLf('=ISNONTEXT(1/0)') === false)
  check('ISNONTEXT 空白为真', evalLf('=ISNONTEXT(I10)') === true)
  check('AVERAGEA 空集 #DIV/0!', evalLf('=AVERAGEA("abc")')?.error === '#DIV/0!')

  // --- v0.417 方向60：数据库函数、SUBTOTAL/AGGREGATE 与 ISO 周数 ---
  check('DCOUNT 数值字段计数', evalLf('=DCOUNT(K1:M4,"Score",O1:O2)') === 2)
  check('DCOUNT 数字列号', evalLf('=DCOUNT(K1:M4,2,O1:O2)') === 2)
  check('DCOUNTA 非空字段计数', evalLf('=DCOUNTA(K1:M4,"Name",O1:O2)') === 2)
  check('DSUM 条件求和', evalLf('=DSUM(K1:M4,"Score",O1:O2)') === 30)
  check('DAVERAGE 条件均值', evalLf('=DAVERAGE(K1:M4,"Score",O1:O2)') === 15)
  check('DMAX 条件最大值', evalLf('=DMAX(K1:M4,"Score",O1:O2)') === 20)
  check('DMIN 条件最小值', evalLf('=DMIN(K1:M4,"Score",O1:O2)') === 10)
  check('DGET 通配符单记录', evalLf('=DGET(K1:M4,"Score",Q1:Q2)') === 20)
  check('数据库多行条件 OR', evalLf('=DAVERAGE(K1:M4,"Score",R1:S3)') === 20)
  check('DGET 多条记录 #NUM!', evalLf('=DGET(K1:M4,"Score",O1:O2)')?.error === '#NUM!')
  check('DGET 无记录 #VALUE!', evalLf('=DGET(K1:M4,"Score",T1:T2)')?.error === '#VALUE!')
  check('SUBTOTAL 均值', evalLf('=SUBTOTAL(1,B2:B5)') === 25)
  check('SUBTOTAL COUNT 忽略空白', evalLf('=SUBTOTAL(2,B2:B6)') === 2)
  // v0.428 修既有缺陷：SUBTOTAL 9/10/11=SUM/VAR/VARP，此前 9/10 误写成 VAR/VARP（旧断言按错语义锁自洽期望）
  check('SUBTOTAL 求和 =50', evalLf('=SUBTOTAL(9,B2:B5)') === 50)
  check('SUBTOTAL 样本方差 =50', closeM(evalLf('=SUBTOTAL(10,B2:B5)'), 50))
  check('SUBTOTAL 总体方差 =25', closeM(evalLf('=SUBTOTAL(11,B2:B5)'), 25))
  check('SUBTOTAL 非法代码 #VALUE!', evalLf('=SUBTOTAL(12,B2:B5)')?.error === '#VALUE!')
  check('AGGREGATE 忽略错误求和', evalLf('=AGGREGATE(9,6,U2:U4)') === 40)
  check('AGGREGATE VAR.S 忽略错误', closeM(evalLf('=AGGREGATE(10,6,U2:U4)'), 200))
  check('AGGREGATE VAR.P 忽略错误', closeM(evalLf('=AGGREGATE(11,6,U2:U4)'), 100))
  check('AGGREGATE MEDIAN 忽略错误', evalLf('=AGGREGATE(12,6,U2:U4)') === 20)
  check('AGGREGATE 不忽略错误', evalLf('=AGGREGATE(9,0,10,1/0,30)')?.error === '#DIV/0!')
  check('AGGREGATE LARGE 数组形式', evalLf('=AGGREGATE(14,6,U2:U4,2)') === 10)
  check('AGGREGATE PERCENTILE.INC', evalLf('=AGGREGATE(16,6,B2:B5,0.5)') === 25)
  check('ISOWEEKNUM 2026-01-01', evalLf('=ISOWEEKNUM(DATE(2026,1,1))') === 1)
  check('ISOWEEKNUM 跨年属于第53周', evalLf('=ISOWEEKNUM(DATE(2021,1,1))') === 53)

  // --- v0.428 方向71：条件统计 Excel 口径（通配符/不区分大小写/字典序/逻辑值/blank）---
  check('COUNTIF 通配符 a*', evalLf('=COUNTIF(A1:A3,"a*")') === 1)
  check('COUNTIF 通配符 ?a*', evalLf('=COUNTIF(A1:A3,"?a*")') === 1)
  check('COUNTIF 大小写不敏感', evalLf('=COUNTIF(A1:A3,"APPLE")') === 1)
  check('COUNTIF 文本字典序 >=b', evalLf('=COUNTIF(A1:A3,">=b")') === 2)
  check('COUNTIF 数字条件 >=4', evalLf('=COUNTIF(G1:G5,">=4")') === 2)
  check('COUNTIF 逻辑值条件 TRUE', evalLf('=COUNTIF(I2:I5,TRUE)') === 1)
  check('COUNTIF 空条件匹配空白格', evalLf('=COUNTIF(E4:E6,"")') === 3)
  check('SUMIF 通配符条件求和', evalLf('=SUMIF(A1:A3,"c*",B1:B3)') === 30)
  check('AVERAGEIF 大小写不敏感', evalLf('=AVERAGEIF(A1:A3,"apple",B1:B3)') === 10)
  check('MAXIFS 字典序条件', evalLf('=MAXIFS(B1:B3,A1:A3,">=b")') === 30)
  check('XLOOKUP match_mode=2 通配符', closeM(evalLf('=XLOOKUP("B*",A1:A3,B1:B3,"x",2)'), 20))
  check('XLOOKUP 通配符未命中 not_found', evalLf('=XLOOKUP("zz*",A1:A3,B1:B3,"x",2)') === 'x')
  check('XMATCH match_mode=2 通配符', evalLf('=XMATCH("c?*",A1:A3,2)') === 3)

  // --- v0.418 方向61：统计推断、A 系列兼容、XMATCH 与 WEIBULL.INV ---
  check('VARA 直接数字文本与逻辑值', closeM(evalLf('=VARA(1,2,3,"4",TRUE)'), 1.7))
  check('VARPA 总体分母', closeM(evalLf('=VARPA(1,2,3,"4",TRUE)'), 1.36))
  check('STDEVA 样本标准差', closeM(evalLf('=STDEVA(1,2,3,"4",TRUE)'), Math.sqrt(1.7)))
  check('STDEVPA 总体标准差', closeM(evalLf('=STDEVPA(1,2,3,"4",TRUE)'), Math.sqrt(1.36)))
  check('VARA 单值 #DIV/0!', evalLf('=VARA(TRUE)')?.error === '#DIV/0!')
  check('STDEVA 错误传播', evalLf('=STDEVA(NA())')?.error === '#N/A')
  check('Z.TEST 显式总体标准差', closeM(evalLf('=Z.TEST(B1:B3,10,10)'), 0.041632258331775196))
  check('Z.TEST 默认样本标准差', closeM(evalLf('=Z.TEST(B1:B3,10)'), 0.041632258331775196))
  check('Z.TEST sigma=0 #NUM!', evalLf('=Z.TEST(B1:B3,10,0)')?.error === '#NUM!')
  check('Z.TEST 空数组 #N/A', evalLf('=Z.TEST(X1:X1,10,10)')?.error === '#N/A')
  check('Z.TEST 单点已知 sigma', closeM(evalLf('=Z.TEST(B1:B1,10,10)'), 0.5))
  check('T.TEST 成对微软样例', closeM(evalLf('=T.TEST(AD1:AD9,AE1:AE9,2,1)'), 0.196016))
  check('T.TEST 等方差双样本', closeM(evalLf('=T.TEST(G1:G5,H1:H5,2,2)'), 0.2870111733004418))
  check('T.TEST 非等方差双样本', closeM(evalLf('=T.TEST(G1:G5,H1:H5,2,3)'), 0.2878384696823154))
  check('T.TEST tails 非法 #NUM!', evalLf('=T.TEST(G1:G5,H1:H5,3,2)')?.error === '#NUM!')
  check('T.TEST 成对长度不同 #N/A', evalLf('=T.TEST(G1:G5,H1:H4,2,1)')?.error === '#N/A')
  check('F.TEST 双尾方差比', closeM(evalLf('=F.TEST(G1:G5,H1:H5)'), 2 * Math.min(evalLf('=F.DIST.RT(7.8/10.8,4,4)'), 1 - evalLf('=F.DIST.RT(7.8/10.8,4,4)'))))
  check('F.TEST 微软文档样例', closeM(evalLf('=F.TEST(AF1:AF5,AG1:AG5)'), 0.6483178467861747))
  check('F.TEST 多余参数 #VALUE!', evalLf('=F.TEST(G1:G5,H1:H5,2)')?.error === '#VALUE!')
  check('F.TEST 样本不足 #DIV/0!', evalLf('=F.TEST(G1:G1,H1:H5)')?.error === '#DIV/0!')
  check('CHISQ.TEST χ²=5 df=2', closeM(evalLf('=CHISQ.TEST(V1:V3,W1:W3)'), Math.exp(-5)))
  check('CHISQ.TEST 维度不同 #N/A', evalLf('=CHISQ.TEST(V1:V3,W1:W2)')?.error === '#N/A')
  check('XMATCH 精确位置', evalLf('=XMATCH(4,G1:G5)') === 4)
  check('XMATCH 下一个较大项', evalLf('=XMATCH(4.5,G1:G5,1)') === 5)
  check('XMATCH 反向搜索', evalLf('=XMATCH(2,G1:G5,0,-1)') === 3)
  check('XMATCH 通配符', evalLf('=XMATCH("B*",A1:A3,2)') === 2)
  check('XMATCH 二维行优先', evalLf('=XMATCH(0.75,I1:J2)') === 4)
  check('XMATCH 未找到 #N/A', evalLf('=XMATCH(99,G1:G5)')?.error === '#N/A')
  check('WEIBULL.INV 中位数', closeM(evalLf('=WEIBULL.INV(0.5,2,10)'), 10 * Math.sqrt(Math.log(2))))
  check('WEIBULL.INV p=0', evalLf('=WEIBULL.INV(0,2,10)') === 0)
  check('WEIBULL.INV p=1 #NUM!', evalLf('=WEIBULL.INV(1,2,10)')?.error === '#NUM!')

  // --- v0.419 方向62：现代标量函数 ---
  check('PERCENTOF 子集占比', closeM(evalLf('=PERCENTOF(AK1:AK2,AK1:AK4)'), 0.3))
  check('PERCENTOF 全集占比', evalLf('=PERCENTOF(AK1:AK4,AK1:AK4)') === 1)
  check('PERCENTOF 零分母 #DIV/0!', evalLf('=PERCENTOF(AK1:AK2,AN1:AN1)')?.error === '#DIV/0!')
  check('SINPI 半周', evalLf('=SINPI(0.5)') === 1)
  check('SINPI 整周精确零', evalLf('=SINPI(1)') === 0)
  check('SINPI 负四分之一周', closeM(evalLf('=SINPI(-0.25)'), -Math.SQRT1_2))
  check('COSPI 整周', evalLf('=COSPI(1)') === -1)
  check('COSPI 半周精确零', evalLf('=COSPI(0.5)') === 0)
  check('COSPI 四分之一周', closeM(evalLf('=COSPI(0.25)'), Math.SQRT1_2))
  check('TANPI 四分之一周', evalLf('=TANPI(0.25)') === 1)
  check('TANPI 整周精确零', evalLf('=TANPI(1)') === 0)
  check('TANPI 奇点 #NUM!', evalLf('=TANPI(0.5)')?.error === '#NUM!')
  check('COMBINA(4,3)', evalLf('=COMBINA(4,3)') === 20)
  check('COMBINA(10,3)', evalLf('=COMBINA(10,3)') === 220)
  check('COMBINA 零选零', evalLf('=COMBINA(0,0)') === 1)
  check('COMBINA 截断取整', evalLf('=COMBINA(3.9,2.9)') === 6)
  check('COMBINA 越界 #NUM!', evalLf('=COMBINA(2,3)')?.error === '#NUM!')
  check('PERMUTATIONA(3,2)', evalLf('=PERMUTATIONA(3,2)') === 9)
  check('PERMUTATIONA(2,2)', evalLf('=PERMUTATIONA(2,2)') === 4)
  check('PERMUTATIONA 零底正指数 #NUM!', evalLf('=PERMUTATIONA(0,2)')?.error === '#NUM!')
  check('PERMUTATIONA 越界 #NUM!', evalLf('=PERMUTATIONA(3,4)')?.error === '#NUM!')
  check('STEYX 微软样例', closeM(evalLf('=STEYX(AI1:AI7,AJ1:AJ7)'), 3.3057189502100415))
  check('STEYX 长度不同 #N/A', evalLf('=STEYX(AI1:AI6,AJ1:AJ7)')?.error === '#N/A')
  check('STEYX 样本不足 #DIV/0!', evalLf('=STEYX(AI1:AI2,AJ1:AJ2)')?.error === '#DIV/0!')
  check('STEYX 完全拟合标准误为零', evalLf('=STEYX(AI1:AI4,AI1:AI4)') === 0)
  check('SKEW.P 微软样例', closeM(evalLf('=SKEW.P(AH1:AH10)'), 0.303193339354144))
  check('SKEW.P 直接数字文本与逻辑值', closeM(evalLf('=SKEW.P(1,"9",TRUE)'), Math.SQRT1_2))
  check('SKEW.P 区域忽略文本逻辑', evalLf('=SKEW.P(AL1:AL4)')?.error === '#DIV/0!')
  check('SKEW.P 常数 #DIV/0!', evalLf('=SKEW.P(1,1,1)')?.error === '#DIV/0!')
  check('KURT.P 总体超额峰度', closeM(evalLf('=KURT.P(AH1:AH10)'), -0.63132100690577))
  check('KURT.P 对称四点', closeM(evalLf('=KURT.P(1,2,3,4)'), -1.36))
  check('KURT.P 常数 #DIV/0!', evalLf('=KURT.P(1,1,1,1)')?.error === '#DIV/0!')
  check('ENCODEURL 整串编码', evalLf('=ENCODEURL(AM1)') === 'http%3A%2F%2Fcontoso.sharepoint.com%2FFinance%2FProfit%20%E5%92%8C%E9%81%97%E5%A4%B1%20Statement.xlsx')
  check('ENCODEURL UTF-8', evalLf('=ENCODEURL("a b/中")') === 'a%20b%2F%E4%B8%AD')
  check('ENCODEURL 错误传播', evalLf('=ENCODEURL(NA())')?.error === '#N/A')
  check('SINPI 多余参数 #VALUE!', evalLf('=SINPI(1,2)')?.error === '#VALUE!')
  check('COMBINA 负数 #NUM!', evalLf('=COMBINA(-1,2)')?.error === '#NUM!')

  // --- v0.420 方向63：数据库族收尾与统计兼容旧名 ---
  check('DPRODUCT 条件乘积', evalLf('=DPRODUCT(K1:M4,"Score",O1:O2)') === 200)
  check('DPRODUCT 数字列号', evalLf('=DPRODUCT(K1:M4,2,O1:O2)') === 200)
  check('DVAR 条件样本方差', closeM(evalLf('=DVAR(K1:M4,"Score",O1:O2)'), 50))
  check('DVARP 条件总体方差', closeM(evalLf('=DVARP(K1:M4,"Score",O1:O2)'), 25))
  check('DSTDEV 条件样本标准差', closeM(evalLf('=DSTDEV(K1:M4,"Score",O1:O2)'), Math.sqrt(50)))
  check('DSTDEVP 条件总体标准差', evalLf('=DSTDEVP(K1:M4,"Score",O1:O2)') === 5)
  check('DPRODUCT 单记录', evalLf('=DPRODUCT(K1:M4,"Score",Q1:Q2)') === 20)
  check('DVAR 单记录 #DIV/0!', evalLf('=DVAR(K1:M4,"Score",Q1:Q2)')?.error === '#DIV/0!')
  check('DVARP 单记录总体方差', evalLf('=DVARP(K1:M4,"Score",Q1:Q2)') === 0)
  check('DSTDEV 单记录 #DIV/0!', evalLf('=DSTDEV(K1:M4,"Score",Q1:Q2)')?.error === '#DIV/0!')
  check('DSTDEVP 单记录总体标准差', evalLf('=DSTDEVP(K1:M4,"Score",Q1:Q2)') === 0)
  check('DPRODUCT 无命中返回 0', evalLf('=DPRODUCT(K1:M4,"Score",T1:T2)') === 0)
  check('DVAR 无命中 #DIV/0!', evalLf('=DVAR(K1:M4,"Score",T1:T2)')?.error === '#DIV/0!')
  check('DVARP 无命中 #DIV/0!', evalLf('=DVARP(K1:M4,"Score",T1:T2)')?.error === '#DIV/0!')
  check('DSTDEV 无命中 #DIV/0!', evalLf('=DSTDEV(K1:M4,"Score",T1:T2)')?.error === '#DIV/0!')
  check('DSTDEVP 无命中 #DIV/0!', evalLf('=DSTDEVP(K1:M4,"Score",T1:T2)')?.error === '#DIV/0!')
  check('DPRODUCT 字段不存在 #VALUE!', evalLf('=DPRODUCT(K1:M4,"Missing",O1:O2)')?.error === '#VALUE!')
  check('BETAINV 与 BETA.INV 一致', closeM(evalLf('=BETAINV(0.5,2,3)'), evalLf('=BETA.INV(0.5,2,3)')))
  check('BETAINV 自定义区间', closeM(evalLf('=BETAINV(0.25,2,3,0,2)'), evalLf('=BETA.INV(0.25,2,3,0,2)')))
  check('BETAINV p=0 #NUM!', evalLf('=BETAINV(0,2,3)')?.error === '#NUM!')
  check('BETAINV 非数字 #VALUE!', evalLf('=BETAINV("a",2,3)')?.error === '#VALUE!')
  check('ZTEST 均值对称', evalLf('=ZTEST(B1:B3,20,10)') === 0.5)
  check('ZTEST 空数组 #N/A', evalLf('=ZTEST(X1:X1,20,5)')?.error === '#N/A')
  check('TTEST 成对微软样例', closeM(evalLf('=TTEST(AD1:AD9,AE1:AE9,2,1)'), 0.196016))
  check('TTEST 长度不同 #N/A', evalLf('=TTEST(AD1:AD8,AE1:AE9,2,1)')?.error === '#N/A')
  check('FTEST 微软文档样例', closeM(evalLf('=FTEST(AF1:AF5,AG1:AG5)'), 0.6483178467861747))
  check('FTEST 多余参数 #VALUE!', evalLf('=FTEST(AF1:AF5,AG1:AG5,2)')?.error === '#VALUE!')
  check('CHITEST χ²=10 df=2', closeM(evalLf('=CHITEST(V1:V3,W1:W3)'), Math.exp(-5)))
  check('CHITEST 维度不同 #N/A', evalLf('=CHITEST(V1:V3,W1:W2)')?.error === '#N/A')

  // --- v0.421 方向64：兼容旧名、逻辑常量、到期日债券、法式折旧与单位换算 ---
  check('TRUE() 返回 TRUE', evalLf('=TRUE()') === true)
  check('FALSE() 返回 FALSE', evalLf('=FALSE()') === false)
  check('TRUE 带参 #VALUE!', evalLf('=TRUE(1)')?.error === '#VALUE!')
  check('CONCATENATE 拼接', evalLf('=CONCATENATE("a",1,TRUE)') === 'a1TRUE')
  check('TINV 双尾往返', closeM(evalLf('=2*T.DIST.RT(TINV(0.054644927,10),10)'), 0.054644927))
  check('TINV 与 T.INV.2T 一致', closeM(evalLf('=TINV(0.054644927,10)'), evalLf('=T.INV.2T(0.054644927,10)')))
  check('FINV 与 F.INV.RT 一致', closeM(evalLf('=FINV(0.4,4,6)'), evalLf('=F.INV.RT(0.4,4,6)')))
  check('GAMMALN.PRECISE(4)=ln6', closeM(evalLf('=GAMMALN.PRECISE(4)'), Math.log(6)))
  check('GAMMALN.PRECISE(0) #NUM!', evalLf('=GAMMALN.PRECISE(0)')?.error === '#NUM!')
  // 微软文档显示 99.984497，公式精确值 99.9844989，显示舍入差 1.9e-6，用 2e-6 容差。
  check('PRICEMAT 微软样例省略 basis', Math.abs(evalLf('=PRICEMAT(DATE(2008,2,15),DATE(2008,4,13),DATE(2007,11,11),0.061,0.061)') - 99.984497) < 2e-6)
  check('PRICEMAT 显式 basis0', closeM(evalLf('=PRICEMAT(DATE(2008,2,15),DATE(2008,4,13),DATE(2007,11,11),0.061,0.061,0)'), evalLf('=PRICEMAT(DATE(2008,2,15),DATE(2008,4,13),DATE(2007,11,11),0.061,0.061)')))
  check('PRICEMAT 结算晚于到期 #NUM!', evalLf('=PRICEMAT(DATE(2008,4,13),DATE(2008,2,15),DATE(2007,11,11),0.061,0.061)')?.error === '#NUM!')
  check('PRICEMAT 发行晚于结算 #NUM!', evalLf('=PRICEMAT(DATE(2008,2,15),DATE(2008,4,13),DATE(2008,2,20),0.061,0.061)')?.error === '#NUM!')
  check('AMORLINC 首期按比例', closeM(evalLf('=AMORLINC(2400,DATE(2008,8,19),DATE(2008,12,31),300,0,0.15,1)'), 360 * 134 / 366))
  check('AMORLINC 第一完整期 360', evalLf('=AMORLINC(2400,DATE(2008,8,19),DATE(2008,12,31),300,1,0.15,1)') === 360)
  check('AMORLINC 末期补齐', closeM(evalLf('=AMORLINC(2400,DATE(2008,8,19),DATE(2008,12,31),300,6,0.15,1)'), 2100 - 360 * 134 / 366 - 5 * 360))
  check('AMORLINC 超寿命期 0', evalLf('=AMORLINC(2400,DATE(2008,8,19),DATE(2008,12,31),300,7,0.15,1)') === 0)
  check('AMORLINC 购入晚于首期末 #NUM!', evalLf('=AMORLINC(2400,DATE(2008,12,31),DATE(2008,8,19),300,1,0.15,1)')?.error === '#NUM!')
  check('AMORLINC 残值大于成本 #NUM!', evalLf('=AMORLINC(2400,DATE(2008,8,19),DATE(2008,12,31),2500,1,0.15,1)')?.error === '#NUM!')
  check('AMORDEGRC 首期 330', closeM(evalLf('=AMORDEGRC(2400,DATE(2008,8,19),DATE(2008,12,31),300,0,0.15,1)'), 330))
  check('AMORDEGRC 第一期 776', closeM(evalLf('=AMORDEGRC(2400,DATE(2008,8,19),DATE(2008,12,31),300,1,0.15,1)'), 776))
  check('AMORDEGRC 第二期 485', closeM(evalLf('=AMORDEGRC(2400,DATE(2008,8,19),DATE(2008,12,31),300,2,0.15,1)'), 485))
  check('AMORDEGRC 倒数第二期对半', closeM(evalLf('=AMORDEGRC(2400,DATE(2008,8,19),DATE(2008,12,31),300,6,0.15,1)'), 158))
  check('AMORDEGRC 最后期后 0', evalLf('=AMORDEGRC(2400,DATE(2008,8,19),DATE(2008,12,31),300,7,0.15,1)') === 0)
  check('AMORDEGRC 寿命 2 年 #NUM!', evalLf('=AMORDEGRC(2400,DATE(2008,8,19),DATE(2008,12,31),300,1,0.5,1)')?.error === '#NUM!')
  check('AMORDEGRC 寿命 4.5 年 #NUM!', evalLf('=AMORDEGRC(2400,DATE(2008,8,19),DATE(2008,12,31),300,1,2/9,1)')?.error === '#NUM!')
  check('CONVERT 磅到千克', closeM(evalLf('=CONVERT(1,"lbm","kg")'), 0.45359237))
  check('CONVERT 公里到英里', closeM(evalLf('=CONVERT(100,"km","mi")'), 62.13711922373337))
  check('CONVERT 摄氏到华氏', closeM(evalLf('=CONVERT(100,"C","F")'), 212))
  check('CONVERT 开尔文到摄氏', closeM(evalLf('=CONVERT(1,"K","C")'), -272.15))
  check('CONVERT 比特到字节', evalLf('=CONVERT(64,"bit","byte")') === 8)
  check('CONVERT 跨维度 #N/A', evalLf('=CONVERT(1,"m","s")')?.error === '#N/A')
  check('CONVERT 未知单位 #N/A', evalLf('=CONVERT(1,"foo","m")')?.error === '#N/A')
  check('CONVERT 非前缀单位 #N/A', evalLf('=CONVERT(1,"mi","kmi")')?.error === '#N/A')

  // --- v0.422 方向65：B 族字节文本、ECMA.CEILING 与末期付息债券 ---
  // 字节模型：CJK 区段 2 字节、其余 1 字节；部分字节按 Excel/LO 惯例以半角空格呈现。
  check('LENB 汉字 2 字节', evalLf('=LENB("東京都")') === 6)
  check('LENB 混合', evalLf('=LENB("AB日本")') === 6)
  check('LENB ASCII', evalLf('=LENB("abc")') === 3)
  check('LENB 全角空格 2 字节', evalLf('=LENB("　")') === 2)
  check('LEFTB 完整字符', evalLf('=LEFTB("東京都",4)') === '東京')
  check('LEFTB 半字节补空格', evalLf('=LEFTB("東京都",3)') === '東 ')
  check('LEFTB 缺省 1 字节空格', evalLf('=LEFTB("東京都")') === ' ')
  check('LEFTB 0 字节空串', evalLf('=LEFTB("東京都",0)') === '')
  check('RIGHTB 完整字符', evalLf('=RIGHTB("東京都",4)') === '京都')
  check('RIGHTB 半字节补空格', evalLf('=RIGHTB("東京都",3)') === ' 都')
  check('MIDB 字节窗', evalLf('=MIDB("東京都",1,4)') === '東京')
  check('MIDB 起点对齐', evalLf('=MIDB("東京都",3,2)') === '京')
  check('MIDB 窗内不完整跳过', evalLf('=MIDB("東京都",2,2)') === '  ')
  check('MIDB 起点 0 #VALUE!', evalLf('=MIDB("東京都",0,4)')?.error === '#VALUE!')
  check('REPLACEB 字节窗替换', evalLf('=REPLACEB("東京都",3,2,"X")') === '東X都')
  check('REPLACEB 汉字样例', evalLf('=REPLACEB("动态数据",1,4,"超")') === '超数据')
  check('REPLACEB 窗越界 #VALUE!', evalLf('=REPLACEB("東京都",1,9,"X")')?.error === '#VALUE!')
  check('FINDB 字节位置', evalLf('=FINDB("爱好者","电脑爱好者")') === 5)
  check('FINDB 起点 2 得 3', evalLf('=FINDB("京","東京都",2)') === 3)
  check('FINDB 区分大小写', evalLf('=FINDB("a","ABC")')?.error === '#VALUE!')
  check('FINDB 起点越界 #VALUE!', evalLf('=FINDB("京","東京都",7)')?.error === '#VALUE!')
  check('SEARCHB 不区分大小写', evalLf('=SEARCHB("B","abc")') === 2)
  check('SEARCHB 未找到 #VALUE!', evalLf('=SEARCHB("x","abc")')?.error === '#VALUE!')
  check('ECMA.CEILING 与 CEILING 同义', closeM(evalLf('=ECMA.CEILING(-2.5,-2)'), evalLf('=CEILING(-2.5,-2)')))
  check('ECMA.CEILING 负数正 sig 朝零', evalLf('=ECMA.CEILING(-2.5,1)') === -2)
  check('ECMA.CEILING 负数负 sig 远离零', evalLf('=ECMA.CEILING(-2.5,-2)') === -4)
  check('ECMA.CEILING significance 0 #DIV/0!', evalLf('=ECMA.CEILING(1,0)')?.error === '#DIV/0!')
  // 微软官方样例（DAX 文档 15 位全精度 99.8782860147213；ODDLYIELD 0.04519 显示值）
  check('ODDLPRICE 微软样例', closeM(evalLf('=ODDLPRICE(DATE(2008,2,7),DATE(2008,6,15),DATE(2007,10,15),0.0375,0.0405,100,2,0)'), 99.8782860147213))
  check('ODDLPRICE basis 省略默认 0', closeM(evalLf('=ODDLPRICE(DATE(2008,2,7),DATE(2008,6,15),DATE(2007,10,15),0.0375,0.0405,100,2)'), evalLf('=ODDLPRICE(DATE(2008,2,7),DATE(2008,6,15),DATE(2007,10,15),0.0375,0.0405,100,2,0)')))
  check('ODDLYIELD 微软样例', closeM(evalLf('=ODDLYIELD(DATE(2008,4,20),DATE(2008,6,15),DATE(2007,12,24),0.0375,99.875,100,2,0)'), 0.045192235629169))
  check('ODDLPRICE 日期倒序 #NUM!', evalLf('=ODDLPRICE(DATE(2008,6,15),DATE(2008,2,7),DATE(2007,10,15),0.0375,0.0405,100,2,0)')?.error === '#NUM!')
  check('ODDLPRICE last 晚于结算 #NUM!', evalLf('=ODDLPRICE(DATE(2008,2,7),DATE(2008,6,15),DATE(2008,2,20),0.0375,0.0405,100,2,0)')?.error === '#NUM!')
  check('ODDLPRICE 负收益率 #NUM!', evalLf('=ODDLPRICE(DATE(2008,2,7),DATE(2008,6,15),DATE(2007,10,15),0.0375,-0.01,100,2,0)')?.error === '#NUM!')
  check('ODDLPRICE 零清偿 #NUM!', evalLf('=ODDLPRICE(DATE(2008,2,7),DATE(2008,6,15),DATE(2007,10,15),0.0375,0.0405,0,2,0)')?.error === '#NUM!')
  check('ODDLPRICE 频率 3 #NUM!', evalLf('=ODDLPRICE(DATE(2008,2,7),DATE(2008,6,15),DATE(2007,10,15),0.0375,0.0405,100,3,0)')?.error === '#NUM!')
  check('ODDLYIELD 零价格 #NUM!', evalLf('=ODDLYIELD(DATE(2008,4,20),DATE(2008,6,15),DATE(2007,12,24),0.0375,0,100,2,0)')?.error === '#NUM!')

  // --- v0.423 方向66：全半角、泰文泰铢、注音、固定美元/欧元与 REGEX 族 ---
  check('ASC 微软样例全角拉丁', evalLf('=ASC("ＥＸＣＥＬ")') === 'EXCEL')
  check('ASC 全角数字', evalLf('=ASC("１２３")') === '123')
  check('ASC 全角空格→半角', evalLf('=ASC("　")') === ' ')
  check('ASC 全角符号', evalLf('=ASC("＃＄％")') === '#$%')
  check('ASC 片假名→半角', evalLf('=ASC("カタカナ")') === 'ｶﾀｶﾅ')
  check('ASC 濁音拆记号', evalLf('=ASC("ガ")') === 'ｶﾞ')
  check('ASC 半濁音拆记号', evalLf('=ASC("パ")') === 'ﾊﾟ')
  check('ASC ヴ拆记号', evalLf('=ASC("ヴ")') === 'ｳﾞ')
  check('ASC ヶ→ｹ', evalLf('=ASC("ヶ")') === 'ｹ')
  check('ASC 标点→半角', evalLf('=ASC("、")') === '､')
  check('ASC 长音→半角', evalLf('=ASC("ー")') === 'ｰ')
  check('ASC 汉字保留', evalLf('=ASC("漢字")') === '漢字')
  check('JIS 拉丁→全角', evalLf('=JIS("EXCEL")') === 'ＥＸＣＥＬ')
  check('JIS 数字→全角', evalLf('=JIS("123")') === '１２３')
  check('JIS 空格→全角', evalLf('=JIS(" ")') === '　')
  check('JIS 濁音合并', evalLf('=JIS("ｶﾞ")') === 'ガ')
  check('JIS 半濁音合并', evalLf('=JIS("ﾊﾟ")') === 'パ')
  check('JIS ウﾞ→ヴ', evalLf('=JIS("ｳﾞ")') === 'ヴ')
  check('JIS 标点→全角', evalLf('=JIS("､")') === '、')
  check('DBCS 与 JIS 同义', evalLf('=DBCS("EXCEL")') === evalLf('=JIS("EXCEL")'))
  check('全半角往返无损', evalLf('=JIS(ASC("カタカナガパヴ"))') === 'カタカナガパヴ')
  check('BAHTTEXT 微软样例', evalLf('=BAHTTEXT(1234)') === 'หนึ่งพันสองร้อยสามสิบสี่บาทถ้วน')
  check('BAHTTEXT 零铢', evalLf('=BAHTTEXT(0)') === 'ศูนย์บาทถ้วน')
  check('BAHTTEXT ยี่สิบเอ็ด', evalLf('=BAHTTEXT(21.25)') === 'ยี่สิบเอ็ดบาทยี่สิบห้าสตางค์')
  check('BAHTTEXT 负数 ลบ', evalLf('=BAHTTEXT(-15.5)') === 'ลบสิบห้าบาทห้าสิบสตางค์')
  check('BAHTTEXT 纯萨当', evalLf('=BAHTTEXT(0.5)') === 'ห้าสิบสตางค์')
  check('BAHTTEXT 舍入到萨当', evalLf('=BAHTTEXT(1.999)') === 'สองบาทถ้วน')
  check('BAHTTEXT 百位เอ็ด', evalLf('=BAHTTEXT(101)') === 'หนึ่งร้อยเอ็ดบาทถ้วน')
  check('BAHTTEXT ล้าน分组', evalLf('=BAHTTEXT(11000000)') === 'สิบเอ็ดล้านบาทถ้วน')
  check('BAHTTEXT ล้านล้าน', evalLf('=BAHTTEXT(1000000000000)') === 'หนึ่งล้านล้านบาทถ้วน')
  check('BAHTTEXT 非数字 #VALUE!', evalLf('=BAHTTEXT("abc")')?.error === '#VALUE!')
  check('PHONETIC 文本直通', evalLf('=PHONETIC("東京都")') === '東京都')
  check('PHONETIC 数字文本化', evalLf('=PHONETIC(123)') === '123')
  check('USDOLLAR 正数 $', evalLf('=USDOLLAR(1)') === '$1.00')
  check('USDOLLAR 千分位', evalLf('=USDOLLAR(1234.567)') === '$1,234.57')
  check('USDOLLAR 负数括号', evalLf('=USDOLLAR(-1234.567,1)') === '($1,234.6)')
  check('EUROCONVERT EUR→FRF 显示位', closeM(evalLf('=EUROCONVERT(1.47,"EUR","FRF")'), 9.64))
  check('EUROCONVERT full_precision', closeM(evalLf('=EUROCONVERT(1.47,"EUR","FRF",TRUE)'), 9.6425679))
  check('EUROCONVERT FRF→DEM 三角', closeM(evalLf('=EUROCONVERT(1,"FRF","DEM")'), 0.3))
  check('EUROCONVERT 三角精度 3 位', closeM(evalLf('=EUROCONVERT(1,"FRF","DEM",TRUE,3)'), 0.29728616))
  check('EUROCONVERT EUR→DEM 无三角舍入', closeM(evalLf('=EUROCONVERT(1,"EUR","DEM",FALSE,3)'), 1.96))
  check('EUROCONVERT 同币直通', closeM(evalLf('=EUROCONVERT(5,"FRF","FRF")'), 5))
  check('EUROCONVERT ITL→EUR', closeM(evalLf('=EUROCONVERT(100,"EUR","ITL")'), 193627))
  check('EUROCONVERT 非欧币 #VALUE!', evalLf('=EUROCONVERT(1,"EUR","USD")')?.error === '#VALUE!')
  check('EUROCONVERT 代码小写', closeM(evalLf('=EUROCONVERT(1,"frf","dem")'), evalLf('=EUROCONVERT(1,"FRF","DEM")')))
  check('EUROCONVERT 三角精度 <3 #VALUE!', evalLf('=EUROCONVERT(1,"EUR","DEM",FALSE,2)')?.error === '#VALUE!')
  check('REGEXTEST 有匹配', evalLf('=REGEXTEST("alfalfa","a")') === true)
  check('REGEXTEST 大小写区分', evalLf('=REGEXTEST("alfalfa","[A-Z]")') === false)
  check('REGEXTEST 不区分开关', evalLf('=REGEXTEST("alfalfa","[A-Z]",1)') === true)
  check('REGEXTEST 非法模式 #VALUE!', evalLf('=REGEXTEST("alfalfa","(")')?.error === '#VALUE!')
  check('REGEXEXTRACT 首个匹配', evalLf('=REGEXEXTRACT("DylanWilliams","[A-Z][a-z]+")') === 'Dylan')
  check('REGEXEXTRACT 单匹配数组降级', evalLf('=REGEXEXTRACT("Dylan","[A-Z][a-z]+",1)') === 'Dylan')
  check('REGEXEXTRACT 多匹配数组 #VALUE!', evalLf('=REGEXEXTRACT("DylanWilliams","[A-Z][a-z]+",1)')?.error === '#VALUE!')
  check('REGEXEXTRACT 单捕获组', evalLf('=REGEXEXTRACT("DylanWilliams","([A-Z][a-z]+)",2)') === 'Dylan')
  check('REGEXEXTRACT 多捕获组 #VALUE!', evalLf('=REGEXEXTRACT("DylanWilliams","([A-Z][a-z]+)([A-Z][a-z]+)",2)')?.error === '#VALUE!')
  check('REGEXEXTRACT 无匹配 #N/A', evalLf('=REGEXEXTRACT("abc","[0-9]+")')?.error === '#N/A')
  check('REGEXREPLACE 微软 $n 引用', evalLf('=REGEXREPLACE("SoniaBrown","([A-Z][a-z]+)([A-Z][a-z]+)","$2, $1")') === 'Brown, Sonia')
  check('REGEXREPLACE 全部替换', evalLf('=REGEXREPLACE("a-b-c","-","+")') === 'a+b+c')
  check('REGEXREPLACE 第 n 个', evalLf('=REGEXREPLACE("a-b-c","-","+",2)') === 'a-b+c')
  check('REGEXREPLACE 倒数第 n', evalLf('=REGEXREPLACE("a-b-c","-","+",-1)') === 'a-b+c')
  check('REGEXREPLACE 超界原样', evalLf('=REGEXREPLACE("a-b-c","-","+",9)') === 'a-b-c')
  check('REGEXREPLACE 不区分大小写', evalLf('=REGEXREPLACE("ABC","b","x",0,1)') === 'AxC')

  // --- v0.424 方向67：INFO / HYPERLINK / MDETERM / FILTERXML / WEBSERVICE 桩与 Cube 族 #N/A ---
  check('INFO recalc', evalLf('=INFO("recalc")') === 'Automatic')
  check('INFO release', evalLf('=INFO("release")') === '16.0')
  check('INFO directory', evalLf('=INFO("directory")') === '/')
  check('INFO origin', evalLf('=INFO("origin")') === '$A$1')
  check('INFO numfile ≥1', evalLf('=INFO("numfile")') >= 1)
  check('INFO system', typeof evalLf('=INFO("system")') === 'string')
  check('INFO osversion 非空', typeof evalLf('=INFO("osversion")') === 'string' && evalLf('=INFO("osversion")').length > 0)
  check('INFO 未知键 #VALUE!', evalLf('=INFO("bogus")')?.error === '#VALUE!')
  check('HYPERLINK 无别名显示链接', evalLf('=HYPERLINK("http://x.com")') === 'http://x.com')
  check('HYPERLINK 别名显示别名', evalLf('=HYPERLINK("http://x.com","Click")') === 'Click')
  check('HYPERLINK 数字布尔文本化', evalLf('=HYPERLINK(1)') === '1' && evalLf('=HYPERLINK(TRUE)') === 'TRUE')
  check('HYPERLINK 别名保留数值', evalLf('=HYPERLINK("http://x.com",5)') === 5)
  const mf = await makeXlsx()
  run(['write', mf, 'Sheet1', 'A1:B2', JSON.stringify([[1, 2], [3, 4]])])
  run(['write', mf, 'Sheet1', 'A5:C7', JSON.stringify([[1, 2, 3], [4, 5, 6], [7, 8, 10]])])
  run(['write', mf, 'Sheet1', 'E1:F2', JSON.stringify([[1, 2], [2, 4]])])
  const evalMf = (f) => JSON.parse(run(['eval', mf, 'Sheet1', f]).stdout || '{}').result
  check('MDETERM 2x2 = -2', closeM(evalMf('=MDETERM(A1:B2)'), -2))
  check('MDETERM 3x3 = -3', closeM(evalMf('=MDETERM(A5:C7)'), -3))
  check('MDETERM 奇异 = 0', closeM(evalMf('=MDETERM(E1:F2)'), 0))
  check('MDETERM 标量', evalMf('=MDETERM(7)') === 7)
  check('MDETERM 非方阵 #VALUE!', evalMf('=MDETERM(A1:B3)')?.error === '#VALUE!')
  check('MDETERM 含空格 #VALUE!', evalMf('=MDETERM(E5:F6)')?.error === '#VALUE!')
  check('FILTERXML 元素路径文本', evalLf('=FILTERXML("<a><b>hello</b></a>","//a/b")') === 'hello')
  check('FILTERXML 数值文本转数值', closeM(evalLf('=FILTERXML("<a><b>5.95</b></a>","//a/b")'), 5.95))
  check('FILTERXML 位置谓词', closeM(evalLf('=FILTERXML("<a><i>1</i><i>2</i><i>3</i></a>","//i[2]")'), 2))
  check('FILTERXML last()', closeM(evalLf('=FILTERXML("<a><i>1</i><i>2</i><i>3</i></a>","//i[last()]")'), 3))
  check('FILTERXML 属性提取', evalLf('=FILTERXML("<a><rc title=\'Alpha\'/><rc title=\'Beta\'/></a>","//rc/@title")') === 'Alpha')
  check('FILTERXML 属性条件谓词', evalLf('=FILTERXML("<a><rc title=\'Alpha\'/><rc title=\'Beta\'/></a>","//rc[@title=\'Beta\']/@title")') === 'Beta')
  check('FILTERXML 子元素条件谓词', closeM(evalLf('=FILTERXML("<a><b><n>X</n><p>1</p></b><b><n>Y</n><p>2</p></b></a>","//b[n=\'Y\']/p")'), 2))
  check('FILTERXML 通配', closeM(evalLf('=FILTERXML("<a><b>7</b><c>8</c></a>","//a/*")'), 7))
  check('FILTERXML 文本节点', evalLf('=FILTERXML("<a>hi</a>","//a/text()")') === 'hi')
  check('FILTERXML 实体解码', evalLf('=FILTERXML("<a>x &amp; y &lt;z&gt;</a>","//a")') === 'x & y <z>')
  check('FILTERXML CDATA', evalLf('=FILTERXML("<a><![CDATA[<raw>&]]></a>","//a")') === '<raw>&')
  check('FILTERXML 无效 XML #VALUE!', evalLf('=FILTERXML("<a><b></a>","//a")')?.error === '#VALUE!')
  check('FILTERXML 无匹配 #VALUE!', evalLf('=FILTERXML("<a>1</a>","//b")')?.error === '#VALUE!')
  check('FILTERXML 无效命名空间前缀 #VALUE!', evalLf('=FILTERXML("<p:a>1</p:a>","//a")')?.error === '#VALUE!')
  check('FILTERXML 合法命名空间前缀', closeM(evalLf('=FILTERXML("<r xmlns:p=\'urn:x\'><p:a>9</p:a></r>","//a")'), 9))
  check('FILTERXML 不支持谓词函数 #VALUE!', evalLf('=FILTERXML("<a>1</a>","//a[contains(.,\'1\')]")')?.error === '#VALUE!')
  check('WEBSERVICE 无网络 #VALUE!', evalLf('=WEBSERVICE("http://example.com")')?.error === '#VALUE!')
  check('CUBEMEMBER 无连接 #N/A', evalLf('=CUBEMEMBER("c","[D].[A]")')?.error === '#N/A')
  check('CUBEVALUE 无连接 #N/A', evalLf('=CUBEVALUE("c")')?.error === '#N/A')
  check('CUBESET 无连接 #N/A', evalLf('=CUBESET("c","s")')?.error === '#N/A')
  check('CUBESETCOUNT 无连接 #N/A', evalLf('=CUBESETCOUNT("s")')?.error === '#N/A')
  check('CUBERANKEDMEMBER 无连接 #N/A', evalLf('=CUBERANKEDMEMBER("c","s",1)')?.error === '#N/A')
  check('CUBEMEMBERPROPERTY 无连接 #N/A', evalLf('=CUBEMEMBERPROPERTY("c","m","p")')?.error === '#N/A')
  check('CUBEKPIMEMBER 无连接 #N/A', evalLf('=CUBEKPIMEMBER("c","k",1)')?.error === '#N/A')
  check('CUBEMEMBER 参数不足 #VALUE!', evalLf('=CUBEMEMBER("c")')?.error === '#VALUE!')

  // --- v0.425 方向68：FORECAST.ETS 族（AAA 指数平滑、季节检测、预测区间与统计量） ---
  const ef = await makeXlsx()
  const wcol = (col, vals) => {
    const r = run(['write', ef, 'Sheet1', `${col}1:${col}${vals.length}`, JSON.stringify(vals.map((v) => [v]))])
    if (r.status !== 0) throw new Error(`write ${col}: ${(r.stderr || '').slice(0, 200)}`)
  }
  const evalEf = (f) => JSON.parse(run(['eval', ef, 'Sheet1', f]).stdout || '{}').result
  const efSeason = [4, -2, 7, -9]
  wcol('A', Array.from({ length: 20 }, (_, i) => 3 + 2 * (i + 1)))
  wcol('B', Array.from({ length: 20 }, (_, i) => i + 1))
  wcol('C', Array.from({ length: 24 }, (_, i) => 3 + 2 * (i + 1) + efSeason[i % 4]))
  wcol('D', Array.from({ length: 24 }, (_, i) => i + 1))
  const efSerial = (y, m, d) => (Date.UTC(y, m - 1, d) - Date.UTC(1899, 11, 30)) / 86400000
  wcol('E', Array.from({ length: 24 }, (_, i) => 100 + 5 * i))
  wcol('F', Array.from({ length: 24 }, (_, i) => efSerial(2024 + Math.floor(i / 12), (i % 12) + 1, 1)))
  const efGapsT = [1, 2, 4, 5, 6, 8, 9, 10]
  wcol('G', efGapsT.map((t) => 10 * t))
  wcol('H', efGapsT)
  wcol('I', [2, 3, 5, 6, 8, 10])
  wcol('J', [1, 2, 2, 3, 4, 5])
  wcol('M', Array.from({ length: 48 }, (_, i) => 3 + 2 * (i + 1) + efSeason[i % 4] + (((i + 1) * 37) % 11 - 5) * 0.4))
  wcol('N', Array.from({ length: 48 }, (_, i) => i + 1))
  wcol('X', [1, 2, 3, 4, 5, 6])
  run(['write', ef, 'Sheet1', 'Y1:Y3', JSON.stringify([[10], [20], [30]])])
  run(['write', ef, 'Sheet1', 'Y5:Y6', JSON.stringify([[50], [60]])])
  wcol('Z', [1, 2, 3])
  wcol('AA', [1, 2, 4.5])
  wcol('AB', [1, 2, 3])
  wcol('AC', [1, 2, 20])
  check('FORECAST.ETS 直线外推', closeM(evalEf('=FORECAST.ETS(25,A1:A20,B1:B20)'), 53))
  check('FORECAST.ETS 小数步插值', closeM(evalEf('=FORECAST.ETS(20.5,A1:A20,B1:B20,0)'), 44))
  check('FORECAST.ETS.SEASONALITY 直线无季节', evalEf('=FORECAST.ETS.SEASONALITY(A1:A20,B1:B20)') === 0)
  check('FORECAST.ETS.CONFINT 直线零区间', closeM(evalEf('=FORECAST.ETS.CONFINT(25,A1:A20,B1:B20)'), 0))
  check('FORECAST.ETS.STAT 步长', evalEf('=FORECAST.ETS.STAT(A1:A20,B1:B20,8)') === 1)
  check('FORECAST.ETS.STAT 直线 MAE 0', closeM(evalEf('=FORECAST.ETS.STAT(A1:A20,B1:B20,6)'), 0))
  check('FORECAST.ETS 季节检测 4', evalEf('=FORECAST.ETS.SEASONALITY(C1:C24,D1:D24)') === 4)
  check('FORECAST.ETS 季节外推第 27 点', closeM(evalEf('=FORECAST.ETS(27,C1:C24,D1:D24)'), 64))
  check('FORECAST.ETS 固定季节参数', closeM(evalEf('=FORECAST.ETS(28,C1:C24,D1:D24,4)'), 50))
  check('FORECAST.ETS 月度轴推 2026-01', closeM(evalEf('=FORECAST.ETS(46023,E1:E24,F1:F24,0)'), 220))
  check('FORECAST.ETS 月度轴 DATE 目标', closeM(evalEf('=FORECAST.ETS(DATE(2026,3,1),E1:E24,F1:F24,0)'), 230))
  check('FORECAST.ETS 缺值插补', closeM(evalEf('=FORECAST.ETS(12,G1:G8,H1:H8,0)'), 120))
  check('FORECAST.ETS data_completion 0 补零', Math.abs(evalEf('=FORECAST.ETS(12,G1:G8,H1:H8,0,0)') - 120) > 1)
  check('FORECAST.ETS 中段空格插补', closeM(evalEf('=FORECAST.ETS(7,Y1:Y6,X1:X6,0)'), 70))
  check('FORECAST.ETS 重复时间戳取均值', closeM(evalEf('=FORECAST.ETS(6,I1:I6,J1:J6,0)'), 12))
  check('FORECAST.ETS 重复时间戳求和聚合', (() => { const v = evalEf('=FORECAST.ETS(6,I1:I6,J1:J6,0,1,7)'); return typeof v === 'number' && Math.abs(v - 12) > 1e-6 })())
  check('FORECAST.ETS.STAT 步长含重复', evalEf('=FORECAST.ETS.STAT(I1:I6,J1:J6,8)') === 1)
  check('FORECAST.ETS.STAT 带噪 MASE>0', evalEf('=FORECAST.ETS.STAT(M1:M48,N1:N48,4)') > 0)
  check('FORECAST.ETS.STAT 带噪 RMSE≥MAE', evalEf('=FORECAST.ETS.STAT(M1:M48,N1:N48,7)') >= evalEf('=FORECAST.ETS.STAT(M1:M48,N1:N48,6)'))
  check('FORECAST.ETS.STAT 带噪 SMAPE (0,2)', (() => { const v = evalEf('=FORECAST.ETS.STAT(M1:M48,N1:N48,5)'); return v > 0 && v < 2 })())
  check('FORECAST.ETS 带噪点预测', Math.abs(evalEf('=FORECAST.ETS(51,M1:M48,N1:N48)') - 112) < 3)
  check('FORECAST.ETS.CONFINT 随步长变宽', evalEf('=FORECAST.ETS.CONFINT(60,M1:M48,N1:N48)') > evalEf('=FORECAST.ETS.CONFINT(49,M1:M48,N1:N48)'))
  check('FORECAST.ETS.CONFINT 随置信度变宽', evalEf('=FORECAST.ETS.CONFINT(49,M1:M48,N1:N48,0.99)') > evalEf('=FORECAST.ETS.CONFINT(49,M1:M48,N1:N48)'))
  check('FORECAST.ETS 目标早于末点 #NUM!', evalEf('=FORECAST.ETS(5,C1:C24,D1:D24)')?.error === '#NUM!')
  check('FORECAST.ETS 尺寸不等 #N/A', evalEf('=FORECAST.ETS(13,C1:C24,D1:D23)')?.error === '#N/A')
  check('FORECAST.ETS 步长不恒定 #NUM!', evalEf('=FORECAST.ETS(5,Z1:Z3,AA1:AA3)')?.error === '#NUM!')
  check('FORECAST.ETS seasonality 越界 #NUM!', evalEf('=FORECAST.ETS(25,A1:A20,B1:B20,8761)')?.error === '#NUM!')
  check('FORECAST.ETS data_completion 越界 #NUM!', evalEf('=FORECAST.ETS(25,A1:A20,B1:B20,1,2)')?.error === '#NUM!')
  check('FORECAST.ETS aggregation 越界 #NUM!', evalEf('=FORECAST.ETS(25,A1:A20,B1:B20,1,1,8)')?.error === '#NUM!')
  check('FORECAST.ETS 缺值超 30% #NUM!', evalEf('=FORECAST.ETS(30,AB1:AB3,AC1:AC3)')?.error === '#NUM!')
  check('FORECAST.ETS.CONFINT 置信度越界 #NUM!', evalEf('=FORECAST.ETS.CONFINT(25,A1:A20,B1:B20,1)')?.error === '#NUM!')
  check('FORECAST.ETS.STAT 类型越界 #NUM!', evalEf('=FORECAST.ETS.STAT(A1:A20,B1:B20,9)')?.error === '#NUM!')
  check('FORECAST.ETS 实参不足 #VALUE!', evalEf('=FORECAST.ETS(25,A1:A20)')?.error === '#VALUE!')
  check('FORECAST.ETS.SEASONALITY 实参不足 #VALUE!', evalEf('=FORECAST.ETS.SEASONALITY(A1:A20)')?.error === '#VALUE!')

  // --- v0.426 方向69：引用族与随机数（INDIRECT/OFFSET/AREAS/CELL/RAND/RANDBETWEEN） ---
  // 复用查找夹具 lf（Sheet1 A1='Apple'、B1:B3=10/20/30、A2='Banana'、U3 公式 1/0、Z9 空）
  const evalLc = (f, cell) => JSON.parse(run(['eval', lf, 'Sheet1', f, cell]).stdout || '{}').result
  check('INDIRECT 单格标量', evalLf('=INDIRECT("B2")') === 20)
  check('INDIRECT 区域 SUM', evalLf('=SUM(INDIRECT("B1:B3"))') === 60)
  check('INDIRECT 绝对符与大小写', evalLf('=SUM(INDIRECT("$b$1:$b$2"))') === 30)
  check('INDIRECT 文本格', evalLf('=INDIRECT("A2")') === 'Banana')
  check('INDIRECT 标量算术', evalLf('=INDIRECT("B1")+INDIRECT("B3")') === 40)
  check('INDIRECT R1C1 绝对', evalLf('=INDIRECT("R3C2",FALSE)') === 30)
  check('INDIRECT R1C1 区域', evalLf('=SUM(INDIRECT("R1C2:R3C2",FALSE))') === 60)
  check('INDIRECT R1C1 相对需格上下文', evalLc('=INDIRECT("R[-1]C[-1]",FALSE)', 'C2') === 10)
  check('INDIRECT R1C1 相对无上下文 #REF!', evalLf('=INDIRECT("R[-1]C[-1]",FALSE)')?.error === '#REF!')
  check('INDIRECT 空串 #REF!', evalLf('=INDIRECT("")')?.error === '#REF!')
  check('INDIRECT 缺表 #REF!', evalLf('=INDIRECT("Nope!A1")')?.error === '#REF!')
  check('INDIRECT 整列 #REF!', evalLf('=INDIRECT("A:A")')?.error === '#REF!')
  check('INDIRECT 外簿 #REF!', evalLf('=INDIRECT("[Book1]Sheet1!A1")')?.error === '#REF!')
  check('INDIRECT 实参过多 #VALUE!', evalLf('=INDIRECT("A1",TRUE,1)')?.error === '#VALUE!')
  check('ISREF INDIRECT 为引用', evalLf('=ISREF(INDIRECT("A1"))') === true)
  check('ISREF INDIRECT 算术非引用', evalLf('=ISREF(INDIRECT("A1")+1)') === false)
  check('ISREF OFFSET 为引用', evalLf('=ISREF(OFFSET(A1,0,0))') === true)
  check('ISFORMULA INDIRECT 公式格', evalLf('=ISFORMULA(INDIRECT("U3"))') === true)
  check('FORMULATEXT INDIRECT 公式格', evalLf('=FORMULATEXT(INDIRECT("U3"))') === '=1/0')
  check('ROWS/COLUMNS INDIRECT 区域', evalLf('=ROWS(INDIRECT("A1:C3"))') === 3 && evalLf('=COLUMNS(INDIRECT("A1:C3"))') === 3)
  check('ROW/COLUMN INDIRECT 区域', evalLf('=ROW(INDIRECT("B2:D5"))') === 2 && evalLf('=COLUMN(INDIRECT("B2:D5"))') === 2)
  check('OFFSET 单格', evalLf('=OFFSET(A1,1,1)') === 20)
  check('OFFSET 区域 SUM', evalLf('=SUM(OFFSET(B1,0,0,3,1))') === 60)
  check('OFFSET 负偏移', evalLf('=OFFSET(B3,-1,-1)') === 'Banana')
  check('OFFSET 缺省尺寸沿用原区域', evalLf('=SUM(OFFSET(A1:B2,1,0))') === 50)
  check('OFFSET 嵌套', evalLf('=SUM(OFFSET(OFFSET(B1,1,0),1,0,1,1))') === 30)
  check('OFFSET ROWS/COLUMNS', evalLf('=ROWS(OFFSET(A1,0,0,2,3))') === 2 && evalLf('=COLUMNS(OFFSET(A1,0,0,2,3))') === 3)
  check('OFFSET ROW/COLUMN', evalLf('=ROW(OFFSET(A1,4,0))') === 5 && evalLf('=COLUMN(OFFSET(A1,0,2))') === 3)
  check('OFFSET 文本数值入参', evalLf('=OFFSET(B1,"1","0")') === 20)
  check('OFFSET 越上界 #REF!', evalLf('=OFFSET(A1,-1,0)')?.error === '#REF!')
  check('OFFSET 尺寸 0 #REF!', evalLf('=OFFSET(A1,0,0,0,1)')?.error === '#REF!')
  check('OFFSET 负数 #NUM! 位置越界 #REF!', evalLf('=OFFSET(B1,1048576,0)')?.error === '#REF!')
  check('OFFSET 非引用 #VALUE!', evalLf('=OFFSET(5,1,1)')?.error === '#VALUE!')
  check('OFFSET 实参不足 #VALUE!', evalLf('=OFFSET(A1,1)')?.error === '#VALUE!')
  check('AREAS 单区域 =1', evalLf('=AREAS(A1:B2)') === 1)
  check('AREAS OFFSET =1', evalLf('=AREAS(OFFSET(A1,0,0,2,2))') === 1)
  check('AREAS 非引用 #VALUE!', evalLf('=AREAS(5)')?.error === '#VALUE!')
  check('CELL row/col', evalLf('=CELL("row",C5)') === 5 && evalLf('=CELL("col",C5)') === 3)
  check('CELL address', evalLf('=CELL("address",C5)') === '$C$5')
  check('CELL contents 文本', evalLf('=CELL("contents",A1)') === 'Apple')
  check('CELL contents 数字', evalLf('=CELL("contents",B1)') === 10)
  check('CELL type 标签/值/空', evalLf('=CELL("type",A1)') === 'l' && evalLf('=CELL("type",B1)') === 'v' && evalLf('=CELL("type",Z9)') === 'b')
  check('CELL type 公式格 v', evalLf('=CELL("type",U3)') === 'v')
  check('CELL width 默认 8', evalLf('=CELL("width",A1)') === 8)
  check('CELL format/prefix/protect/color/parentheses/filename', evalLf('=CELL("format",B1)') === 'G' && evalLf('=CELL("prefix",A1)') === '' && evalLf('=CELL("protect",A1)') === 1 && evalLf('=CELL("color",A1)') === 0 && evalLf('=CELL("parentheses",A1)') === 0 && evalLf('=CELL("filename",A1)') === '')
  check('CELL 无引用走格上下文', evalLc('=CELL("address")', 'C5') === '$C$5' && evalLc('=CELL("row")', 'C5') === 5)
  check('CELL 无引用且无上下文 #VALUE!', evalLf('=CELL("row")')?.error === '#VALUE!')
  check('CELL 非引用 #VALUE!', evalLf('=CELL("row",5)')?.error === '#VALUE!')
  check('CELL 未知类型 #VALUE!', evalLf('=CELL("bogus",A1)')?.error === '#VALUE!')
  check('ROW()/COLUMN() 无参走格上下文', evalLc('=ROW()', 'C5') === 5 && evalLc('=COLUMN()', 'C5') === 3)
  check('ROW()/COLUMN() 无上下文 #VALUE!', evalLf('=ROW()')?.error === '#VALUE!' && evalLf('=COLUMN()')?.error === '#VALUE!')
  check('RAND 值域 [0,1)', (() => { const v = evalLf('=RAND()'); return typeof v === 'number' && v >= 0 && v < 1 })())
  check('RAND 两次求值不同', evalLf('=RAND()') !== evalLf('=RAND()'))
  check('RAND 带参 #VALUE!', evalLf('=RAND(1)')?.error === '#VALUE!')
  check('RANDBETWEEN 单点 =5', evalLf('=RANDBETWEEN(5,5)') === 5)
  check('RANDBETWEEN 值域整数', (() => { const v = evalLf('=RANDBETWEEN(1,3)'); return Number.isInteger(v) && v >= 1 && v <= 3 })())
  check('RANDBETWEEN 取整边界', (() => { const v = evalLf('=RANDBETWEEN(1.2,3.8)'); return v === 2 || v === 3 })())
  check('RANDBETWEEN 下界大于上界 #NUM!', evalLf('=RANDBETWEEN(5,1)')?.error === '#NUM!')
  check('RANDBETWEEN 非数值 #VALUE!', evalLf('=RANDBETWEEN("a",2)')?.error === '#VALUE!')
  check('RANDBETWEEN 错误传播 #N/A', evalLf('=RANDBETWEEN(NA(),2)')?.error === '#N/A')

  // --- v0.427 方向70：1904 日期系统（workbookPr date1904 全链贯通） ---
  const f4 = await make1904Xlsx()
  const evalD4 = (f) => JSON.parse(run(['eval', f4, 'Sheet1', f]).stdout || '{}').result
  // 夹具 A1 = 44620 = 1904 系 DATE(2026,3,1)（= 1900 系 46082 − 1462）
  check('1904 DATE(1904,1,1) = 0', evalD4('=DATE(1904,1,1)') === 0)
  check('1904 DATE(1900,1,1) = -1461', evalD4('=DATE(1900,1,1)') === -1461)
  check('1904 YEAR/MONTH/DAY 拆解', evalD4('=YEAR(A1)') === 2026 && evalD4('=MONTH(A1)') === 3 && evalD4('=DAY(A1)') === 1)
  check('1904 TEXT 日期格式化', evalD4('=TEXT(A1,"yyyy-mm-dd")') === '2026-03-01')
  check('1904 DATEVALUE/VALUE 文本日期', evalD4('=DATEVALUE("2026-3-1")') === 44620 && evalD4('=VALUE("2026-3-1")') === 44620)
  check('1904 VALUE 纯时间不受影响', evalD4('=VALUE("12:00")') === 0.5)
  check('1904 WEEKDAY(DATE(1904,1,1)) = 6', evalD4('=WEEKDAY(DATE(1904,1,1))') === 6)
  check('1904 TODAY 与 1900 系差 1462', evalLf('=TODAY()') - evalD4('=TODAY()') === 1462)
  check('1904 WEEKDAY(TODAY()) 两系统一致', evalLf('=WEEKDAY(TODAY())') === evalD4('=WEEKDAY(TODAY())'))
  check('1904 COUPNCD 出口反算 =44712', evalD4('=COUPNCD(DATE(2026,3,1),DATE(2027,3,1),4,0)') === 44712)
  check('1904 COUPDAYBS 平移不变 =0', evalD4('=COUPDAYBS(DATE(2026,3,1),DATE(2027,3,1),4,0)') === 0)
  // 写盘往返：writer 产物按 date_1904 补 workbookPr，读回 1904 语义不丢
  run(['write', f4, 'Sheet1', 'C1', JSON.stringify([[7]])])
  const reread = JSON.parse(run(['eval', f4, 'Sheet1', '=YEAR(A1)']).stdout || '{}').result
  check('1904 写盘往返 YEAR 仍 2026', reread === 2026)
  const wb1900 = JSON.parse(run(['cell', f4, 'Sheet1', 'C1']).stdout || '{}')
  check('1904 写盘后普通格照常', wb1900.value === 7)

  // --- v0.428 方向71：SUBTOTAL 嵌套剔除 + CELL 格式四键接真实样式 ---
  const f5 = await makeCriteriaXlsx()
  const evalC = (f, at) => JSON.parse(run(['eval', f5, 'Sheet1', f, ...(at ? [at] : [])]).stdout || '{}').result
  // SUBTOTAL：区域里的嵌套 SUBTOTAL 公式格（D4）不重复计数
  check('SUBTOTAL 基线 =6', evalC('=SUBTOTAL(9,D1:D3)') === 6)
  check('SUBTOTAL 嵌套剔除 =6', evalC('=SUBTOTAL(9,D1:D4)') === 6)
  check('SUM 不剔嵌套 =12', evalC('=SUM(D1:D4)') === 12)
  check('AGGREGATE options=0 忽略嵌套 =2', evalC('=AGGREGATE(1,0,D1:D4)') === 2)
  check('AGGREGATE options=4 不忽略嵌套 =3', evalC('=AGGREGATE(1,4,D1:D4)') === 3)
  check('COUNTIF 通配符两枚 a*', evalC('=COUNTIF(A1:A4,"a*")') === 2)
  // CELL 四键：读侧 numFmt → CellStyle.nf，对齐 → ho
  check('CELL format P2', evalC('CELL("format",F1)') === 'P2')
  check('CELL prefix 左对齐', evalC('CELL("prefix",F1)') === "'")
  check('CELL format C0-', evalC('CELL("format",F2)') === 'C0-')
  check('CELL color 红 =1', evalC('CELL("color",F2)') === 1)
  check('CELL parentheses =1', evalC('CELL("parentheses",F2)') === 1)
  check('CELL prefix 右对齐', evalC('CELL("prefix",F2)') === '"')
  check('CELL format D4', evalC('CELL("format",F3)') === 'D4')
  check('CELL 无样式默认 G', evalC('CELL("format",A1)') === 'G')
  check('CELL 无样式 color =0', evalC('CELL("color",A1)') === 0)
  check('CELL 缺省引用 format（第 5 参 at）', evalC('CELL("format")', 'F3') === 'D4')

  // --- v0.429 方向72：查找引用族语义对齐 Excel / GridCraft ---
  const f6 = await makeSearchXlsx()
  const evalS = (f) => JSON.parse(run(['eval', f6, 'Sheet1', f]).stdout || '{}').result
  check('MATCH 数值近似 9 → 1（非文本序）', evalS('=MATCH(9,A1:A5,1)') === 1)
  check('MATCH 重复键近似取末 =3', evalS('=MATCH(10,A1:A5,1)') === 3)
  check('MATCH 重复键精确取首 =2', evalS('=MATCH(10,A1:A5,0)') === 2)
  check('MATCH 超出下界 #N/A', evalS('=MATCH(1,A1:A5,1)')?.error === '#N/A')
  check('MATCH -1 降序近似 =2', evalS('=MATCH(35,C1:C5,-1)') === 2)
  check('MATCH -1 降序超出 #N/A', evalS('=MATCH(60,C1:C5,-1)')?.error === '#N/A')
  check('VLOOKUP 近似 9 → a', evalS('=VLOOKUP(9,A1:B5,2,TRUE)') === 'a')
  check('VLOOKUP 重复键近似取末 =c', evalS('=VLOOKUP(10,A1:B5,2,TRUE)') === 'c')
  check('VLOOKUP 重复键精确取首 =b', evalS('=VLOOKUP(10,A1:B5,2,FALSE)') === 'b')
  check('VLOOKUP 精确大小写不敏感 =20', evalS('=VLOOKUP("banana",D1:E3,2,FALSE)') === 20)
  check('VLOOKUP 精确通配符 =20', evalS('=VLOOKUP("B*",D1:E3,2,FALSE)') === 20)
  check('VLOOKUP 小数索引向零截断 =10', evalS('=VLOOKUP("Apple",D1:E3,2.7,FALSE)') === 10)
  check('VLOOKUP 错误查找值传播', evalS('=VLOOKUP(1/0,A1:B5,2)')?.error === '#DIV/0!')
  check('HLOOKUP 省略第4参近似 =co', evalS('=HLOOKUP(15,H1:J2,2)') === 'co')
  check('LOOKUP 二分数字 =50', evalS('=LOOKUP(999999999999,A1:A5)') === 50)
  check('LOOKUP 三参向量 =400', evalS('=LOOKUP(35,A1:B5,G1:G5)') === 400)
  check('XMATCH 大小写不敏感 =2', evalS('=XMATCH("banana",D1:D3)') === 2)
  check('XMATCH 通配符 =2', evalS('=XMATCH("B*",D1:D3,2)') === 2)
  check('XMATCH 数字精确区分 0.3 vs 0.30000000000000004', evalS('=XMATCH(0.3,F1:F3)') === 1)
  check('XLOOKUP 大小写不敏感 =20', evalS('=XLOOKUP("banana",D1:D3,E1:E3)') === 20)
  check('XLOOKUP 通配符 =20', evalS('=XLOOKUP("B*",D1:D3,E1:E3,"",2)') === 20)
  check('XLOOKUP 近似 =30', evalS('=XLOOKUP(0.35,F1:F3,E1:E3,"",1)') === 30)
  check('XLOOKUP 非法 search_mode #VALUE!', evalS('=XLOOKUP(1,F1:F3,E1:E3,"",0,9)')?.error === '#VALUE!')
  check('SWITCH 大小写不敏感 =1', evalS('=SWITCH("apple","Apple",1,0)') === 1)

  // --- v0.430 方向73：XLOOKUP/XMATCH 二分（search_mode ±2）与空白格语义 ---
  const f7 = await makeXBinaryXlsx()
  const evalXb = (f) => JSON.parse(run(['eval', f7, 'Sheet1', f]).stdout || '{}').result
  check('XMATCH 二分精确升序 =3', evalXb('=XMATCH(30,A1:A5,0,2)') === 3)
  check('XMATCH 二分精确降序 =2', evalXb('=XMATCH(40,C1:C5,0,-2)') === 2)
  check('XLOOKUP 二分精确降序 =b', evalXb('=XLOOKUP(40,C1:C5,B1:B5,"",0,-2)') === 'b')
  check('XMATCH 二分 next smaller 升序 =3', evalXb('=XMATCH(35,A1:A5,-1,2)') === 3)
  check('XMATCH 二分 next smaller 降序 =3', evalXb('=XMATCH(35,C1:C5,-1,-2)') === 3)
  check('XLOOKUP 二分 next smaller =c', evalXb('=XLOOKUP(35,A1:A5,B1:B5,"",-1,2)') === 'c')
  check('XMATCH 二分 next smaller 下界 #N/A', evalXb('=XMATCH(1,A1:A5,-1,2)')?.error === '#N/A')
  check('XMATCH 二分 next larger 升序 =4', evalXb('=XMATCH(35,A1:A5,1,2)') === 4)
  check('XMATCH 二分 next larger 降序 =2', evalXb('=XMATCH(35,C1:C5,1,-2)') === 2)
  check('XLOOKUP 二分 next larger =d', evalXb('=XLOOKUP(35,A1:A5,B1:B5,"",1,2)') === 'd')
  check('XMATCH 二分 next larger 上界 #N/A', evalXb('=XMATCH(60,A1:A5,1,2)')?.error === '#N/A')
  check('XMATCH 重复键二分精确取首 =3', evalXb('=XMATCH(30,G1:G5,0,2)') === 3)
  check('XMATCH 重复键二分近似取末 =4', evalXb('=XMATCH(30,G1:G5,-1,2)') === 4)
  check('XLOOKUP 二分不支持通配符退化为精确', evalXb('=XLOOKUP("b*",J1:J3,K1:K3,"none",2,2)') === 'none')
  check('XMATCH 线性近似只与同类型格比较 =1', evalXb('=XMATCH(5,E1:E5,-1)') === 1)
  check('XMATCH 线性近似异类型不参与 #N/A', evalXb('=XMATCH(25,E1:E5,1)')?.error === '#N/A')
  check('XMATCH 空白查找值匹配空白格 =2', evalXb('=XMATCH(E2,E1:E5)') === 2)
  check('XLOOKUP 空白查找值返回空白格对应值 =200', evalXb('=XLOOKUP(E2,E1:E5,F1:F5,"none")') === 200)
  check('XLOOKUP 数值 0 不匹配空白格 =100', evalXb('=XLOOKUP(0,E1:E5,F1:F5,"none")') === 100)
  check('XMATCH 空白在二分排序中排最后 =4', evalXb('=XMATCH(E2,H1:H5,0,2)') === 4)
  check('XLOOKUP 空白二分匹配 =400', evalXb('=XLOOKUP(E2,H1:H5,I1:I5,"none",0,2)') === 400)
  check('XMATCH 数值 0 在二分空白表中 #N/A', evalXb('=XMATCH(0,H1:H5,0,2)')?.error === '#N/A')
  check('XLOOKUP 反向线性通配符 =20', evalXb('=XLOOKUP("b*",J1:J3,K1:K3,"",2,-1)') === 20)
  check('XMATCH 非法 search_mode #VALUE!', evalXb('=XMATCH(1,A1:A5,0,3)')?.error === '#VALUE!')
  check('XMATCH 非法 match_mode #VALUE!', evalXb('=XMATCH(1,A1:A5,9)')?.error === '#VALUE!')
  check('XMATCH 文本 match_mode #VALUE!', evalXb('=XMATCH(1,A1:A5,"x")')?.error === '#VALUE!')
  check('XLOOKUP 非法 search_mode #VALUE!', evalXb('=XLOOKUP(1,A1:A5,B1:B5,"",0,3)')?.error === '#VALUE!')
  check('XLOOKUP 文本 match_mode #VALUE!', evalXb('=XLOOKUP(1,A1:A5,B1:B5,"","x",1)')?.error === '#VALUE!')

  // --- v0.431 方向74：条件统计日期条件 + 255 字符限制 + 数据库条件 ---
  const f8 = await makeCriteriaDateXlsx()
  const evalCd = (f) => JSON.parse(run(['eval', f8, 'Sheet1', f]).stdout || '{}').result
  const longCrit = 'a'.repeat(256)
  check('日期条件 >2024/12/31 =2', evalCd('=COUNTIF(A1:A4,">2024/12/31")') === 2)
  check('日期条件等值 2025-01-01 =1', evalCd('=COUNTIF(A1:A4,"2025-01-01")') === 1)
  check('日期条件两位年 1/1/25 =1', evalCd('=COUNTIF(A1:A4,"1/1/25")') === 1)
  check('日期条件英文月名 1-Jan-2025 =1', evalCd('=COUNTIF(A1:A4,"1-Jan-2025")') === 1)
  check('日期条件英文月名 Jan 1, 2025 =1', evalCd('=COUNTIF(A1:A4,"Jan 1, 2025")') === 1)
  check('日期条件 >=1/1/2025 =2', evalCd('=COUNTIF(A1:A4,">=1/1/2025")') === 2)
  check('日期条件 <>2025-01-01 =3', evalCd('=COUNTIF(A1:A4,"<>2025-01-01")') === 3)
  check('日期文本格参与日期序比较 =2', evalCd('=COUNTIF(C1:C4,">2024/12/31")') === 2)
  check('SUMIF 日期条件 =50', evalCd('=SUMIF(A1:A4,">=1/1/25",B1:B4)') === 50)
  check('AVERAGEIF 日期条件 =25', evalCd('=AVERAGEIF(A1:A4,">2024/12/31",B1:B4)') === 25)
  check('COUNTIFS 日期+数字条件 =2', evalCd('=COUNTIFS(A1:A4,">=1/1/25",B1:B4,">=20")') === 2)
  check('SUMIFS 日期+数字条件 =20', evalCd('=SUMIFS(B1:B4,A1:A4,">=1/1/25",B1:B4,"<30")') === 20)
  check('MAXIFS 日期条件 =30', evalCd('=MAXIFS(B1:B4,A1:A4,">=1/1/25")') === 30)
  check('MINIFS 日期条件 =20', evalCd('=MINIFS(B1:B4,A1:A4,">=1/1/25")') === 20)
  check('DSUM 数据库日期条件 =300', evalCd('=DSUM(A6:B8,"Amount",D6:E7)') === 300)
  check('DCOUNT 数据库日期条件 =2', evalCd('=DCOUNT(A6:B8,"Date",D6:E7)') === 2)
  check('COUNTIF 超 255 字符条件 #VALUE!', evalCd(`=COUNTIF(A1:A4,"${longCrit}")`)?.error === '#VALUE!')
  check('SUMIF 超 255 字符条件 #VALUE!', evalCd(`=SUMIF(A1:A4,"${longCrit}",B1:B4)`)?.error === '#VALUE!')
  check('AVERAGEIF 超 255 字符条件 #VALUE!', evalCd(`=AVERAGEIF(A1:A4,"${longCrit}",B1:B4)`)?.error === '#VALUE!')
  check('COUNTIFS 超 255 字符条件截断不报错 =0', evalCd(`=COUNTIFS(A1:A4,"${longCrit}",B1:B4,">0")`) === 0)
  check('1904 日期条件按系统解析 =1', evalD4('=COUNTIF(A1:A1,"2026/3/1")') === 1)
  check('1904 日期序条件按系统解析 =1', evalD4('=COUNTIF(A1:A1,">2026/2/28")') === 1)

  // --- v0.432 方向75：逻辑族条件求值、错误传播与引用文本忽略 ---
  const fLogic = await makeLogicXlsx()
  const evalLg = (f) => JSON.parse(run(['eval', fLogic, 'Sheet1', f]).stdout || '{}').result
  check('IF 条件错误传播 #DIV/0!', evalLg('=IF(1/0,1,2)')?.error === '#DIV/0!')
  check('IF 条件普通文本 #VALUE!', evalLg('=IF("abc",1,2)')?.error === '#VALUE!')
  check('IF 条件文本 TRUE 按真 =1', evalLg('=IF("TRUE",1,2)') === 1)
  check('IF 条件文本 false 按假 =2', evalLg('=IF("false",1,2)') === 2)
  check('IF 仅真值参数 =true', evalLg('=IF(TRUE)') === true)
  check('IF 仅条件假 =false', evalLg('=IF(FALSE)') === false)
  check('IF 假分支省略 =false', evalLg('=IF(0,1)') === false)
  check('IF 布尔格条件 =1', evalLg('=IF(A1,1,2)') === 1)
  check('IF 引用文本条件 #VALUE!', evalLg('=IF(A2,1,2)')?.error === '#VALUE!')
  check('IFS 条件错误传播 #DIV/0!', evalLg('=IFS(1/0,1,TRUE,2)')?.error === '#DIV/0!')
  check('IFS 条件普通文本 #VALUE!', evalLg('=IFS("x",1,TRUE,2)')?.error === '#VALUE!')
  check('IFS 奇数参数 #N/A', evalLg('=IFS(TRUE,1,2)')?.error === '#N/A')
  check('IFS 命中第2条件 =2', evalLg('=IFS(FALSE,1,TRUE,2)') === 2)
  check('AND 条件错误传播 #DIV/0!', evalLg('=AND(1/0,TRUE)')?.error === '#DIV/0!')
  check('AND 直接文本 #VALUE!', evalLg('=AND("abc")')?.error === '#VALUE!')
  check('AND 区域忽略文本与空白 =true', evalLg('=AND(A1:A3)') === true)
  check('AND 区域全文本 #VALUE!', evalLg('=AND(A4:A4)')?.error === '#VALUE!')
  check('AND 区域数值与布尔混排 =false', evalLg('=AND(A5:A6)') === false)
  check('OR 区域忽略文本与空白 =true', evalLg('=OR(FALSE,A1:A3)') === true)
  check('OR 区域全文本 #VALUE!', evalLg('=OR(A4:A4)')?.error === '#VALUE!')
  check('XOR 条件错误传播 #DIV/0!', evalLg('=XOR(1/0,TRUE)')?.error === '#DIV/0!')
  check('NOT 条件错误传播 #DIV/0!', evalLg('=NOT(1/0)')?.error === '#DIV/0!')
  check('NOT 直接文本 #VALUE!', evalLg('=NOT("abc")')?.error === '#VALUE!')
  check('NOT 零 =true', evalLg('=NOT(0)') === true)
  check('SWITCH 表达式错误传播 #DIV/0!', evalLg('=SWITCH(1/0,1,"a","d")')?.error === '#DIV/0!')
  check('SWITCH 匹配值错误传播 #DIV/0!', evalLg('=SWITCH(1,1/0,"a","d")')?.error === '#DIV/0!')
  check('CHOOSE 索引错误传播 #DIV/0!', evalLg('=CHOOSE(1/0,"a","b")')?.error === '#DIV/0!')
  check('IFERROR 兜住除零 =9', evalLg('=IFERROR(1/0,9)') === 9)
  check('IFNA 非 #N/A 原样透传', evalLg('=IFNA(1/0,9)')?.error === '#DIV/0!')

  // --- v0.433 方向76：文本族索引/分隔符口径对齐 Excel ---
  const fTi = await makeTextIndexXlsx()
  const evalTi = (f) => JSON.parse(run(['eval', fTi, 'Sheet1', f]).stdout || '{}').result
  check('LEFT 负长度 #VALUE!', evalTi('=LEFT("Hello",-1)')?.error === '#VALUE!')
  check('LEFT 文本长度 #VALUE!', evalTi('=LEFT("Hello","bad")')?.error === '#VALUE!')
  check('LEFT 逻辑长度 =H', evalTi('=LEFT("Hello",TRUE)') === 'H')
  check('RIGHT 负长度 #VALUE!', evalTi('=RIGHT("Hello",-1)')?.error === '#VALUE!')
  check('MID 起点 0 #VALUE!', evalTi('=MID("Hello",0,2)')?.error === '#VALUE!')
  check('MID 负长度 #VALUE!', evalTi('=MID("Hello",1,-1)')?.error === '#VALUE!')
  check('REPLACE 起点 0 #VALUE!', evalTi('=REPLACE("Hello",0,2,"X")')?.error === '#VALUE!')
  check('REPLACE 负长度 #VALUE!', evalTi('=REPLACE("Hello",1,-1,"X")')?.error === '#VALUE!')
  check('TRIM 只折 ASCII 空格保留 tab', evalTi('=TRIM(B1)') === 'a\t b')
  check('TRIM 多空格折叠 =a b', evalTi('=TRIM("  a   b  ")') === 'a b')
  check('FIND 起点 0 #VALUE!', evalTi('=FIND("a","Banana",0)')?.error === '#VALUE!')
  check('FIND 起点越界 #VALUE!', evalTi('=FIND("a","Banana",7)')?.error === '#VALUE!')
  check('FIND 空查找串按起点 =2', evalTi('=FIND("","abc",2)') === 2)
  check('FIND 星号按字面 =2', evalTi('=FIND("*","a*b")') === 2)
  check('SEARCH 通配符 * =2', evalTi('=SEARCH("a*a","Banana")') === 2)
  check('SEARCH 通配符 ? =1', evalTi('=SEARCH("b?n","Banana")') === 1)
  check('SEARCH 转义 ~* =2', evalTi('=SEARCH("~*","a*b")') === 2)
  check('SEARCH 通配符无命中 #VALUE!', evalTi('=SEARCH("*z","abc")')?.error === '#VALUE!')
  check('SUBSTITUTE 实例 0 #VALUE!', evalTi('=SUBSTITUTE("a-a-a","a","b",0)')?.error === '#VALUE!')
  check('SUBSTITUTE 实例负 #VALUE!', evalTi('=SUBSTITUTE("a-a-a","a","b",-1)')?.error === '#VALUE!')
  check('SUBSTITUTE 实例截断 =a-b-a', evalTi('=SUBSTITUTE("a-a-a","a","b",2.9)') === 'a-b-a')
  check('SUBSTITUTE 实例错误传播', evalTi('=SUBSTITUTE("a-a-a","a","b",1/0)')?.error === '#DIV/0!')
  check('TEXTAFTER 多分隔符区域 =b_c', evalTi('=TEXTAFTER("a-b_c",A1:A2,1)') === 'b_c')
  check('TEXTBEFORE 多分隔符负实例 =c_b', evalTi('=TEXTBEFORE("c_b-a",A1:A2,-1)') === 'c_b')
  check('TEXTBEFORE if_not_found 文本', evalTi('=TEXTBEFORE("x","-",1,0,0,"none")') === 'none')
  check('TEXTAFTER if_not_found 数字', evalTi('=TEXTAFTER("x","-",1,0,0,42)') === 42)
  check('TEXTBEFORE match_end=1 =abc', evalTi('=TEXTBEFORE("abc","-",1,0,1)') === 'abc')
  check('TEXTBEFORE 实例 0 #VALUE!', evalTi('=TEXTBEFORE("a-b-c","-",0)')?.error === '#VALUE!')
  check('TEXTAFTER 未命中无兜底 #N/A', evalTi('=TEXTAFTER("abc","-",1,0,0)')?.error === '#N/A')

  // --- v0.387 自动筛选 ---
  const fixture14 = await makeXlsx()
  run(['write', fixture14, 'Sheet1', 'A1:B4', JSON.stringify([['姓名', '分数'], ['甲', 90], ['乙', 50], ['丙', 70]])])
  check('初始无自动筛选', JSON.parse(run(['filterget', fixture14, 'Sheet1']).stdout || '{}').filter === null)
  const fs1 = run(['filterset', fixture14, 'Sheet1', 'A1:B4', JSON.stringify([{ col: 2, list: [90, 70] }])])
  check('filterset 退出 0', fs1.status === 0, fs1.stderr?.slice(0, 160))
  check('筛选区回 A1:B4', JSON.parse(fs1.stdout || '{}').filter?.range === 'A1:B4')
  check('列条件回 1 基 col', JSON.parse(fs1.stdout || '{}').filter?.columns?.[0]?.col === 2)
  const fg1 = JSON.parse(run(['filterget', fixture14, 'Sheet1']).stdout || '{}').filter
  check('筛选落盘可重读', fg1?.range === 'A1:B4' && fg1?.columns?.[0]?.list?.length === 2)
  check('筛掉的行回 1 基', JSON.stringify(fg1?.filteredOut) === JSON.stringify([3]))
  check('info 回筛选区', JSON.parse(run(['info', fixture14]).stdout || '{}').sheets?.[0]?.filter === 'A1:B4')
  const fz3 = JSON.parse(run(['filterset', fixture14, 'Sheet1', 'A1:B4', JSON.stringify([{ col: 2, custom: { and: true, items: [{ op: 'greaterThanOrEqual', v: 70 }, { op: 'lessThan', v: 95 }] } }])]).stdout || '{}')
  check('自定义条件可写', fz3.filter?.columns?.[0]?.custom?.items?.length === 2 && fz3.filter?.columns?.[0]?.custom?.items?.[0]?.op === 'greaterThanOrEqual')
  check('自定义筛选也落盘藏行', JSON.stringify(JSON.parse(run(['info', fixture14]).stdout || '{}').sheets?.[0]?.hiddenRows) === JSON.stringify([3]))
  const fz4 = JSON.parse(run(['filterset', fixture14, 'Sheet1', 'A1:B4']).stdout || '{}')
  check('换条件先放回旧筛行', fz4.filter?.columns?.length === 0 && JSON.stringify(JSON.parse(run(['info', fixture14]).stdout || '{}').sheets?.[0]?.hiddenRows) === JSON.stringify([]))
  check('col=0 报错', run(['filterset', fixture14, 'Sheet1', 'A1:B4', JSON.stringify([{ col: 0, list: ['x'] }])]).status !== 0)
  check('col 超区报错', run(['filterset', fixture14, 'Sheet1', 'A1:B4', JSON.stringify([{ col: 3, list: ['x'] }])]).status !== 0)
  check('list 空报错', run(['filterset', fixture14, 'Sheet1', 'A1:B4', JSON.stringify([{ col: 1, list: [] }])]).status !== 0)
  check('list/custom 并存报错', run(['filterset', fixture14, 'Sheet1', 'A1:B4', JSON.stringify([{ col: 1, list: ['x'], custom: { items: [{ v: 'y' }] } }])]).status !== 0)
  check('没有条件报错', run(['filterset', fixture14, 'Sheet1', 'A1:B4', JSON.stringify([{ col: 1 }])]).status !== 0)
  check('未知 op 报错', run(['filterset', fixture14, 'Sheet1', 'A1:B4', JSON.stringify([{ col: 1, custom: { items: [{ op: 'wat', v: 'x' }] } }])]).status !== 0)
  check('custom 三条报错', run(['filterset', fixture14, 'Sheet1', 'A1:B4', JSON.stringify([{ col: 1, custom: { items: [{ v: 'a' }, { v: 'b' }, { v: 'c' }] } }])]).status !== 0)
  const fc1 = JSON.parse(run(['filterclear', fixture14, 'Sheet1']).stdout || '{}')
  check('filterclear 回 cleared', fc1.cleared === true && fc1.filter === null)
  check('清后无筛选', JSON.parse(run(['filterget', fixture14, 'Sheet1']).stdout || '{}').filter === null)
  check('重复清回 cleared=false', JSON.parse(run(['filterclear', fixture14, 'Sheet1']).stdout || '{}').cleared === false)

  // --- v0.386 冻结窗格 ---
  const fixture13 = await makeXlsx()
  check('初始无冻结', JSON.parse(run(['freezeget', fixture13, 'Sheet1']).stdout || '{}').freeze === null)
  const fz1 = run(['freezeset', fixture13, 'Sheet1', '1'])
  check('freezeset 退出 0', fz1.status === 0, fz1.stderr?.slice(0, 160))
  check('freezeset 回 A2', JSON.parse(fz1.stdout || '{}').freeze?.cell === 'A2' && JSON.parse(fz1.stdout || '{}').freeze?.rows === 1)
  check('冻结落盘可重读', JSON.parse(run(['freezeget', fixture13, 'Sheet1']).stdout || '{}').freeze?.cell === 'A2')
  const fz2 = JSON.parse(run(['freezeset', fixture13, 'Sheet1', '1', '1']).stdout || '{}')
  check('冻结行列回 B2', fz2.freeze?.rows === 1 && fz2.freeze?.cols === 1 && fz2.freeze?.cell === 'B2')
  check('info 回冻结', JSON.parse(run(['info', fixture13]).stdout || '{}').sheets?.[0]?.freeze?.cell === 'B2')
  check('rows/cols 全 0 报错', run(['freezeset', fixture13, 'Sheet1', '0', '0']).status !== 0)
  check('rows 负数报错', run(['freezeset', fixture13, 'Sheet1', '-1']).status !== 0)
  check('cols 超上限报错', run(['freezeset', fixture13, 'Sheet1', '0', '20000']).status !== 0)
  check('rows 非数字报错', run(['freezeset', fixture13, 'Sheet1', 'x']).status !== 0)
  const fzc = JSON.parse(run(['freezeclear', fixture13, 'Sheet1']).stdout || '{}')
  check('freezeclear 回 cleared', fzc.cleared === true && fzc.freeze === null)
  check('清后为空', JSON.parse(run(['freezeget', fixture13, 'Sheet1']).stdout || '{}').freeze === null)
  check('重复清回 cleared=false', JSON.parse(run(['freezeclear', fixture13, 'Sheet1']).stdout || '{}').cleared === false)

  // --- v0.385 命名区域 ---
  const fixture12 = await makeXlsx()
  check('初始无命名区域', JSON.parse(run(['names', fixture12]).stdout || '{}').count === 0)
  const nd1 = run(['namedef', fixture12, '预算', '=Sheet1!$A$1'])
  check('namedef 退出 0', nd1.status === 0, nd1.stderr?.slice(0, 160))
  check('namedef 回 created', JSON.parse(nd1.stdout || '{}').created === true)
  const names1 = JSON.parse(run(['names', fixture12]).stdout || '{}')
  check('namedef 落盘可重读', names1.count === 1 && names1.names?.[0]?.name === '预算')
  check('value 去掉前导等号', names1.names?.[0]?.value === 'Sheet1!$A$1')
  check('公式可引用名字', JSON.parse(run(['eval', fixture12, 'Sheet1', '=预算']).stdout || '{}').result === 2)
  check('info 回定义名计数', JSON.parse(run(['info', fixture12]).stdout || '{}').definedNames === 1)
  // 表级优先于工作簿级
  run(['namedef', fixture12, '税率', '0.1', 'Sheet1'])
  run(['namedef', fixture12, '税率', '0.2', '-'])
  check('表级名字优先', JSON.parse(run(['eval', fixture12, 'Sheet1', '=税率']).stdout || '{}').result === 0.1)
  run(['namedef', fixture12, '数据', 'Sheet1!$A$1:$A$2'])
  check('名字指向区域可进 SUM', JSON.parse(run(['eval', fixture12, 'Sheet1', '=SUM(数据)']).stdout || '{}').result === 5)
  check('names 回四条', JSON.parse(run(['names', fixture12]).stdout || '{}').count === 4)
  const nd2 = run(['namedef', fixture12, '预算', '7'])
  check('同名再写是改不是加', JSON.parse(nd2.stdout || '{}').created === false && JSON.parse(nd2.stdout || '{}').total === 4)
  check('改后求值跟着变', JSON.parse(run(['eval', fixture12, 'Sheet1', '=预算']).stdout || '{}').result === 7)
  for (const bad of ['A1', 'R1C1', '1x', 'A B', 'TRUE']) {
    check(`非法名字 ${bad} 报错`, run(['namedef', fixture12, bad, '1']).status !== 0)
  }
  const nd3 = run(['namedef', fixture12, '备注', '1', '-', JSON.stringify({ hidden: true, comment: '说明' })])
  const noteName = JSON.parse(run(['names', fixture12]).stdout || '{}').names?.find((x) => x.name === '备注')
  check('hidden/comment 落盘', nd3.status === 0 && noteName?.hidden === true && noteName?.comment === '说明')
  const ndel = run(['namedel', fixture12, '预算'])
  check('namedel 退出 0', ndel.status === 0 && JSON.parse(ndel.stdout || '{}').removed === true)
  check('删后公式引用报错', run(['eval', fixture12, 'Sheet1', '=预算']).status !== 0)
  check('删不存在名字报错', run(['namedel', fixture12, '不存在']).status !== 0)
  run(['namedel', fixture12, '税率', 'Sheet1'])
  check('删表级别误删工作簿级', JSON.parse(run(['names', fixture12]).stdout || '{}').count === 3)
  check('工作簿级税率仍在', JSON.parse(run(['eval', fixture12, 'Sheet1', '=税率']).stdout || '{}').result === 0.2)

  // --- v0.384 工作簿起点 / 单格读取 / CSV 导出 ---
  const dir12 = mkdtempSync(join(tmpdir(), 'sheetcli-new-'))
  const book12 = join(dir12, 'fresh.xlsx')
  const csv12 = join(dir12, 'fresh.csv')
  const nw = run(['new', book12, 'Sheet1, 数据'])
  check('new 退出 0', nw.status === 0, nw.stderr?.slice(0, 160))
  check('new 回表名', JSON.stringify(JSON.parse(nw.stdout || '{}').sheets) === JSON.stringify(['Sheet1', '数据']))
  check('new 真的落盘', existsSync(book12))
  const info12 = JSON.parse(run(['info', book12]).stdout || '{}')
  check('new 后 info 两张表', info12.sheets?.length === 2 && info12.sheets?.[1]?.name === '数据')
  check('新表空格 present=false', JSON.parse(run(['cell', book12, 'Sheet1', 'A1']).stdout || '{}').present === false)
  // 写值 + 公式 + 样式 + 批注 + 链接 + 两类规则
  run(['write', book12, 'Sheet1', 'A1:B2', JSON.stringify([['甲,乙', '=2+3'], ['', 5]])])
  run(['format', book12, 'Sheet1', 'A1', JSON.stringify({ bold: true })])
  run(['note', book12, 'Sheet1', 'A1', '首格批注', 'Ana'])
  run(['link', book12, 'Sheet1', 'A1', 'https://example.com/x', '说明'])
  run(['dvset', book12, 'Sheet1', 'A1:A5', 'list', '甲,乙', '-'])
  run(['cfadd', book12, 'Sheet1', 'A1:A5', JSON.stringify({ kind: 'cell', sub: 'number', op: 'greaterThan', v1: 1, fmt: { bg: '#ffcccc' } })])
  const cg = JSON.parse(run(['cell', book12, 'Sheet1', 'A1']).stdout || '{}')
  check('cell 回值', cg.present === true && cg.value === '甲,乙')
  check('cell 回公式求值', JSON.parse(run(['cell', book12, 'Sheet1', 'B1']).stdout || '{}').value === 5)
  check('cell 回公式原文', JSON.parse(run(['cell', book12, 'Sheet1', 'B1']).stdout || '{}').formula === '=2+3')
  check('cell 回样式', cg.style?.bl === true)
  check('cell 回批注', cg.note?.text === '首格批注' && cg.note?.author === 'Ana')
  check('cell 回链接', cg.link?.url === 'https://example.com/x' && cg.link?.tip === '说明')
  check('cell 回数据验证覆盖', Array.isArray(cg.validations) && cg.validations.length === 1 && cg.validations[0].ranges?.[0] === 'A1:A5')
  check('cell 回条件格式覆盖', Array.isArray(cg.condFormats) && cg.condFormats.length === 1 && cg.condFormats[0].kind === 'cell')
  // CSV 导出只导选中表
  const ex1 = JSON.parse(run(['exportcsv', book12, 'Sheet1', csv12]).stdout || '{}')
  check('exportcsv 退出 0', ex1.rows === 2 && ex1.cols === 2, JSON.stringify(ex1))
  const csvText = readFileSync(csv12, 'utf8')
  check('CSV 引号包住逗号', csvText.includes('"甲,乙"'))
  check('CSV 写到字面值', csvText.includes('5'))
  const dataCsv = join(dir12, 'data.csv')
  run(['set', book12, '数据', 'A1', '第二个'])
  const ex2 = JSON.parse(run(['exportcsv', book12, '数据', dataCsv]).stdout || '{}')
  const dataText = readFileSync(dataCsv, 'utf8')
  check('CSV 只导选中表', ex2.rows === 1 && dataText.includes('第二个') && !dataText.includes('甲,乙'))
  check('exportcsv 表名不存在报错', run(['exportcsv', book12, '没有这张', csv12]).status !== 0)
  check('exportcsv 目录不存在报错', run(['exportcsv', book12, 'Sheet1', join(dir12, 'nope', 'x.csv')]).status !== 0)
  // create 的名字守卫
  const dup = run(['new', join(dir12, 'dup.xlsx'), 'A,a'])
  check('new 大小写重名按去重收下', dup.status === 0 && JSON.stringify(JSON.parse(dup.stdout || '{}').sheets) === JSON.stringify(['A']), dup.stderr?.slice(0, 120))
  check('new 去重后仍落盘', existsSync(join(dir12, 'dup.xlsx')))
  check('new 非法表名报错', run(['new', join(dir12, 'bad.xlsx'), 'A/B']).status !== 0)
  check('new 非法名不落盘', !existsSync(join(dir12, 'bad.xlsx')))

  // --- v0.383 打印设置 ---
  const fixture11 = await makeXlsx()
  check('初始无打印设置', JSON.parse(run(['printget', fixture11, 'Sheet1']).stdout || '{}').print === null)
  const ps1 = run(['printset', fixture11, 'Sheet1', JSON.stringify({
    orientation: 'landscape', paperSize: 9, fitToPage: true, fitToWidth: 1,
    printArea: 'A1:F20', titleRows: [0, 0], margins: { top: 0.5, left: 0.4 },
    gridLines: false, hCentered: true,
  })])
  check('printset 退出 0', ps1.status === 0, ps1.stderr?.slice(0, 160))
  check('printset 回 cleared=false', JSON.parse(ps1.stdout || '{}').cleared === false)
  const pg1 = JSON.parse(run(['printget', fixture11, 'Sheet1']).stdout || '{}').print
  check('打印设置落盘可重读', pg1?.orientation === 'landscape' && pg1?.paperSize === 9)
  check('fitToPage/fitToWidth 落盘', pg1?.fitToPage === true && pg1?.fitToWidth === 1)
  check('printArea 落盘为矩形', pg1?.printArea?.startRow === 0 && pg1?.printArea?.endColumn === 5)
  check('titleRows 落盘', JSON.stringify(pg1?.titleRows) === JSON.stringify([0, 0]))
  check('margins 落盘', pg1?.margins?.top === 0.5)
  // 增量：只改 scale，并用 null 摘掉 fitToPage
  run(['printset', fixture11, 'Sheet1', JSON.stringify({ scale: 80, fitToPage: null })])
  const pg2 = JSON.parse(run(['printget', fixture11, 'Sheet1']).stdout || '{}').print
  check('增量保留旧字段', pg2?.scale === 80 && pg2?.orientation === 'landscape')
  check('null 摘掉 fitToPage', pg2?.fitToPage === false)
  check('非法 orientation 报错', run(['printset', fixture11, 'Sheet1', JSON.stringify({ orientation: 'diagonal' })]).status !== 0)
  check('scale 越界报错', run(['printset', fixture11, 'Sheet1', JSON.stringify({ scale: 5 })]).status !== 0)
  check('titleRows 反序报错', run(['printset', fixture11, 'Sheet1', JSON.stringify({ titleRows: [3, 1] })]).status !== 0)
  const pc = run(['printclear', fixture11, 'Sheet1'])
  check('printclear 回 cleared=true', JSON.parse(pc.stdout || '{}').cleared === true)
  check('printclear 后为空', JSON.parse(run(['printget', fixture11, 'Sheet1']).stdout || '{}').print === null)

  // --- v0.382 条件格式 ---
  const fixture10 = await makeXlsx()
  const cfRule1 = JSON.stringify({ kind: 'cell', sub: 'number', op: 'greaterThan', v1: 90, fmt: { bg: '#ffcccc', cl: '#990000' } })
  const cf1 = run(['cfadd', fixture10, 'Sheet1', 'A1:A10', cfRule1])
  check('cfadd 退出 0', cf1.status === 0, cf1.stderr?.slice(0, 160))
  check('cfadd 回 1 条', JSON.parse(cf1.stdout || '{}').rules === 1)
  const cfs1 = JSON.parse(run(['cfs', fixture10, 'Sheet1']).stdout || '{}')
  check('cfs 落盘可重读', cfs1.count === 1 && cfs1.rules?.[0]?.kind === 'cell')
  check('cfs 记下区域', JSON.stringify(cfs1.rules?.[0]?.ranges) === JSON.stringify(['A1:A10']))
  check('cfs 记下 sub/op/v1', cfs1.rules?.[0]?.sub === 'number' && cfs1.rules?.[0]?.op === 'greaterThan' && cfs1.rules?.[0]?.v1 === 90)
  check('cfs 记下高亮底色', cfs1.rules?.[0]?.fmt?.bg === '#ffcccc')
  run(['cfadd', fixture10, 'Sheet1', 'A1:A10', JSON.stringify({ kind: 'colorScale', scale: [{ color: '#63be7b', t: 'min' }, { color: '#f8696b', t: 'max' }] })])
  run(['cfadd', fixture10, 'Sheet1', 'A1:A10', JSON.stringify({ kind: 'dataBar', bar: { min: { t: 'min' }, max: { t: 'max' }, pos: '#638ec6' } })])
  run(['cfadd', fixture10, 'Sheet1', 'A1:A10', JSON.stringify({ kind: 'iconSet', iconStyle: '3TrafficLights1' })])
  const cfs4 = JSON.parse(run(['cfs', fixture10, 'Sheet1']).stdout || '{}')
  check('四类规则都能落', cfs4.count === 4 && ['cell', 'colorScale', 'dataBar', 'iconSet'].every((k) => cfs4.rules?.some((r) => r.kind === k)))
  check('cfs 区域过滤空', JSON.parse(run(['cfs', fixture10, 'Sheet1', 'B1:B2']).stdout || '{}').count === 0)
  check('非法 kind 报错', run(['cfadd', fixture10, 'Sheet1', 'C1', JSON.stringify({ kind: 'sparkline' })]).status !== 0)
  check('cell 缺 fmt 报错', run(['cfadd', fixture10, 'Sheet1', 'C1', JSON.stringify({ kind: 'cell', sub: 'number' })]).status !== 0)
  check('cell 缺 sub 报错', run(['cfadd', fixture10, 'Sheet1', 'C1', JSON.stringify({ kind: 'cell', fmt: { bg: '#fff' } })]).status !== 0)
  check('colorScale 少于两档报错', run(['cfadd', fixture10, 'Sheet1', 'C1', JSON.stringify({ kind: 'colorScale', scale: [{ color: '#fff', t: 'min' }] })]).status !== 0)
  check('dataBar 缺 bar 报错', run(['cfadd', fixture10, 'Sheet1', 'C1', JSON.stringify({ kind: 'dataBar' })]).status !== 0)
  check('iconSet 缺 iconStyle 报错', run(['cfadd', fixture10, 'Sheet1', 'C1', JSON.stringify({ kind: 'iconSet' })]).status !== 0)
  const cfc = run(['cfclear', fixture10, 'Sheet1', 'A1:A10'])
  check('cfclear 摘 4 条', JSON.parse(cfc.stdout || '{}').removed === 4 && JSON.parse(cfc.stdout || '{}').rules === 0)
  check('info 回条件格式计数', JSON.parse(run(['info', fixture10]).stdout || '{}').sheets?.[0]?.condFormats === 0)

  // --- v0.381 数据验证 ---
  const fixture9 = await makeXlsx()
  const dv1 = run(['dvset', fixture9, 'Sheet1', 'A1:A5', 'list', '甲,乙,丙', '-', JSON.stringify({ blank: true, dropdown: false, errStyle: 'warning', errTitle: '输入有误', err: '请从下拉里选' })])
  check('dvset 退出 0', dv1.status === 0, dv1.stderr?.slice(0, 160))
  check('dvset 回 1 条', JSON.parse(dv1.stdout || '{}').validations === 1)
  const dvs1 = JSON.parse(run(['dvs', fixture9, 'Sheet1']).stdout || '{}')
  check('dvs 落盘可重读', dvs1.count === 1 && dvs1.validations?.[0]?.type === 'list')
  check('dvs 记下区域', JSON.stringify(dvs1.validations?.[0]?.ranges) === JSON.stringify(['A1:A5']))
  check('dvs 记下列表串', dvs1.validations?.[0]?.f1 === '甲,乙,丙')
  check('dvs 记下错误提示', dvs1.validations?.[0]?.err === '请从下拉里选' && dvs1.validations?.[0]?.errStyle === 'warning')
  check('dvs 记下 dropdown=false', dvs1.validations?.[0]?.dropdown === false)
  run(['dvset', fixture9, 'Sheet1', 'B1:B3', 'whole', '1', '10'])
  const dvs2 = JSON.parse(run(['dvs', fixture9, 'Sheet1']).stdout || '{}')
  check('whole 缺省 between', dvs2.count === 2 && dvs2.validations?.[1]?.op === 'between' && dvs2.validations?.[1]?.f2 === '10')
  const dv3 = run(['dvset', fixture9, 'Sheet1', 'A1:A2', 'list', '是,否'])
  check('相交写替换旧规则', JSON.parse(dv3.stdout || '{}').replaced === 1 && JSON.parse(dv3.stdout || '{}').validations === 2)
  const dvs3 = JSON.parse(run(['dvs', fixture9, 'Sheet1', 'A2:A2']).stdout || '{}')
  check('区域过滤按相交算', dvs3.count === 1 && dvs3.validations?.[0]?.f1 === '是,否')
  run(['dvset', fixture9, 'Sheet1', 'C1:C2', 'custom', '=LEN(C1)>0', '-'])
  check('custom 可写', JSON.parse(run(['dvs', fixture9, 'Sheet1', 'C1:C2']).stdout || '{}').count === 1)
  check('非法 type 报错', run(['dvset', fixture9, 'Sheet1', 'D1', 'number', '1']).status !== 0)
  check('between 缺 f2 报错', run(['dvset', fixture9, 'Sheet1', 'D1', 'whole', '1']).status !== 0)
  check('非法 errStyle 报错', run(['dvset', fixture9, 'Sheet1', 'D1', 'list', 'x', '-', JSON.stringify({ errStyle: 'loud' })]).status !== 0)
  check('缺 f1 报错', run(['dvset', fixture9, 'Sheet1', 'D1', 'list']).status !== 0)
  const dvc = run(['dvclear', fixture9, 'Sheet1', 'A1:A5'])
  check('dvclear 摘 1 条', JSON.parse(dvc.stdout || '{}').removed === 1 && JSON.parse(dvc.stdout || '{}').validations === 2)
  check('info 回验证计数', JSON.parse(run(['info', fixture9]).stdout || '{}').sheets?.[0]?.dataValidations === 2)

  // --- v0.380 批注与链接写入 ---
  const fixture8 = await makeXlsx()
  const note1 = run(['note', fixture8, 'Sheet1', 'A1', '复核这一列', 'Ana'])
  check('note 退出 0', note1.status === 0, note1.stderr?.slice(0, 160))
  check('note 新建回 created', JSON.parse(note1.stdout || '{}').created === true)
  const notes1 = JSON.parse(run(['notes', fixture8, 'Sheet1']).stdout || '{}')
  check('notes 落盘可重读', notes1.count === 1 && notes1.notes?.[0]?.text === '复核这一列')
  check('notes 带作者', notes1.notes?.[0]?.author === 'Ana')
  const note2 = run(['note', fixture8, 'Sheet1', 'A1', '复核这一列（改）'])
  check('同格再写是改不是新增', JSON.parse(note2.stdout || '{}').created === false)
  const notes2 = JSON.parse(run(['notes', fixture8, 'Sheet1']).stdout || '{}')
  check('改写后正文更新', notes2.notes?.[0]?.text === '复核这一列（改）')
  check('改写不传作者则保留', notes2.notes?.[0]?.author === 'Ana')
  check('notes 区域过滤空', JSON.parse(run(['notes', fixture8, 'Sheet1', 'B1:B2']).stdout || '{}').count === 0)
  check('note 空正文报错', run(['note', fixture8, 'Sheet1', 'A1', '   ']).status !== 0)

  const link1 = run(['link', fixture8, 'Sheet1', 'B2', 'https://example.com', '官网'])
  check('link 退出 0', link1.status === 0, link1.stderr?.slice(0, 160))
  check('link 新建回 created', JSON.parse(link1.stdout || '{}').created === true)
  const links1 = JSON.parse(run(['links', fixture8, 'Sheet1']).stdout || '{}')
  check('links 落盘可重读', links1.count === 1 && links1.links?.[0]?.url === 'https://example.com')
  check('links 带提示', links1.links?.[0]?.tip === '官网')
  const link2 = run(['linkloc', fixture8, 'Sheet1', 'B2', 'Sheet1!A1'])
  check('改成内跳转是改不是新增', JSON.parse(link2.stdout || '{}').created === false)
  const links2 = JSON.parse(run(['links', fixture8, 'Sheet1']).stdout || '{}')
  check('内跳转清掉 url', links2.links?.[0]?.url === null && links2.links?.[0]?.location === 'Sheet1!A1')
  check('link 缺 url/location 报错', run(['link', fixture8, 'Sheet1', 'B2', '   ']).status !== 0)
  check('javascript 链接挡掉', run(['link', fixture8, 'Sheet1', 'C3', 'javascript:alert(1)']).status !== 0)

  run(['clear', fixture8, 'Sheet1', 'A1', 'comments'])
  run(['clear', fixture8, 'Sheet1', 'B2', 'hyperlinks'])
  const info8 = JSON.parse(run(['info', fixture8]).stdout || '{}')
  check('clear 后批注归零', info8.sheets?.[0]?.notes === 0)
  check('clear 后链接归零', info8.sheets?.[0]?.links === 0)

  // --- v0.379 布局族：合并区 + 行列尺寸/隐藏 ---
  const fixture7 = await makeXlsx()
  const info7 = () => JSON.parse(run(['info', fixture7]).stdout || '{}')
  check('初始无合并区', info7().sheets?.[0]?.merges === 0)
  const mg1 = run(['merge', fixture7, 'Sheet1', 'A1:B2'])
  check('merge 退出 0', mg1.status === 0, mg1.stderr?.slice(0, 160))
  check('merge 回 1 块', JSON.parse(mg1.stdout || '{}').merges === 1)
  check('merge 落盘可重读', info7().sheets?.[0]?.merges === 1)
  const mg2 = run(['merge', fixture7, 'Sheet1', 'A1:B2'])
  check('merge 同块幂等', JSON.parse(mg2.stdout || '{}').already === true)
  check('merge 相交报错', run(['merge', fixture7, 'Sheet1', 'B2:C3']).status !== 0)
  check('merge 单格报错', run(['merge', fixture7, 'Sheet1', 'A1']).status !== 0)
  run(['merge', fixture7, 'Sheet1', 'C1:D2'])
  check('merge 相邻块可加', info7().sheets?.[0]?.merges === 2)
  const ug1 = run(['unmerge', fixture7, 'Sheet1', 'B2:C3'])
  check('unmerge 命中两块', JSON.parse(ug1.stdout || '{}').removed === 2)
  check('unmerge 后清零', info7().sheets?.[0]?.merges === 0)

  const rs1 = run(['rowset', fixture7, 'Sheet1', '2', '2', '30', '1'])
  check('rowset 退出 0', rs1.status === 0, rs1.stderr?.slice(0, 160))
  check('rowset 回隐藏行 [2,3]', JSON.stringify(info7().sheets?.[0]?.hiddenRows) === JSON.stringify([2, 3]))
  check('rowset 记下行高 30', info7().sheets?.[0]?.rowHeights?.['2'] === 30)
  run(['rowset', fixture7, 'Sheet1', '2', '-', '-', '0'])
  check('rowset 可单独取消隐藏', JSON.stringify(info7().sheets?.[0]?.hiddenRows) === JSON.stringify([3]))
  check('rowset 取消隐藏不动行高', info7().sheets?.[0]?.rowHeights?.['2'] === 30)
  const cs1 = run(['colset', fixture7, 'Sheet1', '1', '3', '120', '1'])
  check('colset 退出 0', cs1.status === 0, cs1.stderr?.slice(0, 160))
  check('colset 回隐藏列 [1,2,3]', JSON.stringify(info7().sheets?.[0]?.hiddenCols) === JSON.stringify([1, 2, 3]))
  check('colset 记下列宽 120', info7().sheets?.[0]?.colWidths?.['2'] === 120)
  run(['colset', fixture7, 'Sheet1', '1', '3', '-', '0'])
  check('colset 取消隐藏', JSON.stringify(info7().sheets?.[0]?.hiddenCols) === JSON.stringify([]))
  check('rowset 行高 0 报错', run(['rowset', fixture7, 'Sheet1', '1', '1', '0', '-']).status !== 0)
  check('rowset start 0 报错', run(['rowset', fixture7, 'Sheet1', '0', '1', '20', '-']).status !== 0)
  check('rowset count 0 报错', run(['rowset', fixture7, 'Sheet1', '1', '0', '20', '-']).status !== 0)
  check('colset 负宽报错', run(['colset', fixture7, 'Sheet1', '1', '1', '-1', '-']).status !== 0)

  // --- v0.377 工作表结构族 ---
  const fixture5 = await makeXlsx()
  const info5 = () => JSON.parse(run(['info', fixture5]).stdout || '{}')
  const names5 = () => (info5().sheets || []).map((s) => s.name)
  const add1 = run(['addsheet', fixture5, 'Data'])
  check('addsheet 退出 0', add1.status === 0, add1.stderr?.slice(0, 160))
  check('addsheet 追加到末尾', JSON.stringify(names5()) === JSON.stringify(['Sheet1', 'Data']))
  const add2 = run(['addsheet', fixture5, 'Cover', '0'])
  check('addsheet 可插到头部', add2.status === 0 && JSON.stringify(names5()) === JSON.stringify(['Cover', 'Sheet1', 'Data']))
  check('addsheet 重名报错', run(['addsheet', fixture5, 'Cover']).status !== 0)
  check('addsheet 非法名报错', run(['addsheet', fixture5, 'A[B]']).status !== 0)
  check('addsheet 越界报错', run(['addsheet', fixture5, 'X', '99']).status !== 0)
  // 跨表公式与改名跟改
  run(['write', fixture5, 'Data', 'A1', '[[7]]'])
  run(['write', fixture5, 'Sheet1', 'B1', '[["=Data!A1"]]'])
  const rename1 = run(['renamesheet', fixture5, 'Data', '月 报'])
  check('renamesheet 退出 0', rename1.status === 0, rename1.stderr?.slice(0, 160))
  check('renamesheet 报 1 枚公式跟改', JSON.parse(rename1.stdout || '{}').formulas === 1)
  const evalRenamed = JSON.parse(run(['eval', fixture5, 'Sheet1', "='月 报'!A1"]).stdout || '{}')
  check('改名后跨表公式仍算对', evalRenamed.result === 7)
  check('改名后表序不变', JSON.stringify(names5()) === JSON.stringify(['Cover', 'Sheet1', '月 报']))
  check('改名撞已有表报错', run(['renamesheet', fixture5, 'Cover', 'sheet1']).status !== 0)
  // 复制：内部自引用跟着改名
  run(['write', fixture5, '月 报', 'B1', JSON.stringify([["='月 报'!A1+1"]])])
  const dup1 = run(['dupsheet', fixture5, '月 报', '年报'])
  check('dupsheet 退出 0', dup1.status === 0, dup1.stderr?.slice(0, 160))
  const dupObj = JSON.parse(dup1.stdout || '{}')
  check('dupsheet 插在源表之后', dupObj.index === 3)
  check('dupsheet 报 1 枚内部引用跟改', dupObj.formulas === 1)
  check('dupsheet 后表序', JSON.stringify(names5()) === JSON.stringify(['Cover', 'Sheet1', '月 报', '年报']))
  const evalCopy = JSON.parse(run(['eval', fixture5, '年报', "='年报'!A1+1"]).stdout || '{}')
  check('复制品内部引用算对', evalCopy.result === 8)
  // 移动
  const mv1 = run(['movesheet', fixture5, '年报', '0'])
  check('movesheet 退出 0', mv1.status === 0)
  check('movesheet 移到头部', JSON.stringify(names5()) === JSON.stringify(['年报', 'Cover', 'Sheet1', '月 报']))
  check('movesheet 越界报错', run(['movesheet', fixture5, '年报', '9']).status !== 0)
  // 删除
  const del1 = run(['delsheet', fixture5, '年报'])
  check('delsheet 退出 0', del1.status === 0)
  check('delsheet 后表序', JSON.stringify(names5()) === JSON.stringify(['Cover', 'Sheet1', '月 报']))
  run(['delsheet', fixture5, '月 报'])
  run(['delsheet', fixture5, 'Cover'])
  check('只剩一枚表', JSON.stringify(names5()) === JSON.stringify(['Sheet1']))
  check('不能删最后一枚表', run(['delsheet', fixture5, 'Sheet1']).status !== 0)

  // --- MCP stdio 协议 ---
  const rpc = (id, method, params) =>
    JSON.stringify({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) })
  const mcpBook = join(dir12, 'mcp-new.xlsx')
  const mcpCsv = join(dir12, 'mcp-new.csv')
  const session = [
    rpc(1, 'initialize'),
    rpc(2, 'tools/list'),
    rpc(3, 'tools/call', { name: 'session.new', arguments: { path: mcpBook, sheets: ['MCP', 'Sheet1'] } }),
    rpc(4, 'tools/call', { name: 'session.open', arguments: { path: fixture } }),
    rpc(5, 'tools/call', { name: 'range.read', arguments: { sheet: 'Sheet1', range: 'A1' } }),
    rpc(6, 'tools/call', { name: 'formula.eval', arguments: { sheet: 'Sheet1', formula: '=A1+A2' } }),
    rpc(7, 'tools/call', { name: 'range.format', arguments: { sheet: 'Sheet1', range: 'A1', bold: true } }),
    rpc(8, 'tools/call', { name: 'sheet.add', arguments: { name: 'Data2' } }),
    rpc(9, 'tools/call', { name: 'range.clear', arguments: { sheet: 'Sheet1', range: 'A1', what: 'contents' } }),
    rpc(10, 'tools/call', { name: 'range.merge', arguments: { sheet: 'Sheet1', range: 'A1:B2' } }),
    rpc(11, 'tools/call', { name: 'rows.set', arguments: { sheet: 'Sheet1', start: 1, height: 40, hidden: true } }),
    rpc(12, 'tools/call', { name: 'note.set', arguments: { sheet: 'Sheet1', cell: 'A1', text: 'MCP 批注' } }),
    rpc(13, 'tools/call', { name: 'link.set', arguments: { sheet: 'Sheet1', cell: 'B1', url: 'https://example.com' } }),
    rpc(14, 'tools/call', { name: 'validation.set', arguments: { sheet: 'Sheet1', range: 'A1:A3', type: 'list', f1: '甲,乙' } }),
    rpc(15, 'tools/call', { name: 'condfmt.add', arguments: { sheet: 'Sheet1', range: 'A1:A3', kind: 'cell', sub: 'number', op: 'greaterThan', v1: 5, fmt: { bg: '#ffeecc' } } }),
    rpc(16, 'tools/call', { name: 'print.set', arguments: { sheet: 'Sheet1', orientation: 'landscape', paperSize: 9 } }),
    rpc(17, 'tools/call', { name: 'workbook.exportCsv', arguments: { sheet: 'Sheet1', path: mcpCsv } }),
    rpc(18, 'tools/call', { name: 'cell.get', arguments: { sheet: 'Sheet1', cell: 'B1' } }),
    rpc(19, 'tools/call', { name: 'name.set', arguments: { name: 'MCP预算', value: 'Sheet1!$A$2' } }),
    rpc(20, 'tools/call', { name: 'name.list', arguments: {} }),
    rpc(21, 'tools/call', { name: 'name.delete', arguments: { name: 'MCP预算' } }),
    rpc(22, 'tools/call', { name: 'freeze.set', arguments: { sheet: 'Sheet1', rows: 1, cols: 0 } }),
    rpc(23, 'tools/call', { name: 'freeze.get', arguments: { sheet: 'Sheet1' } }),
    rpc(24, 'tools/call', { name: 'freeze.clear', arguments: { sheet: 'Sheet1' } }),
    rpc(25, 'tools/call', { name: 'filter.set', arguments: { sheet: 'Sheet1', range: 'A1:B2' } }),
    rpc(26, 'tools/call', { name: 'filter.get', arguments: { sheet: 'Sheet1' } }),
    rpc(27, 'tools/call', { name: 'filter.clear', arguments: { sheet: 'Sheet1' } }),
    rpc(28, 'tools/call', { name: 'range.copy', arguments: { sheet: 'Sheet1', range: 'A1:B2', to: 'D4' } }),
    rpc(29, 'tools/call', { name: 'no.such', arguments: {} }),
  ].join('\n') + '\n'

  const mcp = run(['mcp'], session)
  check('MCP 退出 0', mcp.status === 0, mcp.stderr?.slice(0, 120))
  const lines = (mcp.stdout || '').trim().split('\n').filter(Boolean)
  check('MCP 每条请求一条响应（29 条）', lines.length === 29, `实得 ${lines.length}`)
  let resps = []
  try {
    resps = lines.map((l) => JSON.parse(l))
  } catch {
    bad.push('MCP 响应是合法 JSON')
  }
  if (resps.length === 29) {
    check('MCP 响应都有 jsonrpc=2.0', resps.every((r) => r.jsonrpc === '2.0'))
    check('MCP id 回显正确', resps.map((r) => r.id).join(',') === '1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19,20,21,22,23,24,25,26,27,28,29')
    check('initialize 返回协议版本', resps[0].result?.protocolVersion === '2024-11-05')
    check('tools/list 列出命令', Array.isArray(resps[1].result?.tools) && resps[1].result.tools.length >= 8)
    check('tools/list 含 range.format', resps[1].result?.tools?.some((t) => t.name === 'range.format'))
    check('tools/list 含 range.merge/rows.set', ['range.merge', 'rows.set'].every((n) => resps[1].result?.tools?.some((t) => t.name === n)))
    check('tools/list 含 note.set/link.set', ['note.set', 'link.set'].every((n) => resps[1].result?.tools?.some((t) => t.name === n)))
    check('tools/list 含 validation.set', resps[1].result?.tools?.some((t) => t.name === 'validation.set'))
    check('tools/list 含 condfmt.add', resps[1].result?.tools?.some((t) => t.name === 'condfmt.add'))
    check('tools/list 含 print.set', resps[1].result?.tools?.some((t) => t.name === 'print.set'))
    check('tools/list 含会话起点三枚', ['session.new', 'workbook.create', 'workbook.exportCsv', 'cell.get'].every((n) => resps[1].result?.tools?.some((t) => t.name === n)))
    check('tools/list 含命名区域三枚', ['name.set', 'name.list', 'name.delete'].every((n) => resps[1].result?.tools?.some((t) => t.name === n)))
    check('tools/list 含冻结窗格三枚', ['freeze.get', 'freeze.set', 'freeze.clear'].every((n) => resps[1].result?.tools?.some((t) => t.name === n)))
    check('tools/list 含自动筛选三枚', ['filter.get', 'filter.set', 'filter.clear'].every((n) => resps[1].result?.tools?.some((t) => t.name === n)))
    check('tools/list 含 range.copy', resps[1].result?.tools?.some((t) => t.name === 'range.copy'))
    check('tools/list range.format 有参数面', resps[1].result?.tools?.find((t) => t.name === 'range.format')?.inputSchema?.properties?.bold !== undefined)
    const newText = resps[2].result?.content?.[0]?.text
    check('MCP session.new 成功', newText?.includes('已新建') && existsSync(mcpBook), newText)
    check('session.open 成功', typeof resps[3].result?.content?.[0]?.text === 'string')
    const readText = resps[4].result?.content?.[0]?.text
    check('MCP range.read 结果含值', readText?.includes('values'))
    const evalText = resps[5].result?.content?.[0]?.text
    let evalVal = null
    try {
      evalVal = JSON.parse(evalText).result
    } catch {
      /* 下方断言会记失败 */
    }
    check('MCP formula.eval 结果 =5', evalVal === 5, `实得 ${evalText}`)
    const fmtText = resps[6].result?.content?.[0]?.text
    check('MCP range.format 返回字段', fmtText?.includes('bold'))
    const addText = resps[7].result?.content?.[0]?.text
    check('MCP sheet.add 返回新表名', addText?.includes('Data2'))
    const clrText = resps[8].result?.content?.[0]?.text
    check('MCP range.clear 返回 what', clrText?.includes('contents'))
    const mgText = resps[9].result?.content?.[0]?.text
    check('MCP range.merge 返回 merges', mgText?.includes('merges'))
    const rsText = resps[10].result?.content?.[0]?.text
    check('MCP rows.set 返回 hiddenRows', rsText?.includes('hiddenRows'))
    const noteText = resps[11].result?.content?.[0]?.text
    check('MCP note.set 返回 notes', noteText?.includes('notes'))
    const linkText = resps[12].result?.content?.[0]?.text
    check('MCP link.set 返回 links', linkText?.includes('links'))
    const dvText = resps[13].result?.content?.[0]?.text
    check('MCP validation.set 返回 validations', dvText?.includes('validations'))
    const cfText = resps[14].result?.content?.[0]?.text
    check('MCP condfmt.add 返回 rules', cfText?.includes('rules'))
    const printText = resps[15].result?.content?.[0]?.text
    check('MCP print.set 返回 print', printText?.includes('print'))
    const exText = resps[16].result?.content?.[0]?.text
    check('MCP exportCsv 返回字节', exText?.includes('bytes') && existsSync(mcpCsv))
    const cgText = resps[17].result?.content?.[0]?.text
    check('MCP cell.get 返回 present', cgText?.includes('present') && cgText?.includes('condFormats'))
    const nsText = resps[18].result?.content?.[0]?.text
    check('MCP name.set 返回 created', nsText?.includes('created') && nsText?.includes('MCP预算'))
    const nlText = resps[19].result?.content?.[0]?.text
    check('MCP name.list 返回 count', nlText?.includes('count') && nlText?.includes('MCP预算'))
    const ndText = resps[20].result?.content?.[0]?.text
    check('MCP name.delete 返回 removed', ndText?.includes('removed') && ndText?.includes('MCP预算'))
    const fzText = resps[21].result?.content?.[0]?.text
    check('MCP freeze.set 返回 A2', fzText?.includes('freeze') && fzText?.includes('A2'))
    const fzgText = resps[22].result?.content?.[0]?.text
    check('MCP freeze.get 返回 A2', fzgText?.includes('freeze') && fzgText?.includes('A2'))
    const fzcText = resps[23].result?.content?.[0]?.text
    check('MCP freeze.clear 返回 cleared', fzcText?.includes('cleared'))
    const fsText = resps[24].result?.content?.[0]?.text
    check('MCP filter.set 返回 A1:B2', fsText?.includes('filter') && fsText?.includes('A1:B2'))
    const fgText = resps[25].result?.content?.[0]?.text
    check('MCP filter.get 返回 A1:B2', fgText?.includes('filter') && fgText?.includes('A1:B2'))
    const fcText = resps[26].result?.content?.[0]?.text
    check('MCP filter.clear 返回 cleared', fcText?.includes('cleared'))
    const rcText = resps[27].result?.content?.[0]?.text
    check('MCP range.copy 返回 covered', rcText?.includes('covered') && rcText?.includes('D4:E5'))
    check('未知工具报 -32601', resps[28].error?.code === -32601)
  }
} else {
  bad.push('请先编译 sheet-cli: cd src-tauri && cargo build --bin sheet-cli')
}

console.log(`\n=== sheet-cli 守卫：${ok.length} 通过 / ${bad.length} 失败 ===`)
for (const b of bad) console.log('  FAIL', b)
if (bad.length) process.exit(1)
