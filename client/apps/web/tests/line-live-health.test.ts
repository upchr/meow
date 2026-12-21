import { beforeEach, describe, expect, it } from 'vitest'
import {
  clearLineHealth,
  getLineHealth,
  lineBudget,
  lineScore,
  noteLineFail,
  noteLineOk,
  sortLinesByHealth,
} from '../src/stores/lineHealth'
import {
  clearLiveHealth,
  clearLiveLineHealth,
  isLiveBad,
  isLiveLineBad,
  isLiveLineSuspect,
  liveHealthOf,
  liveLineKey,
  noteLiveFail,
  noteLiveLineFail,
  noteLiveLineOk,
  noteLiveOk,
  normLiveLineUrl,
  sortLiveByHealth,
  sortLiveLines,
} from '../src/stores/liveHealth'

describe('线路健康（#16）：失败记忆/短看门狗/排序', () => {
  beforeEach(() => {
    localStorage.clear()
    clearLineHealth()
  })

  it('未验证线路用默认看门狗（不误杀 4K 冷启动 10–14s）', () => {
    expect(lineBudget('s', 'A')).toEqual({ startup: 0, stall: 0 })
  })

  it('连续失败 2 次且从未成功 → 8s/10s 短预算（停播档 2026-12-05 提到 10s）', () => {
    noteLineFail('s', 'A')
    noteLineFail('s', 'A')
    expect(getLineHealth('s', 'A')?.fail).toBe(2)
    expect(lineBudget('s', 'A')).toEqual({ startup: 8_000, stall: 10_000 })
  })

  it('慢源类失败记半分：两次 stall 不触发"从未成功"短预算', () => {
    // 一条只是慢的线不该被记账毒性打成死链（2026-12-05）
    noteLineFail('s', 'SLOW', 0.5)
    noteLineFail('s', 'SLOW', 0.5)
    noteLineFail('s', 'SLOW', 0.5)
    expect(getLineHealth('s', 'SLOW')?.fail).toBe(1.5)
    expect(lineBudget('s', 'SLOW')).toEqual({ startup: 0, stall: 0 })
  })

  it('成功一次把失败折半：源修好后不被旧失败压太久', () => {
    noteLineFail('s', 'A')
    noteLineFail('s', 'A')
    noteLineOk('s', 'A')
    const e = getLineHealth('s', 'A')
    expect(e?.ok).toBe(1)
    expect(e?.fail).toBe(1)
    // 1 成功 1 失败 → 未达"失败占多数"，回默认预算
    expect(lineBudget('s', 'A')).toEqual({ startup: 0, stall: 0 })
  })

  it('排序：稳定成功的在前、未验证中间、全失败最后', () => {
    for (let i = 0; i < 3; i++) noteLineOk('s', 'GOOD')
    for (let i = 0; i < 4; i++) noteLineFail('s', 'BAD')
    const list = [{ name: 'BAD' }, { name: 'NEW' }, { name: 'GOOD' }]
    expect(sortLinesByHealth('s', list).map((x) => x.name)).toEqual(['GOOD', 'NEW', 'BAD'])
    expect(lineScore('s', 'GOOD')).toBeGreaterThan(lineScore('s', 'NEW'))
    expect(lineScore('s', 'NEW')).toBeGreaterThan(lineScore('s', 'BAD'))
  })

  it('按站隔离：A 站的失败不影响 B 站同名线路', () => {
    noteLineFail('siteA', '线路1')
    noteLineFail('siteA', '线路1')
    expect(lineBudget('siteA', '线路1').startup).toBe(8_000)
    expect(lineBudget('siteB', '线路1').startup).toBe(0)
  })
})

