const BILI_DISLIKE_KEY = 'meow.bili.disliked'

/** 读取本地「不感兴趣」隐藏列表（B 站视频 ID，如 BV1xx / av123）。 */
export function listBiliDisliked(): string[] {
  try {
    const raw = localStorage.getItem(BILI_DISLIKE_KEY)
    const arr = raw ? JSON.parse(raw) : []
    return Array.isArray(arr) ? arr.map(String).filter(Boolean).slice(0, 500) : []
  } catch {
    return []
  }
}

export function isBiliDisliked(id: string): boolean {
  return !!id && listBiliDisliked().includes(String(id))
}

export function markBiliDisliked(id: string): void {
  const key = String(id || '').trim()
  if (!key) return
  try {
    const list = listBiliDisliked()
    if (!list.includes(key)) list.unshift(key)
    localStorage.setItem(BILI_DISLIKE_KEY, JSON.stringify(list.slice(0, 500)))
  } catch {
    /* 隐私模式/配额满时忽略，仍可在当前页隐藏 */
  }
}

/** 复制文本到剪贴板：优先 Clipboard API，失败回退 textarea + execCommand（TV WebView 可用）。 */
export async function copyText(text: string): Promise<boolean> {
  const value = String(text || '')
  if (!value) return false
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(value)
      return true
    }
  } catch {
    /* fallthrough */
  }
  try {
    const ta = document.createElement('textarea')
    ta.value = value
    ta.setAttribute('readonly', '')
    ta.style.position = 'fixed'
    ta.style.left = '-9999px'
    document.body.appendChild(ta)
    ta.select()
    const ok = document.execCommand('copy')
    document.body.removeChild(ta)
    return ok
  } catch {
    return false
  }
}