import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseDanmakuXml } from '@/components/player/danmaku'

const WEB = join(__dirname, '..')
const ROOT = join(WEB, '..', '..', '..')
const read = (...p: string[]) => readFileSync(join(...p), 'utf8')
const PLAY = read(WEB, 'src', 'views', 'PlayView.vue')
const PLAYER = read(WEB, 'src', 'components', 'player', 'VideoPlayer.vue')
const DETAIL = read(WEB, 'src', 'views', 'DetailView.vue')
const PREFS = read(WEB, 'src', 'stores', 'prefs.ts')
const API = read(ROOT, 'server', 'drpy', 'bili-api.js')

describe('B 站官方片头片尾（并入通用跳过逻辑）', () => {
  it('后端解析官方 PGC season skip 与 view_points type=3，返回 skips（毫秒）', () => {
    expect(API).toContain('function pgcEpisodeSkips')
    expect(API).toContain('function fetchPgcSkips')
    expect(API).toContain('Number(x.type) !== 3')
    expect(API).toContain('skipField')
    expect(API).toContain("type: 'opening'")
    expect(API).toContain("type: 'ending'")
  })

  it('官方标记直接交给播放器现有跳过倒计时，不再弹独立沿用条', () => {
    expect(PLAY).toContain(':spider-intro="spiderSkip.openingEnd"')
    expect(PLAY).toContain(':spider-intro-start="spiderSkip.openingStart"')
    expect(PLAY).toContain(':spider-outro-at="spiderSkip.endingStart"')
    expect(PLAY).not.toContain('biliSkipPrompt')
    expect(PLAY).not.toContain('bili-skip-prompt')
    expect(PLAYER).not.toContain('data-bili-skip-prompt')
    expect(PLAYER).not.toContain('检测到 B 站片头片尾，是否沿用？')
  })

  it('播放器保留跳片头起点判定（B 站 PGC 冷开场不误剪）', () => {
    expect(PLAYER).toContain('spiderIntroStart?: number')
    expect(PLAYER).toContain('currentTime.value >= skipIntroStart.value')
  })

  it('B 弹框内提供「是否接收 B 站片头片尾」开关，持久化到 prefs', () => {
    expect(PREFS).toContain('biliOfficialSkip: boolean')
    expect(PREFS).toContain('biliOfficialSkip: true')
    expect(PLAY).toContain('const biliOfficialSkip = ref(prefs.biliOfficialSkip !== false)')
    expect(PLAY).toContain('data-bili-menu-skip')
    expect(PLAY).toContain('function toggleBiliOfficialSkip')
    expect(PLAY).toContain("setPref('biliOfficialSkip', biliOfficialSkip.value)")
    expect(PLAY).toContain('if (isBiliPlay.value && !biliOfficialSkip.value)')
    expect(PLAY).toContain('{{ biliOfficialSkip ? \'接收\' : \'不接收\' }}')
  })

  it('B 站续播提示等 seek 真正落点后才显示', () => {
    expect(PLAY).toContain('let pendingResumeTip')
    expect(PLAY).toContain('function showResumeTip')
    expect(PLAY).toContain('pendingResumeTip = { at: target, label }')
    expect(PLAY).toContain('if (tip) showResumeTip(tip.at, tip.label)')
    expect(PLAY).not.toContain('resumeTip.value = { at: target, label }')
  })
})

describe('B 站弹幕权重过滤（XML p 第 9 项）', () => {
  it('解析 p 第 9 项为 weight；w 属性优先', () => {
    const xml =
      '<?xml version="1.0"?><i><d p="1.50000,1,25,16777215,1760172763,0,3200c335,1955229868740532224,10">666</d>' +
      '<d p="2.0,1,25,16777215,1760172763,0,abc,123,3" w="8">加权</d></i>'
    const list = parseDanmakuXml(xml)
    expect(list).toHaveLength(2)
    expect(list[0].weight).toBe(10)
    expect(list[1].weight).toBe(8)
  })

  it('prefs 默认不过滤，可设 0-10；播放器按权重过滤并提供入口', () => {
    expect(PREFS).toContain('biliDmMinWeight: number')
    expect(PREFS).toContain('biliDmMinWeight: 0')
    expect(PREFS).toContain('Math.max(0, Math.min(10, Math.round(w)))')
    expect(PLAYER).toContain('Number(x.weight || 0) < minW')
    expect(PLAYER).toContain('function setBiliDmMinWeight')
    expect(PLAYER).toContain('data-bili-dm-weight')
    expect(PLAYER).toContain('屏蔽等级')
  })
})

describe('PGC 相关推荐（同系列 seasons）', () => {
  it('详情/播放页都支持 ss/ep，点击其他季进详情', () => {
    expect(DETAIL).toContain('ss\\d+|ep\\d+')
    expect(PLAY).toContain('curBiliPgcEp')
    expect(PLAY).toContain('biliRelatedTarget')
    expect(PLAY).toContain('`ep${curBiliPgcEp.value}`')
    expect(PLAY).toContain('v-if="biliRelatedTarget"')
    expect(PLAY).toContain('if (/^(?:ss|ep)\\d+$/i.test(id))')
    expect(API).toContain("if (/^(?:ss|ep)\\d+$/i.test(raw))")
    expect(API).toContain('season_title')
  })
})