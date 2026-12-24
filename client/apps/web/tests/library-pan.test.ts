import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { LIBRARY_EXPANDED_KEY, loadExpandedTops, toggleExpandedTop } from '../src/utils/libraryCollapse'

/**
 * 原生网盘片库（2026-12-23）。
 *
 * 锁住：① 片库里新增「网盘片库」胶囊，位于本地/服务器片库和我的缓存之间；
 * ② 凭据统一由设置页全局网盘登录（pan-cookies.json）管理，library.json
 *    不再保存 Cookie/Token；
 * ③ Library 的 pan 类型分派、流代理与探测/转码回路；
 * ④ 网盘 Provider 元数据与后端 Driver 一一对应，避免前端能选而后端无实现。
 */
const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..', 'src')
const REPO = join(HERE, '..', '..', '..', '..')

function src(rel: string): string {
  return readFileSync(join(ROOT, rel), 'utf8')
}
function repo(rel: string): string {
  return readFileSync(join(REPO, rel), 'utf8')
}

const PROVIDERS = [
  'baidu',
  'quark',
  'uc',
  'aliyun',
  'pan115',
  'pan123',
  'tianyi',
  'mobile139',
  'thunder',
  'guangya',
]

describe('后端：原生网盘片库分派与凭据', () => {
  const lib = repo('server/host/src/shared/core/Library.java')
  const pan = repo('server/host/src/shared/core/PanLibrary.java')
  const accounts = repo('server/host/src/shared/core/PanAccounts.java')
  const panRoutes = repo('server/host/src/shared/routes/PanRoutes.java')
  const routes = repo('server/host/src/shared/routes/LibraryRoutes.java')

  it('browse 分派 pan → PanLibrary.browse，流、探测、转码都有 pan 分支', () => {
    expect(lib).toContain('if ("pan".equals(type)) return core.PanLibrary.browse(lib, rel);')
    expect(routes).toContain('if ("pan".equals(libType)) {\n            sendPanLibraryFile(ex, lib, path);')
    expect(routes).toContain('public static void sendPanLibraryFile')
    expect(routes).toContain('"smb".equals(ptype) || "alist".equals(ptype) || "pan".equals(ptype)')
    expect(routes).toContain('} else if ("pan".equals(type)) {')
    expect(routes).toContain('core.PanLibrary.link(lib, rel)')
    expect(routes).toContain('pipeUpstreamHttp(ex, rb);')
  })

  it('saveConfigEx 保存 pan 仅保留 provider/根目录，不再写第二份密钥', () => {
    expect(lib).toContain('if ("pan".equals(type)) {')
    expect(lib).toContain('if (!core.PanLibrary.isProvider(provider)) continue;')
    expect(lib).toContain('base = "pan://" + provider;')
    expect(lib).toContain('o.put("provider", provider);')
    expect(lib).not.toContain('putPanField(')
    expect(lib).not.toContain('oldCookie')
    expect(lib).not.toContain('oldRefreshToken')
  })

  it('publicConfig 只暴露 provider 与全局登录状态；fillSecrets 不再回填网盘密钥', () => {
    expect(lib).toContain('o.put("provider", provider);')
    expect(lib).toContain('o.put("loggedIn", core.PanAccounts.isLoggedIn(provider));')
    expect(lib).not.toContain('o.put("hasCookie"')
    expect(lib).not.toContain('o.put("cookie", x.optString("cookie"')
    expect(lib).not.toContain('o.put("refreshToken", x.optString("refreshToken"')
    expect(lib).not.toContain('if (prov.equals(savedProv)) {')
  })

  it('统一账号中心：片库从 PanAccounts 注入凭据；设置页与片库共用 pan-cookies.json', () => {
    expect(pan).toContain('JSONObject resolved = PanAccounts.apply(lib);')
    expect(accounts).toContain('public static final String FILE = "pan-cookies.json";')
    expect(accounts).toContain('public static JSONObject apply(JSONObject lib)')
    expect(accounts).toContain('public static boolean isLoggedIn(String provider)')
    expect(accounts).toContain('请先到「设置 → 网盘登录」完成登录')
    expect(accounts).toContain('{"ali", "aliyun"}')
    expect(accounts).toContain('{"cloud123", "pan123"}')
    expect(accounts).toContain('{"xunlei", "thunder"}')
    expect(accounts).toContain('{"cloud189", "tianyi"}')
    expect(panRoutes).toContain('private static final String FILE = core.PanAccounts.FILE;')
    expect(panRoutes).toContain('new Pan("pan115", "115 网盘"')
    expect(panRoutes).toContain('new Pan("mobile139", "中国移动云盘"')
    expect(panRoutes).toContain('new Pan("cloud189", "天翼云盘", ".cloud189.txt", "cookie"')
  })

  it('刮削只接受标题沾亲的候选，未命中不当限流', () => {
    const scrape = repo('server/host/src/shared/core/Scrape.java')
    expect(scrape).toContain('relatedTitle(want, t)')
    expect(scrape).toContain('cacheTrusted(hit, title)')
    expect(scrape).not.toContain('if (fallback == null) fallback = o;')
    expect(scrape).toContain('private static final class SearchResult')
    expect(scrape).toContain('if (code != 200) return new SearchResult(out, true)')
    expect(scrape).toContain('else if (upstreamError) streak++')
    expect(scrape).toContain('else streak = 0')
    expect(scrape).toContain('if (upstreamError) {')
    // 英文短词不能靠前缀把 The East Palace 挂成《The》
    expect(scrape).toContain('isAscii(shorterText)')
    expect(scrape).toContain('searchDoubanRexxar')
    expect(scrape).toContain('weakFallbackToken(firstToken)')
  })

  it('后端每个 Provider 都有实现和目录/直链端点', () => {
    for (const p of PROVIDERS) {
      expect(pan).toContain(`"${p}"`)
      expect(accounts).toContain(`"${p}"`)
    }
    expect(pan).toContain('class QuarkDriver')
    expect(pan).toContain('class BaiduDriver')
    expect(pan).toContain('class AliyunDriver')
    expect(pan).toContain('class Pan115Driver')
    expect(pan).toContain('class Pan123Driver')
    expect(pan).toContain('class TianyiDriver')
    expect(pan).toContain('class Mobile139Driver')
    expect(pan).toContain('class ThunderDriver')
    expect(pan).toContain('class GuangyaDriver')
    // 直链和目录 API 的关键端点
    expect(pan).toContain('/file/sort')
    expect(pan).toContain('/xpan/file')
    expect(pan).toContain('/adrive/v1.0/openFile/list')
    expect(pan).toContain('/api/v2/file/list')
    expect(pan).toContain('/open/ufile/files')
    expect(pan).toContain('/api/open/file/listFiles.action')
    expect(pan).toContain('/file/list')
    // 百度 Cookie 模式（设置页全局登录保存的是网页 Cookie）
    expect(pan).toContain('listWeb(lib, dir)')
    expect(pan).toContain('/api/gettemplatevariable')
    expect(pan).toContain('/api/loginStatus?clienttype=0&app_id=250528&web=1')
    expect(pan).toContain('optJSONArray("info")')
    expect(pan).toContain('/api/list?order=name')
    expect(pan).toContain('/api/filemetas?fsids=')
    // 夸克扫码/下载：必须同时保存 __puus，并在 API 响应里刷新 Cookie；
    // 大视频优先走在线播放流（/file/v2/play，非会员直链会被限速），下载直链兜底。
    expect(pan).toContain('__puus')
    expect(pan).toContain('QUARK_UA')
    expect(pan).toContain('qjson(')
    expect(pan).toContain('ensureCookieFresh(lib)')
    expect(pan).toContain('base() + "/file/v2/play?pr=ucpro&fr=pc"')
    expect(pan).toContain('use_right", "free_limit"')
    expect(panRoutes).toContain('pickCookies(resp, "__pus", "__puus")')
  })

  it('网盘驱动已标注 OpenList 上游基线，并有 10 家无账号契约自测', () => {
    const doc = repo('site/docs/dev/library-cache.md')
    const selfTest = repo('server/host/test-fixtures/PanDriversSelfTest.java')
    const commit = '8694677b03d89985cdff144daa0e92b0f14eaabf'
    expect(doc).toContain('### 1.2.1 网盘片库驱动与 OpenList 上游对照')
    expect(doc).toContain(commit)
    expect(doc).toContain('test-fixtures/PanDriversSelfTest.java')
    // 表里逐家列出上游路径与符号，不只写一句“参考 OpenList”
    for (const upstream of [
      'drivers/baidu_netdisk',
      'drivers/quark_uc',
      'drivers/aliyundrive_open',
      'drivers/123_open',
      'drivers/115',
      'drivers/115_open',
      'drivers/189',
      'drivers/139',
      'drivers/thunder',
      'drivers/guangyapan',
    ]) {
      expect(doc).toContain(upstream)
    }
    // 每个 Driver 类头都能看到固定 commit，避免只存在文档里没人维护
    expect(pan.match(/OpenListTeam\/OpenList @ 8694677b/g)?.length || 0).toBeGreaterThanOrEqual(9)
    expect(pan).toContain('meow.test.panApiBase.')
    expect(pan).toContain('static String testApiUrl(String url)')
    // 自测扫全部 10 家 Provider，且包含错误码映射与 115 回退链路
    for (const p of PROVIDERS) expect(selfTest).toContain(`"${p}"`)
    expect(selfTest).toContain('errorSuite(p)')
    expect(selfTest).toContain('chromeAttempted')
    expect(selfTest).toContain('mock uses web fallback')
  })
})

