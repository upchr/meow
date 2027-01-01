<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { focusCurrentOption } from '@/utils/dropdownFocus'
import { useRouter, useRoute } from 'vue-router'
import { useReducedMotion } from '@/composables/useReducedMotion'
import { useAppStore } from '@/stores/app'
import { listHistory } from '@/stores/history'
import { listFavorites } from '@/stores/favorites'
import { isPrivate } from '@/stores/privacy'
import { pendingUpdateCount } from '@/stores/favUpdates'
import { getPrefs, getWebdav, normalizeHomeSourceOrder, type HomeSourceKey, type Prefs } from '@/stores/prefs'
import { getSyncStatus, onSyncStatus, type SyncStatus } from '@/stores/sync'
import { fetchCacheTasks } from '@/api/library'
import { beginWindowDrag, toggleMaximizeOnDblClick } from '@/composables/useWindowDrag'
import { isDesktopShell, isTvShell } from '@/compat/shell'
import { isBigScreenLandscape, showPlayerBackButton } from '@/compat/deviceForm'
import WindowControls from './WindowControls.vue'
import ShellStatusBar from './ShellStatusBar.vue'

/** 红黄绿只在 Tauri 壳渲染 */
const desktopShell = isDesktopShell()
/**
 * 复用播放页左上角返回键的方向判据：
 * TV 横屏返回键隐藏时，把搜索入口移到站点下拉右侧；
 * TV 竖屏和其他端保持原右侧布局。
 *
 * ★ 不能把 pointerSeen 带进来（2026-12-29 MuMu .77 实测）：
 *   旋转或鼠标事件会把 pointerSeen 永久置 true，旋转回横屏后
 *   showPlayerBackButton 变成可见，搜索框卡在右侧无法复位。
 *   顶栏布局只按方向判断，固定传 false 不跟随指针输入。
 */
function tvSearchAfterSite() {
  return !showPlayerBackButton(isTvShell(), false, isBigScreenLandscape())
}
const searchAfterSite = ref(tvSearchAfterSite())
function syncTvSearchLayout() {
  searchAfterSite.value = tvSearchAfterSite()
}

const store = useAppStore()
const router = useRouter()
const route = useRoute()
const showSites = ref(false)
/** 外观里的首页源开关（响应设置页派发的 meow:prefs） */
const prefs = ref<Prefs>(getPrefs())
function builtinSourceKey(s: { key?: string; api?: string }): HomeSourceKey | '' {
  const key = String(s.key || '')
  const api = String(s.api || '')
  if (key === 'Douban' || key === '豆瓣' || api === 'builtin:douban') return 'Douban'
  if (key === '红果' || api === 'builtin:hongguo') return '红果'
  if (key === 'bili' || key === '哔哩哔哩' || api.startsWith('bili:') || api === 'builtin:bili') return 'bili'
  return ''
}
function isBuiltinSourceEnabled(s: { key?: string; api?: string }): boolean {
  const k = builtinSourceKey(s)
  if (k === 'Douban') return prefs.value.showDoubanSource
  if (k === '红果') return prefs.value.showHongguoSource
  if (k === 'bili') return prefs.value.showBiliSource
  return true
}

/**
 * 按设置页配置的 homeSourceOrder 排三个内置源；其余源保持 store.sortedSites
 * 的原顺序跟在后面。只影响展示/回落顺序，不影响诊断或源健康排序。
 */
const orderedSites = computed(() => {
  const order = normalizeHomeSourceOrder(prefs.value.homeSourceOrder)
  const picked: typeof store.sortedSites = []
  for (const k of order) {
    const hit = store.sortedSites.find((s) => builtinSourceKey(s) === k)
    if (hit) picked.push(hit)
  }
  const rest = store.sortedSites.filter((s) => !builtinSourceKey(s))
  return [...picked, ...rest]
})

/**
 * 站点下拉按包分组：基础包不显示组头，追加包显示包名。
 * 顺序由设置页「首页源下拉」开关/排序决定（默认 豆瓣→红果→哔哩哔哩）。
 */
const siteGroups = computed(() => {
  const groups: Array<{ id: string; label: string; sites: typeof store.sortedSites }> = []
  const index = new Map<string, number>()
  for (const s of orderedSites.value) {
    if (!isBuiltinSourceEnabled(s)) continue
    const id = s.pack || ''
    let i = index.get(id)
    if (i === undefined) {
      i = groups.length
      index.set(id, i)
      groups.push({ id, label: id ? s.packName || id : '', sites: [] })
    }
    groups[i].sites.push(s)
  }
  return groups
})

