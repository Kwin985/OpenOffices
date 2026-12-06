// 形状再制/粘贴的纯换算（v0.264）。
//
// `duplicateShape` 与 `pasteShape` 原本各写一遍「新 id + 向右下错开 0.04 + 清掉
// 揭示动画」，两处口径迟早会漂。这里只做一件事：拿一枚剪贴板形状，产出一枚
// 可以落进当前页的新形状。状态机（选区、历史、剪贴板 ref）仍留在 PptEditor。

import type { SlideShape } from './ppt'

/** 再制/粘贴时向右下错开的归一化距离（0.04 = 舞台宽高的 4%） */
export const PASTE_OFFSET = 0.04

const round3 = (v: number) => Math.round(v * 1000) / 1000

/**
 * 复制一枚形状给粘贴用：
 * - 换新 id（同一页不能有两枚同 id，动画目标/图表缓存都按 id 认人）
 * - 向右下错开，避免和原件完全重叠看不见；保留三位小数，连粘几十枚也不攒浮点尾巴
 * - 清掉 anim / exitAnim：动画序按本页内容编，照搬到另一页会指错节点
 * 表格/图表/正文这些嵌套载荷不深拷贝——写入侧一直是「换顶层引用」，
 * 后续 patchShape 也不会原地改它们。
 */
export function cloneShapeForPaste(clip: SlideShape, id: string): SlideShape {
  return {
    ...clip,
    id,
    x: round3(clip.x + PASTE_OFFSET),
    y: round3(clip.y + PASTE_OFFSET),
    anim: undefined,
    exitAnim: undefined,
  }
}
