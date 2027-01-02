import { apiBase, apiFetch, tauriInvoke } from './index'
import { isDesktopShell } from '@/compat/shell'
import { redactSensitive } from '@/utils/redact'
import { recordUpdateHistory } from '@/stores/updateHistory'

/**
 * 运行日志的前端接口。
 *
 * 两个来源合并展示：
 * - **服务端**：`GET /api/logs`（后端环形缓冲 2000 条，见 core/LogBuffer.java）
 * - **客户端**：`diagnostics.ts` 已在采集的 JS 错误与网络请求
 *
 * 为什么要合并而不是只做后端：绝大多数"点了没反应"发生在请求发出之前
 * （或根本没发出），只看服务端日志会得出"后端没问题"的错误结论。
 */

export type LogLevel = 'info' | 'warn' | 'error'

/**
 * 客户端网络记录 → 日志级别。
 *
 * - 主动取消（fetch AbortError / XHR abort）是用户操作，记 info；
 * - 5xx 是服务端真实故障，必须升级为 error（旧实现所有非 2xx 一律 warn）；
 * - 预览层 prefetch 的 4xx、壳信息 404 属于能力探测，不刷 warn；
 * - 其他网络失败/4xx 保持 warn。
 */
export function classifyNetLogLevel(n: {
  ok: boolean
  status?: number | null
  url?: string
  error?: string | null
}): LogLevel {
  if (n.ok) return 'info'
  const err = String(n.error || '')
  const url = String(n.url || '')
  if (n.status == null && (err === 'aborted' || /AbortError/i.test(err))) return 'info'
  if (typeof n.status === 'number' && n.status >= 500) return 'error'
  if (n.status === 403 && url.includes('/api/proxy/prefetch')) return 'info'
  if (n.status === 404 && url.includes('/api/_shell/')) return 'info'
  return 'warn'
}

/**
 * 合并展示时去掉「客户端本地事件」在上报后端后的同文回显。
 *
 * 客户端为了离线和持久化会先写本地事件，同时 POST `/api/_clientlog` 让远端
 * `/api/logs` 也能看到；两路合并时会出现同 tag/同级别/同正文的两条。
 * 只在时间接近（默认 5 秒）且文本完全一致时去掉服务端那一份，
 * 真正的两条独立日志（文案/时间不同）不会被误删。
 */
export function dropServerEchoes<
  S extends { at: number; level: string; tag: string; text: string },
  C extends { at: number; level: string; tag: string; text: string },
>(server: S[], client: C[], windowMs = 5000): S[] {
  if (!client.length) return server
  const buckets = new Map<string, number[]>()
  for (const c of client) {
    const key = `${c.tag}\n${c.level}\n${c.text}`
    const list = buckets.get(key)
    if (list) list.push(c.at)
    else buckets.set(key, [c.at])
  }
  return server.filter((s) => {
    const times = buckets.get(`${s.tag}\n${s.level}\n${s.text}`)
    if (!times) return true
    return !times.some((t) => Math.abs(t - s.at) <= windowMs)
  })
}

function stableLogKey(tag: string, text: string, seen: Map<string, number>): string {
  const s = `${tag}\n${text}`
  let h = 2166136261
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  const base = `cli-host-${tag}-${(h >>> 0).toString(16)}`
  const n = seen.get(base) || 0
  seen.set(base, n + 1)
  return n ? `${base}-${n}` : base
}

/** 统一的日志条目（服务端与客户端都归一成这个形状） */
export interface LogItem {
  /** 稳定 key：svc-<id> / cli-<序号> */
  key: string
  /** 来源：server=后端，client=浏览器 */
  origin: 'server' | 'client'
  at: number
  level: LogLevel
  /** 模块标签：req/cache/search/danmaku/proxy/import/cors/net/ui… */
  tag: string
  text: string
  /**
   * 同一文本在 5 秒窗口内重复了几次（服务端合并）。
   * 缺省/1 = 没合并过。有了它，刷屏的循环只占一行而不是几百行。
   */
  count?: number
  /**
   * 最后一次出现的时间。`at` 保持**首次**时间（列表按 at 排序，改了会乱序），
   * 去重窗口按 lastAt 算。只有合并过的条目才有。
   */
  lastAt?: number
}

