/**
 * 观测类工具：链路 / 体检 / 动作。
 *
 * 单独成文件的原因：这三块依赖 `@/trace` 与 `@/actions`，而 tools.ts 是
 * "纯 API 包装"层；混在一起会让 tools.ts 的依赖图变成一团，单测也更难写。
 * 对外仍从 tools.ts 统一导出（注册表只有一处）。
 */

import { apiBase, apiFetch, fetchSearchAllWait, fetchSearchCacheStats, getLastConfigImport } from '@/api'
import { fetchHealthState } from '@/api/health'
import { fetchServerLogs, readClientLogs, readEvents } from '@/api/logs'
import { getTrace, listTraces, recentFails, summarizeTrace, type TraceRecord } from '@/trace'
import { listActions, runAction } from '@/actions/registry'
import * as appUpdate from '@/stores/appUpdate'
import * as updateCenter from '@/stores/updateCenter'
import { summarizeUpdateHistory } from '@/stores/updateHistory'
import { GUIDE_BASE, GUIDE_TOPICS } from '@/help/guideTopics'
import { FAQ_CARDS, faqCardById, faqCardUrl, formatFaqCard, searchFaqCards } from '@/help/faqCards'
import type { ToolResult } from './tools'

function ok<T>(data: T, summary: string): ToolResult<T> {
  return { ok: true, data, summary }
}

function fail<T>(error: string): ToolResult<T> {
  return { ok: false, error }
}

async function getJson<T>(path: string): Promise<T | null> {
  try {
    const r = await apiFetch(`${apiBase()}${path}`)
    if (!r.ok) return null
    return (await r.json()) as T
  } catch {
    return null
  }
}

// ---------------------------------------------------------------- 链路

export interface TraceQuery {
  /** 指定 traceId 取单条（本地优先，其次后端） */
  traceId?: string
  scene?: string
  /** 只看包含该阶段的链路，如 stream.frag / play.resolve */
  stage?: string
  /** 只看失败 */
  failedOnly?: boolean
  limit?: number
  /** 单条时传 full 拿完整 span；默认摘要 */
  detail?: 'summary' | 'full'
}

function localTraceSummary(t: TraceRecord) {
  const fails = t.spans.filter((s) => !s.ok)
  return {
    traceId: t.traceId,
    scene: t.scene,
    goal: t.goal,
    startedAt: t.startedAt,
    endedAt: t.endedAt,
    ok: t.ok,
    code: t.code,
    subject: t.subject,
    spanCount: t.spans.length,
    fails: fails.slice(0, 8).map((s) => ({
      stage: s.stage,
      code: s.code,
      startMs: s.startMs,
      durMs: s.durMs,
    })),
  }
}

/**
 * 查链路：一次用户动作的完整树（"断在哪一段"的直接答案）。
 *
 * 数据来源是**本地（本端当前会话）+ 后端（服务端 span + 其他端上报）**：
 * 只读一边会缺另一半——本地有客户端意图，后端有代理/转码/源站的真实状态。
 */
