import { describe, it, expect, vi, afterEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { hasLiveWebOpener, openLiveWebPage, setTvLiveWebCursorStep } from '../src/api/nativeBridge'

/**
 * 网页直播频道（直播订阅里的 HTML 页面源）接线门禁（2026-12-24）。
 *
 * 约束：
 *   1. 配置仍然走现有直播源入口，不加导航/菜单；
 *   2. TV 用端内 LiveWebActivity，iOS 用 SFSafariViewController，桌面复用 desktop_open_url；
 *   3. 静态 .html 或嗅探到 text/html 走网页频道，且不进坏台看门狗；
 *   4. 普通浏览器退化为错误浮层上的 target=_blank 按钮；
 *   5. 网页入口只接受 http(s)。
 */
const ROOT = join(__dirname, '..', '..', '..', '..')
const read = (...p: string[]) => readFileSync(join(...p), 'utf8')

const LIVE_VIEW = read(ROOT, 'client/apps/web/src/views/LiveView.vue')
const BRIDGE = read(ROOT, 'client/apps/web/src/api/nativeBridge.ts')
const TV_ACT = read(
  ROOT,
  'client/apps/tv/app/src/main/java/com/meow/tv/LiveWebActivity.java',
)
const TV_BRIDGE = read(
  ROOT,
  'client/apps/tv/app/src/main/java/com/meow/tv/TvBridge.java',
)
const MANIFEST = read(ROOT, 'client/apps/tv/app/src/main/AndroidManifest.xml')
const IOS_WEBVIEW = read(ROOT, 'client/apps/ios/Meow/WebView.swift')
const IOS_BOOT = read(ROOT, 'client/apps/ios/Meow/Bootstrap.swift')
const GUIDE = read(ROOT, 'site/docs/guide/vod-live.md')
const API_SERVER = read(ROOT, 'server/host/src/shared/ApiServer.java')
const SETTINGS = read(ROOT, 'client/apps/web/src/views/SettingsView.vue')
const PREFS = read(ROOT, 'client/apps/web/src/stores/prefs.ts')

const w = window as unknown as Record<string, unknown>

afterEach(() => {
  delete w.meowTv
  delete w.meowIos
})

describe('网页频道：前端路由与配置入口', () => {
  it('静态 .html/.htm/.xhtml 与嗅探到 text/html 都进 openWebChannel', () => {
    expect(LIVE_VIEW).toContain('function isHtmlPageUrl')
    expect(LIVE_VIEW).toMatch(/\\.\(\?:html\?\|xhtml\)/)
    expect(LIVE_VIEW).toContain('if (webviewMarked || isHtmlPageUrl(openUrl))')
    expect(LIVE_VIEW).toContain("ct.includes('text/html')")
    expect(LIVE_VIEW).toContain("await openWebChannel(url)")
  })

  it('支持 Newbox 的 webview:// 前缀：剥前缀打开，同时保留原始地址匹配线路', () => {
    expect(LIVE_VIEW).toContain('function stripWebviewScheme')
    expect(LIVE_VIEW).toContain('function isWebviewChannelUrl')
    expect(LIVE_VIEW).toContain("url.replace(/^webview:\\/\\//i, '').trim()")
    expect(LIVE_VIEW).toContain('void openWebChannel(openUrl, url)')
    expect(LIVE_VIEW).toContain('void openWebChannel(u, webPageActiveUrl.value || u)')
  })

  it('网页频道不进坏台看门狗：openWebChannel 内不调 armBadChannelWatchdog', () => {
    const start = LIVE_VIEW.indexOf('async function openWebChannel')
    const end = LIVE_VIEW.indexOf('function switchUrl', start)
    expect(start).toBeGreaterThan(0)
    expect(end).toBeGreaterThan(start)
    const body = LIVE_VIEW.slice(start, end)
    expect(body).not.toContain('armBadChannelWatchdog')
    expect(body).toContain('stopMedia()')
    expect(body).toContain("recoveryAction.value = 'open-web'")
  })

  it('未知地址嗅探期间不启动看门狗，嗅探完再 startLivePlayback', () => {
    const start = LIVE_VIEW.indexOf('function switchUrl')
    const end = LIVE_VIEW.indexOf('/**\n * 坏台自动跳', start)
    const body = LIVE_VIEW.slice(start, end)
    expect(body).toContain('const ct = await sniffLiveType(src)')
    expect(body).toContain('startLivePlayback(v)')
    // 公共看门狗只在 startLivePlayback 里统一调用，switchUrl 本身不直接 arm
    expect(body).not.toContain('armBadChannelWatchdog()')
    const helperStart = LIVE_VIEW.indexOf('function startLivePlayback')
    const helperEnd = LIVE_VIEW.indexOf('/** 一眼能看出的静态网页地址', helperStart)
    expect(LIVE_VIEW.slice(helperStart, helperEnd)).toContain('armBadChannelWatchdog()')
  })

  it('普通浏览器错误浮层给 target=_blank 兜底，原生端点按钮重新打开', () => {
    expect(LIVE_VIEW).toContain(':href="webPageUrl"')
    expect(LIVE_VIEW).toContain('target="_blank"')
    expect(LIVE_VIEW).toContain('在浏览器打开')
    expect(LIVE_VIEW).toContain('打开网页播放器')
    expect(LIVE_VIEW).toContain("recoveryAction === 'open-web'")
    expect(LIVE_VIEW).toContain('openLiveWebPage(url, current.value?.name')
  })

  it('后端 parsePlaylist 接受并保留 webview://http(s) 网页频道条目', () => {
    expect(API_SERVER).toContain('isPlayableLiveUrl(channelUrl)')
    expect(API_SERVER).toContain('private static boolean isPlayableLiveUrl(String url)')
    expect(API_SERVER).toContain('u.startsWith("webview://http://")')
    expect(API_SERVER).toContain('u.startsWith("webview://https://")')
  })

  it('guide 说明沿用现有直播源入口，不新增导航', () => {
    expect(GUIDE).toContain('Newbox_webview.txt')
    expect(GUIDE).toContain('设置 →「直播源」')
    expect(GUIDE).toContain('live.ottiptv.cc')
    expect(GUIDE).toContain('没有新增菜单')
  })
})

describe('网页频道：各端原生出口接线', () => {
  it('TV：LiveWebActivity exported=false + 原生桥方法 + Manifest 注册', () => {
    expect(TV_ACT).toContain('public class LiveWebActivity extends Activity')
    expect(TV_ACT).toContain('setMixedContentMode(WebSettings.MIXED_CONTENT_ALWAYS_ALLOW)')
    expect(TV_ACT).toContain('setMediaPlaybackRequiresUserGesture(false)')
    expect(TV_ACT).toContain('exitCustomView()')
    expect(TV_ACT).toContain('KEYCODE_BACK')
    expect(TV_ACT).toContain('onBackPressed()')
    expect(TV_BRIDGE).toContain('public boolean openLiveWeb(String url, String title)')
    expect(TV_BRIDGE).toContain('public boolean openLiveWebThemed(String url, String title, String accentHex, String backLabel)')
    expect(TV_BRIDGE).toContain('LiveWebActivity.open(activity, url, title, accentHex, backLabel)')
    expect(TV_ACT).toContain('public static boolean open(Activity from, String url, String title,')
    expect(TV_ACT).toContain('EXTRA_ACCENT')
    expect(TV_ACT).toContain('EXTRA_BACK_LABEL')
    expect(MANIFEST).toContain('android:name=".LiveWebActivity"')
    const at = MANIFEST.indexOf('android:name=".LiveWebActivity"')
    expect(MANIFEST.slice(at, at + 260)).toContain('android:exported="false"')
  })

  it('TV 网页页：方向键驱动虚拟鼠标指针，OK 键点击当前指针位置', () => {
    expect(TV_ACT).toContain('class CursorView extends View')
    expect(TV_ACT).toContain('public boolean dispatchKeyEvent(KeyEvent event)')
    expect(TV_ACT).toContain('KeyEvent.KEYCODE_DPAD_LEFT')
    expect(TV_ACT).toContain('KeyEvent.KEYCODE_DPAD_CENTER')
    expect(TV_ACT).toContain('web.dispatchTouchEvent(down)')
    expect(TV_ACT).toContain('window.__meowTvCursorMove')
    expect(TV_ACT).toContain("'mouseover'")
    expect(TV_ACT).toContain("'mousemove'")
    expect(GUIDE).toContain('围巾小熊')
    // 美化：概念稿三态围巾小熊（正常坐姿/悬浮举爪/点击趴地涟漪），围巾耳内跟随主题强调色
    expect(TV_ACT).toContain('R.drawable.tv_cursor_bear_normal')
    expect(TV_ACT).toContain('R.drawable.tv_cursor_bear_hover')
    expect(TV_ACT).toContain('R.drawable.tv_cursor_bear_click')
    expect(TV_ACT).toContain('recolorAccent(raw, accent)')
    expect(TV_ACT).toContain('setHovering')
    expect(TV_ACT).toContain('setShadowLayer')
    expect(TV_ACT).toContain('new CursorView(this, CURSOR_PAD_DP, accentColor)')
    expect(TV_ACT).toContain('withAlpha(accent,')
    expect(TV_ACT).toContain('drawSprite(canvas, bearNormal')
    expect(TV_ACT).toContain('drawSprite(canvas, bearHover')
    expect(TV_ACT).toContain('drawSprite(canvas, bearClick')
    expect(TV_ACT).toContain('playClickRipple')
    expect(TV_ACT).toContain('KEYCODE_CHANNEL_DOWN')
    expect(TV_ACT).toContain('KEYCODE_PAGE_DOWN')
    // 虚拟鼠标贴边自动滚动 + 返回键先退网页上一页
    expect(TV_ACT).toContain('window.__meowTvCursorScroll')
    expect(TV_ACT).toContain('private void scrollWebBy')
    expect(TV_ACT).toContain('scrollWebBy(atBottom ? delta : -delta)')
    expect(TV_ACT).toContain('web.canGoBack()')
    expect(TV_ACT).toContain('private void goBackOrFinish()')
    expect(TV_ACT).toContain('web.goBack()')
    // 长按返回直接回猫窝；短按未到根时提示可长按
    expect(TV_ACT).toContain('onKeyLongPress')
    expect(TV_ACT).toContain('finishToMeow()')
    expect(TV_ACT).toContain('长按返回键返回猫窝主界面')
    expect(GUIDE).toContain('长按返回键')
    expect(BRIDGE).toContain('getComputedStyle(document.documentElement)')
    expect(BRIDGE).toContain("getPropertyValue('--color-accent')")
  })

  it('设置页「看《…》说明」：TV 横屏用端内网页 + 虚拟鼠标，竖屏/老壳保留复制兜底', () => {
    const at = SETTINGS.indexOf('async function openExternal')
    const body = SETTINGS.slice(at, at + 1600)
    expect(body).toContain('if (isLandscapeViewport() && hasLiveWebOpener())')
    expect(body).toContain("await openLiveWebPage(url, what, '设置')")
    expect(body).toContain('if (mode === \'tv\') return')
    expect(body).toContain('已复制${what}，可在手机上打开')
    expect(SETTINGS).toContain('openGuideDoc(url: string)')
    expect(SETTINGS).toContain("void openExternal(url, '教程地址')")
  })

  it('TV 横屏设置：直播源区按设备形态显示鼠标步伐配置并同步原生', () => {
    expect(SETTINGS).toContain("import { isLandscapeViewport } from '@/compat/deviceForm'")
    expect(SETTINGS).toContain('const tvWebCursorSettingOn = ref(tvMode && isLandscapeViewport())')
    expect(SETTINGS).toContain('v-if="tvWebCursorSettingOn"')
    expect(SETTINGS).toContain('鼠标步伐')
    expect(SETTINGS).toContain('liveCursorStepOptions')
    expect(SETTINGS).toContain('setTvLiveWebCursorStep(step)')
    expect(PREFS).toContain('liveWebCursorStep: number')
    expect(PREFS).toContain('liveWebCursorStep: 24')
    expect(PREFS).toContain('[12, 24, 36, 48].includes(out.liveWebCursorStep)')
    expect(TV_BRIDGE).toContain('public void setLiveWebCursorStep(int stepDp)')
    expect(TV_ACT).toContain('public static void saveCursorStepDp')
    expect(TV_ACT).toContain('KEY_CURSOR_STEP_DP')
  })

  it('iOS：SafariServices + liveWeb 消息 + Bootstrap 注入', () => {
    expect(IOS_WEBVIEW).toContain('import SafariServices')
    expect(IOS_WEBVIEW).toContain('case "liveWeb"')
    expect(IOS_WEBVIEW).toContain('SFSafariViewController(url: u)')
    expect(IOS_WEBVIEW).toContain('scheme == "http" || scheme == "https"')
    expect(IOS_BOOT).toContain('window.meowIos.liveWeb=true')
    expect(IOS_BOOT).toContain('window.meowIos.openLiveWeb=function(o)')
  })

  it('桌面复用 desktop_open_url，不新增壳命令', () => {
    expect(BRIDGE).toContain("tauriInvoke<void>('desktop_open_url', { url: u })")
    expect(BRIDGE).toContain('export function hasLiveWebOpener')
    expect(BRIDGE).toContain('export async function openLiveWebPage')
  })
})

describe('网页频道：桥能力探测与调用', () => {
  it('TV 壳：优先走带主题色的 openLiveWebThemed，老壳退回两参 openLiveWeb', async () => {
    const themed = vi.fn(() => true)
    w.meowTv = { openLiveWeb: vi.fn(), openLiveWebThemed: themed }
    document.documentElement.style.setProperty('--color-accent', '#e88a68')
    expect(hasLiveWebOpener()).toBe(true)
    expect(await openLiveWebPage('https://www.yangshipin.cn/tv/home?pid=600001859', '央视频')).toBe('tv')
    expect(themed).toHaveBeenCalledWith(
      'https://www.yangshipin.cn/tv/home?pid=600001859', '央视频', '#e88a68', '直播')
    expect(await openLiveWebPage('https://upchr.github.io/meow/guide/vod-live', '教程地址', '设置')).toBe('tv')
    expect(themed).toHaveBeenLastCalledWith(
      'https://upchr.github.io/meow/guide/vod-live', '教程地址', '#e88a68', '设置')

    document.documentElement.style.removeProperty('--color-accent')
    const old = vi.fn(() => true)
    w.meowTv = { openLiveWeb: old }
    expect(await openLiveWebPage('https://www.yangshipin.cn/tv/home?pid=600001859', '央视频')).toBe('tv')
    expect(old).toHaveBeenCalledWith('https://www.yangshipin.cn/tv/home?pid=600001859', '央视频')
  })

  it('iOS 壳 liveWeb + openLiveWeb 同时存在才可用，走 ios 出口', async () => {
    const fn = vi.fn(() => true)
    w.meowIos = { liveWeb: true, openLiveWeb: fn }
    expect(hasLiveWebOpener()).toBe(true)
    expect(await openLiveWebPage('https://www.gdtv.cn/tvChannelDetail/43', '广东台')).toBe('ios')
    expect(fn).toHaveBeenCalledWith({ url: 'https://www.gdtv.cn/tvChannelDetail/43', title: '广东台' })

    w.meowIos = { liveWeb: false, openLiveWeb: fn }
    expect(hasLiveWebOpener()).toBe(false)
    expect(await openLiveWebPage('https://www.gdtv.cn/tvChannelDetail/43')).toBe('browser')
  })

  it('老 TV 壳没有 openLiveWeb → 浏览器兜底；非法 scheme 直接拒绝', async () => {
    w.meowTv = { nativePlayerAvailable: () => true }
    expect(hasLiveWebOpener()).toBe(false)
    expect(await openLiveWebPage('https://example.com/live.html')).toBe('browser')
    expect(await openLiveWebPage('javascript:alert(1)')).toBe('browser')
    expect(await openLiveWebPage('file:///etc/passwd')).toBe('browser')
  })

  it('TV 鼠标步伐同步：有桥时按 8..64dp 夹紧，老壳无方法静默跳过', () => {
    const fn = vi.fn()
    w.meowTv = { setLiveWebCursorStep: fn }
    setTvLiveWebCursorStep(36)
    expect(fn).toHaveBeenCalledWith(36)
    setTvLiveWebCursorStep(999)
    expect(fn).toHaveBeenLastCalledWith(64)
    w.meowTv = {}
    expect(() => setTvLiveWebCursorStep(24)).not.toThrow()
  })
})