describe('前端：网盘片库胶囊与添加弹框', () => {
  const view = src('views/LibraryView.vue')
  const dlg = src('components/library/PanLibraryDialog.vue')
  const api = src('api/library.ts')

  it('胶囊顺序：本地/服务器片库 → 网盘片库 → 我的缓存', () => {
    const iLib = view.indexOf("{ id: 'lib', label: libTabLabel }")
    const iPan = view.indexOf("{ id: 'pan', label: '网盘片库' }")
    const iCache = view.indexOf("{ id: 'cache', label: '我的缓存' }")
    expect(iLib).toBeGreaterThan(0)
    expect(iPan).toBeGreaterThan(iLib)
    expect(iCache).toBeGreaterThan(iPan)
    expect(view).toContain("type Tab = 'lib' | 'pan' | 'cache'")
    expect(view).toContain('visibleTops')
    expect(view).toContain("tab === 'pan'")
  })

  it('从播放/深层返回片库根时清详情并补拉 overview，不显示空片库', () => {
    expect(view).toContain('if (same) {')
    expect(view).toContain('activeGroup.value = null\n        if (!overview.value) void loadRoot()')
    const pop = view.slice(view.indexOf('function popTrail()'), view.indexOf('async function openReplace('))
    expect(pop).toContain('activeGroup.value = null')
  })

  it('切换到网盘片库时按 type=pan 过滤，并使用独立添加/编辑弹框', () => {
    expect(view).toContain("const pan = l.type === 'pan'")
    expect(view).toContain('PanLibraryDialog')
    expect(view).toContain("v-if=\"addOpen && tab === 'pan'\"")
    expect(view).toContain("tab === 'pan' ? '添加网盘' : '添加片库'")
    expect(view).toContain("tab === 'pan' ? '网盘片库' : libTabLabel")
    expect(view).toContain("watch(tab, (t, prev) => {")
  })

  it('弹框只消费设置页全局账号：显示登录状态、可拉起登录、不再手填密钥', () => {
    for (const p of PROVIDERS) {
      expect(dlg).toContain(`id: '${p}'`)
    }
    expect(dlg).toContain("type: 'pan'")
    expect(dlg).toContain("base: 'pan://' + provider.value")
    expect(dlg).toContain('fetchPanStatus')
    expect(dlg).toContain('PanLoginDialog')
    expect(dlg).toContain(':site="currentProvider.siteId"')
    expect(dlg).toContain('openLogin')
    expect(dlg).toContain('loggedIn')
    expect(dlg).toContain('testLibrary')
    expect(dlg).toContain('saveLibrary')
    expect(dlg).toContain('fetchLibrary')
    expect(dlg).toContain('data-tv-scope')
    expect(dlg).not.toContain('refreshToken')
    expect(dlg).not.toContain('clientSecret')
    expect(dlg).not.toContain('v-model="creds')
  })

  it('TV 遥控：弹框收窄作用域、首项落焦、输入框走原生输入、登录弹层复用', () => {
    expect(dlg).toContain('data-tv-scope')
    expect(dlg).toContain('@click="tvInputDelegate"')
    expect(dlg).toContain('data-tv-input-owner')
    expect(dlg).toContain('data-tv-first')
    expect(dlg).toContain('void focusFirst()')
    expect(dlg).toContain(':open="loginOpen"')
    expect(dlg).toContain(':site="currentProvider.siteId"')
    // 复用已有 PanLoginDialog 的 TV 作用域与落焦实现，不另起一套登录弹层
    const loginDlg = src('components/common/PanLoginDialog.vue')
    expect(loginDlg).toContain('data-tv-scope')
    expect(loginDlg).toContain('focusFirst()')
    expect(loginDlg).toContain('takeOverBackKey()')
    // 竖屏/窄屏：网盘列表与表单改上下布局，按钮不换行挤压
    expect(loginDlg).toContain('md:flex-row')
    expect(loginDlg).toContain('max-h-[38vh]')
    // 横屏/桌面：左侧列表高度要跟弹层内容匹配，不能只给 55vh 导致 10 个网盘就被截断
    expect(loginDlg).toContain('md:max-h-[78vh]')
    expect(loginDlg).not.toContain('md:max-h-[55vh]')
    expect(loginDlg).toContain('shrink-0 whitespace-nowrap')
    expect(loginDlg).toContain('max-w-[260px]')
  })

  it('前端 LibraryInfo 契约包含 pan provider 与全局登录状态', () => {
    expect(api).toContain('webdav | smb | local | alist | pan')
    expect(api).toContain('provider?: string')
    expect(api).toContain('loggedIn?: boolean')
    expect(api).not.toContain('hasCookie?: boolean')
    expect(api).not.toContain('hasAccessToken?: boolean')
    expect(api).not.toContain('refreshToken?: string')
    expect(api).not.toContain('clientSecret?: string')
  })
})

