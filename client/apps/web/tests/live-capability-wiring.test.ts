import { describe, expect, it } from 'vitest'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

/** 直播能力增强的接线门禁：只查关键入口存在，行为由单测与手测覆盖。 */
const ROOT = join(__dirname, '..', '..', '..', '..')
const SERVER = readFileSync(join(ROOT, 'server', 'host', 'src', 'shared', 'ApiServer.java'), 'utf8')
const API = readFileSync(join(ROOT, 'client', 'apps', 'web', 'src', 'api', 'index.ts'), 'utf8')
const LIVE = readFileSync(join(ROOT, 'client', 'apps', 'web', 'src', 'views', 'LiveView.vue'), 'utf8')
const SETTINGS = readFileSync(
  join(ROOT, 'client', 'apps', 'web', 'src', 'views', 'SettingsView.vue'),
  'utf8',
)

describe('直播能力增强接线', () => {
  it('后端解析逐线路请求头、台标、EPG 与 catchup', () => {
    expect(SERVER).toContain('parsePlaylistMeta')
    expect(SERVER).toContain('applyVlcOptHeader')
    expect(SERVER).toContain('http-user-agent')
    expect(SERVER).toContain('"headers"')
    expect(SERVER).toContain('"logo"')
    expect(SERVER).toContain('"epgId"')
    expect(SERVER).toContain('"catchupSource"')
    expect(SERVER).toContain('parseXmltv')
  })

  it('后端提供 EPG / TVBox lives 预览 / 直播源导入 / 状态摘要接口', () => {
    expect(SERVER).toContain('"/api/live/epg"')
    expect(SERVER).toContain('"/api/live/tvbox-lives"')
    expect(SERVER).toContain('"/api/lives/import"')
    expect(SERVER).toContain('adjacentLiveStatusUrl')
    expect(SERVER).toContain('"sourceHealth"')
    expect(API).toContain('fetchLiveEpg')
    expect(API).toContain('previewTvboxLives')
    expect(API).toContain('importLives')
  })

  it('前端把逐线路 headers 带到播放代理并接入 EPG', () => {
    expect(LIVE).toContain('mergeLineHeaders')
    expect(LIVE).toMatch(/proxyStream\(url, lineHeaderOf\(url\)\)/)
    expect(LIVE).toContain('parseUrls(ch.urls, ch.srcs, ch.headers)')
    expect(LIVE).toContain('buildCatchupUrl')
    expect(LIVE).toContain('programCatchupUrl')
    expect(LIVE).toContain('data-live-epg-panel')
    expect(LIVE).toContain('data-live-epg-btn')
  })

  it('直播列表具备搜索 / 收藏 / 隐藏坏台 / 数字键跳台', () => {
    expect(LIVE).toContain('guideSearch')
    expect(LIVE).toContain('onlyFavorites')
    expect(LIVE).toContain('hideBadChannels')
    expect(LIVE).toContain('toggleFavorite')
    expect(LIVE).toContain('startChannelNumber')
    expect(LIVE).toContain('filterGuideChannels')
  })

  it('设置页可从 TVBox / 源包配置勾选导入直播源', () => {
    expect(SETTINGS).toContain('async function readLiveImport')
    expect(SETTINGS).toContain('async function confirmLiveImport')
    expect(SETTINGS).toContain('importLivesFromConfigPreview')
    expect(SETTINGS).toContain('data-live-import')
    expect(SETTINGS).toContain('查看/导入直播源')
  })

  it('自带每日验活脚本存在且支持多出口合并', () => {
    const p = join(ROOT, 'deploy', 'source-pack', 'check_lives.py')
    expect(existsSync(p)).toBe(true)
    const py = readFileSync(p, 'utf8')
    expect(py).toContain('--freeze-sec')
    expect(py).toContain('--merge')
    expect(py).toContain('live-status.json')
  })
})