export async function meowTrace(input: TraceQuery = {}): Promise<ToolResult<unknown>> {
  const id = String(input.traceId || '').trim()
  const limit = Math.max(1, Math.min(Number(input.limit || 10), 50))
  if (id) {
    const local = getTrace(id)
    if (local) {
      return ok(
        { trace: input.detail === 'full' ? local : localTraceSummary(local), source: 'client' },
        summarizeTrace(local),
      )
    }
    const r = await getJson<any>(
      `/api/trace?id=${encodeURIComponent(id)}&detail=${input.detail === 'full' ? 'full' : 'summary'}`,
    )
    if (!r || !r.trace) return fail(`没有找到链路 ${id}（可能已被轮转或被重启清空）`)
    return ok(
      { trace: r.trace, source: 'server', stats: r.stats },
      `链路 ${id}：${r.trace.ok ? '正常' : '失败'}，${r.trace.spanCount || r.trace.spans?.length || 0} 个阶段`,
    )
  }
  const q = new URLSearchParams({ limit: String(limit) })
  if (input.scene) q.set('scene', String(input.scene))
  if (input.stage) q.set('stage', String(input.stage))
  if (input.failedOnly) q.set('ok', '0')
  const r = await getJson<any>(`/api/trace?${q.toString()}`)
  const items: any[] = []
  const seen = new Set<string>()
  for (const t of listTraces(limit)) {
    const one = localTraceSummary(t)
    if (seen.has(one.traceId)) continue
    seen.add(one.traceId)
    items.push(one)
  }
  for (const one of (r?.items || []) as any[]) {
    const tid = String(one.traceId || '')
    if (!tid || seen.has(tid)) continue
    seen.add(tid)
    items.push(one)
  }
  // 两端都是"新→旧"，合并后按时间再排一次，避免本地/服务端交错
  items.sort((a, b) => Number(b.startedAt || 0) - Number(a.startedAt || 0))
  const cut = items.slice(0, limit)
  const failed = cut.filter((t) => !t.ok).length
  return ok(
    { items: cut, stats: r?.stats },
    cut.length
      ? `最近 ${cut.length} 条链路（失败 ${failed} 条）`
      : '还没有链路记录；先复现一次问题，或用户尚未在播放页操作',
  )
}

// ---------------------------------------------------------------- 体检

export interface DoctorCheck {
  id: string
  title: string
  ok: boolean
  detail: string
}

/**
 * 体检：一次跑完"能不能用"的探针。
 *
 * 为什么不让模型自己串工具：每项都要不同的参数/字段，串 5 次既慢又不稳定；
 * 固定一套探针保证"同样的问题永远得到同样的结论"，也便于以后做回归。
 */
