import { describe, expect, it } from 'vitest'
import { mergeSources } from '../src/api/liveMerge'
import {
  buildCatchupUrl,
  epgNowText,
  findEpgChannel,
  nextProgram,
  programAt,
} from '../src/api/liveEpg'
import {
  channelNumberTarget,
  filterGuideChannels,
  parseFavorites,
  toggleFavoriteList,
} from '../src/api/liveUx'

describe('逐线路请求头与频道元数据合并', () => {
  it('保留每条线路的 headers、台标、EPG id 与 catchup 信息', () => {
    const merged = mergeSources([
      {
        name: '源A',
        url: 'https://a/live.m3u',
        groups: [
          {
            group: '央视',
            channels: [
              {
                name: 'CCTV-1',
                urls: ['http://a/1.m3u8'],
                headers: [{ 'User-Agent': 'AptvPlayer-UA' }],
                logo: 'https://a/logo.png',
                epgId: 'CCTV1',
                catchup: 'append',
                catchupSource: 'http://a/catchup?start=${(b)yyyyMMddHHmmss}',
                catchupDays: 7,
              },
            ],
          },
        ],
      },
      {
        name: '源B',
        url: 'https://b/live.m3u',
        groups: [
          {
            group: '央视频道',
            channels: [
              {
                name: 'CCTV-1 HD',
                urls: ['http://b/1.m3u8'],
                headers: [{ Referer: 'https://b/' }],
              },
            ],
          },
        ],
      },
    ])
    const ch = merged[0].channels[0]
    expect(ch.urls).toEqual(['http://a/1.m3u8', 'http://b/1.m3u8'])
    expect(ch.headers).toEqual([{ 'User-Agent': 'AptvPlayer-UA' }, { Referer: 'https://b/' }])
    expect(ch.logo).toBe('https://a/logo.png')
    expect(ch.epgId).toBe('CCTV1')
    expect(ch.catchup).toBe('append')
    expect(ch.catchupDays).toBe(7)
  })

  it('重复 URL 不重复加线路，headers 仍与原 urls 对齐', () => {
    const merged = mergeSources([
      {
        name: 'A',
        url: 'https://a/live.m3u',
        groups: [
          {
            group: '央视',
            channels: [
              { name: 'CCTV-1', urls: ['http://a/1.m3u8'], headers: [{ Referer: 'https://a/' }] },
            ],
          },
        ],
      },
      {
        name: 'B',
        url: 'https://b/live.m3u',
        groups: [
          {
            group: '央视频道',
            channels: [
              { name: 'CCTV-1', urls: ['http://a/1.m3u8'], headers: [{ Referer: 'https://dup/' }] },
            ],
          },
        ],
      },
    ])
    const ch = merged[0].channels[0]
    expect(ch.urls).toEqual(['http://a/1.m3u8'])
    expect(ch.headers).toEqual([{ Referer: 'https://a/' }])
  })
})

describe('EPG 匹配与回看模板', () => {
  const maps = [
    {
      CCTV1: {
        id: 'CCTV1',
        names: ['CCTV-1 综合'],
        programs: [
          { start: 1000, stop: 2000, title: '新闻' },
          { start: 2000, stop: 3000, title: '电视剧' },
        ],
      },
    },
  ]

  it('优先按 tvg-id 匹配，再按台名归一化匹配', () => {
    expect(findEpgChannel(maps, 'CCTV1', '随便')?.id).toBe('CCTV1')
    expect(findEpgChannel(maps, undefined, 'CCTV-1 综合 HD')?.id).toBe('CCTV1')
    expect(findEpgChannel(maps, 'missing', '不存在')).toBeNull()
  })

  it('当前节目 / 下一档与摘要', () => {
    const ch = findEpgChannel(maps, 'CCTV1')
    expect(programAt(ch, 1500)?.title).toBe('新闻')
    expect(nextProgram(ch, 1500)?.title).toBe('电视剧')
    expect(epgNowText(maps, 'CCTV1', undefined, 1500)).toContain('新闻')
    expect(epgNowText(maps, 'CCTV1', undefined, 1500)).toContain('下一档')
  })

  it('catchup-source 支持 ${(b)/(e)格式} 与 Unix 秒占位符', () => {
    const start = new Date(2026, 11, 24, 19, 30, 0).getTime()
    const stop = new Date(2026, 11, 24, 20, 30, 0).getTime()
    expect(
      buildCatchupUrl('http://x/catchup?playseek=${(b)yyyyMMddHHmmss}-${(e)yyyyMMddHHmmss}', start, stop),
    ).toBe('http://x/catchup?playseek=20261224193000-20261224203000')
    expect(buildCatchupUrl('http://x/catchup?start=${start}&end=${end}', start, stop)).toBe(
      `http://x/catchup?start=${Math.floor(start / 1000)}&end=${Math.floor(stop / 1000)}`,
    )
    expect(buildCatchupUrl('http://x/live.m3u8', start, stop)).toBe('')
    expect(buildCatchupUrl('not-a-url?${start}', start, stop)).toBe('')
  })
})

describe('直播列表搜索 / 收藏 / 隐藏坏台 / 频道号', () => {
  const list = [
    { name: 'CCTV-1 综合' },
    { name: 'CCTV-5 体育' },
    { name: '湖南卫视' },
  ]

  it('搜索台名或当前节目名', () => {
    expect(filterGuideChannels(list, { query: 'cctv' }).map((x) => x.name)).toEqual([
      'CCTV-1 综合',
      'CCTV-5 体育',
    ])
    expect(
      filterGuideChannels(list, { query: '新闻联播', epgOf: (n) => (n === 'CCTV-1 综合' ? '新闻联播' : '') }),
    ).toEqual([{ name: 'CCTV-1 综合' }])
  })

  it('只看收藏；隐藏坏台但当前正在播的台保留', () => {
    expect(filterGuideChannels(list, { favorites: ['湖南卫视'], onlyFavorites: true })).toEqual([
      { name: '湖南卫视' },
    ])
    const bad = (n: string) => n === 'CCTV-5 体育' || n === 'CCTV-1 综合'
    expect(
      filterGuideChannels(list, { hideBad: true, isBad: bad, currentName: 'CCTV-5 体育' }).map(
        (x) => x.name,
      ),
    ).toEqual(['CCTV-5 体育', '湖南卫视'])
  })

  it('收藏读写容错与去重切换', () => {
    expect(parseFavorites('bad json')).toEqual([])
    expect(parseFavorites('["湖南卫视","湖南卫视"," CCTV-1 "]')).toEqual(['湖南卫视', 'CCTV-1'])
    expect(toggleFavoriteList(['湖南卫视'], 'CCTV-1')).toEqual(['湖南卫视', 'CCTV-1'])
    expect(toggleFavoriteList(['湖南卫视', 'CCTV-1'], '湖南卫视')).toEqual(['CCTV-1'])
  })

  it('数字键频道号只接受有效范围', () => {
    expect(channelNumberTarget('1', 3)).toBe(0)
    expect(channelNumberTarget('03', 3)).toBe(2)
    expect(channelNumberTarget('4', 3)).toBe(-1)
    expect(channelNumberTarget('', 3)).toBe(-1)
    expect(channelNumberTarget('0', 3)).toBe(-1)
  })
})