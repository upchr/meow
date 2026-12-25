import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * 2026-12-25 群聊问题回归：
 *  - 猫源里的「虎牙|直播」等 CMS 站点返回 video/x-flv，点播页也要能走 mpegts.js；
 *  - TV 运行时区要显示版本号，并像 PC 插件一样自动检查出「发现 vX」。
 */
const REPO = join(__dirname, '..', '..', '..', '..')
const read = (...p: string[]) => readFileSync(join(REPO, ...p), 'utf8').replace(/\r\n/g, '\n')

const VIDEO_PLAYER = read('client', 'apps', 'web', 'src', 'components', 'player', 'VideoPlayer.vue')
const SETTINGS = read('client', 'apps', 'web', 'src', 'views', 'SettingsView.vue')
const UPDATE_CENTER = read('client', 'apps', 'web', 'src', 'stores', 'updateCenter.ts')

describe('点播页支持 HTTP-FLV（猫源虎牙直播等）', () => {
  it('VideoPlayer 懒加载 mpegts.js，按 playFormat=flv 或 /flv 地址识别', () => {
    expect(VIDEO_PLAYER).toContain("await import('mpegts.js')")
    expect(VIDEO_PLAYER).toContain('loadMpegts')
    expect(VIDEO_PLAYER).toContain("String(props.playFormat || '').toLowerCase().includes('flv')")
    expect(VIDEO_PLAYER).toContain('const isFlv')
    expect(VIDEO_PLAYER).toContain('mpegtsPlayer.value = p')
  })

  it('FLV 走 mpegts.js（isLive），换源/销毁时清理实例', () => {
    expect(VIDEO_PLAYER).toContain("{ type: 'flv', isLive: true, url }")
    expect(VIDEO_PLAYER).toContain('enableStashBuffer: false')
    const destroy = VIDEO_PLAYER.slice(VIDEO_PLAYER.indexOf('function destroyHls()'))
    expect(destroy).toContain('mpegtsPlayer.value')
    expect(destroy).toContain('mp.detachMediaElement()')
    expect(destroy).toContain('mp.destroy()')
  })
})

describe('TV 运行时模块版本展示与自动更新提示', () => {
  it('运行中的 Node/Python 模块显示版本号', () => {
    expect(SETTINGS).toContain(' · v${modState.version}')
    expect(SETTINGS).toContain('运行中 · v${pyModState.version || \'-\'} · 端口 ${pyModState.port}')
  })

  it('运行时区展示「发现 vX」并切换按钮为「更新」', () => {
    expect(SETTINGS).toContain('moduleLatest')
    expect(SETTINGS).toContain('pythonLatest')
    expect(SETTINGS).toContain('发现 v{{ moduleLatest.version }}')
    expect(SETTINGS).toContain('发现 v{{ pythonLatest.version }}')
    expect(SETTINGS).toContain("moduleLatest ? '更新' : modState.installed ? '检查更新'")
    expect(SETTINGS).toContain("pythonLatest ? '更新' : pyModState.installed ? '检查更新'")
  })

  it('左侧「运行时」导航项在任一运行时/组件有更新时显示升级红点', () => {
    expect(SETTINGS).toContain('const runtimeHasUpdate = computed')
    expect(SETTINGS).toContain('i.id === \'runtime\' && runtimeHasUpdate')
    expect(SETTINGS).toContain('modState.value.installed && moduleLatest.value')
    expect(SETTINGS).toContain('pyModState.value.installed && pythonLatest.value')
    expect(SETTINGS).toContain('payloadInstalled.value && payloadLatest.value')
    expect(SETTINGS).toContain('运行时模块有可用更新')
  })

  it('后台自动检查覆盖弹幕载荷，并共用 TV 运行时自动检查开关', () => {
    expect(UPDATE_CENTER).toContain("if (autoCheckDue('payload')) jobs.push(checkPayload(true))")
    expect(UPDATE_CENTER).toContain("kind === 'module' || kind === 'python' || kind === 'payload'")
    expect(UPDATE_CENTER).toContain("kind === 'payload') && !hasTvModule()")
  })
})