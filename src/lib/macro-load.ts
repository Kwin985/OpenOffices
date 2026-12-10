// 宏引擎与 VBA 子集的共享按需入口（v0.329）
//
// Writer 的「宏」面板与表格的 VBA 宏面板共用这一份动态 import：
// 宏代码、lexer / parser / emitter / runtime 都只在第一次打开宏面板时才需要，
// 空白 Writer、空白表格以及首页空闲预热都不该把这一块拉进来。
// 两个面板共用同一个 promise，先点的那个付一次，后点的同步命中。

export type MacroModule = typeof import('./macro')
export type VbaModule = typeof import('./vba')

export interface MacroLib {
  macro: MacroModule
  vba: VbaModule
}

let macroLib: MacroLib | null = null
let macroLibPromise: Promise<MacroLib> | null = null

/** 已加载时同步取；未加载返回 null（调用方先 await loadMacroLib） */
export function peekMacroLib(): MacroLib | null {
  return macroLib
}

export function loadMacroLib(): Promise<MacroLib> {
  return (macroLibPromise ??= Promise.all([import('./macro'), import('./vba')])
    .then(([macro, vba]) => {
      macroLib = { macro, vba }
      return macroLib
    })
    .catch((e) => {
      // 一次失败不把面板永久钉死：下次点「宏」还能重试
      macroLibPromise = null
      throw e
    }))
}
