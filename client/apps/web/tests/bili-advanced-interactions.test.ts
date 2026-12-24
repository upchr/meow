import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const WEB = join(__dirname, '..')
const ROOT = join(WEB, '..', '..', '..')
const read = (...p: string[]) => readFileSync(join(...p), 'utf8')

const PLAY = read(WEB, 'src', 'views', 'PlayView.vue')
const PLAYER = read(WEB, 'src', 'components', 'player', 'VideoPlayer.vue')
const DIALOG = read(WEB, 'src', 'components', 'bili', 'BiliAccountDialog.vue')
const DETAIL = read(WEB, 'src', 'views', 'DetailView.vue')
const TYPES = read(WEB, 'src', 'api', 'types.ts')
const MAIN = read(
  ROOT,
  'client',
  'apps',
  'tv',
  'app',
  'src',
  'main',
  'java',
  'com',
  'meow',
  'tv',
  'MainActivity.java',
)

describe('B 站播放进阶交互接线', () => {
  it('B 站续播在 DASH 初始化覆盖位置后补 seek', () => {
    expect(PLAY).toContain('function scheduleBiliResumeSeek')
    expect(PLAY).toContain('if (isBiliPlay.value) scheduleBiliResumeSeek(target)')
    expect(PLAY).toContain('biliResumeSeekSeq++')
    // 无弹幕/弹幕失败也不能把 B 站高能曲线清掉
    expect(PLAYER).toContain('function clearDanmakuHeat()')
    expect(PLAYER).toContain('if (props.biliPlay) {')
    expect(PLAYER).not.toContain('BILIDBG')
  })

it('B 站播放页用官方高能进度曲线替换弹幕热力', () => {
    expect(PLAY).toContain(':bili-energy="biliEnergy"')
    expect(PLAY).toContain(':bili-highlights="biliHighlights"')
    expect(TYPES).toContain('energy?: { stepSec: number; values: number[] }')
    expect(TYPES).toContain('highlights?: Array<{ from: number; to: number; content?: string }>')
    expect(PLAYER).toContain('highEnergyCurveData(props.biliEnergy, duration.value, 150)')
    expect(PLAYER).toContain('highEnergyHeatData(props.biliHighlights, duration.value, 150)')
    expect(PLAYER).toContain('if (props.biliPlay) {')
    expect(PLAYER).toContain('dmHeatIsEnergy')
    expect(PLAYER).toContain('· 高能')
  })

  it('长按 OK 一键三连：壳 550ms 长按钩子 + 页面 __meowTvLongOk', () => {
    expect(MAIN).toContain('OK_LONG_PRESS_MS = 550L')
    expect(MAIN).toContain('__meowTvLongOk')
    expect(MAIN).toContain('isBiliPlayPage()')
    expect(MAIN).toContain('ACTION_UP')
    expect(PLAY).toContain('__meowTvLongOk')
    expect(PLAY).toContain('onBiliLongOk')
    expect(PLAY).toContain('已一键三连')
  })

  it('进详情 / UP 空间返回续播：保存精确进度并在 applyResume 覆盖', () => {
    expect(PLAY).toContain('saveBiliReturnResume')
    expect(PLAY).toContain('readBiliReturnResume')
    expect(PLAY).toContain('pendingBiliReturnResume')
    expect(PLAY).toContain('label = \'继续播放\'')
    expect(PLAY).toContain('goBiliSpaceFromInfo')
    expect(PLAY).toContain('UP 空间')
  })

  it('B 站播放器返回逐层：子面板 → B 菜单 → 控制栏；详情返回恢复滚动焦点', () => {
    expect(PLAY).toContain('逐层关闭：B 站子面板 → B 菜单 → 控制栏 → 播放页')
    expect(PLAY).toContain('biliMenuOpen.value = true')
    expect(DETAIL).toContain('useReturnRestore(`detail:${site}:${id}`')
    expect(DETAIL).toContain('waitMs: 4000')
  })

  it('起播失败自动降档 + 设备编码过滤', () => {
    expect(PLAY).toContain('tryBiliAutoDowngrade')
    expect(PLAY).toContain('filterBiliQualities(raw, biliDeviceCodecCaps)')
    expect(PLAY).toContain('replaceBiliPlayUrlKeepingPosition')
    expect(PLAY).toContain('起播失败，已自动降到')
    expect(DIALOG).toContain('v-for="c in codecOptions"')
    expect(DIALOG).toContain('当前设备不支持')
  })

  it('后端高能来自 pbp 曲线/player v2 view_points，画质带 codecs', () => {
    const API = read(ROOT, 'server', 'drpy', 'bili-api.js')
    expect(API).toContain('https://bvc.bilivideo.com')
    expect(API).toContain('fetchPbpEnergy')
    expect(API).toContain('pbpEnergy ? { energy: pbpEnergy }')
    expect(API).toContain('Number(x.type) !== 1')
    expect(API).toContain('highlights: playInfo.highlights')
    expect(API).toContain('codecs: Array.from(qnCodecs.get(id) || [])')
    expect(API).toContain('codec: String(cfg.codec || \'auto\')')
  })
})