/** 日志端点的四种结果：ok / 后端没有这个端点（旧版）/ 后端不可达 / 其他错误 */
export type LogsFetchState = 'ok' | 'unsupported' | 'unreachable' | 'error'

/**
 * 拉服务端日志，并把失败**分类**。
 *
 * ★ 为什么必须分类：`/api/logs` 是 0.9.16 才有的端点，连旧后端时是 404。
 *   原先任何非 2xx 都 throw，页面 catch 到就显示「后端不可达」——
 *   而实测同一屏里 `/api/health`、`/api/sites` 全是 200，后端明明活着。
 *   把「端点不存在」说成「后端不可达」会让人往网络/进程方向排查，方向就错了。
 */
export interface LogsFetchResult {
  state: LogsFetchState
  /** state=ok 时的数据 */
  data?: LogsResponse
  /** 给人看的原因；供页面直接展示 */
  detail?: string
}

export interface LogsResponse {
  ok: boolean
  stats: {
    total: number
    errors: number
    warns: number
    capacity: number
    lastId: number
    /** 被环形挤掉的条数（不是"一共只有这些"）。旧后端没有这个字段 */
    dropped?: number
    /** 当前日志级别（MEOW_LOG_LEVEL，默认 info） */
    level?: string
    /** 落盘文件绝对路径（重启后去这里看现场） */
    file?: string
    bytes?: number
    bytesCap?: number
  }
  items: Array<{
    id: number
    at: number
    level: string
    tag: string
    text: string
    count?: number
    lastAt?: number
  }>
  /** 队尾快照（请求带 tail 时才有）：用于刷新"同一文本 ×N"的计数 */
  tail?: Array<{
    id: number
    at: number
    level: string
    tag: string
    text: string
    count?: number
    lastAt?: number
  }>
  /**
   * 落盘文件的末尾若干行（请求带 file=1 时才有）。
   *
   * 内存缓冲重启即清空，而"崩了之后重启再看日志"是最常见的排查姿势 ——
   * 这一段就是**重启前**写下的现场。
   */
  fileItems?: Array<{
    at: number
    level: string
    tag: string
    text: string
  }>
}

/** 拉服务端日志。since>0 时只取增量。 */
export async function fetchServerLogs(opts: {
  level?: string
  tag?: string
  since?: number
  limit?: number
  /** 额外返回最新 N 条（不看 since），用于刷新重复计数 */
  tail?: number
  /** 读落盘文件的末尾（重启后的现场） */
  file?: boolean
  /** 落盘文件读多少行（默认 200） */
  lines?: number
}): Promise<LogsFetchResult> {
  const q = new URLSearchParams()
  if (opts.tail) q.set('tail', String(opts.tail))
  if (opts.file) {
    q.set('file', '1')
    q.set('lines', String(opts.lines || 200))
  }
  if (opts.level) q.set('level', opts.level)
  if (opts.tag) q.set('tag', opts.tag)
  if (opts.since) q.set('since', String(opts.since))
  q.set('limit', String(opts.limit || 500))
  let r: Response
  try {
    r = await apiFetch(`${apiBase()}/api/logs?${q}`)
  } catch (e) {
    // fetch 本身抛错才是「连不上」（DNS/拒连/断网）
    return { state: 'unreachable', detail: e instanceof Error ? e.message : String(e) }
  }
  if (r.status === 404) {
    // 两种 404：后端没有这个端点（旧版），或反代把 /api 转发到了别处
    return {
      state: 'unsupported',
      detail: '后端没有 /api/logs 端点（需要 0.9.16 及以上；当前后端版本更旧，或 nginx 未转发该路径）',
    }
  }
  if (!r.ok) {
    return { state: 'error', detail: `HTTP ${r.status}` }
  }
  try {
    const data = (await r.json()) as LogsResponse
    if (data) {
      if (Array.isArray(data.items)) {
        data.items = data.items.map((i) => ({ ...i, text: redactSensitive(i.text || '') }))
      }
      if (Array.isArray(data.tail)) {
        data.tail = data.tail.map((i) => ({ ...i, text: redactSensitive(i.text || '') }))
      }
      if (Array.isArray(data.fileItems)) {
        data.fileItems = data.fileItems.map((i) => ({ ...i, text: redactSensitive(i.text || '') }))
      }
    }
    return { state: 'ok', data }
  } catch (e) {
    return { state: 'error', detail: '响应不是合法 JSON：' + (e instanceof Error ? e.message : String(e)) }
  }
}

