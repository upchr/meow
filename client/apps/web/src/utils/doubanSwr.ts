/**
 * 豆瓣详情资料的本地 SWR 缓存（2027-01-01）。
 *
 * <p><b>为什么还要前端再缓存一层</b>：宿主 /api/douban/* 已经有内存短缓存，
 * 但宿主进程随 APK 冷启动重建，缓存清空；而豆瓣上游（frodo）首次解析同名片
 * 经常要 0.2~10 秒。演员 / 相关推荐 / 演员资料都是「公开且变化很慢」的数据，
 * 放进 localStorage 后，第二次打开 App 再进同一部片可以直接出内容，再静默刷新，
 * 不再先闪骨架/首字圈等 6 秒。
 *
 * <p><b>放在 DetailView 之外</b>：<script setup> 顶层状态每实例一份，路由返回
 * 会重建；独立模块 + localStorage 才能在 App 重启后继续命中。
 *
 * <p>只做「读旧值、写新值」，新鲜期由调用方判断（过期仍先展示旧值再后台刷新）。
 * 读写全部 try/catch：隐私模式/配额满时静默降级为无缓存，不影响详情页本身。
 */

const PREFIX = 'meow.douban.swr.v1:'
const MAX_ENTRIES = 48

export interface DoubanSwrEntry<T> {
  at: number
  data: T
}

function store(): Storage | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null
  } catch {
    return null
  }
}

export function readDoubanSwr<T>(key: string): DoubanSwrEntry<T> | null {
  const s = store()
  if (!s) return null
  try {
    const raw = s.getItem(PREFIX + key)
    if (!raw) return null
    const v = JSON.parse(raw) as DoubanSwrEntry<T> | null
    if (!v || typeof v !== 'object' || typeof v.at !== 'number' || !Number.isFinite(v.at)) return null
    if (v.data == null) return null
    return v
  } catch {
    return null
  }
}

function prune(s: Storage): void {
  const keys: Array<{ k: string; at: number }> = []
  try {
    for (let i = 0; i < s.length; i++) {
      const k = s.key(i)
      if (!k || !k.startsWith(PREFIX)) continue
      let at = 0
      try {
        const v = JSON.parse(s.getItem(k) || 'null') as DoubanSwrEntry<unknown> | null
        at = v && typeof v.at === 'number' ? v.at : 0
      } catch {
        at = 0
      }
      keys.push({ k, at })
    }
  } catch {
    return
  }
  if (keys.length <= MAX_ENTRIES) return
  keys.sort((a, b) => a.at - b.at)
  for (const item of keys.slice(0, keys.length - MAX_ENTRIES)) {
    try {
      s.removeItem(item.k)
    } catch {
      /* ignore */
    }
  }
}

export function writeDoubanSwr<T>(key: string, data: T): void {
  const s = store()
  if (!s) return
  try {
    s.setItem(PREFIX + key, JSON.stringify({ at: Date.now(), data }))
    prune(s)
  } catch {
    /* 配额满 / 隐私模式：不影响请求本身 */
  }
}
