/** 鸿蒙构建下的 `@tauri-apps/api/core` 替身。 */
import { base64ToBytes, bytesToArrayBuffer, callNative, nativeReady } from './bridge'

export type InvokeArgs = Record<string, unknown>

export async function invoke<T>(cmd: string, args: InvokeArgs = {}): Promise<T> {
  if (cmd === 'export_pdf') {
    const { exportPdfFromOverlay } = await import('./export-pdf')
    await exportPdfFromOverlay(String(args.filePath ?? ''), {
      margins: args.margins as [number, number, number, number] | undefined,
      page: (args.page as [number, number] | null | undefined) ?? null,
    })
    return undefined as T
  }
  if (!nativeReady()) throw new Error(`鸿蒙原生桥未就绪（命令 ${cmd}）`)

  const raw = await callNative<unknown>('invoke', { cmd, args })
  // 原生桥统一走 JSON 字符串，二进制与标量在这里还原成 Tauri 的返回类型
  if (cmd === 'read_range') {
    return bytesToArrayBuffer(base64ToBytes(String(raw))) as T
  }
  if (cmd === 'file_len' || cmd === 'ws_relay_start') {
    return Number(raw) as T
  }
  if (cmd === 'ws_relay_running') {
    return (raw === true || raw === 'true') as T
  }
  if (cmd === 'read_xlsx' || cmd === 'write_xlsx' || cmd === 'write_ods' || cmd === 'take_startup_files') {
    return (typeof raw === 'string' ? JSON.parse(raw) : raw) as T
  }
  return raw as T
}

/** 少数代码会判断是否运行在 Tauri 里；鸿蒙构建下恒为 true。 */
export function isTauri(): boolean {
  return true
}
