import { beforeEach, describe, expect, it } from 'vitest'
import {
  MAX_SNAPSHOTS,
  clearWatchSnapshots,
  deleteWatchSnapshot,
  getWatchSnapshot,
  saveWatchSnapshot,
  snapshotMatchesEpisode,
} from '../src/stores/watchSnapshot'

const IMG = 'data:image/jpeg;base64,AAAA'

describe('watchSnapshot 本地存储', () => {
  beforeEach(() => {
    localStorage.clear()
  })

  it('按 site + vod_id 保存并读回快照及集名', () => {
    expect(saveWatchSnapshot('A', '1', IMG, '第3集')).toBe(true)
    const got = getWatchSnapshot('A', '1')
    expect(got?.image).toBe(IMG)
    expect(got?.ep).toBe('第3集')
    expect(got?.at).toBeGreaterThan(0)
    expect(getWatchSnapshot('B', '1')).toBeNull()
  })

  it('拒绝非法/过大的 dataURL，不污染已有存储', () => {
    expect(saveWatchSnapshot('A', '1', 'http://x/cover.jpg')).toBe(false)
    expect(saveWatchSnapshot('A', '1', 'data:text/plain;base64,AAAA')).toBe(false)
    expect(saveWatchSnapshot('A', '1', 'data:image/jpeg;base64,' + 'x'.repeat(200_000))).toBe(false)
    expect(getWatchSnapshot('A', '1')).toBeNull()
  })

  it('同一部片更新快照会覆盖旧画面', () => {
    saveWatchSnapshot('A', '1', IMG, '第1集')
    const next = 'data:image/jpeg;base64,BBBB'
    saveWatchSnapshot('A', '1', next, '第2集')
    expect(getWatchSnapshot('A', '1')?.image).toBe(next)
    expect(getWatchSnapshot('A', '1')?.ep).toBe('第2集')
  })

  it('删除单条和清空全部快照', () => {
    saveWatchSnapshot('A', '1', IMG)
    saveWatchSnapshot('A', '2', IMG)
    deleteWatchSnapshot('A', '1')
    expect(getWatchSnapshot('A', '1')).toBeNull()
    expect(getWatchSnapshot('A', '2')).not.toBeNull()
    clearWatchSnapshots()
    expect(getWatchSnapshot('A', '2')).toBeNull()
  })

  it('超过上限时只保留最新 N 张', () => {
    for (let i = 0; i < MAX_SNAPSHOTS + 5; i++) {
      saveWatchSnapshot('A', String(i), IMG, `第${i}集`)
    }
    const kept: number[] = []
    for (let i = 0; i < MAX_SNAPSHOTS + 5; i++) {
      if (getWatchSnapshot('A', String(i))) kept.push(i)
    }
    expect(kept).toHaveLength(MAX_SNAPSHOTS)
    expect(kept.includes(0)).toBe(false)
    expect(kept.includes(MAX_SNAPSHOTS + 4)).toBe(true)
  })

  it('集名不匹配时调用方应忽略快照，缺集名时兼容老数据', () => {
    expect(snapshotMatchesEpisode({ image: IMG, at: 1, ep: '第1集' }, '第1集')).toBe(true)
    expect(snapshotMatchesEpisode({ image: IMG, at: 1, ep: '第1集' }, '第2集')).toBe(false)
    expect(snapshotMatchesEpisode({ image: IMG, at: 1, ep: '第1集' }, '')).toBe(true)
    expect(snapshotMatchesEpisode({ image: IMG, at: 1 }, '第2集')).toBe(true)
    expect(snapshotMatchesEpisode(null, '第1集')).toBe(false)
  })
})