import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * 2026-12-01 投影仪/OECT 回归门禁。
 *
 * 两条真实故障：
 *  1. 搜索慢源闸门 `acquire(siteGate)` 却 `release(gate)` —— 3 个慢源后慢闸门永久归零，
 *     搜索工作线程全部卡死，之后每轮搜索 0 条、界面一直「搜索中」（OECT 实测 jstack）。
 *  2. 本机网关 paused 后，手动「启用本机执行」仍被 GatewayService 的 paused 闸门拦住，
 *     永远返回空串，界面误报「端口 9978 被占用」（极米 Z8 实测）。
 */
const REPO = join(__dirname, '..', '..', '..', '..')

function read(...parts: string[]): string {
  return readFileSync(join(REPO, ...parts), 'utf8').replace(/\r\n/g, '\n')
}

const api = read('server', 'host', 'src', 'shared', 'ApiServer.java')
const svc = read('client', 'apps', 'tv', 'app', 'src', 'main', 'java', 'com', 'meow', 'tv', 'GatewayService.java')
const gws = read('client', 'apps', 'tv', 'app', 'src', 'main', 'java', 'com', 'meow', 'tv', 'GatewayServer.java')
const bridge = read('client', 'apps', 'tv', 'app', 'src', 'main', 'java', 'com', 'meow', 'tv', 'TvBridge.java')
const main = read('client', 'apps', 'tv', 'app', 'src', 'main', 'java', 'com', 'meow', 'tv', 'MainActivity.java')
const settings = read('client', 'apps', 'web', 'src', 'views', 'SettingsView.vue')
const recovery = read('client', 'apps', 'web', 'src', 'composables', 'useBackendRecovery.ts')
const dex2 = read('server', 'host', 'src', 'shared', 'core', 'Dex2Jvm.java')
const uri = read('server', 'host', 'src', 'android', 'net', 'Uri.java')
const apiIndex = read('client', 'apps', 'web', 'src', 'api', 'index.ts')
const health = read('server', 'host', 'src', 'shared', 'routes', 'HealthRoutes.java')
const poster = read('server', 'host', 'src', 'shared', 'core', 'PosterStore.java')
const logsTs = read('client', 'apps', 'web', 'src', 'api', 'logs.ts')
const searchView = read('client', 'apps', 'web', 'src', 'views', 'SearchView.vue')
const aiTools = read('client', 'apps', 'web', 'src', 'ai', 'tools.ts')
const diagExport = read('client', 'apps', 'web', 'src', 'utils', 'diagnosticsExport.ts')

describe('搜索慢源闸门：申请与归还必须是同一个', () => {
  it('acquire(siteGate) 必须配 siteGate.release()，不能释放主闸门', () => {
    expect(api).toContain('siteGate.tryAcquire(')
    expect(api).toContain('if (acquired) siteGate.release();')
    // 旧的错误写法（慢源许可泄漏的根因）不能再出现
    expect(api).not.toContain('siteGate.acquire();')
    expect(api).not.toMatch(/if \(acquired\) gate\.release\(\);/)
  })

  it('许可等待有界，单个源不能永久占住搜索线程', () => {
    expect(api).toContain('acquired = siteGate.tryAcquire(')
    expect(api).toContain('Math.max(2_000L, siteBudget)')
  })
})

describe('普通 jar 的 Init 注入真实 Application', () => {
  it('优先用 Bridge.context()，不再无条件 new 空 Application（Android 上 mBase 为 null）', () => {
    // 2026-12-01 极米实测：只 new Application 时 Init.context().getPackageName() NPE，
    // /api/App99/detail、/api/Duboku/detail 等一律 500；换真实 Application 后恢复。
    expect(api).toContain('app = platform.Bridge.context();')
    expect(api).toContain('if (app == null || !f.getType().isInstance(app))')
    // 字段名不能写死 c（别的包是混淆名）
    expect(api).toContain('"android.app.Application".equals(cand.getType().getName())')
  })
})

describe('class 形态的 spider jar 也要过 DexJvmFix', () => {
  it('外部转好的 class jar 走 fixClassJar，而不是原样返回', () => {
    // 2026-12-01 OECT 实测：spiderJvm 是外部工具转好的 class jar，里面的
    // AppDrama 系仍是 new Object → detail 抛 ArrayStoreException/AbstractMethodError。
    expect(dex2).toContain('if (!info.hasDex) {')
    expect(dex2).toContain('return fixClassJar(src);')
    expect(dex2).toContain('classfix1-jvm.jar')
    expect(dex2).toContain('DexJvmFix.patchJar(tmp)')
    // 旧写法把 class jar 直接放过去（回归点）
    expect(dex2).not.toContain('info.hasSpiderClass || info.hasNative || !info.hasDex) return src;')
  })

  it('android.net.Uri 桩补了 getScheme（Xunlei8 等磁力源需要）', () => {
    expect(uri).toContain('public String getScheme()')
  })
})

