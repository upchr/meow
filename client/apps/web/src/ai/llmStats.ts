/**
 * 模型调用/降级统计（本机持久化，仅存模型名与耗时/错误摘要，不存 Key 或正文）。
 * 设置页、AI 面板 fallback 提示与排障时共用。
 */
import { ref } from 'vue'

export interface ModelStat {
  calls: number
  ok: number
  failed: number
  fallbacks: number
  lastLatencyMs: number
  lastError: string
  lastAt: number
}

export interface FallbackEvent {
  at: number
  from: string
  to: string
  reason: string
}

export interface LlmStatsSnapshot {
  models: Record<string, ModelStat>
  fallbackTotal: number
  lastFallback: FallbackEvent | null
}

const KEY = 'meow.llm.stats.v1'

function storage(): Storage | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null
  } catch {
    return null
  }
}

function load(): LlmStatsSnapshot {
  try {
    const raw = storage()?.getItem(KEY)
    if (!raw) return { models: {}, fallbackTotal: 0, lastFallback: null }
    const j = JSON.parse(raw)
    return {
      models: j?.models && typeof j.models === 'object' ? j.models : {},
      fallbackTotal: Number(j?.fallbackTotal || 0),
      lastFallback: j?.lastFallback && typeof j.lastFallback === 'object' ? j.lastFallback : null,
    }
  } catch {
    return { models: {}, fallbackTotal: 0, lastFallback: null }
  }
}

let data = load()
/** 供 Vue 模板响应式刷新 */
export const llmStatsVersion = ref(0)

function save(): void {
  try {
    storage()?.setItem(KEY, JSON.stringify(data))
  } catch {
    /* 配额满忽略 */
  }
  llmStatsVersion.value++
}

export function getLlmStats(): LlmStatsSnapshot {
  return { models: { ...data.models }, fallbackTotal: data.fallbackTotal, lastFallback: data.lastFallback }
}

export function recordModelCall(model: string, info: {
  ok: boolean
  latencyMs: number
  error?: string
  fallback?: boolean
}): void {
  const key = String(model || '未命名模型')
  const cur: ModelStat =
    data.models[key] || { calls: 0, ok: 0, failed: 0, fallbacks: 0, lastLatencyMs: 0, lastError: '', lastAt: 0 }
  cur.calls++
  if (info.ok) cur.ok++
  else {
    cur.failed++
    cur.lastError = String(info.error || '').slice(0, 160)
  }
  if (info.fallback) cur.fallbacks++
  cur.lastLatencyMs = Math.max(0, Math.round(info.latencyMs))
  cur.lastAt = Date.now()
  data.models[key] = cur
  save()
}

export function recordFallback(from: string, to: string, reason: string): void {
  data.fallbackTotal++
  data.lastFallback = {
    at: Date.now(),
    from: String(from || '主模型'),
    to: String(to || '备用模型'),
    reason: String(reason || '').slice(0, 160),
  }
  save()
}

export function clearLlmStats(): void {
  data = { models: {}, fallbackTotal: 0, lastFallback: null }
  try {
    storage()?.removeItem(KEY)
  } catch {
    /* ignore */
  }
  llmStatsVersion.value++
}