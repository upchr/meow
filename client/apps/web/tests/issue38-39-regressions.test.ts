import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { mount } from '@vue/test-utils'
import VideoPlayer from '../src/components/player/VideoPlayer.vue'
import { appendDanmakuScope } from '../src/components/player/dmScope'

const here = dirname(fileURLToPath(import.meta.url))
const repo = resolve(here, '../../../..')
const readRepo = (p: string) => readFileSync(resolve(repo, p), 'utf8')

describe('issue #39 弹幕剧集作用域隔离', () => {
  it('appendDanmakuScope 只给自家弹幕接口追加 dmScope，并保留已有作用域', () => {
    const scope = 'movie|138888|剧名 · 第1集'
    const proxy = appendDanmakuScope('http://192.168.1.2:9979/api/proxy/danmaku?url=https%3A%2F%2Fa', scope)
    expect(proxy).toContain('dmScope=' + encodeURIComponent(scope))
    expect(appendDanmakuScope(proxy, 'other|2|第二集')).toBe(proxy)

    const relative = appendDanmakuScope('/api/proxy/danmaku?name=x', 's|1|e1')
    expect(relative).toBe('/api/proxy/danmaku?name=x&dmScope=s%7C1%7Ce1')

    const bili = appendDanmakuScope('/api/bili/danmaku?cid=123', 's|1|e1')
    expect(bili).toContain('dmScope=s%7C1%7Ce1')

    expect(appendDanmakuScope('https://cdn.example.com/other.xml', scope)).toBe('https://cdn.example.com/other.xml')
    expect(appendDanmakuScope('https://cdn.example.com/danmaku.xml', scope)).toBe('https://cdn.example.com/danmaku.xml')
    expect(appendDanmakuScope('/api/proxy/danmaku?x=1', '')).toBe('/api/proxy/danmaku?x=1')
  })

  it('loadDanmaku 入口统一给请求 URL 加当前剧集作用域（后端直取缓存 + 本地 IndexedDB 键共用）', () => {
    const player = readRepo('client/apps/web/src/components/player/VideoPlayer.vue')
    expect(player).toContain("import { appendDanmakuScope } from './dmScope'")
    expect(player).toContain('url = appendDanmakuScope(url, dmEpisodeKey())')
    expect(player).toContain(
      "url === appendDanmakuScope(proxyDanmakuByUrl(dmOverrideUrl.value), epKey)",
    )
    expect(player).toContain(
      "appendDanmakuScope(props.danmakuUrl || '', dmEpisodeKey()) !== url",
    )
  })

  it('后端直取缓存键按剧集作用域 + URL 生成，无作用域不落缓存', () => {
    const server = readRepo('server/host/src/shared/ApiServer.java')
    expect(server).toContain('private static String danmakuDirectScope(')
    expect(server).toContain('private static String danmakuDirectCacheKey(')
    expect(server).toContain('return "dmu|" + md5Hex(scope + "\\n" + url);')
    expect(server).not.toContain('String cacheKey = "dmu|" + md5Hex(url);')
    expect(server).not.toContain('"dmu|" + md5Hex(direct)')
    expect(server).toContain('String directCacheKey = danmakuDirectCacheKey(')
    expect(server).toContain('danmakuDirectScope(clean, epNo, year, part, prefer, dmScope)')
    expect(server).toContain('danmakuDirectScope(clean, ep, year, dmPart, prefPref, dmScopeRaw)')
    expect(server).toContain('if (!direct.isEmpty() && directKey.isEmpty()) {')
    expect(server).toContain('没有剧集作用域的直取地址不写缓存')
    expect(server).toContain('return fetchDanmakuDirectStore("", srcTag, url, referer, ua, sourceOut);')
    expect(server).toContain('String snapshotKey = danmakuDirectCacheKey(')
  })
})

describe('issue #38 原生直链 MediaError 不再被缓冲豁免吞掉', () => {
  const player = readRepo('client/apps/web/src/components/player/VideoPlayer.vue')

  it('运行时：原生 code=2 缓冲充足时先自动重载一次，不静默吞错；第二次失败正常 emit error', () => {
    const w = mount(VideoPlayer, {
      props: { src: 'http://example.com/direct.mp4', title: 't' },
      attachTo: document.body,
    })
    const v = w.find('video').element as HTMLVideoElement
    Object.defineProperty(v, 'currentSrc', { value: 'http://example.com/direct.mp4', configurable: true })
    Object.defineProperty(v, 'currentTime', { value: 2660, configurable: true })
    Object.defineProperty(v, 'buffered', {
      value: { length: 1, start: () => 0, end: () => 2746 },
      configurable: true,
    })
    Object.defineProperty(v, 'error', { value: { code: 2 }, configurable: true })

    v.dispatchEvent(new Event('error'))
    // 第一次只触发自动重载，不弹错也不静默假死
    expect(w.emitted('error')).toBeUndefined()

    Object.defineProperty(v, 'error', { value: { code: 2 }, configurable: true })
    v.dispatchEvent(new Event('error'))
    const payload = w.emitted('error')?.[0]?.[0] as { kind: string; msg: string }
    expect(payload.kind).toBe('network')
    expect(payload.msg).toContain('网络')
    w.unmount()
  })

  it('failPlay 缓冲豁免只适用于 hls.js 且没有原生 v.error', () => {
    const i = player.indexOf('function failPlay(')
    expect(i).toBeGreaterThan(-1)
    const body = player.slice(i, i + 1600)
    expect(body).toContain('!!hls.value &&')
    expect(body).toContain('!v.error &&')
    expect(body).toContain('bufferedAheadSec(v) > 1')
  })

  it('原生 code=2 中段断流自动重载一次，失败再走 failPlay，且 playing/换源后复位', () => {
    const i = player.indexOf("v?.addEventListener('error'")
    expect(i).toBeGreaterThan(-1)
    const body = player.slice(i, i + 1800)
    expect(body).toContain('!hls.value &&')
    expect(body).toContain('v.error?.code === 2')
    expect(body).toContain('!nativeMediaReloadTried')
    expect(body).toContain('nativeMediaReloadTried = true')
    expect(body).toContain('reloadSrc()')
    expect(body).toContain('failPlay(failure.userMessage, failure.kind, failure)')
    expect(player).toContain('let nativeMediaReloadTried = false')
    expect(player).toContain('nativeMediaReloadTried = false')
    // 失败重载不死循环：flag 只在 playing 和外部换源时复位，不在 setupSource 里复位
    const setup = player.slice(player.indexOf('function setupSource('), player.indexOf('function setupSource(') + 1200)
    expect(setup).not.toContain('nativeMediaReloadTried')
  })
})
