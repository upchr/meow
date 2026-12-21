/**
 * 动作注册表：把"界面能做的事"暴露给 AI / MCP / 遥控器菜单，同一份实现。
 *
 * 为什么不让模型点 DOM（pc_click 那套）：
 *   1. 页面结构随时改，DOM 选择器是最脆的接口；
 *   2. 点击坐标/元素有副作用（误点到别的按钮），动作层可以精确到语义；
 *   3. 动作可以带 verify，模型只能报"已验证成功"，不能靠"我点了"糊弄。
 *
 * 三条纪律（与 tools/commands 一致）：
 *   · 页面注册、页面注销，AI 离开该页就够不到该动作；
 *   · danger 分级写死在注册表里，模型不能自己声明"这是安全的"；
 *   · 写操作（confirm）不直接执行，返回 needsConfirm 交界面/用户处理。
 */

import { logEvent } from '@/api/logs'
import { reportClientLog } from '@/api'

export type ActionDanger = 'none' | 'confirm' | 'admin'
export type ActionScope = 'global' | 'play' | 'search' | 'detail' | 'settings' | 'logs'

export interface ActionParam {
  name: string
  type: 'string' | 'number'
  desc: string
  required?: boolean
}

export interface ActionResult {
  ok: boolean
  detail: string
  data?: unknown
}

export interface ActionDef {
  id: string
  title: string
  /** 一句话说明"什么时候用"，会作为 schema 描述给模型看 */
  desc: string
  scope: ActionScope
  danger: ActionDanger
  params?: ActionParam[]
  run: (args: Record<string, unknown>) => Promise<ActionResult>
  /** 有 verify 的动作才能报"已修复"；没有的只能报"已执行" */
  verify?: () => Promise<{ ok: boolean; evidence: string }>
}

const REGISTRY = new Map<string, ActionDef>()
const PENDING_CONFIRMS = new Map<string, number>()
const PENDING_TTL_MS = 10 * 60_000

function stableArgs(args: Record<string, unknown>): string {
  return JSON.stringify(
    Object.keys(args || {})
      .sort()
      .map((k) => [k, args[k]]),
  )
}

export function confirmKey(id: string, args: Record<string, unknown> = {}): string {
  return `${id}:${stableArgs(args)}`
}

export function registerAction(def: ActionDef): void {
  if (!def || !def.id) return
  REGISTRY.set(def.id, def)
}

export function unregisterAction(id: string): void {
  REGISTRY.delete(id)
}

/** 当前可用动作（不含 admin；admin 只给设置页，不进 AI）。 */
export function listActions(): ActionDef[] {
  return [...REGISTRY.values()].filter((a) => a.danger !== 'admin')
}

export function getAction(id: string): ActionDef | undefined {
  return REGISTRY.get(id)
}

export interface ActOutcome {
  ok: boolean
  /** 是否被拦下等用户确认（confirm 级） */
  needsConfirm?: boolean
  detail: string
  verified?: boolean
  evidence?: string
  data?: unknown
}

/**
 * 执行一个动作。
 *
 * confirm 级不执行，只返回 needsConfirm：界面据此弹确认卡，
 * 模型得到的是"需要用户点一下"，不能自行代劳。
 */