/** 关闭某个首页源入口时，如果当前正选着它，自动切到下拉里第一个可用源（顺序同下拉） */
function ensureVisibleCurrentSite(): void {
  const visible = orderedSites.value.filter(isBuiltinSourceEnabled)
  if (!visible.length) return
  if (!visible.some((s) => s.key === store.current)) {
    showSites.value = false
    store.setCurrent(visible[0].key)
  }
}
function onPrefsChanged(e: Event): void {
  const detail = (e as CustomEvent<Prefs>).detail
  prefs.value = detail && typeof detail === 'object' ? detail : getPrefs()
}
watch(
  () =>
    [
      prefs.value.showDoubanSource,
      prefs.value.showHongguoSource,
      prefs.value.showBiliSource,
      (prefs.value.homeSourceOrder || []).join(','),
      store.sites.length,
      store.current,
    ] as const,
  () => ensureVisibleCurrentSite(),
  { immediate: true },
)
/** 站点菜单容器：打开时把焦点/滚动落到当前站点（见 watch(showSites)） */
const siteMenu = ref<HTMLElement>()
/** 窄屏「更多」菜单；宽屏被 sm:hidden 藏起来，状态留着无害 */
const showMore = ref(false)

/**
 * 品牌 logo：默认用「扫光动图」，`prefers-reduced-motion: reduce` 退回静态图。
 *
 * <p>动图是 `public/logo-anim.webp`（64×64、35 帧、6.66s 一轮，与 fpk 图标同一套
 * 观感，生成器 `client/apps/fnos/tools/gen-icon-anim.py`）。用 WebP 而不是 CSS
 * 扫光，是为了和飞牛桌面/应用中心那个图标**看起来是同一样东西**；代价是动图不受
 * CSS 的 reduced-motion 规则约束，所以这里显式换源（见 `useReducedMotion`）。
 *
 * <p>URL 必须走 BASE_URL：fpk 挂在 `/app/meow/` 下，写死 `/xxx` 会打到站点根。
 */
const baseUrl = import.meta.env.BASE_URL
const reduceMotion = useReducedMotion()
const logoSrc = computed(() => `${baseUrl}${reduceMotion.value ? 'icon-192.png' : 'logo-anim.webp'}`)

/**
 * 滚动边缘（iOS 行为，2026-12-02）：hairline 只在内容滚进顶栏后出现，
 * 回到顶部即隐 —— 不再用一条永久的 1px 线把顶栏和内容切开。
 * rAF 节流；路由切换后补评一次（各页滚动位置不同）。
 */
const scrolled = ref(false)
let edgeRaf = 0
function evalEdge() {
  if (edgeRaf) return
  edgeRaf = requestAnimationFrame(() => {
    edgeRaf = 0
    scrolled.value = window.scrollY > 4
  })
}
onMounted(() => window.addEventListener('scroll', evalEdge, { passive: true }))
onBeforeUnmount(() => {
  window.removeEventListener('scroll', evalEdge)
  if (edgeRaf) cancelAnimationFrame(edgeRaf)
})
watch(
  () => route.path,
  () => nextTick(evalEdge),
)

/**
 * 顶栏「…」里的「刷新首页」。
 *
 * 手机上首页只有下拉刷新，滚到半截时够不到 —— 这里补一个随时可达的入口。
 * 走事件而不是改 store：刷新是页面自己的事，顶栏不该知道 HomeView 的加载逻辑。
 */
function refreshHome() {
  showMore.value = false
  window.dispatchEvent(new Event('meow:refresh-home'))
}

/**
 * 顶栏的「搜索框」（所有端）。
 *
 * <p>形态上是一个输入框样式的按钮，但**不是真 input**：点它就是直接去搜索页
 * （那里有输入框、范围切换、最近搜索和聚合进度）。2026-11-17 用户要求
 * 「顶栏不应该在这里输入」——原来 ≥640 是真 input（回车提交），手机横屏
 * 也落进那档变成在顶栏打字；现在统一成跳转。
 *
 * <p>用 `<button>` 而不是只读 input 的原因：input 会先聚焦、弹一次键盘，
 * 然后才跳页 —— 用户看到的是"键盘闪一下又换页面"。
 */
function goSearch() {
  if (route.name === 'search') return
  router.push({ name: 'search' })
}

/** 搜索页自带搜索框 + 范围切换，顶栏不再重复显示 */
const isSearchPage = computed(() => route.name === 'search')

/** 每次路由变化都重算，看完片返回时角标能立刻更新 */
const historyCount = computed(() => {
  // 依赖 route.fullPath 才会在导航后重新求值
  void route.fullPath
  return listHistory().filter((x) => !isPrivate(x.site, x.vod_id)).length
})

/** 同 historyCount：收藏也可能在详情页改完后回到别的页面 */
const favoriteCount = computed(() => {
  void route.fullPath
  return listFavorites().filter((x) => !isPrivate(x.site, x.vod_id)).length
})

/**
 * 收藏里有几部出了新集数（顶栏红点）。
 *
 * <p>★ 性能判据（用户明确要求"不影响性能再加"）：
 * `pendingUpdateCount()` 只读 `favUpdates` 的**模块级缓存**（见该文件的
 * `cache` 变量），不碰 localStorage、不发请求、不解析 JSON。
 * 它挂在 `route.fullPath` 上 → 每次导航算一次 → O(1)。
 *
 * <p>为什么不复用 `favoriteCount` 那套 `listFavorites()`：那个每次导航都
 * JSON.parse 一遍 localStorage 并且排序（收藏上限 500 条）。这里不碰它。
 */
const favoriteUpdates = ref(pendingUpdateCount())