export async function meowDoctor(): Promise<ToolResult<{ checks: DoctorCheck[] }>> {
  const checks: DoctorCheck[] = []
  const push = (id: string, title: string, ok: boolean, detail: string) =>
    checks.push({ id, title, ok, detail })

  const health = await getJson<any>('/api/health')
  push(
    'backend',
    '后端可达',
    !!health,
    health ? `v${health.version || '?'} · ${health.sites || 0} 源` : '连不上 /api/health',
  )
  if (health) {
    const max = Number(health.poolMax || 0)
    const active = Number(health.poolActive || 0)
    const queue = Number(health.poolQueue || 0)
    push(
      'pool',
      '请求池',
      !max || (active < max && queue === 0),
      max ? `${active}/${max}${queue ? `，排队 ${queue}` : ''}` : '旧后端没有池指标',
    )
    /*
     * 搜索池真实水位（2026-12-01）：active/queue 看不出"卡在闸门"。
     * gateWait > 0 且长时间不降、或慢闸门许可为 0，都是搜索被堵死的直接证据。
     */
    if (health.searchInflight != null || health.searchGateWait != null) {
      const inflight = Number(health.searchInflight || 0)
      const running = Number(health.searchRunning || 0)
      const gateWait = Number(health.searchGateWait || 0)
      const permits = Number(health.searchSlowGatePermits ?? -1)
      const timeouts = Number(health.searchTimeouts || 0)
      const okPool = gateWait <= 0 && (permits < 0 || permits > 0)
      push(
        'searchPool',
        '搜索池',
        okPool,
        `运行 ${running} / 在途 ${inflight} / 闸门等待 ${gateWait}`
          + (permits >= 0 ? ` / 慢闸门许可 ${permits}` : '')
          + ` / 累计超时 ${timeouts}`,
      )
    }
    const avail = Number(health.memAvailMB ?? -1)
    push(
      'memory',
      '内存',
      !(avail >= 0) || avail >= 200,
      avail >= 0 ? `剩余 ${avail}MB / 进程 ${health.rssMB || 0}MB` : '未上报（非 iOS 壳）',
    )
  }
  const hs = await fetchHealthState().catch(() => null)
  push(
    'sources',
    '源健康',
    !hs || ((hs.degraded || []).length === 0 && (hs.disabled || []).length === 0),
    hs
      ? `降级 ${(hs.degraded || []).length} / 停用 ${(hs.disabled || []).length}`
      : '健康状态不可读（旧后端或无记录）',
  )
  const rt = await getJson<any>('/api/runtime/status?probe=1')
  push(
    'runtime',
    '脚本运行时',
    !!rt?.ok,
    rt
      ? `${rt.url || '未配置'} · ${rt.ok ? '可用' : '不可用'} · py=${rt.py || '?'} · 熔断 ${rt.breaker || '?'}`
      : '没有 /api/runtime/status（旧后端）',
  )
  const tr = await getJson<any>('/api/transcode?action=list')
  push(
    'transcode',
    '转码',
    !!tr?.available,
    tr ? `ffmpeg ${tr.available ? '可用' : '缺失'} · ${(tr.jobs || []).length} 个任务` : '转码状态不可读',
  )
  const caps: string[] = Array.isArray(health?.capabilities) ? health.capabilities : []
  push(
    'danmaku',
    '弹幕能力',
    caps.length === 0 || caps.includes('danmaku'),
    caps.length
      ? caps.includes('danmaku')
        ? '后端声明支持弹幕'
        : '后端未声明弹幕能力'
      : '旧后端没有 capabilities',
  )
  const logs = await fetchServerLogs({ limit: 200 }).catch(() => null)
  push(
    'logs',
    '日志可用',
    !!logs && logs.state === 'ok',
    logs && logs.state === 'ok'
      ? `${logs.data?.stats?.total || 0} 条（error ${logs.data?.stats?.errors || 0} / warn ${logs.data?.stats?.warns || 0}）`
      : logs?.detail || '读不到 /api/logs',
  )
  const trace = await getJson<any>('/api/trace?limit=1')
  push(
    'trace',
    '链路可用',
    !!trace?.ok,
    trace?.ok
      ? `已存 ${trace.stats?.count || 0} 条${trace.stats?.dropped ? `（丢弃 ${trace.stats.dropped}）` : ''}`
      : '没有 /api/trace（旧后端）',
  )

  if (health && typeof health.now === 'number') {
    const skewSec = Math.round((Number(health.now) - Date.now()) / 1000)
    push(
      'clock',
      '时钟偏差',
      Math.abs(skewSec) <= 120,
      Math.abs(skewSec) <= 120
        ? `后端与客户端相差 ${skewSec} 秒`
        : `后端与客户端相差 ${skewSec} 秒，部分源站的签名/时间戳会失效，请校准系统时间`,
    )
  }

  // 源可用性：与诊断中心体检共用相同口径，避免 AI 体检一路绿灯但源全空
  try {
    const r = await apiFetch(`${apiBase()}/api/sites`)
    if (!r.ok) throw new Error(`HTTP ${r.status}`)
    const j = (await r.json()) as {
      sites?: Array<{
        key?: string
        name?: string
        health?: { ok?: number; degraded?: boolean; disabled?: boolean; unsupported?: boolean }
      }>
    }
    const rows = j.sites || []
    const degraded: string[] = []
    const disabled: string[] = []
    let unsupported = 0
    let usable = 0
    for (const s of rows) {
      const h = s.health
      const label = s.name || s.key || '?'
      if (!h) continue
      if (h.disabled) disabled.push(label)
      if (h.degraded) degraded.push(label)
      if (h.unsupported) unsupported++
      if ((h.ok || 0) > 0 && !h.disabled && !h.unsupported) usable++
    }
    if (!rows.length) {
      push('sites', '源可用性', false, '一个源都没有：先在设置页导入配置（或检查本机插件指向的后端）')
    } else if (!usable) {
      push(
        'sites', '源可用性', false,
        `${rows.length} 个源没有一个成功返回过内容${disabled.length ? `（${disabled.length} 个已停用）` : ''}，先看「运行日志」里的站点报错`,
      )
    } else {
      push(
        'sites', '源可用性', degraded.length === 0,
        `${rows.length} 个源，${usable} 个正常`
          + (degraded.length ? `，${degraded.length} 个降级（${degraded.slice(0, 3).join('、')}${degraded.length > 3 ? ' 等' : ''}）` : '')
          + (disabled.length ? `，${disabled.length} 个已停用` : '')
          + (unsupported ? `，${unsupported} 个不支持` : ''),
      )
    }
  } catch (e) {
    push('sites', '源可用性', true, `读不到源列表（后端版本可能较旧）：${e instanceof Error ? e.message : String(e)}`)
  }

  // JVM 转换摘要：dex2jar 写坏类后常见症状是"导入成功、站点全空"
  try {
    const last = await getLastConfigImport()
    const d = last?.dex2jvm
    if (!d) {
      push('dex2jvm', 'JVM 转换', true, '还没有导入过 dex 包（或后端不支持 dex2jvm 摘要）')
    } else if (d.removedClasses && d.removedClasses > 0) {
      push(
        'dex2jvm', 'JVM 转换', true,
        `本次导入有 ${d.removedClasses} 个类 d2j 转坏，已用占位实现补回；若站点仍打不开，在日志里搜 NoClassDefFoundError`,
      )
    } else if (d.partial || d.failed) {
      push('dex2jvm', 'JVM 转换', false, `转换不完整（partial=${d.partial || 0} failed=${d.failed || 0}）${d.lastError ? `：${d.lastError}` : ''}`)
    } else {
      push('dex2jvm', 'JVM 转换', true, `上次导入转换正常（converted=${d.converted || 0}，无坏类）`)
    }
  } catch {
    push('dex2jvm', 'JVM 转换', true, '读不到导入摘要（不影响其它体检项）')
  }

  // 加密源熔断：上次崩溃/被暂停的站点只有体检能看到
  const guard = await getJson<any>('/api/debug/guard-breaker')
  const gstate = guard?.state
  if (gstate) {
    const blockedSites = (gstate.sites || [])
      .filter((s: any) => s && s.blocked)
      .map((s: any) => s.site || '?')
    const blocked = Number(gstate.blocked ?? blockedSites.length) || 0
    const crash = gstate.lastCrash
    const crashText = crash
      ? `；上次进程在「${crash.site || '?'} · ${crash.lastAction || '?'}」异常退出（第 ${crash.count || 1} 次）`
      : ''
    push(
      'guard',
      '加密源熔断',
      blocked === 0,
      blocked > 0
        ? `有 ${blocked} 个源处于熔断状态${blockedSites.length ? `（${blockedSites.slice(0, 5).join('、')}${blockedSites.length > 5 ? ' 等' : ''}）` : ''}${crashText}；可到诊断中心 → 体检页签底部解禁，或先用 meow_act 的 sys.clear_guard / sys.clear_guard_all 提议解禁（必须等用户在确认卡上点确认）`
        : `当前没有熔断的源${crashText}`,
    )
  } else {
    push('guard', '加密源熔断', true, '没有 /api/debug/guard-breaker（旧后端）')
  }

  const net = await getJson<any>('/api/net')
  if (net) {
    const proxy = net.proxy || {}
    const dns = net.dns || {}
    push(
      'net',
      '网络画像',
      true,
      `代理 ${proxy.enabled ? `${proxy.scheme || 'http'}://${proxy.host || ''}:${proxy.port || ''}` : '未启用'}`
        + `；DNS ${dns.provider || '默认'}${dns.safeDns ? '（安全 DNS）' : ''}`
        + `；播放${net.play?.viaProxy ? '走代理' : '不走代理'}`,
    )
  }

  // 搜索缓存 & 缓存目录
  const cacheStats = await fetchSearchCacheStats().catch(() => null)
  if (cacheStats) {
    const size = Number(cacheStats.size || 0)
    const max = Number(cacheStats.max || 0)
    push(
      'searchCache',
      '搜索缓存',
      !max || size <= max,
      `占用 ${size}/${max || '?'}（fresh ${cacheStats.fresh || 0} / stale ${cacheStats.stale || 0}）`,
    )
  }
  const cacheStatus = await getJson<any>('/api/cache/status')
  if (cacheStatus) {
    const used = Number(cacheStatus.usedBytes ?? cacheStatus.bytes ?? -1)
    const free = Number(cacheStatus.freeBytes ?? cacheStatus.diskFreeBytes ?? -1)
    const ok = cacheStatus.ok !== false && !cacheStatus.error && (free < 0 || free >= 200 * 1024 * 1024)
    const parts: string[] = []
    if (used >= 0) parts.push(`占用 ${Math.round(used / 1024 / 1024)}MB`)
    if (free >= 0) parts.push(`剩余 ${Math.round(free / 1024 / 1024)}MB`)
    if (cacheStatus.error) parts.push(String(cacheStatus.error))
    push('cacheStore', '缓存目录', ok, parts.join(' / ') || (cacheStatus.ok === false ? '状态读取失败' : '缓存目录可读'))
  }

  // 插件与更新通道（错误统一来自 updateCenter / appUpdate）
  const pluginErr = String(updateCenter.errors.plugins || '').trim()
  const pluginNote = pluginErr
    ? pluginErr
    : updateCenter.pluginConfigured.value
      ? `已配置 ${updateCenter.pluginConfigured.value} 个插件 / 已安装 ${updateCenter.pluginInstalledCount.value} 个 / 待更新 ${(updateCenter.pluginUpdates.value || []).length} 个`
      : '未配置本机插件（Web/TV 不受影响）'
  push('plugins', '插件兼容', !pluginErr, pluginNote)
  const updateErrs = [
    appUpdate.error.value && `应用：${appUpdate.error.value}`,
    updateCenter.errors.module && `模块：${updateCenter.errors.module}`,
    updateCenter.errors.python && `Python：${updateCenter.errors.python}`,
    updateCenter.errors.payload && `载荷：${updateCenter.errors.payload}`,
    updateCenter.errors.fpk && `fpk：${updateCenter.errors.fpk}`,
  ].filter(Boolean) as string[]
  push(
    'updates',
    '更新通道',
    updateErrs.length === 0,
    updateErrs.length
      ? updateErrs.join('；')
      : `应用 ${appUpdate.appVersion()}${appUpdate.checked.value ? '，已检查更新' : '，尚未检查更新'}`,
  )
  const lastHistory = summarizeUpdateHistory(5)
  if (lastHistory.length) {
    const lastFail = lastHistory.find((h) => h.action === 'fail' || h.level === 'error')
    push(
      'updateHistory',
      '更新记录',
      !lastFail,
      lastFail
        ? `最近失败：${lastFail.detail.slice(0, 120)}`
        : `最近 ${lastHistory.length} 条更新/安装记录均无失败`,
    )
  }

  if (health) {
    push(
      'auth',
      '鉴权/反代',
      true,
      health.authRequired
        ? `写操作鉴权已开启（来源：${health.authSource || 'token'}）`
        : '未开启写操作鉴权（本机/内网使用；公网暴露建议开启）',
    )
    const freeMB = Number(health.storageFreeMB ?? health.diskFreeMB ?? health.freeMB ?? -1)
    if (freeMB >= 0) {
      push('disk', '磁盘空间', freeMB >= 200, `剩余 ${Math.round(freeMB)}MB`)
    }
    if (health.configWritable === false) {
      push('configPerm', '目录权限', false, '配置目录不可写，请检查运行用户权限/挂载')
    }
  }

  const bad = checks.filter((c) => !c.ok)
  return ok(
    { checks },
    bad.length
      ? `体检 ${checks.length} 项，${bad.length} 项异常：${bad.map((b) => b.title).join('、')}`
      : `体检 ${checks.length} 项全部通过`,
  )
}

