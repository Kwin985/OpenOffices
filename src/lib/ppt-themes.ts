// 演示主题的轻量单一事实源：首页模板目录只需要 id/name，PptEditor 还需要配色。
// 把这份数据从 ppt.ts 拆出来，Home 的 templates-meta 就不会把整份幻灯片模型
// （Deck/Slide/形状/图表类型）拖进入口。
export interface DeckTheme {
  id: string
  name: string
  bg: string
  fg: string
  accent: string
}

export const THEMES: DeckTheme[] = [
  { id: 'default', name: '简洁白', bg: '#ffffff', fg: '#1f2329', accent: '#2c66d4' },
  { id: 'dark', name: '深夜蓝', bg: '#141a2b', fg: '#e8ecf5', accent: '#5b8cff' },
  { id: 'gray', name: '商务灰', bg: '#f2f3f5', fg: '#33383f', accent: '#4e5969' },
  { id: 'warm', name: '暖阳橙', bg: '#fff8ef', fg: '#4a3520', accent: '#e8732a' },
  { id: 'green', name: '墨绿青', bg: '#f0f7f2', fg: '#1e3a2b', accent: '#21a366' },
  { id: 'rose', name: '樱桃红', bg: '#fff5f5', fg: '#4a1f24', accent: '#d43c4f' },
]
