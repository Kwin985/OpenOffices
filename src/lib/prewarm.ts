import type { DocKind } from '../store'
import { loadEditor, loadWorkspace } from './editors'

// 首页空闲时就把编辑器 chunk 的 fetch+evaluate 做完：与挂载点共用 lib/editors 那一份动态
// import，预热顺手把「已解析组件表」填上——首开时挂载点同步命中，不必等一次「加载完再渲染」。
// 挂在 App 而不是 Workspace 上，是因为启动后停在首页时 Workspace 尚未挂载——那时正是唯一
// 免费的空闲时间。
//
// 试过更激进的预热（空闲期真建一个 Univer 实例 + 空表、拿空白 PDF 走一遍渲染管线），
// 发布包实测首开耗时一位数都没降：那些库的编译在哪个 context 都要付一遍，提前跑不省。
// 所以这里只保留 chunk 预取——它确实把 chunk 请求从点击路径上挪走了。
//
// 公式 worker 也试过预热：它是**另一个线程的 context**，脚本 fetch+编译由线程自己付，主线程
// 只是等。为此还配了「卸载归还而非 terminate」的线程池把活线程留住——发布包实测冷开 911ms，
// 关掉预热与池子反而 877ms（热开 569/565 持平）。预热的 7.4MB 编译要和启动抢 CPU，
// 得不偿失，池子（lib/worker-pool.ts）已删，回到每个标签自己建、卸载即 terminate。
//
// v0.330：默认只预取 Writer / Impress；Univer 约 11MB 的 chunk 不再在首页空闲期
// 无条件解析。表格仍会在两种情况下预热：
//   1. 鼠标悬停/键盘聚焦到「新建表格」、表格卡片、表格模板或表格最近记录；
//   2. 打开 .xlsx 或 Ctrl+O 选中表格时，由 openPath 按扩展名预热。
// v0.332：PDF 栈（PdfViewer 126KB + pdfjs-vendor 329KB）也移出默认预热；PDF 没有
// 「新建」入口，只从最近记录/打开文件进入，二者都已按 kind 走 intent 预热。
// v0.333：Writer（DocEditor 187KB + tiptap-vendor 472KB）与 Impress 也移出默认预热；
// 首页空闲只预取 Workspace 外壳。四类编辑器统一由「首页意图 + 打开文件」触发：
// 首页入口在 pointerdown/悬停/聚焦时先取 chunk，打开文件在 openPath 里按扩展名
// 先取，Ctrl+N 也先取 Writer。这样不为不用的编辑器付首页空闲的 fetch/evaluate。
// v0.339：连「最近一条」的自动预取也去掉。最近记录已有自己的 intent 预热，而自动
// 预取会在最近一条是 PDF 时把整套 PDF 解析器拉进首页空闲，实测得不偿失。
let started = false
const warmed = new Set<string>()

const LOADERS: Record<DocKind, () => Promise<unknown>> = {
  doc: () => loadEditor('doc'),
  sheet: () => loadEditor('sheet'),
  ppt: () => loadEditor('ppt'),
  pdf: () => loadEditor('pdf'),
}

// 默认只预取外壳；四类编辑器统一走首页意图 / 打开文件 / Ctrl+N 的按需预热。

function warm(kind: DocKind): Promise<unknown> {
  if (warmed.has(kind)) return Promise.resolve()
  warmed.add(kind)
  return LOADERS[kind]().catch((e) => {
    // 预热纯属锦上添花，失败不打扰用户；但 DEV 要留痕，否则整条链静默空转无从排查
    if (import.meta.env.DEV) console.warn(`预热步骤 ${kind} 失败`, e)
  })
}

/** 首页按钮/卡片/最近记录的「意图预热」：悬停或聚焦时先把这一类编辑器备好 */
export function prefetchEditor(kind: DocKind): void {
  void warm(kind)
}

// 预热计划：只留标签外壳。v0.339 实测发现「最近一条」若恰好是 PDF，首页空闲会把
// pdfjs + tesseract + pdf-lib 整套解析器拉起来；而最近记录本身已有 pointerenter/
// pointerdown/focus 的意图预热，自动预取只是抢先，代价却是首页空转。
function planned(): [string, () => Promise<unknown>][] {
  return [['shell', () => loadWorkspace()]]
}

const idle = (cb: () => void) => {
  if (typeof window.requestIdleCallback === 'function') window.requestIdleCallback(cb, { timeout: 4000 })
  else window.setTimeout(cb, 1200)
}

export function startEditorPrewarm(): void {
  if (started) return
  started = true
  const steps = planned()
  const done: string[] = []
  const run = (i: number) => {
    if (i >= steps.length) return
    idle(() => {
      void steps[i][1]()
        .catch((e) => {
          if (import.meta.env.DEV) console.warn(`预热步骤 ${steps[i][0]} 失败`, e)
        })
        .finally(() => {
          done.push(steps[i][0])
          if (import.meta.env.DEV) (window as unknown as Record<string, string[]>).__oofPrewarm = [...done]
          run(i + 1)
        })
    })
  }
  run(0)
}