// ---------------------------------------------------------------- 网络 / 更新

export interface NetworkInput {
  /** 是否执行 DNS/出网探测（较慢，默认只读本机网络画像） */
  probe?: boolean
}

/**
 * 网络画像与可选探测：把诊断中心「网络」页签的结论接给 AI。
 *
 * 默认只读 `/api/net` 与日志里的策略拦截次数（毫秒级）；只有用户明确问
 * "能不能上网/解析正常吗" 时才跑 DNS/egress 探测，避免每轮都等几秒。
 */
export async function meowNetwork(input: NetworkInput = {}): Promise<ToolResult<any>> {
  const [profile, logs] = await Promise.all([
    getJson<any>('/api/net'),
    fetchServerLogs({ limit: 400 }).catch(() => null),
  ])
  const logItems = logs && logs.state === 'ok' && logs.data ? logs.data.items || [] : []
  const blockedPolicy = logItems.filter((i: any) => String(i?.text || '').includes('blocked ')).length

  let probes: any[] | null = null
  let egress: any = null
  if (input.probe) {
    const hosts = ['www.baidu.com', 'doh.pub', 'github.com']
    probes = await Promise.all(
      hosts.map(async (host) => {
        const ctl = new AbortController()
        const timer = setTimeout(() => ctl.abort(), 6000)
        try {
          const r = await apiFetch(
            `${apiBase()}/api/dns/resolve?detail=1&host=${encodeURIComponent(host)}`,
            { signal: ctl.signal },
          )
          if (!r.ok) return { host, error: `HTTP ${r.status}` }
          return { host, ...(await r.json()) }
        } catch (e) {
          return { host, error: e instanceof Error ? e.message : String(e) }
        } finally {
          clearTimeout(timer)
        }
      }),
    )
    try {
      const ctl = new AbortController()
      const timer = setTimeout(() => ctl.abort(), 15000)
      const r = await apiFetch(`${apiBase()}/api/net?egress=1`, { signal: ctl.signal }).finally(() =>
        clearTimeout(timer),
      )
      if (r.ok) egress = await r.json()
    } catch {
      egress = { ok: false, error: '探测超时或后端不可达' }
    }
  }

  const proxy = profile?.proxy || {}
  const dns = profile?.dns || {}
  const play = profile?.play || {}
  const parts: string[] = []
  if (profile) {
    parts.push(
      `代理 ${proxy.enabled ? `${proxy.scheme || 'http'}://${proxy.host || ''}:${proxy.port || ''}` : '未启用'}`,
    )
    parts.push(`DNS ${dns.provider || '默认'}${dns.safeDns ? '（安全 DNS）' : ''}${dns.via ? `（${dns.via}）` : ''}`)
    parts.push(`播放${play.viaProxy ? '走代理' : '不走代理'}`)
    if (profile.backend?.clientLoopback) parts.push('后端在本机')
  } else {
    parts.push('读不到 /api/net（旧后端或后端不可达）')
  }
  if (blockedPolicy > 0) parts.push(`最近日志有 ${blockedPolicy} 次本机安全策略拦截`)
  const probeList = (probes || []).filter((p) => p && !p.error)
  if (input.probe && probes) {
    if (probeList.some((p) => p.fakeIp)) {
      parts.push('DNS fake-ip（代理/TUN 环境），播放走系统解析即可')
    } else {
      const none = probeList.filter((p) => p.trusted === 'none').length
      const dohOnly = probeList.filter((p) => p.trusted === 'doh').length
      if (none > 0) parts.push(`${none} 个域名系统/DNS 都解析失败，先检查网络`)
      else if (dohOnly > 0) parts.push(`系统 DNS 无结果，${dohOnly} 个域名由 DoH 兜底`)
      else parts.push('系统 DNS 正常')
    }
    if (egress) {
      parts.push(egress.ok ? `出网探测正常${egress.ms ? `（${egress.ms}ms）` : ''}` : `出网探测失败：${egress.error || '未知'}`)
    }
  }
  return ok(
    {
      profile: profile || null,
      blockedPolicy,
      probes,
      egress,
      probeHint: input.probe ? '' : '需要 DNS/出网探测时传 probe=true（较慢）',
    },
    parts.join('；') || '网络状态未知',
  )
}