describe('TV 后端地址以原生 prefs 为准，注入不留竞争窗口', () => {
  it('写 localStorage 完成后再 reload（evaluateJavascript 是异步的）', () => {
    // 2026-12-01 投影仪实测：prefs 已切到 192.168.1.20，localStorage 仍是
    // 127.0.0.1:9978；页面每 2 秒向死端口发 /api/_hb，且 injectedApi 已更新
    // 导致 onResume 不再补写。
    expect(main).toContain('web.evaluateJavascript(injectApiBaseJs(api), v -> {')
    expect(main).toContain('injectApiBase(api, () -> {')
    // onResume：地址没变也要补写一次
    expect(main).toContain('地址没变也补写一次')
  })

  it('resolveBase 在 TV 壳优先读 meowTv.connState().api', () => {
    expect(apiIndex).toContain('function nativeTvApi()')
    expect(apiIndex).toContain('if (isTvShell()) {')
    expect(apiIndex).toContain('const native = nativeTvApi()')
  })

  it('后端地址/形态写入同步落盘（apply 异步会丢）', () => {
    // 2026-12-01 实测：saveConn 写 remote 后立刻强杀，mode 仍是 local，
    // 下次启动又把本机网关拉起来。
    expect(bridge).toContain('同步落盘')
    expect((bridge.match(/\.commit\(\);/g) || []).length).toBeGreaterThanOrEqual(4)
    expect(bridge).not.toMatch(/K_MODE,\s*MainActivity\.MODE_PAUSED\)\s*\.apply\(\)/)
  })
})

describe('慢空源退避与 32 位内存收敛', () => {
  it('连续慢空 → 临时跳过（Gulu 10 秒空结果不再每轮拖住）', () => {
    expect(health).toContain('SLOW_EMPTY_STREAK')
    expect(health).toContain('isSlowEmptySkipped')
    expect(health).toContain('slowEmptyStreak')
    expect(api).toContain('isSlowEmptySkipped(s)')
    expect(api).toContain('slowEmptySkipped')
  })

  it('32 位 Android 收紧搜索缓存与海报内存，配重默认关', () => {
    expect(api).toContain('is32BitAndroid() ? 1000 : 3000')
    expect(poster).toContain('is32BitAndroid() ? 16L * 1024 * 1024 : 64L * 1024 * 1024')
    expect(gws).toContain('propInt("debug.meow.ballast", 0)')
  })
})

describe('日志与 AI 面板可观测性', () => {
  it('客户端事件持久化，刷新后现场还在', () => {
    expect(logsTs).toContain("EVENTS_KEY = 'meow.client.events.v1'")
    expect(logsTs).toContain('localStorage.setItem(EVENTS_KEY')
    expect(logsTs).toContain('loadPersistedEvents')
  })

  it('网关启停/崩溃与搜索停滞都进客户端日志', () => {
    expect(recovery).toContain("logEvent('error', 'gateway'")
    expect(recovery).toContain('上次本机网关崩溃记录')
    expect(searchView).toContain('超过 30 秒无任何源返回')
    expect(searchView).toContain('搜索轮询连续失败 5 次')
  })

  it('meow_state 带原生网关状态与崩溃记录', () => {
    expect(aiTools).toContain('native?: {')
    expect(aiTools).toContain('tv?.crashLog?.()')
  })
})

