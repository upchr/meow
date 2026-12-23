import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * 播放转码/解码兜底清单的接线门禁（2026-12-23）：
 * - 起播前预热转码能力 + 无 ffmpeg 的 Hi10P 不再给“原生播放”死路；
 * - 运行时无音/无画检测扩展到非 HLS/DASH 的渐进源；
 * - 后端 ffprobe 下发 hasAudio/hasVideo，区分“源没音轨”和“音轨解不了”。
 */
const ROOT = join(__dirname, '..', '..', '..', '..')
const read = (...p: string[]) => readFileSync(join(ROOT, ...p), 'utf8')
const PLAY = read('client', 'apps', 'web', 'src', 'views', 'PlayView.vue')
const PLAYER = read('client', 'apps', 'web', 'src', 'components', 'player', 'VideoPlayer.vue')
const LIB = read('client', 'apps', 'web', 'src', 'api', 'library.ts')
const TRANSCODE = read('server', 'host', 'src', 'shared', 'core', 'Transcode.java')
const TV_GRADLE = read('client', 'apps', 'tv', 'app', 'build.gradle')
const NATIVE_ACT = read('client', 'apps', 'tv', 'app', 'src', 'main', 'java', 'com', 'meow', 'tv', 'NativePlayerActivity.java')
const EMBED_HOST = read('client', 'apps', 'tv', 'app', 'src', 'main', 'java', 'com', 'meow', 'tv', 'EmbedPlayerHost.java')

describe('转码能力前置与 Hi10P 出路', () => {
  it('进入播放页 load() 就预热一次 ensureTranscodeProbe', () => {
    const at = PLAY.indexOf('async function load()')
    expect(at).toBeGreaterThan(0)
    expect(PLAY.slice(at, at + 500)).toContain('void ensureTranscodeProbe()')
  })

  it('无转码能力提示：Hi10P 不再建议原生，改为换线/8-bit', () => {
    const at = PLAY.indexOf('function showNoTranscodeHint')
    expect(at).toBeGreaterThan(0)
    const body = PLAY.slice(at, at + 1200)
    expect(body).toContain('isHi10p')
    expect(body).toContain('换 8-bit')
    expect(body).toContain('switchLine(next.name, { auto: true })')
  })

  it('错误页在 Hi10P/原生不支持时去掉 native 死路按钮，文案不再提 TV 本机转码', () => {
    expect(PLAY).toContain("actions: nativeDead ? ['open_playback_guide', 'retry']")
    expect(PLAY).not.toContain('PC 装插件 / Docker / TV 本机执行')
  })
})

describe('运行时无音/无画检测范围', () => {
  it('非 HLS/DASH 渐进源都开启检测，但跨源直链按 CORS 安全条件决定是否采样', () => {
    expect(PLAY).toContain(':no-audio-fallback="true"')
    expect(PLAY).toContain(':no-video-fallback="true"')
    expect(PLAY).toContain(':no-audio-cors="canAudioProbeWithCors"')
    expect(PLAY).toContain('canAudioProbeWithCors')
  })

  it('VideoPlayer 在 noAudioCors=false 时不设 crossorigin，且跳过 WebAudio 采样', () => {
    expect(PLAYER).toContain('props.noAudioCors !== false')
    expect(PLAYER).toContain("if (props.noAudioCors === false) {\n        noAudioFired = true\n        return\n      }")
  })

  it('无画检测在没有原生桥时走转码，再不行换线/提示', () => {
    const at = PLAY.indexOf('function onNoVideo()')
    const body = PLAY.slice(at, at + 2200)
    expect(body).toContain('hasVideo === false')
    expect(body).toContain('tryLibraryTranscode')
    expect(body).toContain("showNoTranscodeHint('video')")
  })
})

describe('ffprobe 区分源无音轨与音轨解码失败', () => {
  it('后端 probeMedia 输出 hasAudio/hasVideo，Probe 解析填充', () => {
    expect(TRANSCODE).toContain('.put("hasVideo", cached.hasVideo)')
    expect(TRANSCODE).toContain('.put("hasAudio", cached.hasAudio)')
    expect(TRANSCODE).toContain('p.hasVideo = vcodec != null && !vcodec.isEmpty()')
    expect(TRANSCODE).toContain('p.hasAudio = acodec != null && !acodec.isEmpty()')
  })

  it('前端类型带 hasAudio/hasVideo，onNoAudio 命中源无音轨时不转码', () => {
    expect(LIB).toContain('hasVideo?: boolean')
    expect(LIB).toContain('hasAudio?: boolean')
    expect(PLAY).toContain('该片源本身没有音轨')
  })
})

describe('TV 原生播放器：DASH 源与音频能力死路修正', () => {
  it('引入 media3-exoplayer-dash 并在两处 buildSource 按 mpd 选择 DashMediaSource', () => {
    expect(TV_GRADLE).toContain("androidx.media3:media3-exoplayer-dash:1.4.1")
    for (const src of [NATIVE_ACT, EMBED_HOST]) {
      expect(src).toContain('import androidx.media3.exoplayer.dash.DashMediaSource;')
      expect(src).toContain('new DashMediaSource.Factory(factory)')
      expect(src).toContain('lower.contains(".mpd")')
      expect(src).toContain('lower.contains("type=mpd")')
    }
  })

  it('TV 原生音频能力明确不支持时，不再给出原生播放死路按钮', () => {
    expect(PLAY).toContain('nativeCanDecodeProbe(p && p.ok ? p : null, nativeCodecCaps())')
    expect(PLAY).toContain('showNativeUnsupportedHint')
    expect(PLAY).toContain('当前设备原生不支持该音轨')
    expect(PLAY).toContain('isHi10p(mediaProbe.value || {}) || !nativeCapsCanPlayProbe()')
    expect(PLAY).toContain('if (!nativeCapsCanPlayProbe()) {\n      // 记住的')
  })
})