import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { __resetPrefsCache } from '../src/stores/prefs'

/**
 * HLS 慢网首片看门狗运行时回归（2027-01-01 群反馈 #14）。
 *
 * 反馈现象：红果某集在电视/手机上 12 秒没分片就报 PLAY_HLS_NO_FRAGMENT，
 * 但 hls.js 自己还在等分片（TTFB 15s）/重试。修复要点：
 *   ① HLS 建立后撤掉原生 20s startupTimer，不让它抢在 hls.js 清单超时前误报；
 *   ② HLS 假死下限 30s，且清单/档位/分片任一活动事件都续期；
 *   ③ 首片加载成功但尚未出画时挂 20s 出画宽限，不让看门狗空转。
 *
 * 这里用 mock hls.js + 假时钟真实走一遍 VideoPlayer 的接线。
 */
const hlsState = vi.hoisted(() => ({
  instances: [] as any[],
}))

vi.mock('hls.js', () => {
  class MockHls {
    static Events = new Proxy({}, { get: (_t, key) => String(key) })
    static isSupported = () => true
    handlers = new Map<string, Set<(...args: any[]) => void>>()
    levels = [{ height: 720, bitrate: 1_000_000 }]
    currentLevel = 0
    loadLevel = 0
    url = ''
    destroyed = false
    constructor(public config: Record<string, unknown>) {
      hlsState.instances.push(this)
    }
    on(event: string, cb: (...args: any[]) => void) {
      let set = this.handlers.get(event)
      if (!set) {
        set = new Set()
        this.handlers.set(event, set)
      }
      set.add(cb)
    }
    emit(event: string, data: any = {}) {
      for (const cb of [...(this.handlers.get(event) || [])]) cb(event, data)
    }
    loadSource(url: string) {
      this.url = url
      this.emit('MANIFEST_LOADING')
    }
    attachMedia() {}
    recoverMediaError() {}
    destroy() {
      this.destroyed = true
      this.handlers.clear()
    }
  }
  return { default: MockHls }
})

import VideoPlayer from '../src/components/player/VideoPlayer.vue'

function fakeMedia(wrapper: ReturnType<typeof mount>) {
  const v = wrapper.find('video').element as HTMLVideoElement
  let rs = 0
  Object.defineProperty(v, 'duration', { value: 2400, configurable: true })
  Object.defineProperty(v, 'paused', { value: true, configurable: true, writable: true })
  Object.defineProperty(v, 'seeking', { value: false, configurable: true, writable: true })
  Object.defineProperty(v, 'readyState', { get: () => rs, configurable: true })
  Object.defineProperty(v, 'buffered', {
    value: { length: 0, start: () => 0, end: () => 0 },
    configurable: true,
  })
  v.load = () => {}
  v.play = () => Promise.resolve()
  return {
    v,
    setReadyState(n: number) {
      rs = n
    },
  }
}

async function mountHls(props: Record<string, unknown> = {}) {
  hlsState.instances.length = 0
  const w = mount(VideoPlayer, {
    props: { src: 'http://example.test/slow.m3u8', ...props },
    attachTo: document.body,
  })
  const media = fakeMedia(w)
  for (let i = 0; i < 30 && hlsState.instances.length === 0; i++) {
    await Promise.resolve()
    await vi.advanceTimersByTimeAsync(0)
  }
  const h = hlsState.instances[hlsState.instances.length - 1]
  expect(h, 'hls.js 实例未创建').toBeTruthy()
  return { w, h, ...media }
}

function emittedFailure(w: ReturnType<typeof mount>) {
  const evs = (w.emitted('error') || []) as any[]
  return evs.length ? evs[evs.length - 1][0] : null
}

beforeEach(() => {
  __resetPrefsCache()
  localStorage.clear()
  document.documentElement.removeAttribute('data-tv')
  ;(window as any).__meowTvKeyOwner = false
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
  })
  vi.spyOn(performance, 'now').mockImplementation(() => Date.now())
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.clearAllTimers()
  document.body.innerHTML = ''
})

