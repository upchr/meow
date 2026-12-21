/**
 * AI 对话状态（**模块级单例**，跨实例共享）。
 *
 * <p><b>为什么必须提出来</b>（2026-11-03 用户反馈「面板点全屏后历史会话丢了，
 * 这俩 AI 内容显示应该统一」）：浮层与独立页是两个独立实例，组件内 ref
 * 各自一份；放模块级后两边共享同一份对话。
 *
 * <p>2026-12 起持久化最近 40 条到 localStorage（刷新/重启后可恢复最近会话），
 * 但**不持久化待确认动作与缓存计划**（刷新后按钮已失效，留着会误导），
 * 也不持久化 API Key 或任何凭据；清空对话会同时删除本地存储。
 */

import { ref, watch } from 'vue'
import type { CachePlan, SearchHit } from '@/ai/tools'

export interface ActConfirm {
  id: string
  title: string
  args?: Record<string, unknown>
  desc?: string
  duplicate?: boolean
}

export interface ChatMsg {
  id: number
  role: 'user' | 'ai'
  text: string
  /** 消息时间（用于导出与持久化） */
  at?: number
  /** 该轮的影片卡片（只有 AI 消息可能有） */
  hits?: SearchHit[]
  /** 该轮的工具轨迹 */
  trace?: string[]
  /** 该轮的失败原因（与 text 互斥展示） */
  error?: string
  /**
   * 待用户确认的缓存计划（AI 请求缓存这部片时会带上）。
   *
   * <p>为什么不是"直接下"：下载是写操作、要花流量和磁盘，
   * 模型只负责提出"这部可以缓存，共 12 集"，真正开始必须用户点一下。
   */
  cachePlan?: CachePlan
  /** 当前展示的第一个待确认界面动作（confirm 级） */
  actConfirm?: ActConfirm
  /** 同一条回复里模型提议的其余待确认动作（按顺序排队展示） */
  actQueue?: ActConfirm[]
  /** 实际回答的模型名 */
  model?: string
  /** 本轮是否发生主模型→备用模型降级 */
  fallback?: boolean
  fallbackReason?: string
  /** 日志相关轮次：在日志页打开时带上的筛选条件 */
  logFilter?: { tag?: string; keyword?: string }
}

/** 对话记录（浮层与独立页共享同一份） */
export const aiMsgs = ref<ChatMsg[]>([])
/** 正在提交的缓存计划（按消息 id），防重复点击 */
export const aiCacheBusy = ref<number | null>(null)
/** 缓存提交结果提示（按消息 id） */
export const aiCacheDone = ref<Record<number, string>>({})
/** 动作确认的忙碌/结果（按消息 key），与缓存卡同一套交互 */
export const aiActBusy = ref<string | null>(null)
export const aiActDone = ref<Record<string, string>>({})

const CHAT_KEY = 'meow.ai.chat.v1'
const MAX_PERSIST_MSGS = 40

function storage(): Storage | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null
  } catch {
    return null
  }
}

function sanitizeForStore(m: ChatMsg): ChatMsg | null {
  const text = String(m.text || '')
  const error = String(m.error || '')
  if (!text && !error && !(m.hits && m.hits.length)) return null
  const out: ChatMsg = {
    id: m.id,
    role: m.role,
    text,
    at: m.at || Date.now(),
    ...(m.hits?.length ? { hits: m.hits.slice(0, 6) } : {}),
    ...(m.trace?.length ? { trace: m.trace.slice(0, 30) } : {}),
    ...(error ? { error } : {}),
    ...(m.model ? { model: m.model } : {}),
    ...(m.fallback ? { fallback: true } : {}),
    ...(m.fallbackReason ? { fallbackReason: m.fallbackReason } : {}),
    ...(m.logFilter ? { logFilter: m.logFilter } : {}),
  }
  return out
}

