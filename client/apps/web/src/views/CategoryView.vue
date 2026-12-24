<script setup lang="ts">
/**
 * 分类浏览页：`/category/:site`，可选 `?tid=` 直达某个分类。
 *
 * ## 为什么要独立一页，而不是复用首页 Tab
 *
 * 首页的 Tab 是"边看边滚"的信息流；但从搜索/收藏回跳、或想横向比较几个分类时
 * 需要一个**明确的分类上下文**。旧实现只把分类列成按钮、点了回首页，
 * 等于这一页没有存在价值。
 *
 * ## 分页策略
 *
 * 与首页一致：触底前 900px 预取。区别是不无限续——分类页是浏览目录，
 * 滚到几十页没有意义，所以硬上限 50 页（也挡住不回 pagecount 的源）。
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { fetchCategory, fetchHome } from '@/api'
import type { FilterGroup, HomeClass, VodItem } from '@/api/types'
import PosterCard from '@/components/common/PosterCard.vue'
import { colsStyle, useCardCols } from '@/composables/useCardCols'
import { useReturnRestore } from '@/composables/useReturnRestore'
import { cacheGet, cacheSet } from '@/utils/resourceCache'

// 从详情返回时恢复滚动位置（与首页/片库一致）
useReturnRestore('category')

const route = useRoute()
const router = useRouter()
const site = computed(() => (route.params.site as string) || '')

const classes = ref<HomeClass[]>([])
const activeTid = ref(String(route.query.tid || ''))
/**
 * 筛选条（2026-11-30，竖屏 #A）。
 *
 * <p>后端早就支持：`fetchHome` 返回 `filters`（每组 key/name/value[]），
 * `fetchCategory(site, tid, page, filters)` 也一直带 filters 参数 —— 只是前端
 * 从来没渲染过。大厂分类页顶部都是「类型 / 地区 / 年份 / 排序」横滑胶囊。
 *
 * <p>切换分类时清空已选：不同分类的 filters 键可能不同，带着旧值可能被后端忽略
 * 或误过滤（实测有源会返回空）。
 */
const allFilters = ref<Record<string, FilterGroup[]>>({})
/** 当前分类的筛选组（filters 在 HomeResult 里是「按分类 id → 组数组」） */
const filterGroups = computed(() => allFilters.value[activeTid.value] || [])
const filterValues = ref<Record<string, string>>({})
const list = ref<VodItem[]>([])
const page = ref(0)
const pagecount = ref(0)
const loading = ref(false)
const loadingMore = ref(false)
const error = ref('')

const { cols, compact } = useCardCols()
const PRELOAD_PX = 900
const MAX_PAGE = 50
/** B 站源首页返回的伪胶囊（配置）：分类浏览页不展示、不选中。 */
const BILI_ACCOUNT_TID = '__bili_account__'

const hasMore = computed(
  () => page.value < MAX_PAGE && (pagecount.value === 0 || page.value < pagecount.value),
)

/**
 * 分类页会话缓存（2026-11-30 性能批）：每个站点只记"最后一次看到的分类现场"。
 *
 * <p>从详情返回时组件会重挂（路由没有 keep-alive），若不恢复就是骨架 + 重新
 * 打源站分类接口。这里记分类胶囊、筛选、片单和翻页位置，返回先铺旧内容，
 * 再静默刷新。
 */
interface CatSnap {
  tid: string
  filters: Record<string, string>
  list: VodItem[]
  page: number
  pagecount: number
  classes: HomeClass[]
  allFilters: Record<string, FilterGroup[]>
}

function catKey(s: string): string {
  return `cat:${s}`
}

function catRestore(): boolean {
  const s = site.value
  if (!s) return false
  const hit = cacheGet<CatSnap>(catKey(s))
  if (!hit || !hit.data?.list?.length) return false
  const d = hit.data
  activeTid.value = d.tid && d.tid !== BILI_ACCOUNT_TID ? d.tid : activeTid.value
  filterValues.value = d.filters || {}
  list.value = d.list
  page.value = d.page || 1
  pagecount.value = d.pagecount || 0
  if (d.classes?.length) {
    classes.value = d.classes.filter((c) => c.type_id !== BILI_ACCOUNT_TID)
  }
  if (d.allFilters && Object.keys(d.allFilters).length) allFilters.value = d.allFilters
  return true
}

