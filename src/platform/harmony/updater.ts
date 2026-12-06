/**
 * 鸿蒙构建下的 `@tauri-apps/plugin-updater` 替身。
 *
 * 鸿蒙应用由应用市场统一分发更新，不走 Tauri 自更新通道：
 * check() 恒返回 null（界面显示"已是最新版本"），下载/安装入口保留但不可达。
 */
export interface DownloadEvent {
  event: 'Started' | 'Progress' | 'Finished'
  data: { contentLength?: number; chunkLength?: number }
}

export interface Update {
  version: string
  date?: string
  body?: string
  rawJson?: Record<string, unknown>
  download: (onEvent?: (event: DownloadEvent) => void, options?: { timeout?: number }) => Promise<void>
  install: (options?: { restartAfterInstall?: boolean }) => Promise<void>
  close: () => Promise<void>
}

export async function check(_options?: { timeout?: number }): Promise<Update | null> {
  return null
}
