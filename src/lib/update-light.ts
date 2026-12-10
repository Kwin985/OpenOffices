/**
 * 更新链路的轻量闸门：首页只同步引这一枚纯函数，
 * 真正的检查 / 下载 / 安装模块等用户点「检查更新」后再动态加载。
 *
 * 「装」前面那道闸的唯一一句话：返回 null 才许往下走。
 * 它是纯函数而不是内联 if——这句话必须排在 `install()` **之前**，因为 Windows 那一拍以
 * `std::process::exit(0)` 收尾，进了里面再报错就没有人能听见了。
 */
export function installBlock(dirtyCount: number): string | null {
  if (dirtyCount > 0) return `还有 ${dirtyCount} 处未保存改动，先保存再装（装上会立刻退出应用）`
  return null
}
