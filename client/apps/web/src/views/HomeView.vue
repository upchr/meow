<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import { fetchCategory, fetchDetail, fetchHome, proxyImage } from '@/api'
import { isNetworkFailure, networkErrorText, nextRetryDelay } from '@/api/networkRetry'
import type { FilterGroup, HomeClass, VodItem } from '@/api/types'
import PosterCard from '@/components/common/PosterCard.vue'
import PosterImage from '@/components/common/PosterImage.vue'
import EmptyState from '@/components/common/EmptyState.vue'
import BiliAccountDialog from '@/components/bili/BiliAccountDialog.vue'
import BiliMessageDialog from '@/components/bili/BiliMessageDialog.vue'
import {
  clearBiliHistory,
  clearBiliLater,
  deleteBiliHistoryItem,
  deleteBiliLaterItem,
  fetchBiliFavFolders,
} from '@/api/bili'
import { colsStyle, useCardCols } from '@/composables/useCardCols'
import { useAppStore } from '@/stores/app'
import { pushHistory, listHistory, type HistoryItem } from '@/stores/history'
import { isPrivate } from '@/stores/privacy'
import { getWatchSnapshot, snapshotMatchesEpisode, type WatchSnapshot } from '@/stores/watchSnapshot'
import { getPrefs } from '@/stores/prefs'
import { useReturnRestore } from '@/composables/useReturnRestore'
import { useSwipeTabs } from '@/composables/useSwipeTabs'
import { isLandscapeViewport, isTvLargeLandscape } from '@/compat/deviceForm'
import { currentShell, hasTvModule, isTvEnv } from '@/compat/shell'
import { cleanIntro } from '@/utils/introText'
import { cacheDrop, cacheGet, cacheSet } from '@/utils/resourceCache'
import { normalizeFilterMap } from '@/utils/filterCache'
import { listBiliDisliked } from '@/utils/biliInteract'
import { missingRuntimeFromMessage, runtimeSetupForShell, type MissingRuntime } from '@/utils/runtimeError'
import { showToast } from '@/stores/toast'
import { normalizeSourceError } from '@/utils/sourceError'

// 返回上一页时恢复滚动位置与焦点（TV 上从详情返回不该跳回顶部）
useReturnRestore('home')

const store = useAppStore()

const classes = ref<HomeClass[]>([])
const activeTid = ref('')
const activeFilters = ref<Record<string, string>>({})
/**
 * 当前源所有分类的筛选组定义（`/home` 的 filters 原样按分类 id 保存）。
 *
 * <p>不能只放在一次性的 home 响应里：从详情返回时组件会重挂，必须和片单一起
 * 写进 HomeSnap，否则缓存片单先出来、筛选条要等静默 /home 回来才出现，静默
 * 失败时整个页面生命周期都不显示。切源时由 restoreHomeSnap 整份覆盖，避免
 * 上一源的 filters 串到当前分类 id 相同的源上。
 */
const allFilters = ref<Record<string, FilterGroup[]>>({})
const filterGroups = computed<FilterGroup[]>(() => {
  // CMS 源的「最新更新」tab 约定 type_id 为空串（不带过滤），不能当没选分类
  const tid = String(activeTid.value ?? '')
  return allFilters.value[tid] || []
})
/** 首页筛选默认只铺 2 行，每行最多 8 个选项；超出收进「更多筛选」弹框（方案 1）。 */
const FILTER_INLINE_ROWS = 2
const FILTER_INLINE_OPTIONS = 8
const visibleFilterGroups = computed(() => filterGroups.value.slice(0, FILTER_INLINE_ROWS))
const hiddenFilterGroupCount = computed(() =>
  Math.max(0, filterGroups.value.length - FILTER_INLINE_ROWS),
)
const activeFilterCount = computed(() => {
  let n = 0
  for (const g of filterGroups.value) {
    if (activeFilters.value[g.key] !== undefined) n++
  }
  return n
})
const filterMoreOpen = ref(false)
const filterDraft = ref<Record<string, string>>({})
const list = ref<VodItem[]>([])
/**
 * 翻页预取出来的页面（index >= eagerFrom）封面直接 eager：
 * 第一页仍只让前 12 张抢首屏，其它站点也不至于首屏拉几十张大图；
 * 但后续页是提前 2 屏拉回来的，挂载时立刻预热封面，滚到就直接出图。
 */
const eagerFrom = ref(Number.MAX_SAFE_INTEGER)
const page = ref(1)
const pagecount = ref(0)
const loading = ref(false)
const loadingMore = ref(false)
const error = ref('')
/** 首页错误被识别为缺运行时后，交给模板显示端相关的安装指引与入口。 */
const runtimeIssue = ref<MissingRuntime | null>(null)

/** B 站源首页的伪胶囊：配置打开账号弹层；消息打开消息中心，都不切分类。 */
const BILI_ACCOUNT_TID = '__bili_account__'
const BILI_MESSAGE_TID = '__bili_messages__'
const biliAccountOpen = ref(false)
const biliMessageOpen = ref(false)
const isBiliSite = computed(() => {
  const s = store.sites.find((x) => x.key === site.value)
  const api = String(s?.api || '')
  return api.startsWith('bili:') || api === 'builtin:bili'
})
function isBiliAccount(tid: string): boolean {
  return tid === BILI_ACCOUNT_TID
}
function isBiliMessage(tid: string): boolean {
  return tid === BILI_MESSAGE_TID
}
function isBiliPseudo(tid: string): boolean {
  return isBiliAccount(tid) || isBiliMessage(tid)
}
function isHongguoKey(key: string): boolean {
  if (!key) return false
  if (key === '红果') return true
  const s = store.sites.find((x) => x.key === key)
  return String(s?.api || '') === 'builtin:hongguo'
}
/** 首页 B 站单 P UGC：兜底没给分 P 数时仍走详情页，避免把多 P 当单 P 直达播错 */
function isBiliSingleP(item: VodItem): boolean {
  if (!isBiliSite.value) return false
  const id = String(item.vod_id || '').trim()
  if (!/^(?:BV[0-9A-Za-z]+|av\d+)$/i.test(id)) return false
  return Number(item.bili_videos) === 1
}
/** 红果 Node 门面未就绪时的单标签兜底（不是正常分类）。 */
function isHongguoFallbackHome(h: { class?: HomeClass[] }): boolean {
  const cs = h.class || []
  return (
    cs.length === 1 &&
    String(cs[0]?.type_id || '') === '' &&
    String(cs[0]?.type_name || '') === '最新更新'
  )
}
/** 默认分类永远跳过「配置」伪胶囊。 */
function firstRealTid(cs: HomeClass[]): string {
  return cs.find((c) => !isBiliPseudo(c.type_id))?.type_id ?? ''
}

const runtimeGuide = computed(() => {
  if (!runtimeIssue.value) return null
  return runtimeSetupForShell(runtimeIssue.value, currentShell(), hasTvModule())
})

function emptyStateHint(): string {
  if (runtimeGuide.value) return runtimeGuide.value.hint
  if (isBiliSite.value && /登录/.test(error.value)) return '登录后可查看历史、动态、收藏、追番、稍后再看'
  return '可以换个站点试试'
}

function openRuntimeSetup(): void {
  const sec = runtimeGuide.value?.section
  if (!sec) return
  void router.push({ name: 'settings', query: { sec } })
}

/**
 * 设备/内容两条离线信号：
 * - deviceOffline：浏览器 navigator.onLine / offline 事件（飞行模式冷启动）；
 * - contentOffline：拉首页/分类因网络异常失败（有些 WebView 的 onLine 仍报 true）。
 * 两者任一命中且列表为空时，首页直接给「查看我的缓存」入口，而不是只甩
 * 一句「该分类暂无数据」让用户找不到离线内容。
 */
const deviceOffline = ref(
  typeof navigator !== 'undefined' && navigator.onLine === false,
)
const contentOffline = ref(false)
const showOfflineCard = computed(
  () => online.value && !noSites.value && !degraded.value && (deviceOffline.value || contentOffline.value),
)
function goLibraryCache() {
  void router.push({ name: 'library', query: { tab: 'cache' } })
}
function retryHome() {
  contentOffline.value = false
  deviceOffline.value = false
  void loadHome()
}
function onDeviceOnline() {
  deviceOffline.value = false
  if (online.value && (silentHomeFailed || !list.value.length || contentOffline.value)) {
    clearSilentRetry()
    void loadHome(0, list.value.length > 0)
  }
}
function onDeviceOffline() {
  deviceOffline.value = true
}

/** 提前多少像素触底就预加载（越大越早） */
const PRELOAD_MIN_PX = 1600
/** 翻页/补满的提前量：至少 1600px，竖屏按约 2 屏预取，滚动时下一页内容与封面先到位 */
function preloadDistance(): number {
  const vh = typeof window !== 'undefined' ? window.innerHeight || 0 : 0
  return Math.max(PRELOAD_MIN_PX, Math.round(vh * 2))
}

const site = computed(() => store.current)
/** B 站/红果首页海报聚焦预览：按视频原始比例静音播放，失败回退海报。 */
const posterPreviewEnabled = computed(
  () => !!site.value && (isHongguoKey(site.value) || isBiliSite.value),
)
/**
 * 沉浸式竖屏刷剧入口：手机/平板/桌面开放；TV 横屏大屏保持详情页 + 遥控器。
 * 用 ref 响应 resize / 旋转；且不要依赖 any-pointer（MuMu TV 转屏后会误报 fine）。
 */
const tvLargeViewport = ref(isTvLargeLandscape())
const canShortFeed = computed(
  () => !!site.value && !tvLargeViewport.value && (isHongguoKey(site.value) || isBiliSite.value),
)
function syncTvLargeViewport() {
  tvLargeViewport.value = isTvLargeLandscape()
}
/** 后端可用才渲染内容；离线时整块让位给 App 层的离线卡（避免双份错误） */
const online = computed(() => store.online)
// 首页各类加载失败（空数据/超时/缺运行时等）除了页面错误态，也弹全局 Toast 提醒
watch(error, (msg) => {
  if (!msg || !online.value) return
  const text = normalizeSourceError(msg, { fallback: msg })
  showToast(text, { kind: 'error', duration: 2800 })
})
/** 首屏启动中：显示骨架而不是空白（旧实现 site 为空时直接 return，连骨架都没有） */
const starting = computed(() => store.phase === 'boot' || store.phase === 'starting')
/** 后端活着但站点表拿不到：显示可重试错误，不要误报成"没源" */
const degraded = computed(() => store.phase === 'degraded')
/** 后端正常但没有配置任何站点：这是"没源"，不是"连不上" */
const noSites = computed(
  () => online.value && store.phase === 'online' && store.sites.length === 0 && !store.error,
)
const router = useRouter()
const recentKtv = ref<{ roomId: string; roomName: string; code: string; base: string } | null>(null)
function loadRecentKtv() {
  try {
    const raw = localStorage.getItem('meow.ktv.remote.v2')
    if (!raw) { recentKtv.value = null; return }
    const o = JSON.parse(raw) as { roomId?: string; roomName?: string; code?: string; base?: string; token?: string }
    recentKtv.value = o && o.roomId && o.base
      ? { roomId: o.roomId, roomName: o.roomName || 'KTV 房间', code: o.code || '', base: o.base }
      : null
  } catch { recentKtv.value = null }
}
function openRecentKtv() {
  void router.push({ path: '/music', query: { tab: 'ktv', remote: '1' } })
}
function dismissRecentKtv() {
  recentKtv.value = null
  try { localStorage.removeItem('meow.ktv.remote.v2') } catch { /* ignore */ }
}
onMounted(loadRecentKtv)

/**
 * 首页首屏（2026-11-18 第二轮）。
 *
 * ★ 原来放的是「当前列表第一条」——既和网格第一张重复，又跟用户无关：
 *   用户看不到自己在追的剧，只看到源站推的第一部。
 *   现在只放**续播**：真有看到一半的片才占这块，没有就整块不渲染，
 *   首页直接从分类胶囊 + 网格开始（首屏多出两行卡片）。
 */

/** 看到 30 秒以上、且离结尾还剩 1 分钟以上，才算「值得续播」 */
const RESUME_MIN_POS = 30
const RESUME_TAIL = 60
/**
 * 续播卡只认「前一天」内的记录（2026-11-18 用户口径）：
 * 24 小时内有观看才上首屏，久远的进度不再占位 —— 首页首屏是"现在在追什么"，
 * 不是历史列表。窗口按 `ep_at`（真正播过的时刻）算，只点过封面不算。
 */
const RESUME_WINDOW_MS = 24 * 60 * 60 * 1000

/** 按进度时间排序的候选；取最近一条做主卡 */
const resumeAll = ref<HistoryItem[]>([])

function refreshResume(): void {
  const since = Date.now() - RESUME_WINDOW_MS
  resumeAll.value = listHistory()
    .filter((h) => !isPrivate(h.site, h.vod_id))
    .filter((h) => (h.ep_at || h.at || 0) >= since)
    .filter((h) => typeof h.pos === 'number' && h.pos > RESUME_MIN_POS)
    .filter((h) => !h.dur || h.dur - (h.pos || 0) > RESUME_TAIL)
    // ep_at 才是进度时间；只点过封面（at 变了、ep_at 没变）的老片不该顶上来
    .sort((a, b) => (b.ep_at || b.at) - (a.ep_at || a.at))
    .slice(0, 1)
}

const resume = computed(() => resumeAll.value[0] || null)

/**
 * 续播卡背景图延后加载（2026-11-30 性能批）。
 *
 * <p>hero 背景是一张放大的大图（CSS background 立即请求），与下面片墙的
 * 12 张海报抢同源连接，首屏图会整体晚一拍。挂载 250ms 后再上背景：
 * 用户先看到模糊底 + 片墙，背景图随后补齐，观感更接近"内容先出来"。
 */
const heroImgOn = ref(false)

/**
 * 设置页「外观 → 首页续播卡」的总开关。
 *
 * 设置页只在同一个 SPA 里切换，savePrefs 会派发 `meow:prefs`；
 * 这里监听它而不是读一次了事，否则关掉开关回到首页要刷新才生效。
 */
const heroEnabled = ref(getPrefs().homeHero !== false)

function onPrefsChanged(e: Event): void {
  const d = (e as CustomEvent<{ homeHero?: boolean }>).detail
  heroEnabled.value = typeof d?.homeHero === 'boolean' ? d.homeHero : getPrefs().homeHero !== false
}

