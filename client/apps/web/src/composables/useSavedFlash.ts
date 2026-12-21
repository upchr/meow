import { getCurrentInstance, onBeforeUnmount, ref } from 'vue'
import { showToast } from '@/stores/toast'

/**
 * 设置页文本输入的短暂保存反馈。
 *
 * 统一约 2 秒的「已保存」/ 3 秒的失败提示，实际展示走全局底部居中 toast；
 * msg 仅保留给调用方/单测做本地状态兼容，不再在各分区内联渲染。
 */
export function useSavedFlash(defaultMs = 2000) {
  const msg = ref('')
  let timer: ReturnType<typeof setTimeout> | undefined

  function clear(): void {
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
    msg.value = ''
  }

  function show(text = '已保存', ms = defaultMs): void {
    msg.value = text
    if (timer !== undefined) clearTimeout(timer)
    timer = setTimeout(() => {
      msg.value = ''
      timer = undefined
    }, ms)
    showToast(text, {
      duration: ms,
      kind: /失败|错误/.test(text) ? 'error' : 'ok',
    })
  }

  if (getCurrentInstance()) onBeforeUnmount(clear)

  return { msg, show, clear }
}