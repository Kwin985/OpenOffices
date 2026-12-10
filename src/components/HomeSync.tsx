import { useState } from 'react'
import { open } from '@tauri-apps/plugin-dialog'
import { useApp } from '../store'
import { loadFs } from '../lib/fs-load'

// 最近记录的端到端加密同步：口令、导出/合并和失败归因都只服务这一个动作。
// 首页先留一个空的 .recents-sync 位置，这个 chunk 在首屏之后才取；
// 用户不点同步时，WebCrypto 与 .oosync 读写不会进入首屏。
let failModule: Promise<typeof import('../lib/fail-msg')> | null = null
const failText = async (err: unknown) => {
  try {
    const m = await (failModule ??= import('../lib/fail-msg'))
    return m.failText(err)
  } catch {
    failModule = null
    return err instanceof Error ? err.message : String(err)
  }
}

export default function HomeSync() {
  const mergeRecents = useApp((s) => s.mergeRecents)
  const [pass, setPass] = useState('')
  const [syncStatus, setSyncStatus] = useState('')

  const exportSync = async () => {
    if (!pass) {
      setSyncStatus('请先输入同步口令')
      return
    }
    const { pickSaveFile, writeText } = await loadFs()
    const path = await pickSaveFile('recents.oosync', ['oosync'])
    if (!path) return
    try {
      const { recents } = useApp.getState()
      const { encryptRecents } = await import('../lib/sync')
      await writeText(path, await encryptRecents(recents, pass))
      setSyncStatus(`已导出加密副本：${path.split(/[\\/]/).pop()}（${recents.length} 条）`)
    } catch (e) {
      setSyncStatus(`导出失败：${await failText(e)}`)
    }
  }

  const importSync = async () => {
    if (!pass) {
      setSyncStatus('请先输入同步口令')
      return
    }
    const { readText } = await loadFs()
    const selected = await open({ multiple: false, filters: [{ name: '同步文件', extensions: ['oosync'] }] })
    if (typeof selected !== 'string') return
    try {
      const { decryptRecents } = await import('../lib/sync')
      const incoming = await decryptRecents(await readText(selected), pass)
      const added = mergeRecents(incoming)
      setSyncStatus(`合并完成：导入 ${incoming.length} 条，新增 ${added} 条`)
    } catch (e) {
      setSyncStatus(`导入失败：${await failText(e)}`)
    }
  }

  return (
    <div className="recents-sync">
      <input
        type="password"
        className="sync-pass"
        placeholder="同步口令（端到端加密）"
        value={pass}
        onChange={(e) => setPass(e.target.value)}
      />
      <button className="link-btn" onClick={() => void exportSync()}>导出加密副本</button>
      <button className="link-btn" onClick={() => void importSync()}>从加密副本合并</button>
      {syncStatus && <span className="sync-status">{syncStatus}</span>}
    </div>
  )
}