/** 检查结果变了（收藏页检查完 / 标记已读）→ 角标跟着变 */
function onFavUpdatesChanged() {
  favoriteUpdates.value = pendingUpdateCount()
}

// ---------------------------------------------------------------- 全局下载入口
/**
 * 顶栏下载状态：所有页面都能看到是否有集在下载/待续，点一下进「片库 → 我的缓存」。
 * 真正下载队列在后端；这里只轻量轮询 /api/cache/tasks（本地接口），有进行中任务时
 * 3 秒刷新，空闲 15 秒刷新，页面不可见时跳过请求。
 */
const dlRunning = ref(0)
const dlPending = ref(0)
let dlTimer: number | undefined
async function refreshDownloadState() {
  try {
    if (!store.online || (typeof document !== 'undefined' && document.visibilityState === 'hidden')) {
      return
    }
    const r = await fetchCacheTasks()
    const items = r.items || []
    dlRunning.value = items.filter((t) => t.state === 'running').length
    dlPending.value = items.filter(
      (t) => t.state === 'running' || t.state === 'paused' || t.state === 'idle' || t.state === 'failed',
    ).length
  } catch {
    /* 后端不可达时保持上次状态，不影响顶栏其它功能 */
  }
}
function scheduleDownloadPoll() {
  window.clearTimeout(dlTimer)
  dlTimer = window.setTimeout(async () => {
    await refreshDownloadState()
    scheduleDownloadPoll()
  }, dlRunning.value > 0 ? 3000 : 15000)
}
function onCacheChanged() {
  void refreshDownloadState().finally(scheduleDownloadPoll)
}
const downloadLabel = computed(() => {
  if (dlRunning.value > 0) return `下载中 ${dlRunning.value}`
  return dlPending.value > 0 ? `下载 ${dlPending.value}` : ''
})
function goDownloads() {
  void router.push({ name: 'library', query: { tab: 'cache' } })
}

// ---------------------------------------------------------------- 同步状态

const syncStatus = ref<SyncStatus>(getSyncStatus())
/** 开关状态也要响应式，否则切换「启用」后顶栏不更新 */
const syncEnabled = ref(getWebdav().enabled)
let offSync: (() => void) | undefined

function onWebdavChange() {
  syncEnabled.value = getWebdav().enabled
}

/**
 * 顶栏的同步提示。
 *
 * 只在开启同步后出现：同步中 / 失败 时显示，
 * 成功时短暂提示，空闲时不占位置。
 */
const syncHint = computed(() => {
  if (!syncEnabled.value) return null
  const s = syncStatus.value
  if (s.state === 'syncing') return { text: '同步中', cls: 'bg-card text-ink-2', title: '正在上传到 WebDAV' }
  if (s.state === 'error')
    return { text: '同步失败', cls: 'bg-hot/15 text-hot', title: s.message || '同步失败' }
  if (s.state === 'ok')
    return { text: '已同步', cls: 'bg-ok/12 text-ok', title: s.message || '已同步' }
  return null
})

/**
 * 点同步徽标 → 设置页 WebDAV 区。
 *
 * 徽标只有 title 能看完整原因，而 TV 遥控器没有 hover；给一个可点的落点，
 * 手机上也能点（窄屏只剩图标，更需要这条路径）。
 */
function openSyncSettings() {
  router.push({ name: 'settings', query: { sec: 'sync' } })
}

/**
 * Escape 关闭站点下拉。
 *
 * 为什么需要：TV 壳的返回键走 `onBackPressed` → `__meowTvConsumeBack`，
 * 它**不派发 keydown**。App.vue 的 onTvBack 现在会先找可见弹层并派发一次
 * Escape（让组件自己关），所以每个"弹层型"组件都必须有这个接收端。
 *
 * 实测：只加 data-tv-scope 不加这个监听时，按返回键菜单不会关，
 * 只是焦点框消失 —— 用户被困在"菜单还在但选不了"的状态。
 */
function onDocKey(e: KeyboardEvent) {
  if (e.key !== 'Escape') return
  if (showSites.value) showSites.value = false
  if (showMore.value) showMore.value = false
}

/**
 * 点空白处关菜单（鼠标/触屏）。
 *
 * <p>因为手机上「更多」没有遮罩层：点页面别处应该直接关掉，
 * 不然用户会以为菜单粘住了（原来只能再点一次「…」或选中某一项）。
 *
 * <p>触发按钮自己的 click 先执行、再冒泡到这里，所以这里用 closest 排掉
 * 触发器和菜单本身，不会出现"点开又立刻关掉"。
 */
function onDocClick(e: MouseEvent) {
  const t = e.target as HTMLElement | null
  if (!t) return
  // 搜索键盘里的「站点」按钮在 data-site-menu 之外：它派发 meow:open-sites
  // 打开菜单后，同一次 click 冒泡到这里，不排除会把刚打开的菜单立刻关掉。
  if (showSites.value && !t.closest('[data-site-menu], [data-site-trigger]')) {
    showSites.value = false
  }
  if (showMore.value && !t.closest('[data-more-menu]')) showMore.value = false
}

