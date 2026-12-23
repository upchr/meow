import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

/**
 * 原生网盘片库（2026-12-23）。
 *
 * 锁住：① 片库里新增「网盘片库」胶囊，位于本地/服务器片库和我的缓存之间；
 * ② Library 的 pan 类型分派、凭据掩码/留空不改、流代理与探测/转码回路；
 * ③ 网盘 Provider 元数据与后端 Driver 一一对应，避免前端能选而后端无实现。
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

  it('saveConfigEx 保存 pan 字段：provider 必填、换 provider 不继承旧密钥、留空=不改', () => {
    expect(lib).toContain('if ("pan".equals(type)) {')
    expect(lib).toContain('if (!core.PanLibrary.isProvider(provider)) continue;')
    expect(lib).toContain('base = "pan://" + provider;')
    expect(lib).toContain('boolean sameProvider = provider.equals(oldProvider.getOrDefault(id, ""));')
    expect(lib).toContain('putPanField(o, "cookie"')
    expect(lib).toContain('putPanField(o, "refreshToken"')
    expect(lib).toContain('putPanField(o, "clientSecret"')
  })

  it('publicConfig 只回 has* 状态，不回显网盘密钥；fillSecrets 按 provider 回填', () => {
    expect(lib).toContain('o.put("hasCookie", !x.optString("cookie", "").isEmpty());')
    expect(lib).toContain('o.put("hasAccessToken", !x.optString("accessToken", "").isEmpty());')
    expect(lib).toContain('o.put("hasRefreshToken", !x.optString("refreshToken", "").isEmpty());')
    expect(lib).toContain('o.put("hasClientSecret", !x.optString("clientSecret", "").isEmpty());')
    expect(lib).not.toContain('o.put("cookie", x.optString("cookie"')
    expect(lib).not.toContain('o.put("refreshToken", x.optString("refreshToken"')
    expect(lib).toContain('if (prov.equals(savedProv)) {')
  })

  it('后端每个 Provider 都有实现和目录/直链端点', () => {
    for (const p of PROVIDERS) {
      expect(pan).toContain(`"${p}"`)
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

  it('切换到网盘片库时按 type=pan 过滤，并使用独立添加/编辑弹框', () => {
    expect(view).toContain("const pan = l.type === 'pan'")
    expect(view).toContain('PanLibraryDialog')
    expect(view).toContain("v-if=\"addOpen && tab === 'pan'\"")
    expect(view).toContain("tab === 'pan' ? '添加网盘' : '添加片库'")
    expect(view).toContain("tab === 'pan' ? '网盘片库' : libTabLabel")
    expect(view).toContain("watch(tab, (t, prev) => {")
  })

  it('弹框列出全部网盘 Provider，字段齐且密钥不回显', () => {
    for (const p of PROVIDERS) {
      expect(dlg).toContain(`id: '${p}'`)
    }
    expect(dlg).toContain("type: 'pan'")
    expect(dlg).toContain("base: 'pan://' + provider.value")
    expect(dlg).toContain("secret: true")
    expect(dlg).toContain('testLibrary')
    expect(dlg).toContain('saveLibrary')
    expect(dlg).toContain('fetchLibrary')
    expect(dlg).toContain('data-tv-scope')
  })

  it('前端 LibraryInfo 契约包含 pan 与网盘凭据字段', () => {
    expect(api).toContain('webdav | smb | local | alist | pan')
    expect(api).toContain('provider?: string')
    expect(api).toContain('hasCookie?: boolean')
    expect(api).toContain('hasAccessToken?: boolean')
    expect(api).toContain('hasRefreshToken?: boolean')
    expect(api).toContain('refreshToken?: string')
    expect(api).toContain('clientSecret?: string')
  })
})