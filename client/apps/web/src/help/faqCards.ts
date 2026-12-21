/**
 * 结构化排障 FAQ 卡片。
 *
 * 数据源 `faqCards.json` 同时被 Web/AI 面板（meow_docs、/指南）与 QQ bot
 * （`server/qqbot/meowbot/faq_cards.py`）读取：发版只更新这一份 JSON，
 * 不再把整篇文档塞进包里，也不会出现 bot 与 App 各维护一套说法。
 */
import raw from './faqCards.json'
import { GUIDE_BASE } from './guideTopics'

export interface FaqCard {
  id: string
  title: string
  keywords: string[]
  platforms: string[]
  symptom: string
  steps: string[]
  /** 涉及工具；`meow_act:<action>` 表示需要用户确认的写动作 */
  tools: string[]
  docPath: string
}

export const FAQ_CARDS = raw as FaqCard[]

export function faqCardUrl(card: FaqCard): string {
  return `${GUIDE_BASE}${card.docPath}`
}

/** 按问题文本检索卡片：先看标题/关键词，再看症状/步骤；返回最多 limit 条。 */
export function searchFaqCards(query: string, limit = 3): FaqCard[] {
  const q = String(query || '').trim().toLowerCase()
  if (!q) return []
  const tokens = q.split(/\s+/).filter(Boolean)
  const scored = FAQ_CARDS.map((card) => {
    const title = card.title.toLowerCase()
    const keys = card.keywords.map((k) => k.toLowerCase())
    const hay = `${title} ${keys.join(' ')} ${card.symptom} ${card.steps.join(' ')}`.toLowerCase()
    let score = 0
    if (title.includes(q)) score += 8
    if (keys.some((k) => k === q)) score += 6
    if (hay.includes(q)) score += 4
    for (const tok of tokens) {
      if (title.includes(tok)) score += 3
      if (keys.some((k) => k.includes(tok) || tok.includes(k))) score += 3
      if (card.symptom.toLowerCase().includes(tok)) score += 2
      if (card.steps.some((s) => s.toLowerCase().includes(tok))) score += 1
    }
    return { card, score }
  })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
  return scored.slice(0, Math.max(1, limit)).map((x) => x.card)
}

export function faqCardById(id: string): FaqCard | null {
  const key = String(id || '').trim().toLowerCase()
  return FAQ_CARDS.find((c) => c.id.toLowerCase() === key) ?? null
}

/** 给 AI 的紧凑文本：症状 + 前几步 + 工具 + 文档链接。 */
export function formatFaqCard(card: FaqCard): string {
  return [
    `【${card.title}】`,
    `症状：${card.symptom}`,
    `步骤：${card.steps.map((s, i) => `${i + 1}. ${s}`).join(' ')}`,
    `工具：${card.tools.join('、')}`,
    `文档：${faqCardUrl(card)}`,
  ].join('\n')
}