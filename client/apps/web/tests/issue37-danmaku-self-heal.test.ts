import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import VideoPlayer from '../src/components/player/VideoPlayer.vue'
import {
  encodeSeriesCandidateCache,
  isEphemeralAggregatorUrl,
  seriesLookupKeyword,
  shouldHealSeriesCandidate,
} from '../src/components/player/dmUpgrade'
import { __resetPrefsCache } from '../src/stores/prefs'

/**
 * issue #37：聚合站缓存 URL 的 episodeId 过期（404 / 空）无自愈，以及
 * 手搜关键词未持久化导致多季剧按片名重搜丢季。
 */

type MockResp = {
  ok: boolean
  status: number
  statusText: string
  headers: { get: (name: string) => string | null }
  text: () => Promise<string>
  json: () => Promise<unknown>
  body: null
}

function resp(body: string, opts: { status?: number; headers?: Record<string, string> } = {}): MockResp {
  const status = opts.status ?? 200
  const headers = new Map(
    Object.entries(opts.headers || {}).map(([k, v]) => [k.toLowerCase(), String(v)]),
  )
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? 'OK' : '',
    headers: { get: (name: string) => headers.get(name.toLowerCase()) ?? null },
    text: async () => body,
    json: async () => JSON.parse(body),
    body: null,
  }
}

function xmlResponse(text: string, source = 'aggregator', count = 1) {
  const xml = `<?xml version="1.0" encoding="utf-8"?><i><d p="1.0,1,25,16777215,1700000000,0,0,1700000000,0">${text}</d></i>`
  return resp(xml, {
    headers: {
      'X-Danmaku-Source': source,
      'X-Danmaku-Count': String(count),
      'X-Danmaku-Total': String(count),
    },
  })
}

function failedEmptyResponse() {
  return resp('<?xml version="1.0" encoding="utf-8"?><i></i>', {
    headers: {
      'X-Danmaku-Empty': '1',
      'X-Danmaku-Empty-Kind': 'failed',
      'X-Danmaku-Reason': 'direct-failed',
      'X-Danmaku-Count': '0',
    },
  })
}

function validNoDataResponse() {
  return resp('<?xml version="1.0" encoding="utf-8"?><i></i>', {
    headers: {
      'X-Danmaku-Empty': '1',
      'X-Danmaku-Empty-Kind': 'no-data',
      'X-Danmaku-Reason': 'source-empty',
      'X-Danmaku-Count': '0',
    },
  })
}

function parseRequestUrl(input: RequestInfo | URL): URL {
  return new URL(String(input), 'http://localhost')
}

function responseHeaders(parsed: URL) {
  if (parsed.pathname === '/api/proxy/danmaku/search') {
    const items = [
      {
        name: '怪奇物语 第一季 - 【人人】 01',
        url: 'http://127.0.0.1:19341/api/v2/comment/10058?format=xml',
        source: 'renren',
        label: '人人',
        episode: 1,
        via: 'aggregator',
      },
      {
        name: '怪奇物语 第一季 - 【人人】 02',
        url: 'http://127.0.0.1:19341/api/v2/comment/10059?format=xml',
        source: 'renren',
        label: '人人',
        episode: 2,
        via: 'aggregator',
      },
    ]
    return resp(JSON.stringify({ items, sources: [], fixed: [] }), {
      headers: { 'Content-Type': 'application/json' },
    })
  }
  return null
}

async function waitFor(fn: () => boolean, timeoutMs = 1500) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    if (fn()) return
    await new Promise((r) => setTimeout(r, 10))
  }
  throw new Error('waitFor timeout')
}

const SITE = 's'
const VOD = 'v'
const PREF_KEY = `meow.dm.sourcePref:${SITE}|${VOD}`
const CANDS_KEY = `meow.dm.sourceCands:${SITE}|${VOD}`
const OLD_EP2_URL = 'http://127.0.0.1:19341/api/v2/comment/10093?format=xml'
const NEW_EP2_URL = 'http://127.0.0.1:19341/api/v2/comment/10059?format=xml'