/** 清空服务端缓冲（不动 stdout）。 */
export async function clearServerLogs(): Promise<boolean> {
  const r = await apiFetch(`${apiBase()}/api/logs`, { method: 'DELETE' })
  return r.ok
}

/**
 * 清空 PC 壳原生日志文件（shell.log + 各插件 stderr.log）。
 *
 * 只清服务端/前端缓冲不够：host_logs 每次轮询都会从 stderr.log 尾部重新读出
 * 同样的堆栈并标成 WARN，用户会看到“清空多次还在”。非桌面端返回 true（无原生文件）。
 */
export async function clearHostLogs(): Promise<boolean> {
  if (!isDesktopShell()) return true
  try {
    await tauriInvoke<void>('clear_host_logs')
    desktopNativeCache = []
    return true
  } catch {
    return false
  }
}

/**
 * 把 diagnostics.ts 的采集结果转成统一条目。
 *
 * 访问 window.__meowDiag 而不是 import 那个模块：它是给外部工具（MCP）
 * 读的全局快照，直接读能拿到**已被页面写过**的最新值；import 进来只会
 * 拿到本模块自己创建的另一个实例，永远是空的。
 */
/**
 * 读原生跨进程事件（main / :spider / :node / :py 共写 process.log）。
 *
 * <p>2 秒缓存：日志页 3 秒轮询一次、AI 可能连续调用，避免反复读文件。
 * 行格式 `毫秒|级别|tag|正文`。
 */
let procCacheAt = 0
let procCache: LogItem[] = []
/** PC 壳（Tauri）原生日志缓存：主进程 shell.log + 插件 stderr 日志，由 refreshNativeLogs 刷新 */
let desktopNativeCache: LogItem[] = []

/**
 * 刷新 PC 壳原生日志（updater/installer/plugin 安装器/shell + 插件 stderr）。
 *
 * <p>同步的 readClientLogs() 读缓存；AI 的 meow_logs 与日志页在拉取前 await 一次。
 * 非桌面端直接跳过（TV 的 process.log 已经由 readProcessLogs 同步读桥）。
 */
export async function refreshNativeLogs(): Promise<void> {
  if (!isDesktopShell()) return
  try {
    const raw = await tauriInvoke<string>('host_logs', { limit: 300 })
    const out: LogItem[] = []
    // 原生日志是尾部快照（每次重新读整份文件）：按内容哈希做稳定 key，
    // 并保留同一 key 上次的 at，避免 hostlog 文件 mtime 变化让整批日志
    // 看起来"全新"，在合并视图里产生重复行。
    const prevAt = new Map(desktopNativeCache.map((it) => [it.key, it.at]))
    const seenKeys = new Map<string, number>()
    for (const line of String(raw || '').split('\n')) {
      const p = line.indexOf('|')
      const q = p < 0 ? -1 : line.indexOf('|', p + 1)
      const r = q < 0 ? -1 : line.indexOf('|', q + 1)
      if (p <= 0 || q <= 0 || r <= 0) continue
      const parsedAt = Number(line.slice(0, p)) || 0
      const levelRaw = line.slice(p + 1, q)
      const level: LogLevel = levelRaw === 'error' || levelRaw === 'warn' ? levelRaw : 'info'
      const tag = line.slice(q + 1, r) || 'shell'
      const text = redactSensitive(line.slice(r + 1))
      if (!text) continue
      const key = stableLogKey(tag, text, seenKeys)
      out.push({
        key,
        origin: 'client',
        at: prevAt.get(key) ?? parsedAt,
        level,
        tag,
        text,
      })
    }
    desktopNativeCache = out
  } catch {
    /* 读原生日志失败时保留上一次成功缓存，避免日志页/诊断包出现整批闪空 */
  }
}

