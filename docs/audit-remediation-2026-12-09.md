# 2026-12-09 审计与整改结论

> 本件只记本轮审计的实测数字与整改落点。README 的 v0.312–v0.356 共 45 节仍是未提交内容，
> 按房规「落点在别人文件里就换落点」，本轮文档不并 README、不改历史快照。

## 一、审计时的三份代码

| 对象 | 版本 | 谁在验它 |
| --- | --- | --- |
| 提交树 `425a80e` | v0.261–v0.311 | `check:clean`（`git archive HEAD`）、五本账（`git show HEAD`） |
| 工作树 | v0.356，126 个未提交文件（+5,427 / −7,758） | 只被 `tsc --noEmit` 与 `vite build` 验到 |
| 账本 JSON | 最后落盘 v0.232 | 数字停在保真 99.0% / 98.4%，provenance `modules: 84` |

对照：HEAD 已跟踪 `src/lib` 113 枚、工作树 130 枚（本轮删孤儿后 129 枚）。
**没有任何一条门禁同时覆盖这三者。** `assertAtRef('src/lib/docx.ts')` 因 docx.ts 未提交，
令 docx 往返账自 v0.312 起直接拒跑——`check-all --skip-slow` 实测 **11/12**，
唯一红不是数字退化，是"先提交再跑账"的硬闸。

## 二、实测门禁

- 工作树 `tsc --noEmit`：0 错；`vite build`：✓ 27.81s。
- `bench-bundle`：入口 6 件 / 267.4 KB 原始 / 82.8 KB gzip；全量 72 件 / 24.44 MB / 6.42 MB gzip。
- `perf:budget`：84/84（复跑两次一致）。
- 五本账在 HEAD 上：docx 保真 701 对、99.0% / 98.4% 复现一致；跑完 provenance 被自动复位（已还原 2 份）。
- `pnpm test`（183 份）：**169 通过 / 14 失败 / 0 跳过，7820s**。

## 三、14 条红的定性

全部非产品回归。逐条复跑取证：

1. 10 条是 CSS 断言追丢：v0.335–v0.339 把样式从 `.tsx` 抽到组件 CSS，测试仍去 `src/index.css` 找
   （`PptEditor.css:689/91`、`Workspace.css:1236/1095` 等都在）。
2. 2 条是 `docx.ts` 拆出 `docx-light.ts`：`filterDocComments` 在 `docx-light.ts:34`，
   `initials?: string` 在 `docx-light.ts:15`。
3. 2 条是 PptEditor 手势/补丁重构（v0.273）：`e.clientX` 改 `pt.x`，
   `patchMaster({...})` 多带 `'master.drag'` 合帧键；换算逻辑仍在 `PptEditor.tsx:1290–1291`。
4. 1 条是孤儿模块：`slide-title-filter.ts` 自 v0.305 起产品侧零引用，只剩它自己的测试在续命。
5. 1 条是环境：`test-ods-roundtrip` 在沙箱里被 `wmic.exe` 黑名单误杀；单跑 12/12 通过。

## 四、整改落点（本轮两笔提交的第一笔 `da3973f`）

- **① 12 条守卫改落点**：断言读「原 index.css + 拆出的组件 CSS」并集；
  comment-filter / comment-initials 改读 `docx-light.ts` 并把旧断言换成真接线判据；
  hf-format-codes 的 UI 落点换成 `SheetPrintPanel.tsx`；master-rect 两条跟 `pt.x` 与新签名。
  12 条逐条实测全绿（21/21、12/12、38/38、16/16、112/112、40/40、28/28、52/52、73/73、19/19、41/41、59/59）。
- **② 仓库卫生**：`.gitignore` 增 `dist-*/`、`.arts/`、`.security/`、`*.genie`；
  5 个 `dist-*` 共约 256MB 不再进未跟踪清单；删根目录 `App.tsx` / `fs.ts` 旧副本。
- **③ 孤儿清理**：删 `src/lib/slide-title-filter.ts` 与其测试；
  `run-tests --list` 由 183 → **182 份，0 可选**。

## 五、口径与未结

- 全量套件未重跑。按实测推算：原 169 通过 + 12 条修绿 + ODS 单跑绿 − 1 条删除 = **182/182**；
  这是推算，不是重新实测。
- 仍未结：126+ 个未提交文件（CSS 拆分 / 新组件 / 新 lib / 12 个新测试）；
  五本账停在 v0.232；往返账 `assertAtRef` 仍拒跑；最新 tag `v0.96.0` 落后代码 v0.356 共 260 轮。
- `docs/wps-gap-assessment.md` 停 v0.247、`real-corpus-report.md` 停 v0.253、
  `odt-chain-gaps.md` 停 v0.228、`xlsx-styles-gap.md` 停 v0.220——96 轮能力增量尚未进差距表。
- 建议顺序：分批提交未跟踪文件（未跟踪模块必须一起进）→ 重跑五本账落盘 → 更新差距评估 → 定发版口径。

## 六、CSS 拆分批次入库（`6c75ea7`）

- 15 个文件：`src/index.css` 由 5,584 行收到 578 行，8 份组件 CSS 共 5,321 行入库；
  6 个已跟踪组件只取 **8 行 CSS import**（DocEditor 1、PdfViewer 1、PptEditor 2、Presenter 2、
  SheetEditor 1、Workspace 1），同文件里的功能改动一字未并，留给后续批次。
- 类名守恒实测：`HEAD:src/index.css` 的 545 个类名，与「新 index.css + 8 份组件 CSS」的 570 个类名并集相减，**缺失 0**；
  其中 12 个只在 `DocPagePanel.css` / `DocStylePanel.css` 里，因此这两份也同批入库（样式先于组件落位，但类名不丢）。
- 门禁：`CLEAN_TAG=cssbatch-… node scripts/check-clean-tree.mjs --index` → `tsc --noEmit` PASS、`vite build` PASS（4m38s）。
  这是**暂存树**口径，不是工作树；工作树里尚未提交的功能改动不在这一次的证明范围。
- 口径：这一笔只交样式落点与 import；新组件的 `.tsx`、新 lib、新测试与 README 的 45 节仍在未提交区。
- 入库后剩余未提交改动 105 项（其中未跟踪 36 项），本地领先远端 3 笔。
