/**
 * 给弹幕后端请求地址追加当前剧集作用域（dmScope）。
 *
 * <p>内置 danmu_api 重启后 episodeId 会从 10001 重新分配，单按直取 URL 做
 * 缓存键/IndexedDB 键会把不同剧同号的那一集当成同一集。作用域由播放器按
 * 站点/条目/集号生成，只追加到自家弹幕接口，外部地址原样返回。
 */
export function appendDanmakuScope(url: string, scope: string): string {
  if (!url) return url
  const s = String(scope || '').trim()
  if (!s) return url
  if (!/\/api\/(?:proxy|bili)\/danmaku(?:\?|$)/.test(url)) return url
  // 已带作用域：保留最初写入的那一集（重试/后台补全拿到的旧 url 不会被新集改写）
  if (/[?&]dmScope=/.test(url)) return url
  return `${url}${url.includes('?') ? '&' : '?'}dmScope=${encodeURIComponent(s)}`
}
