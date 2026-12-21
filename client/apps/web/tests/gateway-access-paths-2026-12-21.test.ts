import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * 2026-12-21 飞牛多入口 / 本地片库根文件回归门禁。
 *
 * 覆盖三条访问路径：fnOS 网关 `/app/meowtv/`、30010 端口直连（含 `/app/meowtv/`
 * 前缀）、PC/TV 把 fpk 当外部后端。任何一条路径漏前缀、漏 `/proxy` 路由，
 * 或片库根目录直接放影片时首页显示为空，都会在这里红。
 */
const REPO = join(__dirname, '..', '..', '..', '..')

function read(...parts: string[]): string {
  return readFileSync(join(REPO, ...parts), 'utf8').replace(/\r\n/g, '\n')
}

const libraryRoutes = read('server', 'host', 'src', 'shared', 'routes', 'LibraryRoutes.java')
const apiRoutes = read('server', 'host', 'src', 'shared', 'routes', 'Api.java')
const playView = read('client', 'apps', 'web', 'src', 'views', 'PlayView.vue')
const libraryView = read('client', 'apps', 'web', 'src', 'views', 'LibraryView.vue')
const libraryApi = read('client', 'apps', 'web', 'src', 'api', 'library.ts')
const meowdHttp = read('client', 'apps', 'fnos', 'meowd', 'src', 'http.rs')
const catEngine = read('server', 'drpy', 'cat-engine.js')
const nginx = read('deploy', 'docker', 'nginx.conf.template')

describe('本地片库根目录直接放影片也要显示', () => {
  it('后端 /api/library 概览的 tops 带根目录 files', () => {
    expect(libraryRoutes).toContain('o.put("dirs", r.optJSONArray("dirs"));')
    expect(libraryRoutes).toContain('o.put("files", r.optJSONArray("files"));')
  })

  it('前端根层按片名归组根文件并支持进入详情', () => {
    expect(libraryApi).toContain('files?: LibraryEntry[]')
    expect(libraryView).toContain('groupByTitle(t.files || [], t.name, \'\')')
    expect(libraryView).toContain('openRootGroup(top, g)')
    expect(libraryView).toContain('groupPosterOf(g, top.id)')
  })
})

describe('fnOS 网关 / 直连 / 外部后端三路径一致', () => {
  it('.strm 302 Location 补上网关前缀', () => {
    expect(apiRoutes).toContain('public static String forwardedPrefix(HttpExchange ex)')
    expect(libraryRoutes).toContain('Api.forwardedPrefix(ex) + "/api/proxy/stream?url="')
  })

  it('PlayView 兼容相对 /proxy? 与带网关前缀的代理地址', () => {
    expect(playView).toContain("raw.startsWith('/proxy?')")
    expect(playView).toContain("u.startsWith('/proxy?')")
    expect(playView).toContain("endsWith('/api/proxy/stream')")
  })

  it('meowd 直连与网关都转发 /proxy，并把默认前缀对齐 appname=meowtv', () => {
    expect(meowdHttp).toContain('.route("/proxy", any(crate::proxy::forward))')
    expect(meowdHttp).toContain('_ => "/app/meowtv".to_string()')
    expect(meowdHttp).toContain('.route("/health", get(crate::health::api_health))')
  })

  it('Docker nginx 也转发 /proxy', () => {
    expect(nginx).toContain('location = /proxy')
  })

  it('猫源 HLS 清单里的回环分片地址同样改写成相对代理', () => {
    expect(catEngine).toContain('mpegurl|m3u8')
    expect(catEngine).toContain('isPlaylist')
  })
})