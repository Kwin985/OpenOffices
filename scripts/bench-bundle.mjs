// 构建体积量具：区分「入口 HTML 真要预载的」与「全量产物」。
// 用法：node scripts/bench-bundle.mjs [--dir dist] [--json]
// 只读 dist，不参与产品打包；gzip 是单文件独立压缩的近似值，不是 HTTP 合并压缩。
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'

const args = process.argv.slice(2)
const dirArg = args.indexOf('--dir')
const dir = path.resolve(dirArg >= 0 ? args[dirArg + 1] : 'dist')
const json = args.includes('--json')

const html = fs.readFileSync(path.join(dir, 'index.html'), 'utf8')
const assetFiles = fs.existsSync(path.join(dir, 'assets'))
  ? fs.readdirSync(path.join(dir, 'assets')).filter((f) => /\.(?:js|css)$/.test(f))
  : []

// 入口预载 = HTML 里明写的入口，加上入口 JS 的静态 import 闭包。
// modulePreload 开关只影响 HTML 的 <link>，不该影响「首屏到底要执行哪些文件」的账。
const initial = new Set()
for (const m of html.matchAll(/<script[^>]+src="([^"]+\.js)"/g)) initial.add(path.basename(m[1]))
for (const m of html.matchAll(/<link[^>]+href="([^"]+\.(?:js|css))"/g)) initial.add(path.basename(m[1]))
const htmlPreload = new Set(initial)
const queue = [...initial].filter((f) => f.endsWith('.js'))
for (let i = 0; i < queue.length; i++) {
  const file = queue[i]
  const src = fs.readFileSync(path.join(dir, 'assets', file), 'utf8')
  for (const m of src.matchAll(/(?:from|import)\s*["']\.\/([^"']+\.js)["']/g)) {
    const dep = path.basename(m[1])
    if (!initial.has(dep)) {
      initial.add(dep)
      queue.push(dep)
    }
  }
}

function stat(file) {
  const buf = fs.readFileSync(path.join(dir, 'assets', file))
  return { file, raw: buf.length, gzip: zlib.gzipSync(buf, { level: 9 }).length }
}

const all = assetFiles.map(stat).sort((a, b) => b.raw - a.raw)
const initialStats = all.filter((x) => initial.has(x.file))
const sum = (xs, key) => xs.reduce((n, x) => n + x[key], 0)
const mb = (n) => `${(n / 1024 / 1024).toFixed(2)} MB`
const kb = (n) => `${(n / 1024).toFixed(1)} KB`
const fmt = (n) => (n >= 1024 * 1024 ? mb(n) : kb(n))

const report = {
  dir,
  htmlPreloadFiles: htmlPreload.size,
  initialFiles: initialStats.length,
  initialRaw: sum(initialStats, 'raw'),
  initialGzip: sum(initialStats, 'gzip'),
  allFiles: all.length,
  allRaw: sum(all, 'raw'),
  allGzip: sum(all, 'gzip'),
  initial: initialStats,
  largest: all.slice(0, 12),
}

if (json) {
  console.log(JSON.stringify(report, null, 2))
} else {
  console.log(`构建目录：${dir}`)
  console.log(`HTML 预载：${report.htmlPreloadFiles} 件`)
  console.log(`入口预载：${report.initialFiles} 件 / ${fmt(report.initialRaw)} 原始 / ${fmt(report.initialGzip)} gzip`)
  console.log(`全量产物：${report.allFiles} 件 / ${fmt(report.allRaw)} 原始 / ${fmt(report.allGzip)} gzip`)
  console.log('\n入口预载明细：')
  for (const x of initialStats.sort((a, b) => b.raw - a.raw)) {
    console.log(`  ${x.file}  ${fmt(x.raw)} / ${fmt(x.gzip)} gzip`)
  }
  console.log('\n最大产物：')
  for (const x of report.largest) {
    console.log(`  ${x.file}  ${fmt(x.raw)} / ${fmt(x.gzip)} gzip`)
  }
}
