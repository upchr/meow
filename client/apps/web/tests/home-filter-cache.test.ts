import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { normalizeFilterMap } from '@/utils/filterCache'

/**
 * 首页筛选条偶现/消失（2026-12-25）。
 *
 * 根因：HomeView 的筛选组只挂在一次性 home 响应上，路由没有 keep-alive，
 * 从详情返回重挂时缓存只恢复分类/片单，不恢复 filters；静默 /home 失败时
 * 整个生命周期都不显示。切源时旧 home 没清还可能把上一源筛选串过来。
 */
const view = readFileSync(join(__dirname, '..', 'src', 'views', 'HomeView.vue'), 'utf8').replace(
  /\r\n/g,
  '\n',
)

describe('normalizeFilterMap', () => {
  it('保留合法筛选组并把分类 key 统一成字符串', () => {
    const out = normalizeFilterMap({
      1: [
        {
          key: 'area',
          name: '地区',
          value: [
            { n: '全部', v: '' },
            { n: '内地', v: '内地' },
          ],
        },
      ],
    })
    expect(Object.keys(out)).toEqual(['1'])
    expect(out['1']).toEqual([
      {
        key: 'area',
        name: '地区',
        value: [
          { n: '全部', v: '' },
          { n: '内地', v: '内地' },
        ],
      },
    ])
  })

  it('非法响应/旧缓存缺字段返回空对象，不抛错', () => {
    expect(normalizeFilterMap(undefined)).toEqual({})
    expect(normalizeFilterMap(null)).toEqual({})
    expect(normalizeFilterMap('oops')).toEqual({})
    expect(normalizeFilterMap([])).toEqual({})
    expect(normalizeFilterMap({ 1: 'not-array' })).toEqual({})
  })

  it('丢弃缺 key/name/选项的坏组，避免整块筛选渲染崩掉', () => {
    const out = normalizeFilterMap({
      a: [
        { key: '', name: '空 key', value: [{ n: '全部', v: '' }] },
        { key: 'type', name: '类型', value: [] },
        { key: 'year', name: '年份', value: [null, {}, { n: '2026', v: 2026 }] },
      ],
    })
    expect(Object.keys(out)).toEqual(['a'])
    expect(out.a).toEqual([{ key: 'year', name: '年份', value: [{ n: '2026', v: '2026' }] }])
  })
})

describe('首页筛选快照与切源隔离', () => {
  it('filterGroups 只读独立 allFilters，不再依赖一次性 home.value', () => {
    expect(view).toContain('const allFilters = ref<Record<string, FilterGroup[]>>({})')
    expect(view).toContain('return allFilters.value[tid] || []')
    expect(view).not.toContain('home.value')
  })

  it('筛选定义写入 HomeSnap 并在恢复时归一化/覆盖（旧缓存缺字段回空，不串上一源）', () => {
    expect(view).toContain('allFilters?: Record<string, FilterGroup[]>')
    expect(view).toContain('allFilters.value = normalizeFilterMap(snap.allFilters)')
    expect(view).toContain('allFilters: allFilters.value')
    expect(view).toContain('allFilters.value = {}')
  })

  it('静默刷新拿到空 home 或漏 filters 时不冲掉已恢复的筛选组', () => {
    expect(view).toContain('if (!meaningful && silent)')
    expect(view).toContain(
      'if (!silent || Object.keys(nextFilters).length || !Object.keys(allFilters.value).length)',
    )
    expect(view).toContain('scheduleSilentHomeRetry(siteAtStart)')
  })

  it('只有网络级失败才判离线，源站报错不显示成「当前离线」', () => {
    expect(view).toContain('contentOffline.value = isNetworkFailure(e)')
    expect(view).toContain("if (!error.value && list.value.length && needsMoreFill()) loadMore()")
  })

  it('静默 /home 失败有限次重试，恢复可见/联网/后端恢复也会补拉', () => {
    expect(view).toContain('silentRetryCount >= 2')
    expect(view).toContain('silentHomeFailed')
    expect(view).toContain('void loadHome(0, true)')
  })

  it('切分类缺筛选定义时按需补拉一次 /home（近期已确认过则跳过）', () => {
    expect(view).toContain('async function refreshFiltersIfNeeded(tid: string)')
    expect(view).toContain('void refreshFiltersIfNeeded(tid)')
    expect(view).toContain('Date.now() - lastHomeOkAt < HOME_CACHE_TTL')
  })

  it('B 站收藏夹异步补的筛选会写回快照', () => {
    const fav = view.slice(view.indexOf('async function ensureFavFilters'))
    const fn = fav.slice(0, fav.indexOf('function onBiliAccountChanged'))
    expect(fn).toContain('allFilters.value = {')
    expect(fn).toContain('saveHomeSnap()')
  })
})

