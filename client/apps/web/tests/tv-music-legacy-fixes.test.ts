import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * 2027-01-01 音乐模块 TV / 老内核修复契约。
 *
 * 这些都是投影仪（WebView 66）与 MuMu 实机审计里暴露的问题：
 *   - KTV 全屏后 .ktv-stage 变 fixed，pinnedCache 还是 non-fullscreen 的 false
 *     → 顶栏左右键候选为空直接 return false，焦点被困。
 *   - 播放进度 <input type=range> 没写 step，读 el.step 得到原生默认 1
 *     → 每次按键只 seek 1ms。
 *   - 列表最后一行被 fixed 迷你播放条盖住，下键够不到迷你条。
 *   - 点歌台列表滚到底后，滚出容器的行坐标叠到搜索框/顶栏上，顶栏
 *     「已点 / 关闭」拿不到焦点。
 *   - 老内核（Chrome 66）不认 inset / @supports / aspect-ratio，导致
 *     播放台氛围层消失、KTV 非全屏舞台被拉成 2.54:1 扁条。
 */
const REPO = join(__dirname, '..', '..', '..', '..')
const NAV = join(REPO, 'client', 'apps', 'tv', 'app', 'src', 'main', 'assets', 'tv-nav.js')
const APP = join(REPO, 'client', 'apps', 'web', 'src', 'App.vue')
const MUSIC = join(REPO, 'client', 'apps', 'web', 'src', 'views', 'MusicView.vue')
const MINI = join(REPO, 'client', 'apps', 'web', 'src', 'components', 'music', 'MusicMiniBar.vue')
const KTV = join(REPO, 'client', 'apps', 'web', 'src', 'components', 'music', 'KtvStage.vue')

function fnBody(src: string, signature: string): string {
  const at = src.indexOf(signature)
  if (at < 0) throw new Error(`缺少 ${signature}`)
  const open = src.indexOf('{', at)
  let depth = 0
  for (let i = open; i < src.length; i++) {
    if (src[i] === '{') depth++
    else if (src[i] === '}') {
      depth--
      if (depth === 0) return src.slice(open, i + 1)
    }
  }
  throw new Error(`${signature} 未闭合`)
}

describe('tv-nav 音乐模块修复契约', () => {
  const nav = readFileSync(NAV, 'utf8')

  it('invalidateItemsCache 必须同时清掉 pinnedCache', () => {
    const body = fnBody(nav, 'function invalidateItemsCache(')
    expect(body, 'pinnedCache 未随 items 缓存失效 → KTV 全屏焦点被困').toContain('pinnedCache = null')
  })

  it('adjustRange 按显式 step 属性计算步长，不用原生默认 1', () => {
    const body = fnBody(nav, 'function adjustRange(')
    expect(body, '仍直接读 el.step（无 step 时恒为 1ms）').not.toContain('parseFloat(el.step)')
    expect(body, '没有读 getAttribute(step)').toContain("getAttribute('step')")
    expect(body, "没有处理 step='any'").toContain("'any'")
    expect(body, '没有 1/20 量程兜底').toContain('(max - min) / 20')
  })

  it('滚动时为底部常驻操作条让位', () => {
    expect(nav, '没有底部 dock 高度计算').toContain('function bottomDockInset(')
    const body = fnBody(nav, 'function scrollIntoViewWithin(')
    expect(body, '没有调用 bottomDockInset').toContain('bottomDockInset(el)')
    expect(body, '窗口滚动没有扣掉 dock 高度').toContain('window.innerHeight - pad - dockInset')
    expect(nav, '没有识别 data-tv-dock').toContain('[data-tv-dock="bottom"]')
    expect(readFileSync(MINI, 'utf8'), '迷你播放条没有声明为底部 dock').toContain('data-tv-dock="bottom"')
  })

  it('被滚动容器裁掉的候选投影回裁剪边界，不和容器外控件抢焦点', () => {
    expect(nav, '没有 navRect 裁剪投影').toContain('function navRect(')
    const scan = fnBody(nav, 'function scanImpl(')
    expect(scan, 'scanImpl 仍直接用原始矩形').not.toContain('var b = el.getBoundingClientRect()')
    expect(scan, 'scanImpl 没有使用 navRect').toContain('var b = navRect(el)')
  })
})