describe('手动选豆瓣条目与扫码弹层样式', () => {
  const view = src('views/LibraryView.vue')
  const api = src('api/library.ts')
  const scrape = repo('server/host/src/shared/core/Scrape.java')
  const apiServer = repo('server/host/src/shared/ApiServer.java')
  const matchDlg = src('components/library/ScrapeMatchDialog.vue')
  const loginDlg = src('components/common/PanLoginDialog.vue')

  it('后端提供候选搜索与手动绑定，手动绑定带 manual 标记', () => {
    expect(apiServer).toContain('"/api/scrape/search".equals(path)')
    expect(apiServer).toContain('"/api/scrape/bind".equals(path)')
    expect(scrape).toContain('searchCandidates(String title)')
    expect(scrape).toContain('bindManual(String lib, String title, int year, JSONObject candidate)')
    expect(scrape).toContain('meta.put("manual", true)')
    // subject_suggest 整段返回 [] 时走移动端搜索兜底，否则手动选条目永远搜不到
    expect(scrape).toContain('searchDoubanRexxar')
    expect(scrape).toContain('search/subjects?type=movie&start=0&count=8&q=')
  })

  it('详情页与卡片浮层都能打开手动选择，目录卡也支持长按/右键', () => {
    expect(view).toContain("import ScrapeMatchDialog")
    expect(view).toContain('openMatchForGroup')
    expect(view).toContain('openMatchForDir')
    expect(view).toContain('选择豆瓣条目')
    expect(view).toContain('startDirPress')
    expect(view).toContain('openDirMenu')
    expect(view).toContain('<ScrapeMatchDialog')
    expect(api).toContain('searchScrapeCandidates')
    expect(api).toContain('bindScrapeCandidate')
  })

  it('手动选择弹框：检索/绑定 + TV 焦点 + 竖屏布局', () => {
    expect(matchDlg).toContain('data-tv-scope')
    expect(matchDlg).toContain('data-tv-first')
    expect(matchDlg).toContain('focusFirst()')
    expect(matchDlg).toContain('takeOverBackKey()')
    expect(matchDlg).toContain('tvInputDelegate')
    expect(matchDlg).toContain('sm:grid-cols-3')
    expect(matchDlg).toContain('bindScrapeCandidate')
    expect(matchDlg).toContain('searchScrapeCandidates')
    expect(matchDlg).toContain('选择豆瓣条目')
  })

  it('扫码二维码是圆角白底，SVG 在内区铺满不溢出', () => {
    expect(loginDlg).toContain('h-[240px] w-[240px] items-center justify-center overflow-hidden rounded-2xl bg-white p-2')
    expect(loginDlg).toContain('[&>svg]:block [&>svg]:h-full [&>svg]:w-full')
  })

  it('Cookie/Token 弹层带手机扫码粘贴页（局域网随机端口 + 一次性 token）', () => {
    expect(apiServer).toContain('"/api/pan/paste/start".equals(path)')
    expect(apiServer).toContain('"/api/pan/paste/status".equals(path)')
    expect(apiServer).toContain('"/api/pan/paste/cancel".equals(path)')
    const panRoutes = repo('server/host/src/shared/routes/PanRoutes.java')
    expect(panRoutes).toContain('handlePasteStart')
    expect(panRoutes).toContain('handlePasteStatus')
    expect(panRoutes).toContain('handlePasteCancel')
    expect(panRoutes).toContain('new InetSocketAddress("0.0.0.0", 0)')
    expect(panRoutes).toContain('/p/')
    expect(panRoutes).toContain('storeCredential')
    expect(loginDlg).toContain('手机扫码粘贴')
    expect(loginDlg).toContain('startPanPaste')
    expect(loginDlg).toContain('pollPanPaste')
    expect(loginDlg).toContain('rounded-2xl bg-white p-2')
  })

  it('登录态展示保存/过期/刷新令牌，并提供两步退出登录入口', () => {
    const panApi = src('api/pan.ts')
    expect(panApi).toContain('savedAt?: number')
    expect(panApi).toContain('expiresAt?: number')
    expect(panApi).toContain('hasRefreshToken?: boolean')
    expect(loginDlg).toContain('deletePanCookie')
    expect(loginDlg).toContain('退出登录')
    expect(loginDlg).toContain('再点一次确认退出')
    expect(loginDlg).toContain('statusDetail')
    expect(loginDlg).toContain('登录凭据已过期')
    const panRoutes = repo('server/host/src/shared/routes/PanRoutes.java')
    const panAccounts = repo('server/host/src/shared/core/PanAccounts.java')
    expect(panRoutes).toContain('credentialMeta(p.id, raw')
    expect(panAccounts).toContain('findExpiry')
    expect(panAccounts).toContain('hasRefreshToken')
    expect(panAccounts).toContain('invalidInfo')
    expect(loginDlg).toContain("if (id === 'cloud189') return 'COOKIE_LOGIN_USER=...; ...'")
  })

  it('搜刮弹框把搜索/绑定异常显示成可读提示，并提示候选数量', () => {
    expect(matchDlg).toContain('搜索失败，请检查网络后重试')
    expect(matchDlg).toContain('保存绑定失败，请检查网络后重试')
    expect(matchDlg).toContain('找到 {{ items.length }} 个豆瓣条目')
  })

  it('115 Cookie 大文件走新版加密下载接口并带响应 Cookie，短缓存复用直链', () => {
    const panLib = repo('server/host/src/shared/core/PanLibrary.java')
    const crypto = repo('server/host/src/shared/core/Pan115Crypto.java')
    const sources = repo('server/host/sources.txt')
    expect(panLib).toContain('https://proapi.115.com/app/chrome/downurl')
    expect(panLib).toContain('Pan115Crypto.encode')
    expect(panLib).toContain('Pan115Crypto.decode')
    expect(panLib).toContain('resp.headers("Set-Cookie")')
    expect(panLib).toContain('LINK_CACHE')
    // 连续 Range 不重复逐级列目录取链接：路径级短缓存要存在
    expect(panLib).toContain('PATH_LINKS')
    expect(panLib).toContain('PATH_LINK_TTL_MS')
    expect(panLib).toContain('forgetLink')
    expect(repo('server/host/src/shared/routes/LibraryRoutes.java')).toContain('forgetLink')
    expect(crypto).toContain('final class Pan115Crypto')
    expect(sources).toContain('server/host/src/shared/core/Pan115Crypto.java')
  })
})