describe('本机网关 paused 后仍可手动启用', () => {
  it('stopService 后必须真的关掉监听（隔离进程不会自己退出）', () => {
    expect(svc).toContain('public void onDestroy()')
    expect(svc).toContain('GatewayServer.stop();')
    expect(svc).toContain('listener stopped')
    // 停用后进程还占 ~93MB RSS，必须自毁；新一次 start 会把 sExiting 清掉
    expect(svc).toContain('sExiting')
    expect(svc).toContain('killProcess(android.os.Process.myPid())')
  })

  it('GatewayService 只在非 force 时被 paused 拦住', () => {
    expect(svc).toContain('ACTION_START_FORCE')
    expect(svc).toContain('MainActivity.MODE_PAUSED.equals(mode) && !force')
    expect(svc).toContain('.putString(MainActivity.K_MODE, "local").commit();')
  })

  it('手动启动走 force 通道（paused 也放行），自动路径保持尊重 paused', () => {
    expect(gws).toContain('static synchronized boolean start(Context ctx, boolean force)')
    expect(gws).toContain('return startIsolated(ctx, force);')
    expect(gws).toContain('if (force) intent.setAction(GatewayService.ACTION_START_FORCE);')
    expect(main).toContain('static boolean startGatewayWatched(android.content.Context ctx, boolean force)')
    // 两个手动入口都必须 force；自动路径（bootstrapLocal/ensure）保持原样
    expect(bridge.match(/MainActivity\.startGatewayWatched\(activity, true\)/g)?.length).toBe(2)
  })

  it('失败提示不再武断说「端口 9978 被占用」', () => {
    expect(settings).not.toContain('端口 9978 被占用')
    expect(settings).toContain('12 秒内未就绪')
    expect(recovery).not.toContain('端口 9978 可能被占用')
    expect(recovery).toContain('12 秒内未就绪')
  })
})

// ---------------------------------------------------------------- 2026-12-01 可观测性批次

const processLog = read(
  'client', 'apps', 'tv', 'app', 'src', 'main', 'java', 'com', 'meow', 'tv', 'ProcessLog.java',
)
const traceStore = read('server', 'host', 'src', 'shared', 'core', 'TraceStore.java')
const traceRoutes = read('server', 'host', 'src', 'shared', 'routes', 'TraceRoutes.java')
const diagView = read('client', 'apps', 'web', 'src', 'views', 'DiagnosticsView.vue')
const logsView = read('client', 'apps', 'web', 'src', 'views', 'LogsView.vue')
const diagTs = read('client', 'apps', 'web', 'src', 'diagnostics.ts')
const mainTs = read('client', 'apps', 'web', 'src', 'main.ts')

describe('网关探活不能在主线程做网络 IO', () => {
  it('主线程入口读缓存，真实探测只留给后台线程', () => {
    expect(gws).toContain('httpListeningCached()')
    expect(gws).toContain('isRunningNow()')
    // 这是主线程抛 NetworkOnMainThreadException 的根因，注释必须留着警示
    expect(gws).toContain('NetworkOnMainThreadException')
    expect(gws).toContain('return httpListeningCached();')
    // 停用后立刻让缓存失效，别让状态卡多显示 1.5 秒「运行中」
    expect(gws).toContain('cachedListening = false;')
  })

  it('onResume/看护/稳定窗口都不再直接连端口', () => {
    // 看护：读缓存
    expect(main).toContain('boolean up = GatewayServer.isRunning();')
    // 补启动与稳定窗口：真实探活在 worker 里
    expect(main).toContain('if (GatewayServer.isRunningNow()) return;')
    expect(main).toContain('"meow-gw-stable"')
  })

  it('冷启动期间看护不抢启动权（避免开机就报 keeper restart #1）', () => {
    expect(main).toContain('boolean booting = isLocalStartInFlight()')
    expect(main).toContain('!up && !booting')
    // 手动「启用本机执行」也要避开看护重复踢（实测会多一条 keeper restart #1）
    expect(main).toContain('sGatewayStartKickAt')
    expect(main).toContain('elapsedRealtime() - sGatewayStartKickAt < 15_000L')
  })

  it('桥线程/服务线程用准确探活', () => {
    expect(bridge).toContain('return GatewayServer.isRunningNow();')
    expect(bridge.match(/GatewayServer\.isRunningNow\(\)/g)?.length).toBeGreaterThanOrEqual(3)
  })
})

describe('旧 WebView 不支持 keepalive fetch：诊断通道改直连', () => {
  it('客户端日志与链路上报不再带 keepalive', () => {
    const clientlog = apiIndex.slice(apiIndex.indexOf('/api/_clientlog'))
    expect(clientlog.slice(0, 900)).not.toContain('keepalive: true')
    const ingest = apiIndex.slice(apiIndex.indexOf('/api/trace/ingest'))
    expect(ingest.slice(0, 900)).not.toContain('keepalive: true')
    expect(apiIndex).toContain('Chromium 66')
  })

  it('离页进度先走 sendBeacon，失败才退回 keepalive', () => {
    expect(apiIndex).toContain('export function pushStateProgressBeacon')
    expect(apiIndex).toContain('nav.sendBeacon(')
    expect(mainTs).toContain('if (pushStateProgressBeacon(item)) return')
    expect(mainTs).toContain('pushStateProgress(item, { keepalive: true })')
  })
})