export async function runAction(
  id: string,
  args: Record<string, unknown> = {},
  opts: { approved?: boolean } = {},
): Promise<ActOutcome> {
  const def = REGISTRY.get(id)
  if (!def) {
    return { ok: false, detail: `没有这个动作：${id}（可用：${listActions().map((a) => a.id).join('、')}）` }
  }
  if (def.danger === 'admin') {
    return { ok: false, detail: `动作 ${id} 属于高危操作，AI 不可执行` }
  }
  // approved 只能由界面在"用户点过确认"之后传；模型/外部调用拿不到这个入口
  const missing = (def.params || []).filter(
    (p) => p.required && (args[p.name] === undefined || args[p.name] === null || String(args[p.name]).trim() === ''),
  )
  if (missing.length) {
    return { ok: false, detail: `缺少参数：${missing.map((p) => `${p.name}（${p.desc}）`).join('、')}` }
  }
  if (def.danger === 'confirm' && !opts.approved) {
    const key = confirmKey(id, args)
    const now = Date.now()
    for (const [k, at] of PENDING_CONFIRMS) if (now - at > PENDING_TTL_MS) PENDING_CONFIRMS.delete(k)
    const duplicate = PENDING_CONFIRMS.has(key)
    PENDING_CONFIRMS.set(key, now)
    return {
      ok: false,
      needsConfirm: true,
      detail: duplicate
        ? `「${def.title}」的确认卡已经生成过，正在等用户在界面上处理，不要重复发起`
        : `「${def.title}」会改动配置/数据，需要用户在界面上确认后执行`,
      data: { id: def.id, title: def.title, args, desc: def.desc, duplicate },
    }
  }
  if (def.danger === 'confirm' && opts.approved) PENDING_CONFIRMS.delete(confirmKey(id, args))
  let res: ActionResult
  try {
    res = await def.run(args)
  } catch (e) {
    res = { ok: false, detail: (e as Error)?.message || '执行失败' }
  }
  let verified: boolean | undefined
  let evidence = ''
  if (res.ok && def.verify) {
    try {
      const v = await def.verify()
      verified = v.ok
      evidence = v.evidence
    } catch (e) {
      verified = false
      evidence = `验证失败：${(e as Error)?.message || e}`
    }
  }
  // 审计：AI/遥控器调了什么、结果如何，日志页按 tag=ai 能查到
  try {
    const audit = `act ${id} ok=${res.ok} verified=${String(verified)} ${res.detail}`.slice(0, 300)
    logEvent(res.ok ? 'info' : 'warn', 'ai', audit)
    // 同时上送宿主：日志页重启后仍可查（真机排障靠这个，不能只在内存里）
    reportClientLog(res.ok ? 'info' : 'warn', audit, 'ai')
  } catch {
    /* 审计失败不影响动作 */
  }
  return {
    ok: res.ok,
    detail: res.detail,
    verified,
    evidence: evidence || undefined,
    data: res.data,
  }
}

/** 读播放器状态：验证动作是否真的生效（只读，不依赖播放器组件内部方法）。 */
export function readPlayerDebug(): {
  readyState?: number
  currentTime?: number
  paused?: boolean
  lastError?: string | null
} | null {
  try {
    const w = window as unknown as {
      __playerDebug?: (() => Record<string, unknown>) | Record<string, unknown>
    }
    const d = w.__playerDebug
    if (!d) return null
    const v = typeof d === 'function' ? (d() as Record<string, unknown>) : d
    return {
      readyState: Number(v?.readyState || 0),
      currentTime: Number(v?.currentTime || 0),
      paused: Boolean(v?.paused),
      lastError: (v?.lastError as string) || null,
    }
  } catch {
    return null
  }
}

/** 轮询等待播放器真的起播（最多 ms 毫秒）。 */
export async function waitPlaying(ms = 6000): Promise<{ ok: boolean; evidence: string }> {
  const deadline = Date.now() + ms
  let last: { readyState: number; currentTime: number; lastError: string | null } | null = null
  while (Date.now() < deadline) {
    const d = readPlayerDebug()
    if (d) {
      last = { readyState: d.readyState || 0, currentTime: d.currentTime || 0, lastError: d.lastError || null }
      if ((d.readyState || 0) >= 3 && (d.currentTime || 0) > 0) {
        const t = Number(d.currentTime || 0)
        return { ok: true, evidence: `readyState=${d.readyState} t=${t.toFixed(1)}s` }
      }
    }
    await new Promise((r) => setTimeout(r, 300))
  }
  return {
    ok: false,
    evidence: last
      ? `readyState=${last.readyState} t=${last.currentTime.toFixed(1)}s${last.lastError ? ` err=${last.lastError}` : ''}`
      : '播放器未挂载（可能仍在错误页或已切走）',
  }
}

/** 测试用：清空注册表。 */
export function __resetActionsForTest(): void {
  REGISTRY.clear()
  PENDING_CONFIRMS.clear()
}