function catSave(): void {
  const s = site.value
  if (!s || !activeTid.value || !list.value.length) return
  cacheSet<CatSnap>(catKey(s), {
    tid: activeTid.value,
    filters: { ...filterValues.value },
    list: list.value,
    page: page.value,
    pagecount: pagecount.value,
    classes: classes.value,
    allFilters: allFilters.value,
  })
}

async function loadClasses(silent = false) {
  if (!site.value) return
  try {
    const h = await fetchHome(site.value)
    classes.value = (h.class || []).filter((c) => c.type_id !== BILI_ACCOUNT_TID)
    // filters 是「分类 id → FilterGroup[]」；按当前分类取（见 filterGroups）
    allFilters.value = h.filters || {}
    if ((!activeTid.value || activeTid.value === BILI_ACCOUNT_TID) && classes.value.length) {
      activeTid.value = classes.value[0].type_id || ''
    }
  } catch {
    // 静默刷新失败保留旧胶囊；首屏失败才清空（源可能真挂了）
    if (!silent) classes.value = []
  }
}

async function loadFirst(silent = false) {
  if (!site.value || !activeTid.value) return
  if (!silent) {
    loading.value = true
    error.value = ''
    list.value = []
    page.value = 0
    pagecount.value = 0
  }
  try {
    const r = await fetchCategory(site.value, activeTid.value, 1, filterValues.value)
    const got = r.list || []
    // 静默刷新拿到空（源抖动）不要清掉旧片单
    if (silent && !got.length) return
    list.value = got
    page.value = Number(r.page || 1)
    pagecount.value = Number(r.pagecount || 0)
    if (!got.length) error.value = '该分类暂无数据'
    else error.value = ''
    catSave()
  } catch (e: any) {
    if (!silent) error.value = e?.message || String(e)
  } finally {
    loading.value = false
  }
}

async function loadMore() {
  if (loading.value || loadingMore.value || !hasMore.value) return
  loadingMore.value = true
  const next = page.value + 1
  try {
    const r = await fetchCategory(site.value, activeTid.value, next, filterValues.value)
    const got = r.list || []
    // 去重：部分源翻页会重复返回上一页内容（首页同款处理）
    const seen = new Set(list.value.map((x) => x.vod_id))
    list.value = [...list.value, ...got.filter((x) => !seen.has(x.vod_id))]
    page.value = Number(r.page || next)
    pagecount.value = Number(r.pagecount || 0)
    catSave()
  } catch (e: any) {
    error.value = e?.message || String(e)
  } finally {
    loadingMore.value = false
    await nextTick()
    if (needsFill()) loadMore()
  }
}

/** 内容不够一屏时继续补，否则没有滚动条也就触发不了下次加载 */
function needsFill() {
  return document.documentElement.scrollHeight <= window.innerHeight + PRELOAD_PX
}

function onScroll() {
  const remain = document.documentElement.scrollHeight - window.scrollY - window.innerHeight
  if (remain < PRELOAD_PX) loadMore()
}

/** 选/取消某组筛选值（'' = 全部），重拉第一页 */
function pickFilter(key: string, value: string) {
  const next = { ...filterValues.value }
  if (!value || next[key] === value) delete next[key]
  else next[key] = value
  filterValues.value = next
  window.scrollTo({ top: 0 })
  void (async () => {
    await loadFirst()
    await nextTick()
    if (needsFill()) loadMore()
  })()
}

function pickClass(tid: string) {
  if (!tid || tid === BILI_ACCOUNT_TID || tid === activeTid.value) return
  activeTid.value = tid
  // 换分类：旧筛选键可能不适用，清空重来
  filterValues.value = {}
  // 分类写进 URL 才有"可分享/可回退"的语义；用 replace 避免刷爆历史
  router.replace({ query: { ...route.query, tid } })
  window.scrollTo({ top: 0 })
  void (async () => {
    await loadFirst()
    await nextTick()
    if (needsFill()) loadMore()
  })()
}

onMounted(async () => {
  window.addEventListener('scroll', onScroll, { passive: true })
  // 有上次现场就先铺（返回体感），再静默刷新
  const had = catRestore()
  await loadClasses(had)
  await loadFirst(had)
  await nextTick()
  if (needsFill()) loadMore()
})

onBeforeUnmount(() => window.removeEventListener('scroll', onScroll))

