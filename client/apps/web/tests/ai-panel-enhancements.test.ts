import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest'
import { __resetActionsForTest, registerAction, runAction } from '../src/actions/registry'
import { logEvent, parseShellLogLines, readClientLogs } from '../src/api/logs'
import {
  __resetAiChatForTest,
  aiMsgs,
  clearAiMsgs,
  exportAiChatMarkdown,
  pushAiMsg,
  patchAiMsg,
} from '../src/stores/aiChat'
import { clearUpdateHistory, getUpdateHistory, summarizeUpdateHistory } from '../src/stores/updateHistory'
import { __resetPrefsCache } from '../src/stores/prefs'
import { FAQ_CARDS, formatFaqCard, searchFaqCards } from '../src/help/faqCards'
import { summarizeLogs } from '../src/ai/summarize'

describe('AI 面板本轮增强', () => {
  beforeEach(() => {
    __resetActionsForTest()
    __resetPrefsCache()
    __resetAiChatForTest()
    clearUpdateHistory()
    localStorage.clear()
    delete (window as any).__meowShellLogs
    delete (window as any).meowShell
  })

  afterEach(() => {
    __resetActionsForTest()
    clearUpdateHistory()
    vi.unstubAllGlobals()
    localStorage.clear()
  })

  it('确认动作重复发起会被标记 duplicate，批准后清除挂起状态', async () => {
    const run = vi.fn(async () => ({ ok: true, detail: 'done' }))
    registerAction({
      id: 'sys.clear_guard',
      title: '解禁加密源',
      desc: 'test',
      scope: 'settings',
      danger: 'confirm',
      params: [{ name: 'site', type: 'string', desc: '源', required: true }],
      run,
    })
    const first = await runAction('sys.clear_guard', { site: 'A' })
    const second = await runAction('sys.clear_guard', { site: 'A' })
    expect(first.needsConfirm).toBe(true)
    expect((first.data as any).duplicate).toBeFalsy()
    expect((second.data as any).duplicate).toBe(true)
    const ok = await runAction('sys.clear_guard', { site: 'A' }, { approved: true })
    expect(ok.ok).toBe(true)
    expect(run).toHaveBeenCalledTimes(1)
    const after = await runAction('sys.clear_guard', { site: 'A' })
    expect((after.data as any).duplicate).toBeFalsy()
  })

  it('结构化 FAQ：覆盖更新/插件/转码等高频问题，返回步骤与工具', () => {
    expect(FAQ_CARDS.length).toBeGreaterThanOrEqual(20)
    const ids = new Set(FAQ_CARDS.map((c) => c.id))
    expect(ids.size).toBe(FAQ_CARDS.length)
    for (const c of FAQ_CARDS) {
      expect(c.title).toBeTruthy()
      expect(c.symptom).toBeTruthy()
      expect(c.steps.length).toBeGreaterThanOrEqual(2)
      expect(c.tools.length).toBeGreaterThan(0)
    }
    expect(searchFaqCards('插件安装失败')[0].id).toBe('plugin-install-fail')
    expect(formatFaqCard(searchFaqCards('检查更新失败')[0])).toContain('1.')
  })

  it('日志摘要带来源/后端错误/可用模块', () => {
    const out = summarizeLogs(
      {
        items: [{ at: 1, level: 'warn', tag: 'update', text: '失败' }],
        matched: 1,
        scanned: 5,
        dropped: 2,
        sources: { server: 3, client: 2 },
        backendError: 'connection refused',
        availableTags: ['update', 'shell'],
      },
      { limit: 5, tag: 'update', minLevel: 'warn', keyword: '失败' },
    ) as Record<string, unknown>
    expect(out['来源']).toEqual({ server: 3, client: 2 })
    expect(out['后端错误']).toBe('connection refused')
    expect(out['可用模块']).toEqual(['update', 'shell'])
    expect(out['已丢弃']).toBe(2)
  })

  it('日志适配层解析壳/部署日志并统一脱敏', () => {
    const items = parseShellLogLines('1700000000000|warn|ios/update|GET https://x.test/a?token=SECRET failed')
    expect(items).toHaveLength(1)
    expect(items[0].text).not.toContain('SECRET')
    expect(items[0].text).toContain('https://x.test/a')
    ;(window as any).__meowShellLogs = [
      { at: 1700000000001, level: 'error', tag: 'fnos/fpk', text: 'Authorization: Bearer abcdefghijklmnop' },
    ]
    const merged = readClientLogs().filter((x) => x.tag === 'fnos/fpk')
    expect(merged).toHaveLength(1)
    expect(merged[0].text).not.toContain('abcdefghijklmnop')
  })

  it('update/installer 日志自动进入更新历史，并做脱敏摘要', () => {
    logEvent('info', 'update', '检查更新 https://up.test/v?token=abc')
    logEvent('error', 'installer', '安装失败：disk full')
    const hist = getUpdateHistory()
    expect(hist).toHaveLength(2)
    expect(hist[0].detail).not.toContain('token=abc')
    expect(hist[1].action).toBe('fail')
    expect(summarizeUpdateHistory(5)[0].detail).toContain('disk full')
    clearUpdateHistory()
    expect(getUpdateHistory()).toHaveLength(0)
  })

  it('会话可导出且待确认动作不进入导出/持久化；恢复后消息仍在', async () => {
    const id = pushAiMsg({ role: 'user', text: '播放失败' })
    expect(id).toBeGreaterThan(0)
    const aiId = pushAiMsg({ role: 'ai', text: '' })
    patchAiMsg(aiId, {
      text: '试试换线',
      model: 'backup-model',
      fallback: true,
      fallbackReason: '主模型 429',
      actConfirm: { id: 'sys.clear_search_cache', title: '清空搜索缓存' },
    })
    const md = exportAiChatMarkdown()
    expect(md).toContain('播放失败')
    expect(md).toContain('backup-model')
    expect(md).toContain('主模型 429')
    expect(md).not.toContain('sys.clear_search_cache')
    await new Promise((r) => setTimeout(r, 300))
    const raw = localStorage.getItem('meow.ai.chat.v1') || ''
    expect(raw).toContain('试试换线')
    expect(raw).toContain('backup-model')
    expect(raw).not.toContain('actConfirm')
    expect(aiMsgs.value).toHaveLength(2)
    clearAiMsgs()
    expect(localStorage.getItem('meow.ai.chat.v1')).toBeNull()
    expect(exportAiChatMarkdown()).not.toContain('试试换线')
  })
})