/** 汇总更新中心当前已知状态（只读，不触发联网检查/安装）。 */
export async function meowUpdate(): Promise<ToolResult<any>> {
  const appFound = appUpdate.found.value
  const pluginUpdates = updateCenter.pluginUpdates.value || []
  const channels = {
    app: {
      current: appUpdate.appVersion(),
      latest: appFound?.version || '',
      checked: appUpdate.checked.value,
      error: appUpdate.error.value,
    },
    module: {
      current: updateCenter.moduleCurrent.value,
      latest: updateCenter.moduleLatest.value?.version || '',
      installed: updateCenter.moduleInstalled.value,
      checked: updateCenter.moduleUpdateChecked.value,
      error: updateCenter.errors.module,
    },
    python: {
      current: updateCenter.pythonCurrent.value,
      latest: updateCenter.pythonLatest.value?.version || '',
      installed: updateCenter.pythonInstalled.value,
      checked: updateCenter.pythonUpdateChecked.value,
      error: updateCenter.errors.python,
    },
    payload: {
      current: updateCenter.payloadCurrent.value,
      latest: updateCenter.payloadLatest.value?.version || '',
      installed: updateCenter.payloadInstalled.value,
      checked: updateCenter.payloadUpdateChecked.value,
      error: updateCenter.errors.payload,
    },
    plugins: {
      checked: updateCenter.pluginChecked.value,
      configured: updateCenter.pluginConfigured.value,
      installedCount: updateCenter.pluginInstalledCount.value,
      updates: pluginUpdates.map((p) => ({
        name: p.name || p.id,
        current: p.current,
        latest: p.latest,
      })),
      error: updateCenter.errors.plugins,
    },
    fpk: {
      visible: updateCenter.fpkVisible.value,
      current: updateCenter.fpkCurrent.value,
      latest: updateCenter.fpkLatest.value?.version || '',
      checked: updateCenter.fpkChecked.value,
      error: updateCenter.errors.fpk,
    },
  }
  const pending: string[] = []
  if (channels.app.latest) pending.push(`应用 ${channels.app.latest}`)
  if (channels.module.latest) pending.push(`模块 ${channels.module.latest}`)
  if (channels.python.latest) pending.push(`Python ${channels.python.latest}`)
  if (channels.payload.latest) pending.push(`载荷 ${channels.payload.latest}`)
  if (pluginUpdates.length) pending.push(`${pluginUpdates.length} 个插件更新`)
  if (channels.fpk.latest) pending.push(`fpk ${channels.fpk.latest}`)
  const errs = [
    channels.app.error && `应用：${channels.app.error}`,
    channels.module.error && `模块：${channels.module.error}`,
    channels.python.error && `Python：${channels.python.error}`,
    channels.payload.error && `载荷：${channels.payload.error}`,
    channels.plugins.error && `插件：${channels.plugins.error}`,
    channels.fpk.error && `fpk：${channels.fpk.error}`,
  ].filter(Boolean)
  const history = summarizeUpdateHistory(12)
  const lastFail = history.find((h) => h.action === 'fail' || h.level === 'error')
  const summary =
    `应用当前 ${channels.app.current || '未知'}`
    + (pending.length ? `；发现更新：${pending.join('、')}` : '；未发现待更新项')
    + (errs.length ? `；检查错误：${errs.join('；')}` : '')
    + (lastFail ? `；最近更新/安装失败：${lastFail.detail.slice(0, 100)}` : '')
  return ok(
    {
      ...channels,
      history,
      capability: appUpdate.capability.value,
      platform: appUpdate.platform.value,
      busy: appUpdate.busy.value,
      phase: appUpdate.phase.value,
      statusNote: appUpdate.checked.value || updateCenter.pluginChecked.value ? '' : '尚未完成更新检查；请到设置 → 更新中心查看或检查更新',
    },
    summary,
  )
}

