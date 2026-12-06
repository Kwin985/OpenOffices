// 放映器标准键（v0.266）：把「按了哪个键」折算成一条动作，让组件只关心状态机。
//
// 这里的口径照 PowerPoint / WPS 放映器：
//   · F5 从头播、Shift+F5 从当前页播（这两个在编辑态就吃掉，别让它刷新 WebView）
//   · Home / End 首末页，PageUp / PageDown 与 ←/→ 一样翻页
//   · 数字键累加成页码，Enter 跳过去（"12" + Enter = 第 12 页）
//   · B / . 黑屏、W / , 白屏；再按一次恢复
//   · N 备注、P 演讲者视图、Esc 退出
//
// 纯函数只回答「该做什么」，不碰 React；页码夹取与空输入都收在这里，组件不另写一份。

export type PresentStartMode = 'first' | 'current'

export type PresentAction =
  | 'exit'
  | 'notes'
  | 'presenter'
  | 'next'
  | 'prev'
  | 'first'
  | 'last'
  | 'blank-black'
  | 'blank-white'

/** F5 从头播、Shift+F5 从当前页播。空 deck / 非法当前页都落回第 0 页，不抛。 */
export function presentStartIndex(mode: PresentStartMode, current: number, slides: number): number {
  if (!Number.isFinite(slides) || slides <= 0) return 0
  if (mode === 'first') return 0
  const i = Number.isFinite(current) ? Math.trunc(current) : 0
  return Math.min(Math.max(i, 0), slides - 1)
}

/**
 * 数字键累加成页码。前导 0 不占位（按 0 再按 1 得到 "1"），最多 4 位；
 * 非数字键原样返回，调用方不必自己判键。
 */
export function appendGotoDigit(current: string, key: string): string {
  if (!/^[0-9]$/.test(key)) return current
  if (current.length >= 4) return current
  return (current + key).replace(/^0+/, '')
}

/** "12" → 第 12 页的 0 基下标；空串 / 0 / 超出页数 / 非法页数都返回 null。 */
export function gotoFromDigits(digits: string, slides: number): number | null {
  if (!/^[0-9]{1,4}$/.test(digits)) return null
  if (!Number.isFinite(slides) || slides <= 0) return null
  const n = Number.parseInt(digits, 10)
  return n >= 1 && n <= slides ? n - 1 : null
}

/** 放映态按键 → 动作。数字键返回 null（由 appendGotoDigit 单独记），其余不认识也返回 null。 */
export function presentKeyAction(key: string): PresentAction | null {
  if (key === 'Escape') return 'exit'
  if (key === 'n' || key === 'N') return 'notes'
  if (key === 'p' || key === 'P') return 'presenter'
  if (key === 'b' || key === 'B' || key === '.') return 'blank-black'
  if (key === 'w' || key === 'W' || key === ',') return 'blank-white'
  if (key === 'Home') return 'first'
  if (key === 'End') return 'last'
  if (key === 'ArrowRight' || key === ' ' || key === 'Enter' || key === 'PageDown') return 'next'
  if (key === 'ArrowLeft' || key === 'Backspace' || key === 'PageUp') return 'prev'
  return null
}