/** 换页后菜单一律收起：手机上不收起会浮在下一个页面上 */
watch(
  () => route.fullPath,
  () => {
    showSites.value = false
    showMore.value = false
  },
)

/*
 * 站点下拉开合与 TV 焦点的联动。
 *
 * 打开：tv-nav 的 activeScope() 会把焦点搬进菜单，并优先落到
 *       `aria-selected`（当前源）上 —— 用 TV 时按 OK 打开就能直接从当前源上下找。
 * 关闭：把焦点还给「选择站点」按钮。用户要求原话是「返回键关闭弹框，
 *       同时聚焦到原位置」；不还的话焦点框会落到菜单消失后几何最近的
 *       内容区卡片上。
 */
watch(showSites, (v) => {
  if (v) {
    /*
     * 打开 → 焦点和滚动落到当前站点（2026-11-29 用户要求）。
     * 站点动辄上百个，当前源可能在第 80 项：只靠 tv-nav 的 aria-selected
     * 入场落焦不滚动，用户打开菜单看到的还是前十个。
     */
    void nextTick(() => focusCurrentOption(siteMenu.value))
    return
  }
  const w = window as unknown as { __meowTvScopeClosed?: () => boolean }
  if (typeof w.__meowTvScopeClosed === 'function') w.__meowTvScopeClosed()
})

/**
 * 滑动页面时收起顶栏浮层（2026-11-12 用户要求）。
 *
 * <p>「更多」菜单是绝对定位浮层、没有遮罩：手机上它盖住半屏，用户往下一滑
 * 菜单还浮在原处（截图反馈「滑动页面也应该隐藏关闭」）。
 *
 * <p>`scroll` 不冒泡，所以在 document 上按 **capture** 收 —— 页面滚动容器
 * 有的是 window、有的是一层 `overflow-y-auto`，capture 才能全收到。
 * 站点下拉开着时，它自己内部的滚动不该把它关掉（`data-site-menu` 排除）。
 */
function onDocScroll(e: Event) {
  const t = e.target as Node | null
  const inSiteMenu = t instanceof Element && !!t.closest('[data-site-menu]')
  if (showSites.value && !inSiteMenu) showSites.value = false
  if (showMore.value) showMore.value = false
}
onMounted(() => {
  offSync = onSyncStatus((s) => (syncStatus.value = s))
  window.addEventListener('meow:webdav', onWebdavChange)
  window.addEventListener('meow:prefs', onPrefsChanged)
  window.addEventListener('meow:fav-updates-changed', onFavUpdatesChanged)
  // 页面错误态里的「换个站点」：下拉状态在顶栏，页面只能发事件
  window.addEventListener('meow:open-sites', onOpenSites)
  document.addEventListener('keydown', onDocKey)
  document.addEventListener('click', onDocClick)
  document.addEventListener('scroll', onDocScroll, { capture: true, passive: true })
  window.addEventListener('meow:cache-changed', onCacheChanged)
  document.addEventListener('visibilitychange', onCacheVisible)
  window.addEventListener('resize', syncTvSearchLayout, { passive: true })
  window.addEventListener('orientationchange', syncTvSearchLayout)
  syncTvSearchLayout()
  void refreshDownloadState().finally(scheduleDownloadPoll)
})
onBeforeUnmount(() => {
  offSync?.()
  window.removeEventListener('meow:webdav', onWebdavChange)
  window.removeEventListener('meow:prefs', onPrefsChanged)
  window.removeEventListener('meow:fav-updates-changed', onFavUpdatesChanged)
  window.removeEventListener('meow:open-sites', onOpenSites)
  document.removeEventListener('keydown', onDocKey)
  document.removeEventListener('click', onDocClick)
  document.removeEventListener('scroll', onDocScroll, { capture: true } as EventListenerOptions)
  window.removeEventListener('meow:cache-changed', onCacheChanged)
  document.removeEventListener('visibilitychange', onCacheVisible)
  window.removeEventListener('resize', syncTvSearchLayout)
  window.removeEventListener('orientationchange', syncTvSearchLayout)
  if (dlTimer !== undefined) window.clearTimeout(dlTimer)
})
function onCacheVisible() {
  if (document.visibilityState === 'visible') onCacheChanged()
}

function onOpenSites() {
  showMore.value = false
  showSites.value = true
}

function pickSite(key: string) {
  store.setCurrent(key)
  showSites.value = false
  if (route.name !== 'home') router.push({ name: 'home' })
}
</script>

