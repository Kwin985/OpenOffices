/** 鸿蒙构建下的 `@tauri-apps/api/app` 替身。 */
import { callNative } from './bridge'

export async function getVersion(): Promise<string> {
  return callNative<string>('app.version')
}

export async function getName(): Promise<string> {
  return 'ArtsOffice'
}
