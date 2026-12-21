import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { __resetPrefsCache } from '../src/stores/prefs'
import { __resetActionsForTest, registerAction, runAction } from '../src/actions/registry'
import { orchestrate } from '../src/ai/orchestrate'
import { clearLlmStats, getLlmStats } from '../src/ai/llmStats'

/**
 * 假模型端到端：模型（主模型 429 → 备用模型）→ 调 meow_act → 返回 needsConfirm
 * → 界面确认（模拟 approved）→ 真正执行 + verify。验证编排链路不会绕过确认卡。
 */
describe('假模型 → meow_act → 确认卡 → 执行（端到端）', () => {
  beforeEach(() => {
    localStorage.clear()
    __resetPrefsCache()
    __resetActionsForTest()
    clearLlmStats()
    localStorage.setItem(
      'meow.prefs',
      JSON.stringify({
        llmEnabled: true,
        llmBaseUrl: 'http://primary.test/v1',
        llmApiKey: 'primary-key',
        llmModel: 'primary-model',
        llmFallbackBaseUrl: 'http://backup.test/v1',
        llmFallbackApiKey: 'backup-key',
        llmFallbackModel: 'backup-model',
        llmTimeoutMs: 8000,
      }),
    )
    __resetPrefsCache()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    __resetActionsForTest()
    clearLlmStats()
    localStorage.clear()
  })

  it('主模型失败切备用，确认动作不自动执行，用户确认后才执行并复测', async () => {
    const run = vi.fn(async () => ({ ok: true, detail: '测试动作已执行' }))
    const verify = vi.fn(async () => ({ ok: true, evidence: '状态已生效' }))
    registerAction({
      id: 'test.confirm_echo',
      title: '测试确认动作',
      desc: '仅用于自动测试',
      scope: 'global',
      danger: 'confirm',
      run,
      verify,
    })

    const seenModels: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: any) => {
        const req = JSON.parse(init.body)
        seenModels.push(req.body.model)
        if (req.baseUrl.includes('primary.test')) {
          return { ok: false, status: 429, json: async () => ({ error: 'rate limited' }) }
        }
        const messages: Array<{ role: string; content?: string }> = req.body.messages || []
        const toolReturned = messages.some(
          (m) => m.role === 'user' && String(m.content || '').includes('工具 meow_act 返回'),
        )
        if (toolReturned) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: '已请求确认，请点「确认执行」。' } }],
            }),
          }
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            choices: [
              {
                finish_reason: 'tool_calls',
                message: {
                  role: 'assistant',
                  content: '',
                  tool_calls: [
                    {
                      id: 'call_confirm_1',
                      type: 'function',
                      function: {
                        name: 'meow_act',
                        arguments: JSON.stringify({
                          action: 'test.confirm_echo',
                          argsJson: JSON.stringify({ note: 'e2e' }),
                        }),
                      },
                    },
                  ],
                },
              },
            ],
          }),
        }
      }),
    )

    const r = await orchestrate('帮我执行确认动作测试', { history: [] })
    expect(r.ok).toBe(true)
    expect(r.model).toBe('backup-model')
    expect(r.fallback).toBe(true)
    expect(r.fallbackReason).toMatch(/429|HTTP/i)
    expect(seenModels[0]).toBe('primary-model')
    expect(seenModels[1]).toBe('backup-model')
    expect(r.answer).toContain('确认')

    const actCall = r.calls.find((c) => c.tool === 'meow_act')
    expect(actCall).toBeTruthy()
    expect((actCall?.data as any)?.needsConfirm).toBe(true)
    expect(run).not.toHaveBeenCalled() // 模型不能绕过确认

    const approved = await runAction('test.confirm_echo', { note: 'e2e' }, { approved: true })
    expect(approved.ok).toBe(true)
    expect(approved.verified).toBe(true)
    expect(run).toHaveBeenCalledTimes(1)
    expect(verify).toHaveBeenCalledTimes(1)

    const stats = getLlmStats()
    expect(stats.fallbackTotal).toBeGreaterThanOrEqual(1)
    expect(stats.models['backup-model']?.ok).toBeGreaterThanOrEqual(1)
    expect(stats.models['primary-model']?.failed).toBeGreaterThanOrEqual(1)
  })
})