<template>
  <header
    class="app-header sticky top-0 z-30 flex h-16 items-center gap-2 border-b px-3 transition-colors max-sm:border-b-0 max-sm:gap-1.5 sm:gap-3 sm:px-6"
    :class="scrolled ? 'border-line' : 'border-transparent'"
    @pointerdown="beginWindowDrag"
    @dblclick="toggleMaximizeOnDblClick"
  >
    <!-- 竖屏移动端（TV APK / iOS）顶栏安全区：显示本机时间与电量 -->
    <ShellStatusBar />

    <!-- 左上角红黄绿（B4）：只在 Tauri 壳渲染；Web/TV/fpk 不显示 -->
    <WindowControls v-if="desktopShell" class="mr-1 shrink-0" />

    <!-- Logo -->
    <!-- 圆角必须在 <a> 上：tv-nav 的焦点框是 box-shadow，半径跟元素自身走。
         只给 img 加圆角的话，框会画成直角（2026-11-18 用户报「logo 聚焦是方形的」）。 -->
    <RouterLink to="/" class="group flex shrink-0 items-center gap-2.5 rounded-[9px] max-sm:rounded-lg">
      <img
        :src="logoSrc"
        alt="猫窝"
        width="32"
        height="32"
        class="h-8 w-8 rounded-[9px] object-cover transition group-hover:brightness-110 max-sm:h-7 max-sm:w-7 max-sm:rounded-lg"
      />
      <!-- 窄屏只留图标：文字块占 44px，390px 视口上这点宽度要留给搜索框和站点名；
           横屏触屏（<900）由 .nav-label 再收掉文字，把宽度还给源下拉 -->
      <span class="nav-label hidden flex-col leading-none sm:flex">
        <span class="text-[15px] font-semibold tracking-[0.02em] text-ink">猫窝</span>
        <span class="mt-[3px] text-[9px] font-medium uppercase tracking-[0.2em] text-ink-3">
          Meow
        </span>
      </span>
    </RouterLink>

    <!-- 站点选择 -->
    <div class="relative min-w-0" data-site-menu>
      <button
        id="site-trigger"
        class="flex max-w-full items-center gap-1.5 rounded-md px-2 py-1.5 text-sm text-ink-2 transition hover:bg-card-hover hover:text-ink max-sm:rounded-full max-sm:border max-sm:border-line max-sm:bg-card max-sm:px-2.5 max-sm:py-1 max-sm:text-[13px] sm:px-2.5"
        @click="showSites = !showSites"
      >
        <span class="max-w-[5.5rem] truncate max-sm:max-w-[6.5rem] sm:max-w-[9rem]">
          {{ store.currentSite?.name || '选择站点' }}
        </span>
        <svg class="h-3.5 w-3.5 shrink-0 opacity-60" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5">
          <path d="m6 9 6 6 6-6" />
        </svg>
      </button>

      <!--
        data-tv-scope：把方向键收窄到菜单内。

        踩过（实测）：菜单宽 288px、按钮起点 144px，菜单项中心比内容区
        偏右 93px；tv-nav 的次轴惩罚 ×2.5 把这点偏差放大成 232.5 分，
        而下面分类胶囊「热播剧集」只差 8px → 每次按下键都是胶囊赢。
        结果：**44 个站点一次都进不去**。

        退出路径已经齐了：选中即 pickSite() 关菜单；磁贴外点击也关。
        TV 上还要靠返回键（App.vue 的 onTvBack 现在会先关可见弹层）。
      -->
      <Transition name="dlg-fade">
        <div
          v-if="showSites"
          ref="siteMenu"
          data-tv-scope
          class="glass-panel menu-enter absolute left-0 top-full mt-2 max-h-[70vh] w-64 origin-top-left overflow-y-auto rounded-panel p-1.5 max-sm:max-h-[60vh] max-sm:w-[15rem] max-sm:p-2"
          @mouseleave="showSites = false"
        >
        <template v-for="g in siteGroups" :key="g.id || 'base'">
          <div
            v-if="g.label"
            class="px-3 pb-1 pt-2 text-[10px] font-medium uppercase tracking-[0.12em] text-ink-3"
          >
            {{ g.label }}
          </div>
          <button
            v-for="s in g.sites"
            :key="s.key"
            :aria-selected="s.key === store.current ? 'true' : undefined"
            class="flex w-full items-center gap-2 rounded-md px-3 py-2 text-left text-sm transition max-sm:py-3 max-sm:text-[15px]"
            :class="
              s.key === store.current
                ? 'bg-accent font-medium text-on-accent'
                : 'text-ink-2 hover:bg-card-hover hover:text-ink'
            "
            @click="pickSite(s.key)"
          >
            <span class="flex-1 truncate">{{ s.name }}</span>
            <span v-if="s.ext" class="text-[10px] text-ink-3">ext</span>
          </button>
        </template>
        </div>
      </Transition>
    </div>

    <!-- TV 大屏横屏：搜索入口紧跟站点下拉，遥控器不用横跨整条顶栏；
         其他端和竖屏 TV 仍保留原右侧浮动搜索框。 -->
    <button
      v-if="searchAfterSite && !isSearchPage"
      type="button"
      data-tv-search
      class="flex h-9 w-[8.5rem] max-w-[8.5rem] shrink-0 items-center gap-2 rounded-full border border-line bg-card px-3 text-left text-[13px] text-ink-3 transition hover:border-accent/40 lg:w-[12rem] lg:max-w-[12rem]"
      title="搜索"
      aria-label="搜索"
      @click="goSearch()"
    >
      <svg class="h-4 w-4 shrink-0 opacity-70" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
        <circle cx="11" cy="11" r="7" />
        <path d="m20 20-3.5-3.5" />
      </svg>
      <span class="truncate">搜索影片…</span>
    </button>

    <!-- 直播：与点播并列，不做成"某个源里的一个分组" -->
    <RouterLink
      to="/live"
      class="hidden shrink-0 items-center gap-1.5 rounded-md px-2.5 py-1.5 text-sm text-ink-2 transition hover:bg-card-hover hover:text-ink md:flex"
      title="直播频道"
    >
      <svg class="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
        <rect x="2" y="7" width="20" height="13" rx="2" />
        <path d="M8 3l4 4 4-4" />
      </svg>
      <span class="nav-label">直播</span>
    </RouterLink>

    <!-- 音乐：与直播/片库同级；独立路由承载曲库、在线源与 KTV 房间 -->
    <RouterLink
      to="/music"
      class="hidden shrink-0 items-center gap-1.5 rounded-md px-2.5 py-1.5 text-sm text-ink-2 transition hover:bg-card-hover hover:text-ink md:flex"
      title="音乐与 KTV"
    >
      <svg class="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
        <path d="M9 18V5l11-2v13" />
        <circle cx="6" cy="18" r="3" />
        <circle cx="17" cy="16" r="3" />
      </svg>
      <span class="nav-label">音乐</span>
    </RouterLink>

    <!-- 本地片库：与点播并列。片库不是"一个在线源"，放源下拉里会被埋掉 -->
    <RouterLink
      to="/library"
      class="hidden shrink-0 items-center gap-1.5 rounded-md px-2.5 py-1.5 text-sm text-ink-2 transition hover:bg-card-hover hover:text-ink md:flex"
      title="本地 / NAS 片库"
    >
      <svg class="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
        <path d="M3 7l9-4 9 4v10l-9 4-9-4z" />
        <path d="M3 7l9 4 9-4" />
        <path d="M12 11v10" />
      </svg>
      <span class="nav-label">片库</span>
    </RouterLink>

    <!-- 收藏 -->
    <RouterLink
      to="/favorites"
      class="relative hidden shrink-0 items-center gap-1.5 rounded-md px-2.5 py-1.5 text-sm text-ink-2 transition hover:bg-card-hover hover:text-ink sm:flex"
      title="我的收藏"
    >
      <svg class="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
        <path d="M12 3.5l2.6 5.3 5.9.9-4.3 4.1 1 5.8-5.2-2.7-5.2 2.7 1-5.8L3.5 9.7l5.9-.9z" />
      </svg>
      <span class="nav-label">收藏</span>
      <!-- 有新集数：红点。不占位（absolute）→ 不推动其它导航项的排版 -->
      <span
        v-if="favoriteUpdates"
        class="absolute right-1 top-1 h-1.5 w-1.5 rounded-full bg-hot"
        :title="`${favoriteUpdates} 部收藏有新集数`"
      />
      <span
        v-if="favoriteCount"
        class="rounded-full bg-card-hover px-1.5 text-[10px] leading-4 text-ink-2"
      >
        {{ favoriteCount }}
      </span>
    </RouterLink>

    <!-- 历史 -->
    <RouterLink
      to="/history"
      class="hidden shrink-0 items-center gap-1.5 rounded-md px-2.5 py-1.5 text-sm text-ink-2 transition hover:bg-card-hover hover:text-ink sm:flex"
      title="观看历史"
    >
      <svg class="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
        <path d="M3 12a9 9 0 1 0 3-6.7" />
        <path d="M3 4v4h4" />
        <path d="M12 7v5l3 2" />
      </svg>
      <span class="nav-label">历史</span>
      <span
        v-if="historyCount"
        class="rounded-full bg-card-hover px-1.5 text-[10px] leading-4 text-ink-2"
      >
        {{ historyCount }}
      </span>
    </RouterLink>

    <!--
      AI 助手：独立页入口。
      TV 上浮层的对话区只有约 400px，长回答要一屏屏挪，所以把"能全屏看"
      做成顶栏可达的一级入口，而不是只在浮层里藏一个「全屏」小按钮。
    -->
    <RouterLink
      to="/ai"
      class="hidden shrink-0 items-center gap-1.5 rounded-md px-2.5 py-1.5 text-sm text-ink-2 transition hover:bg-card-hover hover:text-ink sm:flex"
      title="AI 助手"
    >
      <svg class="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
        <path d="M12 3l1.9 4.6L18.5 9l-4.6 1.9L12 15.5l-1.9-4.6L5.5 9l4.6-1.4z" />
        <path d="M18 15l.9 2.1 2.1.9-2.1.9L18 21l-.9-2.1-2.1-.9 2.1-.9z" />
      </svg>
      <span class="nav-label">AI</span>
    </RouterLink>

    <!-- 同步状态：只在启用 WebDAV 且非空闲时出现；点它去看详情（TV 没有 hover） -->
    <span
      v-if="syncHint"
      class="flex shrink-0 cursor-pointer items-center gap-1.5 rounded-md px-2 py-1 text-[11px]"
      :class="syncHint.cls"
      :title="syncHint.title"
      role="button"
      tabindex="0"
      @click="openSyncSettings"
      @keydown.enter="openSyncSettings"
    >
      <span
        v-if="syncStatus.state === 'syncing'"
        class="h-3 w-3 animate-spin rounded-full border-2 border-current/30 border-t-current"
      />
      <svg v-else-if="syncStatus.state === 'ok'" class="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5">
        <path d="M20 6 9 17l-5-5" />
      </svg>
      <svg v-else class="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5">
        <path d="M12 9v4M12 17h.01" />
        <circle cx="12" cy="12" r="9" />
      </svg>
      <!--
        文字只在 ≥1280 显示：徽标 69–80px 且 shrink-0，在 640–1279 会把
        搜索输入框压到只剩放大镜（实测 768：112→38px；1024 会吃掉站点名）。窄屏只留图标，
        宽度降到 ~30px；完整文案仍在 title 里。
      -->
      <span class="hidden xl:inline">{{ syncHint.text }}</span>
    </span>

    <!--
      搜索入口：**所有端都是跳搜索页的假输入框**（2026-11-17 用户要求「顶栏
      不应该在这里输入搜索」）。

      原来分两套：<640 是跳转按钮，≥640 是真 input（回车提交）——手机横屏
      （iPhone CSS 视口 852）落进 ≥640，变成在顶栏打字。现在统一成一个按钮：
      顶栏只是入口，输入、范围切换、最近搜索都在搜索页。外形仍是输入框
      （rounded-full + 放大镜 + 占位文案），只是点了就走。

      TV：tv-nav 对按钮的 OK 会触发 click → goSearch()，与原 onSearchClick
      行为一致（那个函数随真 input 一起删了）。

      ★ 不能 shrink-0（2026-11-05 实测）：窄视口上固定宽的搜索框会把顶栏挤出
        视口；允许收缩后窄屏自动压窄。用户要求「搜索框、设置按钮在右侧浮动」：
        左侧导航保持左对齐，这颗按钮 + 设置成组贴在右边缘（ml-auto）。
      ★ TV 大屏横屏例外：搜索入口已挪到站点下拉右侧（见上方），这里只留其他端和竖屏 TV。
    -->
    <div class="contents md:absolute md:inset-y-0 md:right-3 md:z-10 md:flex md:items-center md:gap-2">
    <button
      v-if="!searchAfterSite && !isSearchPage"
      type="button"
      data-tv-search class="ml-auto flex h-9 w-full min-w-0 max-w-[15rem] shrink items-center gap-2 rounded-full border border-line bg-card px-3 text-left text-[13px] text-ink-3 transition hover:border-accent/40 max-sm:max-w-none max-sm:flex-1 sm:max-w-[8.5rem] md:w-[8.5rem] md:max-w-[8.5rem] lg:w-[12rem] lg:max-w-[12rem]"
      title="搜索"
      aria-label="搜索"
      @click="goSearch()"
    >
      <svg class="h-4 w-4 shrink-0 opacity-70" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
        <circle cx="11" cy="11" r="7" />
        <path d="m20 20-3.5-3.5" />
      </svg>
      <span class="truncate">搜索影片…</span>
      <!-- PC 专属快捷键提示（Ctrl+F 只在 Tauri 壳生效，见 App.vue） -->
      <kbd
        v-if="desktopShell"
        class="ml-auto hidden shrink-0 rounded border border-line px-1.5 py-0.5 text-[10px] leading-none text-ink-3 lg:inline-block"
      >
        Ctrl F
      </kbd>
    </button>

    <!-- 右侧 -->
    <!--
      搜索页时顶栏没有搜索框（页面自己有完整搜索控件），
      这时右侧这组要自己 ml-auto 顶到右边，否则会紧贴着导航项。
    -->
    <nav
      class="flex shrink-0 items-center gap-1 max-sm:ml-auto"
      :class="isSearchPage || searchAfterSite ? 'ml-auto' : ''"
    >
      <!-- 设置：md+ 显示（<768 由底部标签栏和「更多」菜单承担）。
           横屏触屏（<900）由 .nav-label 只留齿轮图标，给源下拉让宽度。 -->
      <!-- 全局下载入口：有任何下载任务时出现在顶栏，点一下进「我的缓存」 -->
      <button
        v-if="downloadLabel"
        type="button"
        class="hidden shrink-0 items-center gap-1.5 rounded-md px-2.5 py-1.5 text-sm text-accent transition hover:bg-card-hover sm:flex"
        :title="`下载任务：${dlRunning} 个进行中，共 ${dlPending} 个未完成`"
        @click="goDownloads"
      >
        <svg class="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <path d="M12 4v11m0 0 4-4m-4 4-4-4M5 19h14" stroke-linecap="round" stroke-linejoin="round" />
        </svg>
        <span class="nav-label">{{ downloadLabel }}</span>
      </button>

      <RouterLink
        to="/settings"
        class="hidden shrink-0 items-center gap-1.5 rounded-md px-2.5 py-1.5 text-sm text-ink-2 transition hover:bg-card-hover hover:text-ink md:flex"
        title="设置"
      >
        <svg class="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <circle cx="12" cy="12" r="3" />
          <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
        </svg>
        <span class="nav-label">设置</span>
      </RouterLink>

      <!--
        手机：顶栏不再放输入框（390px 上它会把站点名挤成 0 宽，只剩一个箭头），
        换成一个搜索图标 → 进搜索页。搜索页有完整输入框、范围切换和最近搜索，
        顶栏本来就不是手机上的输入位（与 TV 的 onSearchClick 同一套理由）。
        桌面（sm+）沿用原来的内联搜索框。
      -->

      <!--
        「更多」菜单：只给 640–767 这一段。

        <640（2026-11-12 用户要求）整条撤掉：底栏五项（首页/直播/AI/音乐/我的）
        + 我的页里的片库页签与「设置」入口已覆盖原来菜单里的全部入口（历史/收藏/直播/片库/
        音乐/设置/刷新首页），再留一个「…」就是重复入口；刷新走首页下拉。
        640–767 没有底部标签栏，直播/收藏/历史/设置仍只能从这里进。
      -->
      <div class="relative md:hidden max-sm:hidden" data-more-menu>
        <button
          class="rounded-md px-2 py-1.5 text-ink-2 transition hover:bg-card-hover hover:text-ink max-sm:grid max-sm:h-10 max-sm:w-10 max-sm:place-items-center max-sm:rounded-full"
          title="更多"
          @click="showMore = !showMore"
        >
          <svg class="h-5 w-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <circle cx="5" cy="12" r="1.4" />
            <circle cx="12" cy="12" r="1.4" />
            <circle cx="19" cy="12" r="1.4" />
          </svg>
        </button>
        <div
          v-if="showMore"
          class="absolute right-0 top-full mt-2 w-40 overflow-hidden rounded-lg border border-line bg-elevated p-1.5 shadow-2xl max-sm:w-56 max-sm:p-2"
        >
          <!-- 刷新首页：手机上滚到半截够不到下拉刷新，这里补一个入口。
               只在本就有刷新能力的页面出现，避免留一个点了没反应的按钮 -->
          <button
            v-if="route.name === 'home'"
            type="button"
            class="block w-full rounded-md px-3 py-2 text-left text-sm text-ink-2 transition max-sm:py-3 max-sm:text-[15px] hover:bg-card-hover hover:text-ink"
            @click="refreshHome"
          >
            刷新首页
          </button>
          <RouterLink
            to="/music"
            class="block rounded-md px-3 py-2 text-sm text-ink-2 transition max-sm:py-3 max-sm:text-[15px] hover:bg-card-hover hover:text-ink"
            @click="showMore = false"
          >
            音乐
          </RouterLink>
          <RouterLink
            to="/library"
            class="block rounded-md px-3 py-2 text-sm text-ink-2 transition max-sm:py-3 max-sm:text-[15px] hover:bg-card-hover hover:text-ink"
            @click="showMore = false"
          >
            片库
          </RouterLink>
          <!-- 直播/收藏/历史：<640 已由底部标签栏（直播 / 我的）承担，
               640–767 没有标签栏，仍要靠这个菜单 -->
          <RouterLink
            to="/live"
            class="block rounded-md px-3 py-2 text-sm text-ink-2 transition max-sm:hidden max-sm:py-3 max-sm:text-[15px] hover:bg-card-hover hover:text-ink"
            @click="showMore = false"
          >
            直播
          </RouterLink>
          <RouterLink
            to="/favorites"
            class="block rounded-md px-3 py-2 text-sm text-ink-2 transition max-sm:hidden max-sm:py-3 max-sm:text-[15px] hover:bg-card-hover hover:text-ink"
            @click="showMore = false"
          >
            收藏<span v-if="favoriteCount" class="ml-1 text-[11px] text-ink-3">{{ favoriteCount }}</span>
            <!-- 手机上的更新提醒（桌面顶栏用红点，这里用文字计数） -->
            <span v-if="favoriteUpdates" class="ml-1.5 text-[11px] text-hot">
              {{ favoriteUpdates }} 部有新集数
            </span>
          </RouterLink>
          <RouterLink
            to="/history"
            class="block rounded-md px-3 py-2 text-sm text-ink-2 transition max-sm:hidden max-sm:py-3 max-sm:text-[15px] hover:bg-card-hover hover:text-ink"
            @click="showMore = false"
          >
            历史<span v-if="historyCount" class="ml-1 text-[11px] text-ink-3">{{ historyCount }}</span>
          </RouterLink>
          <!--
            设置：只在 640–767 出现在这里。
            这个区间用的是桌面顶栏（有搜索框），但宽度又放不下 设置 + 全部导航；
            实测 640–767 加上同步徽标后搜索框只剩 34–38px。所以 <768 把「设置」
            从顶栏撤掉（顶栏 md:block），由这个菜单兜住入口；<640 有底部标签栏，
            不重复放（hidden sm:block）。
          -->
          <RouterLink
            to="/settings"
            class="hidden rounded-md px-3 py-2 text-sm text-ink-2 transition max-sm:py-3 max-sm:text-[15px] hover:bg-card-hover hover:text-ink sm:block"
            @click="showMore = false"
          >
            设置
          </RouterLink>
          <!-- AI 不进这个菜单：手机上它是底部标签栏的一级入口 -->

        </div>
      </div>
    </nav>
    </div>

  </header>
</template>
