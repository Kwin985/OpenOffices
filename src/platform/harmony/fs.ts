/** 鸿蒙构建下的 `@tauri-apps/plugin-fs` 替身（只覆盖本项目用到的入口）。 */
import { base64ToBytes, bytesToBase64, callNative } from './bridge'

/**
 * ArkWeb 的 runJavaScript / JavaScriptProxy 传参都是字符串，超大 base64 可能
 * 触发引擎 IPC 上限。按 512 KiB 原始字节分片，单次跨桥约 683 KiB base64。
 */
const CHUNK_BYTES = 512 * 1024

export async function readTextFile(path: string): Promise<string> {
  // 大文本（.odoc/.opd 的 JSON）走分片读取，避免一次性把整段字符串塞过 ArkWeb IPC。
  try {
    const rawSize = await callNative<number | string>('fs.fileLen', { path })
    const size = Number(rawSize)
    if (Number.isFinite(size) && size > 256 * 1024) {
      return new TextDecoder().decode(await readFile(path))
    }
  } catch {
    // 某些 provider 不支持 stat，退回原生整段读取
  }
  return callNative<string>('fs.readText', { path })
}

export async function writeTextFile(path: string, contents: string): Promise<void> {
  const bytes = new TextEncoder().encode(contents)
  // 小文本走原生一次写入；大文本（如 .opd/.odoc 的 JSON）分片过桥，避免单次 IPC 过大。
  if (bytes.length <= 256 * 1024) {
    await callNative('fs.writeText', { path, contents })
    return
  }
  await writeFile(path, bytes)
}

export async function readFile(path: string): Promise<Uint8Array> {
  const rawSize = await callNative<number | string>('fs.fileLen', { path })
  const size = Number(rawSize)
  if (!Number.isFinite(size) || size <= 0) return new Uint8Array(0)
  const out = new Uint8Array(size)
  let offset = 0
  while (offset < size) {
    const length = Math.min(CHUNK_BYTES, size - offset)
    const data = await callNative<string>('fs.readBase64', { path, offset, length })
    const bytes = base64ToBytes(data)
    if (bytes.length === 0) break
    out.set(bytes, offset)
    offset += bytes.length
  }
  return offset === size ? out : out.subarray(0, offset)
}

export async function writeFile(path: string, data: Uint8Array): Promise<void> {
  let offset = 0
  do {
    const end = Math.min(offset + CHUNK_BYTES, data.length)
    const chunk = data.subarray(offset, end)
    await callNative('fs.writeBase64', {
      path,
      data: bytesToBase64(chunk),
      append: offset > 0,
      // 分片期间只落沙箱，最后一片再回写用户文件/目标 URI
      sync: end >= data.length,
    })
    offset = end
  } while (offset < data.length)
}

export async function exists(path: string): Promise<boolean> {
  const raw = await callNative<boolean | string>('fs.exists', { path })
  return raw === true || raw === 'true'
}

export async function mkdir(path: string, options?: { recursive?: boolean }): Promise<void> {
  await callNative('fs.mkdir', { path, recursive: options?.recursive !== false })
}

export async function remove(path: string, options?: { recursive?: boolean }): Promise<void> {
  await callNative('fs.remove', { path, recursive: options?.recursive === true })
}
