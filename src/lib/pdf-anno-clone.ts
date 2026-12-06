// v0.271：PDF 标注再制。
//
// 图章、签名、审阅章常要在一页上盖多次；文本框/高亮也常要复制一份改字。此前只能
// 重新选一次图片或重新画一枚。这里复用 v0.270 的几何平移，只做「换 id + 右下错开」，
// 其他字段原样带过去；图片 dataURL 是字符串，副本与原件共享同一份字节。
//
// 偏移单位是 PDF 点：8pt 在 100% 缩放下约 10.7px，两枚章不会完全叠住，也仍留在
// 原来那一块附近。与拖移/微调同口径不夹页边，按坏可 Ctrl+Z。

import { nudgeAnno, type NudgeableAnno } from './pdf-anno-move'

export const ANNO_DUP_OFFSET = 8

/**
 * 复制一枚标注：新 id、右下错开 offset pt，其余字段（kind/page/color/text/content/
 * fs/data…）原样保留。offset=0 时几何引用可以共享，但外层对象与 id 一定是新的。
 */
export function duplicateAnno<T extends NudgeableAnno & { id: string }>(
  a: T,
  id: string,
  offset = ANNO_DUP_OFFSET,
): T {
  const moved = nudgeAnno(a, offset, offset)
  return { ...moved, id }
}
