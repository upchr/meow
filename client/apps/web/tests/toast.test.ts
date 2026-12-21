import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { activeToast, clearToast, showToast } from '../src/stores/toast'

describe('全局底部 toast', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    clearToast()
  })
  afterEach(() => {
    clearToast()
    vi.useRealTimers()
  })

  it('默认显示「已保存」2 秒后自动消失', () => {
    showToast('已保存')
    expect(activeToast.value?.text).toBe('已保存')
    expect(activeToast.value?.kind).toBe('ok')
    vi.advanceTimersByTime(1999)
    expect(activeToast.value?.text).toBe('已保存')
    vi.advanceTimersByTime(1)
    expect(activeToast.value).toBeNull()
  })

  it('连续提示替换旧文案并重置计时', () => {
    showToast('已保存')
    vi.advanceTimersByTime(1500)
    showToast('已关闭代理')
    vi.advanceTimersByTime(1999)
    expect(activeToast.value?.text).toBe('已关闭代理')
    vi.advanceTimersByTime(1)
    expect(activeToast.value).toBeNull()
  })

  it('错误提示按指定 3 秒与错误样式显示', () => {
    showToast('保存失败：x', { duration: 3000, kind: 'error' })
    expect(activeToast.value?.kind).toBe('error')
    vi.advanceTimersByTime(2999)
    expect(activeToast.value?.text).toBe('保存失败：x')
    vi.advanceTimersByTime(1)
    expect(activeToast.value).toBeNull()
  })

  it('空文本忽略', () => {
    showToast('   ')
    expect(activeToast.value).toBeNull()
  })
})