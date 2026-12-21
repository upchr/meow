/**
 * 工具结果摘要化（docs/47 §4.6 那张表）。
 *
 * ★ 这是编排里最容易写崩的地方：跨 28 个源的原始搜索结果有几十 KB，
 * 直接塞进上下文既费钱又让模型抓不住重点。每个工具都要有自己的裁剪规则，
 * 通用截断只是兜底。
 *
 * 两条铁律：
 *   1. meow_play **不回完整地址**（几百字符的签名 URL，模型用不上，还容易复述出去）
 *   2. 超过 2KB 一律截断并标注，让模型知道信息不全
 */

/** 上限：超过就截断（字符数，非 token） */
export const MAX_RESULT_CHARS = 2048

interface SearchHitLike {
  name: string
  remarks?: string
  sources?: Array<{ site: string; vod_id: string }>
}

interface PlayOutLike {
  url: string
  line: string
  episode: string
  tried: string[]
}

/** 前 5 部 × 每部前 3 个源 */
export function summarizeSearch(data: SearchHitLike[] | undefined): unknown {
  const list = (data || []).slice(0, 5).map((h) => ({
    片名: h.name,
    备注: h.remarks || '',
    来源: (h.sources || []).slice(0, 3).map((s) => ({
      site: s.site,
      vod_id: s.vod_id,
    })),
    来源总数: h.sources?.length || 0,
  }))
  return { 结果数: (data || []).length, 前几部: list }
}

/**
 * 播放结果：只回"能不能播"和为什么，**不回完整地址**。
 *
 * 实测：完整 m3u8 地址带签名参数，长度常超 300 字符；模型会把它整段
 * 复述给用户（既没用又难看），而且偶尔会把签名泄漏到日志里。
 */
export function summarizePlay(data: PlayOutLike | undefined): unknown {
  if (!data) return { ok: false }
  return {
    ok: !!data.url,
    地址是http: /^https?:/i.test(data.url || ''),
    线路: data.line,
    集: data.episode,
    试过的线路: data.tried?.slice(0, 5) || [],
  }
}

interface StateLike {
  version: string
  sites: number
  ext?: number
  degraded: Array<{ site: string } | string>
  disabled: string[]
  logs?: Array<{ level: string; text: string }>
  logCounts?: Record<string, number>
  logTags?: string[]
  logHint?: string
  envText?: string
  route?: string
}

/** 版本 + 站点计数 + 降级源名单（最多 10 个）+ 日志概况 */
export function summarizeState(data: StateLike | undefined): unknown {
  if (!data) return { 错误: '无状态' }
  const degraded = (data.degraded || [])
    .map((d) => (typeof d === 'string' ? d : d.site))
    .slice(0, 10)
  return {
    版本: data.version,
    源数: data.sites,
    ext数: data.ext ?? 0,
    降级源: degraded,
    降级总数: (data.degraded || []).length,
    已停用: (data.disabled || []).slice(0, 10),
    最近错误: (data.logs || [])
      .filter((l) => l.level === 'error' || l.level === 'warn')
      .slice(-3)
      .map((l) => l.text.slice(0, 100)),
    // ★ 概况而非日志正文：让模型先看到"哪个级别有多少条、有哪些模块"，
    //   再决定 meow_logs 怎么筛（行数/级别/模块由它判断，不在这里预设）。
    日志条数: data.logCounts || undefined,
    日志模块: (data.logTags || []).slice(0, 12),
    日志不可用: data.logHint || undefined,
    运行环境: data.envText ? data.envText.slice(0, 1200) : undefined,
    当前页面: data.route || undefined,
  }
}

interface LogsLike {
  items: Array<{ at: number; level: string; tag: string; text: string }>
  matched: number
  scanned: number
  dropped?: number
  file?: string
  availableTags?: string[]
  sources?: { server: number; client: number }
  backendError?: string
}

/**
 * 日志：只给时间 + 级别 + 模块 + 正文前 160 字。
 *
 * 正文可能很长（异常栈），但模型需要的是"哪个模块、什么错误落在哪一层"，
 * 栈顶那几行足够；整段塞进去会把 matched/scanned 这些判断依据挤出预算。
 */
export function summarizeLogs(data: LogsLike | undefined): unknown {
  if (!data) return { 错误: '无日志' }
  const items = (data.items || []).map((e) => ({
    时间: new Date(e.at || 0).toISOString().slice(11, 23),
    级别: e.level,
    模块: e.tag,
    内容: (e.text || '').slice(0, 160),
  }))
  return {
    命中: data.matched,
    扫描: data.scanned,
    本批条数: items.length,
    ...(data.dropped ? { 已丢弃: data.dropped } : {}),
    ...(data.sources ? { 来源: data.sources } : {}),
    ...(data.backendError ? { 后端错误: data.backendError } : {}),
    ...(data.availableTags?.length ? { 可用模块: data.availableTags.slice(0, 20) } : {}),
    ...(data.file ? { 后端日志文件: data.file } : {}),
    日志: items,
  }
}

interface SourcesLike {
  total: number
  sites: Array<{ key: string; name: string; degraded: boolean; disabled: boolean }>
}

