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

  it('同片名不同季：片名归一化第X季/Season N，匹配优先同年并带短缓存', () => {
    expect(host).toContain('doubanSeasonNum')
    expect(host).toContain('第\\\\s*([0-9０-９零〇一二三四五六七八九十两]+)\\\\s*季')
    expect(host).toContain('(?i)\\\\bseason')
    expect(host).toContain('if (prefixYear != null) return prefixYear')
    // 重复进详情 / credits 与 recommend 并发时，搜索与上游结果走短缓存
    expect(host).toContain('DOUBAN_GET_CACHE')
    expect(host).toContain('DOUBAN_SEARCH_LOCK')
    expect(host).toContain('DOUBAN_SEARCH_TTL_MS')
  })
})

describe('详情页升级：TV 方向键聚焦', () => {
  const detail = read('views/DetailView.vue')
  const css = read('styles/tokens.css')

  it('新增单集/选集/演员/推荐卡片全部是原生 button，可被 tv-nav 几何选焦', () => {
    for (const cls of [
      'detail-single-ep-main',
      'detail-single-ep-cache',
      'detail-ep-card',
      'detail-cast-card',
      'detail-rec-card',
      'detail-inline-pill',
    ]) {
      expect(detail).toMatch(new RegExp(`<button[^>]*class="[^"]*\\b${cls.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`))
    }
    // 不能把这些新控件排除在 tv-nav 之外；焦点环由 tv-nav 的 .meow-tv-focus 统一画
    expect(detail).not.toMatch(/detail-(?:cast|rec|ep|single-ep)[^>]*data-tv-skip/)
    expect(css).not.toContain('.detail-cast-card .meow-tv-focus')
    expect(css).toContain('html[data-input=\'touch\'] .meow-tv-focus')
    // 小窗开播前清掉残留输入框焦点，否则遥控方向键会被当成输入而唤不出控制栏
    expect(detail).toContain('function blurTypingFocus()')
    expect(detail).toContain('blurTypingFocus()\n  clearInlineRecover()')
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
  const detail = read('views/DetailView.vue')

  it('次要控制项带 meow-ctrl-opt；仅小窗态隐藏，展开后恢复', () => {
    expect(player).toContain('meow-ctrl-opt')
    expect(player).toContain('title="重新播放"')
    expect(css).toContain('.detail-inline-player:not(.detail-inline-player--expanded) .meow-player-inline .meow-ctrl-opt')
    expect(css).toContain('display: none !important;')
  })

  it('小窗态竖向手势放给详情页滚动：stage touch-action 放开为 pan-y，展开后仍为 none', () => {
    expect(player).toContain("'meow-player-stage'")
    expect(css).toContain('.detail-inline-player:not(.detail-inline-player--expanded) .meow-player-inline .meow-player-stage')
    expect(css).toMatch(/\.detail-inline-player:not\(\.detail-inline-player--expanded\) \.meow-player-inline \.meow-player-stage \{[\s\S]*?touch-action: pan-y !important;/)
    // pointermove / wheel 里发现 stage 是 pan-y 时直接放行，不能继续进亮度/音量分支
    expect(player).toContain('function inlinePageScrollAllowed')
    expect(player).toContain('inlinePageScrollAllowed(stageEl)')
    expect(player).toContain('if (inlinePageScrollAllowed(e.currentTarget)) return')
    expect(player).toContain('endLongPress()\n    return')
  })

  it('小窗态不抢 tv-nav 方向键所有权（否则滚窗被跳过），展开后恢复', () => {
    expect(player).toContain('inlineExpanded?: boolean')
    expect(detail).toContain(':inline-expanded="inlineExpanded"')
    expect(player).toContain('if (props.inlineMode && !props.inlineExpanded) {')
    expect(player).toContain('__meowTvKeyOwner = false')
    expect(player).toContain('__meowTvKeyOwner = true')
    expect(player).toContain('if (props.inlineMode && !props.inlineExpanded) return')
    expect(player).toContain('(window as any).__meowTvKeyOwner = !(inline && !expanded)')
    // 竖屏吸顶小窗用 data-sticky-top 锚点给 tv-nav 算顶部遮挡
    expect(detail).toContain('class="detail-inline-sticky-anchor"')
    expect(detail).toContain('data-sticky-top')
    expect(css).toContain('.detail-inline-sticky-anchor')
    expect(css).toMatch(/\.detail-inline-sticky-anchor \{[\s\S]*?top: var\(--header-h\);[\s\S]*?height: 56\.25vw;/)
    // 竖屏吸顶小窗的浮层按钮显式参与遥控器聚焦（不按钉住层跳过，也不触发布局滚动）
    expect(detail).toContain('class="detail-inline-actions pointer-events-auto absolute right-2 top-2 z-40 flex items-center gap-1.5" data-tv-pinned-focus')
    expect(detail).toContain('class="detail-inline-error-actions" data-tv-pinned-focus')
    const tvNav = readFileSync(join(__dirname, '..', '..', 'tv', 'app', 'src', 'main', 'assets', 'tv-nav.js'), 'utf8')
    expect(tvNav).toContain("n.hasAttribute('data-tv-pinned-focus')")
    expect(tvNav).toContain("el.closest('[data-tv-pinned-focus]')")
    // 竖屏 fixed 小窗里的播放器控制条聚焦不能让 window 跟着滚（会触发 -50px 跳动）
    expect(tvNav).toContain('for (var fixedNode = el;')
    expect(tvNav).toContain("getComputedStyle(fixedNode).position === 'fixed'")
  })
})

describe('详情页升级：小窗浮层自动淡出 / 倒序切换 / 竖屏继续看条', () => {
  const detail = read('views/DetailView.vue')
  const css = read('styles/tokens.css')

  it('小窗顶部浮层无操作自动淡出，触屏/鼠标/遥控器/焦点可唤回', () => {
    expect(detail).toContain('INLINE_CHROME_IDLE_MS = 3500')
    expect(detail).toContain('inlineChromeHidden')
    expect(detail).toContain('onInlineChromeActivity')
    expect(detail).toContain('onInlineChromeKeydown')
    expect(detail).toContain("window.addEventListener('keydown', onInlineChromeKeydown, true)")
    // TV 壳调 __meowTvNav 不产生 DOM keydown，须跟随 tv-nav 的焦点广播唤回浮层
    expect(detail).toContain("window.addEventListener('meow:tv-focus', onInlineChromeActivity)")
    expect(detail).toContain("window.removeEventListener('meow:tv-focus', onInlineChromeActivity)")
    // 焦点停在「展开/关闭」上时不能到点淡出，否则 visibility:hidden 会把当前焦点吞掉
    expect(detail).toContain('function inlineChromeFocused()')
    expect(detail).toContain("document.querySelector('.detail-inline-actions .meow-tv-focus')")
    expect(detail).toContain('if (inlineChromeFocused()) {')
    expect(detail).toContain('detail-inline-chrome-hidden')
    expect(css).toContain('.detail-inline-chrome-hidden .detail-inline-actions')
    expect(css).toContain('visibility: hidden;')
    // 遥控 key 模式浮层不能靠 DOM keydown 唤回，必须常显可聚焦
    expect(css).toContain("html[data-tv='1'][data-input='key'] .detail-inline-chrome-hidden .detail-inline-actions")
  })

  it('全部剧集支持正/倒序切换，仍按源原始下标播放与标新', () => {
    expect(detail).toContain('const epReverse = ref(false)')
    expect(detail).toContain('function epOriginalIndex')
    expect(detail).toContain('function toggleEpOrder')
    expect(detail).toContain('data-ep-order-toggle')
    expect(detail).toContain('epPageRangeLabel')
    expect(detail).toContain('isNewEp(epOriginalIndex(epIdx))')
    expect(detail).toContain(':data-ep-index="epOriginalIndex(epIdx)"')
    expect(css).toContain('.detail-ep-order-btn.is-on')
  })

  it('竖屏滑过主按钮后出现底部「继续看」条，内嵌播放/误关恢复时让位', () => {
    expect(detail).toContain('data-mobile-resume')
    expect(detail).toContain('showCompact && !inlineActive && lines.length && !inlineRecover')
    expect(detail).toContain('mobileResumeTitle')
    expect(detail).toContain('onMobileResumeClick')
    expect(css).toContain('.detail-mobile-resume')
    expect(css).toContain('@media (max-width: 767px) and (orientation: portrait)')
    expect(css).toContain('bottom: calc(var(--tabbar-clear, 0px) + 0.65rem)')
  })
})

describe('详情页升级：小窗加载信息 / 误关恢复 / 竖屏滚动收底栏', () => {
  const detail = read('views/DetailView.vue')
  const css = read('styles/tokens.css')

  it('小窗加载与错误占位带片名、集名和线路名', () => {
    expect(detail).toContain('detail-inline-loading-title')
    expect(detail).toContain('detail-inline-loading-chip')
    expect(detail).toContain('detail-inline-error-context')
    expect(css).toContain('.detail-inline-loading-ring')
    expect(css).toContain('.detail-inline-error-btn.is-primary')
  })

  it('误关小窗后 6.5 秒内可一键恢复播放，「继续看」条避让', () => {
    expect(detail).toContain('data-inline-recover')
    expect(detail).toContain('function armInlineRecover')
    expect(detail).toContain('function restoreInline')
    expect(detail).toContain('inlineRecover && !inlineActive')
    expect(detail).toContain('6500')
    expect(css).toContain('.detail-inline-recover')
    expect(css).toContain('@keyframes detail-recover-in')
  })

  it('竖屏详情下滑收起底部标签栏，上滑/离开/展开全屏恢复', () => {
    expect(detail).toContain('detail-mobile-nav-quiet')
    expect(detail).toContain('evalDetailMobileNavQuiet')
    expect(detail).toContain('onInlineExpandedChange')
    expect(css).toContain('html.detail-mobile-nav-quiet .mobile-tabbar')
    expect(css).toContain('html.detail-mobile-nav-quiet .detail-mobile-resume')
  })

  it('内嵌小窗播放中主按钮切为全屏播放/加载/重试，不再挂着立即播放', () => {
    expect(detail).toContain('const primaryPlayLabel = computed')
    expect(detail).toContain('function onPrimaryPlay')
    expect(detail).toContain("return '全屏播放'")
    expect(detail).toContain("return '重试播放'")
    expect(detail).toContain('detail-primary-spin')
    expect(css).toContain('.detail-primary-spin')
    expect(css).toContain('.detail-inline-actions .detail-inline-pill')
  })

  it('首页继续观看卡没有可显示的简介/演职员时不渲染空「剧情简介」右栏', () => {
    const home = read('views/HomeView.vue')
    expect(home).toContain('const resumeSideVisible = computed(')
    expect(home).toContain('v-if="resumeSideVisible"')
    expect(home).toContain('!isTvEnv()')
    expect(home).toContain("resumeIntro ? '剧情简介' : '影片信息'")
    expect(home).not.toContain('v-if="resumeIntro || resumeChips.length || resumeStaff.length"')
  })
})

describe('详情页升级：进度细条 / 全部演员 / 本地 SWR 缓存', () => {
  const detail = read('views/DetailView.vue')
  const css = read('styles/tokens.css')
  const swr = read('utils/doubanSwr.ts')

  it('选集货架 / 单集 / 全部剧集给上次观看那一集画进度细条', () => {
    expect(detail).toContain('function epWatchPct')
    expect(detail).toContain('pct: epWatchPct(index)')
    expect(detail).toContain('v-if="pct > 0" class="detail-ep-progress"')
    expect(detail).toContain('v-if="singleEp.pct > 0" class="detail-single-ep-progress"')
    expect(detail).toContain('class="detail-ep-grid-progress"')
    expect(detail).toContain('dur: typeof own.dur')
    expect(detail).toContain('dur: typeof it.dur')
    expect(css).toContain('.detail-ep-progress,')
    expect(css).toContain('.detail-ep-grid-progress {')
    expect(css).toContain('.detail-ep-card {')
  })

  it('主按钮 / 竖屏底部继续看条的集名统一为「第 N 集」', () => {
    expect(detail).toContain('继续看 ${inlineEpDisplayName(lastWatched.value.label)}')
    expect(detail).not.toContain('继续看 ${lastWatched.value.label}')
  })

  it('演员超过 5 位提供「全部 N 位」网格弹层，原生 button、可返回/Esc 关闭', () => {
    expect(detail).toContain('data-all-cast-trigger')
    expect(detail).toContain('data-all-cast-sheet')
    expect(detail).toContain('const allCastOpen = ref(false)')
    expect(detail).toContain('function openAllCast')
    expect(detail).toContain('function closeAllCast')
    expect(detail).toContain('function openActorFromAllCast')
    expect(detail).toContain('v-if="allCastOpen"')
    expect(detail).toContain('class="detail-cast-card detail-cast-card--grid"')
    expect(detail).toMatch(/<button\s+v-if="!creditsLoading && actorCards\.length > 5"[\s\S]*?data-all-cast-trigger/)
    expect(css).toContain('.detail-cast-grid')
    expect(css).toContain('grid-template-columns: repeat(4, minmax(0, 1fr))')
    expect(css).toContain('grid-template-columns: repeat(6, minmax(0, 1fr))')
    // 全部演员不是被排除的控件
    expect(detail).not.toMatch(/detail-cast-card--grid[^>]*data-tv-skip/)
  })

  it('演员首开没有名字兜底时显示骨架，拉取结束后收起，不再晚几秒突然顶出内容', () => {
    expect(detail).toContain('v-if="actorCards.length || creditsLoading"')
    expect(detail).toContain('creditActors.length ? \'豆瓣资料\' : \'主演\'')
    expect(detail).toContain('detail-cast-card--ghost')
    expect(detail).toContain('class="detail-cast-avatar skeleton"')
    expect(detail).toContain('creditsLoading.value = true')
    expect(detail).toContain('if (seq === creditSeq) creditsLoading.value = false')
    expect(css).toContain('.detail-cast-card--ghost')
  })

  it('豆瓣资料走 localStorage SWR：新鲜期直接命中，过期先展示再后台刷新', () => {
    expect(detail).toContain("import { readDoubanSwr, writeDoubanSwr } from '@/utils/doubanSwr'")
    expect(detail).toContain('CREDITS_SWR_TTL_MS')
    expect(detail).toContain('RECOMMEND_SWR_TTL_MS')
    expect(detail).toContain('PERSON_SWR_TTL_MS')
    expect(detail).toContain('readDoubanSwr<DoubanCredits>')
    expect(detail).toContain('readDoubanSwr<{ items?: VodItem[] }>')
    expect(detail).toContain('readDoubanSwr<DoubanPerson>')
    expect(detail).toContain('writeDoubanSwr(cacheKey, r)')
    expect(detail).toContain('writeDoubanSwr(cacheKey, { items })')
    expect(detail).toContain('writeDoubanSwr(cacheKey, p)')
    expect(swr).toContain("const PREFIX = 'meow.douban.swr.v1:'")
    expect(detail).toContain('Date.now() - cached.at')
    expect(swr).toContain('try {')
    expect(swr).toContain('} catch {')
  })

  it('横向轨道开启滚动吸附/边界收敛，且不引老内核不认的属性', () => {
    expect(css).toContain('scroll-snap-type: x proximity')
    expect(css).toContain('scroll-snap-align: start')
    expect(css).toContain('overscroll-behavior-x: contain')
  })

  it('播放源面板提供「换源」弹层：列出其它同名站点、排除当前源、切条目重置旧任务', () => {
    expect(detail).toContain('data-source-sheet-trigger')
    expect(detail).toContain('data-source-sheet')
    expect(detail).toContain('const sourceSheetOpen = ref(false)')
    expect(detail).toContain('const otherSourceCandidates = computed(')
    expect(detail).toContain(".filter((c) => c && c.site && c.site !== site)")
    expect(detail).toContain('function openSourceSheet')
    expect(detail).toContain('function closeSourceSheet')
    expect(detail).toContain('function pickOtherSource')
    expect(detail).toContain('void loadOtherSources()')
    expect(detail).toContain('function syncOtherKey')
    expect(detail).toContain('if (otherOwnsTask && otherTaskId) void cancelSearch(otherTaskId)')
    expect(detail).toContain('if (sourceSheetOpen.value)')
    expect(detail).toContain('const k = `${site}|${id}|${searchTitle.value}`')
    expect(detail).toMatch(/data-source-sheet-trigger[^>]*@click="openSourceSheet"/)
    expect(detail).toContain('class="detail-source-item is-current"')
    expect(detail).toContain('@click="pickOtherSource(c)"')
    expect(detail).toContain('@click="sourceSearchAll"')
    expect(detail).toContain('v-for="(c, ci) in otherSourceCandidates"')
    expect(detail).toContain(":class=\"'detail-source-grid--n' + Math.min(3, 1 + otherSourceCandidates.length)\"")
    expect(css).toContain('.detail-source-grid')
    expect(css).toContain('grid-gap: 0.55rem;')
    expect(css).toContain('gap: 0.55rem;')
    expect(css).toContain('.detail-source-grid.detail-source-grid--n2')
    expect(css).toContain('.detail-source-item.is-current')
    expect(css).toContain('.detail-panel-action')
    // 详情弹层仍用 data-tv-scope 锁焦点，但视觉沿用页面常规焦点环，不用内嵌双环
    expect(css).toContain('.detail-sheet-backdrop[data-tv-scope] .detail-sheet .meow-tv-focus')
    expect(css).toMatch(/\.detail-sheet-backdrop\[data-tv-scope\] \.detail-sheet \.meow-tv-focus \{[\s\S]*?border-color: transparent !important;[\s\S]*?0 0 0 2px var\(--color-accent/)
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
