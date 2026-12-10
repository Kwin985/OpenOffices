import { useEffect, useState } from 'react'
import { getVersion } from '@tauri-apps/api/app'
import { installBlock } from '../lib/update-light'
import { useApp } from '../store'
import type { UpdateState } from '../lib/update'

// 更新面板跟着首页一起出现，但不该压进入口：版本号、检查/下载/安装的
// 状态都在这里，首屏只留一个同尺寸的版本占位。真正点「检查更新」时，
// update.ts（含 updater 插件）才第一次加载。
let updateModPromise: Promise<typeof import('../lib/update')> | null = null
const loadUpdate = () => (updateModPromise ??= import('../lib/update'))

const openUpdatePage = (url: string) => {
  void import('@tauri-apps/plugin-opener')
    .then(({ openUrl }) => openUrl(url))
    .catch(() => {})
}

export default function HomeUpdate() {
  const [version, setVersion] = useState('')
  const [update, setUpdate] = useState<UpdateState | null>(null)
  // 下载/安装这一拍的账：一句进度 + 一句拒绝或失败 + 走到哪一步
  const [dl, setDl] = useState<{ stage: 'idle' | 'downloading' | 'downloaded' | 'installing'; line: string; note: string }>({
    stage: 'idle',
    line: '',
    note: '',
  })

  let failModule: Promise<typeof import('../lib/fail-msg')> | null = null
  const failText = async (err: unknown) => {
    try {
      const m = await (failModule ??= import('../lib/fail-msg'))
      return m.failText(err)
    } catch {
      // 归因包按需加载失败时退回原话，绝不让错误处理自己再抛一次
      failModule = null
      return err instanceof Error ? err.message : String(err)
    }
  }

  useEffect(() => {
    // 版本号取自安装包本身（不是构建时常量）：用户要确认的是"我装的这一个"新不新
    getVersion()
      .then(setVersion)
      .catch(() => setVersion('未知'))
  }, [])

  const runUpdateCheck = async () => {
    // 更新模块首次点「检查更新」才加载；上一份下载可能还挂在 Rust 侧内存里，先关掉
    const prev = update
    setUpdate({ state: 'checking' })
    setDl({ stage: 'idle', line: '', note: '' })
    try {
      const mod = await loadUpdate()
      if (prev?.state === 'available') void mod.closeUpdate(prev.update)
      setUpdate(await mod.checkForUpdate())
    } catch (e) {
      setUpdate({ state: 'failed', message: await failText(e) })
    }
  }

  const runDownload = async () => {
    if (update?.state !== 'available') return
    setDl({ stage: 'downloading', line: '下载中…', note: '' })
    try {
      const mod = await loadUpdate()
      const r = await mod.downloadUpdate(update.update, (line) =>
        // 整数百分比不变时这句话原样返回，setState 因此自己退出：一趟 32~39 枚分块只刷十几次
        setDl((s) => (s.stage === 'downloading' && s.line === line ? s : { ...s, line }))
      )
      if (r.state === 'downloaded') {
        setDl({ stage: 'downloaded', line: `已下载 ${(r.bytes / 1048576).toFixed(1)} MiB · 签名校验通过`, note: '' })
        return
      }
      setDl({ stage: 'idle', line: '', note: r.message })
    } catch (e) {
      setDl({ stage: 'idle', line: '', note: await failText(e) })
    }
  }

  const runInstall = async () => {
    if (update?.state !== 'available') return
    const blocked = installBlock(useApp.getState().tabs.filter((t) => t.dirty).length)
    if (blocked) {
      setDl((s) => ({ ...s, note: blocked }))
      return
    }
    setDl((s) => ({ ...s, stage: 'installing', note: '' }))
    try {
      const mod = await loadUpdate()
      const r = await mod.installUpdate(update.update)
      // Windows 上成功的那一路不会回到这里（装完直接退出）；能回来的只有失败
      if (r.state === 'failed') setDl((s) => ({ ...s, stage: 'downloaded', note: r.message }))
    } catch (e) {
      const note = await failText(e)
      setDl((s) => ({ ...s, stage: 'downloaded', note }))
    }
  }

  return (
    <div className="home-update">
      <span className="update-version">版本 {version || '…'}</span>
      <button className="link-btn" onClick={() => void runUpdateCheck()} disabled={update?.state === 'checking'}>
        {update?.state === 'checking' ? '检查中…' : '检查更新'}
      </button>
      {update?.state === 'latest' && <span className="update-status">已是最新版本</span>}
      {update?.state === 'failed' && (
        <span className="update-status error" title={update.message}>
          {update.message}
        </span>
      )}
      {update?.state === 'available' && (
        <>
          <span className="update-status">
            发现新版本 {update.info.version}
            {update.info.date ? `（${update.info.date}）` : ''}
          </span>
          {update.info.notes && (
            <span className="update-notes" title={update.info.notes}>
              {update.info.notes}
            </span>
          )}
          {update.info.page ? (
            <button className="link-btn" onClick={() => openUpdatePage(update.info.page)}>
              前往下载页
            </button>
          ) : (
            // 清单没写 download_page 时不猜地址：宁可不给按钮，也不给一个拼出来的 URL
            <span className="update-status">该版本未提供下载页地址</span>
          )}
          {/* 两拍各一枚按键：下载不下完可以随时放着，装才是不可逆的那一步 ⇒「装上并重启」只在下好之后出现 */}
          {dl.stage === 'idle' && (
            <button className="link-btn" onClick={() => void runDownload()}>
              下载更新
            </button>
          )}
          {dl.stage === 'downloading' && (
            <button className="link-btn" disabled>
              下载中…
            </button>
          )}
          {dl.stage === 'downloaded' && (
            <button className="link-btn" onClick={() => void runInstall()}>
              装上并重启
            </button>
          )}
          {dl.stage === 'installing' && (
            <button className="link-btn" disabled>
              正在安装…
            </button>
          )}
          {dl.line && <span className="update-status">{dl.line}</span>}
          {dl.note && (
            <span className="update-status error" title={dl.note}>
              {dl.note}
            </span>
          )}
        </>
      )}
    </div>
  )
}
