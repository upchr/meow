/**
 * B 站画质/编码与设备解码能力的匹配。
 *
 * <p>B 站 DASH 同一清晰度可能只有 HEVC / AV1 流（尤其 4K/HDR/8K），
 * 直接把整条清晰度阶梯摆出来，用户点下去才黑屏/解码失败。这里集中做两件事：
 * 1) 按端侧 MSE 探测结果过滤当前设备解不了的清晰度；
 * 2) 给编码选项（自动/AVC/HEVC/AV1）提供同一份能力判断。
 *
 * 探测失败（Safari/单测/SSR）时不做过滤，保持旧行为，避免误伤。
 */
import type { WebCodecCaps } from './codecCaps'

export interface BiliQualityLike {
  name?: string
  url?: string
  codecs?: string[]
}

/** 把探测结果里的编码名归一成 B 站后端口径：h264 → avc。 */
export function biliSupportedCodecList(caps: WebCodecCaps): string[] {
  if (!caps.probed || !caps.video.length) return ['avc', 'hevc', 'av1']
  const out: string[] = []
  for (const c of caps.video) {
    const tag = c === 'h264' ? 'avc' : c
    if (!out.includes(tag)) out.push(tag)
  }
  return out
}

export function biliCodecSupported(codec: string, caps: WebCodecCaps): boolean {
  const want = String(codec || '').toLowerCase()
  if (!want || want === 'auto') return true
  if (!caps.probed || !caps.video.length) return true
  return biliSupportedCodecList(caps).includes(want)
}

/**
 * 过滤 B 站清晰度：只保留至少有一条流能在当前设备解码的档位。
 * 没有 codecs 元数据（旧后端/非 DASH）的档位保持原样。
 */
export function filterBiliQualities<T extends BiliQualityLike>(list: T[], caps: WebCodecCaps): T[] {
  if (!list.length) return list
  if (!caps.probed || !caps.video.length) return list
  const supported = new Set(biliSupportedCodecList(caps))
  return list.filter((q) => {
    if (!q || !q.url) return false
    const codecs = Array.isArray(q.codecs) ? q.codecs.filter(Boolean) : []
    if (!codecs.length) return true
    return codecs.some((c) => supported.has(String(c).toLowerCase()))
  })
}

/**
 * 播放失败时找下一档更低的清晰度：按清单当前 URL 定位，取其后第一个可用档位。
 * 找不到（已是最后一档/URL 不在清单里）返回 null。
 */
export function nextLowerBiliQuality<T extends BiliQualityLike>(list: T[], currentUrl: string): T | null {
  const idx = list.findIndex((q) => q.url === currentUrl)
  if (idx < 0 || idx + 1 >= list.length) return null
  return list[idx + 1] || null
}