describe('凭据安全、Token 刷新、预取与片库分类折叠', () => {
  const panLib = repo('server/host/src/shared/core/PanLibrary.java')
  const panRoutes = repo('server/host/src/shared/routes/PanRoutes.java')
  const routes = repo('server/host/src/shared/routes/LibraryRoutes.java')
  const apiServer = repo('server/host/src/shared/ApiServer.java')
  const panApi = src('api/pan.ts')
  const libApi = src('api/library.ts')
  const view = src('views/LibraryView.vue')
  const dialog = src('components/common/PanLoginDialog.vue')

  it('网盘凭据落盘静态加密，密钥与 jar 兼容副本限制属主权限，不再写工作目录', () => {
    const vault = repo('server/host/src/shared/core/PanVault.java')
    const dataPaths = repo('server/host/src/shared/core/DataPaths.java')
    const env = repo('server/host/src/android/os/Environment.java')
    expect(vault).toContain('AES/GCM/NoPadding')
    expect(vault).toContain('AES-256-GCM')
    expect(vault).toContain('pan-cookies.key')
    expect(vault).toContain('旧版明文')
    expect(repo('server/host/src/shared/core/PanAccounts.java')).toContain('PanVault.read()')
    expect(panRoutes).toContain('core.PanVault.read()')
    expect(panRoutes).toContain('core.PanVault.write(root)')
    expect(dataPaths).toContain('PanAccounts.FILE.equals(name)')
    expect(dataPaths).toContain('"pan-cookies.key".equals(name)')
    expect(dataPaths).toContain('public static void restrictFile(File f)')
    expect(env).toContain('core.DataPaths.root().toFile()')
    expect(panRoutes).toContain('DataPaths.restrictFile(f)')
    expect(repo('server/host/sources.txt')).toContain('server/host/src/shared/core/PanVault.java')
  })

  it('Token 刷新是真调用上游端点并写回，不是只显示「含刷新令牌」', () => {
    const accounts = repo('server/host/src/shared/core/PanAccounts.java')
    expect(apiServer).toContain('"/api/pan/refresh".equals(path)')
    expect(panRoutes).toContain('public static void handleRefresh')
    expect(panRoutes).toContain('core.PanAccounts.refreshAndStore(site)')
    expect(accounts).toContain('refreshAli')
    expect(accounts).toContain('refreshBaidu')
    expect(accounts).toContain('refreshXunlei')
    expect(accounts).toContain('refreshGuangya')
    expect(accounts).toContain('refresh115')
    expect(accounts).toContain('canRefresh')
    expect(accounts).toContain('refresh_token')
    // 测试可用系统属性把各家 token 端点指向本地 mock，生产默认仍走官方地址
    expect(accounts).toContain('tokenEndpoint("ali"')
    expect(accounts).toContain('tokenEndpoint("baidu"')
    expect(accounts).toContain('tokenEndpoint("xunlei"')
    expect(accounts).toContain('tokenEndpoint("guangya"')
    expect(accounts).toContain('tokenEndpoint("pan115"')
    expect(panApi).toContain('canRefresh?: boolean')
    expect(panApi).toContain('refreshPanToken')
    expect(dialog).toContain('refreshActiveToken')
    expect(dialog).toContain('刷新令牌')
    expect(dialog).toContain('active.canRefresh')
    expect(dialog).not.toContain('驱动会在过期后自动刷新')
  })

  it('片库自动刷新 Token 并持久标记登录失效', () => {
    const accounts = repo('server/host/src/shared/core/PanAccounts.java')
    const libDialog = src('components/library/PanLibraryDialog.vue')
    // 临期/过期/失效自动刷新：写回加密 vault，并单飞合并并发刷新（refresh_token 会轮换）
    expect(accounts).toContain('maybeAutoRefresh')
    expect(accounts).toContain('REFRESH_SKEW_MS')
    expect(accounts).toContain('REFRESHING.putIfAbsent')
    expect(accounts).toContain('storeUpdated(site, updated, baseAt)')
    expect(accounts).toContain('凭据已被更新，放弃写回旧刷新结果')
    expect(accounts).toContain('clearInvalidFromRoot')
    // 115 开放平台 Token JSON 走 token 模式，不被当成 Cookie
    expect(accounts).toContain('115 开放平台 Token JSON 走开放 API')
    expect(accounts).toContain('refresh115')
    // 片库入口鉴权失败可刷新重试一次，否则持久标记失效并给出重新登录提示
    expect(panLib).toContain('withAuth')
    expect(panLib).toContain('PanAccounts.isAuthError(first)')
    expect(panLib).toContain('PanAccounts.markInvalid(provider')
    expect(panLib).toContain('PanAccounts.refreshAndStore(provider)')
    expect(panLib).toContain('登录已失效，请到「设置 → 网盘登录」重新登录')
    // 状态接口与 UI 暴露 invalid 字段并提示已失效/重新登录
    expect(panRoutes).toContain('core.PanAccounts.invalidInfo(site)')
    expect(panRoutes).toContain('item.put("invalid", meta.optBoolean("invalid", false))')
    expect(panApi).toContain('invalid?: boolean')
    expect(panApi).toContain('invalidReason?: string')
    expect(dialog).toContain("s.invalid ? '已失效'")
    expect(dialog).toContain('登录已失效')
    expect(libDialog).toContain("s.invalid) return '已失效'")
    expect(libDialog).toContain('登录已失效')
  })

  it('播放预取：详情页历史页都提前换直链，并发取链合并，不让首个 Range 等解析', () => {
    expect(apiServer).toContain('"/api/library/prewarm".equals(path)')
    expect(routes).toContain('handleLibraryPrewarm')
    expect(routes).toContain('core.PanLibrary.link(lib, path)')
    expect(panLib).toContain('PATH_INFLIGHT')
    expect(panLib).toContain('running.get()')
    expect(libApi).toContain('prewarmLibrary')
    expect(view).toContain('warmPanEpisode')
    expect(view).toContain('prewarmLibrary(lib, path)')
    // 历史记录直接跳播放页，没有详情页；点击时也要先预取
    const history = src('views/HistoryView.vue')
    expect(history).toContain("import { libraryStream, prewarmLibrary } from '@/api/library'")
    expect(history).toContain('void prewarmLibrary(l.lib, it.ep_url)')
  })

  it('旧 jar 明文副本只在旧链路播放前按需注入，登录/刷新和启动时清理', () => {
    expect(panRoutes).toContain('public static void cleanupLegacyCopies()')
    expect(panRoutes).toContain('private static void deleteLegacyFiles(Pan p)')
    expect(apiServer).toContain('routes.PanRoutes.cleanupLegacyCopies();')
    // 登录与刷新后不再立即写明文副本
    const saveFn = panRoutes.slice(
      panRoutes.indexOf('private static void saveCookie(String site'),
      panRoutes.indexOf('/** 启动时清掉'),
    )
    expect(saveFn).not.toContain('ensureInjected()')
    expect(saveFn).toContain('deleteLegacyFiles(p)')
    const refreshFn = panRoutes.slice(
      panRoutes.indexOf('private static JSONObject refreshCredential'),
      panRoutes.indexOf('// ---------------------------------------------------------------- 手机扫码粘贴页'),
    )
    expect(refreshFn).not.toContain('ensureInjected()')
    expect(refreshFn).toContain('deleteLegacyFiles(p)')
    // 旧 jar 播放入口仍保留注入
    expect(apiServer).toContain('routes.PanRoutes.ensureInjected();')
  })

  it('片库分类默认收缩、可展开/收起并记忆，按钮排在编辑/删除左侧', () => {
    const util = src('utils/libraryCollapse.ts')
    expect(util).toContain("LIBRARY_EXPANDED_KEY = 'meow.library.expanded.v1'")
    expect(util).toContain('export function loadExpandedTops')
    expect(util).toContain('export function toggleExpandedTop')
    expect(view).toContain('loadExpandedTops()')
    expect(view).toContain('toggleExpandedTop(expandedTops.value, id)')
    expect(view).toContain('function toggleTop')
    expect(view).toContain(':aria-expanded="isTopExpanded(top.id)"')
    expect(view).toContain("isTopExpanded(top.id) ? '收起' : '展开'")
    expect(view).toContain('v-if="isTopExpanded(top.id) && (top.dirs || []).length"')
    expect(view).toContain('v-if="isTopExpanded(top.id) && (rootGroups[top.id] || []).length"')
    const toggle = view.indexOf('@click="toggleTop(top.id)"')
    const edit = view.indexOf('@click="goEdit(top.id, $event)"')
    expect(toggle).toBeGreaterThan(-1)
    expect(edit).toBeGreaterThan(toggle)

    // 真行为：空存储 = 全部收缩；展开后写入存储；再点一次收起并写回空数组
    const mem = new Map<string, string>()
    const storage = {
      getItem: (k: string) => mem.get(k) ?? null,
      setItem: (k: string, v: string) => void mem.set(k, v),
    } as unknown as Storage
    expect(loadExpandedTops(storage)).toEqual({})
    const opened = toggleExpandedTop({}, 'quark', storage)
    expect(opened).toEqual({ quark: true })
    expect(loadExpandedTops(storage)).toEqual({ quark: true })
    expect(JSON.parse(mem.get(LIBRARY_EXPANDED_KEY) || '[]')).toEqual(['quark'])
    const closed = toggleExpandedTop(opened, 'quark', storage)
    expect(closed).toEqual({})
    expect(loadExpandedTops(storage)).toEqual({})
  })
})