/**
 * 最近一次播放画面快照：有且集数对得上时，hero 背景用真实帧而不是海报模糊版；
 * 没有（老用户 / 原生播放 / 跨域画布失败）完整回退到原来的海报氛围背景。
 */
const resumeSnapshot = ref<WatchSnapshot | null>(null)

function refreshResumeSnapshot(): void {
  const it = resume.value
  if (!it || !heroEnabled.value) {
    resumeSnapshot.value = null
    return
  }
  const s = getWatchSnapshot(it.site, it.vod_id)
  resumeSnapshot.value = s && snapshotMatchesEpisode(s, it.ep || '') ? s : null
}

watch(
  () =>
    [
      resume.value?.site,
      resume.value?.vod_id,
      resume.value?.ep,
      resume.value?.ep_at,
      resume.value?.at,
      heroEnabled.value,
    ] as const,
  refreshResumeSnapshot,
  { immediate: true },
)

/**
 * 续播片的元数据（简介/年份/地区/主演…）。
 *
 * ★ 历史记录里只有片名和海报，没有简介；右侧那块要填「这部片讲什么」，
 *   只能补一次 detail。按 site|vod_id 缓存，切分类/回首页不会重复打。
 */
const resumeDetail = ref<VodItem | null>(null)
const detailCache = new Map<string, VodItem | null>()
let detailSeq = 0

watch(
  () => (resume.value ? `${resume.value.site}|${resume.value.vod_id}` : ''),
  async (key) => {
    if (!key) {
      resumeDetail.value = null
      return
    }
    if (detailCache.has(key)) {
      resumeDetail.value = detailCache.get(key) || null
      return
    }
    const it = resume.value
    if (!it) return
    const seq = ++detailSeq
    try {
      const r = await fetchDetail(it.site, it.vod_id)
      const hit = r.list?.[0] || null
      detailCache.set(key, hit)
      // 期间又换了续播片就不再覆盖
      if (seq === detailSeq) resumeDetail.value = hit
    } catch {
      if (seq === detailSeq) resumeDetail.value = null
    }
  },
  { immediate: true },
)

/**
 * 详情回来后把「只有 id」的占位历史补成真名/真封面。
 *
 * 只补元信息，进度字段由 mergeInto 原样保留；补完写回 localStorage，
 * 历史页和下次冷启动都不用再猜。detail 已按 site|vod_id 缓存，不会重复打。
 */
watch(resumeDetail, (d) => {
  const it = resume.value
  if (!d || !it) return
  const needName = placeholderEntry.value
  const needPic = !it.vod_pic
  if (!needName && !needPic) return
  const name = needName ? d.vod_name || '' : it.vod_name
  if (!name) return
  pushHistory({
    site: it.site,
    vod_id: it.vod_id,
    vod_name: name,
    vod_pic: it.vod_pic || d.vod_pic || '',
    vod_remarks: it.vod_remarks || d.vod_remarks,
  })
})

/** 简介：豆瓣/源站常带「\n」和多余空白，统一走详情页那个清洗函数 */
const resumeIntro = computed(() => cleanIntro(resumeDetail.value?.vod_content || ''))

/** 年份/地区/状态做成胶囊；导演/主演单独两行文字（表格式的 dl 在深色底上很硬） */
const resumeChips = computed(() => {
  const d = resumeDetail.value
  if (!d) return [] as string[]
  return [d.vod_year, d.vod_area, d.vod_remarks].filter(Boolean) as string[]
})

/**
 * 评分只有列表/详情里才带，而且**不是每个源都给**（AppDrama2 的 detail 就没有）。
 * 取值顺序：detail 自带 → 当前分类列表里同 id → 同站同名。
 * 都没有就返回空串，右上角不占位。
 */
const resumeScore = computed(() => {
  const fromDetail = resumeDetail.value?.vod_score
  if (fromDetail) return fromDetail
  const it = resume.value
  if (!it) return ''
  const sameSite = (x: VodItem) => x.vod_id === it.vod_id
  const sameName = (x: VodItem) => x.vod_name === it.vod_name
  const hit = list.value.find(sameSite) || (it.site === site.value ? list.value.find(sameName) : undefined)
  return hit?.vod_score || ''
})

const resumeStaff = computed(() => {
  const d = resumeDetail.value
  if (!d) return [] as Array<{ k: string; v: string }>
  const rows: Array<{ k: string; v: string }> = []
  if (d.vod_director) rows.push({ k: '导演', v: d.vod_director })
  if (d.vod_actor) rows.push({ k: '主演', v: d.vod_actor })
  return rows
})
// TV 样式会把演职员行 display:none；没有简介时若还渲染右栏，只剩一个「剧情简介」空标题。
const resumeSideVisible = computed(
  () => !!resumeIntro.value || (resumeStaff.value.length > 0 && !isTvEnv()),
)

/**
 * 续播卡的显示名与海报。
 *
 * ★ 2026-11-18 真问题：后端进度通道（/api/state/progress）只存 8 个字段，
 *   **没有片名和封面**；别的设备看过、本机没有的片子，历史里会被补成
 *   `vod_name = vod_id`、`vod_pic = ''`（见 history.ts 的 applyRemoteHistory）。
 *   结果首页续播卡显示一串数字 + 破图。
 *   这里用 detail 拉回来的元信息补齐：本地名是 id 或是空图时以 detail 为准。
 */
const placeholderEntry = computed(() => {
  const it = resume.value
  return !!it && (!it.vod_name || it.vod_name === it.vod_id)
})

const resumeTitle = computed(() => {
  const it = resume.value
  if (!it) return ''
  if (!placeholderEntry.value) return it.vod_name
  return resumeDetail.value?.vod_name || it.vod_name
})

/** 续播海报也抬到 l_：s_ 只有 17KB，做模糊背景会糊成色块 */
const resumePic = computed(() => {
  const it = resume.value
  const raw = (it?.vod_pic || '').trim() || resumeDetail.value?.vod_pic || ''
  return raw
    .replace('/s_ratio_poster/', '/l_ratio_poster/')
    .replace('/m_ratio_poster/', '/l_ratio_poster/')
})

/** 进度百分比；时长未知时返回 0，不画进度条 */
const resumePct = computed(() => {
  const it = resume.value
  if (!it?.dur || !it.pos) return 0
  return Math.min(100, Math.max(0, (it.pos / it.dur) * 100))
})

/** 有真实画面快照用快照，否则用海报（代理）——模板里只看这一个值 */
const resumeBg = computed(() => {
  if (resumeSnapshot.value?.image) return resumeSnapshot.value.image
  return resumePic.value ? proxyImage(resumePic.value) : ''
})