describe('搜索线程池指标暴露到 /api/health', () => {
  it('inflight/running/闸门等待/许可/超时/轮次全部可读', () => {
    for (const k of [
      'searchInflight', 'searchRunning', 'searchGateWait',
      'searchSlowGatePermits', 'searchTimeouts', 'searchRounds', 'searchSlowEmptySkipped',
    ]) {
      expect(api).toContain(k)
    }
    expect(api).toContain('SEARCH_TIMEOUTS')
  })
})

describe('跨进程日志聚合', () => {
  it('主进程/spider/node 写同一个 process.log，桥里可读尾巴', () => {
    expect(processLog).toContain('process.log')
    expect(processLog).toContain('public static synchronized void append')
    expect(svc).toContain('ProcessLog.append(this, "info", "gateway", "service start requested")')
    expect(bridge).toContain('public String processLogs(int limit)')
    expect(logsTs).toContain('readProcessLogs')
  })

  it('看护重启/恢复也进跨进程日志（不再只有 logcat）', () => {
    expect(main).toContain('keeper restart #')
    expect(main).toContain('keeper recovered after')
  })
})

describe('挂起 trace 的超时看门狗', () => {
  it('超过 120 秒未结束自动判死并补 span', () => {
    expect(traceStore).toContain('HUNG_MS = 120_000L')
    expect(traceStore).toContain('sweepHung')
    expect(traceStore).toContain('TRACE_TIMEOUT')
    expect(traceStore).toContain('startSweeper()')
    expect(traceStore).toContain('scheduleWithFixedDelay')
  })
})

describe('诊断包包含客户端现场', () => {
  it('前端先 POST /api/diagnostics/client，后端随 zip 写 client.json', () => {
    expect(diagView).toContain('exportDiagnosticsBundle')
    expect(diagExport).toContain('/api/diagnostics/client')
    expect(traceRoutes).toContain('handleClientBundle')
    expect(traceRoutes).toContain('put(zip, "client.json", client)')
    expect(traceRoutes).toContain('10 * 60_000L')
  })

  it('错误/失败请求持久化，刷新不丢现场', () => {
    expect(diagTs).toContain("meow.diag.errors.v1")
    expect(diagTs).toContain("meow.diag.netfail.v1")
    expect(diagTs).toContain('persistDiagSoon')
  })
})

describe('日志页实时网关状态块', () => {
  it('轮询 connState 展示模式/地址/运行中/恢复次数', () => {
    expect(logsView).toContain('本机网关')
    expect(logsView).toContain('gatewayRunning')
    expect(logsView).toContain('refreshGateway')
    expect(logsView).toContain("connState")
  })
})

const socketHttp = read(
  'client', 'apps', 'tv', 'app', 'src', 'main', 'java', 'com', 'meow', 'tv', 'SocketHttpServer.java',
)

describe('TV 网关预检头必须覆盖实际发送的自定义头', () => {
  it('Allow-Headers 含 X-Meow-Trace/Scene/Goal（少一个就整条请求判死）', () => {
    expect(socketHttp).toContain('X-Meow-Trace,X-Meow-Scene,X-Meow-Goal')
    expect(socketHttp).toContain('"Content-Type,Range,X-Meow-Token,X-Meow-Trace')
  })

  it('与宿主 ApiServer 的列表保持同步', () => {
    const host = api.match(/Access-Control-Allow-Headers", "([^"]+)"/)?.[1] || ''
    const tv = socketHttp.match(/X-Meow-Token,X-Meow-Trace,X-Meow-Scene,X-Meow-Goal/)?.[0] || ''
    expect(host).toContain('X-Meow-Trace')
    expect(tv).toBe('X-Meow-Token,X-Meow-Trace,X-Meow-Scene,X-Meow-Goal')
  })
})

describe('TV SocketHttpServer 响应体直写底层流（issue #30）', () => {
  it('getResponseBody 不得通过 FilterOutputStream.super.write 逐字节写 Socket', () => {
    const body = socketHttp.slice(socketHttp.indexOf('public OutputStream getResponseBody()'))
    expect(body).toContain('out.write(b, off, len)')
    expect(body).not.toContain('super.write(b, off, len)')
    expect(body).not.toContain('super.write(c)')
  })
})
