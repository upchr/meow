import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { missingRuntimeFromMessage, runtimeSetupForShell } from '../src/utils/runtimeError'

const REPO = join(__dirname, '..', '..', '..', '..')
const home = readFileSync(
  join(REPO, 'client', 'apps', 'web', 'src', 'views', 'HomeView.vue'),
  'utf8',
)
const settings = readFileSync(
  join(REPO, 'client', 'apps', 'web', 'src', 'views', 'SettingsView.vue'),
  'utf8',
)
const server = readFileSync(
  join(REPO, 'server', 'host', 'src', 'shared', 'ApiServer.java'),
  'utf8',
)

describe('缺运行时首页提示', () => {
  it('识别 B站/红果/Park/猫源/drpy 与 py 的错误文案', () => {
    expect(
      missingRuntimeFromMessage('该源需要 Node 运行时（B站引擎）；请到 设置 → 运行时 / 本机插件 安装并启动 Node 运行时'),
    ).toBe('node')
    expect(missingRuntimeFromMessage('红果短剧需要 Node 运行时（drpy 插件 / 端内 Node 模块未启动）')).toBe('node')
    expect(missingRuntimeFromMessage('该源需要 Node 运行时（猫源引擎）')).toBe('node')
    expect(missingRuntimeFromMessage('jsRuntime 未配置：该源是 drpy 脚本，需要先启动 JS 运行时插件')).toBe('node')
    // 同时带 jsRuntime 的 .py 报错必须先归为 Python
    expect(
      missingRuntimeFromMessage('jsRuntime 只支持 .js：.py 源需要 pyrt 或内嵌 CPython（当前运行时 /health 报告 py=false）'),
    ).toBe('python')
    expect(missingRuntimeFromMessage('需要 Python 运行时（pyrt 或内嵌 CPython）')).toBe('python')
    expect(missingRuntimeFromMessage('该站点返回空数据（源可能已失效）')).toBeNull()
  })

  it('按端给出安装入口：TV/iOS/fpk 运行时，PC 本机插件，Web 无安装入口', () => {
    expect(runtimeSetupForShell('node', 'tv', true)).toMatchObject({
      title: '需要 Node 运行时',
      actionLabel: '去安装运行时',
      section: 'runtime',
    })
    expect(runtimeSetupForShell('python', 'ios')).toMatchObject({
      title: 'Python 运行时未就绪',
      actionLabel: '查看运行时',
      section: 'runtime',
    })
    expect(runtimeSetupForShell('python', 'ios').hint).toContain('内置')
    expect(runtimeSetupForShell('python', 'ios').hint).toContain('无需下载安装')
    expect(runtimeSetupForShell('node', 'tauri')).toMatchObject({
      actionLabel: '去本机插件',
      section: 'plugin',
    })
    expect(runtimeSetupForShell('node', 'tv', false)).toMatchObject({
      actionLabel: '',
      section: '',
    })
    expect(runtimeSetupForShell('python', 'web')).toMatchObject({
      actionLabel: '',
      section: '',
    })
  })

  it('首页读取后端 code/msg，失败时展示可操作提示而不是“源失效”', () => {
    expect(home).toContain('missingRuntimeFromMessage(backendMsg)')
    expect(home).toContain('runtimeIssue.value = runtimeNeed')
    expect(home).toContain('runtimeSetupForShell(runtimeIssue.value')
    expect(home).toContain(':title="runtimeGuide ? runtimeGuide.title : error"')
    expect(home).toContain(':hint="emptyStateHint()"')
    expect(home).toContain('@click="openRuntimeSetup"')
    expect(home).toContain("router.push({ name: 'settings', query: { sec } })")
  })

  it('后端导入预览给出真实运行时就绪状态，pending 列出缺运行时站点', () => {
    expect(server).toContain('.put("runtimeNodeReady",')
    expect(server).toContain('.put("runtimeJsReady",')
    expect(server).toContain('.put("runtimePyReady",')
    expect(server).toContain('runtimeMissingReason(api, rtAvail)')
    expect(server).toContain('需要 Python 运行时（pyrt 或内嵌 CPython）')
    expect(server).toContain('需要 JS 运行时（Node 或 QuickJS）')
    expect(settings).toContain('previewRuntimeSummary')
    expect(settings).toContain('runtimePyReady: r.runtimePyReady !== false')
  })
})