describe('音乐视图 TV 焦点与老内核降级契约', () => {
  it('TV 下播放进度 input 不能保持 opacity:0，且进度条有可聚焦高度', () => {
    const src = readFileSync(MUSIC, 'utf8')
    const at = src.indexOf("html[data-tv='1'] .now-progress > input")
    expect(at, '缺少 TV 进度条可聚焦样式').toBeGreaterThan(-1)
    const block = src.slice(at, at + 420)
    expect(block, 'TV 进度条仍未恢复可见').toContain('opacity: 1')
    expect(block, '没有去掉原生滑块外观').toContain('-webkit-appearance: none')
    expect(src).toContain("html[data-tv='1'] .now-progress {")
  })

  it('音乐模块样式不使用老内核不支持的 inset 简写', () => {
    const music = readFileSync(MUSIC, 'utf8')
    const mini = readFileSync(MINI, 'utf8')
    expect(music).not.toMatch(/\binset\s*:/)
    expect(mini).not.toMatch(/\binset\s*:/)
  })

  it('音乐页 sticky 顶栏要计入滚动让位，且聚焦顶栏内控件时不触发窗口滚动', () => {
    const nav = readFileSync(NAV, 'utf8')
    const sticky = fnBody(nav, 'function stickyTopHeight(')
    expect(sticky, 'stickyTopHeight 没有计入 .music-head').toContain(".querySelector('.music-head')")
    const body = fnBody(nav, 'function scrollIntoViewWithin(')
    expect(body, '滚动逻辑没有识别 .music-head 内部控件').toContain(".closest('.music-head')")
  })

  it('扫码预览 video 在老内核用固定高度，压过 padding-top 占位兜底', () => {
    const src = readFileSync(join(REPO, 'client', 'apps', 'web', 'src', 'components', 'music', 'KtvRemotePanel.vue'), 'utf8')
    const at = src.indexOf("html[data-legacy-css='1'] .krr-qr-scan-video")
    expect(at, '缺少扫码 video 的老内核高度覆盖').toBeGreaterThan(-1)
    const block = src.slice(at, at + 180)
    expect(block).toContain('height: 15rem !important')
    expect(block).toContain('padding-top: 0 !important')
  })

  it('KTV 非全屏舞台：基础规则自带老内核 16:9 兜底，现代 @supports 再覆盖', () => {
    const src = readFileSync(KTV, 'utf8')
    const baseAt = src.indexOf('.ktv-stage:not(.is-setup):not(.is-fullscreen) {')
    expect(baseAt).toBeGreaterThan(-1)
    const base = src.slice(baseAt, baseAt + 500)
    expect(base, '老内核没有按 78vh 反推 16:9 宽度').toContain('width: 138.67vh')
    expect(base, '基础高度没对齐 78vh').toContain('height: 78vh')
    const supportAt = src.indexOf('@supports (aspect-ratio: 16 / 9)')
    expect(supportAt).toBeGreaterThan(baseAt)
    const sup = src.slice(supportAt, supportAt + 360)
    expect(sup, '@supports 覆盖没有把宽度恢复为 100%').toContain('width: 100%')
  })
})

describe('2027-01-02 KTV TS 初始化 / TV 返回键 / 迷你条契约', () => {
  it('KTV TS 播放器用 hls.js 默认导出直接构造，不能再 new Hls.default', () => {
    const ktv = readFileSync(KTV, 'utf8')
    expect(ktv, '仍在 new Hls.default → 动态 import 后必然抛初始化失败').not.toContain('new Hls.default')
    expect(ktv, '没有用默认导出类构造 hls.js').toContain('new Hls({')
    expect(ktv, '没有声明 TS 原生播放兜底').toContain('playNativeTs')
    expect(ktv, '原生 TS 兜底仍未检查 video/mp2t').toContain('video/mp2t')
  })

  it('音乐模块返回键：第一次提示，第二次才 replace 回首页', () => {
    const music = readFileSync(MUSIC, 'utf8')
    const body = fnBody(music, 'function handleMusicTvBack(')
    expect(body, '第一下没有提示').toContain('再按一次返回首页')
    expect(body, '第二下没有回首页').toContain("router.replace({ name: 'home' })")
    expect(body, '没有确认时间窗判断').toContain('lastMusicBackAt')
    const mounted = fnBody(music, 'onMounted(async () => {')
    expect(mounted, '挂载时没有注册 TV 页面返回钩子').toContain('__meowTvPageBack')
    expect(mounted, '注册后没有通知 App 重判返回归属').toContain("dispatchEvent(new Event('meow:tv-pageback'))")
    const unmount = fnBody(music, 'onBeforeUnmount(() => {')
    expect(unmount, '卸载时没有清理音乐页返回钩子').toContain('__meowTvPageBack')
  })

  it('TV 离开音乐模块后不显示底部音乐迷你条', () => {
    const app = readFileSync(APP, 'utf8')
    expect(app, '缺少 TV 迷你条显隐计算').toContain('showMusicMiniBar')
    expect(app, 'TV 没有限定仅音乐模块显示').toContain('(!isTv || isMusic.value)')
    expect(app, '模板仍无条件渲染迷你条').toContain('<MusicMiniBar v-if="showMusicMiniBar" />')
  })
})