function seedStaleSeries() {
  localStorage.setItem(
    PREF_KEY,
    JSON.stringify({
      epKey: `${SITE}|${VOD}|怪奇物语 · 第1集`,
      url: 'http://127.0.0.1:19341/api/v2/comment/10092?format=xml',
      source: 'renren',
      label: '人人',
      via: 'aggregator',
      query: '怪奇物语 第一季',
      year: '2016',
      at: 1,
    }),
  )
  localStorage.setItem(
    CANDS_KEY,
    encodeSeriesCandidateCache(
      [
        {
          name: '怪奇物语 第一季 - 【人人】 01',
          url: 'http://127.0.0.1:19341/api/v2/comment/10092?format=xml',
          source: 'renren',
          label: '人人',
          episode: 1,
          via: 'aggregator',
        },
        {
          name: '怪奇物语 第一季 - 【人人】 02',
          url: OLD_EP2_URL,
          source: 'renren',
          label: '人人',
          episode: 2,
          via: 'aggregator',
        },
      ],
      Date.now(),
    ),
  )
}

function mountPlayer(extra: Record<string, unknown> = {}) {
  return mount(VideoPlayer, {
    props: {
      src: '',
      site: SITE,
      vodId: VOD,
      title: '怪奇物语 · 第2集',
      seriesYear: '2016',
      episodes: [
        { name: '第1集', url: 'http://example.test/1.m3u8' },
        { name: '第2集', url: 'http://example.test/2.m3u8' },
      ],
      currentIndex: 1,
      danmakuUrl: 'http://meow.test/api/proxy/danmaku?auto=1',
      ...extra,
    },
    attachTo: document.body,
  })
}

beforeEach(() => {
  __resetPrefsCache()
  localStorage.clear()
  sessionStorage.clear()
  document.documentElement.removeAttribute('data-tv')
  window.__meowTvKeyOwner = false
  // jsdom 没有 scrollIntoView；搜索弹框打开后会延时把当前集滚到中间
  HTMLElement.prototype.scrollIntoView = vi.fn()
})

afterEach(() => {
  vi.restoreAllMocks()
  document.body.innerHTML = ''
})

describe('issue #37 纯函数判据', () => {
  it('识别聚合站临时 URL，直连/明确 direct 不误判', () => {
    expect(isEphemeralAggregatorUrl(OLD_EP2_URL, 'aggregator')).toBe(true)
    expect(isEphemeralAggregatorUrl(OLD_EP2_URL, '')).toBe(true)
    expect(isEphemeralAggregatorUrl('http://127.0.0.1:19341/api/v2/comment/10093?format=xml', 'direct')).toBe(false)
    expect(isEphemeralAggregatorUrl('iqiyi:abc:2', 'direct')).toBe(false)
    expect(isEphemeralAggregatorUrl('https://example.test/ep.xml', '')).toBe(false)
  })

  it('只有失败空结果 + 当前 override + 未尝试过才自愈', () => {
    const base = {
      emptyFailed: true,
      hasOverrideUrl: true,
      via: 'aggregator',
      url: OLD_EP2_URL,
      alreadyTried: false,
    }
    expect(shouldHealSeriesCandidate(base)).toBe(true)
    expect(shouldHealSeriesCandidate({ ...base, emptyFailed: false })).toBe(false)
    expect(shouldHealSeriesCandidate({ ...base, hasOverrideUrl: false })).toBe(false)
    expect(shouldHealSeriesCandidate({ ...base, alreadyTried: true })).toBe(false)
    expect(shouldHealSeriesCandidate({ ...base, via: 'direct', url: 'iqiyi:abc:2' })).toBe(false)
  })

  it('重搜关键词优先使用手搜词，旧偏好没有 query 时才退回片名', () => {
    expect(seriesLookupKeyword(' 怪奇物语 第一季 ', '怪奇物语')).toBe('怪奇物语 第一季')
    expect(seriesLookupKeyword('', '怪奇物语')).toBe('怪奇物语')
    expect(seriesLookupKeyword(undefined, ' 怪奇物语 ')).toBe('怪奇物语')
  })

  it('30 秒重试按当前前台请求 URL 判断，手选 override 不再被自动 URL 挡住', async () => {
    const { readFileSync } = await import('node:fs')
    const { join } = await import('node:path')
    const player = readFileSync(
      join(__dirname, '..', 'src', 'components', 'player', 'VideoPlayer.vue'),
      'utf8',
    )
    expect(player).toContain('if (dmCurrentLoadUrl === url) loadDanmaku(url, { retry: true })')
    expect(player).not.toContain('if (props.danmakuUrl === url) loadDanmaku(url, { retry: true })')
  })
})

