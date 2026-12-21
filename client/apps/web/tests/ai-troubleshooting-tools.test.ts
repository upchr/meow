import { describe, it, expect } from 'vitest'
import { parseCommand } from '../src/ai/commands'
import { summarizeForModel } from '../src/ai/summarize'
import { TOOL_DEFS, meowDocs } from '../src/ai/tools'

describe('自助排查命令与工具', () => {
  it('斜杠命令覆盖环境/网络/体检/更新', () => {
    for (const name of ['环境', '网络', '体检', '更新']) {
      expect(parseCommand(`/${name}`)?.spec.name).toBe(name)
    }
    expect(parseCommand('/网络 探测')?.arg).toBe('探测')
  })

  it('TOOL_DEFS 暴露网络、更新与指南工具', () => {
    const names = TOOL_DEFS.map((t) => t.name)
    expect(names).toContain('meow_network')
    expect(names).toContain('meow_update')
    expect(names).toContain('meow_docs')
  })

  it('meow_docs 按关键词返回官方指南链接', async () => {
    const r = await meowDocs({ query: '飞牛' })
    expect(r.ok).toBe(true)
    expect(r.summary).toContain('飞牛')
    expect(r.summary).toContain('fnos')
  })

  it('meow_state 摘要带运行环境', () => {
    const out = summarizeForModel('meow_state', {
      ok: true,
      data: {
        version: '1.6.4',
        sites: 1,
        degraded: [],
        disabled: [],
        envText: '端型: PC\n当前后端: 本机插件后端 · 已连接',
      },
    }) as string
    expect(out).toContain('运行环境')
    expect(out).toContain('端型: PC')
  })

  it('未知或更新摘要走通用截断不崩', () => {
    expect(() =>
      summarizeForModel('meow_update', {
        ok: true,
        data: { app: { current: '1.6.4', latest: '' }, plugins: { updates: [] } },
      }),
    ).not.toThrow()
  })
})