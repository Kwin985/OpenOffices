// 首页模板目录：只放卡片需要的 id / kind / 名称 / 描述。
// 模板正文（公文、周报、记账表、演示页）留在 templates.ts，
// 等用户真正点某张模板卡、对应编辑器启动时再加载。
import { THEMES } from './ppt-themes'

export interface TemplateDef {
  id: string
  kind: 'doc' | 'sheet' | 'ppt'
  name: string
  desc: string
}

export const TEMPLATES: TemplateDef[] = [
  { id: 'doc-official', kind: 'doc', name: '公文', desc: '标题 + 主送 + 正文 + 落款，页脚带页码' },
  { id: 'doc-meeting', kind: 'doc', name: '会议纪要', desc: '会议信息 / 议题 / 结论 / 待办' },
  { id: 'doc-weekly', kind: 'doc', name: '周报', desc: '本周工作 / 下周计划 / 问题与风险' },
  { id: 'sheet-ledger', kind: 'sheet', name: '记账表', desc: '收支明细 + 合计公式 + 金额格式' },
  { id: 'sheet-inventory', kind: 'sheet', name: '库存清单', desc: '冻结表头 + 金额列公式' },
  ...THEMES.map((t) => ({
    id: `ppt-${t.id}`,
    kind: 'ppt' as const,
    name: `演示 · ${t.name}`,
    desc: `${t.name}配色 · 标题/要点/收束三页`,
  })),
]