function loadPersisted(): ChatMsg[] {
  try {
    const raw = storage()?.getItem(CHAT_KEY)
    if (!raw) return []
    const arr = JSON.parse(raw)
    if (!Array.isArray(arr)) return []
    const out: ChatMsg[] = []
    for (const e of arr.slice(-MAX_PERSIST_MSGS)) {
      if (!e || typeof e !== 'object') continue
      if (e.role !== 'user' && e.role !== 'ai') continue
      const clean = sanitizeForStore({
        id: Number(e.id) || 0,
        role: e.role,
        text: String(e.text || ''),
        at: Number(e.at) || Date.now(),
        hits: Array.isArray(e.hits) ? e.hits : undefined,
        trace: Array.isArray(e.trace) ? e.trace.map(String) : undefined,
        error: e.error ? String(e.error) : undefined,
        model: e.model ? String(e.model) : undefined,
        fallback: e.fallback === true ? true : undefined,
        fallbackReason: e.fallbackReason ? String(e.fallbackReason) : undefined,
        logFilter: e.logFilter && typeof e.logFilter === 'object' ? e.logFilter : undefined,
      })
      if (clean) out.push(clean)
    }
    return out
  } catch {
    return []
  }
}

let seq = 0
aiMsgs.value = loadPersisted()
for (const m of aiMsgs.value) {
  if (m.id > seq) seq = m.id
  if (!m.at) m.at = Date.now()
}

let persistTimer: ReturnType<typeof setTimeout> | null = null
function persistSoon(): void {
  if (typeof localStorage === 'undefined' || persistTimer) return
  persistTimer = setTimeout(() => {
    persistTimer = null
    try {
      const rows = aiMsgs.value
        .slice(-MAX_PERSIST_MSGS)
        .map(sanitizeForStore)
        .filter((x): x is ChatMsg => !!x)
      if (!rows.length) storage()?.removeItem(CHAT_KEY)
      else storage()?.setItem(CHAT_KEY, JSON.stringify(rows))
    } catch {
      /* 隐私模式/配额满：不影响对话 */
    }
  }, 200)
}

watch(aiMsgs, persistSoon, { deep: true })

/** 追加一条消息，返回它的 id */
export function pushAiMsg(m: Omit<ChatMsg, 'id'>): number {
  const id = ++seq
  aiMsgs.value.push({ id, at: m.at || Date.now(), ...m })
  return id
}

export function patchAiMsg(id: number, patch: Partial<ChatMsg>) {
  const m = aiMsgs.value.find((x) => x.id === id)
  if (m) Object.assign(m, patch)
}

/** 清空对话（浮层与独立页共用同一个「清空」语义），同时删除本地持久化。 */
export function clearAiMsgs() {
  aiMsgs.value = []
  aiCacheDone.value = {}
  aiCacheBusy.value = null
  aiActDone.value = {}
  aiActBusy.value = null
  if (persistTimer) {
    clearTimeout(persistTimer)
    persistTimer = null
  }
  try {
    storage()?.removeItem(CHAT_KEY)
  } catch {
    /* ignore */
  }
}

/** 导出当前会话为 Markdown（供排查反馈；不含待确认动作与任何密钥） */
export function exportAiChatMarkdown(): string {
  const lines: string[] = ['# 猫窝 AI 助手对话记录', '']
  for (const m of aiMsgs.value) {
    const who = m.role === 'user' ? '用户' : 'AI 助手'
    const when = m.at ? new Date(m.at).toLocaleString() : ''
    lines.push(`## ${who}${when ? ` · ${when}` : ''}`)
    if (m.role === 'ai' && m.model) {
      lines.push(
        m.fallback
          ? `> 模型：${m.model}（备用模型降级${m.fallbackReason ? `：${m.fallbackReason}` : ''}）`
          : `> 模型：${m.model}`,
      )
    }
    if (m.text) lines.push(m.text)
    if (m.error) lines.push(`错误：${m.error}`)
    if (m.trace?.length) lines.push(`工具轨迹：${m.trace.join(' → ')}`)
    if (m.hits?.length) {
      lines.push('结果：' + m.hits.slice(0, 5).map((h) => h.name).join('、'))
    }
    lines.push('')
  }
  return lines.join('\n').trim() + '\n'
}

/** 测试用：重置内存会话与序号（不触碰真实 localStorage 以外的东西）。 */
export function __resetAiChatForTest(): void {
  aiMsgs.value = []
  seq = 0
  aiCacheDone.value = {}
  aiCacheBusy.value = null
  aiActDone.value = {}
  aiActBusy.value = null
}