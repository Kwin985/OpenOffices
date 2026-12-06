/** 鸿蒙构建下的 `@tauri-apps/api/event` 替身。 */
import { emitNative, listenLocal } from './bridge'

export interface Event<T> {
  event: string
  id: number
  payload: T
}

export type UnlistenFn = () => void

export async function listen<T>(
  event: string,
  handler: (event: Event<T>) => void,
): Promise<UnlistenFn> {
  return listenLocal<T>(event, handler)
}

export async function once<T>(
  event: string,
  handler: (event: Event<T>) => void,
): Promise<UnlistenFn> {
  let unlisten: UnlistenFn = () => undefined
  unlisten = listenLocal<T>(event, (payload) => {
    unlisten()
    handler(payload)
  })
  return unlisten
}

export async function emit<T>(event: string, payload?: T): Promise<void> {
  await emitNative(event, payload)
}

export async function emitTo<T>(_target: string, event: string, payload?: T): Promise<void> {
  await emitNative(event, payload)
}
