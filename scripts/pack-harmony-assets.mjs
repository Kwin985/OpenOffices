// 把 dist-harmony 打成 rawfile/www.zip（正斜杠路径 + DEFLATE），并写 www.version。
// 用法：node scripts/pack-harmony-assets.mjs [rawfile 目录]
import JSZip from 'jszip'
import { readdirSync, readFileSync, writeFileSync, mkdirSync, statSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const dist = join(root, 'dist-harmony')
const target =
  process.argv[2] ?? join(root, '..', 'ArtsOffice', 'entry', 'src', 'main', 'resources', 'rawfile')

const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const stamp = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14)
const version = `${pkg.version}-${stamp}`

const zip = new JSZip()

function addDir(dir) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    const info = statSync(full)
    if (info.isDirectory()) {
      addDir(full)
      continue
    }
    const rel = relative(dist, full).split(sep).join('/')
    if (rel.endsWith('.map')) continue
    zip.file(rel, readFileSync(full))
  }
}

addDir(dist)
const data = await zip.generateAsync({
  type: 'nodebuffer',
  compression: 'DEFLATE',
  compressionOptions: { level: 6 },
  platform: 'UNIX',
})
mkdirSync(target, { recursive: true })
writeFileSync(join(target, 'www.zip'), data)
writeFileSync(join(target, 'www.version'), version)
console.log(
  `www.zip ${(data.length / 1048576).toFixed(1)} MiB · ${zip.files ? Object.keys(zip.files).length : '?'} 条目 · 版本 ${version}`,
)
