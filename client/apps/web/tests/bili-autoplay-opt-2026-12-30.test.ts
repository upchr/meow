import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * 2026-12-30 B 站自动连播/首页缓存/详情预取链路门禁。
 * 都是行为契约：不锁具体实现细节，只锁“别再退回整页重载/预览抢方向键/无缓存清屏”。
 */
const ROOT = join(__dirname, '..', '..', '..', '..')
const WEB = join('client', 'apps', 'web', 'src')
const read = (...parts: string[]) => readFileSync(join(ROOT, ...parts), 'utf8').replace(/\r\n/g, '\n')

const player = read(WEB, 'components', 'player', 'VideoPlayer.vue')
const play = read(WEB, 'views', 'PlayView.vue')
const home = read(WEB, 'views', 'HomeView.vue')
const detail = read(WEB, 'views', 'DetailView.vue')
const poster = read(WEB, 'components', 'common', 'PosterCard.vue')
const app = read(WEB, 'App.vue')
const biliApi = read('server', 'drpy', 'bili-api.js')
const biliEngine = read('server', 'drpy', 'bili-engine.js')

describe('海报预览 feedMode 不抢占播放页 TV 全局状态', () => {
  it('feedMode 下不注册 keydown/__meowTvKeyOwner/返回链，卸载也不清 owner', () => {
    expect(player).toContain("if (!props.feedMode) {\n    window.addEventListener('keydown', onKey)")
    expect(player).toContain('预览从未占用，不能在这里清掉')
    // 整段注册在 feedMode 分支内（从 mount 到 keydown 之间）
    const i = player.indexOf("if (!props.feedMode) {\n    window.addEventListener('keydown', onKey)")
    const j = player.indexOf('__meowTvKeyOwner = true', i)
    expect(i).toBeGreaterThan(-1)
    expect(j).toBeGreaterThan(i)
    expect(j - i).toBeLessThan(950)
  })
})

describe('B 站相关推荐自动连播站内切换', () => {
  it('playBiliRelated 不再整页 replace，改用 router.replace + bili_related 换 key', () => {
    expect(play).not.toContain('window.location.replace(url)')
    expect(play).toContain('bili_related: String(Date.now())')
    expect(play).toContain('__meowBiliRelatedNav')
    expect(app).toContain('route.query.bili_related')
    expect(app).toContain("route.name === 'extPlay' ? route.fullPath : route.path")
  })

  it('相关推荐/下一季/倒计时都走预取', () => {
    expect(play).toContain('function prefetchBiliRelatedItem')
    expect(play).toContain('function prefetchBiliNextSeason')
    expect(play).toContain('prefetchBiliRelatedItem(item)')
    expect(play).toContain('prefetchBiliNextSeason()')
    // 单 P 倒计时/最后一项都提前解析，不再等切了才请求
    expect(play).toContain('watch(biliRelated')
    expect(play).toContain('prefetchBiliRelatedItem(rel)')
  })
})

describe('首页单 P 海报直达与分类缓存', () => {
  it('后端 mapUgcItem 透传分 P 数，前端只对 videos===1 的 BV/av 直跳播放', () => {
    expect(biliApi).toContain('v.bili_videos = String(Math.floor(videos))')
    expect(poster).toContain('directPlay?: boolean')
    expect(poster).toContain("flag: 'B站视频'")
    expect(poster).toContain("name: 'play'")
    expect(home).toContain('function isBiliSingleP')
    expect(home).toContain('Number(item.bili_videos) === 1')
    expect(home).toContain(':direct-play="!biliSelectMode && isBiliSingleP(item)"')
  })

  it('首页按分类缓存 + 保留旧片墙 + 空闲预取下一胶囊 + 站点快照持久化', () => {
    expect(home).toContain('function homeCategoryCacheKey')
    expect(home).toContain('function restoreCategorySnap')
    expect(home).toContain('function scheduleAdjacentCategoryPrefetch')
    expect(home).toContain('function persistHomeSnap')
    expect(home).toContain('function readPersistedHomeSnap')
    expect(home).toContain('v-if="loading && !list.length"')
    expect(home).toContain('data-category-loading')
    expect(home).toContain('listCategoryKey')
  })

  it('后端分类第一页短缓存：B 站 60s 内存缓存、红果沿用 CmsSource 2 分钟缓存', () => {
    expect(biliEngine).toContain('CATEGORY_CACHE_TTL_MS = 60_000')
    expect(biliEngine).toContain('categoryCache.get(ck)')
  })
})

describe('详情页减负与首集预取复用', () => {
  it('评论区/相关推荐/UP 主视频滚到附近才加载并错峰', () => {
    expect(detail).toContain('data-bili-lazy-sentinel')
    expect(detail).toContain('function startBiliSecondary')
    expect(detail).toContain('function checkBiliLazy')
    expect(detail).toContain('biliSecondaryTimers.push')
    // 首屏不再同时打 comments/related/space 三路
    const fn = detail.slice(detail.indexOf('function maybeLoadBiliComments'), detail.indexOf('function changeCommentsSort'))
    expect(fn).toContain('checkBiliLazy')
    expect(fn).not.toContain('void maybeLoadBiliRelated(v)')
  })

  it('UP 主名是纯英文/数字 ID 也要显示（不能走会丢 ASCII 的 cleanLine）', () => {
    expect(detail).toContain("UP主：<span class=\"text-ink-2\">{{ biliUpName || '未知' }}</span>")
    expect(detail).not.toContain("cleanLine(biliUpName")
  })

  it('首集探 play 的结果写入 PlayView 同款 playPrefetch', () => {
    expect(detail).toContain('function storeFirstPlayPrefetch')
    expect(detail).toContain('putPlayPrefetch(prefetchKey(site, lineName, detailSafeDecode(epUrl))')
    expect(detail).toContain('storeFirstPlayPrefetch(line.name, first.url, pr)')
  })
})

describe('B 站排行榜 -352 风控兜底', () => {
  it('ranking/rank 遇到 -352 回退热门榜并带提示', () => {
    expect(biliApi).toContain('function rankRiskFallback')
    expect(biliApi).toContain("category('popular', 1, {})")
    expect(biliApi).toContain('已为你显示热门榜')
  })
})