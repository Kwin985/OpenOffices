// Writer 纯文本粘贴（v0.267）。
//
// 从网页/聊天窗口复制过来时，剪贴板里同时有 HTML 与 text/plain；Writer 默认走
// ProseMirror 的富文本粘贴，来源字体、字号、颜色、链接会一起进来。Ctrl+Shift+V
// 是各家办公软件统一的「只粘文字」键，这里把按键判定与 text/plain 读取收成纯函数，
// 组件只负责「置旗 → paste 事件里走 view.pasteText」这一条通道。
//
// 为什么不直接在 keydown 里读 navigator.clipboard：WebView 的读权限会弹窗/拒绝，
// 而 paste 事件本身带着 clipboardData，既同步又不需要授权。

export interface PlainPasteKey {
  key: string
  ctrlKey?: boolean
  metaKey?: boolean
  shiftKey?: boolean
  altKey?: boolean
}

/** Ctrl+Shift+V（macOS 也认 Cmd+Shift+V）；Alt 组合让给别人，避免和 AltGr 输入法打架。 */
export function isPlainPasteShortcut(e: PlainPasteKey): boolean {
  return (!!e.ctrlKey || !!e.metaKey) && !!e.shiftKey && !e.altKey && e.key.toLowerCase() === 'v'
}

/**
 * 从剪贴板里取纯文本。统一换行（CRLF/CR → LF），空串给 null；
 * 只有空白的文本仍算有效内容（粘一段缩进也是用户的意图），不 trim。
 */
export function plainPasteText(data: { getData(type: string): string } | null | undefined): string | null {
  const text = data?.getData('text/plain') ?? ''
  if (!text) return null
  return text.replace(/\r\n?/g, '\n')
}
