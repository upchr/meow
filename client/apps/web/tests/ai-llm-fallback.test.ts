import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { chatWithTools } from '../src/ai/llm'
import { __resetPrefsCache } from '../src/stores/prefs'

/**
 * 应用端模型降级链：主模型失败时切到备用模型。
 * 共用单轮预算；流式已输出时不切换（另见 callModel 注释）。
 */
function setPrefs(patch: Record<string, unknown> = {}) {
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
      ...patch,
    }),
  )
  __resetPrefsCache()
}

function okReply(text: string) {
  return {
    choices: [{ finish_reason: 'stop', message: { content: text } }],
  }
}

describe('应用端备用模型降级', () => {
  beforeEach(() => {
    localStorage.clear()
    __resetPrefsCache()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('主模型 500 时自动切备用模型，并标记 fallback/model', async () => {
    setPrefs()
    const seen: Array<{ baseUrl: string; model: string }> = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: any) => {
        const req = JSON.parse(init.body)
        seen.push({ baseUrl: req.baseUrl, model: req.body.model })
        if (seen.length === 1) {
          return { ok: false, status: 500, json: async () => ({ error: 'upstream down' }) }
        }
        return { ok: true, status: 200, json: async () => okReply('备用回答') }
      }),
    )
    const r = await chatWithTools([{ role: 'user', content: 'hi' }], [])
    expect(r.text).toBe('备用回答')
    expect(r.fallback).toBe(true)
    expect(r.model).toBe('backup-model')
    expect(seen).toEqual([
      { baseUrl: 'http://primary.test/v1', model: 'primary-model' },
      { baseUrl: 'http://backup.test/v1', model: 'backup-model' },
    ])
  })

  it('主模型成功时不再请求备用模型', async () => {
    setPrefs()
    const models: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: any) => {
        models.push(JSON.parse(init.body).body.model)
        return { ok: true, status: 200, json: async () => okReply('主回答') }
      }),
    )
    const r = await chatWithTools([{ role: 'user', content: 'hi' }], [])
    expect(r.text).toBe('主回答')
    expect(r.fallback).toBeUndefined()
    expect(models).toEqual(['primary-model'])
  })

  it('主模型 401 也尝试备用模型（不同 Key 可能可用）', async () => {
    setPrefs()
    let n = 0
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        n++
        if (n === 1) {
          return { ok: false, status: 401, json: async () => ({ error: 'invalid key' }) }
        }
        return { ok: true, status: 200, json: async () => okReply('备用可用') }
      }),
    )
    const r = await chatWithTools([{ role: 'user', content: 'hi' }], [])
    expect(r.text).toBe('备用可用')
    expect(r.fallback).toBe(true)
  })

  it('没有完整备用配置时不启用降级', async () => {
    setPrefs({ llmFallbackApiKey: '' })
    const models: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: any) => {
        models.push(JSON.parse(init.body).body.model)
        return { ok: false, status: 500, json: async () => ({ error: 'boom' }) }
      }),
    )
    const r = await chatWithTools([{ role: 'user', content: 'hi' }], []).catch((e) => e)
    expect(r).toBeInstanceOf(Error)
    expect(models).toEqual(['primary-model'])
  })
})