// 演示模板单独成模块：只被 PptEditor 消费，避免 templates（Writer/Sheet 共用）
// 把整份 ppt.ts 数据模型拖进首页入口。
import { THEMES, newId, type Deck, type Slide } from './ppt'

export function pptTemplate(id: string): Deck {
  const theme = id.replace(/^ppt-/, '')
  const t = THEMES.find((x) => x.id === theme) ?? THEMES[0]
  const slides: Slide[] = [
    { id: newId(), layout: 'title', title: `${t.name}演示模板`, body: '副标题 / 汇报人 / 日期' },
    { id: newId(), layout: 'bullets', title: '要点页', body: '第一条要点\n第二条要点\n第三条要点' },
    { id: newId(), layout: 'bullets', title: '结束页', body: '谢谢观看' },
  ]
  return { app: 'openoffices', kind: 'deck', version: 1, title: `演示 · ${t.name}`, theme: t.id, slides }
}
