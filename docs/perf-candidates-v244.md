# v0.244 性能候选证伪记录

这一轮不立新功能，先按 Explore 的盘点逐个量化 v0.243 之后剩余的性能候选。
结论：**四个候选全部证伪或收益不足**，不写代码改动。留这份记录防止未来重复立项。

判据统一：先用规模基准坐实「大文件下是否真变严重」，再决定是否动手。
房规㉚「复杂度高 ≠ 实际慢」，房规㊴「判死也要留硬证据」。

## 1. docx 写手 `patchPicSppr` / `patchWpsShapes` 的 O(N²)

代码事实：`for (const it of items)` 每项都从 `out` 第 0 字符 `indexOf` 找自己的
`docPr`，替换时整份 `document.xml` 切两半拼回——确实是 O(N²) 字节。

实测（`scripts/bench-pic-sppr.mjs`，N 张带 `blipRot` 的图）：

| N | 耗时 | 每张 |
|---|---|---|
| 10 | 5.5ms | 0.55ms |
| 50 | 3.5ms | 0.07ms |
| 100 | 3.4ms | 0.03ms |
| 200 | 13.6ms | 0.07ms |
| 400 | 99.4ms | 0.25ms |

N≤100 时是常数级，400 张才 99ms。而 `picSppr` 只收源包里带特殊填充/几何的属性，
真实文档极少有 400 张同时命中。**收益不足，不改**。
（额外风险：`patchWpsShapes` 会按正文删段落，位置重排，单调游标会改语义。）

## 2. pptx 每形状 7+ 次 `firstDesc` 子树遍历

代码事实：`shapeParagraphs`/`shapeExt`/`phType`/`shapeStyleOf`/`nameOf`/`altOf`/
`bodyStyleOf` 各查一次，`cNvPr`/`rPr`/`bodyPr` 缺失时走完整子树。

实测（`scripts/bench-shape-scan.mjs`，最坏口径：每形状都缺这三种）：
10 页×10 形状 17.3ms；40×10 47.7ms；120×10 94.5ms；40×40 80.3ms；40×120 184.5ms。
每形状约 0.04ms，线性增长，4800 形状（极端 deck）才 184ms。**收益不足，不改**。

## 3. docx 写手端到端（十几个补丁各扫整份 document.xml）

实测（`scripts/bench-docx-scale.mjs`）：
100 段 111ms、1000 段 180ms、5000 段 472ms、20000 段 2929ms（5.9MB 产物）。
每段落成本恒定在 ~100–180µs，线性；20000 段约 300 页，3 秒可接受。**不改**。

## 4. Rust 侧其它网格链的同类检查

- `csv.rs:52-74` 已有 `(r,c)` HashMap 索引，注释明写「逐格在 Vec 里线性找会让大表
  写成 O(行×列×格子数)」——v0.243 的 ODS 正是漏网的同一类，已修。
- `xlsx.rs:895-965` 读手对 calamine range 是一次线性遍历，网格里的 `grids.entry`
  也早已移到循环外（注释记着「百万格带图表就是百万次 String 分配」）。

四个候选证伪后，边际收益已低于「把已落地功能的第一版短板补上」——
于是本轮把邮件合并从纯文本重建升级为 PM JSON 级结构化合并（见 README v0.244）。
