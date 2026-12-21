import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  LLM_PRESETS,
  llmConfig,
  llmKeyPlaceholderFor,
  llmNeedsApiKey,
  llmReady,
  chat,
} from '../src/ai/llm'
import { __resetPrefsCache } from '../src/stores/prefs'

const SETTINGS_VIEW = readFileSync(join(__dirname, '..', 'src', 'views', 'SettingsView.vue'), 'utf8')

describe('AI 模型默认配置与预选', () => {
  beforeEach(() => {
    localStorage.clear()
    __resetPrefsCache()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('未配置时地址和模型为空，不隐式指向任何厂商', () => {
    const cfg = llmConfig()
    expect(cfg.baseUrl).toBe('')
    expect(cfg.model).toBe('')
    expect(llmReady()).toBe(false)
  })

  it('快速填入第一位是 DeepSeek 官方，方便快速接入', () => {
    expect(LLM_PRESETS[0]).toMatchObject({
      id: 'deepseek',
      label: 'DeepSeek 官方',
      baseUrl: 'https://api.deepseek.com/v1',
      model: 'deepseek-chat',
    })
  })

  it('预选和设置页不暴露自建网关 / 私有环境信息', () => {
    const presetText = LLM_PRESETS.map((p) => `${p.id} ${p.label} ${p.baseUrl} ${p.model} ${p.note}`).join('\n')
    expect(presetText).not.toMatch(/local-gateway|hy4flash|8788|127\.0\.0\.1:8788|自建网关/i)
    expect(SETTINGS_VIEW).not.toMatch(/hy4flash|8788|自建网关/i)
  })

  it('备用模型区复用高级设置折叠，展开后可用预选快速填入备用区', () => {
    // 与设置页现有「高级XXX设置」同一个 SettingsAdvanced 组件（默认折叠）
    expect(SETTINGS_VIEW).toContain('<SettingsAdvanced title="备用模型（可选）" :hint="fallbackHint">')
    expect(SETTINGS_VIEW).toContain('const fallbackHint = computed')
    expect(SETTINGS_VIEW).toContain('已配置 · ${llm.value.fallbackModel}')
    expect(SETTINGS_VIEW).toContain("pickPreset(p.id, 'fallback')")
    expect(SETTINGS_VIEW).toContain('快速填入到备用')
    expect(SETTINGS_VIEW).not.toContain('fallbackOpen')
  })

  it('Key 占位符按平台区分，免费云端模型仍需 Key，本地 Ollama 免 Key', () => {
    expect(llmKeyPlaceholderFor('https://api.deepseek.com/v1')).toContain('DeepSeek')
    expect(llmKeyPlaceholderFor('https://api.groq.com/openai/v1')).toContain('gsk_')
    expect(llmKeyPlaceholderFor('https://openrouter.ai/api/v1')).toContain('sk-or-v1-')
    expect(llmKeyPlaceholderFor('https://generativelanguage.googleapis.com/v1beta/openai')).toContain('AIza')
    expect(llmKeyPlaceholderFor('https://api.z.ai/api/paas/v4')).toContain('Z.ai')
    expect(llmKeyPlaceholderFor('https://integrate.api.nvidia.com/v1')).toContain('nvapi-')
    expect(llmKeyPlaceholderFor('http://127.0.0.1:11434/v1')).toContain('无需 Key')
    expect(llmNeedsApiKey('https://api.groq.com/openai/v1')).toBe(true)
    expect(llmNeedsApiKey('https://openrouter.ai/api/v1')).toBe(true)
    expect(llmNeedsApiKey('http://127.0.0.1:11434/v1')).toBe(false)
    expect(llmNeedsApiKey('http://localhost:11434/v1')).toBe(false)
    expect(LLM_PRESETS.find((p) => p.id === 'ollama')?.label).toContain('免 Key')
    expect(SETTINGS_VIEW).toContain('「免费」指免费额度或免费模型')
    expect(SETTINGS_VIEW).toContain(':placeholder="llmKeyPlaceholder"')
  })

  it('云端免费预设不填 Key 时仍明确拒绝；本地 Ollama 不填 Key 也能调用', async () => {
    localStorage.setItem(
      'meow.prefs',
      JSON.stringify({
        llmEnabled: true,
        llmBaseUrl: 'https://openrouter.ai/api/v1',
        llmModel: 'z-ai/glm-5.3:free',
        llmApiKey: '',
      }),
    )
    __resetPrefsCache()
    expect(llmReady()).toBe(false)
    const noFetch = vi.fn()
    vi.stubGlobal('fetch', noFetch)
    const cloud = await chat([{ role: 'user', content: 'hi' }])
    expect(cloud.ok).toBe(false)
    if (!cloud.ok) expect(cloud.error).toContain('未配置 API Key')
    expect(noFetch).not.toHaveBeenCalled()

    localStorage.setItem(
      'meow.prefs',
      JSON.stringify({
        llmEnabled: true,
        llmBaseUrl: 'http://127.0.0.1:11434/v1',
        llmModel: 'qwen2.5:7b',
        llmApiKey: '',
      }),
    )
    __resetPrefsCache()
    expect(llmReady()).toBe(true)
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ choices: [{ finish_reason: 'stop', message: { content: '可用' } }] }),
    }))
    vi.stubGlobal('fetch', fetchMock)
    const local = await chat([{ role: 'user', content: 'hi' }])
    expect(local.ok).toBe(true)
    expect(fetchMock).toHaveBeenCalled()
  })

  it('启用但未填地址时返回明确错误且不发请求', async () => {
    localStorage.setItem(
      'meow.prefs',
      JSON.stringify({ llmEnabled: true, llmApiKey: 'k-test', llmBaseUrl: '', llmModel: '' }),
    )
    __resetPrefsCache()
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const r = await chat([{ role: 'user', content: 'hi' }])
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error).toContain('未配置模型地址')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('启用但未填模型名时返回明确错误且不发请求', async () => {
    localStorage.setItem(
      'meow.prefs',
      JSON.stringify({
        llmEnabled: true,
        llmApiKey: 'k-test',
        llmBaseUrl: 'http://model.test/v1',
        llmModel: '',
      }),
    )
    __resetPrefsCache()
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const r = await chat([{ role: 'user', content: 'hi' }])
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error).toContain('未配置模型名')
    expect(fetchMock).not.toHaveBeenCalled()
  })
})