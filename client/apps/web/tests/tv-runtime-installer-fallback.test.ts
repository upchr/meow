import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * #15 TV 运行时安装兜底回归门禁（2027-01-01 群反馈）。
 *
 * 现象：TCL 等电视上点「下载并安装」后没反应，前端把原生失败返回值吞了；
 * 部分定制 ROM 只藏 ACTION_VIEW 安装入口，但系统仍支持旧式 ACTION_INSTALL_PACKAGE；
 * 缓存目录里的 apk 用户又拿不到。
 *
 * 约定：
 *   ① 原生 install 依次尝试 ACTION_VIEW → ACTION_INSTALL_PACKAGE，失败原因透给前端；
 *   ② 暴露 appUpdateExport，把已下载校验过的 apk 复到公共「下载」目录；
 *   ③ 设置页显示原生真实原因，提供「导出安装包」按钮（Node / Python 运行时都支持）；
 *   ④ 文档同步说明。
 */
const REPO = join(__dirname, '..', '..', '..', '..')
function read(...parts: string[]): string {
  return readFileSync(join(REPO, ...parts), 'utf8').replace(/\r\n/g, '\n')
}

const updater = read('client', 'apps', 'tv', 'app', 'src', 'main', 'java', 'com', 'meow', 'tv', 'AppUpdater.java')
const bridge = read('client', 'apps', 'tv', 'app', 'src', 'main', 'java', 'com', 'meow', 'tv', 'TvBridge.java')
const manifest = read('client', 'apps', 'tv', 'app', 'src', 'main', 'AndroidManifest.xml')
const settings = read('client', 'apps', 'web', 'src', 'views', 'SettingsView.vue')
const docs = read('site', 'docs', 'ecosystem', 'runtime-module.md')

describe('原生：系统安装器与导出兜底', () => {
  it('install 先 VIEW 再 ACTION_INSTALL_PACKAGE，两个都 resolveActivity 失败才报没有安装器', () => {
    const installAt = updater.indexOf('public static String install(Activity a)')
    expect(installAt).toBeGreaterThan(-1)
    const body = updater.slice(installAt, updater.indexOf('public static String exportApk', installAt))
    expect(body).toContain('Intent.ACTION_VIEW')
    expect(body).toContain('Intent.ACTION_INSTALL_PACKAGE')
    expect(body).toContain('resolveActivity')
    expect(body).toContain('FLAG_GRANT_READ_URI_PERMISSION')
    // 两个 action 都失败才返回没有安装器
    expect(body).toContain('installed == null')
    // 正常设备必须优先走原来的 ACTION_VIEW，第二个 action 只作兜底
    expect(body.indexOf('Intent.ACTION_VIEW')).toBeLessThan(body.indexOf('Intent.ACTION_INSTALL_PACKAGE'))
    expect(body).toContain('if (ri != null)')
    expect(body).toContain('return "ok"')
  })

  it('manifest 的 <queries> 声明了 INSTALL_PACKAGE，否则 Android 11+ 的 resolveActivity 永远 null', () => {
    expect(manifest).toContain('android.intent.action.INSTALL_PACKAGE')
    expect(manifest).toContain('application/vnd.android.package-archive')
  })

  it('exportApk 只导缓存目录内文件；Android 10+ 写 MediaStore.Downloads，返回 ok|路径', () => {
    const at = updater.indexOf('public static String exportApk(Activity a, String kind)')
    expect(at).toBeGreaterThan(-1)
    const body = updater.slice(at)
    expect(body).toContain('getCanonicalPath()')
    expect(body).toContain('getCacheDir()')
    expect(body).toContain('MediaStore.Downloads.EXTERNAL_CONTENT_URI')
    expect(body).toContain('Environment.DIRECTORY_DOWNLOADS')
    expect(body).toContain('"ok|"')
    expect(body).toContain('还没有下载好的安装包')
    expect(body).toContain('resolveExportableApk(a, kind)')
    expect(body).toContain('delete(uri, null, null)')
    // 旧系统公共下载目录不可写时的兜底
    expect(body).toContain('getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS)')
  })

  it('导出按 Node/Python 文件名过滤，lastPath 不匹配时回退扫描最新同类型 apk', () => {
    const at = updater.indexOf('private static String exportFilePrefix')
    expect(at).toBeGreaterThan(-1)
    const body = updater.slice(at, updater.indexOf('public static String exportApk', at))
    expect(body).toContain('"meow-node-"')
    expect(body).toContain('"meow-python-"')
    expect(body).toContain('n.startsWith(prefix)')
    expect(body).toContain('new File(a.getCacheDir(), "updates")')
    expect(body).toContain('lastModified()')
    // lastPath 存在但类型不匹配/文件已不在，不能直接导出，必须走缓存扫描
    expect(body).toContain('isExportableApk(current, prefix)')
  })

  it('TvBridge 暴露 @JavascriptInterface appUpdateExport(String kind)', () => {
    const at = bridge.indexOf('appUpdateExport(String kind)')
    expect(at).toBeGreaterThan(-1)
    const before = bridge.slice(Math.max(0, at - 160), at)
    expect(before).toContain('@JavascriptInterface')
    expect(bridge.slice(at, at + 200)).toContain('AppUpdater.exportApk(activity, kind)')
  })
})

describe('前端：失败原因透出 + 导出按钮', () => {
  it('Node / Python 安装失败都显示原生原因并提示可导出后手动安装', () => {
    expect(settings).toContain("'拉起安装器失败：' +")
    expect(settings).toContain("；可点「导出安装包」保存到下载目录后手动安装")
    const nodeAt = settings.indexOf('function modInstall()')
    expect(nodeAt).toBeGreaterThan(-1)
    const nodeEnd = settings.indexOf('\nfunction ', nodeAt + 1)
    const nodeBody = settings.slice(nodeAt, nodeEnd > nodeAt ? nodeEnd : undefined)
    expect(nodeBody).toContain('appUpdateInstall()')
    expect(nodeBody).toContain('导出安装包')
    const pyAt = settings.indexOf('function pyModInstall()')
    expect(pyAt).toBeGreaterThan(-1)
    const pyEnd = settings.indexOf('\nfunction ', pyAt + 1)
    const pyBody = settings.slice(pyAt, pyEnd > pyAt ? pyEnd : undefined)
    expect(pyBody).toContain('appUpdateInstall()')
    expect(pyBody).toContain('导出安装包')
  })

  it('导出方法调用原生 appUpdateExport(kind)，并把 ok| 路径转成可读提示', () => {
    expect(settings).toContain('function exportDownloadedApkText(kind:')
    expect(settings).toContain("b.appUpdateExport(kind)")
    expect(settings).toContain("raw.startsWith('ok|')")
    expect(settings).toContain('function modExportApk()')
    expect(settings).toContain('function pyModExportApk()')
    expect(settings).toContain("exportDownloadedApkText('node')")
    expect(settings).toContain("exportDownloadedApkText('python')")
    // Node / Python 两处模板都有按钮
    expect(settings.match(/>\s*导出安装包\s*</g)?.length || 0).toBeGreaterThanOrEqual(2)
  })
})

describe('文档', () => {
  it('运行时模块文档说明双 action 兜底与按类型「导出安装包」', () => {
    expect(docs).toContain('ACTION_INSTALL_PACKAGE')
    expect(docs).toContain('导出安装包')
    expect(docs).toContain('Android 8/9')
    expect(docs).toContain('按 Node/Python 文件名过滤')
  })
})