function fmtClock(sec: number): string {
  const s = Math.max(0, Math.floor(sec))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const ss = String(s % 60).padStart(2, '0')
  return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`
}

const resumeLeft = computed(() => {
  const it = resume.value
  if (!it?.dur || !it.pos) return ''
  return `还剩 ${fmtClock(Math.max(0, it.dur - it.pos))}`
})

const resumeMeta = computed(() => {
  const it = resume.value
  if (!it) return ''
  return [it.ep, it.siteName].filter(Boolean).join(' · ')
})

/** 有集地址就直达播放页续播，否则回详情页重新挑线路（与历史页同一套判定） */
function playHistoryItem(it: HistoryItem): void {
  if (it.ep_url && it.flag) {
    void router.push({
      name: 'play',
      params: { site: it.site },
      query: {
        flag: it.flag,
        id: it.ep_url,
        name: it.vod_name,
        ep: it.ep || '',
        // 不带 list：整条线路的剧集 JSON 太大，播放页会用 vod 拉 detail 补回来
        vod: it.vod_id,
      },
    })
    return
  }
  openHistoryDetail(it)
}

function openHistoryDetail(it: HistoryItem): void {
  void router.push({
    name: 'detail',
    params: { site: it.site, id: it.vod_id },
    query: it.vod_name ? { name: it.vod_name } : undefined,
  })
}

function openResume(): void {
  const it = resume.value
  if (it) playHistoryItem(it)
}

function openResumeDetail(): void {
  const it = resume.value
  if (it) openHistoryDetail(it)
}

/**
 * 进度落盘有 5 秒节流且默认不派发事件，所以除了 `meow:history-changed`，
 * 还要在窗口重新获得焦点 / 页面回到可见时重读一次（播放页返回首页时命中）。
 */
function onResumeVisible(): void {
  if (document.visibilityState !== 'visible') return
  refreshResume()
  if (silentHomeFailed && online.value && site.value) {
    clearSilentRetry()
    void loadHome(0, true)
  }
}

onMounted(() => {
  syncTvLargeViewport()
  window.addEventListener('resize', syncTvLargeViewport, { passive: true })
  window.addEventListener('orientationchange', syncTvLargeViewport)
  refreshResume()
  // hero 背景图延后一拍（见 heroImgOn 的说明），别跟片墙首屏图抢连接
  window.setTimeout(() => (heroImgOn.value = true), 250)
  window.addEventListener('focus', refreshResume)
  window.addEventListener('meow:history-changed', refreshResume)
  window.addEventListener('meow:privacy-changed', refreshResume)
  window.addEventListener('meow:prefs', onPrefsChanged)
  /*
   * 后端恢复后自己把首页拉起来。
   *
   * 旧实现只 watch `store.current`：后端掉线期间 current 没变，恢复后首页
   * 仍然停在空白，用户得手动刷新——"后端好了但界面还是空的"（2026-11-30）。
   */
  window.addEventListener('meow:backend-online', onBackendOnline)
  window.addEventListener('online', onDeviceOnline)
  window.addEventListener('offline', onDeviceOffline)
  document.addEventListener('visibilitychange', onResumeVisible)
})

/*
 * 双击底栏「首页」= 回顶 + 刷新（2026-11-30）。
 * 移动端没有 F5，用户最常说的"刷新一下"就是双击当前 tab。
 */
function onHomeRefresh() {
  if (loading.value) return
  void loadHome()
}
if (typeof window !== 'undefined') {
  window.addEventListener('meow:home-refresh', onHomeRefresh)
}

onBeforeUnmount(() => {
  window.removeEventListener('resize', syncTvLargeViewport)
  window.removeEventListener('orientationchange', syncTvLargeViewport)
  clearSilentRetry()
  filterRefreshSeq++
  filterRefreshPending = false
  window.removeEventListener('meow:home-refresh', onHomeRefresh)
  window.removeEventListener('focus', refreshResume)
  window.removeEventListener('meow:history-changed', refreshResume)
  window.removeEventListener('meow:privacy-changed', refreshResume)
  window.removeEventListener('meow:prefs', onPrefsChanged)
  window.removeEventListener('meow:backend-online', onBackendOnline)
  window.removeEventListener('online', onDeviceOnline)
  window.removeEventListener('offline', onDeviceOffline)
  document.removeEventListener('visibilitychange', onResumeVisible)
})

function onBackendOnline(): void {
  refreshResume()
  if (online.value && !list.value.length) void loadHome()
  else if (online.value && (silentHomeFailed || !Object.keys(allFilters.value).length)) {
    clearSilentRetry()
    void loadHome(0, true)
  }
}

/** 后端通但一个站都没有：去设置页「搜索与源」导入配置，而不是让用户以为后端挂了 */
function goSettingsSources(): void {
  void router.push({ name: 'settings', query: { sec: 'source' } })
}

/**
 * Shift+滚轮 / 触控板横滑 → 横向滚动分类胶囊（B8）。
 * 普通纵向滚轮不劫持：页面还要能正常往下滚。
 */
function onChipsWheel(e: WheelEvent) {
  const el = e.currentTarget as HTMLElement | null
  if (!el || el.scrollWidth <= el.clientWidth) return
  if (!e.shiftKey && Math.abs(e.deltaX) <= Math.abs(e.deltaY)) return
  e.preventDefault()
  el.scrollLeft += e.shiftKey ? e.deltaY : e.deltaX
}

/**
 * 列数按可用宽度算，设置页的 homeCols 只是上限（见 useCardCols）。
 * 手机竖屏 3 列、电视 8 列都由同一套规则得出，不再靠视口断点切档。
 *
 * ★ 2026-11-18 用户口径：电视横屏**初始就是 6 列**（有/无续播卡都一样），
 *   不要为了塞两行去加列 —— 列数变化会让片墙密度忽大忽小。
 *   无续播时"尽可能"多露第二行：只能靠压缩首屏 chrome，
 *   16:9 + 2:3 海报下两整行本来放不下（6 列时两行 ≈ 646px > 可用 488px）。
 */
const { cols, compact } = useCardCols()
/** 矮屏（手机横屏）只铺 2 行，否则首屏取太多数据用不上 */
const firstRows = computed(() => (compact.value ? 2 : 3))

const hasMore = computed(() => pagecount.value === 0 || page.value < pagecount.value)

function reset() {
  allFilters.value = {}
  classes.value = []
  activeTid.value = ''
  activeFilters.value = {}
  list.value = []
  page.value = 1
  pagecount.value = 0
  error.value = ''
  listCategoryKey = ''
}

/**
 * 首页会话缓存（2026-11-30 性能批）：从详情返回时先渲染上次的分类和片单，
 * 再后台刷新。没有它，返回 = 组件重挂 → 清空 → 骨架 → 重新打源站分类接口
 * （分类接口在宿主侧没有缓存，见 `CmsSource.category`）。
 */
interface HomeSnap {
  classes: HomeClass[]
  tid: string
  filters?: Record<string, string>
  /** 每个分类的筛选组定义；旧版本缓存没有此字段，恢复为空后由静默刷新补齐 */
  allFilters?: Record<string, FilterGroup[]>
  list: VodItem[]
  page: number
  pagecount: number
}
const HOME_CACHE_TTL = 30 * 60_000
/** 冷启动/重启后仍先显示上次快照，最多容忍 24 小时，后台会静默刷新 */
const HOME_PERSIST_TTL = 24 * 60 * 60_000
/** 分类第一页内存缓存：切回看过的胶囊先秒开，过期再静默刷新 */
const HOME_CAT_TTL = 5 * 60_000
interface CategorySnap {
  list: VodItem[]
  page: number
  pagecount: number
}
/** 当前 list 对应的分类缓存 key；切分类加载失败时据此判断旧列表是不是另一个分类 */
let listCategoryKey = ''
let categorySeq = 0
let categoryPrefetchTimer: number | undefined
let categoryPrefetchSeq = 0
const categoryPrefetchInflight = new Set<string>()

function homeCacheKey(s: string): string {
  return `home:${s}`
}
function homePersistKey(s: string): string {
  return `meow.home.snap:${s}`
}
function filtersCacheKey(f: Record<string, string>): string {
  const keys = Object.keys(f || {}).sort()
  return keys.map((k) => `${k}=${f[k] ?? ''}`).join('&')
}
function homeCategoryCacheKey(s: string, tid: string, filters: Record<string, string>): string {
  return `home-cat:${s}:${tid}:${filtersCacheKey(filters)}`
}
function readPersistedHomeSnap(s: string): HomeSnap | null {
  try {
    const raw = localStorage.getItem(homePersistKey(s))
    if (!raw) return null
    const parsed = JSON.parse(raw) as { at?: number; snap?: HomeSnap }
    if (!parsed || Date.now() - Number(parsed.at || 0) > HOME_PERSIST_TTL) return null
    const snap = parsed.snap
    if (!snap || !Array.isArray(snap.list) || !snap.list.length) return null
    return snap
  } catch {
    return null
  }
}
function persistHomeSnap(s: string, snap: HomeSnap): void {
  try {
    localStorage.setItem(homePersistKey(s), JSON.stringify({ at: Date.now(), snap }))
  } catch {
    /* 配额满/隐私模式：下次冷启动没快照可恢复，不影响正常加载 */
  }
}
function restoreCategorySnap(
  s: string,
  tid: string,
  filters: Record<string, string>,
): 'fresh' | 'stale' | null {
  // 空串是 CMS 源合法的「最新更新」分类，只要求站点已选
  if (!s) return null
  const key = homeCategoryCacheKey(s, tid, filters)
  const hit = cacheGet<CategorySnap>(key, HOME_CAT_TTL)
  if (!hit?.data?.list?.length) return null
  list.value = filterBiliDisliked(hit.data.list)
  eagerFrom.value = Number.MAX_SAFE_INTEGER
  page.value = hit.data.page || 1
  pagecount.value = hit.data.pagecount || 0
  error.value = ''
  listCategoryKey = key
  return hit.fresh ? 'fresh' : 'stale'
}
function saveCategorySnap(): void {
  const s = site.value
  const tid = activeTid.value
  if (!s || !list.value.length) return
  const key = homeCategoryCacheKey(s, tid, activeFilters.value)
  listCategoryKey = key
  cacheSet<CategorySnap>(key, {
    list: list.value,
    page: page.value,
    pagecount: pagecount.value,
  })
}
function cancelCategoryPrefetch(): void {
  categoryPrefetchSeq++
  if (categoryPrefetchTimer !== undefined) {
    window.clearTimeout(categoryPrefetchTimer)
    categoryPrefetchTimer = undefined
  }
}
/** 当前分类稳定后，空闲预取左右相邻胶囊的第一页，切胶囊时直接命中缓存 */
function scheduleAdjacentCategoryPrefetch(): void {
  cancelCategoryPrefetch()
  const s = site.value
  const tid = activeTid.value
  if (!s) return
  const seq = categoryPrefetchSeq
  const run = () => {
    categoryPrefetchTimer = undefined
    if (seq !== categoryPrefetchSeq || site.value !== s || document.visibilityState === 'hidden') return
    if (isBiliManageList.value) return
    const nav = classes.value.filter((c) => !isBiliPseudo(c.type_id))
    const i = nav.findIndex((c) => c.type_id === tid)
    if (i < 0) return
    // 只预取下一颗胶囊一个请求：同时预取两个会跟首屏海报/播放抢 TV 端网络与 Node
    const neighbors = [nav[i + 1]].filter(Boolean)
    for (const c of neighbors) {
      const key = homeCategoryCacheKey(s, c.type_id, {})
      if (cacheGet(key, HOME_CAT_TTL)?.fresh || categoryPrefetchInflight.has(key)) continue
      categoryPrefetchInflight.add(key)
      void fetchCategory(s, c.type_id, 1, {})
        .then((r) => {
          if (seq !== categoryPrefetchSeq || site.value !== s) return
          const got = r?.list || []
          if (!got.length) return
          cacheSet<CategorySnap>(key, {
            list: got,
            page: Number(r.page || 1),
            pagecount: Number(r.pagecount || 0),
          })
        })
        .catch(() => {
          /* 预取失败静默；用户真正切过去时照常请求 */
        })
        .finally(() => {
          categoryPrefetchInflight.delete(key)
        })
    }
  }
  categoryPrefetchTimer = window.setTimeout(run, 1200)
}

/** 当前分类按站点记住：缓存过期也不该把用户从第 5 个分类踢回第 1 个 */
function tidStoreKey(s: string): string {
  return `meow.home.tid:${s}`
}

function savedTid(s: string): string {
  try {
    return localStorage.getItem(tidStoreKey(s)) || ''
  } catch {
    return ''
  }
}

function saveTid(s: string, tid: string): void {
  try {
    if (!s) return
    // 空串 = 默认「最新更新」分类；清掉旧记录，避免冷启动回到上次的非默认分类
    if (tid) localStorage.setItem(tidStoreKey(s), tid)
    else localStorage.removeItem(tidStoreKey(s))
  } catch {
    /* 隐私模式：丢了只是回到第一个分类 */
  }
}

/** @returns 是否成功用缓存铺了首屏（调用方据此决定要不要出骨架） */
function restoreHomeSnap(): boolean {
  const s = site.value
  allFilters.value = {}
  if (!s) return false
  let hit = cacheGet<HomeSnap>(homeCacheKey(s))
  if (!hit?.data?.list?.length) {
    const persisted = readPersistedHomeSnap(s)
    if (persisted) {
      cacheSet(homeCacheKey(s), persisted)
      hit = { data: persisted, at: Date.now(), fresh: true }
    }
  }
  if (!hit || !hit.data?.list?.length) return false
  const snap = hit.data
  classes.value = snap.classes || []
  allFilters.value = normalizeFilterMap(snap.allFilters)
  const want = savedTid(s)
  const chosenTid =
    want && !isBiliPseudo(want) && snap.classes?.some((c) => c.type_id === want)
      ? want
      : snap.tid && !isBiliPseudo(snap.tid) && snap.classes?.some((c) => c.type_id === snap.tid)
        ? snap.tid
        : firstRealTid(snap.classes || [])
  activeTid.value = chosenTid
  activeFilters.value = chosenTid === snap.tid ? (snap.filters || {}) : {}
  list.value = snap.list
  page.value = snap.page || 1
  pagecount.value = snap.pagecount || 0
  listCategoryKey = homeCategoryCacheKey(s, snap.tid || chosenTid, snap.filters || {})
  // 同分类的独立缓存可能比整站快照更新（切换过再回来）；有就优先显示
  const catKey = homeCategoryCacheKey(s, chosenTid, activeFilters.value)
  const cat = cacheGet<CategorySnap>(catKey)
  if (cat?.data?.list?.length) {
    list.value = filterBiliDisliked(cat.data.list)
    page.value = cat.data.page || 1
    pagecount.value = cat.data.pagecount || 0
    listCategoryKey = catKey
  }
  return true
}

function saveHomeSnap(): void {
  const s = site.value
  if (!s) return
  // 保留旧片墙过渡期间（list 还是上一个分类）不要把它写进新分类的缓存/站点快照
  const activeKey = homeCategoryCacheKey(s, activeTid.value, activeFilters.value)
  if (listCategoryKey && listCategoryKey !== activeKey) return
  if (!list.value.length) {
    // 清空历史/稍后再看后必须把分类缓存与站点快照一起清掉，否则切回/重启会恢复已删条目
    cacheDrop(activeKey)
    cacheDrop(homeCacheKey(s))
    try {
      localStorage.removeItem(homePersistKey(s))
    } catch {
      /* 隐私模式忽略 */
    }
    return
  }
  const snap: HomeSnap = {
    classes: classes.value,
    tid: activeTid.value,
    filters: activeFilters.value,
    allFilters: allFilters.value,
    list: list.value,
    page: page.value,
    pagecount: pagecount.value,
  }
  cacheSet<HomeSnap>(homeCacheKey(s), snap)
  persistHomeSnap(s, snap)
  saveCategorySnap()
}

/**
 * 首屏是不是还没跑完（只有它能给"冷启动后端未就绪"重试）。
 *
 * 踩过（2026-11-16，.77 装完包第一次打开）：页面比端内网关（127.0.0.1:9978）
 * 先就绪，`/home` 直接 reject —— 旧代码把英文 `Failed to fetch` 贴成一整屏错误、
 * 且不重试。正常重启不会遇到（后端早就绪），但"装完就打开"这个真实场景会。
 */
let firstLoad = true
/** 首屏请求序号：重试与换站点都换号，旧的那次不许再收尾（同 SearchView 的 runSeq） */
let homeSeq = 0
/** 是否有 /home 在途；用于避免切分类时再并发补一次 filters */
let homePending = false
/** 最近一次拿到有效 /home 响应的时间；同一站点近期已确认过 filters，切分类不再重复打 /home */
let lastHomeOkAt = 0
/** 静默刷新失败/拿到空响应后的有限次重试（不打扰用户，也不无限打源站） */
let silentRetryTimer: number | null = null
let silentRetryCount = 0
let silentHomeFailed = false
/** 按需补 filters 的请求序号（换站点时作废旧响应） */
let filterRefreshSeq = 0
let filterRefreshPending = false
/** 退避用（仓库没有公共 sleep 工具） */
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

function clearSilentRetry(): void {
  if (silentRetryTimer !== null) {
    window.clearTimeout(silentRetryTimer)
    silentRetryTimer = null
  }
  silentRetryCount = 0
}

function scheduleSilentHomeRetry(siteAtStart: string): void {
  silentHomeFailed = true
  if (silentRetryTimer !== null || silentRetryCount >= 2) return
  if (!online.value || site.value !== siteAtStart) return
  const delay = silentRetryCount === 0 ? 2000 : 5000
  silentRetryCount++
  silentRetryTimer = window.setTimeout(() => {
    silentRetryTimer = null
    if (!online.value || site.value !== siteAtStart) return
    void loadHome(0, true)
  }, delay)
}

/**
 * 切分类时若当前分类没有任何筛选组，可能是上次静默 /home 失败（缓存恢复的旧
 * 快照没有 allFilters）。补一次只更新筛选定义的 /home，不打断正在加载的分类
 * 片单；同一站点近期成功拿过完整 /home 则不再重复请求。
 */
async function refreshFiltersIfNeeded(tid: string): Promise<void> {
  if (!site.value || !online.value || homePending || filterRefreshPending) return
  if (allFilters.value[String(tid)]?.length) return
  if (lastHomeOkAt && Date.now() - lastHomeOkAt < HOME_CACHE_TTL) return
  const siteAtStart = site.value
  const seq = ++filterRefreshSeq
  filterRefreshPending = true
  try {
    const h = await fetchHome(siteAtStart)
    if (seq !== filterRefreshSeq || site.value !== siteAtStart) return
    const next = normalizeFilterMap(h.filters)
    const meaningful = Boolean(h.class?.length || Object.keys(next).length)
    if (!meaningful) return
    if (Object.keys(next).length) {
      allFilters.value = next
      saveHomeSnap()
    }
    lastHomeOkAt = Date.now()
  } catch {
    /* 补齐失败保持现状；下次切分类/恢复可见会再试 */
  } finally {
    if (seq === filterRefreshSeq) filterRefreshPending = false
  }
}

/**
 * @param retry 内部用：本页首屏已经自动重试过几次（见 catch 里的退避）
 * @param silent 静默刷新：不清空、不出骨架（返回首页/手动刷新时用旧内容顶着）
 */
function filterBiliDisliked(items: VodItem[]): VodItem[] {
  if (!isBiliSite.value || activeTid.value !== 'recommend') return items
  const hidden = new Set(listBiliDisliked())
  if (!hidden.size) return items
  return items.filter((x) => !hidden.has(String(x.vod_id || '')))
}

async function loadHome(retry = 0, silent = false) {
  // 后端不可达时不发请求：首页此时不渲染内容，发了只会累计网络失败、把横幅顶出来
  if (!site.value || !online.value) return
  if (deviceOffline.value && !list.value.length && retry === 0) {
    loading.value = false
    error.value = '当前处于离线状态'
    return
  }
  const seq = ++homeSeq
  const siteAtStart = site.value
  homePending = true
  if (!silent) {
    loading.value = true
    error.value = ''
    runtimeIssue.value = null
  }
  try {
    const h = await fetchHome(siteAtStart)
    if (seq !== homeSeq) return
    // 红果冷启动 Node 未就绪时的单「最新更新」兜底不能覆盖缓存里的完整分类
    if (isHongguoKey(siteAtStart) && isHongguoFallbackHome(h) && silent && classes.value.length > 1) {
      scheduleSilentHomeRetry(siteAtStart)
      return
    }
    const nextClasses = h.class || []
    const nextList = h.list || []
    const nextFilters = normalizeFilterMap(h.filters)
    const meaningful = Boolean(nextClasses.length || nextList.length || Object.keys(nextFilters).length)
    const backendMsg = String(h.msg || '').trim()
    const backendFailed = Number(h.code || 0) < 0 || (!!backendMsg && !meaningful)
    if (backendFailed) {
      const runtimeNeed = missingRuntimeFromMessage(backendMsg)
      if (silent) {
        scheduleSilentHomeRetry(siteAtStart)
        return
      }
      if (runtimeNeed) {
        /*
         * iOS 端内 Node/CPython 都是内置的，冷启动（或刚导入 .py 源包）时
         * 可能还在拉起/探活：这里主动催一次运行时并给足退避窗口，避免把
         * 「还没就绪」误报成「需要去设置安装」。
         */
        const shellNow = currentShell()
        if (shellNow === 'ios' && retry < 10) {
          ;(window as unknown as { meowIos?: { ensureRuntime?: () => void } }).meowIos?.ensureRuntime?.()
          const wait = [300, 500, 800, 1000, 1200, 1500, 1800, 2000, 2500, 3000][retry] ?? 3000
          await sleep(wait)
          if (seq !== homeSeq || site.value !== siteAtStart) return
          return loadHome(retry + 1, silent)
        }
        // 内置 B 站/红果源随 APK 启动，Node 可能还在解压/拉起：保留冷启动重试窗口，
        // 但最终仍缺运行时就把后端原因转成可操作的提示，而不是"源失效"。
        if ((isBiliSite.value || isHongguoKey(siteAtStart)) && retry < 5) {
          const wait = [300, 500, 700, 900, 1200][retry] ?? 1200
          await sleep(wait)
          if (seq !== homeSeq || site.value !== siteAtStart) return
          return loadHome(retry + 1, silent)
        }
        runtimeIssue.value = runtimeNeed
        if (shellNow === 'ios') {
          error.value = runtimeNeed === 'python' ? 'Python 运行时未就绪' : 'Node 运行时未就绪'
        } else {
          error.value = runtimeNeed === 'python' ? '需要 Python 运行时' : '需要 Node 运行时'
        }
        return
      }
      runtimeIssue.value = null
      error.value = backendMsg || '该站点返回空数据（源可能已失效）'
      return
    }
    if (!meaningful && silent) {
      // 静默刷新拿到空对象（例如内置 B 站 Node 冷启动）：保留缓存里的分类/filters，退避重试
      scheduleSilentHomeRetry(siteAtStart)
      return
    }
    if (meaningful) {
      runtimeIssue.value = null
      contentOffline.value = false
      clearSilentRetry()
      silentHomeFailed = false
      lastHomeOkAt = Date.now()
      /*
       * filters 按分类返回。静默刷新偶尔只给 class 不给 filters，不能拿空对象
       * 把刚恢复出来的旧筛选组冲掉；非静默刷新（手动刷新/首次进入）才以源为准清空。
       */
      if (!silent || Object.keys(nextFilters).length || !Object.keys(allFilters.value).length) {
        allFilters.value = nextFilters
      }
    }
    classes.value = nextClasses
    if (classes.value.length) {
      // 记住用户上次选的分类：缓存恢复、静默刷新、换分类都靠它
      const want = activeTid.value || savedTid(siteAtStart)
      activeTid.value = want && !isBiliPseudo(want) && classes.value.some((c) => c.type_id === want)
        ? want
        : firstRealTid(classes.value)
      if (isBiliSite.value && activeTid.value === 'favorite') void ensureFavFilters()
      await fillFirstScreen(silent, retry)
    } else if (h.list?.length) {
      /*
       * ★ 分类为空但列表有数据（2026-11-25 用户报「首页分类胶囊偶现不显示，
       *   切页面再回来又有」）：源站偶发返回 home 不带 class。直接渲染列表
       *   会让整条分类胶囊消失；重拉一次通常就有，拿不到才退回旧行为。
       */
      if (retry < 1) {
        await sleep(600)
        if (seq !== homeSeq || site.value !== siteAtStart) return
        return loadHome(retry + 1, silent)
      }
      list.value = h.list
      listCategoryKey = homeCategoryCacheKey(siteAtStart, activeTid.value, activeFilters.value)
      saveHomeSnap()
      scheduleAdjacentCategoryPrefetch()
    } else if (!silent && isBiliSite.value && retry < 5) {
      // 内置 B 站源随 APK 启动，Node 运行时尚未就绪时 /home 会先返回空对象（HTTP 200）；
      // 和 /category 的冷启动竞态一样短暂退避重拉，保持骨架屏而不是直接报“源失效”。
      // 退避总时长收紧到约 3.6s（原 7.6s），Node 就绪后通常 1s 内就能拿到真实响应。
      const wait = [300, 500, 700, 900, 1200][retry] ?? 1200
      await sleep(wait)
      if (seq !== homeSeq || site.value !== siteAtStart) return
      return loadHome(retry + 1, silent)
    } else if (!silent) {
      error.value = '该站点返回空数据（源可能已失效）'
    }
  } catch (e: any) {
    if (seq !== homeSeq) return
    // 只有真正连不上后端/网络才算离线；源站报错不能显示成"当前离线"
    contentOffline.value = isNetworkFailure(e)
    if (deviceOffline.value && !list.value.length && !silent) {
      // 已知离线：不再等退避重试，直接给离线缓存入口
      loading.value = false
      error.value = '当前处于离线状态'
      return
    }
    /*
     * 静默刷新失败：旧内容已经在屏幕上，不报错；安排有限次退避重试，
     * 恢复后补上分类/filters，不打扰用户。
     */
    if (silent) {
      scheduleSilentHomeRetry(siteAtStart)
      return
    }
    /*
     * 冷启动竞态：保持 loading（界面是骨架屏而不是错误页），退避后再来一次。
     * 给用户的观感是"首屏慢了一点"，而不是先甩一整页 Failed to fetch。
     */
    const delay = nextRetryDelay({
      firstRun: firstLoad,
      retry,
      error: e,
      sameKeyword: site.value === siteAtStart,
    })
    if (delay !== null) {
      await sleep(delay)
      // 等待期间换了站点/又刷新了一次：这次重试作废，交给新的那次
      if (seq !== homeSeq || site.value !== siteAtStart) return
      return loadHome(retry + 1, silent)
    }
    error.value = networkErrorText(e, '刷新')
  } finally {
    if (seq === homeSeq) {
      homePending = false
      if (!silent) loading.value = false
      firstLoad = false
    }
  }
}

/**
 * 拉第一页；若不足一屏（有些源每页只给 10 条），继续拉下一页直到铺满或没有更多。
 *
 * @param silent 不清空已有列表、锁着不出骨架；结果攒齐后一次性替换
 */
async function fillFirstScreen(silent = false, retry = 0, opts: { keepList?: boolean } = {}) {
  const sAtStart = site.value
  const tidAtStart = activeTid.value
  // 空串是 CMS 源的「最新更新」分类（id 不带过滤），不能当未选分类直接退出
  if (!sAtStart) {
    if (!silent) loading.value = false
    return
  }
  const filtersAtStart = { ...activeFilters.value }
  const reqKey = homeCategoryCacheKey(sAtStart, tidAtStart, filtersAtStart)
  const seq = ++categorySeq
  // 换分类无缓存时保留旧片墙（压暗 + 轻提示），避免一按胶囊整屏闪成骨架
  const keepOld = !silent && !!opts.keepList && list.value.length > 0
  if (!silent) {
    loading.value = true
    if (!keepOld) {
      list.value = []
      eagerFrom.value = Number.MAX_SAFE_INTEGER
      page.value = 0
    }
    error.value = ''
  }
  const acc: VodItem[] = []
  let pg = 0
  let pc = pagecount.value
  let lastMsg = ''
  const target = firstRows.value * cols.value
  try {
    while (acc.length < target && (pc === 0 || pg < pc)) {
      const next = pg + 1
      const r = await fetchCategory(sAtStart, tidAtStart, next, filtersAtStart)
      if (seq !== categorySeq || site.value !== sAtStart || activeTid.value !== tidAtStart) return
      contentOffline.value = false
      if (r && (r as { code?: number }).code !== undefined && Number((r as { code?: number }).code) < 0) {
        lastMsg = String(r.msg || 'B 站接口调用失败')
        break
      }
      if (r && r.msg) lastMsg = String(r.msg)
      const got = r.list || []
      acc.push(...filterBiliDisliked(got))
      pg = Number(r.page || next)
      pc = Number(r.pagecount || 0)
      if (!got.length) break
      if (pg >= 20) break
    }
    if (seq !== categorySeq || site.value !== sAtStart || activeTid.value !== tidAtStart) return
    if (!acc.length) {
      // 需要登录（历史/动态/稍后再看）或接口明确报错：直接展示原因，不做无意义重试
      if (lastMsg) {
        if (!silent && keepOld && listCategoryKey !== reqKey) {
          list.value = []
          listCategoryKey = ''
        }
        if (!silent) error.value = lastMsg
        return
      }
      /*
       * 冷启动竞态第二轮：/home 在端内网关就绪后立刻返回了分类，
       * 但 Node 源服务（drpy）还要约 1 秒才监听，/category 此时返回
       * HTTP 200 + 空列表（不是 reject，catch 里的退避接不到），
       * 直接落成"该分类暂无数据"。首屏短暂退避重拉，保持骨架，
       * 等源服务就绪后一次铺满。
       */
      if (!silent && retry < 3) {
        await sleep(retry === 0 ? 500 : retry === 1 ? 800 : 1200)
        if (seq !== categorySeq) return
        return loadHome(retry + 1, silent)
      }
      if (!silent && keepOld && listCategoryKey !== reqKey) {
        list.value = []
        listCategoryKey = ''
      }
      if (!silent) error.value = '该分类暂无数据'
      return
    }
    list.value = acc
    page.value = pg
    pagecount.value = pc
    error.value = ''
    listCategoryKey = reqKey
    saveHomeSnap()
    scheduleAdjacentCategoryPrefetch()
  } catch (e: any) {
    if (seq !== categorySeq) return
    // 源站返回空体/500 不是"My 设备离线"；否则源站抖一下整页会变成离线卡
    contentOffline.value = isNetworkFailure(e)
    if (!silent) {
      if (keepOld && listCategoryKey !== reqKey) {
        list.value = []
        listCategoryKey = ''
      }
      error.value = networkErrorText(e, '刷新')
    }
  } finally {
    if (seq === categorySeq && !silent) loading.value = false
  }
}

async function loadCategory(p: number) {
  if (!site.value) return
  if (p === 1) return fillFirstScreen()
  if (loadingMore.value || loading.value || !hasMore.value) return
  const sAtStart = site.value
  const tidAtStart = activeTid.value
  const keyAtStart = homeCategoryCacheKey(sAtStart, tidAtStart, activeFilters.value)
  loadingMore.value = true
  try {
    const r = await fetchCategory(sAtStart, tidAtStart, p, activeFilters.value)
    // 翻页期间切了站点/分类：旧页不能追加到新列表
    if (site.value !== sAtStart || activeTid.value !== tidAtStart || listCategoryKey !== keyAtStart) return
    if (r && (r as { code?: number }).code !== undefined && Number((r as { code?: number }).code) < 0) {
      error.value = String(r.msg || 'B 站接口调用失败')
      return
    }
    const got = filterBiliDisliked(r.list || [])
    // 去重：部分源翻页会重复返回上一页内容
    const seen = new Set(list.value.map((x) => x.vod_id))
    const fresh = got.filter((x) => !seen.has(x.vod_id))
    if (fresh.length) {
      const start = list.value.length
      eagerFrom.value = Math.min(eagerFrom.value, start)
      list.value = [...list.value, ...fresh]
    }
    page.value = Number(r.page || p)
    pagecount.value = Number(r.pagecount || 0)
    error.value = r.msg ? String(r.msg) : ''
    // 翻过的页也要记进缓存：返回首页时用户看到的是同一屏，不是回到第一页
    saveHomeSnap()
  } catch (e: any) {
    if (site.value === sAtStart && activeTid.value === tidAtStart) {
      error.value = networkErrorText(e, '重试')
    }
  } finally {
    loadingMore.value = false
    // 内容不足一屏时继续补，否则用户看不到滚动条也就触发不了下次加载
    await nextTick()
    if (needsMoreFill()) loadMore()
  }
}

function needsMoreFill() {
  return document.documentElement.scrollHeight <= window.innerHeight + preloadDistance()
}

/**
 * 收藏胶囊的筛选组：登录后动态拉取收藏夹列表，作为横向筛选胶囊展示。
 * 未登录时后端会在分类接口返回登录提示，这里不额外弹错。
 */
async function ensureFavFilters(): Promise<void> {
  if (!isBiliSite.value || activeTid.value !== 'favorite') return
  if (allFilters.value.favorite?.length) return
  try {
    const r = await fetchBiliFavFolders(site.value)
    if (!r.loggedIn || !Array.isArray(r.list) || !r.list.length) return
    if (!isBiliSite.value || !site.value || activeTid.value !== 'favorite') return
    allFilters.value = {
      ...allFilters.value,
      favorite: [{
        key: 'media_id',
        name: '收藏夹',
        value: r.list.map((f) => ({ n: `${f.title} (${f.count})`, v: f.id })),
      }],
    }
    // 收藏夹筛选是异步补的：马上写回快照，否则刚存的列表快照里没有它，返回后又会消失
    saveHomeSnap()
  } catch {
    /* 收藏夹拉取失败不阻断收藏内容展示（后端会默认第一个收藏夹） */
  }
}

function onBiliAccountChanged(): void {
  if (allFilters.value.favorite) {
    const next = { ...allFilters.value }
    delete next.favorite
    allFilters.value = next
    saveHomeSnap()
  }
  void loadHome(0, true)
}

/** B 站推荐流「换一换」：带 _fresh 触发服务端换一批推荐 */
const biliRefreshBusy = ref(false)
const showBiliRecommendBar = computed(
  () => isBiliSite.value && activeTid.value === 'recommend' && !loading.value && !error.value,
)
async function refreshBiliRecommend(): Promise<void> {
  if (biliRefreshBusy.value || loading.value || loadingMore.value || !site.value) return
  biliRefreshBusy.value = true
  biliListErr.value = ''
  try {
    const r = await fetchCategory(site.value, 'recommend', 1, { ...activeFilters.value, _fresh: String(Date.now()) })
    const fresh = filterBiliDisliked(r.list || [])
    if (fresh.length) {
      list.value = fresh
      page.value = 1
      pagecount.value = r.pagecount || 1
      eagerFrom.value = 0
      error.value = ''
      saveHomeSnap()
      window.scrollTo({ top: 0, behavior: 'smooth' })
    }
  } catch (e) {
    biliListErr.value = e instanceof Error ? e.message : String(e)
  } finally {
    biliRefreshBusy.value = false
  }
}

// ---------------------------------------------------------------- B 站历史 / 稍后再看管理
const isBiliManageList = computed(
  () => isBiliSite.value && (activeTid.value === 'history' || activeTid.value === 'later'),
)
const biliManageLabel = computed(() => (activeTid.value === 'history' ? '历史记录' : '稍后再看'))
const biliListBusy = ref('')
const biliListMsg = ref('')
const biliListErr = ref('')
const biliClearConfirm = ref<'' | 'history' | 'later'>('')
/** 多选与筛选状态（仅 B 站历史/稍后再看启用） */
const biliSelectMode = ref(false)
const biliSelected = ref<string[]>([])
const biliUpFilter = ref('')
const biliTimeRange = ref<'all' | 'today' | '7d' | '30d' | 'older'>('all')
const BILI_TIME_RANGES: Array<{ v: 'all' | 'today' | '7d' | '30d' | 'older'; n: string }> = [
  { v: 'all', n: '全部时间' },
  { v: 'today', n: '今天' },
  { v: '7d', n: '近7天' },
  { v: '30d', n: '近30天' },
  { v: 'older', n: '更早' },
]
const biliUpOptions = computed(() => {
  const seen = new Set<string>()
  const out: string[] = []
  for (const it of list.value) {
    const name = String(it.vod_actor || '').trim()
    if (name && !seen.has(name)) {
      seen.add(name)
      out.push(name)
    }
  }
  return out
})
const biliFilterActive = computed(() => !!biliUpFilter.value || biliTimeRange.value !== 'all')
const biliDisplayList = computed(() => {
  if (!isBiliManageList.value || !biliFilterActive.value) return list.value
  const nowSec = Math.floor(Date.now() / 1000)
  return list.value.filter((it) => {
    if (biliUpFilter.value && String(it.vod_actor || '').trim() !== biliUpFilter.value) return false
    const range = biliTimeRange.value
    if (range === 'all') return true
    const ts = Number(it.bili_view_at || it.bili_add_at || 0)
    if (!ts) return false
    const days = (nowSec - ts) / 86400
    if (range === 'today') {
      const d = new Date(ts * 1000)
      const n = new Date()
      return d.getFullYear() === n.getFullYear() && d.getMonth() === n.getMonth() && d.getDate() === n.getDate()
    }
    if (range === '7d') return days <= 7
    if (range === '30d') return days <= 30
    return days > 30
  })
})
function resetBiliManageUi(): void {
  biliSelectMode.value = false
  biliSelected.value = []
  biliUpFilter.value = ''
  biliTimeRange.value = 'all'
  biliClearConfirm.value = ''
}
function toggleBiliSelectMode(): void {
  biliSelectMode.value = !biliSelectMode.value
  if (!biliSelectMode.value) biliSelected.value = []
  clearBiliListNotice()
}
function toggleBiliSelect(item: VodItem): void {
  const id = String(item.vod_id || '')
  if (!id) return
  const i = biliSelected.value.indexOf(id)
  if (i >= 0) biliSelected.value = biliSelected.value.filter((x) => x !== id)
  else biliSelected.value = [...biliSelected.value, id]
  clearBiliListNotice()
}
function isBiliSelected(item: VodItem): boolean {
  return biliSelected.value.includes(String(item.vod_id || ''))
}
function toggleBiliSelectAll(): void {
  const ids = biliDisplayList.value.map((x) => String(x.vod_id || '')).filter(Boolean)
  if (ids.every((id) => biliSelected.value.includes(id))) {
    biliSelected.value = biliSelected.value.filter((id) => !ids.includes(id))
  } else {
    biliSelected.value = Array.from(new Set([...biliSelected.value, ...ids]))
  }
}
const biliAllSelected = computed(() => {
  const ids = biliDisplayList.value.map((x) => String(x.vod_id || '')).filter(Boolean)
  return ids.length > 0 && ids.every((id) => biliSelected.value.includes(id))
})
function onPosterOpen(item: VodItem): void {
  if (isBiliManageList.value && biliSelectMode.value) {
    toggleBiliSelect(item)
    return
  }
  remember(item)
}
async function removeSelectedBiliItems(): Promise<void> {
  if (biliListBusy.value || !biliSelected.value.length) return
  clearBiliListNotice()
  const tid = activeTid.value
  const idSet = new Set(biliSelected.value)
  const items = list.value.filter((x) => idSet.has(String(x.vod_id || '')))
  let okCount = 0
  let failMsg = ''
  biliListBusy.value = '__batch__'
  for (const item of items) {
    try {
      if (tid === 'history') {
        await deleteBiliHistoryItem(site.value, {
          kid: String(item.bili_kid || ''),
          aid: String(item.bili_aid || ''),
          bvid: String(item.vod_id || ''),
        })
      } else {
        await deleteBiliLaterItem(site.value, {
          aid: String(item.bili_aid || ''),
          bvid: String(item.vod_id || ''),
        })
      }
      okCount++
      const removedId = String(item.vod_id || '')
      idSet.delete(removedId)
      list.value = list.value.filter((x) => x.vod_id !== item.vod_id)
      biliSelected.value = biliSelected.value.filter((x) => x !== removedId)
    } catch (e) {
      failMsg = e instanceof Error ? e.message : String(e)
      break
    }
  }
  biliListBusy.value = ''
  if (failMsg) biliListErr.value = `已移除 ${okCount} 条，失败：${failMsg}`
  else {
    biliListMsg.value = `已批量移除 ${okCount} 条`
    biliSelectMode.value = false
    biliSelected.value = []
  }
  saveHomeSnap()
}
function clearBiliListNotice(): void {
  biliListMsg.value = ''
  biliListErr.value = ''
}
async function removeBiliListItem(item: VodItem): Promise<void> {
  if (biliListBusy.value) return
  clearBiliListNotice()
  const tid = activeTid.value
  biliListBusy.value = String(item.vod_id || '')
  try {
    if (tid === 'history') {
      await deleteBiliHistoryItem(site.value, {
        kid: String(item.bili_kid || ''),
        aid: String(item.bili_aid || ''),
        bvid: String(item.vod_id || ''),
      })
    } else {
      await deleteBiliLaterItem(site.value, {
        aid: String(item.bili_aid || ''),
        bvid: String(item.vod_id || ''),
      })
    }
    list.value = list.value.filter((x) => x.vod_id !== item.vod_id)
    biliSelected.value = biliSelected.value.filter((x) => x !== String(item.vod_id || ''))
    biliListMsg.value = `已从${tid === 'history' ? '历史记录' : '稍后再看'}移除`
    saveHomeSnap()
  } catch (e) {
    biliListErr.value = e instanceof Error ? e.message : String(e)
  } finally {
    biliListBusy.value = ''
  }
}
function askClearBiliList(): void {
  if (biliListBusy.value) return
  clearBiliListNotice()
  biliClearConfirm.value = activeTid.value === 'history' ? 'history' : 'later'
  void nextTick(() => {
    const el = document.querySelector<HTMLElement>('[data-bili-clear-cancel]')
    if (!el) return
    const w = window as unknown as { __meowTvFocus?: (t: Element, pin?: boolean) => boolean }
    if (typeof w.__meowTvFocus === 'function') w.__meowTvFocus(el, true)
    else el.focus()
  })
}
function cancelBiliClear(): void {
  biliClearConfirm.value = ''
}
async function confirmBiliClear(): Promise<void> {
  const tid = biliClearConfirm.value || activeTid.value
  if (biliListBusy.value) return
  biliListBusy.value = '__clear__'
  clearBiliListNotice()
  try {
    if (tid === 'history') await clearBiliHistory(site.value)
    else await clearBiliLater(site.value)
    list.value = []
    page.value = 1
    pagecount.value = 0
    biliClearConfirm.value = ''
    biliListMsg.value = `已清空${tid === 'history' ? '历史记录' : '稍后再看'}`
    saveHomeSnap()
  } catch (e) {
    biliListErr.value = e instanceof Error ? e.message : String(e)
    biliClearConfirm.value = ''
  } finally {
    biliListBusy.value = ''
  }
}
function onBiliListEscape(e: KeyboardEvent): void {
  if (e.key !== 'Escape') return
  if (filterMoreOpen.value) {
    e.preventDefault()
    e.stopPropagation()
    closeFilterMore()
    return
  }
  if (!biliClearConfirm.value) return
  e.preventDefault()
  e.stopPropagation()
  cancelBiliClear()
}
onMounted(() => document.addEventListener('keydown', onBiliListEscape, true))
onBeforeUnmount(() => document.removeEventListener('keydown', onBiliListEscape, true))
watch(activeTid, () => {
  filterMoreOpen.value = false
  filterDraft.value = {}
  resetBiliManageUi()
  clearBiliListNotice()
})

function switchClass(tid: string) {
  if (isBiliAccount(tid)) {
    // 只有 bili: 源才有这个伪胶囊；其它源即使误传也直接忽略
    if (isBiliSite.value) biliAccountOpen.value = true
    return
  }
  if (isBiliMessage(tid)) {
    if (isBiliSite.value) biliMessageOpen.value = true
    return
  }
  if (tid === activeTid.value) return
  activeTid.value = tid
  // 换分类：旧筛选键可能不适用，清空重来
  activeFilters.value = {}
  // 记住这个分类：详情返回 / 冷启动都回到用户看的那一档
  saveTid(site.value, tid)
  error.value = ''
  cancelCategoryPrefetch()
  categorySeq++
  window.scrollTo({ top: 0 })
  void ensureFavFilters()
  // 已看过的分类先直接铺列表（过期再后台静默刷新）；没缓存则保留旧片墙压暗加载
  const hit = restoreCategorySnap(site.value, tid, {})
  if (hit === 'fresh') {
    loading.value = false
    // 预取命中也要刷新站点快照的 tid/list，否则返回首页会退回上一颗胶囊
    saveHomeSnap()
    scheduleAdjacentCategoryPrefetch()
  } else if (hit === 'stale') {
    loading.value = false
    saveHomeSnap()
    void fillFirstScreen(true)
  } else {
    // 历史/稍后再看带管理工具条，不复用上一分类的片墙，避免管理条压在旧海报上
    void fillFirstScreen(false, 0, { keepList: !isBiliManageList.value })
  }
  // 旧快照没有 allFilters 且上次静默 /home 失败时，切分类顺手补一次筛选定义
  void refreshFiltersIfNeeded(tid)
  // 左右滑切换时新分类胶囊不一定在可视区，和焦点/转屏一样把它居中
  void nextTick(() => {
    const el = chipsEl.value?.querySelector<HTMLElement>('[data-chip-active="1"]')
    if (el) centerChip(el)
  })
}

/** 页面级左右滑（竖屏）：右滑上一分类、左滑下一分类，到头不绕回。 */
const rootEl = ref<HTMLElement | null>(null)
function stepClass(delta: number) {
  const nav = classes.value.filter((c) => !isBiliPseudo(c.type_id))
  const i = nav.findIndex((c) => c.type_id === activeTid.value)
  const j = i + delta
  if (i < 0 || j < 0 || j >= classes.value.length || j >= nav.length) return
  switchClass(nav[j].type_id)
}
/*
 * 与「我的」页签同一口径：手势切分类只在竖屏启用（横屏是看片/遥控场景，
 * 且分类胶囊本身可横滚）。加载中禁用，避免连滑多次把请求叠起来。
 * 手势起点落在胶囊横滚条里时 useSwipeTabs 会自己跳过（见 inHScroll），
 * 拖胶囊仍然是滚胶囊，不会顺带切分类。
 */
useSwipeTabs(rootEl, {
  enabled: () => !isLandscapeViewport() && classes.value.length > 1 && !loading.value,
  onPrev: () => stepClass(-1),
  onNext: () => stepClass(1),
})

/** 分类筛选（B 站 分区/番剧/影视 等）：切换后重拉第一页；默认高亮每组第一项。 */
function filterActive(
  values: Record<string, string>,
  g: FilterGroup,
  idx: number,
  v: string,
): boolean {
  const cur = values[g.key]
  return cur === undefined ? idx === 0 : cur === v
}
function inlineFilterOptions(g: FilterGroup): FilterGroup['value'] {
  if (g.value.length <= FILTER_INLINE_OPTIONS) return g.value
  const shown = g.value.slice(0, FILTER_INLINE_OPTIONS)
  // 已选项若排在后面要带出来，否则收起时看不到当前选了什么
  const cur = activeFilters.value[g.key]
  if (cur !== undefined) {
    const hit = g.value.find((o) => o.v === cur)
    if (hit && !shown.some((o) => o.v === hit.v)) shown.push(hit)
  }
  return shown
}
function sameFilterValues(a: Record<string, string>, b: Record<string, string>): boolean {
  const ak = Object.keys(a)
  const bk = Object.keys(b)
  if (ak.length !== bk.length) return false
  return ak.every((k) => a[k] === b[k])
}
function commitFilters(next: Record<string, string>): void {
  activeFilters.value = next
  if (!site.value) return
  window.scrollTo({ top: 0 })
  cancelCategoryPrefetch()
  categorySeq++
  void (async () => {
    const hit = restoreCategorySnap(site.value, activeTid.value, next)
    if (hit === 'fresh') {
      loading.value = false
      saveHomeSnap()
    } else if (hit === 'stale') {
      loading.value = false
      saveHomeSnap()
      await fillFirstScreen(true)
    } else {
      await fillFirstScreen(false, 0, { keepList: true })
    }
    await nextTick()
    // 拉取失败/空结果时不要续拉：否则源站抖一下会立刻重复打第二遍
    if (!error.value && list.value.length && needsMoreFill()) loadMore()
  })()
}
function pickFilter(key: string, value: string): void {
  const next = { ...activeFilters.value }
  if (!value || next[key] === value) delete next[key]
  else next[key] = value
  commitFilters(next)
}
function openFilterMore(): void {
  filterDraft.value = { ...activeFilters.value }
  filterMoreOpen.value = true
  void nextTick(() => {
    const el = document.querySelector<HTMLElement>('[data-filter-more] [data-tv-first]')
    if (!el) return
    const w = window as unknown as { __meowTvFocus?: (t: Element, pin?: boolean) => boolean }
    if (typeof w.__meowTvFocus === 'function') w.__meowTvFocus(el, true)
    else el.focus()
  })
}
function closeFilterMore(): void {
  filterMoreOpen.value = false
}
function toggleDraftFilter(key: string, value: string): void {
  const next = { ...filterDraft.value }
  if (!value || next[key] === value) delete next[key]
  else next[key] = value
  filterDraft.value = next
}
function resetFilterDraft(): void {
  filterDraft.value = {}
}
function applyFilterDraft(): void {
  const next = { ...filterDraft.value }
  filterMoreOpen.value = false
  if (sameFilterValues(next, activeFilters.value)) return
  commitFilters(next)
}

/** 横向筛选胶囊行（分类胶囊下方）：TV 方向键聚焦时把当前项滚到该行可视区中间 */
function centerFilterChip(el: HTMLElement | null, behavior: ScrollBehavior = 'smooth'): void {
  if (!el) return
  const box = el.closest('.filter-chips-scroll') as HTMLElement | null
  if (!box) return
  const er = el.getBoundingClientRect()
  const br = box.getBoundingClientRect()
  const target = box.scrollLeft + (er.left - br.left) - (br.width - er.width) / 2
  box.scrollTo({ left: Math.max(0, target), behavior })
}
function onFilterFocus(e: FocusEvent): void {
  centerFilterChip(e.target as HTMLElement | null)
}
function openBiliAccountFromEmpty(): void {
  if (isBiliSite.value) biliAccountOpen.value = true
}
function openBiliAccountFromMessage(): void {
  biliMessageOpen.value = false
  if (isBiliSite.value) biliAccountOpen.value = true
}

// ---------------------------------------------------------------- 分类胶囊跟随

/** 分类胶囊横条：TV 聚焦到右侧胶囊时把它滚进可视区并居中 */
const chipsEl = ref<HTMLElement | null>(null)

/**
 * 胶囊条的横向渐隐（2026-11-18）。
 *
 * 只虚"真的有内容"的那一侧：滚到最左不虚左边、滚到最右不虚右边。
 * 用 data-fade + CSS mask 而不是叠渐变 div —— 胶囊本身是手机端的
 * sticky 玻璃横带，外层套 wrapper 会把 sticky 的边界缩到 wrapper 高度。
 * 手机端在 CSS 里直接关掉（贴顶横带虚边会切断蒙层）。
 */
const chipsFade = ref({ left: false, right: false })

const chipsFadeAttr = computed(() => {
  const { left, right } = chipsFade.value
  if (left && right) return 'both'
  if (left) return 'left'
  if (right) return 'right'
  return undefined
})

function updateChipsFade(): void {
  const el = chipsEl.value
  if (!el) return
  const max = el.scrollWidth - el.clientWidth
  const next = { left: el.scrollLeft > 2, right: max > 2 && el.scrollLeft < max - 2 }
  if (next.left !== chipsFade.value.left || next.right !== chipsFade.value.right) {
    chipsFade.value = next
  }
}

// 分类换站后数量会变；等 DOM 更新完再量一次
watch(classes, () => void nextTick(updateChipsFade))

/**
 * 转屏/窗口尺寸变化：重新量渐隐，并把当前分类胶囊拉回可视区。
 *
 * <p>2026-11-26 用户报「横屏时显示、切竖屏就不显示，切页面再回来又正常」：
 * 横屏时胶囊条可能被横向滚到过右侧，转竖屏后容器变窄，scrollLeft 还停在
 * 旧值 → 可视区落在整行右侧的空白/末端，看起来像"胶囊没了"。这里在 resize
 * 后把激活项重新居中；元素不在（还没渲染）就等下一帧。
 */
function onChipsResize() {
  updateChipsFade()
  void nextTick(() => {
    const box = chipsEl.value
    if (!box) return
    const active = box.querySelector<HTMLElement>('[data-chip-active="1"]')
    if (active) centerChip(active, 'auto')
  })
}

onMounted(() => {
  window.addEventListener('resize', onChipsResize)
  void nextTick(updateChipsFade)
})
onBeforeUnmount(() => window.removeEventListener('resize', onChipsResize))

/**
 * 聚焦的胶囊居中（2026-11-06 用户报：右键后靠右的胶囊聚焦会出界）。
 *
 * <p>★ 两条触发路径，缺一不可：
 * <ol>
 *   <li>鼠标/键盘 focusin —— 浏览器原生焦点；</li>
 *   <li>tv-nav 的 `meow:tv-focus` —— 遥控器移焦是**只加 class 不调 focus()**
 *       （焦点框是 box-shadow，不抢 DOM 焦点），所以 focusin 根本不会触发。
 *       2026-11-10 用户报「欧美剧胶囊右键聚焦出界、看不见所选」就是这条：
 *       胶囊 index 一直往右走，元素坐标跑到视口外，行却不滚。</li>
 * </ol>
 *
 * <p>和设置页分区胶囊（SettingsView 的 chipsEl watch）同一个手法：
 * scrollLeft 把目标项居中，**不用 scrollIntoView** —— 部分内核会连带
 * 滚竖向容器把页面拽回去（docs/27 §5.9）。
 */
function centerChip(el: HTMLElement | null, behavior: ScrollBehavior = 'smooth') {
  const box = chipsEl.value
  if (!box || !box.clientWidth || !el) return
  const target = el.offsetLeft - (box.clientWidth - el.offsetWidth) / 2
  box.scrollTo({ left: Math.max(0, target), behavior })
}

function onChipFocus(e: FocusEvent) {
  centerChip(e.target as HTMLElement | null)
}

/** tv-nav 遥控器移焦：从全局高亮元素里挑出当前分类胶囊 / 左侧筛选胶囊，滚到可视区 */
function onTvFocus() {
  const el = document.querySelector('.cat-chips .meow-tv-focus')
  // 遥控器用 auto：tv-nav 刚做过一次"最小必要横向滚动"，再用 smooth 会
  // 先跳一下再缓动；同一帧内直接居中，画面不会闪。
  if (el instanceof HTMLElement) centerChip(el, 'auto')
  const railEl = document.querySelector('.filter-chips-row .meow-tv-focus')
  if (railEl instanceof HTMLElement) centerFilterChip(railEl, 'auto')
}

function loadMore() {
  if (loadingMore.value || loading.value || !hasMore.value) return
  // 重试前清掉上次的失败文案，否则点了没变化像是按钮坏了
  error.value = ''
  loadCategory(page.value + 1)
}

function onScroll() {
  const remain =
    document.documentElement.scrollHeight - window.scrollY - window.innerHeight
  if (remain < preloadDistance()) loadMore()
}

onMounted(() => {
  window.addEventListener('scroll', onScroll, { passive: true })
  // 遥控器移焦不走 focusin（tv-nav 只加 class），必须单独听它的事件
  window.addEventListener('meow:tv-focus', onTvFocus)
  // 顶栏「…」→「刷新首页」（见 AppHeader）：手机上滚到半截够不到下拉
  window.addEventListener('meow:refresh-home', onRefreshHome)
})
onBeforeUnmount(() => {
  cancelCategoryPrefetch()
  categorySeq++
  window.removeEventListener('scroll', onScroll)
  window.removeEventListener('meow:tv-focus', onTvFocus)
  window.removeEventListener('meow:refresh-home', onRefreshHome)
})

function onRefreshHome() {
  // 有内容就静默刷新（不出骨架、不闪）；空页才走带骨架的正常加载
  void loadHome(0, list.value.length > 0)
}

/** 打开顶栏的站点下拉（错误态「换个站点」用，下拉状态归 AppHeader 管） */
function openSitePicker() {
  window.dispatchEvent(new Event('meow:open-sites'))
}

// ---------------------------------------------------------------- 下拉刷新（手机）
/**
 * 手机下拉刷新（2026-11-12）。
 *
 * <p>为什么要有：首页正常态**没有任何刷新入口** —— 只有错误态那个「刷新」
 * 按钮；底部「首页」重复点又是空导航。内容停在旧状态时只能杀进程。
 *
 * <p>★ 只在页面已经在顶部（scrollY <= 0）时接管：一开始下拉就 preventDefault，
 * 否则 WebView 的过滚动/下拉链会先吃掉手势。
 * ★ 阈值 56px + 0.5 阻尼：太浅容易误触，太深单手拉不到。
 */
const PULL_TRIGGER = 56
const pull = ref(0)
let pullStart = 0
let pullStartX = 0
let pullActive = false

function onPullStart(e: TouchEvent) {
  if (!online.value) return
  if (!window.matchMedia('(max-width: 639px)').matches) return
  if (window.scrollY > 0 || loading.value) return
  pullStart = e.touches[0]?.clientY ?? 0
  pullStartX = e.touches[0]?.clientX ?? 0
  pullActive = pullStart > 0
}

function onPullMove(e: TouchEvent) {
  if (!pullActive) return
  const t = e.touches[0]
  if (!t) return
  const dy = t.clientY - pullStart
  const dx = t.clientX - pullStartX
  /*
   * ★ 起手的 scrollY 判据只对「起手那一刻」有效（2026-12-02）：
   *   顶部起手 → 先上滑把页面滚下去（dy<0 不拦截）→ 再往回拖过起点时，
   *   页面已不在顶部却仍会弹「下拉刷新」并 preventDefault 锁住滚动。
   *   每次 move 都复查，页面一离开顶部就放弃这次手势。
   */
  if (window.scrollY > 0) {
    pull.value = 0
    pullActive = false
    return
  }
  /*
   * ★ 纵向明显优先才接管（2026-12-02）：分类胶囊是横滚容器，
   *   斜着拖（横 40px / 竖抖 15px）会先满足 pull>6，把横滑吞掉。
   *   1.2 与 useSwipeTabs 的方向判据同口径。
   */
  if (dy <= 0 || Math.abs(dy) <= Math.abs(dx) * 1.2) {
    pull.value = 0
    return
  }
  pull.value = Math.min(84, dy * 0.5)
  if (pull.value > 6) e.preventDefault()
}

function onPullEnd() {
  if (!pullActive) return
  pullActive = false
  const go = pull.value >= PULL_TRIGGER
  pull.value = 0
  if (go) void loadHome(0, list.value.length > 0)
}

/** 记住点过的影片，供历史页使用 */
function remember(item: VodItem) {
  pushHistory({
    site: site.value,
    siteName: store.currentSite?.name || site.value,
    vod_id: item.vod_id,
    vod_name: item.vod_name,
    vod_pic: item.vod_pic || '',
    vod_remarks: item.vod_remarks || '',
    at: Date.now(),
  })
}

watch(
  () => store.current,
  (cur, prev) => {
    /*
     * ★ 站点没变就别 reset（2026-11-26：转屏后分类胶囊消失，切页回来又正常）。
     *   store.current 在壳刷新/形态变化时可能给出新对象，但站点是同一个；
     *   无脑 reset 会先把 classes 清空，重新拉取失败/变慢的那几秒整个分类
     *   胶囊行就没了。
     */
    // store.current 是站点 key（string）
    if (prev && cur && cur === prev) return
    // 离线期间不预取：等 meow:backend-online 再拉
    if (!online.value) return
    /*
     * 换站点先作废旧请求与重试，再恢复新站点自己的缓存；restoreHomeSnap 会
     * 把 allFilters 整份替换成新站点快照（旧快照没有就是空），不会把上一源的
     * 筛选条残留到当前源。
     */
    clearSilentRetry()
    silentHomeFailed = false
    lastHomeOkAt = 0
    cancelCategoryPrefetch()
    categorySeq++
    homeSeq++
    homePending = false
    filterRefreshSeq++
    filterRefreshPending = false
    filterMoreOpen.value = false
    filterDraft.value = {}
    loading.value = false
    /*
     * 有会话缓存就先铺上再后台刷新（返回体感，2026-11-30 性能批）。
     * 没有缓存（首次进 / 换站点）才 reset 出骨架。
     */
    const had = restoreHomeSnap()
    if (!had) reset()
    else scheduleAdjacentCategoryPrefetch()
    void loadHome(0, had)
  },
  { immediate: true },
)
</script>

<template>
  <div
    ref="rootEl"
    class="mx-auto max-w-[1600px] px-6 pb-6 pt-4 max-sm:px-3 max-sm:pb-4 max-sm:pt-2"
    @touchstart="onPullStart"
    @touchmove="onPullMove"
    @touchend="onPullEnd"
    @touchcancel="onPullEnd"
  >
    <!-- 下拉刷新指示：手指往下拉时撑开的高度就是进度，过半即"松开刷新" -->
    <div
      v-if="pull > 0"
      class="flex items-start justify-center overflow-hidden text-[11px] text-ink-3"
      :style="{ height: pull + 'px' }"
    >
      {{ pull >= PULL_TRIGGER ? '松开刷新首页' : '下拉刷新' }}
    </div>
    <!--
      离线：首页整块让位给 App 层的 BackendOfflineCard（唯一错误出口）。
      只在这层保持骨架，避免冷启动 site 还没就绪时一片空白。
    -->
    <template v-if="!online">
      <div v-if="starting" class="poster-grid" :style="colsStyle(cols)">
        <div v-for="i in firstRows * cols" :key="i">
          <div class="skeleton aspect-[2/3] rounded-lg" />
          <div class="skeleton mt-2 h-3.5 w-4/5 rounded" />
          <div class="skeleton mt-1.5 h-3 w-1/2 rounded" />
        </div>
      </div>
    </template>

    <template v-else>
      <div v-if="recentKtv" class="music-recent-ktv mb-3 flex flex-wrap items-center gap-3 rounded-xl border border-line bg-card px-4 py-3 max-sm:px-3">
        <span class="grid h-9 w-9 place-items-center rounded-xl bg-accent/15 text-accent">♪</span>
        <div class="min-w-0 grow">
          <div class="truncate text-sm font-semibold text-ink">进行中的 KTV 房间 · {{ recentKtv.roomName }}</div>
          <div class="mt-0.5 text-xs text-ink-3">房间码 {{ recentKtv.code || '—' }} · {{ recentKtv.base }}</div>
        </div>
        <button type="button" class="rounded-lg bg-accent px-3.5 py-2 text-sm font-semibold text-on-accent" @click="openRecentKtv()">
          进入点歌台
        </button>
        <button type="button" class="rounded-lg border border-line px-2.5 py-2 text-xs text-ink-3" title="移除快捷入口" @click="dismissRecentKtv()">
          ×
        </button>
      </div>
      <!-- 后端通但没有任何站点：去导入源，不要显示成"后端挂了" -->
      <EmptyState
        v-if="noSites"
        icon="📚"
        title="还没有可用站点"
        hint="导入源包或添加站点后，这里才会出现内容"
      >
        <button
          class="rounded-md bg-accent px-4 py-2.5 text-sm font-medium text-on-accent hover:bg-accent-dim"
          @click="goSettingsSources"
        >
          去设置页导入源
        </button>
        <button
          class="rounded-md bg-card px-4 py-2.5 text-sm text-ink-2 hover:bg-card-hover"
          @click="router.push({ name: 'settings', query: { help: '1' } })"
        >
          先看使用指南
        </button>
      </EmptyState>

      <!-- 后端活着但站点表拉不到：可重试，不要显示成"还没配置源" -->
      <EmptyState
        v-else-if="degraded && !list?.length"
        icon="📭"
        :title="store.error || '站点表读取失败'"
        hint="后端已连接，稍后重试通常能恢复"
      >
        <button class="rounded-md bg-card px-4 py-2.5 text-sm hover:bg-card-hover" @click="store.boot()">
          重试
        </button>
      </EmptyState>

      <template v-else>
    <!-- 沉浸式竖屏刷剧入口（仅手机/平板/桌面；TV 大屏不显示） -->
    <div v-if="canShortFeed" class="mb-2 flex justify-end">
      <button
        type="button"
        class="flex items-center gap-1 rounded-full border border-accent/35 bg-accent/10 px-3 py-1 text-xs font-medium text-accent transition hover:bg-accent/20"
        title="竖屏沉浸刷短剧：上下滑切作品，播放中上滑下一集 / 下滑上一集"
        @click="router.push({ name: 'shortPlay', params: { site } })"
      >
        <svg class="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <path d="m7 15 5 5 5-5M7 9l5-5 5 5" />
        </svg>
        沉浸刷剧
      </button>
    </div>

    <!-- 第一行：源站返回的分类 -->
    <!--
      手机：分类胶囊吸顶（2026-11-05 用户要求，和设置页的分区胶囊同一套）。

      ★ 只给 <640：TV 上 tv-nav 把**任何 position:sticky 祖先**当"钉住层"，
        左右键会进不去内容区（见 SearchView 的 tv-unstick 注释）——
        电视必须保持 static。PC 也不吸（桌面高度富裕，吸顶反而多一条横带）。
      ★ 吸顶时底色用 --color-header-veil + 背景模糊（并补 180% 饱和），与顶栏
        **同一层纱、同一档模糊**（2026-12-02 用户截图：0.82 vs 0.76 的差在
        海报上显出一道分界线，两条带子看起来是分开的）。现在贴上去就是一块面板，
        顶栏自己的 border-b 在手机上也已摘掉（见 AppHeader）。
        `-my-3` 是给横向滚动条留白的负边距，吸顶后要归零，否则 top 会差 12px。
    -->
    <div
      v-if="classes.length"
      ref="chipsEl"
      :data-fade="chipsFadeAttr"
      class="cat-chips no-scrollbar -mx-6 mb-3 flex gap-1.5 overflow-x-auto overflow-y-hidden px-6 py-3 -my-3 max-sm:sticky max-sm:top-[var(--header-h)] max-sm:z-20 max-sm:-mx-3 max-sm:my-0 max-sm:mb-2 max-sm:border-b max-sm:border-line/60 max-sm:bg-[var(--color-header-veil)] max-sm:px-3 max-sm:py-2 max-sm:backdrop-blur-xl max-sm:backdrop-saturate-[180%]"
      @focusin="onChipFocus"
      @scroll="updateChipsFade"
      @wheel="onChipsWheel"
    >
      <button
        v-for="c in classes"
        :key="c.type_id"
        :data-chip-active="c.type_id === activeTid ? '1' : undefined"
        class="shrink-0 rounded-full px-4 py-1.5 text-sm transition"
        :class="
          c.type_id === activeTid
            ? 'bg-accent font-medium text-on-accent'
            : 'bg-card text-ink hover:bg-card-hover'
        "
        @click="switchClass(c.type_id)"
      >
        {{ c.type_name }}
      </button>
    </div>
    <!-- 筛选胶囊：默认最多 2 行、每行最多 8 项，超出走「更多筛选」弹框；每行独立横滑（方案 1） -->
    <div
      v-if="filterGroups.length"
      class="-mx-6 mb-3 flex flex-col gap-1.5 px-6 max-sm:-mx-3 max-sm:mb-2 max-sm:px-3"
      @focusin="onFilterFocus"
    >
      <div
        v-for="g in visibleFilterGroups"
        :key="g.key"
        class="filter-chips-row flex min-w-0 items-center gap-1.5"
      >
        <span class="shrink-0 text-[11px] text-ink-3">{{ g.name }}</span>
        <div class="filter-chips-scroll no-scrollbar flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto">
          <button
            v-for="(opt, oi) in inlineFilterOptions(g)"
            :key="opt.v"
            type="button"
            :aria-pressed="filterActive(activeFilters, g, oi, opt.v)"
            class="shrink-0 rounded-full border px-2.5 py-1 text-xs transition"
            :class="
              filterActive(activeFilters, g, oi, opt.v)
                ? 'border-accent/50 bg-accent/15 font-medium text-accent'
                : 'border-line bg-card text-ink-2 hover:border-accent/30 hover:bg-card-hover hover:text-ink'
            "
            @click="pickFilter(g.key, opt.v)"
          >
            {{ opt.n }}
          </button>
          <button
            v-if="g.value.length > FILTER_INLINE_OPTIONS"
            type="button"
            class="shrink-0 rounded-full border border-dashed border-line bg-card px-2.5 py-1 text-xs text-ink-3 transition hover:border-accent/40 hover:text-accent"
            @click="openFilterMore"
          >
            更多
          </button>
        </div>
      </div>
      <div v-if="hiddenFilterGroupCount > 0" class="flex items-center">
        <button
          type="button"
          class="rounded-full border border-accent/40 bg-accent/10 px-3 py-1 text-xs font-medium text-accent transition hover:bg-accent/20"
          @click="openFilterMore"
        >
          更多筛选<template v-if="activeFilterCount"> · 已选 {{ activeFilterCount }}</template>
        </button>
      </div>
    </div>
    <!-- B 站推荐流：换一换（带 _fresh 刷新推荐） -->
    <div
      v-if="showBiliRecommendBar"
      class="mb-3 flex items-center justify-between gap-2 rounded-lg border border-line bg-card/70 px-3 py-2 text-xs"
    >
      <span class="min-w-0 flex-1" :class="biliListErr ? 'text-rose-400' : 'text-ink-3'">
        {{ biliListErr ? `换一批失败：${biliListErr}` : '根据你的兴趣推荐 · 可换一批' }}
      </span>
      <button
        type="button"
        class="shrink-0 rounded-md border border-line bg-field px-2.5 py-1 text-[11px] text-ink-2 transition hover:border-accent/50 hover:text-accent disabled:opacity-50"
        :disabled="biliRefreshBusy"
        @click="refreshBiliRecommend"
      >
        {{ biliRefreshBusy ? '换一批中…' : '换一换' }}
      </button>
    </div>
    <!-- B 站历史/稍后再看管理：逐条移除在卡片右上角；支持多选、按 UP/时间筛选 -->
    <div
      v-if="isBiliManageList && !loading && !error && !showOfflineCard"
      class="mb-3 space-y-2 rounded-lg border border-line bg-card/70 px-3 py-2 text-xs"
    >
      <div class="flex flex-wrap items-center gap-2">
        <span v-if="biliListErr" class="min-w-0 flex-1 leading-snug text-rose-400">{{ biliListErr }}</span>
        <span v-else-if="biliListMsg" class="min-w-0 flex-1 leading-snug text-accent">{{ biliListMsg }}</span>
        <span v-else class="min-w-0 flex-1 text-ink-3">
          {{
            !list.length
              ? `暂无${biliManageLabel}`
              : biliFilterActive
                ? `${biliManageLabel} · 筛选后 ${biliDisplayList.length} / ${list.length} 条`
                : `${biliManageLabel} · 共 ${list.length} 条`
          }}
        </span>
        <template v-if="list.length && !biliSelectMode">
          <button
            type="button"
            class="shrink-0 rounded-md border border-line bg-field px-2.5 py-1 text-[11px] text-ink-2 transition hover:border-accent/50 hover:text-accent disabled:opacity-50"
            :disabled="!!biliListBusy"
            @click="toggleBiliSelectMode"
          >
            多选
          </button>
          <button
            type="button"
            class="shrink-0 rounded-md border border-line bg-field px-2.5 py-1 text-[11px] text-ink-2 transition hover:border-hot/50 hover:text-hot disabled:opacity-50"
            :disabled="!!biliListBusy"
            @click="askClearBiliList"
          >
            清空{{ activeTid === 'history' ? '历史记录' : '稍后再看' }}
          </button>
        </template>
        <template v-else-if="list.length && biliSelectMode">
          <button
            type="button"
            class="shrink-0 rounded-md border border-line bg-field px-2.5 py-1 text-[11px] text-ink-2 transition hover:border-accent/50 hover:text-accent"
            @click="toggleBiliSelectAll"
          >
            {{ biliAllSelected ? '取消全选' : '全选' }}
          </button>
          <button
            type="button"
            class="shrink-0 rounded-md border border-hot/40 bg-hot/10 px-2.5 py-1 text-[11px] font-medium text-hot transition hover:bg-hot/20 disabled:opacity-50"
            :disabled="!biliSelected.length || !!biliListBusy"
            @click="removeSelectedBiliItems"
          >
            {{ biliListBusy === '__batch__' ? '删除中…' : `删除所选（${biliSelected.length}）` }}
          </button>
          <button
            type="button"
            class="shrink-0 rounded-md border border-line bg-field px-2.5 py-1 text-[11px] text-ink-2 transition hover:text-ink"
            @click="toggleBiliSelectMode"
          >
            完成
          </button>
        </template>
      </div>
      <!-- 按 UP / 时间筛选（横向胶囊行，TV 可左右聚焦滚动） -->
      <div v-if="list.length" class="flex flex-wrap items-center gap-x-2 gap-y-1.5 border-t border-line/60 pt-2">
        <div v-if="biliUpOptions.length" class="flex min-w-0 max-w-full items-center gap-1 overflow-x-auto" data-tv-scroll>
          <button
            type="button"
            class="shrink-0 rounded-full border px-2 py-0.5 text-[11px] transition"
            :class="!biliUpFilter ? 'border-accent/50 bg-accent/15 font-medium text-accent' : 'border-line bg-field text-ink-2 hover:text-ink'"
            @click="biliUpFilter = ''"
          >
            全部UP
          </button>
          <button
            v-for="up in biliUpOptions"
            :key="up"
            type="button"
            class="max-w-[9rem] shrink-0 truncate rounded-full border px-2 py-0.5 text-[11px] transition"
            :class="biliUpFilter === up ? 'border-accent/50 bg-accent/15 font-medium text-accent' : 'border-line bg-field text-ink-2 hover:text-ink'"
            :title="up"
            @click="biliUpFilter = biliUpFilter === up ? '' : up"
          >
            {{ up }}
          </button>
        </div>
        <div class="flex shrink-0 items-center gap-1 overflow-x-auto" data-tv-scroll>
          <button
            v-for="r in BILI_TIME_RANGES"
            :key="r.v"
            type="button"
            class="shrink-0 rounded-full border px-2 py-0.5 text-[11px] transition"
            :class="biliTimeRange === r.v ? 'border-accent/50 bg-accent/15 font-medium text-accent' : 'border-line bg-field text-ink-2 hover:text-ink'"
            @click="biliTimeRange = r.v"
          >
            {{ r.n }}
          </button>
        </div>
      </div>
    </div>
    <!-- 加载骨架：有旧片墙时保留旧内容（压暗 + 轻提示），不再整屏闪骨架 -->
    <template v-if="loading && !list.length">
      <div class="poster-grid" :style="colsStyle(cols)">
        <div v-for="i in firstRows * cols" :key="i">
          <div class="skeleton aspect-[2/3] rounded-lg" />
          <div class="skeleton mt-2 h-3.5 w-4/5 rounded" />
          <div class="skeleton mt-1.5 h-3 w-1/2 rounded" />
        </div>
      </div>
    </template>

    <!-- 离线：首页直接给「我的缓存」入口，不让用户停在“该分类暂无数据” -->
    <template v-else-if="(error || showOfflineCard) && !list?.length">
      <EmptyState
        v-if="showOfflineCard"
        icon="📦"
        title="当前处于离线状态"
        hint="已缓存的视频和配套弹幕仍可离线播放"
      >
        <button
          class="rounded-md bg-accent px-4 py-2.5 text-sm font-medium text-on-accent hover:bg-accent-dim"
          data-tv-first
          @click="goLibraryCache"
        >
          查看我的缓存
        </button>
        <button class="rounded-md bg-card px-4 py-2.5 text-sm text-ink-2 hover:bg-card-hover" @click="retryHome">
          重新连接
        </button>
      </EmptyState>
      <EmptyState
        v-else
        icon="📭"
        :title="runtimeGuide ? runtimeGuide.title : error"
        :hint="emptyStateHint()"
      >
        <button
          v-if="runtimeGuide?.actionLabel && runtimeGuide.section"
          class="rounded-md bg-accent px-4 py-2.5 text-sm font-medium text-on-accent hover:bg-accent-dim"
          data-tv-first
          @click="openRuntimeSetup"
        >
          {{ runtimeGuide.actionLabel }}
        </button>
        <button
          v-if="isBiliSite && /登录/.test(error)"
          class="rounded-md bg-accent px-4 py-2.5 text-sm font-medium text-on-accent hover:bg-accent-dim"
          data-tv-first
          @click="openBiliAccountFromEmpty"
        >
          去登录 B 站
        </button>
        <button class="rounded-md bg-card px-4 py-2.5 text-sm hover:bg-card-hover" @click="loadHome()">
          刷新
        </button>
        <button
          class="rounded-md bg-accent px-4 py-2.5 text-sm font-medium text-on-accent hover:bg-accent-dim"
          @click="openSitePicker"
        >
          换个站点
        </button>
      </EmptyState>
    </template>

    <!-- 网格 -->
    <template v-else>
      <!--
        续播卡（只在真有一部片看到一半时出现）。
        ★ 不做「列表第一条」大图：那和网格第一张重复，也和用户无关。
      -->
      <!--
        hero 全幅化（2026-12-23）：贴到内容区整边，底部渐隐进页面；
        标题/进度/按钮组用玻璃胶囊浮在背景上，不再是一张有边框的悬浮卡片。
      -->
      <div
        v-if="online && heroEnabled && resume"
        data-tv-col="hero"
        data-poster-card
        class="hero-card hero-card--bleed group relative -mx-6 -mt-4 mb-5 overflow-hidden max-sm:-mx-3 max-sm:-mt-2"
        :class="{ 'hero-card--snapshot': !!resumeSnapshot }"
      >
        <!-- 背景：有播放快照用真实帧；否则海报放大 + 模糊做氛围。TV/老内核由 CSS 关掉 filter -->
        <div
          class="hero-bg pointer-events-none absolute inset-0"
          :class="{ 'hero-bg--frame': !!resumeSnapshot }"
          :style="heroImgOn && resumeBg ? { backgroundImage: `url('${resumeBg}')` } : undefined"
          aria-hidden="true"
        />
        <div class="hero-scrim pointer-events-none absolute inset-0" />
        <div class="hero-body relative flex items-center gap-4 p-4 sm:gap-6 sm:p-5">
          <div
            class="hero-poster relative aspect-[2/3] w-20 shrink-0 overflow-hidden rounded-lg sm:w-28"
          >
            <div class="pointer-events-none relative z-10 h-full w-full">
              <PosterImage
                :src="resumePic"
                :alt="resume.vod_name"
                :site="resume.site"
                :vod-id="resume.vod_id"
                priority
              />
            </div>
            <button
              type="button"
              data-tv-skip
              data-poster-card-action
              class="absolute inset-0 z-0 rounded-lg outline-none"
              :aria-label="`继续观看 ${resume.vod_name}`"
              @click.stop="openResume"
            ></button>
          </div>
          <div class="hero-info relative min-w-0 flex-1 lg:max-w-[30rem]">
            <!-- 评分放左栏右上角（用户指定位置）：只有 detail 带分才显示 -->
            <div
              v-if="resumeScore"
              class="absolute right-0 top-0 flex items-center gap-1"
              :title="`评分 ${resumeScore}`"
            >
              <svg class="hero-star h-3.5 w-3.5" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                <path d="M12 2.6l2.9 6 6.6.9-4.8 4.7 1.2 6.5L12 17.6 6.1 20.7l1.2-6.5L2.5 9.5l6.6-.9z" />
              </svg>
              <span class="hero-ink text-[15px] font-semibold tabular-nums">{{ resumeScore }}</span>
            </div>
            <p class="hero-ink-3 text-xs font-medium tracking-wide">继续观看</p>
            <button
              type="button"
              tabindex="-1"
              data-tv-skip
              class="hero-title-btn mt-1 inline-block max-w-full truncate text-left"
              @click="openResume"
            >
              <span class="detail-title hero-ink font-semibold">{{ resume.vod_name }}</span>
            </button>
            <div
              v-if="resumeMeta || resumeChips.length"
              class="hero-facts mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1"
            >
              <span v-if="resumeMeta" class="hero-ink-2 truncate text-sm">{{ resumeMeta }}</span>
              <span
                v-for="c in resumeChips"
                :key="c"
                class="hero-chip max-w-[9rem] truncate rounded-full px-2 py-0.5 text-[11px]"
              >
                {{ c }}
              </span>
            </div>

            <div v-if="resumePct" class="mt-3 max-w-[26rem]">
              <div class="hero-track h-1 overflow-hidden rounded-full">
                <div class="h-full rounded-full bg-accent" :style="{ width: `${resumePct}%` }" />
              </div>
              <p class="hero-ink-3 hero-progress-text mt-1.5 text-xs tabular-nums">
                {{ fmtClock(resume.pos || 0) }}
                <span v-if="resume.dur">/ {{ fmtClock(resume.dur) }}</span>
                <span v-if="resumeLeft" class="ml-2 opacity-80">{{ resumeLeft }}</span>
              </p>
            </div>

            <div class="hero-actions mt-3 flex items-center gap-2">
              <button
                type="button"
                class="btn-primary-gradient inline-flex rounded-full px-4 py-1.5 text-sm font-medium text-on-accent"
                @click="openResume"
              >
                继续播放
              </button>
              <button
                type="button"
                class="hero-ink-2 hero-divider rounded-full border px-3.5 py-1.5 text-sm transition hover:opacity-80"
                @click="openResumeDetail"
              >
                详情
              </button>
            </div>
          </div>

          <!--
            右侧：这部片的简介 + 元数据。
            ★ 原来这里是「接下来」两条备选，用户反馈不如直接看简介有意义。
            ★★ 不用 ml-auto：那会把它甩到卡片最右边，和左边正文之间空出半张卡；
               改成紧跟左栏（左栏 lg 上限 30rem），整组内容靠左成块。
            <lg 隐藏（平板/手机上宽度不够，硬塞会把标题压成省略号）。
          -->
          <div
            v-if="resumeSideVisible"
            class="hero-side hero-divider hidden w-[26rem] shrink-0 flex-col border-l pl-5 lg:flex"
          >
            <p class="hero-ink-3 text-[11px] font-medium tracking-[0.08em]">{{ resumeIntro ? '剧情简介' : '影片信息' }}</p>
            <p
              v-if="resumeIntro"
              class="hero-ink-2 hero-intro mt-2 overflow-hidden text-[13px] leading-[1.75] [display:-webkit-box] [-webkit-box-orient:vertical] [-webkit-line-clamp:4]"
            >
              {{ resumeIntro }}
            </p>
            <p
              v-for="f in resumeStaff"
              :key="f.k"
              class="hero-staff mt-2 flex gap-2 text-[12px] leading-tight"
            >
              <span class="hero-ink-3 shrink-0">{{ f.k }}</span>
              <span class="hero-ink-2 min-w-0 flex-1 truncate">{{ f.v }}</span>
            </p>
          </div>
        </div>
      </div>

      <!-- 离线但上次首页内容还在：提示可看本地缓存 -->
      <div
        v-if="showOfflineCard && list?.length"
        class="mb-2 flex items-center gap-2 rounded-md border border-accent/30 bg-accent/10 px-3 py-2 text-xs text-ink"
      >
        <span class="min-w-0 flex-1 leading-snug">当前处于离线状态，已缓存的视频和弹幕仍可离线播放</span>
        <button class="shrink-0 rounded bg-accent px-2 py-1 text-[11px] font-medium text-on-accent" @click="goLibraryCache">
          查看我的缓存
        </button>
      </div>

      <!--
        刷新失败但旧列表还在：**必须给反馈**（2026-11-24 用户报「刷新按钮无效」）。
        原来只在 list 为空时显示错误，列表非空时刷新失败界面一动不动 —— 用户
        以为按钮是坏的。这里在网格上方补一条可重试的提示。
      -->
      <div
        v-if="error && list?.length"
        class="mb-2 flex items-center gap-2 rounded-md border border-hot/30 bg-hot/10 px-3 py-2 text-xs text-ink"
      >
        <span class="min-w-0 flex-1 leading-snug">刷新失败：{{ error }}</span>
        <button class="shrink-0 rounded bg-card px-2 py-1 text-[11px]" @click="loadHome()">
          重试
        </button>
      </div>

      <div v-if="isBiliManageList && list.length && !biliDisplayList.length" class="mb-4 rounded-lg border border-line bg-card/70 px-3 py-5 text-center text-xs text-ink-3">
        当前筛选条件下没有{{ biliManageLabel }}，可切换 UP / 时间筛选
      </div>
      <div v-if="loading && list.length" data-category-loading class="mb-2 flex items-center gap-2 rounded-md border border-line bg-card/70 px-3 py-2 text-xs text-ink-3">
        <span class="h-3 w-3 animate-spin rounded-full border-2 border-accent border-t-transparent" aria-hidden="true"></span>
        <span>正在加载新分类…</span>
      </div>
      <div class="poster-grid" :class="loading && list.length ? 'pointer-events-none opacity-60' : ''" :style="colsStyle(cols)">
        <div
          v-for="(item, i) in biliDisplayList"
          :key="item.vod_id"
          class="fade-up relative"
          :class="isBiliManageList && biliSelectMode && isBiliSelected(item) ? 'rounded-lg ring-2 ring-accent/70' : ''"
        >
          <PosterCard :item="item" :site="site" :priority="i < 12" :eager="isBiliSite || i >= eagerFrom" :preview-enabled="posterPreviewEnabled" :direct-play="!biliSelectMode && isBiliSingleP(item)" @open="onPosterOpen" />
          <button
            v-if="isBiliManageList && biliSelectMode"
            type="button"
            class="absolute left-1.5 top-1.5 z-10 grid h-6 w-6 place-items-center rounded-md border text-[12px] font-bold shadow transition"
            :class="isBiliSelected(item) ? 'border-accent bg-accent text-on-accent' : 'border-white/60 bg-black/70 text-white'"
            :aria-pressed="isBiliSelected(item)"
            :title="isBiliSelected(item) ? '取消选择' : '选择'"
            @click.stop="toggleBiliSelect(item)"
          >
            {{ isBiliSelected(item) ? '✓' : '' }}
          </button>
          <button
            v-if="isBiliManageList && !biliSelectMode"
            type="button"
            class="absolute right-1.5 top-1.5 z-10 rounded-md bg-black/75 px-2 py-1 text-[11px] font-medium text-white shadow transition hover:bg-hot disabled:opacity-50"
            :disabled="!!biliListBusy"
            :title="`从${biliManageLabel}移除`"
            @click.stop="removeBiliListItem(item)"
          >
            {{ biliListBusy === String(item.vod_id) ? '移除中…' : '移除' }}
          </button>
        </div>
      </div>

      <!--
        翻页状态就在网格末尾（用户滚到底才需要它）。
        ★ 翻页失败原来只写 error，而 error 的展示条件带 `!list.length`——
          已经有内容时这条错误**完全不显示**，表现是"滚到底不动了，
          也不知道为什么"。所以这里单独给一条带重试的行。
      -->
      <div class="mt-10 flex h-8 items-center justify-center">
        <span v-if="loadingMore" class="flex items-center gap-2 text-xs text-ink-3">
          <span class="h-3.5 w-3.5 animate-spin rounded-full border-2 border-line-hover border-t-accent" />
          正在加载…
        </span>
        <button
          v-else-if="error && list?.length"
          class="rounded-md bg-card px-3 py-1 text-xs text-hot transition hover:bg-card-hover"
          :title="error"
          @click="loadMore"
        >
          下一页加载失败，点此重试
        </button>
        <span v-else-if="!hasMore && list?.length" class="text-xs text-ink-3">
          已经到底了
        </span>
      </div>
    </template>
      </template>
    </template>
  </div>

  <!-- 清空 B 站历史 / 稍后再看确认弹层 -->
  <div
    v-if="biliClearConfirm"
    data-tv-scope
    data-tv-keep-open
    class="fixed inset-0 z-[220] grid place-items-center bg-black/60 p-4"
    @click.self="cancelBiliClear"
  >
    <div class="w-full max-w-sm rounded-xl border border-line bg-card p-4 text-ink shadow-2xl">
      <h3 class="text-sm font-medium text-ink">
        清空{{ biliClearConfirm === 'history' ? '历史记录' : '稍后再看' }}？
      </h3>
      <p class="mt-1.5 text-xs leading-relaxed text-ink-3">
        此操作会同步清空 B 站账号里的全部{{ biliClearConfirm === 'history' ? '历史记录' : '稍后再看' }}，无法恢复。
      </p>
      <div class="mt-4 flex justify-end gap-2">
        <button
          type="button"
          data-bili-clear-cancel
          data-tv-first
          class="rounded-md border border-line bg-field px-3 py-1.5 text-xs text-ink-2 transition hover:bg-card-hover hover:text-ink"
          @click="cancelBiliClear"
        >
          取消
        </button>
        <button
          type="button"
          class="rounded-md bg-hot px-3 py-1.5 text-xs font-medium text-white transition disabled:opacity-50"
          :disabled="!!biliListBusy"
          @click="confirmBiliClear"
        >
          {{ biliListBusy ? '清空中…' : '确认清空' }}
        </button>
      </div>
    </div>
  </div>

  <!-- 全部筛选弹框（方案 1）：默认行数/选项收起后从这里看全部 -->
  <Teleport to="body">
    <div
      v-if="filterMoreOpen"
      data-filter-more
      data-tv-scope
      data-tv-keep-open
      class="fixed inset-0 z-[230] flex items-end justify-center bg-black/60 p-0 sm:items-center sm:p-4"
      @click.self="closeFilterMore"
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="全部筛选"
        class="glass-dialog flex max-h-[85vh] w-full max-w-2xl flex-col rounded-t-2xl border border-line text-ink shadow-2xl sm:rounded-2xl"
      >
        <div class="flex shrink-0 items-center justify-between gap-2 border-b border-line px-4 py-3">
          <h3 class="text-sm font-medium">筛选</h3>
          <button
            type="button"
            class="rounded-md border border-line bg-field px-2.5 py-1 text-xs text-ink-2 transition hover:bg-card-hover hover:text-ink"
            @click="closeFilterMore"
          >
            关闭
          </button>
        </div>
        <div class="min-h-0 flex-1 space-y-3 overflow-y-auto px-4 py-3">
          <div v-for="(g, gi) in filterGroups" :key="'more-' + g.key">
            <div class="mb-1.5 text-xs text-ink-3">{{ g.name }}</div>
            <div class="flex flex-wrap gap-1.5">
              <button
                v-for="(opt, oi) in g.value"
                :key="opt.v"
                type="button"
                :data-tv-first="gi === 0 && oi === 0 ? '' : undefined"
                :aria-pressed="filterActive(filterDraft, g, oi, opt.v)"
                class="rounded-full border px-3 py-1.5 text-xs transition"
                :class="
                  filterActive(filterDraft, g, oi, opt.v)
                    ? 'border-accent/50 bg-accent/15 font-medium text-accent'
                    : 'border-line bg-card text-ink-2 hover:border-accent/30 hover:bg-card-hover hover:text-ink'
                "
                @click="toggleDraftFilter(g.key, opt.v)"
              >
                {{ opt.n }}
              </button>
            </div>
          </div>
        </div>
        <div class="flex shrink-0 items-center gap-2 border-t border-line px-4 py-3">
          <button
            type="button"
            class="rounded-md border border-line bg-field px-3 py-1.5 text-xs text-ink-2 transition hover:bg-card-hover hover:text-ink disabled:opacity-40"
            :disabled="!Object.keys(filterDraft).length"
            @click="resetFilterDraft"
          >
            重置
          </button>
          <span class="min-w-0 flex-1" />
          <button
            type="button"
            class="rounded-md border border-line bg-field px-3 py-1.5 text-xs text-ink-2 transition hover:bg-card-hover hover:text-ink"
            @click="closeFilterMore"
          >
            取消
          </button>
          <button
            type="button"
            class="rounded-md bg-accent px-4 py-1.5 text-xs font-medium text-on-accent transition hover:bg-accent-dim"
            @click="applyFilterDraft"
          >
            完成
          </button>
        </div>
      </div>
    </div>
  </Teleport>

  <!-- B 站源账号/登录/配置弹层（由第一个「配置」伪胶囊打开） -->
  <BiliAccountDialog
    v-if="biliAccountOpen"
    :open="biliAccountOpen"
    :site="site"
    @changed="onBiliAccountChanged"
    @close="biliAccountOpen = false"
  />

  <!-- B 站消息中心（由「消息」伪胶囊打开） -->
  <BiliMessageDialog
    v-if="biliMessageOpen"
    :open="biliMessageOpen"
    :site="site"
    @login="openBiliAccountFromMessage"
    @close="biliMessageOpen = false"
  />
</template>
