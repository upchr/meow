import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * 离线缓存页的配额/位置提示优化门禁（2026-12-21）。
 *
 * 用户反馈：
 *  1. 默认 8GB 配额不该所有端硬编码，缓存页也要能直接调整；
 *  2.「缓存在后端的数据目录里…要真离线请用 PC 端」在 TV 本机网关页面
 *     与事实相反，应按本机/远程后端分别说明；
 *  3.「U盘目录：未授权 / 设置U盘目录」放在缓存页顶部，容易被理解成
 *     不授权 U 盘就不能缓存——它其实只是可选导出目的地。
 */
const REPO = join(__dirname, '..', '..', '..', '..')
const CACHE = readFileSync(
  join(REPO, 'client', 'apps', 'web', 'src', 'components', 'library', 'CachePanel.vue'),
  'utf8',
)
const SETTINGS = readFileSync(
  join(REPO, 'client', 'apps', 'web', 'src', 'views', 'SettingsView.vue'),
  'utf8',
)
const VIDEO_CACHE = readFileSync(
  join(REPO, 'server', 'host', 'src', 'shared', 'core', 'VideoCache.java'),
  'utf8',
)
const ROUTES = readFileSync(
  join(REPO, 'server', 'host', 'src', 'shared', 'routes', 'CacheRoutes.java'),
  'utf8',
)

describe('离线缓存：配额与提示优化', () => {
  it('默认配额不再全端写死 8GB：按平台+可用空间自动，并暴露自动/剩余空间字段', () => {
    expect(VIDEO_CACHE).toContain('DEFAULT_ANDROID_QUOTA_GB')
    expect(VIDEO_CACHE).toContain('DEFAULT_DESKTOP_QUOTA_GB')
    expect(VIDEO_CACHE).toContain('diskFreeBytes()')
    expect(VIDEO_CACHE).toContain('quotaAuto()')
    expect(VIDEO_CACHE).toContain('getUsableSpace()')
    expect(VIDEO_CACHE).toContain('DISK_RESERVE_BYTES')
    expect(ROUTES).toContain('.put("quotaAuto", core.VideoCache.quotaAuto())')
    expect(ROUTES).toContain('.put("diskFreeBytes", core.VideoCache.diskFreeBytes())')
  })

  it('缓存页可直接调整配额与超限清理策略，并显示接近上限/空间不足提示', () => {
    expect(CACHE).toContain('调整配额')
    expect(CACHE).toContain('toggleQuotaPanel')
    expect(CACHE).toContain('saveQuotaConfig')
    expect(CACHE).toContain('自动清理最旧')
    expect(CACHE).toContain('只提示不删除')
    expect(CACHE).toContain('继续下载会清理最旧缓存')
    expect(CACHE).toContain('剩余空间不足')
    expect(SETTINGS).toContain('cacheQuotaAuto')
    expect(SETTINGS).toContain('当前为自动配额')
  })

  it('位置说明按本机/远程后端区分，不再只有 PC/Web 口径', () => {
    expect(CACHE).toContain('backendIsLocal')
    expect(CACHE).toContain('cacheLocationHint')
    expect(CACHE).toContain('缓存保存在当前设备的数据目录，断网也能播放。')
    expect(CACHE).toContain('缓存保存在后端服务器上')
    expect(CACHE).not.toContain('PC 端后端就在本机')
  })

  it('实际目录与可用空间默认折叠在「存储详情」里', () => {
    expect(CACHE).toContain('showStorageDetails')
    expect(CACHE).toContain('存储详情')
    const at = CACHE.indexOf("'收起存储详情'")
    expect(at).toBeGreaterThan(0)
    expect(CACHE.slice(at, at + 700)).toContain('实际目录：')
    expect(CACHE.slice(at, at + 700)).toContain('可用空间：')
  })

  it('U盘导出目录收进剧集详情并标明是可选导出，不再在缓存页顶部常驻', () => {
    expect(CACHE).not.toContain('设置U盘目录')
    expect(CACHE).toContain('选择导出目录')
    expect(CACHE).toContain('导出到 U盘/外接存储（可选）')
    expect(CACHE).toContain('不影响离线缓存本身')
    const top = CACHE.slice(0, CACHE.indexOf('openedVod">'))
    expect(top).not.toContain('U盘目录：')
  })
})