describe('HLS 慢网首片：看门狗不抢跑、不死等', () => {
  it('清单/档位还没回来时，21 秒不报错；连续 30 秒无活动才报 PLAY_HLS_NO_FRAGMENT', async () => {
    const { w, v } = await mountHls()
    // 原生 startupTimer 的 20s 不能误杀 HLS
    await vi.advanceTimersByTimeAsync(21_000)
    expect(emittedFailure(w)).toBeNull()
    await vi.advanceTimersByTimeAsync(10_000)
    const payload = emittedFailure(w)
    expect(payload?.failure?.code).toBe('PLAY_HLS_NO_FRAGMENT')
    expect(payload?.failure?.retryable).toBe(true)
    expect(String(payload?.failure?.userMessage || '')).toContain('30 秒')
    // 播放器尚未出画
    expect(v.currentTime).toBe(0)
    w.unmount()
  }, 20_000)

  it('清单/档位/分片加载/字节进度事件会续期，累计超过 45 秒仍不误报', async () => {
    const { w, h } = await mountHls()
    // t=20s 清单解析；t=40s 档位清单加载；t=55s 首片开始加载（每段都慢但活着）
    await vi.advanceTimersByTimeAsync(20_000)
    expect(emittedFailure(w)).toBeNull()
    h.emit('MANIFEST_PARSED', { levels: h.levels, audioTracks: [] })
    await vi.advanceTimersByTimeAsync(20_000)
    expect(emittedFailure(w)).toBeNull()
    h.emit('LEVEL_LOADED', { details: { live: false }, level: 0 })
    await vi.advanceTimersByTimeAsync(15_000)
    expect(emittedFailure(w)).toBeNull()
    h.emit('FRAG_LOADING', { frag: { sn: 1 } })
    await vi.advanceTimersByTimeAsync(10_000)
    expect(emittedFailure(w)).toBeNull()
    // 距离首次加载已经 65 秒，但每一步都有活动 → 仍未判死
    h.emit('LEVEL_LOADING', { level: 0 })
    await vi.advanceTimersByTimeAsync(10_000)
    expect(emittedFailure(w)).toBeNull()
    w.unmount()
  }, 20_000)

  it('首个分片加载成功后挂 20s 出画宽限，不在 30s 假死窗口空转', async () => {
    const { w, h, v } = await mountHls()
    await vi.advanceTimersByTimeAsync(5_000)
    h.emit('MANIFEST_PARSED', { levels: h.levels, audioTracks: [] })
    h.emit('FRAG_LOADING', { frag: { sn: 1 } })
    await vi.advanceTimersByTimeAsync(5_000)
    h.emit('FRAG_LOADED', {
      frag: { sn: 1, duration: 6, stats: { loaded: 1000, loading: { start: 0, end: 500 } } },
    })
    // 分片到了但还没出画：20s 内不报错
    await vi.advanceTimersByTimeAsync(19_000)
    expect(emittedFailure(w)).toBeNull()
    // 超过宽限仍未起播 → 由 startup watchdog 给出结论（不是无限空转）
    await vi.advanceTimersByTimeAsync(2_000)
    const payload = emittedFailure(w)
    expect(payload).toBeTruthy()
    expect(payload?.failure?.code).toBe('PLAY_STARTUP_TIMEOUT')
    expect(v.currentTime).toBe(0)
    w.unmount()
  }, 20_000)

  it('一直有进度事件也不能无限续命：90s 总硬上限到了仍要判死交还换线', async () => {
    const { w, h } = await mountHls()
    for (let elapsed = 10; elapsed <= 80; elapsed += 10) {
      // 用 hls.js 1.7 真实存在的 LEVEL_LOADING 当活动心跳（没有 FRAG_LOAD_PROGRESS 事件）
      h.emit('LEVEL_LOADING', { level: 0 })
      await vi.advanceTimersByTimeAsync(10_000)
      expect(emittedFailure(w), `t=${elapsed}s 不应提前判死`).toBeNull()
    }
    // 80s 后已推进到 90s 附近，再等 11s 必须触发
    await vi.advanceTimersByTimeAsync(11_000)
    const payload = emittedFailure(w)
    expect(payload?.failure?.code).toBe('PLAY_HLS_NO_FRAGMENT')
    w.unmount()
  }, 20_000)

  it('首片后正常起播（currentTime 推进）→ 两个看门狗都不再报错', async () => {
    const { w, h, v, setReadyState } = await mountHls()
    await vi.advanceTimersByTimeAsync(5_000)
    h.emit('MANIFEST_PARSED', { levels: h.levels, audioTracks: [] })
    h.emit('FRAG_LOADED', {
      frag: { sn: 1, duration: 6, stats: { loaded: 1000, loading: { start: 0, end: 500 } } },
    })
    setReadyState(3)
    Object.defineProperty(v, 'currentTime', { value: 1.2, configurable: true, writable: true })
    await vi.advanceTimersByTimeAsync(40_000)
    expect(emittedFailure(w)).toBeNull()
    w.unmount()
  }, 20_000)

  it('非致命且无 HTTP 码的 HLS 抖动不覆盖 PLAY_HLS_NO_FRAGMENT，只进技术详情', async () => {
    const { w, h } = await mountHls()
    h.emit('ERROR', { details: 'fragLoadTimeOut', fatal: false, type: 'NETWORK_ERROR' })
    await vi.advanceTimersByTimeAsync(30_000)
    const payload = emittedFailure(w)
    expect(payload?.failure?.code).toBe('PLAY_HLS_NO_FRAGMENT')
    expect(String(payload?.failure?.userMessage)).toContain('没有加载出可播分片')
    expect(String(payload?.failure?.detail)).toContain('no fragment loaded within 30s stall watchdog')
    expect(String(payload?.failure?.detail)).toContain('fragLoadTimeOut')
    w.unmount()
  }, 20_000)

  it('最近一次非致命 403 证据保留在 httpStatus/detail，但主错误码仍是 PLAY_HLS_NO_FRAGMENT', async () => {
    const { w, h } = await mountHls()
    h.emit('ERROR', {
      details: 'manifestLoadError',
      fatal: false,
      type: 'NETWORK_ERROR',
      response: { code: 403 },
    })
    await vi.advanceTimersByTimeAsync(30_000)
    const payload = emittedFailure(w)
    expect(payload?.failure?.code).toBe('PLAY_HLS_NO_FRAGMENT')
    expect(payload?.failure?.httpStatus).toBe(403)
    expect(String(payload?.failure?.detail)).toContain('manifestLoadError (403)')
    w.unmount()
  }, 20_000)

  it('首帧宽限超时同样固定 PLAY_STARTUP_TIMEOUT，最近非致命错误只进技术详情', async () => {
    const { w, h } = await mountHls()
    await vi.advanceTimersByTimeAsync(5_000)
    h.emit('MANIFEST_PARSED', { levels: h.levels, audioTracks: [] })
    h.emit('ERROR', { details: 'levelLoadTimeOut', fatal: false, type: 'NETWORK_ERROR' })
    h.emit('FRAG_LOADED', {
      frag: { sn: 1, duration: 6, stats: { loaded: 1000, loading: { start: 0, end: 500 } } },
    })
    await vi.advanceTimersByTimeAsync(21_000)
    const payload = emittedFailure(w)
    expect(payload?.failure?.code).toBe('PLAY_STARTUP_TIMEOUT')
    expect(String(payload?.failure?.detail)).toContain('startup watchdog timeout')
    expect(String(payload?.failure?.detail)).toContain('levelLoadTimeOut')
    w.unmount()
  }, 20_000)
})
