/**
 * 页面 → AI 的临时现场快照（诊断中心「让 AI 看当前现场」等按钮写入）。
 *
 * 只保留最近一次点击的内容，不持久化；AiPanel 组 context 时附在后面，
 * 让模型不用再从零跑一遍体检/日志查询。
 */
import { ref } from 'vue'

export interface AiPageContext {
  page: string
  tab?: string
  summary: string
  at: number
}

export const aiPageContext = ref<AiPageContext | null>(null)

export function setAiPageContext(input: Omit<AiPageContext, 'at'>): AiPageContext {
  const ctx: AiPageContext = { ...input, at: Date.now() }
  aiPageContext.value = ctx
  return ctx
}

export function clearAiPageContext(): void {
  aiPageContext.value = null
}

export function formatAiPageContext(): string {
  const c = aiPageContext.value
  if (!c) return ''
  return `用户刚从「${c.page}${c.tab ? ' / ' + c.tab : ''}」页面点了「让 AI 看当前现场」，当时的结论/现场如下（可能已经过期几秒）：\n${c.summary.slice(0, 4000)}`
}