/**
 * 2026-12-25 运行时韧性 + 可下载引擎载荷门禁。
 *
 * 覆盖：
 *  - Python 运行时显式设置可写 TMPDIR/TMP/TEMP，getExternalFilesDir(null) 为空时回落 files；
 *  - sync-http 超时清理临时文件、启动时清理旧 meow-sync-*.json；
 *  - meow-entry.cjs 的目录环境变量兜底不被删；
 *  - drpy-engines 载荷契约 / 构建 / 客户端泛化 / 回滚 / APK 兜底链路。
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const ROOT = join(__dirname, '..', '..', '..', '..')
const read = (p: string) => readFileSync(join(ROOT, p), 'utf8').replace(/\r\n/g, '\n')

describe('Python 运行时可写临时目录与外部存储兜底', () => {
  const py = read(
    'client/apps/tv/runtime-python/src/main/java/com/meow/runtime/python/PyService.java',
  )

  it('Python.start 之前设置 TMPDIR/TMP/TEMP 到模块私有目录', () => {
    const prep = py.indexOf('prepareProcessTempDir();')
    const start = py.indexOf('Python.start(')
    expect(prep).toBeGreaterThan(-1)
    expect(start).toBeGreaterThan(prep)
    expect(py).toContain('android.system.Os.setenv("TMPDIR"')
    expect(py).toContain('android.system.Os.setenv("TMP"')
    expect(py).toContain('android.system.Os.setenv("TEMP"')
    expect(py).toContain('new File(getFilesDir(), "py-tmp")')
  })

  it('getExternalFilesDir(null) 为空时回落到 getFilesDir', () => {
    expect(py).toContain('File base = getExternalFilesDir(null);')
    expect(py).toContain('if (base == null) base = getFilesDir();')
    expect(py).toContain('new File(base, "py-scripts")')
  })
})

describe('sync-http 临时文件清理', () => {
  const s = read('server/drpy/sync-http.js')

  it('启动首次定位临时目录时清理旧 meow-sync-*.json', () => {
    expect(s).toContain('function cleanupStaleSyncFiles(dir)')
    expect(s).toContain('cleanupStaleSyncFiles(dir)')
    expect(s).toContain('meow-sync-\\d+-')
  })

  it('超时分支也删除 outFile，不再每次慢请求泄漏一个文件', () => {
    const at = s.indexOf("if (waited === 'timed-out')")
    expect(at).toBeGreaterThan(-1)
    const block = s.slice(at, at + 900)
    expect(block).toContain('unlinkQuiet(outFile)')
    expect(block).toContain('w.terminate()')
  })
})

describe('meow-entry.cjs 环境变量兜底护栏', () => {
  const entry = read('client/apps/tv/app/src/main/assets/meow-entry.cjs')
  const keys = [
    'MEOW_SYNC_HTTP_TMP',
    'TMPDIR',
    'TMP',
    'TEMP',
    'PARKRT_SOURCES',
    'HGXRT_SOURCES',
    'HGXRT_STATE',
    'HPPRT_SOURCES',
    'HPPRT_STATE',
    'PARKRT_CACHE',
    'HGXRT_CACHE',
    'HPPRT_CACHE',
    'HONGGUO_DATA_DIR',
    'CATRT_DATA',
    'BILI_DATA_DIR',
    'MEOW_DRPY_STATE',
  ]
  for (const k of keys) {
    it(`envDefault(${k}) 仍在`, () => {
      expect(entry).toContain(`envDefault('${k}'`)
    })
  }
})

describe('drpy-engines 可下载引擎载荷', () => {
  const contract = JSON.parse(read('deploy/payloads/drpy-engines.json'))
  const host = read(
    'client/apps/tv/app/src/main/java/com/meow/tv/runtime/RuntimePayloadHost.java',
  )
  const node = read(
    'client/apps/tv/app/src/main/java/com/meow/tv/runtime/NodeService.java',
  )
  const bridge = read('client/apps/tv/app/src/main/java/com/meow/tv/TvBridge.java')
  const settings = read('client/apps/web/src/views/SettingsView.vue')
  const sync = read('deploy/scripts/sync-packages.ps1')

  it('契约包含红果/B 站/sync-http，且产物名不会撞 drpy 完整插件包', () => {
    expect(contract.id).toBe('drpy-engines')
    expect(contract.include).toContain('bili-*.js')
    expect(contract.include).toContain('hongguo-cms.js')
    expect(contract.include).toContain('sync-http*.js')
    expect(contract.artifact).toContain('drpyengines-*.zip')
    expect(contract.artifact).toContain('MeowTV_02_drpyengines_*.zip')
    expect(contract.artifact.some((p: string) => p === 'drpy-*.zip')).toBe(false)
  })

  it('NodeService 在随包 node-drpy 之后叠加下载载荷，失败回退随包', () => {
    expect(node).toContain('RuntimePayloadHost.ENGINES_ID')
    expect(node).toContain('overlayTree(enginesPayload, drpyDir)')
    expect(node).toContain('fallback to bundled')
    expect(node).toContain('engines-version.txt')
  })

  it('RuntimePayloadHost 支持多载荷、回滚与随包版本读取', () => {
    expect(host).toContain('ENGINES_ID = "drpy-engines"')
    expect(host).toContain('public static String rollback(')
    expect(host).toContain('previous')
    expect(host).toContain('bundledEnginesVersion(')
    expect(host).toContain('bundledVersion(ctx, id)')
    expect(host).toContain('"drpy-engines-payload"')
  })

  it('桥方法泛化并带回滚，且保留旧方法兼容', () => {
    expect(bridge).toContain('public String payloadStateFor(String id)')
    expect(bridge).toContain('public String payloadCheckCandidatesFor(')
    expect(bridge).toContain('public String payloadCheckFromTextFor(')
    expect(bridge).toContain('public String payloadDownloadCandidatesFor(')
    expect(bridge).toContain('public String payloadApplyFor(String id)')
    expect(bridge).toContain('public String payloadRollback(String id)')
  })

  it('设置页有独立脚本引擎块、更新与回滚，更新中心有入口', () => {
    expect(settings).toContain('data-drpy-engines')
    expect(settings).toContain('enginesInstall()')
    expect(settings).toContain('enginesRollback()')
    expect(settings).toContain('回滚 v{{ enginesPrevious }}')
    expect(sync).toContain("$packages['drpy-engines'] = $ee")
    expect(sync).toContain("MeowTV_02_drpyengines_*.zip")
  })
})

describe('aiwex 缺源包提示（群聊叶问天问题）', () => {
  const server = read('server/host/src/shared/ApiServer.java')

  it('自带源包的仓明确告诉用户点切仓会自动下载，不再只报“判断不了”', () => {
    expect(server).toContain('会自动下载源包')
    expect(server).toContain('直接点「切到这个仓」')
    expect(server).toContain('这个仓没有自带源包，装上对应源包后')
    expect(server).toContain('本端不支持加密源包')
  })
})

describe('checkEngines 行为（假桥）', () => {
  beforeAll(() => {
    localStorage.clear()
    ;(window as unknown as { meowTv: Record<string, unknown> }).meowTv = {
      moduleCheck: () => '{}',
      payloadStateFor: (id: string) =>
        id === 'drpy-engines'
          ? JSON.stringify({
              installed: true,
              version: '0.2.5',
              bundled: '0.2.5',
              rollbackAvailable: false,
            })
          : '{}',
      payloadCheckCandidatesFor: (
        _src: string,
        _tok: string,
        _pipe: string,
        id: string,
      ) => {
        expect(id).toBe('drpy-engines')
        return JSON.stringify({
          ok: true,
          version: '0.2.6',
          size: 1000,
          sha256: 'abc',
          url: 'https://example.test/drpyengines-0.2.6.zip',
        })
      },
    }
  })

  afterAll(() => {
    delete (window as unknown as { meowTv?: unknown }).meowTv
  })

  it('已装随包 0.2.5 + 清单 0.2.6 → 标记可更新', async () => {
    const m = await import('../src/stores/updateCenter')
    const has = await m.checkEngines(true)
    expect(has).toBe(true)
    expect(m.enginesSupported.value).toBe(true)
    expect(m.enginesInstalled.value).toBe(true)
    expect(m.enginesCurrent.value).toBe('0.2.5')
    expect(m.enginesLatest.value?.version).toBe('0.2.6')
    expect(m.enginesUpdateChecked.value).toBe(true)
    expect(m.checking.engines).toBe(false)
  })
})