// 换站点（从首页切源后点分类）时整体重来
watch(site, async () => {
  activeTid.value = String(route.query.tid || '')
  filterValues.value = {}
  classes.value = []
  allFilters.value = {}
  list.value = []
  page.value = 0
  pagecount.value = 0
  const had = catRestore()
  await loadClasses(had)
  await loadFirst(had)
})
</script>

<template>
  <div class="mx-auto max-w-[1400px] px-4 py-6 sm:px-6">
    <button
      class="mb-4 flex items-center gap-1.5 text-sm text-ink-2 transition hover:text-accent"
      @click="router.push({ name: 'home' })"
    >
      <svg class="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
        <path d="m15 18-6-6 6-6" />
      </svg>
      返回首页
    </button>

    <!--
      分类胶囊（2026-11-30）：竖屏改成一行横滑 + 右缘渐隐。
      原来 flex-wrap 在 390 上会折成 3~4 行，把第一排海报挤出首屏；
      桌面仍保持换行（宽屏能放下，横滑反而不如一眼看全）。
    -->
    <div
      class="flex flex-wrap items-center gap-2 max-sm:flex-nowrap max-sm:overflow-x-auto max-sm:pb-1 max-sm:[mask-image:linear-gradient(to_right,#000_92%,transparent)]"
    >
      <h1 class="mr-2 text-lg font-semibold max-sm:shrink-0">{{ site }}</h1>
      <button
        v-for="c in classes"
        :key="c.type_id"
        class="shrink-0 whitespace-nowrap rounded-full border px-3 py-1 text-xs transition"
        :class="
          c.type_id === activeTid
            ? 'border-accent bg-accent font-medium text-on-accent'
            : 'border-line text-ink-2 hover:border-accent/40 hover:text-ink'
        "
        @click="pickClass(c.type_id || '')"
      >
        {{ c.type_name }}
      </button>
    </div>

    <!--
      筛选条（2026-11-30）：每组一行横滑胶囊，首项「全部」= 清空该组。
      只有源真的返回 filters 才渲染（豆瓣等无筛选的源整块不出现）。
    -->
    <div v-if="filterGroups.length" class="mt-3 space-y-1.5">
      <div v-for="g in filterGroups" :key="g.key" class="flex items-center gap-2">
        <span class="w-10 shrink-0 text-[11px] text-ink-3">{{ g.name }}</span>
        <div
          class="no-scrollbar flex min-w-0 flex-1 gap-1.5 overflow-x-auto pb-0.5 [mask-image:linear-gradient(to_right,#000_90%,transparent)]"
        >
          <button
            type="button"
            class="shrink-0 rounded-full border px-2.5 py-1 text-[11px] transition"
            :class="
              !filterValues[g.key]
                ? 'border-accent bg-accent/15 font-medium text-accent'
                : 'border-line text-ink-2 hover:border-accent/40 hover:text-ink'
            "
            @click="pickFilter(g.key, '')"
          >
            全部
          </button>
          <button
            v-for="o in g.value"
            :key="o.v"
            type="button"
            class="shrink-0 rounded-full border px-2.5 py-1 text-[11px] transition"
            :class="
              filterValues[g.key] === o.v
                ? 'border-accent bg-accent/15 font-medium text-accent'
                : 'border-line text-ink-2 hover:border-accent/40 hover:text-ink'
            "
            @click="pickFilter(g.key, o.v)"
          >
            {{ o.n }}
          </button>
        </div>
      </div>
    </div>

    <p v-if="loading" class="mt-8 text-sm text-ink-3">加载中…</p>
    <p v-else-if="error && !list.length" class="mt-8 text-sm text-ink-3">{{ error }}</p>

    <div
      class="mt-5 grid gap-x-3"
      :class="compact ? 'gap-y-3' : 'gap-y-5'"
      :style="colsStyle(cols)"
    >
      <PosterCard v-for="v in list" :key="v.vod_id" :item="v" :site="site" />
    </div>

    <div class="mt-8 pb-6 text-center text-xs text-ink-3">
      <span v-if="loadingMore">正在加载更多…</span>
      <span v-else-if="list.length && !hasMore">已经到底了（共 {{ list.length }} 部）</span>
      <span v-else-if="error && list.length">{{ error }}</span>
    </div>
  </div>
</template>
