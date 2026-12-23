import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * 2026-12-23 TV 本地网关 P0/P1：导入热刷新、生命周期、看门狗代次、端上真源。
 *
 * 防止回归：
 *  - 导入配置不再 GatewayServer.restart()（不关闭监听端口）
 *  - 看门狗只在 RUNNING 且同一监听代次才允许重绑
 *  - 导入失败回滚旧配置；端上表替换导入清理旧站，不再只增不减
 *  - 32 位隔离模式由 GatewayService ACTION_RELOAD 在 :spider 内热刷新
 */
const REPO = join(__dirname, '..', '..', '..', '..')
function read(...parts: string[]): string {
  return readFileSync(join(REPO, ...parts), 'utf8').replace(/\r\n/g, '\n')
}

const tv = 'client/apps/tv/app/src/main/java/com/meow/tv'
const bridge = read(tv, 'TvBridge.java')
const gws = read(tv, 'GatewayServer.java')
const svc = read(tv, 'GatewayService.java')
const sites = read(tv, 'LocalSites.java')
const host = read(tv, 'LocalSpiderHost.java')
const dns = read(tv, 'LocalDns.java')
const api = read('server', 'host', 'src', 'shared', 'ApiServer.java')
const view = read('client', 'apps', 'web', 'src', 'views', 'SettingsView.vue')

function method(src: string, sig: string, endMark = '\n    }') {
  const at = src.indexOf(sig)
  expect(at).toBeGreaterThan(-1)
  const rest = src.slice(at)
  const end = rest.indexOf(endMark)
  return end > 0 ? rest.slice(0, end) : rest
}

describe('TV 导入热刷新，不再停监听重启', () => {
  it('importLocalConfig 写权威配置后走 reloadOrStart，并支持失败回滚', () => {
    const body = method(bridge, 'public String importLocalConfig(String configUrl)')
    expect(body).toContain('LocalSites.importConfig(activity, json, normalized, true)')
    expect(body).toContain('boolean reloaded = GatewayServer.reloadOrStart(activity)')
    expect(body).not.toContain('GatewayServer.restart(activity)')
    expect(body).toContain('LocalSites.restoreConfigFile(activity, previous)')
    expect(body).toContain('已恢复原配置')
    expect(body).toContain('\\"hotReload\\"')
  })

  it('reloadInProcess 只重建投影/站点表，不 server.stop 也不重新 listen', () => {
    const body = method(gws, 'static synchronized boolean reloadInProcess(Context ctx)')
    expect(body).toContain('STATE_RELOADING')
    expect(body).toContain('LocalSites.reloadFromConfig(appCtx)')
    expect(body).toContain('api.getMethod("reloadConfig").invoke(null)')
    expect(body).not.toContain('server.stop()')
    expect(body).not.toContain('.invoke(null, "127.0.0.1"')
    expect(body).toContain('listener kept')
  })

  it('隔离模式走 ACTION_RELOAD 服务进程热刷新，不重启服务进程', () => {
    const body = method(gws, 'static synchronized boolean reloadOrStart(Context ctx)')
    expect(body).toContain('isolateMode() && !serviceProcess')
    expect(body).toContain('httpListening()')
    expect(body).toContain('reloadServiceProcess(ctx)')
    const svcBody = method(svc, 'public int onStartCommand(Intent intent, int flags, int startId)')
    expect(svcBody).toContain('ACTION_RELOAD')
    expect(svcBody).toContain('GatewayServer.reloadInProcess(getApplicationContext())')
    expect(svc).toContain('com.meow.tv.action.GATEWAY_RELOAD')
  })

  it('ApiServer 热刷新只重建站点表并失效配置表快照', () => {
    const body = method(api, 'public static boolean reloadConfig()')
    expect(body).toContain('invalidateConfigTables()')
    expect(body).toContain('rebuildSites()')
    expect(body).not.toContain('listen(')
    expect(api).toContain('public static void noteGatewayReload(boolean ok, long ms, String error)')
  })
})