function readProcessLogs(): LogItem[] {
  const now = Date.now()
  if (now - procCacheAt < 2000) return procCache
  procCacheAt = now
  procCache = []
  try {
    const tv = (window as unknown as {
      meowTv?: { processLogs?: (n: number) => string; crashLog?: () => string }
    }).meowTv
    const raw = tv && typeof tv.processLogs === 'function' ? tv.processLogs(200) : ''
    if (raw) {
      const out: LogItem[] = []
      for (const line of raw.split('\n')) {
        const p = line.indexOf('|')
        const q = p < 0 ? -1 : line.indexOf('|', p + 1)
        const r = q < 0 ? -1 : line.indexOf('|', q + 1)
        if (p <= 0 || q <= 0 || r <= 0) continue
        const at = Number(line.slice(0, p)) || 0
        const levelRaw = line.slice(p + 1, q)
        const level: LogLevel = levelRaw === 'error' || levelRaw === 'warn' ? levelRaw : 'info'
        const tag = line.slice(q + 1, r)
        const text = redactSensitive(line.slice(r + 1))
        out.push({
          key: `cli-proc-${at}-${out.length}`,
          origin: 'client',
          at,
          level,
          tag: 'process/' + tag,
          text,
        })
      }
      procCache.push(...out)
    }
    // 壳崩溃记录（filesDir/crash.log）：独立于进程日志，追加为一条 error，保证 meow_logs 可见
    const crash = tv && typeof tv.crashLog === 'function' ? String(tv.crashLog() || '') : ''
    if (crash.trim()) {
      procCache.push({
        key: 'cli-shell-crash',
        origin: 'client',
        at: now,
        level: 'error',
        tag: 'shell/crash',
        text: redactSensitive(crash).slice(0, 4000),
      })
    }
  } catch {
    /* 老壳没有 processLogs / crashLog */
  }
  return procCache
}

/**
 * 解析壳/部署层日志行（`毫秒|级别|tag|正文`，与 TV process.log 同格式）。
 * 导出给单测与各端桥接复用（iOS 壳、fnOS fpk、Docker/Web 注入均走这里）。
 */
export function parseShellLogLines(raw: string, keyPrefix = 'cli-shell'): LogItem[] {
  const out: LogItem[] = []
  for (const line of String(raw || '').split('\n')) {
    const p = line.indexOf('|')
    const q = p < 0 ? -1 : line.indexOf('|', p + 1)
    const r = q < 0 ? -1 : line.indexOf('|', q + 1)
    if (p <= 0 || q <= 0 || r <= 0) continue
    const at = Number(line.slice(0, p)) || 0
    const lv = line.slice(p + 1, q)
    const level: LogLevel = lv === 'error' || lv === 'warn' ? lv : 'info'
    const tag = line.slice(q + 1, r) || 'shell'
    const text = redactSensitive(line.slice(r + 1))
    if (!text) continue
    out.push({
      key: `${keyPrefix}-${at}-${out.length}`,
      origin: 'client',
      at,
      level,
      tag,
      text,
    })
  }
  return out
}

/**
 * 各端壳日志适配入口：
 * - iOS WKWebView 壳 / fnOS fpk / Docker-Web 可注入 `window.meowShell.logLines()`；
 * - 也接受 `window.__meowShellLogs` 数组（对象或 `毫秒|级别|tag|正文` 字符串）。
 * 没有注入时返回空，不影响 PC/TV/Web 现有路径。真机未覆盖的端在这里统一接入。
 */
