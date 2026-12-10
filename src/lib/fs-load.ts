/** fs.ts 的按需入口：首页只留这个轻 promise，不把 Tauri 文件读写包拉进入口。
 *  打开文件/同步/表格预取共用同一份模块 promise，避免四处重复写 import()。 */
export type FsModule = typeof import('./fs')

let fsPromise: Promise<FsModule> | null = null

export function loadFs(): Promise<FsModule> {
  return (fsPromise ??= import('./fs'))
}
