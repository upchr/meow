/**
 * 片库分类（每个库区块）展开态持久化。
 *
 * 默认全部收缩：只保存「已展开」的 id 列表，新增片库天然是收起的；
 * 存储不可用（隐私模式 / 配额满）时退化为内存态，不影响本次展开。
 */
export const LIBRARY_EXPANDED_KEY = 'meow.library.expanded.v1'

function safeStorage(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage
  } catch {
    return null
  }
}

export function loadExpandedTops(storage: Storage | null = safeStorage()): Record<string, boolean> {
  const out: Record<string, boolean> = {}
  if (!storage) return out
  try {
    const raw = storage.getItem(LIBRARY_EXPANDED_KEY)
    const ids = raw ? (JSON.parse(raw) as unknown) : []
    if (Array.isArray(ids)) {
      for (const id of ids) if (typeof id === 'string' && id) out[id] = true
    }
  } catch {
    /* 坏数据按全部收缩 */
  }
  return out
}

export function toggleExpandedTop(
  current: Record<string, boolean>,
  id: string,
  storage: Storage | null = safeStorage(),
): Record<string, boolean> {
  const next: Record<string, boolean> = { ...current }
  if (next[id]) delete next[id]
  else next[id] = true
  try {
    storage?.setItem(LIBRARY_EXPANDED_KEY, JSON.stringify(Object.keys(next)))
  } catch {
    /* 写失败只影响记忆，不影响展开 */
  }
  return next
}