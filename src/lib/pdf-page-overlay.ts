// v0.281：memo 页壳只在有叠加内容时收 children；这枚纯函数决定「这一页要不要叠加层」。
// 口径与 PDF 页内渲染一致：标注/表单/待写改字/改字草稿/绘制草稿/选中标注浮层。
// 没有这些内容的页 children 保持 null，React.memo 才能整棵跳过 2300 个空页。
// 用位置参数而不是对象入参：每帧要过 2300 页，别再给热路径添 2300 次对象分配。

export function pageHasOverlay(
  page: number,
  annos: number,
  forms: number,
  edits: number,
  teDraftPage: number | undefined,
  draftPage: number | undefined,
  selAPage: number | undefined,
  tool: 'text' | 'anno' | 'textedit',
): boolean {
  if (annos > 0 || forms > 0 || edits > 0) return true
  if (teDraftPage === page || draftPage === page) return true
  return tool === 'anno' && selAPage === page
}
