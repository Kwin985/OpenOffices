// Writer AI 面板的首屏轻模块：动作标签、正文闸门、错误文案。
// 这里刻意不 import @tencent-ai/workbuddy-cloud-sdk；真正发请求的 cloud-ai.ts
// 由 DocEditor 在用户第一次打开 AI 面板时动态加载。

export type AiAction = 'summary' | 'polish' | 'english'

export const AI_ACTION_LABEL: Record<AiAction, string> = {
  summary: '摘要',
  polish: '润色',
  english: '译英',
}

export interface AiModel {
  id: string
  name?: string
  disabled?: boolean
}

/** 送模前的统一闸门：空串不送，过长正文截断（避免一次调用吃满额度），控制符不进提示词 */
export function prepareAiSource(raw: string, maxLen = 12000): string {
  return (raw ?? '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
    .trim()
    .slice(0, maxLen)
}

/** 把 SDK 的错误码翻成用户能看懂的一句话；不发后端栈，也不把 auth_ 说成「重新登录」 */
export function aiErrorMessage(e: unknown): string {
  const code = (e as { error?: { code?: string } } | null)?.error?.code ?? ''
  if (code.startsWith('auth_')) return '云服务连接被拒绝（域名或授权不匹配），请检查应用发布配置'
  if (code.startsWith('quota_')) return '额度不足或请求过密，请稍后再试'
  if (code.startsWith('request_')) return '请求参数或模型不匹配，请换一个模型重试'
  if (code === 'gateway_stream_interrupted') return '生成中断，已保留已有内容，可以重试'
  if (code.startsWith('gateway_') || code.startsWith('model_')) return '模型服务暂时不可用，请重试'
  const msg = (e as { message?: string } | null)?.message ?? ''
  return msg ? `AI 调用失败：${msg.slice(0, 120)}` : 'AI 调用失败'
}
