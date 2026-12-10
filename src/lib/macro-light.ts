// VBA 骨架识别（v0.329）
//
// 只做一枚正则：DocEditor 首屏要按「像不像 VBA」决定按钮文案与提示，
// 不能为一枚判断把 lexer / parser / emitter / runtime 全拉进 Writer 首开。
// 真正的转译与运行仍住在 vba.ts，由宏面板按需加载。

/**
 * 看着像不像 VBA。用于宏面板自动切档：有 Sub/Function 的过程骨架就算，
 * 不看内容——一段纯 JS 里出现 `function` 字样不会误判（大小写敏感地找 Sub）。
 */
export function looksLikeVba(code: string): boolean {
  if (!code) return false
  // 单行 If / With 之类也可能是 VBA，但判错一次的代价是"跑不了"，
  // 所以只认最硬的信号：过程骨架
  return /^\s*(public\s+|private\s+|friend\s+)?(sub|function)\s+\w+/im.test(code) || /^\s*end\s+(sub|function)\s*$/im.test(code)
}
