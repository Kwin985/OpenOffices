/** 鸿蒙构建下的 `@tauri-apps/plugin-opener` 替身。 */
import { callNative } from './bridge'

export async function openUrl(url: string): Promise<void> {
  await callNative('opener.openUrl', { url })
}
