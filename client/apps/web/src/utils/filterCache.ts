import type { FilterGroup } from '@/api/types'

/**
 * 首页/分类页 `/home` 返回的 filters 是「分类 id → 筛选组数组」。
 *
 * <p>源站偶尔会漏字段、把 key 写成数字，或塞进不完整的组；首页快照还会
 * 遇到旧版本没有 allFilters 的缓存。这里统一收敛成可安全渲染的结构：
 * 只保留有 key/name 且至少有一个选项的筛选组，并把分类 key 转成字符串。
 */
export function normalizeFilterMap(raw: unknown): Record<string, FilterGroup[]> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out: Record<string, FilterGroup[]> = {}
  for (const [tid, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!tid || !Array.isArray(value)) continue
    const groups: FilterGroup[] = []
    for (const item of value) {
      if (!item || typeof item !== 'object') continue
      const g = item as Partial<FilterGroup>
      if (typeof g.key !== 'string' || !g.key || typeof g.name !== 'string' || !g.name) continue
      if (!Array.isArray(g.value)) continue
      const opts: FilterGroup['value'] = []
      for (const opt of g.value) {
        if (!opt || typeof opt !== 'object') continue
        const o = opt as { n?: unknown; v?: unknown }
        if (o.n === undefined || o.v === undefined) continue
        opts.push({ n: String(o.n), v: String(o.v) })
      }
      if (opts.length) groups.push({ key: g.key, name: g.name, value: opts })
    }
    if (groups.length) out[String(tid)] = groups
  }
  return out
}