export function readShellBridgeLogs(): LogItem[] {
  const w = window as unknown as {
    meowShell?: { logLines?: () => string | string[] | null }
    __meowShellLogs?: Array<{ at?: number; level?: string; tag?: string; text?: string } | string>
  }
  const out: LogItem[] = []
  try {
    const raw = w.meowShell?.logLines?.()
    const text = Array.isArray(raw) ? raw.join('\n') : String(raw || '')
    if (text) out.push(...parseShellLogLines(text, 'cli-shell'))
  } catch {
    /* 桥接异常不影响其它来源 */
  }
  try {
    const arr = w.__meowShellLogs
    if (Array.isArray(arr)) {
      arr.slice(-200).forEach((e, i) => {
        if (typeof e === 'string') {
          out.push(...parseShellLogLines(e, 'cli-weblog'))
          return
        }
        if (!e || typeof e !== 'object') return
        const at = Number(e.at) || 0
        const lv = String(e.level || 'info')
        const level: LogLevel = lv === 'error' || lv === 'warn' ? lv : 'info'
        const text = redactSensitive(String(e.text || ''))
        if (!text) return
        out.push({
          key: `cli-weblog-${at}-${i}`,
          origin: 'client',
          at,
          level,
          tag: String(e.tag || 'shell/deploy'),
          text,
        })
      })
    }
  } catch {
    /* ignore */
  }
  return out
}

export function readClientLogs(): LogItem[] {
  const w = window as unknown as {
    __meowDiag?: {
      errors: () => Array<{ kind: string; message: string; stack: string; at: number; url: string }>
      net: () => Array<{
        method: string
        url: string
        status: number | null
        ok: boolean
        ms: number
        bytes: number
        error: string | null
        at: number
      }>
      /** 只含失败请求，持久化且不受 100 条 net 环淘汰 */
      netFail?: () => Array<{
        method: string
        url: string
        status: number | null
        ok: boolean
        ms: number
        bytes: number
        error: string | null
        at: number
      }>
    }
  }
  const out = [...readProcessLogs(), ...desktopNativeCache, ...readShellBridgeLogs()]
  const d = w.__meowDiag
  if (!d) return out
  try {
    d.errors().forEach((e, i) => {
      out.push({
        key: `cli-err-${e.at}-${i}`,
        origin: 'client',
        at: e.at,
        level: 'error',
        tag: e.kind === 'unhandledrejection' ? 'promise' : 'ui',
        text: redactSensitive(
          `${e.message}${e.stack ? '\n' + e.stack.split('\n').slice(0, 3).join('\n') : ''} @ ${e.url}`,
        ),
      })
    })
  } catch {
    /* 采集器异常不影响页面 */
  }
  try {
    /*
     * 客户端网络记录降噪（2026-11-27 真机实测后改了两处）。
     *
     * ① **掐掉面板自己的轮询**：日志页每 3 秒 `GET /api/logs?limit=500`，
     *    不掐的话每刷一次就多一条"我自己在读日志"，把要看的现场挤走。
     *    健康检查同理（服务端 isNoisyPath 早就滤了，客户端却还留着）。
     * ② **按 (方法+URL+状态) 在 5 秒窗口内聚合**，而不是只看"相邻"：
     *    实测真机上客户端与服务端日志是**交错**的（cli:net / srv:req / cli:ui），
     *    相邻合并几乎命中不了，投屏轮询照样铺满一屏（197 条）。
     */
    const rawNets = [...d.net(), ...(d.netFail ? d.netFail() : [])]
    const seenNet = new Set<string>()
    const nets = rawNets.filter((n) => {
      const k = `${n.at}|${n.method}|${n.url}|${n.status}|${n.error || ''}`
      if (seenNet.has(k)) return false
      seenNet.add(k)
      return true
    })
    const seen = new Map<string, number>()
    for (let i = 0; i < nets.length; i++) {
      const n = nets[i]
      const url = String(n.url || '')
      if (url.includes('/api/logs') || url.includes('/api/health')) continue
      const text = redactSensitive(
        `${n.method} ${url} → ${n.status === null ? 'ERR' : n.status} · ${n.ms}ms · ${n.bytes}B${
          n.error ? ' · ' + n.error : ''
        }`,
      )
      const k = `${n.method} ${url} ${n.status} ${n.error || ''}`
      const hit = seen.get(k)
      if (hit !== undefined) {
        const prev = out[hit]
        // 窗口按"最近一次"算，但 at 保持首次（否则列表会乱序 —— 真机实测过）
        if (n.at - (prev.lastAt ?? prev.at) <= 5000) {
          prev.count = (prev.count || 1) + 1
          prev.lastAt = n.at
          prev.text = text
          continue
        }
      }
      seen.set(k, out.length)
      out.push({
        key: `cli-net-${n.at}-${i}`,
        origin: 'client',
        at: n.at,
        level: classifyNetLogLevel(n),
        tag: 'net',
        text,
      })
    }
  } catch {
    /* 同上 */
  }
  return out
}

