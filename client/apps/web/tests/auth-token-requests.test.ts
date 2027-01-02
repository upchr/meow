import { describe, expect, it, beforeEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  MEOW_AUTH_HEADER,
  MEOW_AUTH_TOKEN_KEY,
  readMeowAuthToken,
  withMeowAuth,
} from '@/api/auth'

const here = dirname(fileURLToPath(import.meta.url))
const repo = resolve(here, '../../../..')
const read = (p: string) => readFileSync(resolve(repo, p), 'utf8')

describe('写操作鉴权 X-Meow-Token 注入', () => {
  beforeEach(() => localStorage.clear())

  it('未保存令牌时不添加鉴权头', () => {
    const out = withMeowAuth({ method: 'POST', headers: { 'Content-Type': 'application/json' } })
    expect(new Headers(out.headers).has(MEOW_AUTH_HEADER)).toBe(false)
    expect(new Headers(out.headers).get('Content-Type')).toBe('application/json')
  })

  it('自动补齐 X-Meow-Token，保留已有请求头，不覆盖调用方已显式传入的令牌', () => {
    localStorage.setItem(MEOW_AUTH_TOKEN_KEY, '  secret-token  ')
    expect(readMeowAuthToken()).toBe('secret-token')

    const out = withMeowAuth({
      method: 'POST',
      headers: [['Content-Type', 'application/json'], ['X-Trace', 't1']],
      body: '{}',
    })
    const h = new Headers(out.headers)
    expect(h.get(MEOW_AUTH_HEADER)).toBe('secret-token')
    expect(h.get('Content-Type')).toBe('application/json')
    expect(h.get('X-Trace')).toBe('t1')
    expect(out.method).toBe('POST')
    expect(out.body).toBe('{}')

    const explicit = withMeowAuth({ headers: { [MEOW_AUTH_HEADER]: 'override' } })
    expect(new Headers(explicit.headers).get(MEOW_AUTH_HEADER)).toBe('override')
  })

  it('源文件：原生后端请求统一走 apiFetch，外部/局域网地址不注入', () => {
    const api = read('client/apps/web/src/api/index.ts')
    expect(api).toContain('export function apiFetch(')
    expect(api).toContain('return isBackend ? fetchWithMeowAuth(input, init) : fetch(input, init)')
    expect(api).toContain('const isBackend = b')
    // sendBeacon 不能设头，改用后端支持的 ?token=
    expect(api).toContain('const token = readMeowAuthToken()')
    expect(api).toContain('token=${encodeURIComponent(token)}')

    for (const [file, needle] of [
      ['client/apps/web/src/api/pan.ts', 'apiFetch('],
      ['client/apps/web/src/api/logs.ts', 'apiFetch('],
      ['client/apps/web/src/api/playerEvents.ts', 'apiFetch('],
      ['client/apps/web/src/api/library.ts', 'apiFetch('],
      ['client/apps/web/src/api/fpkUpgrade.ts', 'apiFetch('],
      ['client/apps/web/src/api/ktvRemote.ts', 'apiFetch('],
      ['client/apps/web/src/ai/llm.ts', 'apiFetch('],
      ['client/apps/web/src/ai/tools.ts', 'apiFetch('],
      ['client/apps/web/src/ai/traceTools.ts', 'apiFetch('],
      ['client/apps/web/src/stores/sync.ts', 'fetchWithMeowAuth('],
      ['client/apps/web/src/stores/prefs.ts', 'fetchWithMeowAuth('],
      ['client/apps/web/src/views/DiagnosticsView.vue', 'apiFetch('],
      ['client/apps/web/src/views/SettingsView.vue', 'apiFetch('],
      ['client/apps/web/src/views/PlayView.vue', 'apiFetch('],
    ] as const) {
      expect(read(file), file).toContain(needle)
    }

    // 局域网投屏设备请求绝不能带本机令牌
    const library = read('client/apps/web/src/api/library.ts')
    expect(library).toContain('fetch(meowUrl(device,')
    // 后端写鉴权 401 不再误报成上游 API key 无效
    const llm = read('client/apps/web/src/ai/llm.ts')
    expect(llm).toContain('后端已开启写操作鉴权：请在「设置 → 写操作令牌」填写与后端一致的令牌后重试')
  })
})
