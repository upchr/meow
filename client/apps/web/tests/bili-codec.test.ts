import { describe, it, expect } from 'vitest'
import {
  biliCodecSupported,
  biliSupportedCodecList,
  filterBiliQualities,
  nextLowerBiliQuality,
} from '../src/utils/biliCodec'
import type { WebCodecCaps } from '../src/utils/codecCaps'

const avcOnly: WebCodecCaps = {
  probed: true,
  video: ['h264'],
  highBitVideo: [],
  audio: ['aac'],
}
const allCodecs: WebCodecCaps = {
  probed: true,
  video: ['h264', 'hevc', 'av1'],
  highBitVideo: ['hevc', 'av1'],
  audio: ['aac'],
}
const unprobed: WebCodecCaps = { probed: false, video: [], highBitVideo: [], audio: [] }

describe('B 站编码/清晰度按设备解码能力过滤', () => {
  it('探测结果归一：h264 → avc；未知设备不过滤', () => {
    expect(biliSupportedCodecList(avcOnly)).toEqual(['avc'])
    expect(biliSupportedCodecList(unprobed)).toEqual(['avc', 'hevc', 'av1'])
    expect(biliCodecSupported('avc', avcOnly)).toBe(true)
    expect(biliCodecSupported('hevc', avcOnly)).toBe(false)
    expect(biliCodecSupported('av1', avcOnly)).toBe(false)
    expect(biliCodecSupported('av1', unprobed)).toBe(true)
  })

  it('只保留设备能解的清晰度；无 codecs 元数据保持原样', () => {
    const list = [
      { name: '1080P', url: '/q80', codecs: ['avc'] },
      { name: '4K', url: '/q120', codecs: ['hevc'] },
      { name: '8K', url: '/q127', codecs: ['av1'] },
      { name: '480P', url: '/q32' },
    ]
    expect(filterBiliQualities(list, avcOnly).map((q) => q.name)).toEqual(['1080P', '480P'])
    expect(filterBiliQualities(list, allCodecs).map((q) => q.name)).toEqual([
      '1080P',
      '4K',
      '8K',
      '480P',
    ])
    expect(filterBiliQualities(list, unprobed)).toHaveLength(4)
  })

  it('起播失败降档：取当前地址紧邻的下一档，已是最低或找不到返回 null', () => {
    const list = [
      { name: '1080P', url: '/q80', codecs: ['avc'] },
      { name: '720P', url: '/q64', codecs: ['avc'] },
      { name: '480P', url: '/q32', codecs: ['avc'] },
    ]
    expect(nextLowerBiliQuality(list, '/q80')?.name).toBe('720P')
    expect(nextLowerBiliQuality(list, '/q64')?.name).toBe('480P')
    expect(nextLowerBiliQuality(list, '/q32')).toBeNull()
    expect(nextLowerBiliQuality(list, '/missing')).toBeNull()
  })
})