describe('issue #37 聚合站缓存失效自愈（运行时）', () => {
  it('切集命中过期 episodeId：清旧缓存，用手搜词 fresh 重搜，并加载新 episodeId', async () => {
    seedStaleSeries()
    const calls: Array<{ url: URL; init?: RequestInit }> = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const parsed = parseRequestUrl(input)
      calls.push({ url: parsed, init })
      if (parsed.pathname === '/api/proxy/danmaku/search') {
        return responseHeaders(parsed)!
      }
      if (parsed.pathname === '/api/proxy/danmaku') {
        const target = parsed.searchParams.get('url') || ''
        if (target.includes('10093')) return failedEmptyResponse()
        if (target.includes('10059')) return xmlResponse('怪奇物语第2集新映射弹幕')
        return xmlResponse('自动源弹幕', 'auto')
      }
      return xmlResponse('兜底')
    }))

    const w = mountPlayer()
    await waitFor(() => calls.some((c) => c.url.searchParams.get('url')?.includes('10059')))
    await waitFor(() => JSON.parse(localStorage.getItem(PREF_KEY) || '{}').url?.includes('10059'))
    await new Promise((r) => setTimeout(r, 50))

    const searchCalls = calls.filter((c) => c.url.pathname === '/api/proxy/danmaku/search')
    expect(searchCalls).toHaveLength(1)
    expect(searchCalls[0].url.searchParams.get('name')).toBe('怪奇物语 第一季')
    expect(searchCalls[0].url.searchParams.get('year')).toBe('2016')
    expect(searchCalls[0].url.searchParams.get('episode')).toBe('2')
    expect(searchCalls[0].url.searchParams.get('fresh')).toBe('1')

    const proxyTargets = calls
      .filter((c) => c.url.pathname === '/api/proxy/danmaku')
      .map((c) => c.url.searchParams.get('url') || '')
    expect(proxyTargets.some((u) => u.includes('10093'))).toBe(true)
    expect(proxyTargets.some((u) => u.includes('10059'))).toBe(true)

    const pref = JSON.parse(localStorage.getItem(PREF_KEY) || '{}')
    expect(pref.url).toBe(NEW_EP2_URL)
    expect(pref.query).toBe('怪奇物语 第一季')
    expect(pref.year).toBe('2016')
    expect(localStorage.getItem(CANDS_KEY) || '').not.toContain('10093')
    expect(localStorage.getItem(CANDS_KEY) || '').toContain('10059')
    expect(w.emitted('dm-source-state')).toBeTruthy()
    w.unmount()
  })

  it('源站明确 no-data 时不自愈、不重搜、不误清偏好', async () => {
    seedStaleSeries()
    const calls: URL[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const parsed = parseRequestUrl(input)
      calls.push(parsed)
      if (parsed.pathname === '/api/proxy/danmaku/search') return responseHeaders(parsed)!
      return validNoDataResponse()
    }))

    const w = mountPlayer()
    await waitFor(() => calls.length >= 1)
    await new Promise((r) => setTimeout(r, 120))

    expect(calls.some((u) => u.pathname === '/api/proxy/danmaku/search')).toBe(false)
    const pref = JSON.parse(localStorage.getItem(PREF_KEY) || '{}')
    expect(pref.url).toBe(OLD_EP2_URL)
    expect(pref.query).toBe('怪奇物语 第一季')
    expect(localStorage.getItem(CANDS_KEY) || '').toContain('10093')
    w.unmount()
  })

  it('同集恢复的 session override 过期时，pick 路径也会自愈', async () => {
    seedStaleSeries()
    const currentKey = `${SITE}|${VOD}|怪奇物语 · 第2集`
    const pref = JSON.parse(localStorage.getItem(PREF_KEY) || '{}')
    pref.epKey = currentKey
    pref.url = OLD_EP2_URL
    localStorage.setItem(PREF_KEY, JSON.stringify(pref))
    sessionStorage.setItem(
      `meow.dm.override:${currentKey}`,
      JSON.stringify({ url: OLD_EP2_URL, source: 'renren', label: '人人', via: 'aggregator' }),
    )
    const calls: URL[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const parsed = parseRequestUrl(input)
      calls.push(parsed)
      if (parsed.pathname === '/api/proxy/danmaku/search') return responseHeaders(parsed)!
      if (parsed.pathname === '/api/proxy/danmaku') {
        const target = parsed.searchParams.get('url') || ''
        if (target.includes('10093')) return failedEmptyResponse()
        if (target.includes('10059')) return xmlResponse('恢复会话后新映射弹幕')
        return xmlResponse('自动源')
      }
      return xmlResponse('兜底')
    }))

    const w = mountPlayer()
    await waitFor(() => calls.some((c) => c.pathname === '/api/proxy/danmaku/search'))
    await waitFor(() => calls.some((c) => c.searchParams.get('url')?.includes('10059')))
    await waitFor(() => JSON.parse(localStorage.getItem(PREF_KEY) || '{}').url?.includes('10059'))
    const searchCall = calls.find((c) => c.pathname === '/api/proxy/danmaku/search')!
    expect(searchCall.searchParams.get('name')).toBe('怪奇物语 第一季')
    expect(searchCall.searchParams.get('fresh')).toBe('1')
    w.unmount()
  })

  it('重搜仍返回同一失效 URL：只尝试一次并回退自动源，不留旧缓存/不循环', async () => {
    seedStaleSeries()
    const calls: URL[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const parsed = parseRequestUrl(input)
      calls.push(parsed)
      if (parsed.pathname === '/api/proxy/danmaku/search') {
        const staleOnly = [
          {
            name: '怪奇物语 第一季 - 【人人】 02',
            url: OLD_EP2_URL,
            source: 'renren',
            label: '人人',
            episode: 2,
            via: 'aggregator',
          },
        ]
        return resp(JSON.stringify({ items: staleOnly, sources: [], fixed: [] }), {
          headers: { 'Content-Type': 'application/json' },
        })
      }
      if (parsed.pathname === '/api/proxy/danmaku') {
        const target = parsed.searchParams.get('url') || ''
        if (target.includes('10093')) return failedEmptyResponse()
        return xmlResponse('自动源兜底弹幕', 'auto')
      }
      return xmlResponse('兜底')
    }))

    const w = mountPlayer()
    await waitFor(() => calls.some((u) => u.pathname === '/api/proxy/danmaku' && u.searchParams.get('auto') === '1'))
    await new Promise((r) => setTimeout(r, 120))

    expect(calls.filter((u) => u.pathname === '/api/proxy/danmaku/search')).toHaveLength(1)
    expect(calls.some((u) => u.searchParams.get('auto') === '1')).toBe(true)
    const pref = JSON.parse(localStorage.getItem(PREF_KEY) || '{}')
    expect(pref.url).toBeUndefined()
    expect(pref.query).toBe('怪奇物语 第一季')
    expect(localStorage.getItem(CANDS_KEY)).toBeNull()
    w.unmount()
  })

  it('重搜结果混有旧失效 URL 时只丢旧条目，仍采用并缓存新候选', async () => {
    seedStaleSeries()
    const currentKey = `${SITE}|${VOD}|怪奇物语 · 第2集`
    const pref = JSON.parse(localStorage.getItem(PREF_KEY) || '{}')
    pref.epKey = currentKey
    pref.url = OLD_EP2_URL
    localStorage.setItem(PREF_KEY, JSON.stringify(pref))
    sessionStorage.setItem(
      `meow.dm.override:${currentKey}`,
      JSON.stringify({ url: OLD_EP2_URL, source: 'renren', label: '人人', via: 'aggregator' }),
    )
    const calls: URL[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const parsed = parseRequestUrl(input)
      calls.push(parsed)
      if (parsed.pathname === '/api/proxy/danmaku/search') {
        return resp(
          JSON.stringify({
            items: [
              {
                name: '怪奇物语 第一季 - 【人人】 02',
                url: NEW_EP2_URL,
                source: 'renren',
                label: '人人',
                episode: 2,
                via: 'aggregator',
              },
              {
                name: '怪奇物语 第一季 - 【人人】 02 旧',
                url: OLD_EP2_URL,
                source: 'renren',
                label: '人人',
                episode: 2,
                via: 'aggregator',
              },
            ],
            sources: [],
            fixed: [],
          }),
          { headers: { 'Content-Type': 'application/json' } },
        )
      }
      if (parsed.pathname === '/api/proxy/danmaku') {
        const target = parsed.searchParams.get('url') || ''
        if (target.includes('10093')) return failedEmptyResponse()
        if (target.includes('10059')) return xmlResponse('新映射弹幕')
        return xmlResponse('自动源', 'auto')
      }
      return xmlResponse('兜底')
    }))

    const w = mountPlayer()
    await waitFor(() => calls.some((c) => c.searchParams.get('url')?.includes('10059')))
    await waitFor(() => JSON.parse(localStorage.getItem(PREF_KEY) || '{}').url?.includes('10059'))

    const cached = localStorage.getItem(CANDS_KEY) || ''
    expect(cached).toContain('10059')
    expect(cached).not.toContain('10093')
    expect(JSON.parse(localStorage.getItem(PREF_KEY) || '{}').url).toBe(NEW_EP2_URL)
    w.unmount()
  })

  it('没有自动源的手搜 override 失效且重搜无结果时，loading 能收起', async () => {
    seedStaleSeries()
    const currentKey = `${SITE}|${VOD}|怪奇物语 · 第2集`
    const pref = JSON.parse(localStorage.getItem(PREF_KEY) || '{}')
    pref.epKey = currentKey
    pref.url = OLD_EP2_URL
    localStorage.setItem(PREF_KEY, JSON.stringify(pref))
    sessionStorage.setItem(
      `meow.dm.override:${currentKey}`,
      JSON.stringify({ url: OLD_EP2_URL, source: 'renren', label: '人人', via: 'aggregator' }),
    )
    let resolveSearch!: (v: MockResp) => void
    const pendingSearch = new Promise<MockResp>((resolve) => { resolveSearch = resolve })
    const calls: URL[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const parsed = parseRequestUrl(input)
      calls.push(parsed)
      if (parsed.pathname === '/api/proxy/danmaku/search') return pendingSearch
      return failedEmptyResponse()
    }))

    const w = mountPlayer({ danmakuUrl: undefined })
    await waitFor(() => calls.some((c) => c.pathname === '/api/proxy/danmaku/search'))
    await waitFor(() => w.text().includes('加载中'))
    resolveSearch(resp(JSON.stringify({ items: [], sources: [], fixed: [] }), {
      headers: { 'Content-Type': 'application/json' },
    }))
    await waitFor(() => !w.text().includes('加载中'))
    expect(calls.filter((c) => c.pathname === '/api/proxy/danmaku/search')).toHaveLength(1)
    w.unmount()
  })

  it('手搜并手选后把实际关键词/年份写入长期偏好', async () => {
    const calls: URL[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const parsed = parseRequestUrl(input)
      calls.push(parsed)
      if (parsed.pathname === '/api/proxy/danmaku/search') {
        return resp(
          JSON.stringify({
            items: [
              {
                name: '怪奇物语 第一季 - 【人人】 01',
                url: 'http://127.0.0.1:19341/api/v2/comment/10092?format=xml',
                source: 'renren',
                label: '人人',
                episode: 1,
                via: 'aggregator',
              },
            ],
            sources: [],
            fixed: [],
          }),
          { headers: { 'Content-Type': 'application/json' } },
        )
      }
      if (parsed.pathname === '/api/proxy/danmaku') {
        const target = parsed.searchParams.get('url') || ''
        if (target.includes('10092')) return xmlResponse('手选第1集弹幕')
        return xmlResponse('自动源弹幕', 'auto')
      }
      return xmlResponse('兜底')
    }))

    const w = mountPlayer({
      title: '怪奇物语 · 第1集',
      currentIndex: 0,
      episodes: [
        { name: '第1集', url: 'http://example.test/1.m3u8' },
        { name: '第2集', url: 'http://example.test/2.m3u8' },
      ],
    })
    await new Promise((r) => setTimeout(r, 20))

    const searchBtn = w.findAll('button').find((b) => b.attributes('title') === '搜索弹幕')
    expect(searchBtn).toBeTruthy()
    await searchBtn!.trigger('click')

    const kw = w.find('input[placeholder^="片名"]')
    await kw.setValue('怪奇物语 第一季')
    const year = w.find('input[placeholder="年份"]')
    await year.setValue('2016')
    await w.find('form').trigger('submit')

    await waitFor(() => w.find('button[data-ep="1"]').exists())
    await w.find('button[data-ep="1"]').trigger('click')
    await waitFor(() => JSON.parse(localStorage.getItem(PREF_KEY) || '{}').url?.includes('10092'))

    const pref = JSON.parse(localStorage.getItem(PREF_KEY) || '{}')
    expect(pref.query).toBe('怪奇物语 第一季')
    expect(pref.year).toBe('2016')
    expect(pref.source).toBe('renren')
    expect(pref.via).toBe('aggregator')

    const searchCall = calls.find((u) => u.pathname === '/api/proxy/danmaku/search')
    expect(searchCall?.searchParams.get('name')).toBe('怪奇物语 第一季')
    expect(searchCall?.searchParams.get('year')).toBe('2016')
    expect(searchCall?.searchParams.get('episode')).toBe('1')
    w.unmount()
  })
})

