import type { LiveEpgChannel, LiveEpgProgram, LiveEpgResult } from './index'
import { normChannelName } from './liveMerge'

/** 从所有已加载的 EPG 中找当前频道的节目单（优先 tvg-id，再用归一化台名）。 */
export function findEpgChannel(
  maps: Array<Record<string, LiveEpgChannel> | undefined>,
  epgId?: string,
  name?: string,
): LiveEpgChannel | null {
  const id = String(epgId || '').trim()
  if (id) {
    for (const map of maps) {
      if (map && map[id]) return map[id]
    }
  }
  const key = normChannelName(name || '')
  if (!key) return null
  for (const map of maps) {
    if (!map) continue
    for (const ch of Object.values(map)) {
      if (ch.id && normChannelName(ch.id) === key) return ch
      if ((ch.names || []).some((n) => normChannelName(n) === key)) return ch
    }
  }
  return null
}

/** 某一时刻正在播的节目（start <= at < stop）。 */
export function programAt(ch: LiveEpgChannel | null | undefined, at: number): LiveEpgProgram | null {
  if (!ch?.programs?.length) return null
  for (const p of ch.programs) {
    if (p.start > 0 && p.stop > p.start && p.start <= at && at < p.stop) return p
  }
  return null
}

/** 下一档节目（start > at 的最早一条）。 */
export function nextProgram(ch: LiveEpgChannel | null | undefined, at: number): LiveEpgProgram | null {
  if (!ch?.programs?.length) return null
  let best: LiveEpgProgram | null = null
  for (const p of ch.programs) {
    if (p.start > at && (!best || p.start < best.start)) best = p
  }
  return best
}

export function programClock(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return ''
  const d = new Date(ms)
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  return `${hh}:${mm}`
}

/** 当前/下一节目的一行摘要（台名下面那行）。 */
export function epgNowText(
  maps: Array<Record<string, LiveEpgChannel> | undefined>,
  epgId: string | undefined,
  name: string | undefined,
  at: number,
): string {
  const ch = findEpgChannel(maps, epgId, name)
  if (!ch) return ''
  const now = programAt(ch, at)
  const next = nextProgram(ch, at)
  const parts: string[] = []
  if (now) parts.push(`${programClock(now.start)} ${now.title}`)
  if (next) parts.push(`下一档 ${programClock(next.start)} ${next.title}`)
  return parts.join(' · ')
}

export function hasEpgData(result: LiveEpgResult | undefined | null): boolean {
  return !!result?.ok && !!result.channels && Object.keys(result.channels).length > 0
}

function formatLocal(ms: number, pattern: string): string {
  const d = new Date(ms)
  const pad = (n: number) => String(n).padStart(2, '0')
  const map: Record<string, string> = {
    yyyy: String(d.getFullYear()),
    yy: String(d.getFullYear()).slice(-2),
    MM: pad(d.getMonth() + 1),
    dd: pad(d.getDate()),
    HH: pad(d.getHours()),
    mm: pad(d.getMinutes()),
    ss: pad(d.getSeconds()),
  }
  return String(pattern || '').replace(/yyyy|yy|MM|dd|HH|mm|ss/g, (t) => map[t] || t)
}

/**
 * 按 M3U 的 `catchup-source` 模板生成回看地址。
 *
 * 支持常见写法：`${(b)yyyyMMddHHmmss}`、`${(e)yyyyMMddHHmmss}`，
 * 以及 `${start}` / `${end}`（Unix 秒）。模板没有可用占位符时返回空串，
 * 避免把用户点回看直接跳回直播地址。
 */
export function buildCatchupUrl(template: string | undefined, start: number, stop: number): string {
  let tpl = String(template || '').trim()
  if (!tpl || !Number.isFinite(start) || !Number.isFinite(stop) || start <= 0 || stop <= start) return ''
  let used = false
  tpl = tpl.replace(/\$\{\(b\)([^}]+)\}/g, (_m, p) => {
    used = true
    return formatLocal(start, p)
  })
  tpl = tpl.replace(/\$\{\(e\)([^}]+)\}/g, (_m, p) => {
    used = true
    return formatLocal(stop, p)
  })
  if (/\$\{start\}/.test(tpl)) {
    used = true
    tpl = tpl.replace(/\$\{start\}/g, String(Math.floor(start / 1000)))
  }
  if (/\$\{end\}/.test(tpl)) {
    used = true
    tpl = tpl.replace(/\$\{end\}/g, String(Math.floor(stop / 1000)))
  }
  if (!used || !/^https?:\/\//i.test(tpl)) return ''
  return tpl
}