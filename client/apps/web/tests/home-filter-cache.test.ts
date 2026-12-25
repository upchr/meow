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