/**
 * 打一条自定义事件日志（客户端侧）。
 *
 * 用于"关键业务动作"——切换线路、起播失败、解析失败这类。它们不是 JS 错误，
 * 但恰恰是用户报"播不了"时最需要看的上下文。
 *
 * 只进内存环形缓冲（复用 diagnostics 的 errors 数组会污染"错误"语义），
 * 所以这里自己维护一份：最多 300 条。
 *
 * <p>★ 2026-12-01：持久化最近 200 条到 localStorage。原实现"页面刷新即清空"，
 * 导致"出问题 → 刷新/重进应用 → 现场没了 → AI 面板查不到"。
 * 写入节流 800ms，避免播放失败密集时每行都写盘；配额不足时静默放弃。
 */
const EVENTS_KEY = 'meow.client.events.v1'
const MAX_EVENTS = 300
const MAX_PERSIST = 200
let saveTimer: ReturnType<typeof setTimeout> | null = null

function loadPersistedEvents(): LogItem[] {
  try {
    const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(EVENTS_KEY) : null
    if (!raw) return []
    const arr = JSON.parse(raw)
    if (!Array.isArray(arr)) return []
    return arr
      .filter((e) => e && typeof e === 'object')
      .slice(-MAX_PERSIST)
      .map((e: any, i: number) => ({
        key: `cli-ev-${Number(e.at) || 0}-${i}`,
        origin: 'client' as const,
        at: Number(e.at) || 0,
        level: String(e.level || 'info') as LogLevel,
        tag: String(e.tag || 'ui'),
        text: redactSensitive(String(e.text || '')),
      }))
  } catch {
    return []
  }
}

const events: LogItem[] = loadPersistedEvents()

function persistEventsSoon(): void {
  if (typeof localStorage === 'undefined' || saveTimer) return
  saveTimer = setTimeout(() => {
    saveTimer = null
    try {
      const tail = events.slice(-MAX_PERSIST).map(({ at, level, tag, text }) => ({
        at,
        level,
        tag,
        text,
      }))
      localStorage.setItem(EVENTS_KEY, JSON.stringify(tail))
    } catch {
      /* 配额满/隐私模式：日志持久化失败不影响功能 */
    }
  }, 800)
}

export function logEvent(level: LogLevel, tag: string, text: string): void {
  const at = Date.now()
  const clean = redactSensitive(String(text || ''))
  events.push({ key: `cli-ev-${at}-${events.length}`, origin: 'client', at, level, tag, text: clean })
  if (events.length > MAX_EVENTS) events.splice(0, events.length - MAX_EVENTS)
  persistEventsSoon()
  if (tag === 'update' || tag === 'installer') {
    try {
      recordUpdateHistory(level, tag, clean, at)
    } catch {
      /* 历史记录失败不影响日志 */
    }
  }
}

/** 读自定义事件（与 readClientLogs 合并展示）。 */
export function readEvents(): LogItem[] {
  return events.slice()
}

export function clearClientLogs(): void {
  events.length = 0
  desktopNativeCache = []
  procCache = []
  procCacheAt = 0
  if (saveTimer) {
    clearTimeout(saveTimer)
    saveTimer = null
  }
  try {
    if (typeof localStorage !== 'undefined') localStorage.removeItem(EVENTS_KEY)
  } catch {
    /* ignore */
  }
  const w = window as unknown as { __meowDiag?: { clear?: () => void } }
  w.__meowDiag?.clear?.()
}
