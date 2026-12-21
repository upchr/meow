import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * 安卓 TV 壳装在手机竖屏：顶部挖孔安全区（2026-12-21 用户反馈）。
 *
 * 小米 15 Pro 装 TV APK：全屏沉浸 + 默认 layoutInDisplayCutoutMode，
 * 窗口被系统放到挖孔下方，顶部露出一条纯黑窗口底；iOS WKWebView 铺满
 * 全屏 + env 安全区没有这条。修法：原生铺进 cutout，把 cutout 高度换算成
 * CSS px 写成 --meow-safe-top 注入页面（不依赖仅 M136+ 才有的 WebView env）。
 */
const REPO = join(__dirname, '..', '..', '..', '..')
const MAIN = readFileSync(
  join(REPO, 'client', 'apps', 'tv', 'app', 'src', 'main', 'java', 'com', 'meow', 'tv', 'MainActivity.java'),
  'utf8',
)

describe('TV 安卓竖屏挖孔安全区', () => {
  it('允许窗口铺进挖孔（API 30+ ALWAYS，28–29 SHORT_EDGES）并用 LAYOUT_FULLSCREEN 满屏', () => {
    expect(MAIN).toContain('layoutInDisplayCutoutMode')
    expect(MAIN).toContain('LAYOUT_IN_DISPLAY_CUTOUT_MODE_ALWAYS')
    expect(MAIN).toContain('LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES')
    expect(MAIN).toContain('installDisplayCutoutSupport();')
    expect(MAIN).toContain('SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN')
    expect(MAIN).toContain('setDecorFitsSystemWindows(false)')
  })

  it('cutout 物理像素按 density 换算成 CSS px 再注入 --meow-safe-top', () => {
    expect(MAIN).toContain('--meow-safe-top')
    expect(MAIN).toContain('getDisplayMetrics().density')
    expect(MAIN).toContain('getSafeInsetTop()')
  })

  it('首次可见 / 加载完成 / 旋转后都会补注入', () => {
    const commit = MAIN.slice(MAIN.indexOf('onPageCommitVisible(WebView view'), MAIN.indexOf('onPageCommitVisible(WebView view') + 260)
    expect(commit).toContain('injectSafeTop()')
    const finished = MAIN.slice(MAIN.indexOf('public void onPageFinished(WebView view'), MAIN.indexOf('public void onPageFinished(WebView view') + 1100)
    expect(finished).toContain('injectSafeTop()')
    const config = MAIN.slice(MAIN.indexOf('public void onConfigurationChanged'), MAIN.indexOf('public void onConfigurationChanged') + 500)
    expect(config).toContain('refreshSafeTopInset()')
  })
})