// ---------------------------------------------------------------- 官方指南检索

export interface DocsInput {
  query?: string
  id?: string
}

/**
 * 官方指南 + 结构化 FAQ 卡片检索（只读、纯本地数据）。
 * 不抓外网正文，避免离线/慢网卡住；卡片直接返回短步骤，文档链接留给用户看全文。
 */
export async function meowDocs(input: DocsInput = {}): Promise<ToolResult<unknown>> {
  const id = String(input.id || '').trim().toLowerCase()
  const q = String(input.query || '').trim().toLowerCase()
  let hits = GUIDE_TOPICS
  if (id) {
    hits = GUIDE_TOPICS.filter((t) => t.id === id)
  } else if (q) {
    const tokens = q.split(/\s+/).filter(Boolean)
    const scored = GUIDE_TOPICS.map((t) => {
      const hay = `${t.title} ${t.desc} ${t.keywords.join(' ')}`.toLowerCase()
      let score = 0
      if (hay.includes(q)) score += 5
      for (const tok of tokens) {
        if (t.title.toLowerCase().includes(tok)) score += 3
        if (t.desc.toLowerCase().includes(tok)) score += 2
        if (t.keywords.some((k) => k.toLowerCase().includes(tok) || tok.includes(k.toLowerCase()))) score += 2
      }
      return { t, score }
    })
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score)
    hits = scored.slice(0, 5).map((x) => x.t)
  }
  const cards = id
    ? [faqCardById(id)].filter(Boolean) as ReturnType<typeof searchFaqCards>
    : q
      ? searchFaqCards(q, 3)
      : []
  const items = (hits.length ? hits : q || id ? [] : GUIDE_TOPICS.slice(0, 8)).map((t) => ({
    id: t.id,
    title: t.title,
    desc: t.desc,
    url: `${GUIDE_BASE}${t.path}`,
  }))
  const cardItems = cards.map((c) => ({
    id: c.id,
    title: c.title,
    symptom: c.symptom,
    steps: c.steps,
    tools: c.tools,
    platforms: c.platforms,
    url: faqCardUrl(c),
    markdown: formatFaqCard(c),
  }))
  const head = q || id
    ? `找到 ${cardItems.length} 张排障卡片、${items.length} 个相关指南主题`
    : `排障卡片共 ${FAQ_CARDS.length} 张；官方指南共 ${GUIDE_TOPICS.length} 个主题（先列常用 ${items.length} 个）`
  const body = [
    ...cardItems.map((c) => `- ${c.markdown.replace(/\n/g, ' ')}`),
    ...items.map((t) => `- ${t.title}：${t.desc} ${t.url}`),
  ].join('\n')
  return ok(
    { cards: cardItems, items, total: GUIDE_TOPICS.length, cardTotal: FAQ_CARDS.length, base: GUIDE_BASE },
    `${head}：\n` + body,
  )
}

