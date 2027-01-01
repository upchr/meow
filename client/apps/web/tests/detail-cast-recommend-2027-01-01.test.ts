import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * 2027-01-01 详情页对齐 CatTV 的模块门禁：
 * - 演员阵容：/api/douban/credits 优先 /credits（带真实头像），前端演员卡 + 资料弹层；
 * - 相关推荐：/api/douban/recommend（豆瓣 id 或片名+年份），前端横向海报栏；
 * - 选集货架：默认只展示锚点附近 9 集，完整网格收进「全部剧集」弹层（保留分段与 TV 约束）；
 * - 小窗精简控制：只在小窗态隐藏次要控制项，展开后恢复。
 */
const WEB = join(__dirname, '..', 'src')
const HOST = join(__dirname, '..', '..', '..', '..', 'server', 'host', 'src', 'shared', 'ApiServer.java')
const read = (p: string) => readFileSync(join(WEB, p), 'utf8')

describe('详情页升级：演员阵容', () => {
  const detail = read('views/DetailView.vue')
  const api = read('api/index.ts')
  const host = readFileSync(HOST, 'utf8')

  it('宿主 /credits 优先取带头像的演职员，不再只读 movie actors 名字', () => {
    expect(host).toContain('/credits')
    expect(host).toContain('handleDoubanCredits')
    expect(host).toContain('.put("avatar", avatar)')
    // 旧实现只调 movie/{id}，头像恒空；新实现要允许 tv 缺省情况
    expect(host).toContain('"/" + k + "/" + id + "/credits"')
  })

  it('前端演员卡：豆瓣头像 + 其他源名字兜底；有卡片时不再重复「主演：」文本', () => {
    expect(detail).toContain('detail-cast-section')
    expect(detail).toContain('detail-cast-card')
    expect(detail).toContain('v-if="item.vod_actor && !biliUgcId && !actorCards.length"')
    expect(detail).toContain('splitActorNames')
    expect(api).toContain('fetchDoubanCredits')
    expect(api).toContain('id?: string')
    expect(api).toContain('role?: string')
  })

  it('演员资料弹层：懒加载 person，TV 可返回/Esc 关闭', () => {
    expect(api).toContain('/api/douban/person')
    expect(host).toContain('/celebrity/')
    expect(detail).toContain('detail-actor-sheet')
    expect(detail).toContain('openActorSheet')
    expect(detail).toContain('closeActorSheet')
    expect(detail).toContain('actorSheetBackHandler')
    expect(detail).toContain('搜索 TA 的作品')
  })
})

describe('详情页升级：相关推荐', () => {
  const detail = read('views/DetailView.vue')
  const api = read('api/index.ts')
  const host = readFileSync(HOST, 'utf8')

  it('宿主新增 /recommendations 与标题解析，结果映射为 VodItem 形状', () => {
    expect(host).toContain('"/api/douban/recommend"')
    expect(host).toContain('handleDoubanRecommend')
    expect(host).toContain('/recommendations')
    expect(host).toContain('doubanResolveSubject')
  })

  it('前端相关推荐栏：非 B 站走豆瓣推荐，无结果整块不渲染', () => {
    expect(api).toContain('fetchDoubanRecommend')
    expect(detail).toContain('detail-recommend')
    expect(detail).toContain('detail-rec-rail')
    expect(detail).toContain('openRecommend')
    expect(detail).toContain('v-if="!isBiliSite && (recItems.length || recLoading)"')
  })
})

describe('详情页升级：选集货架与全部剧集面板', () => {
  const detail = read('views/DetailView.vue')
  const css = read('styles/tokens.css')

  it('货架只展示锚点附近 9 集，纯数字集名不再重复第二行', () => {
    expect(detail).toContain('const SHELF_MAX = 9')
    expect(detail).toContain('shelfItems')
    expect(detail).toContain('detail-ep-shelf')
    expect(detail).toContain('epTileSub')
    expect(detail).toContain('detail-ep-card--plain')
  })

  it('完整网格移到全部剧集弹层，保留原有分段/焦点/TV 约束', () => {
    expect(detail).toContain('data-all-eps-trigger')
    expect(detail).toContain('openAllEpisodes')
    expect(detail).toContain('data-all-eps-sheet')
    expect(detail).toContain('@click="selectEpPage(p - 1)"')
    // 仍兼容 tv-nav 的两个结构门禁
    expect(detail).toContain('max-h-[52vh] overflow-y-auto px-2 pb-2 pt-1')
    expect(detail).toContain('max-sm:grid-cols-4')
    // 弹层关闭后回到触发按钮
    expect(detail).toContain('focusTvSelector(\'[data-all-eps-trigger]\', 80)')
  })
})

describe('详情页升级：小窗精简控制条', () => {
  const player = read('components/player/VideoPlayer.vue')
  const css = read('styles/tokens.css')

  it('次要控制项带 meow-ctrl-opt；仅小窗态隐藏，展开后恢复', () => {
    expect(player).toContain('meow-ctrl-opt')
    expect(player).toContain('title="重新播放"')
    expect(css).toContain('.detail-inline-player:not(.detail-inline-player--expanded) .meow-player-inline .meow-ctrl-opt')
    expect(css).toContain('display: none !important;')
  })
})

describe('详情页升级：低内核安全约束', () => {
  it('新增样式全部使用老内核可识别属性（不引 aspect-ratio / color-mix / inset 简写）', () => {
    const css = read('styles/tokens.css')
    const start = css.indexOf('.detail-meta-strip')
    expect(start).toBeGreaterThan(0)
    const raw = css.slice(start, css.indexOf('/* 列表页 / 搜索页的吸顶玻璃条', start))
    const block = raw.replace(/\/\*[\s\S]*?\*\//g, '')
    expect(block).not.toContain('aspect-ratio')
    expect(block).not.toContain('color-mix')
    expect(block).not.toMatch(/(?:^|[;{\s])inset\s*:/)
  })
})