describe('首页筛选收纳（方案 1）', () => {
  it('默认最多 2 行、每行最多 8 项，额外项走更多筛选弹框', () => {
    expect(view).toContain('const FILTER_INLINE_ROWS = 2')
    expect(view).toContain('const FILTER_INLINE_OPTIONS = 8')
    expect(view).toContain('filterGroups.value.slice(0, FILTER_INLINE_ROWS)')
    expect(view).toContain('g.value.slice(0, FILTER_INLINE_OPTIONS)')
    expect(view).toContain('更多筛选')
    expect(view).toContain('data-filter-more')
    expect(view).toContain('applyFilterDraft')
    expect(view).toContain('resetFilterDraft')
  })

  it('每行独立横向滚动，不再共用外层 scrollLeft', () => {
    expect(view).toContain('class="filter-chips-scroll no-scrollbar flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto"')
    expect(view).toContain("el.closest('.filter-chips-scroll')")
    // 外层只负责纵向排列，不能保留 overflow-x-auto 导致两行一起滚
    expect(view).toContain('class="-mx-6 mb-3 flex flex-col gap-1.5 px-6 max-sm:-mx-3 max-sm:mb-2 max-sm:px-3"')
  })

  it('TV 筛选胶囊焦点环用内嵌双环，避免被横滚容器裁切', () => {
    const css = readFileSync(join(__dirname, '..', 'src', 'styles', 'tokens.css'), 'utf8')
    expect(css).toContain("html[data-tv='1'] .filter-chips-row .meow-tv-focus")
    expect(css).toContain('inset 0 0 0 3px var(--color-accent)')
  })
})

describe('红果首页分类兜底', () => {
  const cms = readFileSync(
    join(__dirname, '..', '..', '..', '..', 'server', 'host', 'src', 'shared', 'sources', 'CmsSource.java'),
    'utf8',
  )
  const api = readFileSync(
    join(__dirname, '..', '..', '..', '..', 'server', 'host', 'src', 'shared', 'ApiServer.java'),
    'utf8',
  )

  it('内置红果探测失败不缓存单「最新更新」兜底，且直接用固定 t 参数', () => {
    expect(cms).toContain('if (!isBuiltinCall()) CACHE.put(base, only)')
    expect(cms).toContain('if (isBuiltinCall()) {')
    expect(cms).toContain('param = "t"')
    expect(cms).toContain('public static boolean isFallbackHome(String json)')
  })

  it('内置红果 /home 遇到兜底响应时短退避重试，等 Node 门面就绪', () => {
    expect(api).toContain('sources.CmsSource.isFallbackHome(out)')
    expect(api).toContain('long[] waits = {250L, 500L, 800L, 1200L, 1800L, 2500L}')
    // 静默刷新拿到单标签兜底时不能覆盖缓存里的完整分类
    expect(view).toContain('isHongguoFallbackHome(h)')
    expect(view).toContain('classes.value.length > 1')
  })

  it('CMS 源「最新更新」的空 type_id 是合法分类：首屏/翻页/缓存不再被假值判断短路', () => {
    expect(view).not.toContain('if (!sAtStart || !tidAtStart)')
    expect(view).not.toContain('if (!site.value || !activeTid.value) return')
    expect(view).not.toContain('if (!s || !tid) return null')
    expect(view).not.toContain('if (!s || !tid || !list.value.length) return')
    expect(view).not.toContain('if (!s || !tid) return')
    expect(view).toContain('空串是 CMS 源的「最新更新」分类（id 不带过滤），不能当未选分类直接退出')
    expect(view).toContain('if (!sAtStart) {')
    expect(view).toContain('return allFilters.value[tid] || []')
    expect(view).toContain('if (!s || !list.value.length) return')
    expect(view).toContain("else localStorage.removeItem(tidStoreKey(s))")
  })
})

describe('设置页读完/切仓滚动到预览卡', () => {
  const settings = readFileSync(join(__dirname, '..', 'src', 'views', 'SettingsView.vue'), 'utf8')

  it('单仓预览生成后自动滚到 data-cfg-preview（宽屏内容容器 / 窄屏 window）', () => {
    expect(settings).toContain('void revealCfgPreview()')
    expect(settings).toContain('async function revealCfgPreview()')
    expect(settings).toContain("document.querySelector<HTMLElement>('[data-cfg-preview]')")
    expect(settings).toContain('scrollContainerTo(c, Math.max(0, top))')
    expect(settings).toContain('scrollWindowTo(Math.max(0, top))')
  })
})