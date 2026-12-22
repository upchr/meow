/**
 * 「站点体检」摘要与逐站文案。
 *
 * <p>体检结果来自 `POST /api/health/probe`（后端写入 site-health.json 的
 * probe* 字段），与累计健康计数（ok/fail/streak）分开：这里只表达
 * 「最近一次手动体检」的结论，不改变搜索排序/跳过规则。
 */

export interface ProbeDetailLike {
  probeAt?: number
  probeOk?: boolean
  probeMs?: number
  probeError?: string
  probeClasses?: number
  probeItems?: number
  unsupported?: boolean
  disabled?: boolean
}

export interface ProbeSiteLike {
  key: string
  health?: { disabled?: boolean; unsupported?: boolean }
}

export type ProbeVerdict = 'ok' | 'failed' | 'timeout' | 'unsupported' | 'disabled' | 'unchecked'

export interface SiteProbeSummary {
  total: number
  checked: number
  ok: number
  failed: number
  timeout: number
  unsupported: number
  disabled: number
  unchecked: number
  lastAt: number
}

export function probeVerdict(
  site: ProbeSiteLike,
  detail: ProbeDetailLike | undefined,
): ProbeVerdict {
  if (!detail || !detail.probeAt) return 'unchecked'
  if (site.health?.disabled || detail.disabled) return 'disabled'
  if (detail.probeOk) return 'ok'
  if (site.health?.unsupported || detail.unsupported) return 'unsupported'
  const err = (detail.probeError || '').toLowerCase()
  if (err.includes('timeout') || err.includes('timed out')) return 'timeout'
  return 'failed'
}

export function summarizeSiteProbes(
  sites: ProbeSiteLike[],
  details: Record<string, ProbeDetailLike>,
): SiteProbeSummary {
  const out: SiteProbeSummary = {
    total: sites.length,
    checked: 0,
    ok: 0,
    failed: 0,
    timeout: 0,
    unsupported: 0,
    disabled: 0,
    unchecked: 0,
    lastAt: 0,
  }
  for (const s of sites) {
    const d = details[s.key]
    if (d?.probeAt && d.probeAt > out.lastAt) out.lastAt = d.probeAt
    const v = probeVerdict(s, d)
    if (v === 'unchecked') out.unchecked++
    else out.checked++
    if (v === 'ok') out.ok++
    else if (v === 'failed') out.failed++
    else if (v === 'timeout') out.timeout++
    else if (v === 'unsupported') out.unsupported++
    else if (v === 'disabled') out.disabled++
  }
  return out
}

/** 行内体检摘要（不包含累计健康计数，避免和 healthDetail 重复） */
export function probeDetailText(site: ProbeSiteLike, detail: ProbeDetailLike | undefined): string {
  const v = probeVerdict(site, detail)
  if (v === 'unchecked' || !detail) return ''
  const ms = Math.max(0, Number(detail.probeMs) || 0)
  if (v === 'disabled') return '体检：已停用'
  if (v === 'unsupported') return '体检：待配置'
  if (v === 'ok') {
    const parts = ['可用']
    const classes = Math.max(0, Number(detail.probeClasses) || 0)
    const items = Math.max(0, Number(detail.probeItems) || 0)
    if (classes > 0) parts.push(`${classes} 分类`)
    if (items > 0) parts.push(`${items} 条`)
    if (ms > 0) parts.push(`${ms}ms`)
    return '体检：' + parts.join(' · ')
  }
  if (v === 'timeout') return `体检：超时${ms > 0 ? ` · ${ms}ms` : ''}`
  const err = (detail.probeError || '').trim()
  return '体检：失败' + (err ? ` · ${err.length > 48 ? err.slice(0, 48) + '…' : err}` : '')
}

export function probeVerdictLabel(v: ProbeVerdict): string {
  return v === 'ok'
    ? '可用'
    : v === 'timeout'
      ? '超时'
      : v === 'unsupported'
        ? '待配置'
        : v === 'disabled'
          ? '已停用'
          : v === 'failed'
            ? '失败'
            : '未体检'
}