describe('issue #41 聚合站自愈：同 URL 瞬时失败与 fresh 晚到候选', () => {
  function sameUrlSearchResponse() {
    const items = [
      {
        name: '怪奇物语 第一季 - 【人人】 02',
        url: OLD_EP2_URL,
        source: 'renren',
        label: '人人',
        episode: 2,
        via: 'aggregator',
      },
    ]
    return resp(JSON.stringify({ items, sources: [], fixed: [] }), {
      headers: { 'Content-Type': 'application/json' },
    })
  }

  it('fresh 重搜仍返回同一 URL 时不误杀：fresh+pick 重拉一次并恢复弹幕', async () => {
    seedStaleSeries()
    const calls: URL[] = []
    let oldUrlFetches = 0
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const parsed = parseRequestUrl(input)
      calls.push(parsed)
      if (parsed.pathname === '/api/proxy/danmaku/search') return sameUrlSearchResponse()
      if (parsed.pathname === '/api/proxy/danmaku') {
        const target = parsed.searchParams.get('url') || ''
        if (target.includes('10093')) {
          oldUrlFetches += 1
          // 第一次是瞬时失败（上游空响应/软限流/旧空缓存），第二次 fresh 重拉恢复
          return oldUrlFetches === 1 ? failedEmptyResponse() : xmlResponse('第2集瞬时恢复弹幕')
        }
        return xmlResponse('自动源兜底', 'auto')
      }
      return xmlResponse('兜底')
    }))

    const w = mountPlayer()
    await waitFor(() => oldUrlFetches >= 2)
    await new Promise((r) => setTimeout(r, 80))

    const searchCalls = calls.filter((c) => c.pathname === '/api/proxy/danmaku/search')
    expect(searchCalls).toHaveLength(1)
    expect(searchCalls[0].searchParams.get('fresh')).toBe('1')
    const oldUrlCalls = calls.filter(
      (c) => c.pathname === '/api/proxy/danmaku' && (c.searchParams.get('url') || '').includes('10093'),
    )
    expect(oldUrlCalls).toHaveLength(2)
    expect(oldUrlCalls[1].searchParams.get('fresh')).toBe('1')
    // 同 URL 映射仍有效：不能回退自动源，也不能把有效地址从偏好/候选缓存里删掉
    expect(calls.some((c) => c.searchParams.get('auto') === '1')).toBe(false)
    const pref = JSON.parse(localStorage.getItem(PREF_KEY) || '{}')
    expect(pref.url).toBe(OLD_EP2_URL)
    expect(pref.query).toBe('怪奇物语 第一季')
    expect(pref.year).toBe('2016')
    expect(localStorage.getItem(CANDS_KEY) || '').toContain('10093')
    w.unmount()
  })

  it('fresh 自愈重搜放宽等待，超时回退后晚到候选仍写回 sourceCands', async () => {
    vi.useFakeTimers()
    try {
      seedStaleSeries()
      const calls: URL[] = []
      let resolveSearch!: (v: MockResp) => void
      const pendingSearch = new Promise<MockResp>((resolve) => { resolveSearch = resolve })
      vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
        const parsed = parseRequestUrl(input)
        calls.push(parsed)
        if (parsed.pathname === '/api/proxy/danmaku/search') return pendingSearch
        if (parsed.pathname === '/api/proxy/danmaku') {
          const target = parsed.searchParams.get('url') || ''
          if (target.includes('10093')) return failedEmptyResponse()
          return xmlResponse('自动源兜底', 'auto')
        }
        return xmlResponse('兜底')
      }))

      const w = mountPlayer()
      for (let i = 0; i < 30 && !calls.some((c) => c.pathname === '/api/proxy/danmaku/search'); i++) {
        await vi.advanceTimersByTimeAsync(0)
      }
      expect(calls.filter((c) => c.pathname === '/api/proxy/danmaku/search')).toHaveLength(1)

      // 原 3.5s 硬超时已过仍继续等 fresh 全源重搜，不提前回退
      await vi.advanceTimersByTimeAsync(8_000)
      expect(calls.some((c) => c.searchParams.get('auto') === '1')).toBe(false)

      // 放宽后的等待窗口到期 → 先回退自动源
      await vi.advanceTimersByTimeAsync(1_100)
      expect(calls.some((c) => c.searchParams.get('auto') === '1')).toBe(true)

      // 晚到的 fresh 结果不切当前源，但仍写入本剧候选缓存供后续切集使用
      resolveSearch(resp(JSON.stringify({
        items: [
          {
            name: '怪奇物语 第一季 - 【人人】 02',
            url: NEW_EP2_URL,
            source: 'renren',
            label: '人人',
            episode: 2,
            via: 'aggregator',
          },
        ],
        sources: [],
        fixed: [],
      }), { headers: { 'Content-Type': 'application/json' } }))
      await vi.advanceTimersByTimeAsync(0)

      expect(localStorage.getItem(CANDS_KEY) || '').toContain('10059')
      expect(JSON.parse(localStorage.getItem(PREF_KEY) || '{}').url).toBeUndefined()
      expect(calls.filter((c) => c.pathname === '/api/proxy/danmaku/search')).toHaveLength(1)
      w.unmount()
    } finally {
      vi.useRealTimers()
    }
  })
})
