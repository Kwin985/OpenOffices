/**
 * 鸿蒙 ArkWeb 原生桥（JS 侧）。
 *
 * ArkWeb 的 javaScriptProxy 同步方法只能返回简单值、异步方法又拿不到返回值，
 * 所以这里用「回调 ID」协议：
 *   - JS 调 `call(command, argsJson, callbackId)`；
 *   - ArkTS 处理完后用 `runJavaScript` 调 `window.__ARTS_RESOLVE__(id, resultJson)`；
 *   - 跨窗口事件由 ArkTS 中继到其它 WebView 的 `window.__ARTS_EMIT__(event, payloadJson)`；
 *   - 返回键关闭请求由 ArkTS 调 `window.__ARTS_REQUEST_CLOSE__()`。
 */

export interface NativeBridge {
  call(command: string, argsJson: string, callbackId: number): void
}

interface PendingCall {
  resolve: (value: unknown) => void
  reject: (reason: Error) => void
}

interface NativeEvent {
  event: string
  payload: unknown
  id: number
}

type EventHandler = (event: NativeEvent) => void
type CloseHandler = (event: { preventDefault: () => void }) => void | Promise<void>

const pendingCalls = new Map<number, PendingCall>()
const eventListeners = new Map<string, Set<EventHandler>>()
const closeHandlers = new Set<CloseHandler>()
let nextCallbackId = 1

declare global {
  interface Window {
    __ARTSOFFICE__?: NativeBridge
    __ARTS_RESOLVE__?: (id: number, payloadJson: string) => void
    __ARTS_EMIT__?: (event: string, payload: unknown) => void
    __ARTS_REQUEST_CLOSE__?: () => void
  }
}

/** 原生桥是否已注入（浏览器调试时为 false）。 */
export function nativeReady(): boolean {
  return typeof window !== 'undefined' && typeof window.__ARTSOFFICE__?.call === 'function'
}

/** 调一条原生命令。ArkTS 侧统一用 `{ok,data,error}` 形状回复。 */
export function callNative<T>(command: string, args: Record<string, unknown> = {}): Promise<T> {
  const bridge = typeof window !== 'undefined' ? window.__ARTSOFFICE__ : undefined
  if (!bridge) return Promise.reject(new Error(`鸿蒙原生桥未就绪（${command}）`))
  return new Promise<T>((resolve, reject) => {
    const id = nextCallbackId++
    pendingCalls.set(id, { resolve: resolve as (value: unknown) => void, reject })
    try {
      bridge.call(command, JSON.stringify(args), id)
    } catch (e) {
      pendingCalls.delete(id)
      reject(e instanceof Error ? e : new Error(String(e)))
    }
  })
}

/** 注册一个事件监听（事件从 ArkTS 中继进来）。 */
export function listenLocal<T>(
  event: string,
  handler: (payload: { event: string; id: number; payload: T }) => void,
): () => void {
  const set = eventListeners.get(event) ?? new Set<EventHandler>()
  set.add(handler as EventHandler)
  eventListeners.set(event, set)
  return () => {
    const current = eventListeners.get(event)
    if (!current) return
    current.delete(handler as EventHandler)
    if (current.size === 0) eventListeners.delete(event)
  }
}

/** 仅在本页面内派发（浏览器调试/原生桥缺失时用）。 */
export function emitLocal(event: string, payload?: unknown): void {
  dispatchEvent({ event, payload: payload ?? null, id: 0 })
}

/** 发事件：本页先派发，再交给 ArkTS 中继到其它窗口（与 Tauri 的全局 emit 语义一致）。 */
export async function emitNative(event: string, payload?: unknown): Promise<void> {
  emitLocal(event, payload)
  if (!nativeReady()) return
  await callNative('event.broadcast', { event, payload: payload ?? null })
}

/** 注册关闭请求处理（鸿蒙返回键/关窗时由 ArkTS 触发）。 */
export function onCloseRequested(handler: CloseHandler): () => void {
  closeHandlers.add(handler)
  return () => {
    closeHandlers.delete(handler)
  }
}

function dispatchEvent(event: NativeEvent): void {
  const set = eventListeners.get(event.event)
  if (!set) return
  for (const handler of Array.from(set)) {
    try {
      handler(event)
    } catch (e) {
      console.error(`事件处理失败: ${event.event}`, e)
    }
  }
}

function requestNativeClose(): void {
  if (closeHandlers.size === 0) {
    void callNative('window.close').catch(() => undefined)
    return
  }
  let prevented = false
  const event = {
    preventDefault: () => {
      prevented = true
    },
  }
  const handlers = Array.from(closeHandlers)
  void (async () => {
    for (const handler of handlers) {
      try {
        await handler(event)
      } catch (e) {
        console.error('关闭请求处理失败', e)
      }
    }
    if (!prevented) {
      await callNative('window.close').catch(() => undefined)
    }
  })()
}

if (typeof window !== 'undefined') {
  window.__ARTS_RESOLVE__ = (id: number, payloadJson: string): void => {
    const call = pendingCalls.get(id)
    if (!call) return
    pendingCalls.delete(id)
    let message: { ok?: boolean; data?: unknown; error?: string }
    try {
      message = JSON.parse(payloadJson) as { ok?: boolean; data?: unknown; error?: string }
    } catch {
      call.reject(new Error('原生返回不是合法 JSON'))
      return
    }
    if (message.ok) call.resolve(message.data)
    else call.reject(new Error(message.error ?? '原生调用失败'))
  }

  window.__ARTS_EMIT__ = (event: string, payload: unknown): void => {
    let value: unknown = payload
    if (typeof payload === 'string') {
      try {
        value = JSON.parse(payload) as unknown
      } catch {
        value = payload
      }
    }
    dispatchEvent({ event, payload: value, id: 0 })
  }

  window.__ARTS_REQUEST_CLOSE__ = (): void => {
    requestNativeClose()
  }
}

/** 字节 → base64（分段拼接，避免大文件时参数爆炸）。 */
export function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk))
  }
  return btoa(binary)
}

/** base64 → 字节。 */
export function base64ToBytes(value: string): Uint8Array {
  const binary = atob(value)
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i)
  return out
}

/** 字节 → 精确长度的 ArrayBuffer（pdf.js 需要真正的 ArrayBuffer）。 */
export function bytesToArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
}
