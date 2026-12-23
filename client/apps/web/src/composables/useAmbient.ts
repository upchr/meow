import { computed, onBeforeUnmount, ref, watch, type ComputedRef } from 'vue'
import { proxyImage } from '@/api'

type PicSource = () => string | undefined | null

/**
 * 详情类页面的「海报氛围色」是否可用：
 * - 老内核：不启用（重模糊/取色开销大，降级为纯色页面）
 * - TV：横屏启用（沉浸式详情首屏），竖屏 TV 手机沿用 Web 规则不启用
 * - PC / Web / 移动端：启用
 */
export function ambientAllowed(): boolean {
  if (typeof document === 'undefined') return false
  const d = document.documentElement.dataset
  if (d.legacyCss === '1') return false
  if (d.tv === '1') {
    try {
      return typeof window.matchMedia === 'function' && window.matchMedia('(orientation: landscape)').matches
    } catch {
      return false
    }
  }
  return true
}

/**
 * 详情页的「海报氛围色」（A5a/A5b，2026-11-18；2026-12-02 从 DetailView
 * 抽成共用，片库影片层同用 —— 对齐点播详情的观感）。
 *
 * 做法：把海报缩到 16×16 取平均色，铺一层低透明度径向渐变在内容后面。
 * 为什么不让它压过文字：alpha 固定在 .34 并向下淡出，文字仍在底色上。
 *
 * ★ 必须走 proxyImage 的**同一个 URL** 并设 crossOrigin：
 *   源站图片没有 CORS 头，直连会让 canvas 被污染，getImageData 抛
 *   SecurityError；后端代理对 tauri.localhost 放行并下发 ACAO。
 * ★ TV / 老内核返回 null（调用方不渲染氛围层）。
 * ★ 任一环节失败都静默 —— 氛围色只是装饰，不能影响页面可用性。
 *
 * @param pic 返回当前海报 URL 的 getter（响应式；变化会重采样）
 */
export function useAmbient(pic: PicSource): ComputedRef<{ background: string } | null> {
  const ambientRgb = ref<[number, number, number] | null>(null)

  async function sample(url: string) {
    if (!ambientAllowed()) return
    const key = `meow.ambient:${url}`
    try {
      const cached = localStorage.getItem(key)
      if (cached) {
        const rgb = JSON.parse(cached)
        if (Array.isArray(rgb) && rgb.length === 3) {
          ambientRgb.value = rgb as [number, number, number]
          return
        }
      }
    } catch {
      /* localStorage 不可用时继续采样 */
    }
    try {
      const img = new Image()
      img.crossOrigin = 'anonymous'
      await new Promise<void>((resolve, reject) => {
        img.onload = () => resolve()
        img.onerror = () => reject(new Error('poster load failed'))
        img.src = proxyImage(url)
      })
      const canvas = document.createElement('canvas')
      canvas.width = 16
      canvas.height = 16
      const ctx = canvas.getContext('2d', { willReadFrequently: true })
      if (!ctx) return
      ctx.drawImage(img, 0, 0, 16, 16)
      const data = ctx.getImageData(0, 0, 16, 16).data
      let r = 0
      let g = 0
      let b = 0
      let n = 0
      for (let i = 0; i < data.length; i += 4) {
        if (data[i + 3] < 128) continue
        r += data[i]
        g += data[i + 1]
        b += data[i + 2]
        n++
      }
      if (!n) return
      const rgb: [number, number, number] = [Math.round(r / n), Math.round(g / n), Math.round(b / n)]
      ambientRgb.value = rgb
      try {
        localStorage.setItem(key, JSON.stringify(rgb))
      } catch {
        /* 配额满不影响显示 */
      }
    } catch {
      /* 采样失败：不显示氛围层 */
    }
  }

  watch(
    pic,
    (p) => {
      ambientRgb.value = null
      if (p) void sample(p)
    },
    { immediate: true },
  )

  // 组件卸载后 watch 不再触发；ref 随组件作用域回收，无需额外清理
  onBeforeUnmount(() => {
    ambientRgb.value = null
  })

  return computed(() => {
    const c = ambientRgb.value
    if (!c) return null
    return {
      background: `radial-gradient(120% 90% at 50% 0%, rgba(${c[0]},${c[1]},${c[2]},0.34), rgba(0,0,0,0) 72%)`,
    }
  })
}