describe('直播频道健康（#1）：单次不判死、24h TTL、坏台排后', () => {
  beforeEach(() => {
    localStorage.clear()
    clearLiveHealth()
  })

  it('单次失败不灰显，连续 2 次才判"上次不可播"', () => {
    noteLiveFail('CCTV-1')
    expect(isLiveBad('CCTV-1')).toBe(false)
    noteLiveFail('CCTV-1')
    expect(isLiveBad('CCTV-1')).toBe(true)
  })

  it('成功一次清掉失败计数（源修好了就不灰）', () => {
    noteLiveFail('CCTV-1')
    noteLiveFail('CCTV-1')
    noteLiveOk('CCTV-1')
    expect(liveHealthOf('CCTV-1')?.fails).toBe(0)
    expect(isLiveBad('CCTV-1')).toBe(false)
  })

  it('超过 24h 的旧记录自动失效（不许永久判死）', () => {
    localStorage.setItem(
      'meow.live.health.v1',
      JSON.stringify({
        OLD: { fails: 9, lastFailAt: Date.now() - 25 * 3600 * 1000, lastOkAt: 0 },
      }),
    )
    expect(liveHealthOf('OLD')).toBeNull()
    expect(isLiveBad('OLD')).toBe(false)
  })

  it('排序：坏台挪到末尾，其余保持原顺序', () => {
    noteLiveFail('B')
    noteLiveFail('B')
    const list = [{ name: 'A' }, { name: 'B' }, { name: 'C' }]
    expect(sortLiveByHealth(list).map((x) => x.name)).toEqual(['A', 'C', 'B'])
  })
})

describe('直播线路健康（#4）：按线路记失败、上次成功优先、token 变化兼容', () => {
  beforeEach(() => {
    localStorage.clear()
    clearLiveLineHealth()
  })

  const u1 = 'http://a.example/live/1.m3u8?token=old'
  const u2 = 'http://b.example/live/2.m3u8'
  const u3 = 'http://c.example/live/3.m3u8'

  it('URL 规范化去掉 query/hash，兼容每天换 token', () => {
    expect(normLiveLineUrl('http://a.example/x.m3u8?token=1#t')).toBe('http://a.example/x.m3u8')
    expect(liveLineKey('CCTV-1', '源A', u1)).toBe(liveLineKey('CCTV-1', '源A', u1.replace('old', 'new')))
  })

  it('单次失败标 suspect 但不判坏；成功清零并优先排序', () => {
    noteLiveLineFail('CCTV-1', '源A', u1)
    expect(isLiveLineSuspect('CCTV-1', '源A', u1)).toBe(true)
    expect(isLiveLineBad('CCTV-1', '源A', u1)).toBe(false)
    noteLiveLineOk('CCTV-1', '源A', u2)
    const lines = [
      { url: u1, src: '源A' },
      { url: u3, src: '源A' },
      { url: u2, src: '源A' },
    ]
    // 成功过的线排最前，失败过的排最后，未知居中且保持原顺序
    expect(sortLiveLines('CCTV-1', lines).map((x) => x.url)).toEqual([u2, u3, u1])
  })

  it('失败两次判坏并排到未知之后；成功一次恢复', () => {
    noteLiveLineFail('CCTV-1', '源A', u1)
    noteLiveLineFail('CCTV-1', '源A', u1)
    expect(isLiveLineBad('CCTV-1', '源A', u1)).toBe(true)
    const lines = [
      { url: u1, src: '源A' },
      { url: u2, src: '源A' },
    ]
    expect(sortLiveLines('CCTV-1', lines)[0].url).toBe(u2)
    noteLiveLineOk('CCTV-1', '源A', u1)
    expect(isLiveLineBad('CCTV-1', '源A', u1)).toBe(false)
    expect(sortLiveLines('CCTV-1', lines)[0].url).toBe(u1)
  })

  it('按频道 + 来源隔离：同名线路在不同台/源互不影响', () => {
    noteLiveLineFail('CCTV-1', '源A', u1)
    expect(isLiveLineSuspect('CCTV-1', '源A', u1)).toBe(true)
    expect(isLiveLineSuspect('CCTV-2', '源A', u1)).toBe(false)
    expect(isLiveLineSuspect('CCTV-1', '源B', u1)).toBe(false)
  })
})
