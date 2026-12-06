/** 鸿蒙构建下的 `@tauri-apps/plugin-dialog` 替身。 */
import { callNative } from './bridge'

export interface DialogFilter {
  name: string
  extensions: string[]
}

export interface OpenDialogOptions {
  title?: string
  multiple?: boolean
  directory?: boolean
  defaultPath?: string
  filters?: DialogFilter[]
  canCreateDirectories?: boolean
  recursive?: boolean
}

export interface SaveDialogOptions {
  title?: string
  defaultPath?: string
  filters?: DialogFilter[]
  canCreateDirectories?: boolean
}

export interface MessageDialogOptions {
  title?: string
  kind?: 'info' | 'warning' | 'error'
}

export interface ConfirmDialogOptions extends MessageDialogOptions {
  okLabel?: string
  cancelLabel?: string
}

export async function open(options: OpenDialogOptions = {}): Promise<string | string[] | null> {
  const result = await callNative<string | string[] | null>('dialog.open', {
    title: options.title ?? '',
    multiple: options.multiple === true,
    directory: options.directory === true,
    defaultPath: options.defaultPath ?? '',
    filters: options.filters ?? [],
  })
  if (options.multiple === true && typeof result === 'string') {
    try {
      const parsed: unknown = JSON.parse(result)
      if (Array.isArray(parsed)) return parsed.map((item) => String(item))
    } catch {
      // 非 JSON 的单个路径按原值返回
    }
  }
  return result
}

export async function save(options: SaveDialogOptions = {}): Promise<string | null> {
  return callNative<string | null>('dialog.save', {
    title: options.title ?? '',
    defaultPath: options.defaultPath ?? '',
    filters: options.filters ?? [],
  })
}

export async function message(content: string, options: MessageDialogOptions = {}): Promise<void> {
  await callNative('dialog.message', {
    message: content,
    title: options.title ?? '',
    kind: options.kind ?? 'info',
  })
}

export async function confirm(content: string, options: ConfirmDialogOptions = {}): Promise<boolean> {
  const raw = await callNative<boolean | string>('dialog.confirm', {
    message: content,
    title: options.title ?? '',
    kind: options.kind ?? 'info',
  })
  return raw === true || raw === 'true'
}
