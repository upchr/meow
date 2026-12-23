import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * 2026-12-23 TV 本机网关重启自抢端口回归门禁。
 *
 * 真实故障（群友 TV，导入 aiwex.json 后卡在「正在初始化本地代理 3%」）：
 *  - importLocalConfig() → GatewayServer.restart() → restartInProcess()
 *  - 旧监听 stop 后，没有关 ApiServer 看门狗
 *  - 启动超过 ~1.2 秒时看门狗误判网关挂掉，自己 rebindListener() 抢占 9978
 *  - 新监听随后 bind 9978 报 EADDRINUSE；started=false 但端口仍被看门狗占着，
 *    后续反复 ensure 全部失败（crash.log 持续累积同一堆栈）。
 *
 * 约束：restartInProcess 必须在 stop 前关闭看门狗；看门狗在确认后、真正
 * rebindListener 前必须再检查一次 WATCHDOG_ENABLED；启动失败也要收掉已起来的监听。
 */
const REPO = join(__dirname, '..', '..', '..', '..')
function read(...parts: string[]): string {
  return readFileSync(join(REPO, ...parts), 'utf8').replace(/\r\n/g, '\n')
}

const gws = read('client', 'apps', 'tv', 'app', 'src', 'main', 'java', 'com', 'meow', 'tv', 'GatewayServer.java')
const api = read('server', 'host', 'src', 'shared', 'ApiServer.java')

describe('TV 本机网关 restartInProcess 不抢端口', () => {
  it('必须在 server.stop() 之前关闭 ApiServer 看门狗', () => {
    const start = gws.indexOf('static synchronized boolean restartInProcess(Context ctx)')
    const end = gws.indexOf('return startInProcess(ctx);', start)
    expect(start).toBeGreaterThan(0)
    expect(end).toBeGreaterThan(start)
    const seg = gws.slice(start, end)
    expect(seg).toContain('setApiWatchdog(false);')
    expect(seg.indexOf('setApiWatchdog(false);')).toBeLessThan(seg.indexOf('server.stop();'))
  })

  it('看门狗在确认失败后、rebindListener 前还要再检查 WATCHDOG_ENABLED', () => {
    const idx = api.indexOf('rebindListener(port, threads);')
    expect(idx).toBeGreaterThan(0)
    const seg = api.slice(Math.max(0, idx - 520), idx)
    expect(seg).toContain('if (!WATCHDOG_ENABLED) continue;')
    expect(seg.lastIndexOf('if (!WATCHDOG_ENABLED) continue;')).toBeGreaterThan(
      seg.indexOf('if (probeState(port) < 0) {'),
    )
  })

  it('启动失败时如果监听已建好，要停掉并关看门狗', () => {
    const catchIdx = gws.indexOf('writeStartFailure(cause);')
    expect(catchIdx).toBeGreaterThan(0)
    const seg = gws.slice(catchIdx, catchIdx + 500)
    expect(seg).toContain('if (server != null)')
    expect(seg).toContain('setApiWatchdog(false);')
    expect(seg).toContain('server.stop();')
    expect(seg).toContain('server = null;')
  })
})