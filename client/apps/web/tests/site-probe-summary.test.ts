import { describe, expect, it } from 'vitest'
import {
  probeDetailText,
  probeFailKindLabel,
  probeVerdict,
  sortedFailKinds,
  summarizePendingCompat,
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
      unsupported1: { probeAt: 190, probeOk: false, probeMs: 10, probeError: 'jsRuntime 未配置', probeFailKind: 'missing_runtime' },
      disabled1: { probeAt: 210, probeOk: true, probeMs: 50 },
    }
    details.failed1.probeFailKind = 'http_error'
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
      failKinds: { http_error: 1, missing_runtime: 1 },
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
    expect(
      probeDetailText(S, {
        probeAt: 1,
        probeOk: false,
        probeMs: 20,
        probeError: 'jsRuntime 未配置',
        probeFailKind: 'missing_runtime',
      }),
    ).toBe('体检：缺运行时 · jsRuntime 未配置')
    expect(
      probeDetailText(site('U', { health: { unsupported: true } }), {
        probeAt: 1,
        probeOk: false,
        probeError: '脚本运行时未就绪',
        probeFailKind: 'missing_runtime',
      }),
    ).toBe('体检：缺运行时')
  })

  it('失败归类按数量排序并带中文标签；导入未生效站点能拆分运行时/源包/配置缺口', () => {
    expect(probeFailKindLabel('missing_runtime')).toBe('缺运行时')
    expect(probeFailKindLabel('missing_jar')).toBe('缺源包')
    expect(
      sortedFailKinds({ error: 1, missing_runtime: 2, need_config: 1 }).map((x) => `${x.label}:${x.count}`),
    ).toEqual(['缺运行时:2', '待配置:1', '其他失败:1'])

    const s = summarizePendingCompat([
      { api: 'https://x/a.py', reason: '脚本运行时未就绪' },
      { api: 'https://x/b.js?v=3', reason: '脚本运行时未就绪' },
      { api: 'csp_AppQi', reason: '缺少对应的 spider 类（源包未安装或版本不匹配）' },
      { api: 'csp_X', reason: 'ext 为空' },
      { api: 'custom', reason: '站点未生效' },
    ])
    expect(s).toMatchObject({
      total: 5,
      runtimePython: 1,
      runtimeNode: 1,
      jar: 1,
      config: 1,
      other: 1,
    })
  })
})