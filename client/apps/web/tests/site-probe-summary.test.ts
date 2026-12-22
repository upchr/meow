import { describe, expect, it } from 'vitest'
import {
  probeDetailText,
  probeVerdict,
  summarizeSiteProbes,
  type ProbeDetailLike,
  type ProbeSiteLike,
} from '../src/utils/siteProbeSummary'

const site = (key: string, extra: Partial<ProbeSiteLike> = {}): ProbeSiteLike => ({ key, ...extra })

describe('站点体检摘要', () => {
  it('按最近一次 probe 结果分类，未体检单独计数', () => {
    const sites = [
      site('ok1'),
      site('ok2'),
      site('failed1'),
      site('timeout1'),
      site('unsupported1', { health: { unsupported: true } }),
      site('disabled1', { health: { disabled: true } }),
      site('unchecked1'),
    ]
    const details: Record<string, ProbeDetailLike> = {
      ok1: { probeAt: 100, probeOk: true, probeMs: 120, probeClasses: 8, probeItems: 12 },
      ok2: { probeAt: 200, probeOk: true, probeMs: 80, probeClasses: 3 },
      failed1: { probeAt: 150, probeOk: false, probeMs: 500, probeError: 'ConnectException: refused' },
      timeout1: { probeAt: 180, probeOk: false, probeMs: 8000, probeError: 'timeout' },
      unsupported1: { probeAt: 190, probeOk: false, probeMs: 10, probeError: 'jsRuntime 未配置' },
      disabled1: { probeAt: 210, probeOk: true, probeMs: 50 },
    }
    const s = summarizeSiteProbes(sites, details)
    expect(s).toMatchObject({
      total: 7,
      checked: 6,
      ok: 2,
      failed: 1,
      timeout: 1,
      unsupported: 1,
      disabled: 1,
      unchecked: 1,
      lastAt: 210,
    })
  })

  it('没有 probeAt 的旧健康记录不算体检结果', () => {
    expect(probeVerdict(site('A'), {})).toBe('unchecked')
    expect(probeVerdict(site('A'), undefined)).toBe('unchecked')
  })

  it('逐站文案区分可用分类数/耗时、超时、失败和待配置', () => {
    const S = site('A')
    expect(probeDetailText(S, { probeAt: 1, probeOk: true, probeMs: 321, probeClasses: 12, probeItems: 20 }))
      .toBe('体检：可用 · 12 分类 · 20 条 · 321ms')
    expect(probeDetailText(S, { probeAt: 1, probeOk: false, probeMs: 8000, probeError: 'timeout' }))
      .toBe('体检：超时 · 8000ms')
    expect(probeDetailText(S, { probeAt: 1, probeOk: false, probeMs: 20, probeError: 'ConnectException: refused' }))
      .toBe('体检：失败 · ConnectException: refused')
    expect(probeDetailText(site('U', { health: { unsupported: true } }), { probeAt: 1, probeOk: false, probeError: 'x' }))
      .toBe('体检：待配置')
    expect(probeDetailText(site('D', { health: { disabled: true } }), { probeAt: 1, probeOk: true }))
      .toBe('体检：已停用')
  })
})