describe('网关生命周期状态机与看门狗代次保护', () => {
  it('生命周期覆盖 STOPPED/STARTING/RUNNING/RELOADING/STOPPING', () => {
    for (const s of ['STATE_STOPPED', 'STATE_STARTING', 'STATE_RUNNING', 'STATE_RELOADING', 'STATE_STOPPING']) {
      expect(gws).toContain(`String ${s}`)
    }
    expect(gws).toContain('setLifecycle(STATE_STARTING')
    expect(gws).toContain('setLifecycle(STATE_RUNNING')
    expect(gws).toContain('setLifecycle(STATE_STOPPED')
  })

  it('看门狗只在 RUNNING 且监听代次未变时重绑', () => {
    expect(api).toContain('if (!"RUNNING".equals(GATEWAY_LIFECYCLE)) continue;')
    expect(api).toContain('long gen = LISTENER_GENERATION;')
    expect(api).toContain('if (gen != LISTENER_GENERATION) continue;')
    expect(api).toContain('LISTENER_GENERATION++')
    expect(api).toContain('if (gen != LISTENER_GENERATION) continue;')
    expect(api).toContain('synchronized (LISTENER_LOCK)')
  })

  it('health 暴露 lifecycle 与 reload 结果', () => {
    expect(api).toContain('o.put("lifecycle", GATEWAY_LIFECYCLE);')
    expect(api).toContain('o.put("reload", reloadState);')
    expect(api).toContain('reloadState.put("seq", RELOAD_SEQ);')
    expect(api).toContain('reloadState.put("ms", LAST_RELOAD_MS);')
    expect(api).toContain('reloadState.put("ok", LAST_RELOAD_OK);')
  })
})

describe('单一真源与导入事务化', () => {
  it('LocalSites 以 config.sites.json 为真源，不再写 SharedPreferences 第二份表', () => {
    expect(sites).toContain('config.sites.json')
    expect(sites).toContain('_bundledSites')
    expect(sites).toContain('reloadFromConfig')
    expect(sites).toContain('ensureConfigFile')
    expect(sites).toContain('migrateLegacyIfNeeded')
    // 旧 prefs 仅迁移读取，不再作为权威
    expect(sites).toContain('legacyConfigFromPrefs')
    expect(sites).toContain('clearLegacyPrefs')
    expect(sites).not.toContain('putString(LEGACY_KEY')
    // 不再保留双向合并/旧入口
    expect(sites).not.toContain('syncGatewayConfig')
    expect(sites).not.toContain('static ImportResult importFrom')
    expect(gws).toContain('LocalSites.ensureConfigFile(ctx)')
  })

  it('LocalDns 只读唯一真源 config.sites.json，不再回退 SharedPreferences', () => {
    expect(dns).toContain('config.sites.json')
    expect(dns).not.toContain('config_raw')
    expect(dns).not.toContain('SharedPreferences')
  })

  it('导入写盘先备份、临时文件原子替换、失败不改当前投影', () => {
    expect(sites).toContain('Files.copy(target.toPath(), new File(dir, BACKUP_NAME).toPath()')
    expect(sites).toContain('target.getName() + ".tmp"')
    expect(sites).toContain('StandardCopyOption.ATOMIC_MOVE')
    expect(sites).toContain('restoreConfigFile')
    for (const s of ['writeConfigFile(ctx, out.toString(), true)', 'writeConfigFile(ctx, cur.toString(), true)']) {
      expect(sites).toContain(s)
    }
  })

  it('替换导入整表替换 sites，清理旧站；冷启动不清已下载 jar 缓存', () => {
    expect(sites).toContain('if (replace) {')
    expect(sites).toContain('out.put("sites", normalized);')
    expect(sites).toContain('commitProjection(ctx, next, true)')
    expect(sites).toContain('commitProjection(ctx, next, false)')
    expect(host).toContain('static synchronized void resetMemory()')
    expect(host).toContain('static synchronized void clear(Context ctx)')
  })

  it('前端导入分阶段提示热刷新结果', () => {
    expect(view).toContain('正在下载并解析配置…')
    expect(view).toContain('本机网关已热刷新（监听端口未重启）')
    expect(view).toContain('o.hotReload')
  })
})