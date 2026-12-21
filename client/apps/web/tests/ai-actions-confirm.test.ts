import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { __resetActionsForTest, registerAction, runAction } from '../src/actions/registry'
import { __resetPrefsCache } from '../src/stores/prefs'
import { buildClientDiagnosticsSnapshot, redactText } from '../src/utils/diagnosticsExport'
import { logEvent } from '../src/api/logs'

describe('AI 写操作确认卡片基础能力', () => {
  beforeEach(() => {
    __resetActionsForTest()
    __resetPrefsCache()
  })

  afterEach(() => {
    __resetActionsForTest()
    vi.unstubAllGlobals()
  })

  it('confirm 级动作返回 needsConfirm 与卡片所需信息，且不真正执行', async () => {
    const run = vi.fn(async () => ({ ok: true, detail: 'should not run' }))
    registerAction({
      id: 'sys.clear_guard',
      title: '解禁加密源',
      desc: '解除指定源熔断',
      scope: 'settings',
      danger: 'confirm',
      params: [{ name: 'site', type: 'string', desc: '源标识', required: true }],
      run,
    })
    const out = await runAction('sys.clear_guard', { site: 'AppXX' })
    expect(out.needsConfirm).toBe(true)
    expect(out.ok).toBe(false)
    expect(run).not.toHaveBeenCalled()
    expect((out.data as any).id).toBe('sys.clear_guard')
    expect((out.data as any).args).toEqual({ site: 'AppXX' })
    expect((out.data as any).desc).toContain('熔断')
  })

  it('缺少必填参数时直接报明确错误，不弹确认卡也不执行', async () => {
    const run = vi.fn(async () => ({ ok: true, detail: 'x' }))
    registerAction({
      id: 'sys.clear_guard',
      title: '解禁加密源',
      desc: 'test',
      scope: 'settings',
      danger: 'confirm',
      params: [{ name: 'site', type: 'string', desc: '源标识', required: true }],
      run,
    })
    const out = await runAction('sys.clear_guard', {})
    expect(out.ok).toBe(false)
    expect(out.needsConfirm).toBeUndefined()
    expect(out.detail).toContain('缺少参数')
    expect(out.detail).toContain('site')
    expect(run).not.toHaveBeenCalled()
  })

  it('只有界面传 approved:true 才真正执行 confirm 级动作并复测', async () => {
    const run = vi.fn(async () => ({ ok: true, detail: '已解禁 AppXX' }))
    const verify = vi.fn(async () => ({ ok: true, evidence: '该源已不再被熔断' }))
    registerAction({
      id: 'sys.clear_guard',
      title: '解禁加密源',
      desc: 'test',
      scope: 'settings',
      danger: 'confirm',
      params: [{ name: 'site', type: 'string', desc: '源标识', required: true }],
      run,
      verify,
    })
    const out = await runAction('sys.clear_guard', { site: 'AppXX' }, { approved: true })
    expect(out.ok).toBe(true)
    expect(out.verified).toBe(true)
    expect(out.evidence).toContain('不再被熔断')
    expect(run).toHaveBeenCalledWith({ site: 'AppXX' })
  })

  it('main.ts 注册了解禁加密源/清除熔断/导出诊断包三个确认动作', () => {
    const root = join(__dirname, '..', '..', '..', '..')
    const main = readFileSync(join(root, 'client', 'apps', 'web', 'src', 'main.ts'), 'utf8')
    expect(main).toContain("id: 'sys.clear_guard'")
    expect(main).toContain("id: 'sys.clear_guard_all'")
    expect(main).toContain("id: 'sys.export_diagnostics'")
    const panel = readFileSync(
      join(root, 'client', 'apps', 'web', 'src', 'components', 'ai', 'AiPanel.vue'),
      'utf8',
    )
    expect(panel).toContain('actConfirm.desc')
    expect(panel).toContain('actArgsText')
  })

  it('诊断包客户端快照会脱敏 URL 查询参数（token 不进包）', () => {
    ;(window as any).meowTv = {
      connState: () => '{"mode":"local"}',
      crashLog: () => 'crash at https://example.com/a?token=SECRET',
    }
    try {
      logEvent('warn', 'update', '下载 https://x.test/p?key=abc 失败')
      const snap = buildClientDiagnosticsSnapshot(null) as any
      const text = JSON.stringify(snap)
      expect(text).not.toContain('SECRET')
      expect(text).not.toContain('key=abc')
      expect(text).toContain('https://x.test/p')
      expect(redactText('http://u:p@host/x?t=1')).toBe('http://host/x')
    } finally {
      delete (window as any).meowTv
      localStorage.clear()
    }
  })
})