/** 鸿蒙构建下的 `@tauri-apps/api/window` 替身。 */
import { callNative, onCloseRequested } from './bridge'

export interface CloseRequestedEvent {
  preventDefault(): void
}

type CloseHandler = (event: CloseRequestedEvent) => void | Promise<void>
type FocusHandler = (event: { payload: boolean }) => void

export class AppWindow {
  readonly label = 'main'

  onCloseRequested(handler: CloseHandler): Promise<() => void> {
    return Promise.resolve(onCloseRequested(handler))
  }

  onFocusChanged(handler: FocusHandler): Promise<() => void> {
    const onFocus = (): void => handler({ payload: true })
    const onBlur = (): void => handler({ payload: false })
    window.addEventListener('focus', onFocus)
    window.addEventListener('blur', onBlur)
    return Promise.resolve(() => {
      window.removeEventListener('focus', onFocus)
      window.removeEventListener('blur', onBlur)
    })
  }

  async close(): Promise<void> {
    await callNative('window.close')
  }

  async destroy(): Promise<void> {
    await callNative('window.close')
  }

  async show(): Promise<void> {
    await callNative('window.show')
  }

  async hide(): Promise<void> {
    await callNative('window.hide')
  }

  async setTitle(title: string): Promise<void> {
    await callNative('window.setTitle', { title })
  }

  async isMaximized(): Promise<boolean> {
    const raw = await callNative<boolean | string>('window.isMaximized')
    return raw === true || raw === 'true'
  }

  async minimize(): Promise<void> {
    await callNative('window.minimize')
  }

  async maximize(): Promise<void> {
    await callNative('window.maximize')
  }

  async unminimize(): Promise<void> {
    await callNative('window.unminimize')
  }

  async setFocus(): Promise<void> {
    await Promise.resolve()
  }
}

export function getCurrentWindow(): AppWindow {
  return new AppWindow()
}
