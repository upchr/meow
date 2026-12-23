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
  probeFailKind?: string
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
  /** 失败站按可行动原因归类计数（missing_runtime / missing_jar / need_config…） */
  failKinds: Record<string, number>
}

/** 后端 HealthRoutes.failKindOf 的同一套归类 key → 用户可行动的中文标签。 */
export const PROBE_FAIL_KIND_LABELS: Record<string, string> = {
  missing_runtime: '缺运行时',
  missing_jar: '缺源包',
  need_config: '待配置',
  timeout: '超时',
  dns: 'DNS 失败',
  tls: 'TLS 失败',
  http_error: '源站 HTTP 错误',
  parse_error: '解析失败',
  empty: '返回为空',
  cancel: '已取消',
  unsupported: '环境不支持',
  error: '其他失败',
}

export function probeFailKindLabel(kind?: string): string {
  if (!kind) return ''
  return PROBE_FAIL_KIND_LABELS[kind] || kind
}

/** 失败归类对应的下一步动作提示（空 = 无需专门提示） */
export function probeFailKindAction(kind?: string): string {
  if (kind === 'missing_runtime') return '去「运行时」安装 Node / Python 运行时'
  if (kind === 'missing_jar') return '检查源包 jar 是否装载，或重新导入配置'
  if (kind === 'need_config') return '补全站点配置（ext / key / cookie）后重试'
  if (kind === 'unsupported') return '当前环境不支持该源，可停用'
  return ''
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
    failKinds: {},
  }
  for (const s of sites) {
    const d = details[s.key]
    if (d?.probeAt && d.probeAt > out.lastAt) out.lastAt = d.probeAt
    const v = probeVerdict(s, d)
    if (v === 'unchecked') out.unchecked++
    else out.checked++
    if (v === 'ok') out.ok++
    else if (v === 'failed') {
      out.failed++
      const kind = d?.probeFailKind || 'error'
      out.failKinds[kind] = (out.failKinds[kind] || 0) + 1
    } else if (v === 'timeout') out.timeout++
    else if (v === 'unsupported') {
      out.unsupported++
      // 待配置站点同样带具体缺口（缺运行时/缺源包等），摘要里一起归类，避免只剩一个“待配置”
      if (d?.probeFailKind) out.failKinds[d.probeFailKind] = (out.failKinds[d.probeFailKind] || 0) + 1
    }
    else if (v === 'disabled') out.disabled++
  }
  return out
}

const FAIL_KIND_ORDER = [
  'missing_runtime',
  'missing_jar',
  'need_config',
  'timeout',
  'dns',
  'tls',
  'http_error',
  'parse_error',
  'empty',
  'unsupported',
  'cancel',
  'error',
]

/** 按数量倒序输出失败归类，供摘要里的分类胶囊渲染。 */
export function sortedFailKinds(
  failKinds: Record<string, number> | undefined,
): Array<{ kind: string; label: string; count: number; action: string }> {
  const rank = (k: string) => {
    const i = FAIL_KIND_ORDER.indexOf(k)
    return i < 0 ? FAIL_KIND_ORDER.length : i
  }
  return Object.entries(failKinds || {})
    .filter(([, n]) => n > 0)
    .sort((a, b) => b[1] - a[1] || rank(a[0]) - rank(b[0]) || a[0].localeCompare(b[0]))
    .map(([kind, count]) => ({
      kind,
      label: probeFailKindLabel(kind),
      count,
      action: probeFailKindAction(kind),
    }))
}

/** 行内体检摘要（不包含累计健康计数，避免和 healthDetail 重复） */
export function probeDetailText(site: ProbeSiteLike, detail: ProbeDetailLike | undefined): string {
  const v = probeVerdict(site, detail)
  if (v === 'unchecked' || !detail) return ''
  const ms = Math.max(0, Number(detail.probeMs) || 0)
  if (v === 'disabled') return '体检：已停用'
  if (v === 'unsupported') {
    const kindLabel = detail.probeFailKind ? probeFailKindLabel(detail.probeFailKind) : ''
    return '体检：' + (kindLabel || '待配置')
  }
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
  const kindLabel = detail.probeFailKind ? probeFailKindLabel(detail.probeFailKind) : ''
  return `体检：${kindLabel || '失败'}${err ? ` · ${err.length > 48 ? err.slice(0, 48) + '…' : err}` : ''}`
}

export type PendingCompatKind = 'runtime_python' | 'runtime_node' | 'jar' | 'config' | 'other'

export interface PendingCompatSummary {
  total: number
  runtimePython: number
  runtimeNode: number
  jar: number
  config: number
  other: number
}

export function classifyPendingSite(p: { api?: string; reason?: string }): PendingCompatKind {
  const api = String(p.api || '').toLowerCase()
  const reason = String(p.reason || '').toLowerCase()
  const isPy = api.endsWith('.py') || api.startsWith('py:')
  const isNode =
    api.endsWith('.js') || api.includes('.js?') || api.endsWith('.mjs') || api.startsWith('js:')
    || api.startsWith('node:') || api.startsWith('park:') || api.startsWith('hgx:')
    || api.startsWith('hpp:') || api.startsWith('cat:')
  if (reason.includes('运行时') || reason.includes('runtime') || reason.includes('脚本')) {
    return isPy ? 'runtime_python' : 'runtime_node'
  }
  if (reason.includes('jar') || reason.includes('spider') || reason.includes('加密')
      || reason.includes('未装载') || reason.includes('缺少类') || reason.includes('缺类')) {
    return 'jar'
  }
  if (reason.includes('配置') || reason.includes('ext') || reason.includes('token')
      || reason.includes('cookie')) {
    return 'config'
  }
  if (api.startsWith('csp_')) return 'jar'
  if (isPy) return 'runtime_python'
  if (isNode) return 'runtime_node'
  return 'other'
}

export function summarizePendingCompat(
  pending: Array<{ api?: string; reason?: string }> | undefined,
): PendingCompatSummary {
  const out: PendingCompatSummary = {
    total: 0, runtimePython: 0, runtimeNode: 0, jar: 0, config: 0, other: 0,
  }
  for (const p of pending || []) {
    out.total++
    const k = classifyPendingSite(p)
    if (k === 'runtime_python') out.runtimePython++
    else if (k === 'runtime_node') out.runtimeNode++
    else if (k === 'jar') out.jar++
    else if (k === 'config') out.config++
    else out.other++
  }
  return out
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