// ---------------------------------------------------------------- 动作

export interface ActInput {
  /** 动作 id，如 play.switch_line；不填则列出当前可用动作 */
  action?: string
  args?: Record<string, unknown>
}

/**
 * 执行一个界面动作（唯一写工具）。
 *
 * 只放 danger=none 的动作（换线/重试/切集）：它们可逆、无数据损失。
 * confirm 级（重置健康/清缓存）返回 needsConfirm，由用户在界面点确认；
 * admin 级根本不进注册表。模型不能自己声明"这是安全的"。
 */
export async function meowAct(input: ActInput = {}): Promise<ToolResult<unknown>> {
  const id = String(input.action || '').trim()
  if (!id) {
    const list = listActions().map((a) => ({
      id: a.id,
      title: a.title,
      desc: a.desc,
      danger: a.danger,
      scope: a.scope,
      params: a.params || [],
    }))
    return ok(
      { actions: list },
      list.length
        ? `当前可用动作：${list.map((a) => a.id).join('、')}（必须先有动作再执行）`
        : '当前页面没有可执行动作（播放页才有换线/重试/切集）',
    )
  }
  const out = await runAction(id, (input.args || {}) as Record<string, unknown>)
  if (out.needsConfirm) {
    return { ok: false, data: out, summary: out.detail, error: out.detail }
  }
  const verified =
    out.verified === true
      ? '（已验证生效）'
      : out.verified === false
        ? `（执行了但未验证：${out.evidence || '无证据'}）`
        : ''
  return {
    ok: out.ok,
    data: out,
    summary: out.ok ? `${out.detail}${verified}` : `执行失败：${out.detail}`,
    error: out.ok ? undefined : out.detail,
  }
}
