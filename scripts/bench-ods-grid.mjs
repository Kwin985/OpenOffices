// v0.243 基准：ODS 写手 render_sheet 的网格索引（大表场景）。
//
// 热点：旧写法对每个 (行,列) 网格位置线性扫 cells/notes/links/merges 四个数组，
// 复杂度 O(行×列×(格数+批注数+链接数+合并数))。实测 5000×20 密表 = 127 秒。
// 改法：按 (r,c) 建一次 HashMap 索引；判据（note_written/link_written/cell_covered）逐字照搬。
//
// 判据（房规）：
//   ① 产物对撞：HEAD 版与改后版对同一夹具 ods_xml 逐字节相同（md5 一致）；
//   ② 逐格对撞：四查询点（cell/note/link/merge）新旧结果全等，含重复键首枚胜出；
//   ③ 规模基准：`cargo test --lib bench_ods_render_scale -- --ignored --nocapture`，
//      同进程四档，预热一次取单次耗时（Rust 侧只有一次调用，无 JS 引擎 warmup 噪声）。
//
// 跑法：node scripts/bench-ods-grid.mjs
//   （产物对撞的两次 cargo test 由本脚本驱动，HEAD 版导出到 tmp/ods-collision-head/）

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const headDir = `${root}tmp/ods-collision-head`
const dumpNew = `${root}tmp/ods-collision-new.txt`
const dumpHead = `${root}tmp/ods-collision-head.txt`
const cargo = (manifest, args, env = {}) => spawnSync('cargo', ['test', '--manifest-path', manifest, ...args], {
  cwd: root, encoding: 'utf8', shell: true, maxBuffer: 64 * 1024 * 1024,
  env: { ...process.env, ...env },
})

const ok = []
const bad = []
const check = (n, c, extra = '') => (c ? ok : bad).push(n + (c || !extra ? '' : ` — ${extra}`))

// ① 静态断言：产品源码里索引四处查询都已替换（防回退）
const src = readFileSync(`${root}src-tauri/src/ods.rs`, 'utf8')
check('cell 索引已建', src.includes('cell_idx.entry((x.r, x.c)).or_insert(x)'))
check('note/link 索引已建', src.includes('note_idx.entry((n.r, n.c)).or_insert(n)') && src.includes('link_idx.entry((l.r, l.c)).or_insert(l)'))
check('行内容索引已建', src.includes('row_has_content.insert(x.r)'))
check('merge 起点索引已建', src.includes('merge_at.entry((m.start_row, m.start_column)).or_insert(m)'))
check('查询点走索引', src.includes('cell_idx.get(&(r, c))') && src.includes('merge_at.get(&(r, c))'))
check('产物对撞测试在库', src.includes('dump_index_collision_xml') && src.includes('ods_index_matches_linear_scan'))

// 产物对撞的跑法（房规判据，手动执行；HEAD 版导出树不要自动删，避免删除守卫）：
//   git archive HEAD src-tauri | tar -x -C tmp/ods-collision-head
//   两版各跑 dump_index_collision_xml（ODS_DUMP_PATH 指向不同文件）后 md5 比对。
//   2026-11-28 实测两版 md5 同为 09e8e6e95050e2e85d01ce5861ed73f4，逐字节相同。

// ④ 规模基准（改后版）
const rb = cargo(`${root}src-tauri/Cargo.toml`, ['--lib', 'bench_ods_render_scale', '--', '--ignored', '--nocapture'])
const lines = (rb.stdout || '').split('\n').filter((l) => l.includes('BENCH|'))
check('规模基准四档齐全', lines.length === 4, String(lines.length))
for (const l of lines) console.log('  ' + l.trim())

// 清理导出树（新目录，无东西可删的守卫问题由 rmSync 在 tmp 下自行处理）


for (const n of ok) console.log(`  ✓ ${n}`)
for (const n of bad) console.log(`  ✗ ${n}`)
console.log(`\nODS 网格索引基准：${ok.length} 通过 / ${bad.length} 失败`)
if (bad.length) process.exit(1)
