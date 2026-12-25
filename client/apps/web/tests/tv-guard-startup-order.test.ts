import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * 2026-12-25 TV 启动顺序回归：先让网关监听成功，再碰 Guard/源包。
 *
 * 真实故障（群友真机，官方 1.6.9 + wex/Guard 源）：
 *  - 后端一直停在「正在启动后端…」，日志没有新的 gateway listening；
 *  - 顶部却已经出现 Guard 源自己的 WexProgress：
 *    正在初始化本地代理 → 正在读取远程配置 → 正在等待 Go 服务响应 96%
 *    → Toast「so 启动成功」「本接口免费分享！切勿上当！」→ 进程回桌面；
 *  - 64 位网关跑在主进程，Guard 的 Go 代理 native .so 一崩就把整个 App 带走；
 *  - ProcessLog 只在监听成功后写 listening，native 崩又不进 crash.log，
 *    所以 09:47 录屏那次日志里完全没有对应记录。
 *
 * 约束：
 *  1. `ApiServer.listen()` + ProcessLog listening 必须排在源包 seed / 站点类探测之前；
 *  2. Android 的站点类探测（会 prepare 源 jar）延后到监听后执行；
 *  3. 启动预热不能实例化 Guard 源（它们懒加载时才拉起 GoProxy）；
 *  4. 64 位默认也走 :spider 隔离，Guard 原生崩溃只死网关进程，不把主界面闪退。
 */
const REPO = join(__dirname, '..', '..', '..', '..')
function read(...parts: string[]): string {
  return readFileSync(join(REPO, ...parts), 'utf8').replace(/\r\n/g, '\n')
}

const gws = read('client', 'apps', 'tv', 'app', 'src', 'main', 'java', 'com', 'meow', 'tv', 'GatewayServer.java')
const api = read('server', 'host', 'src', 'shared', 'ApiServer.java')

function startInProcessBody(): string {
  const start = gws.indexOf('static synchronized boolean startInProcess(Context ctx)')
  expect(start).toBeGreaterThan(0)
  const end = gws.indexOf('\n    /**', start)
  return gws.slice(start, end > start ? end : undefined)
}

describe('TV 网关先监听、后初始化 Guard/源包', () => {
  it('startInProcess 里 listen 和 listening 日志必须先于 seedInitNow / 站点探测', () => {
    const body = startInProcessBody()
    const listen = body.indexOf('api.getMethod("listen"')
    const listeningLog = body.indexOf('"listening on " + baseUrl()')
    const seed = body.indexOf('LocalSpiderHost.seedInitNow(appCtx)')
    const probe = body.indexOf('runDeferredSiteProbe')
    const warmup = body.indexOf('warmupSpiders(false)')
    expect(listen).toBeGreaterThan(0)
    expect(listeningLog).toBeGreaterThan(listen)
    expect(seed).toBeGreaterThan(listeningLog)
    expect(probe).toBeGreaterThan(listeningLog)
    expect(warmup).toBeGreaterThan(probe)
    // 监听前不允许出现 seedInitNow（防止有人把提前初始化加回去）
    expect(body.slice(0, listen)).not.toContain('seedInitNow')
    expect(body.slice(0, listen)).not.toContain('warmupSpiders')
  })

  it('Android 的 computeUnsupportedReasons 延后到 runDeferredSiteProbe', () => {
    const init = api.indexOf('private static void initAfterArgs()')
    expect(init).toBeGreaterThan(0)
    const seg = api.slice(init, init + 12000)
    expect(seg).toContain('if (platform.Bridge.context() == null)')
    expect(seg).toContain('SITE_PROBE_DEFERRED = true')
    expect(api).toContain('public static void runDeferredSiteProbe()')
    expect(api).toContain('SITE_PROBE_DEFERRED = false;')
  })

  it('启动预热跳过 Guard 源，避免拉起 GoProxy/so', () => {
    const at = gws.indexOf('private static void warmupSpiders(boolean sync)')
    expect(at).toBeGreaterThan(0)
    const seg = gws.slice(at, at + 5000)
    expect(seg).toContain('baseKey.endsWith("Guard")')
    expect(seg).toContain('lazy-guard')
    expect(seg).toContain('lazyGuard=')
  })

  it('64 位默认也开启 :spider 进程隔离，Guard 原生崩溃不再带走主界面', () => {
    const at = gws.indexOf('static boolean isolateMode()')
    expect(at).toBeGreaterThan(0)
    const seg = gws.slice(at, at + 700)
    expect(seg).toContain('if ("0".equals(v)) return false;')
    expect(seg).not.toContain('return !android.os.Process.is64Bit();')
    expect(seg).toContain('return true;')
  })
})