/** 只回有问题的源（健康的列出来毫无信息量） */
export function summarizeSources(data: SourcesLike | undefined): unknown {
  if (!data) return { 错误: '无源信息' }
  const bad = (data.sites || []).filter((s) => s.degraded || s.disabled)
  return {
    总数: data.total,
    有问题的源: bad.slice(0, 10).map((s) => ({
      名: s.name,
      状态: s.disabled ? '已停用' : '降级',
    })),
    问题总数: bad.length,
  }
}

interface DiagnosisLike {
  ok: boolean
  cause: { code: string; confidence: string; severity: string } | null
  suggestion: { action: string; text: string }
  evidence: Array<{ kind: string; detail: string }>
}

/** 诊断：结论 + 前 5 条证据（证据全文可能很长） */
export function summarizeDiagnosis(data: DiagnosisLike | undefined): unknown {
  if (!data) return { 错误: '无诊断结果' }
  return {
    原因: data.cause?.code ?? null,
    置信度: data.cause?.confidence ?? null,
    严重度: data.cause?.severity ?? null,
    建议: data.suggestion?.text,
    建议动作: data.suggestion?.action,
    证据: (data.evidence || []).slice(0, 5).map((e) => `[${e.kind}] ${e.detail.slice(0, 120)}`),
  }
}

/** 兜底：任意结果序列化并截断 */
export function clampResult(value: unknown): string {
  let text: string
  try {
    text = typeof value === 'string' ? value : JSON.stringify(value)
  } catch {
    text = String(value)
  }
  if (text.length <= MAX_RESULT_CHARS) return text
  return text.slice(0, MAX_RESULT_CHARS) + '…（已截断）'
}

/**
 * 按工具名分派摘要。未知工具走 clampResult。
 *
 * 用一张表而不是 if 链：加工具时只加一行，不会漏掉某个分支。
 */
const SUMMARY: Record<string, (data: unknown) => unknown> = {
  meow_search: (d) => summarizeSearch(d as SearchHitLike[]),
  meow_play: (d) => summarizePlay(d as PlayOutLike),
  meow_state: (d) => summarizeState(d as StateLike),
  meow_logs: (d) => summarizeLogs(d as LogsLike),
  meow_sources: (d) => summarizeSources(d as SourcesLike),
  meow_diagnose: (d) => summarizeDiagnosis(d as DiagnosisLike),
  // 链路/体检/动作的结果本身就可能超 2KB，必须压成"结论 + 失败段 + 证据"
  meow_trace: (d) => {
    const o = d as { trace?: any; items?: any[]; source?: string }
    if (o?.trace) {
      const t = o.trace
      return {
        source: o.source,
        traceId: t.traceId,
        scene: t.scene,
        ok: t.ok,
        code: t.code,
        fails: (t.fails || t.spans || []).filter((s: any) => !s.ok).slice(0, 6),
      }
    }
    return (o?.items || []).slice(0, 8).map((t: any) => ({
      traceId: t.traceId,
      scene: t.scene,
      ok: t.ok,
      code: t.code,
      at: t.startedAt,
      fails: (t.fails || []).slice(0, 3).map((s: any) => `${s.stage}${s.code ? ':' + s.code : ''}`),
    }))
  },
  meow_doctor: (d) => {
    const o = d as { checks?: any[] }
    const list = o?.checks || []
    return {
      total: list.length,
      bad: list.filter((c) => !c.ok).map((c) => `${c.title}: ${c.detail}`),
      ok: list.filter((c) => c.ok).map((c) => c.title),
    }
  },
  meow_network: (d) => {
    const o = d as Record<string, unknown>
    return {
      profile: o?.profile ?? null,
      blockedPolicy: o?.blockedPolicy ?? 0,
      probes: o?.probes ?? undefined,
      egress: o?.egress ?? undefined,
      probeHint: o?.probeHint || undefined,
    }
  },
  meow_update: (d) => {
    const o = d as Record<string, any>
    const out: Record<string, unknown> = {
      应用: o?.app,
      模块: o?.module,
      Python: o?.python,
      载荷: o?.payload,
      插件: o?.plugins,
      fpk: o?.fpk,
      能力: o?.capability,
      平台: o?.platform,
    }
    if (o?.statusNote) out.备注 = o.statusNote
    if (o?.history?.length) out.最近操作 = o.history.slice(0, 8)
    return out
  },
  meow_docs: (d) => {
    const o = d as {
      items?: Array<{ title: string; desc: string; url: string }>
      cards?: Array<{ id?: string; title: string; symptom?: string; steps?: string[]; tools?: string[]; url?: string; markdown?: string }>
    }
    const lines: string[] = []
    for (const c of (o?.cards || []).slice(0, 3)) {
      lines.push(
        c.markdown ||
          `【${c.title}】${c.symptom || ''} 步骤：${(c.steps || []).slice(0, 3).join('；')} 工具：${(c.tools || []).join('、')} ${c.url || ''}`,
      )
    }
    if (!lines.length) {
      for (const t of (o?.items || []).slice(0, 5)) lines.push(`${t.title}：${t.desc} ${t.url}`)
    }
    return lines
  },
  meow_act: (d) => d,
}

export function summarizeForModel(tool: string, result: unknown): string {
  // 工具自己报错时直接给错误文案，让模型知道失败了并能换参数
  const r = result as { ok?: boolean; error?: string; data?: unknown }
  if (r && r.ok === false) {
    return clampResult({ 失败: r.error || '未知错误' })
  }
  const fn = SUMMARY[tool]
  return clampResult(fn ? fn(r?.data) : r?.data ?? result)
}
