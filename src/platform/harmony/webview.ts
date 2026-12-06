/** 鸿蒙构建下的 `@tauri-apps/api/webview` 替身（拖放暂不支持）。 */
export interface DragDropPayload {
  type: 'enter' | 'over' | 'drop' | 'leave'
  paths?: string[]
  position?: { x: number; y: number }
}

export class AppWebview {
  readonly label = 'main'

  async onDragDropEvent(
    _handler: (event: { payload: DragDropPayload }) => void,
  ): Promise<() => void> {
    return () => undefined
  }
}

export function getCurrentWebview(): AppWebview {
  return new AppWebview()
}
