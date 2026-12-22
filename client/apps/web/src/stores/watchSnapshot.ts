/**
 * 「继续观看」画面快照。
 *
 * <p>为什么不直接改 HistoryItem 一起塞进 `meow.history.list`：
 * localStorage 里历史是整份 JSON 读写，播放中每 5 秒落一次 `saveProgress`；
 * 把 10KB 级 dataURL 混进历史数组会让每次心跳都序列化一份不断增大的 JSON。
 * 这里按 `site|vod_id` 单独存一个短键，只读当前这一条，不拖慢历史主链路。
 *
 * <p>为什么用 localStorage 而不是 IndexedDB：pagehide / 切后台时没有时间等
 * 异步事务，同步写入才能在退出瞬间把最后画面留下；单张压到 320×180 JPEG
 * 后通常 6~20KB，只保留最近 32 张，配额压力远小于弹幕 XML。
 */

export interface WatchSnapshot {
  image: string
  at: number
  /** 截图时所在集名；与续播集名不一致时由调用方忽略，避免旧集画面套到新集 */
  ep?: string
}

const PREFIX = 'meow.watch.snapshot.'
/** 最多保留的张数：历史条数默认 150，但真正会展示快照的只是最近续播，32 张足够 */
export const MAX_SNAPSHOTS = 32
/** dataURL 字符数上限；超过即视为异常帧（或编码失败），不写坏存储 */
export const MAX_SNAPSHOT_CHARS = 180_000

/** 同一毫秒内连续写入也保持严格递增，避免裁剪时把刚写的当旧数据淘汰 */
let lastSavedAt = 0

function nextStamp(): number {
  lastSavedAt = Math.max(Date.now(), lastSavedAt + 1)
  return lastSavedAt
}

function snapshotKey(site: string, vodId: string): string {
  return `${PREFIX}${encodeURIComponent(`${site}|${vodId}`)}`
}

function validImage(image: unknown): image is string {
  return (
    typeof image === 'string' &&
    image.startsWith('data:image/') &&
    image.length <= MAX_SNAPSHOT_CHARS
  )
}

/** 快照是否属于当前这集；任一方缺集名时不据此否定（兼容老数据） */
export function snapshotMatchesEpisode(snapshot: WatchSnapshot | null | undefined, ep?: string): boolean {
  if (!snapshot) return false
  if (!snapshot.ep || !ep) return true
  return snapshot.ep === ep
}

export function getWatchSnapshot(site: string, vodId: string): WatchSnapshot | null {
  if (!site || !vodId || typeof localStorage === 'undefined') return null
  try {
    const raw = localStorage.getItem(snapshotKey(site, vodId))
    if (!raw) return null
    const v = JSON.parse(raw) as Partial<WatchSnapshot>
    if (!v || !validImage(v.image)) return null
    return {
      image: v.image,
      at: typeof v.at === 'number' && v.at > 0 ? v.at : 0,
      ep: typeof v.ep === 'string' && v.ep ? v.ep : undefined,
    }
  } catch {
    return null
  }
}

function pruneSnapshots(max = MAX_SNAPSHOTS): void {
  if (typeof localStorage === 'undefined') return
  try {
    const rows: Array<{ key: string; at: number }> = []
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i)
      if (!key || !key.startsWith(PREFIX)) continue
      let at = 0
      try {
        const v = JSON.parse(localStorage.getItem(key) || 'null') as Partial<WatchSnapshot> | null
        at = v && typeof v.at === 'number' ? v.at : 0
        if (!v || !validImage(v.image)) {
          localStorage.removeItem(key)
          i--
          continue
        }
      } catch {
        localStorage.removeItem(key)
        i--
        continue
      }
      rows.push({ key, at })
    }
    if (rows.length <= max) return
    rows.sort((a, b) => b.at - a.at)
    for (const row of rows.slice(max)) localStorage.removeItem(row.key)
  } catch {
    /* 隐私模式 / 存储不可用：只是不清理，不影响读取 */
  }
}

/**
 * 保存一帧画面。超限/非法 dataURL/存储不可用都静默返回 false，
 * 播放链路不能因为快照存不下而报错。
 */
export function saveWatchSnapshot(
  site: string,
  vodId: string,
  image: string,
  ep?: string,
): boolean {
  if (!site || !vodId || !validImage(image) || typeof localStorage === 'undefined') return false
  const key = snapshotKey(site, vodId)
  const payload = JSON.stringify({
    image,
    at: nextStamp(),
    ep: ep || undefined,
  })
  try {
    localStorage.setItem(key, payload)
  } catch {
    // 配额不够时先丢一半旧快照再试一次；仍失败就放弃，不阻塞退出/暂停
    pruneSnapshots(Math.max(1, Math.floor(MAX_SNAPSHOTS / 2)))
    try {
      localStorage.setItem(key, payload)
    } catch {
      return false
    }
  }
  pruneSnapshots()
  return true
}

export function deleteWatchSnapshot(site: string, vodId: string): void {
  if (!site || !vodId || typeof localStorage === 'undefined') return
  try {
    localStorage.removeItem(snapshotKey(site, vodId))
  } catch {
    /* ignore */
  }
}

export function clearWatchSnapshots(): void {
  if (typeof localStorage === 'undefined') return
  try {
    const keys: string[] = []
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i)
      if (key && key.startsWith(PREFIX)) keys.push(key)
    }
    for (const key of keys) localStorage.removeItem(key)
  } catch {
    /* ignore */
  }
}

/**
 * 从 `<video>` 当前帧截一张 16:9 的 JPEG dataURL。
 *
 * <p>只做保守操作：drawImage + toDataURL 包在 try/catch，跨域污染画布
 * （SecurityError）、iOS 原生播放（画面不在 `<video>` 里）、首帧未解码
 * 等情况都返回 null，由上层回退到海报。不会因为快照失败影响播放。
 */
export function captureVideoFrame(
  video: HTMLVideoElement | null | undefined,
  maxWidth = 320,
): string | null {
  if (!video || video.readyState < 2 || !video.videoWidth || !video.videoHeight) return null
  try {
    const sw0 = video.videoWidth
    const sh0 = video.videoHeight
    const targetRatio = 16 / 9
    let sx = 0
    let sy = 0
    let sw = sw0
    let sh = sh0
    // 居中裁成 16:9，和首页横幅 / 历史横图卡片比例一致
    if (sw0 / sh0 > targetRatio) {
      sw = sh0 * targetRatio
      sx = (sw0 - sw) / 2
    } else {
      sh = sw0 / targetRatio
      sy = (sh0 - sh) / 2
    }
    const w = Math.max(160, Math.min(maxWidth, Math.round(sw0)))
    const h = Math.max(90, Math.round(w / targetRatio))
    const canvas = document.createElement('canvas')
    canvas.width = w
    canvas.height = h
    const ctx = canvas.getContext('2d')
    if (!ctx) return null
    ctx.drawImage(video, sx, sy, sw, sh, 0, 0, w, h)
    let url = canvas.toDataURL('image/jpeg', 0.62)
    if (url.length > MAX_SNAPSHOT_CHARS) url = canvas.toDataURL('image/jpeg', 0.45)
    if (!validImage(url)) return null
    return url
  } catch {
    return null
  }
}