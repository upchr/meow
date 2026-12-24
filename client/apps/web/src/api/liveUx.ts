/** 直播列表纯函数：收藏、搜索筛选、数字键跳台。供 LiveView 使用并做单测。 */

export function parseFavorites(raw: string | null | undefined): string[] {
  if (!raw) return []
  try {
    const arr = JSON.parse(raw)
    if (!Array.isArray(arr)) return []
    return Array.from(new Set(arr.map((x) => String(x || '').trim()).filter(Boolean)))
  } catch {
    return []
  }
}

export function serializeFavorites(list: string[]): string[] {
  return Array.from(new Set(list.map((x) => String(x || '').trim()).filter(Boolean)))
}

export function toggleFavoriteList(list: string[], name: string): string[] {
  const key = String(name || '').trim()
  if (!key) return serializeFavorites(list)
  return list.includes(key)
    ? serializeFavorites(list.filter((x) => x !== key))
    : serializeFavorites([...list, key])
}

export interface GuideFilterOptions {
  query?: string
  favorites?: string[]
  onlyFavorites?: boolean
  hideBad?: boolean
  isBad?: (name: string) => boolean
  currentName?: string
  epgOf?: (name: string) => string
}

/** 搜索台名/当前节目 + 只看收藏 + 隐藏已知坏台（正在播的台永远不隐藏）。 */
export function filterGuideChannels<T extends { name: string }>(
  list: T[],
  opts: GuideFilterOptions = {},
): T[] {
  let out = list
  const onlyFav = !!opts.onlyFavorites
  if (onlyFav) {
    const fav = new Set(opts.favorites || [])
    out = out.filter((ch) => fav.has(ch.name))
  }
  if (opts.hideBad && opts.isBad) {
    const cur = opts.currentName || ''
    out = out.filter((ch) => ch.name === cur || !opts.isBad!(ch.name))
  }
  const q = String(opts.query || '').trim().toLowerCase()
  if (q) {
    out = out.filter((ch) => {
      if (ch.name.toLowerCase().includes(q)) return true
      const epg = opts.epgOf ? opts.epgOf(ch.name) : ''
      return epg.toLowerCase().includes(q)
    })
  }
  return out
}

/**
 * 遥控器数字键缓存 → 频道下标（-1 不在范围）。
 * 允许输入 1..total；用户多按/超出时返回 -1，不误跳。
 */
export function channelNumberTarget(buffer: string, total: number): number {
  const digits = String(buffer || '').replace(/[^0-9]/g, '')
  if (!digits || total <= 0) return -1
  const n = Number(digits)
  if (!Number.isFinite(n) || n < 1 || n > total) return -1
  return n - 1
}