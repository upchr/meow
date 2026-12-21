import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { meowLogs } from '../src/ai/tools'
import { refreshNativeLogs } from '../src/api/logs'

function serverRequest() {
  return {
    ok: true,
    status: 200,
    json: async () => ({
      ok: true,
      stats: { total: 1, errors: 0, warns: 0, capacity: 2000, lastId: 10, dropped: 0, file: '/tmp/backend.log' },
      items: [{ id: 10, at: Date.now() - 1000, level: 'info', tag: 'req', text: 'GET /api/health' }],
    }),
  }
}

describe('meow_logs 统一排查入口', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
    localStorage.clear()
    // 模拟 TV 壳：更新器/安装器/壳崩溃日志都在桥里
    ;(window as any).meowTv = {
      processLogs: () =>
        `${Date.now() - 500}|warn|update|更新线路不可达 #1：timeout\n` +
        `${Date.now() - 400}|info|installer|Python 运行时下载校验完成，调起系统安装器\n`,
      crashLog: () => 'java.lang.RuntimeException: shell crash',
    }
  })

  afterEach(() => {
    delete (window as any).meowTv
    vi.unstubAllGlobals()
  })

  it('默认合并后端日志与客户端/壳日志（含更新器/安装器/崩溃日志）', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => serverRequest()))
    const r = await meowLogs({ limit: 100 })
    expect(r.ok).toBe(true)
    const items = (r.data as any).items as Array<{ tag: string; text: string }>
    expect(items.some((i) => i.tag === 'req')).toBe(true)
    expect(items.some((i) => i.tag === 'process/update')).toBe(true)
    expect(items.some((i) => i.tag === 'process/installer')).toBe(true)
    expect(items.some((i) => i.tag === 'shell/crash')).toBe(true)
    expect(r.summary).toContain('来源 后端')
    expect(r.summary).toContain('客户端与壳')
  })

  it('source=ring 只看后端日志，不混入客户端/壳日志', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => serverRequest()))
    const r = await meowLogs({ source: 'ring' })
    expect(r.ok).toBe(true)
    const items = (r.data as any).items as Array<{ tag: string }>
    expect(items.every((i) => i.tag === 'req')).toBe(true)
  })

  it('后端不可达时默认仍返回客户端/壳日志，而不是整次失败', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline') }))
    const r = await meowLogs({ limit: 100 })
    expect(r.ok).toBe(true)
    const items = (r.data as any).items as Array<{ tag: string }>
    expect(items.some((i) => i.tag === 'shell/crash')).toBe(true)
    expect((r.data as any).backendError).toBeTruthy()
    expect(r.summary).toContain('后端日志不可用')
  })

  it('非桌面端刷新原生日志安全跳过', async () => {
    await expect(refreshNativeLogs()).resolves.toBeUndefined()
  })
})