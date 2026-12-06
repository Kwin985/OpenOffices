/** 鸿蒙构建下的 `@tauri-apps/api/webviewWindow` 替身：演讲者视图由宿主全屏覆盖层承载。 */
import { callNative } from './bridge'

export interface WebviewWindowOptions {
  url?: string
  title?: string
  width?: number
  height?: number
  visible?: boolean
  [key: string]: unknown
}

interface WindowEvent {
  event: string
  id: number
  payload: unknown
}

type WindowListener = (event: WindowEvent) => void

export class WebviewWindow {
  readonly label: string
  private errorListeners: WindowListener[] = []
  private pendingError: unknown = null

  constructor(label: string, options: WebviewWindowOptions, existing = false) {
    this.label = label
    if (!existing) {
      // 让调用方先挂上 once('tauri://error')，再真正发起创建
      void Promise.resolve().then(async () => {
        try {
          await callNative('presenter.open', {
            url: options.url ?? '',
            title: options.title ?? '',
          })
        } catch (e) {
          this.pendingError = e
          this.flushError()
        }
      })
    }
  }

  static async getByLabel(label: string): Promise<WebviewWindow | null> {
    try {
      const raw = await callNative<boolean | string>('presenter.exists', { label })
      const present = raw === true || raw === 'true'
      return present ? new WebviewWindow(label, {}, true) : null
    } catch {
      return null
    }
  }

  once(event: string, handler: WindowListener): Promise<() => void> {
    if (event === 'tauri://error') {
      this.errorListeners.push(handler)
      this.flushError()
    }
    return Promise.resolve(() => {
      this.errorListeners = this.errorListeners.filter((h) => h !== handler)
    })
  }

  on(event: string, handler: WindowListener): Promise<() => void> {
    return this.once(event, handler)
  }

  async close(): Promise<void> {
    await callNative('presenter.close', { label: this.label })
  }

  async show(): Promise<void> {
    await callNative('presenter.show', { label: this.label })
  }

  async hide(): Promise<void> {
    await callNative('presenter.hide', { label: this.label })
  }

  async setFocus(): Promise<void> {
    await callNative('presenter.show', { label: this.label })
  }

  async setTitle(title: string): Promise<void> {
    await callNative('presenter.title', { label: this.label, title })
  }

  private flushError(): void {
    if (!this.pendingError) return
    const error = this.pendingError
    this.pendingError = null
    const event: WindowEvent = {
      event: 'tauri://error',
      id: 0,
      payload: error instanceof Error ? error.message : String(error),
    }
    for (const handler of Array.from(this.errorListeners)) {
      try {
        handler(event)
      } catch (e) {
        console.error('演讲者窗口错误回调失败', e)
      }
    }
  }
}
