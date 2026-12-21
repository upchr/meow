import { ref } from 'vue'

export type ToastKind = 'ok' | 'error'

export interface ToastState {
  id: number
  text: string
  kind: ToastKind
}

/**
 * 全局轻提示（底部居中）。
 *
 * 设置页的「已保存」等短暂反馈统一走这里：同一时刻只显示一条，新提示会重置计时；
 * 不占布局、不依赖具体分区，滚动或输入框失焦后都能在视线下方看到。
 */
export const activeToast = ref<ToastState | null>(null)

let timer: ReturnType<typeof setTimeout> | undefined
let seq = 0

export function showToast(
  text: string,
  opts: { duration?: number; kind?: ToastKind } = {},
): void {
  const msg = String(text || '').trim()
  if (!msg) return
  activeToast.value = { id: ++seq, text: msg, kind: opts.kind ?? 'ok' }
  if (timer !== undefined) clearTimeout(timer)
  const duration = Math.max(300, opts.duration ?? 2000)
  timer = setTimeout(() => {
    activeToast.value = null
    timer = undefined
  }, duration)
}

export function clearToast(): void {
  if (timer !== undefined) {
    clearTimeout(timer)
    timer = undefined
  }
  activeToast.value = null
}