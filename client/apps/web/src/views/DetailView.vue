<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import {
  apiBase,
  cancelSearch,
  fetchDetail,
  fetchDoubanCredits,
  fetchDoubanPerson,
  fetchDoubanRecommend,
  type DoubanCreditActor,
  type DoubanCredits,
  type DoubanPerson,
  fetchParse,
  fetchPlay,
  fetchSearchSnapshot,
  parsePlayLines,
  prefetchDanmaku,
  readDmSeriesPrefSource,
  proxyDanmaku,
  proxyDanmakuByUrl,
  proxyImage,
  proxyStream,
  removeStateFavorite,
  startSearch,
} from '@/api'
import { getReusableSearchSession } from '@/api/searchSession'
import { startBatchCache } from '@/api/library'
import {
  addBiliLater,
  coinBiliVideo,
  deleteBiliComment,
  favoriteBiliVideo,
  fetchBiliAccount,
  fetchBiliComments,
  fetchBiliFavFolders,
  fetchBiliInteractState,
  fetchBiliRelated,
  fetchBiliReplies,
  fetchBiliSpaceVideos,
  followBiliUser,
  likeBiliComment,
  likeBiliVideo,
  postBiliComment,
  reportBiliComment,
  reportBiliVideo,
  tripleBiliVideo,
  type BiliFavFolder,
  type BiliReply,
} from '@/api/bili'
import type { Candidate, PlayResult, SearchGroup, VodItem } from '@/api/types'
import { isFavorite, toggleFavorite } from '@/stores/favorites'
import { isPrivate as isPrivateEntry, privacyPinSet, togglePrivate } from '@/stores/privacy'
import {
  consumeNewEpisodes,
  recordUpdateHit,
  sessionNewEpisodes,
  type NewEpisodesRange,
} from '@/stores/favUpdates'
import { episodeNumber, findHistoryByTitle, getProgress, listHistory, pushHistory, saveProgress } from '@/stores/history'
import { getLinePref } from '@/stores/linePref'
import { useAppStore } from '@/stores/app'
import { getPrefs } from '@/stores/prefs'
import PosterImage from '@/components/common/PosterImage.vue'
import EmptyState from '@/components/common/EmptyState.vue'
import BiliAiSummaryPanel from '@/components/bili/BiliAiSummaryPanel.vue'
import VideoPlayer from '@/components/player/VideoPlayer.vue'
import { cleanIntro, cleanLine, pickVodName } from '@/utils/introText'
import { haptic } from '@/utils/haptic'
import { cacheGet, cacheSet } from '@/utils/resourceCache'
import { readDoubanSwr, writeDoubanSwr } from '@/utils/doubanSwr'
import { currentSeasonNo, hasMultipleSeasons, sortedSeasons } from '@/utils/seriesQueue'
import { isFnosAppWebView, isTvEnv } from '@/compat/shell'
import { showToast } from '@/stores/toast'
import { normalizeSourceError, showSourceErrorToast } from '@/utils/sourceError'
import { resolveDirectDanmakuTarget } from '@/utils/hongguoDanmaku'
import { prefetchKey, putPlayPrefetch } from '@/utils/playPrefetch'
import { useAmbient } from '@/composables/useAmbient'
import { useSiteName } from '@/composables/useSiteName'
import { useReturnRestore } from '@/composables/useReturnRestore'
import { copyText, markBiliDisliked } from '@/utils/biliInteract'

const route = useRoute()
const router = useRouter()
const store = useAppStore()
/**
 * 站点 key → 当前站点表里的中文名。
 *
 * ★ 写历史必须按「这次打开的 site」取名，不能用 `store.currentSite`：
 *   那个是首页当前选中的源（比如豆瓣索引），从搜索/换源进来时会把
 *   「干饭」的记录写成「豆瓣」；一旦该源以后从配置里消失，历史页查不到 key，
 *   就会 fallback 显示成错误的「豆瓣」（2026-12-10 用户实报）。
 */
const siteNameOf = useSiteName()
const site = route.params.site as string
const id = route.params.id as string
// 从 UP 空间 / 其他页返回详情时恢复滚动与焦点（按站点+影片隔离，避免串片）
// 详情异步加载完（loading 结束且 item 落地）再恢复，否则内容高度不够会直接放弃。
useReturnRestore(`detail:${site}:${id}`, { ready: () => !loading.value && !!item.value, waitMs: 4000 })

const item = ref<VodItem | null>(null)
/** 源明确返回的多季列表（B 站 PGC 等）；无元数据时为空，不显示季签 */
const seriesSeasons = computed(() => {
  const s = item.value?.vod_series
  if (!hasMultipleSeasons(s)) return []
  const cur = currentSeasonNo(s, item.value?.vod_id || String(route.params.id || ''))
  return sortedSeasons(s).map((x) => ({ ...x, current: Number(x.season_no) === cur }))
})
function openSeason(s: { site?: string; vod_id: string }) {
  const targetSite = s.site || site
  if (targetSite === site && s.vod_id === (item.value?.vod_id || String(route.params.id || ''))) return
  void router.push({ name: 'detail', params: { site: targetSite, id: s.vod_id } })
}
const lines = ref<Array<{ name: string; episodes: Array<{ name: string; url: string }> }>>([])
const activeLine = ref(0)
const loading = ref(true)
const error = ref('')
/** 拿不到详情时，用入口带来的片名转去搜索页（见 load()） */
const fallbackTitle = ref('')

/*
 * TV 详情页内嵌播放（原型分支 feat/tv-detail-inline-m0cw）。
 *
 * 竖屏：详情顶部全宽 16:9 播放；横屏：左上角 16:9 小窗，右侧继续放
 * 播放源/选集，左栏信息顺延到小窗下方。播放器仍复用完整 VideoPlayer，
 * 所以弹幕、控件、HLS/解码链路与沉浸式播放页同一套。
 */
type InlineEpisode = { name: string; url: string }
const inlineActive = ref(false)
/** 小窗展开到全屏：只改同一播放器容器样式，不卸载 VideoPlayer、不重新取流 */
const inlineExpanded = ref(false)
/**
 * 小窗顶部浮层（片名胶囊 + 展开/关闭）自动淡出（2027-01-01）：
 * 420px 横屏小窗里这两个浮层长期压着画面顶部；无操作 3.5s 后淡出，
 * 触屏/鼠标/遥控器按键/焦点进入时再唤回。展开全屏态不隐藏，行为保持原样。
 */
const inlineChromeVisible = ref(true)
const INLINE_CHROME_IDLE_MS = 3500
let inlineChromeTimer = 0
const inlineChromeHidden = computed(
  () => inlineActive.value && !inlineExpanded.value && !!inlineSrc.value && !inlineError.value && !inlineChromeVisible.value,
)
const inlineLoading = ref(false)
const inlineError = ref('')
const inlineSrc = ref('')
const inlineDanmakuUrl = ref('')
const inlinePlay = ref<PlayResult | null>(null)
const inlineMuted = ref(false)
/** 误点「关闭」/返回后的小窗恢复条（2027-01-01）：6.5 秒内可一键接着原进度看 */
type InlineRecoverState = { ep: InlineEpisode; lineIdx: number; lineName: string; label: string }
const inlineRecover = ref<InlineRecoverState | null>(null)
let inlineRecoverTimer = 0
const inlineLineIndex = ref(0)
const inlineEpIndex = ref(-1)
const inlinePlayerEl = ref<InstanceType<typeof VideoPlayer> | null>(null)
/** 单次内嵌取址的代数：切集/关闭后晚到的响应直接丢弃 */
let inlineEpoch = 0
/** 当前内嵌集是否已经做过一次续播 seek（切集/关掉时重置） */
let inlineResumedKey = ''
/** 触发 lastWatched 重新计算（进度写 localStorage 不是响应式的） */
const historyRev = ref(0)
const inlineLine = computed(() => lines.value[inlineLineIndex.value] || lines.value[activeLine.value] || null)
const inlineEpisodes = computed(() => inlineLine.value?.episodes || [])
const inlineEp = computed<InlineEpisode | null>(() => inlineEpisodes.value[inlineEpIndex.value] || null)
function inlineEpDisplayName(name: string): string {
  const s = String(name || '').trim()
  if (!s) return ''
  return /^\d{1,4}$/.test(s) ? `第 ${Number(s)} 集` : s
}
const inlineEpLabel = computed(() => inlineEpDisplayName(inlineEp.value?.name || ''))
const inlineTitle = computed(() => {
  const n = item.value?.vod_name || ''
  const ep = inlineEpLabel.value
  if (!n) return ep
  return ep ? `${n} · ${ep}` : n
})

// 氛围色：海报平均色 → 顶部径向渐变（采样/缓存/降级都在组合式里，
// 片库影片层共用同一套 —— 见 composables/useAmbient.ts）
const ambientStyle = useAmbient(() => item.value?.vod_pic)

/*
 * 大标题收缩（iOS large title，2026-12-02）：片名滚过顶栏后，在顶栏下沿
 * 渐显一条窄条片名；点击滚回顶部（iOS 同款行为）。
 * 判据用 h1 的几何位置而不是写死滚动值 —— 横竖屏 hero 高度不同。
 * rAF 节流；TV 上焦点滚动同样驱动 window.scroll，行为一致。
 */
const titleEl = ref<HTMLElement | null>(null)
const showCompact = ref(false)
let compactRaf = 0
/**
 * 竖屏详情页下滑时收起底部标签栏（2027-01-01）：
 * 详情页滚到演员/推荐时，「继续看」条 + 底栏原本要叠两层；下滑收底栏、
 * 上滑或回到顶部恢复。只在本页挂 html.detail-mobile-nav-quiet，卸载即清。
 */
let detailNavQuiet = false
let detailNavLastY = 0
let detailNavRunDir = 0
let detailNavRunStart = 0
function setDetailMobileNavQuiet(on: boolean) {
  if (detailNavQuiet === on) return
  detailNavQuiet = on
  if (typeof document !== 'undefined') {
    document.documentElement.classList.toggle('detail-mobile-nav-quiet', on)
  }
}
function evalDetailMobileNavQuiet() {
  const y = Math.max(0, window.scrollY || 0)
  if (y < 72) {
    detailNavLastY = y
    detailNavRunDir = 0
    detailNavRunStart = y
    setDetailMobileNavQuiet(false)
    return
  }
  const dy = y - detailNavLastY
  detailNavLastY = y
  if (Math.abs(dy) < 2) return
  const dir = dy > 0 ? 1 : -1
  if (dir !== detailNavRunDir) {
    detailNavRunDir = dir
    detailNavRunStart = y
  }
  if (dir > 0 && y > 150 && y - detailNavRunStart >= 28) {
    setDetailMobileNavQuiet(true)
  } else if (dir < 0 && (detailNavRunStart - y >= 16 || y < 150)) {
    setDetailMobileNavQuiet(false)
  }
}
function resetDetailMobileNavQuiet() {
  detailNavLastY = typeof window !== 'undefined' ? Math.max(0, window.scrollY || 0) : 0
  detailNavRunDir = 0
  detailNavRunStart = detailNavLastY
  setDetailMobileNavQuiet(false)
}
function evalCompact() {
  if (compactRaf) return
  compactRaf = requestAnimationFrame(() => {
    compactRaf = 0
    const el = titleEl.value
    showCompact.value = !!el && el.getBoundingClientRect().bottom < 72
    evalDetailMobileNavQuiet()
    checkBiliLazy()
  })
}
function scrollTop() {
  window.scrollTo({ top: 0, behavior: 'smooth' })
}
let prefetchFirstTimer: number | undefined
/** 线路/集数切换代数：旧线路的在途 fetchPlay 晚到不能把旧线弹幕写进预热 */
let prefetchFirstSeq = 0
let detailUnmounted = false
onMounted(() => window.addEventListener('scroll', evalCompact, { passive: true }))
onBeforeUnmount(() => {
  detailUnmounted = true
  prefetchFirstSeq++
  window.removeEventListener('scroll', evalCompact)
  if (compactRaf) cancelAnimationFrame(compactRaf)
  setDetailMobileNavQuiet(false)
  if (prefetchFirstTimer) {
    window.clearTimeout(prefetchFirstTimer)
    prefetchFirstTimer = undefined
  }
})

/**
 * 这个条目来自哪个源（显示名，如「金牌」）。
 *
 * <p>为什么要显示：搜索是聚合的，同一部片可能有十几个源；点进详情后
 * 「播放源」列的是**这个源自己的线路名**（4K / 腾音-4K-限 / CO-4K-限…），
 * 看不出是哪家。用户在两部同名片之间对比时，没有源名就分不清自己在哪。
 *
 * <p>取不到显示名时返回空串（不显示）——宁可没有，也不要甩一个内部 key
 * （Jpys）给用户看。
 */
const siteLabel = computed(() => {
  const s = store.sites.find((x) => x.key === site)
  return s?.name || ''
})

/** B 站源：详情页额外展示评论区（数据来自 bili-engine 的 comments 动作）。 */
const isBiliSite = computed(() => {
  const s = store.sites.find((x) => x.key === site)
  const api = String(s?.api || '')
  return api.startsWith('bili:') || api === 'builtin:bili'
})
/** 内嵌播放先只在 TV 外观下启用；B 站 UGC 有独立播放/弹幕链路，继续走完整播放页 */
const inlineEnabled = computed(() => isTvEnv() && !isBiliSite.value)
const commentsRef = ref<BiliReply[]>([])
const commentsTotal = ref(0)
const commentsPage = ref(0)
const commentsSort = ref(1)
const commentsSortTouched = ref(false)
const commentsLoading = ref(false)
const commentsLoadingMore = ref(false)
const commentsError = ref('')
const commentsDisabled = ref(false)
const commentsDisabledText = computed(() => {
  const vid = String(item.value?.vod_id || '')
  if (/^live:/i.test(vid)) return '直播暂不支持评论区'
  if (/^dyn:/i.test(vid)) return '动态正文暂无评论区'
  return '该视频已关闭评论区'
})
let commentsSeq = 0
let commentsLoadedFor = ''
const hasMoreComments = computed(
  () => commentsRef.value.length < commentsTotal.value && commentsPage.value < 50,
)

interface ReplyExpandState {
  expanded: boolean
  list: BiliReply[]
  page: number
  total: number
  loading: boolean
  loadingMore: boolean
  error: string
}
const repliesExtra = ref<Record<string, ReplyExpandState>>({})
function replyState(rpid: string): ReplyExpandState | undefined {
  return repliesExtra.value[rpid]
}
function isRepliesExpanded(c: BiliReply): boolean {
  return !!repliesExtra.value[c.rpid]?.expanded
}
function hasMoreReplies(c: BiliReply): boolean {
  const st = repliesExtra.value[c.rpid]
  if (!st) return false
  return st.list.length < Math.max(st.total, (c.replies?.length || 0)) && !st.loading && st.page < 50
}
function patchReplyState(rpid: string, patch: Partial<ReplyExpandState>): void {
  const prev = repliesExtra.value[rpid] || {
    expanded: false, list: [], page: 0, total: 0, loading: false, loadingMore: false, error: '',
  }
  repliesExtra.value = { ...repliesExtra.value, [rpid]: { ...prev, ...patch } }
}
async function loadReplies(c: BiliReply, page: number, append = false): Promise<void> {
  if (!isBiliSite.value || !item.value?.vod_id) return
  patchReplyState(c.rpid, append ? { loadingMore: true, error: '' } : { loading: true, error: '' })
  try {
    const r = await fetchBiliReplies(site, item.value.vod_id, c.rpid, page)
    const prev = repliesExtra.value[c.rpid]
    const got = r.replies || []
    const base = prev?.list && append ? prev.list : []
    const seen = new Set(base.map((x) => x.rpid))
    const list = [...base, ...got.filter((x) => !seen.has(x.rpid))]
    patchReplyState(c.rpid, {
      list,
      page: Number(r.page || page),
      total: Math.max(Number(r.total || 0), Number(c.rcount || 0), list.length),
      loading: false,
      loadingMore: false,
      error: '',
    })
  } catch (e) {
    patchReplyState(c.rpid, {
      loading: false,
      loadingMore: false,
      error: e instanceof Error ? e.message : String(e),
    })
  }
}
async function toggleReplies(c: BiliReply): Promise<void> {
  const st = repliesExtra.value[c.rpid]
  if (st?.expanded) {
    patchReplyState(c.rpid, { expanded: false })
    return
  }
  const had = !!st?.list?.length
  patchReplyState(c.rpid, { expanded: true, total: Math.max(st?.total || 0, c.rcount || 0) })
  if (!had) await loadReplies(c, 1, false)
}

async function loadComments(reset = false, useSavedSort = false): Promise<void> {
  if (!isBiliSite.value || !item.value?.vod_id) return
  const seq = ++commentsSeq
  if (reset) {
    commentsPage.value = 0
    commentsRef.value = []
    commentsTotal.value = 0
    commentsError.value = ''
    commentsDisabled.value = false
    commentsLoading.value = true
    repliesExtra.value = {}
    replyTarget.value = null
    commentActionErr.value = ''
    commentActionMsg.value = ''
    commentReportTarget.value = null
    commentDeleteTarget.value = null
  } else {
    if (commentsLoading.value || commentsLoadingMore.value || !hasMoreComments.value) return
    commentsLoadingMore.value = true
  }
  const page = reset ? 1 : commentsPage.value + 1
  try {
    const r = await fetchBiliComments(
      site,
      item.value.vod_id,
      page,
      useSavedSort ? undefined : commentsSort.value,
    )
    if (seq !== commentsSeq) return
    if (r.disabled) commentsDisabled.value = true
    if (r.sort !== undefined) commentsSort.value = Number(r.sort) === 0 ? 0 : 1
    commentsPage.value = Number(r.page || page)
    const got = r.replies || []
    if (reset) {
      commentsRef.value = got
    } else {
      const seen = new Set(commentsRef.value.map((x) => x.rpid))
      commentsRef.value = [...commentsRef.value, ...got.filter((x) => !seen.has(x.rpid))]
    }
    let total = Number(r.total || 0)
    if (!reset && !got.length) total = commentsRef.value.length
    commentsTotal.value = Math.max(total, commentsRef.value.length)
    commentsError.value = ''
  } catch (e) {
    if (seq === commentsSeq) commentsError.value = e instanceof Error ? e.message : String(e)
  } finally {
    if (seq === commentsSeq) {
      commentsLoading.value = false
      commentsLoadingMore.value = false
    }
  }
}

const relatedRef = ref<VodItem[]>([])
const relatedLoading = ref(false)
const relatedError = ref('')
let relatedSeq = 0
let relatedLoadedFor = ''
async function maybeLoadBiliRelated(v: VodItem | null): Promise<void> {
  if (!v || !isBiliSite.value) return
  const vid = String(v.vod_id || '')
  if (!/^(?:BV[0-9A-Za-z]+|av\d+|ss\d+|ep\d+)$/i.test(vid)) {
    relatedRef.value = []
    relatedLoading.value = false
    relatedError.value = ''
    return
  }
  const key = `${site}|${vid}`
  if (relatedLoadedFor === key) return
  relatedLoadedFor = key
  const seq = ++relatedSeq
  relatedLoading.value = true
  relatedError.value = ''
  try {
    const r = await fetchBiliRelated(site, vid)
    if (seq !== relatedSeq) return
    relatedRef.value = r.list || []
  } catch (e) {
    if (seq !== relatedSeq) return
    relatedRef.value = []
    relatedError.value = e instanceof Error ? e.message : String(e)
  } finally {
    if (seq === relatedSeq) relatedLoading.value = false
  }
}
function openRelated(it: VodItem): void {
  void router.push({ name: 'detail', params: { site, id: it.vod_id } })
}

// ---------------------------------------------------------------- B 站互动 / UP 主投稿 / 发评论

const biliUgcId = computed(() => {
  const vid = String(item.value?.vod_id || '')
  return /^(?:BV[0-9A-Za-z]+|av\d+)$/i.test(vid) ? vid : ''
})
const biliCommentId = computed(() => {
  const vid = String(item.value?.vod_id || '')
  return /^(?:BV[0-9A-Za-z]+|av\d+|ss\d+)$/i.test(vid) ? vid : ''
})
// B 站官方 AI 总结（详情页专属入口；只有视频/番剧详情可用）
const biliAiOpen = ref(false)
let biliAiPrevBack: (() => boolean) | null = null
let biliAiBackHandler: (() => boolean) | null = null
function openBiliAiSummary(): void {
  if (!isBiliSite.value || !biliCommentId.value) return
  biliAiOpen.value = true
  const w = window as unknown as { __meowTvConsumeBack?: (() => boolean) | null }
  biliAiPrevBack = w.__meowTvConsumeBack || null
  biliAiBackHandler = () => {
    closeBiliAiSummary()
    return true
  }
  w.__meowTvConsumeBack = biliAiBackHandler
  focusTvSelector('[data-bili-ai-modal] [data-tv-first]', 80)
}
function closeBiliAiSummary(): void {
  if (!biliAiOpen.value) return
  biliAiOpen.value = false
  const w = window as unknown as { __meowTvConsumeBack?: (() => boolean) | null }
  if (biliAiBackHandler && w.__meowTvConsumeBack === biliAiBackHandler) {
    w.__meowTvConsumeBack = biliAiPrevBack
  }
  biliAiPrevBack = null
  biliAiBackHandler = null
  focusTvSelector('[data-bili-ai-btn]', 120)
}
const biliMid = computed(() => String((item.value as (VodItem & { bili_mid?: string }) | null)?.bili_mid || ''))
const biliLiked = ref(false)
const biliCoined = ref(false)
const biliFaved = ref(false)
const biliFollowed = ref(false)
const biliLikeCount = ref(0)
const biliCoinCount = ref(0)
const biliFavCount = ref(0)
const biliShareCount = ref(0)
const biliActBusy = ref('')
const biliActMsg = ref('')
const biliActErr = ref('')
const biliMoreOpen = ref(false)
const biliReportOpen = ref(false)
const biliReportTid = ref(1)
const biliReportDesc = ref('')
const biliReportBusy = ref(false)
const biliReportErr = ref('')
const BILI_VIDEO_REPORT_REASONS = [
  { tid: 2, name: '违法违禁' },
  { tid: 3, name: '色情低俗' },
  { tid: 5, name: '赌博诈骗' },
  { tid: 6, name: '血腥暴力' },
  { tid: 7, name: '人身攻击' },
  { tid: 9, name: '引战' },
  { tid: 10013, name: '不良封面/标题' },
  { tid: 1, name: '其他' },
] as const
function formatBiliCount(n: number): string {
  const v = Number(n) || 0
  if (v >= 100000000) return (v / 100000000).toFixed(1).replace(/\.0$/, '') + '亿'
  if (v >= 10000) return (v / 10000).toFixed(1).replace(/\.0$/, '') + '万'
  return String(v)
}
const biliFollowName = computed(() => String(item.value?.vod_actor || item.value?.vod_director || 'UP 主'))
const biliUpName = computed(() => String(item.value?.vod_actor || '').trim())
const biliFace = computed(() => String(item.value?.bili_face || '').trim())
const biliFaceFailed = ref(false)
const biliMyMid = ref('')
let biliAccountLoadedFor = ''
async function ensureBiliMyMid(): Promise<void> {
  if (!isBiliSite.value || biliAccountLoadedFor === site) return
  biliAccountLoadedFor = site
  try {
    const st = await fetchBiliAccount(site)
    biliMyMid.value = st.loggedIn ? String(st.mid || '') : ''
  } catch (_) {
    biliMyMid.value = ''
  }
}
function isMyBiliComment(node: BiliReply): boolean {
  return !!biliMyMid.value && String(node.mid || '') === biliMyMid.value
}

function resetBiliInteract(): void {
  biliLiked.value = false
  biliCoined.value = false
  biliFaved.value = false
  biliFollowed.value = false
  const cur = item.value as (VodItem & { bili_like?: number; bili_coin?: number; bili_fav?: number; bili_share?: number }) | null
  biliLikeCount.value = Number(cur?.bili_like) || 0
  biliCoinCount.value = Number(cur?.bili_coin) || 0
  biliFavCount.value = Number(cur?.bili_fav) || 0
  biliShareCount.value = Number(cur?.bili_share) || 0
  biliMoreOpen.value = false
  biliReportOpen.value = false
  biliReportDesc.value = ''
  biliReportErr.value = ''
  biliFaceFailed.value = false
  biliActBusy.value = ''
  biliActMsg.value = ''
  biliActErr.value = ''
  commentDraft.value = ''
  commentPostMsg.value = ''
  commentPostErr.value = ''
  commentActionMsg.value = ''
  commentActionErr.value = ''
  commentReportTarget.value = null
  commentDeleteTarget.value = null
  onlyUpComments.value = false
  onlyPicComments.value = false
  collapsedComments.value = {}
  favPickerOpen.value = false
  replyTarget.value = null
  replyDraft.value = ''
  replyPosting.value = false
  replyPostMsg.value = ''
  replyPostErr.value = ''
  commentLikeBusy.value = {}
}

async function doBiliAct(kind: string, fn: () => Promise<string>): Promise<void> {
  if (biliActBusy.value) return
  biliActBusy.value = kind
  biliActErr.value = ''
  biliActMsg.value = ''
  try {
    biliActMsg.value = await fn()
  } catch (e) {
    biliActErr.value = e instanceof Error ? e.message : String(e)
  } finally {
    biliActBusy.value = ''
  }
}

async function loadBiliInteractState(v: VodItem | null): Promise<void> {
  const raw = String(v?.vod_id || '')
  if (!/^(?:BV[0-9A-Za-z]+|av\d+)$/i.test(raw)) return
  try {
    const st = await fetchBiliInteractState(site, raw)
    if (String(item.value?.vod_id || '') !== raw) return
    biliLiked.value = !!st.liked
    biliCoined.value = !!st.coined
    biliFaved.value = !!st.favorited
  } catch {
    /* 状态探测失败时保持未激活，不影响手动操作 */
  }
}

function onBiliLike(): void {
  const id = biliUgcId.value
  if (!id) return
  void doBiliAct('like', async () => {
    const next = !biliLiked.value
    await likeBiliVideo(site, id, next ? 1 : 2)
    if (next !== biliLiked.value) biliLikeCount.value = Math.max(0, biliLikeCount.value + (next ? 1 : -1))
    biliLiked.value = next
    return next ? '已点赞' : '已取消点赞'
  })
}
function onBiliCoin(): void {
  const id = biliUgcId.value
  if (!id) return
  void doBiliAct('coin', async () => {
    if (biliCoined.value) return '本次已投过币'
    await coinBiliVideo(site, id, 1, false)
    if (!biliCoined.value) biliCoinCount.value += 1
    biliCoined.value = true
    return '已投 1 枚硬币'
  })
}
function onBiliFavorite(): void {
  const id = biliUgcId.value
  if (!id || biliActBusy.value) return
  openBiliFavPicker()
}
function onBiliTriple(): void {
  const id = biliUgcId.value
  if (!id) return
  void doBiliAct('triple', async () => {
    await tripleBiliVideo(site, id)
    if (!biliLiked.value) biliLikeCount.value += 1
    if (!biliCoined.value) biliCoinCount.value += 1
    if (!biliFaved.value) biliFavCount.value += 1
    biliLiked.value = true
    biliCoined.value = true
    biliFaved.value = true
    return '已一键三连（点赞 + 投币 + 收藏）'
  })
}
function biliVideoUrl(): string {
  const raw = biliUgcId.value
  if (!raw) return ''
  return `https://www.bilibili.com/video/${raw}`
}
async function onBiliCopyLink(): Promise<void> {
  const url = biliVideoUrl()
  if (!url) return
  const ok = await copyText(url)
  biliMoreOpen.value = false
  biliActErr.value = ''
  biliActMsg.value = ok ? '已复制视频链接' : '复制失败，请手动打开链接：' + url
}
async function onBiliShare(): Promise<void> {
  const url = biliVideoUrl()
  if (!url) return
  const data = { title: String(item.value?.vod_name || 'B 站视频'), text: String(item.value?.vod_name || ''), url }
  const nav = navigator as Navigator & { share?: (d: ShareData) => Promise<void> }
  biliMoreOpen.value = false
  if (nav.share) {
    try {
      await nav.share(data)
      biliShareCount.value += 1
      biliActErr.value = ''
      biliActMsg.value = '已分享'
      return
    } catch {
      /* 用户取消或端上不支持时回退复制 */
    }
  }
  const ok = await copyText(url)
  biliActErr.value = ''
  biliActMsg.value = ok ? '已复制分享链接' : '分享失败，请手动打开链接：' + url
}
function onBiliDislike(): void {
  const id = biliUgcId.value
  if (!id) return
  markBiliDisliked(id)
  biliMoreOpen.value = false
  biliActErr.value = ''
  biliActMsg.value = '已标记不感兴趣，该视频会从推荐流中隐藏'
}
function openBiliReport(): void {
  biliMoreOpen.value = false
  biliReportErr.value = ''
  biliReportTid.value = 1
  biliReportDesc.value = ''
  biliReportOpen.value = true
}
function closeBiliReport(): void {
  biliReportOpen.value = false
  biliReportErr.value = ''
}
async function submitBiliVideoReport(): Promise<void> {
  const id = biliUgcId.value
  if (!id || biliReportBusy.value) return
  biliReportBusy.value = true
  biliReportErr.value = ''
  try {
    await reportBiliVideo(site, id, biliReportTid.value, biliReportDesc.value)
    biliReportOpen.value = false
    biliActErr.value = ''
    biliActMsg.value = '已提交视频举报，感谢反馈'
  } catch (e) {
    biliReportErr.value = e instanceof Error ? e.message : String(e)
  } finally {
    biliReportBusy.value = false
  }
}
function onBiliLater(): void {
  const id = biliUgcId.value
  if (!id) return
  void doBiliAct('later', async () => {
    await addBiliLater(site, { id, bvid: id })
    return '已加入稍后再看（可在首页「稍后再看」中管理）'
  })
}
function onBiliFollow(): void {
  const mid = biliMid.value
  if (!mid) return
  void doBiliAct('follow', async () => {
    const next = !biliFollowed.value
    await followBiliUser(site, mid, next ? 1 : 2)
    biliFollowed.value = next
    return next ? `已关注 ${biliFollowName.value}` : `已取消关注 ${biliFollowName.value}`
  })
}

const commentDraft = ref('')
const commentPosting = ref(false)
const commentPostMsg = ref('')
const commentPostErr = ref('')

interface BiliReplyTarget {
  root: string
  parent: string
  uname: string
}
const replyTarget = ref<BiliReplyTarget | null>(null)
const replyReturnKey = ref('')
const replyDraft = ref('')
const replyPosting = ref(false)
const replyPostMsg = ref('')
const replyPostErr = ref('')
const commentLikeBusy = ref<Record<string, boolean>>({})
const commentActionErr = ref('')
const commentActionMsg = ref('')
const onlyUpComments = ref(false)
const onlyPicComments = ref(false)
const collapsedComments = ref<Record<string, boolean>>({})
const visibleComments = computed(() => {
  let cur = commentsRef.value
  if (onlyUpComments.value) cur = cur.filter((c) => !!c.isUp)
  if (onlyPicComments.value) cur = cur.filter((c) => !!(c.pictures && c.pictures.length))
  return cur
})
const COMMENT_QUICK_EMOJIS = ['😀', '😂', '🤣', '😍', '🤔', '👍', '❤️', '🎉', '666']
const commentMentionNames = computed(() => {
  const seen = new Set<string>()
  const out: string[] = []
  const push = (name: string) => {
    const n = String(name || '').trim()
    if (!n || seen.has(n)) return
    seen.add(n)
    out.push(n)
  }
  if (biliUpName.value) push(biliUpName.value)
  for (const c of commentsRef.value) push(c.uname)
  return out.slice(0, 6)
})
function insertCommentDraft(text: string, withSpace = false): void {
  const cur = commentDraft.value || ''
  const sep = withSpace && cur && !/\s$/.test(cur) ? ' ' : ''
  commentDraft.value = (cur + sep + text).slice(0, 1000)
}
const LONG_COMMENT_CHARS = 180
function isLongBiliComment(c: BiliReply): boolean {
  return String(c.message || '').length > LONG_COMMENT_CHARS
}
function isBiliCommentCollapsed(c: BiliReply): boolean {
  if (!isLongBiliComment(c)) return false
  return collapsedComments.value[c.rpid] !== false
}
function toggleBiliCommentFold(c: BiliReply): void {
  const cur = collapsedComments.value[c.rpid] !== false
  collapsedComments.value = { ...collapsedComments.value, [c.rpid]: !cur }
}

interface BiliCommentReportTarget {
  rpid: string
  uname: string
  message: string
  isReply: boolean
  root?: string
}
const commentReportTarget = ref<BiliCommentReportTarget | null>(null)
const commentReportBusy = ref(false)
const commentReportErr = ref('')
const BILI_COMMENT_REPORT_REASONS = [
  { value: 4, label: '引战' },
  { value: 1, label: '垃圾广告' },
  { value: 3, label: '刷屏' },
  { value: 5, label: '剧透' },
  { value: 7, label: '人身攻击' },
  { value: 2, label: '色情低俗' },
  { value: 9, label: '违法违规' },
  { value: 8, label: '内容不相关' },
  { value: 10, label: '低俗' },
  { value: 11, label: '非法网站' },
  { value: 0, label: '其他' },
] as const
function openCommentReport(c: BiliReply, target?: BiliReply): void {
  const node = target || c
  const rpid = String(node.rpid || '')
  if (!rpid) return
  commentReportErr.value = ''
  commentActionErr.value = ''
  commentActionMsg.value = ''
  commentReportTarget.value = {
    rpid,
    uname: String(node.uname || '匿名用户'),
    message: String(node.message || '').slice(0, 120),
    isReply: !!target,
    root: String(c.rpid || ''),
  }
  focusTvSelector('[data-bili-report-first]', 120)
}
function closeCommentReport(): void {
  commentReportTarget.value = null
  commentReportErr.value = ''
}
async function submitCommentReport(reason: number): Promise<void> {
  const id = biliCommentId.value
  const t = commentReportTarget.value
  if (!id || !t || commentReportBusy.value) return
  commentReportBusy.value = true
  commentReportErr.value = ''
  try {
    await reportBiliComment(site, id, t.rpid, reason)
    closeCommentReport()
    commentActionMsg.value = '已提交举报，感谢反馈'
  } catch (e) {
    commentReportErr.value = e instanceof Error ? e.message : String(e)
  } finally {
    commentReportBusy.value = false
  }
}

interface BiliCommentDeleteTarget {
  rpid: string
  uname: string
  message: string
  isReply: boolean
  root?: string
}
const commentDeleteTarget = ref<BiliCommentDeleteTarget | null>(null)
const commentDeleteBusy = ref(false)
const commentDeleteErr = ref('')
function openCommentDelete(c: BiliReply, target?: BiliReply): void {
  const node = target || c
  const rpid = String(node.rpid || '')
  if (!rpid) return
  commentDeleteErr.value = ''
  commentActionErr.value = ''
  commentActionMsg.value = ''
  commentDeleteTarget.value = {
    rpid,
    uname: String(node.uname || '匿名用户'),
    message: String(node.message || '').slice(0, 120),
    isReply: !!target,
    root: String(c.rpid || ''),
  }
  focusTvSelector('[data-bili-delete-cancel]', 120)
}
function closeCommentDelete(): void {
  commentDeleteTarget.value = null
  commentDeleteErr.value = ''
}
async function confirmCommentDelete(): Promise<void> {
  const id = biliCommentId.value
  const t = commentDeleteTarget.value
  if (!id || !t || commentDeleteBusy.value) return
  commentDeleteBusy.value = true
  commentDeleteErr.value = ''
  try {
    await deleteBiliComment(site, id, t.rpid)
    if (t.isReply) {
      const root = String(t.root || '')
      const state = repliesExtra.value[root]
      if (state) {
        const list = state.list.filter((x) => String(x.rpid) !== t.rpid)
        patchReplyState(root, { list, total: Math.max(0, Number(state.total || 0) - 1) })
      }
      const parent = commentsRef.value.find((c) => String(c.rpid) === root)
      if (parent) {
        parent.replies = (parent.replies || []).filter((x) => String(x.rpid) !== t.rpid)
        parent.rcount = Math.max(0, (Number(parent.rcount) || 0) - 1)
      }
      if (replyTarget.value && replyTarget.value.parent === t.rpid) cancelBiliReply()
    } else {
      commentsRef.value = commentsRef.value.filter((c) => String(c.rpid) !== t.rpid)
      commentsTotal.value = Math.max(0, commentsTotal.value - 1)
      if (replyTarget.value && replyTarget.value.root === t.rpid) cancelBiliReply()
    }
    closeCommentDelete()
    commentActionMsg.value = '评论已删除'
  } catch (e) {
    commentDeleteErr.value = e instanceof Error ? e.message : String(e)
  } finally {
    commentDeleteBusy.value = false
  }
}

// 收藏到指定收藏夹（B站收藏按钮打开弹层）
const favPickerOpen = ref(false)
const favPickerLoading = ref(false)
const favPickerError = ref('')
const favPickerList = ref<BiliFavFolder[]>([])
const favPickerBusyId = ref('')
const favPickerUnfavBusy = ref(false)
async function openBiliFavPicker(): Promise<void> {
  favPickerOpen.value = true
  favPickerError.value = ''
  favPickerList.value = []
  favPickerLoading.value = true
  try {
    const r = await fetchBiliFavFolders(site)
    if (!r.loggedIn) {
      favPickerError.value = r.msg || '请先登录 B 站账号'
      return
    }
    favPickerList.value = r.list || []
    if (!r.list?.length) favPickerError.value = '还没有收藏夹，请先在 B 站创建收藏夹'
    else focusTvSelector('[data-bili-fav-folder]', 120)
  } catch (e) {
    favPickerError.value = e instanceof Error ? e.message : String(e)
  } finally {
    favPickerLoading.value = false
  }
}
function closeBiliFavPicker(): void {
  favPickerOpen.value = false
  favPickerError.value = ''
  focusTvSelector('[data-bili-fav-btn]', 160)
}
async function pickBiliFavFolder(folder: BiliFavFolder): Promise<void> {
  const id = biliUgcId.value
  if (!id || favPickerBusyId.value || favPickerUnfavBusy.value) return
  favPickerBusyId.value = folder.id
  favPickerError.value = ''
  try {
    await favoriteBiliVideo(site, id, 'add', folder.id)
    if (!biliFaved.value) biliFavCount.value += 1
    biliFaved.value = true
    biliActErr.value = ''
    biliActMsg.value = `已收藏到「${folder.title || '收藏夹'}」`
    favPickerOpen.value = false
    focusTvSelector('[data-bili-fav-btn]', 160)
  } catch (e) {
    favPickerError.value = e instanceof Error ? e.message : String(e)
  } finally {
    favPickerBusyId.value = ''
  }
}
async function unfavoriteFromPicker(): Promise<void> {
  const id = biliUgcId.value
  if (!id || favPickerUnfavBusy.value || favPickerBusyId.value) return
  favPickerUnfavBusy.value = true
  favPickerError.value = ''
  try {
    await favoriteBiliVideo(site, id, 'del')
    if (biliFaved.value) biliFavCount.value = Math.max(0, biliFavCount.value - 1)
    biliFaved.value = false
    biliActErr.value = ''
    biliActMsg.value = '已取消 B 站收藏'
    favPickerOpen.value = false
    focusTvSelector('[data-bili-fav-btn]', 160)
  } catch (e) {
    favPickerError.value = e instanceof Error ? e.message : String(e)
  } finally {
    favPickerUnfavBusy.value = false
  }
}

function goBiliSpace(): void {
  const mid = biliMid.value
  if (!mid) return
  void router.push({ name: 'bili-space', params: { mid }, query: { site } })
}

function openBiliReply(c: BiliReply, target?: BiliReply): void {
  const root = String(c.rpid || '')
  if (!root) return
  const parent = String(target?.rpid || root)
  replyReturnKey.value = parent
  replyTarget.value = {
    root,
    parent,
    uname: String(target?.uname || c.uname || '匿名用户'),
  }
  replyDraft.value = ''
  replyPostErr.value = ''
  replyPostMsg.value = ''
  commentActionErr.value = ''
  // 输入区挂 data-tv-scope + textarea 挂 data-tv-first：
  // 追加到评论列表后 tv-nav 的 observer 会重算焦点，仅手动 highlight 会被抢回。
  focusTvSelector('[data-bili-reply-input]')
}

function focusTvSelector(selector: string, delay = 0): void {
  const apply = () => {
    const el = document.querySelector<HTMLElement>(selector)
    if (!el) return
    // 注意：不要在 TV 上调用 el.focus()。壳会通过 focusin 判定“输入框正在编辑”，
    // 把方向键/OK 全部交给 WebView，导致 OK 不再走 tv-nav 的 data-tv-native-input
    // 原生输入框分支，也没法用方向键离开输入框。只需高亮 + data-tv-first。
    const w = window as unknown as { __meowTvFocus?: (t: Element, pin?: boolean) => boolean }
    if (typeof w.__meowTvFocus === 'function') w.__meowTvFocus(el, true)
    else el.focus()
  }
  if (delay > 0) {
    setTimeout(apply, delay)
    return
  }
  void nextTick(apply)
}

function cancelBiliReply(): void {
  const key = replyReturnKey.value
  replyTarget.value = null
  replyDraft.value = ''
  replyPostErr.value = ''
  replyPostMsg.value = ''
  // 回复区内联在评论列表里，关闭后 tv-nav 会先按 scopeReturnEl 把焦点
  // 还到页面初始焦点（例如「立即播放」），这里延迟一拍把焦点钉回回复按钮。
  if (key) focusTvSelector(`[data-bili-reply-target="${key}"]`, 80)
  replyReturnKey.value = ''
}

function onBiliReplyEscape(e: KeyboardEvent): void {
  if (e.key !== 'Escape') return
  if (actorSheet.value) {
    e.preventDefault()
    e.stopPropagation()
    closeActorSheet()
    return
  }
  if (allCastOpen.value) {
    e.preventDefault()
    e.stopPropagation()
    closeAllCast()
    return
  }
  if (sourceSheetOpen.value) {
    e.preventDefault()
    e.stopPropagation()
    closeSourceSheet()
    return
  }
  if (allEpOpen.value) {
    e.preventDefault()
    e.stopPropagation()
    closeAllEpisodes()
    return
  }
  if (biliAiOpen.value) {
    e.preventDefault()
    e.stopPropagation()
    closeBiliAiSummary()
    return
  }
  if (biliReportOpen.value) {
    e.preventDefault()
    e.stopPropagation()
    closeBiliReport()
    return
  }
  if (biliMoreOpen.value) {
    e.preventDefault()
    e.stopPropagation()
    biliMoreOpen.value = false
    return
  }
  if (commentReportTarget.value) {
    e.preventDefault()
    e.stopPropagation()
    closeCommentReport()
    return
  }
  if (commentDeleteTarget.value) {
    e.preventDefault()
    e.stopPropagation()
    closeCommentDelete()
    return
  }
  if (favPickerOpen.value) {
    e.preventDefault()
    e.stopPropagation()
    closeBiliFavPicker()
    return
  }
  if (!replyTarget.value) return
  e.preventDefault()
  e.stopPropagation()
  cancelBiliReply()
}
onMounted(() => document.addEventListener('keydown', onBiliReplyEscape, true))
onBeforeUnmount(() => {
  document.removeEventListener('keydown', onBiliReplyEscape, true)
  const w = window as unknown as { __meowTvConsumeBack?: (() => boolean) | null }
  if (biliAiBackHandler && w.__meowTvConsumeBack === biliAiBackHandler) {
    w.__meowTvConsumeBack = biliAiPrevBack
  }
  if (modalBackFn && w.__meowTvConsumeBack === modalBackFn) {
    w.__meowTvConsumeBack = modalBackPrev
  }
  modalBackFn = null
  modalBackPrev = null
})

function isBiliReplyTarget(root: string, parent: string): boolean {
  return !!replyTarget.value && replyTarget.value.root === root && replyTarget.value.parent === parent
}

async function submitBiliReply(c: BiliReply): Promise<void> {
  const id = biliCommentId.value
  const t = replyTarget.value
  const msg = replyDraft.value.trim()
  if (!id || !t || !msg || replyPosting.value) return
  replyPosting.value = true
  replyPostErr.value = ''
  replyPostMsg.value = ''
  commentActionErr.value = ''
  commentActionMsg.value = ''
  try {
    await postBiliComment(site, id, msg, { root: t.root, parent: t.parent })
    replyDraft.value = ''
    replyPostMsg.value = '回复已发布'
    c.rcount = (Number(c.rcount) || 0) + 1
    patchReplyState(c.rpid, { expanded: true, total: Math.max(Number(repliesExtra.value[c.rpid]?.total) || 0, c.rcount) })
    await loadReplies(c, 1, false)
  } catch (e) {
    replyPostErr.value = e instanceof Error ? e.message : String(e)
  } finally {
    replyPosting.value = false
  }
}

async function toggleBiliCommentLike(c: BiliReply, target?: BiliReply): Promise<void> {
  const id = biliCommentId.value
  const node = target || c
  const rpid = String(node.rpid || '')
  if (!id || !rpid || commentLikeBusy.value[rpid]) return
  const prev = !!node.liked
  const next = !prev
  commentLikeBusy.value = { ...commentLikeBusy.value, [rpid]: true }
  commentActionErr.value = ''
  commentActionMsg.value = ''
  try {
    const r = await likeBiliComment(site, id, rpid, next ? 1 : 0)
    const liked = !!r.liked
    node.liked = liked
    if (liked !== prev) node.like = Math.max(0, (Number(node.like) || 0) + (liked ? 1 : -1))
  } catch (e) {
    commentActionErr.value = e instanceof Error ? e.message : String(e)
  } finally {
    delete commentLikeBusy.value[rpid]
    commentLikeBusy.value = { ...commentLikeBusy.value }
  }
}

function biliReplyTargetName(c: BiliReply, r: BiliReply): string {
  const root = String(c.rpid || '')
  if (!r.parent || String(r.parent) === root || r.parent === '0') return ''
  const st = repliesExtra.value[root]
  const list = st?.list?.length ? st.list : (c.replies || [])
  const parent = list.find((x) => String(x.rpid) === String(r.parent))
  return parent?.uname || ''
}

async function submitBiliComment(): Promise<void> {
  const id = biliCommentId.value
  const msg = commentDraft.value.trim()
  if (!id || !msg || commentPosting.value) return
  commentPosting.value = true
  commentPostErr.value = ''
  commentPostMsg.value = ''
  try {
    await postBiliComment(site, id, msg)
    commentDraft.value = ''
    commentPostMsg.value = '评论已发布'
    await loadComments(true, false)
  } catch (e) {
    commentPostErr.value = e instanceof Error ? e.message : String(e)
  } finally {
    commentPosting.value = false
  }
}

const spaceRef = ref<VodItem[]>([])
const spaceLoading = ref(false)
const spaceError = ref('')
let spaceSeq = 0
let spaceLoadedFor = ''
async function maybeLoadBiliSpace(v: VodItem | null): Promise<void> {
  if (!v || !isBiliSite.value) return
  const mid = String((v as VodItem & { bili_mid?: string }).bili_mid || '')
  if (!mid || !/^(?:BV[0-9A-Za-z]+|av\d+)$/i.test(String(v.vod_id || ''))) {
    spaceRef.value = []
    spaceLoading.value = false
    spaceError.value = ''
    return
  }
  const key = `${site}|${mid}`
  if (spaceLoadedFor === key) return
  spaceLoadedFor = key
  const seq = ++spaceSeq
  spaceLoading.value = true
  spaceError.value = ''
  try {
    const r = await fetchBiliSpaceVideos(site, mid, 1)
    if (seq !== spaceSeq) return
    // 排除当前播放的这条，避免「UP主更多视频」第一张就是自己
    const cur = String(v.vod_id || '')
    spaceRef.value = (r.list || []).filter((x) => String(x.vod_id || '') !== cur)
  } catch (e) {
    if (seq !== spaceSeq) return
    spaceRef.value = []
    spaceError.value = e instanceof Error ? e.message : String(e)
  } finally {
    if (seq === spaceSeq) spaceLoading.value = false
  }
}
const biliLazySentinel = ref<HTMLElement | null>(null)
let biliLazyPendingFor = ''
let biliSecondaryStartedFor = ''
let biliSecondaryStartSeq = 0
let biliLazyCheckTimer: number | undefined
let biliSecondaryTimers: number[] = []
function clearBiliSecondaryTimers(): void {
  for (const t of biliSecondaryTimers) window.clearTimeout(t)
  biliSecondaryTimers = []
}
function biliSecondaryKey(v: VodItem): string {
  return `${site}|${v.vod_id || id}`
}
/**
 * 评论区/相关推荐/UP 主视频在滚动到附近后再加载：
 * 详情首屏只保留详情本身 + 互动状态，避免三四个大接口并发抢 TV 端 Node/网络。
 */
function startBiliSecondary(v: VodItem, withComments = true): void {
  if (!v || !isBiliSite.value) return
  const key = biliSecondaryKey(v)
  if (biliSecondaryStartedFor === key) return
  biliSecondaryStartedFor = key
  biliLazyPendingFor = ''
  if (biliLazyCheckTimer) {
    window.clearTimeout(biliLazyCheckTimer)
    biliLazyCheckTimer = undefined
  }
  clearBiliSecondaryTimers()
  const seq = ++biliSecondaryStartSeq
  const same = () =>
    !detailUnmounted
    && seq === biliSecondaryStartSeq
    && String(item.value?.vod_id || id) === String(v.vod_id || id)
  if (withComments) void loadComments(true, true)
  biliSecondaryTimers.push(window.setTimeout(() => {
    if (same()) void maybeLoadBiliRelated(v)
  }, 180))
  biliSecondaryTimers.push(window.setTimeout(() => {
    if (same()) void maybeLoadBiliSpace(v)
  }, 360))
}
function checkBiliLazy(): void {
  if (!isBiliSite.value || !item.value) return
  if (!biliLazySentinel.value) {
    // 详情 DOM 还没落完（慢 TV 首次挂载）：稍后再看一次，别让懒加载永远卡住
    if (biliLazyPendingFor && !detailUnmounted) {
      biliLazyCheckTimer = window.setTimeout(() => {
        biliLazyCheckTimer = undefined
        checkBiliLazy()
      }, 400)
    }
    return
  }
  const key = biliSecondaryKey(item.value)
  if (biliSecondaryStartedFor === key) return
  if (biliLazyPendingFor && biliLazyPendingFor !== key) return
  const rect = biliLazySentinel.value.getBoundingClientRect()
  if (rect.top <= window.innerHeight + 280) startBiliSecondary(item.value)
}
function maybeLoadBiliComments(v: VodItem | null): void {
  if (!v || !isBiliSite.value) return
  // 直播动态没有 B 站视频评论区（动态正文也没有评论接口对象）
  if (/^(?:dyn|live):/i.test(String(v.vod_id || ''))) {
    clearBiliSecondaryTimers()
    biliSecondaryStartSeq++
    biliSecondaryStartedFor = ''
    biliLazyPendingFor = ''
    if (biliLazyCheckTimer) {
      window.clearTimeout(biliLazyCheckTimer)
      biliLazyCheckTimer = undefined
    }
    commentsRef.value = []
    commentsTotal.value = 0
    commentsDisabled.value = true
    commentsError.value = ''
    relatedRef.value = []
    spaceRef.value = []
    return
  }
  resetBiliInteract()
  void ensureBiliMyMid()
  void loadBiliInteractState(v)
  const key = biliSecondaryKey(v)
  if (biliSecondaryStartedFor === key) return
  if (biliLazyPendingFor !== key) {
    clearBiliSecondaryTimers()
    biliSecondaryStartSeq++
    biliLazyPendingFor = key
  }
  if (biliLazyCheckTimer) window.clearTimeout(biliLazyCheckTimer)
  biliLazyCheckTimer = window.setTimeout(() => {
    biliLazyCheckTimer = undefined
    checkBiliLazy()
  }, 300)
}

function changeCommentsSort(v: number): void {
  if (commentsSortTouched.value && commentsSort.value === v && !commentsLoading.value) return
  if (isBiliSite.value && item.value) startBiliSecondary(item.value, false)
  commentsSortTouched.value = true
  commentsSort.value = v
  commentsLoadedFor = `${site}|${item.value?.vod_id || id}`
  void loadComments(true, false)
}

/**
 * 详情 500 时一键看日志（issue #18）。
 *
 * <p>错误页只显示一句中文原因；真实堆栈在日志页。带上站点名预筛，
 * 用户/客服不必自己猜关键词。
 */
function openLogs() {
  void router.push({ path: '/logs', query: { kw: siteLabel.value || site } })
}

// ---------------------------------------------------------------- 简介展开

/** 简介默认折叠 4 行；真的放不下时才给「展开简介」 */
const descExpanded = ref(false)
const descEl = ref<HTMLElement | null>(null)
/** 这段简介是否**真的**被折叠了（短简介不该出现按钮） */
const descClamped = ref(false)
// 源站简介里混着标签/BBcode/JSON（实测 B 站源首行就是 {"id":…}），渲染前统一净化
const descText = computed(() => cleanIntro(item.value?.vod_content))

/**
 * 判断简介有没有被 4 行截断。
 *
 * <p>`scrollHeight > clientHeight` 在 `-webkit-line-clamp` 下是可靠的
 * （MuMu 实测：110 字 → 137 > 91）。老内核万一量不出来，用字数兜底：
 * 左栏固定 30rem、4 行约 120 个汉字，超过 150 字一定放不下——
 * 宁可多给一个点了没变化的按钮，也不要让长简介在投影仪上永远被截断。
 */
function measureDesc() {
  if (descExpanded.value) return
  const el = descEl.value
  if (!el) return
  descClamped.value = el.scrollHeight > el.clientHeight + 2 || descText.value.length > 150
}

function onDescResize() {
  onEpViewportResize()
  void nextTick(measureDesc)
}

watch(descText, () => {
  descExpanded.value = false
  void nextTick(measureDesc)
})

/** 收藏状态：以 localStorage 为准，详情页加载完才知道 site/vod_id */
const favorited = ref(false)

function syncFavorite() {
  favorited.value = isFavorite(site, id)
}

function onToggleFavorite() {
  const v = item.value
  if (!v) return
  favorited.value = toggleFavorite({
    site,
    vod_id: v.vod_id || id,
    vod_name: v.vod_name || '',
    vod_pic: v.vod_pic || '',
    vod_remarks: v.vod_remarks || '',
  })
  // 收藏是用户主动落锤的动作，给一下短震动（安卓；iOS 静默跳过）
  haptic(12)
}

/** 私密标记（仅本机）：进入私密空间解锁后可见，普通收藏/历史与同步都排除 */
const privateFlag = computed(() => isPrivateEntry(site, item.value?.vod_id || id))
function onTogglePrivate() {
  const v = item.value
  if (!v) return
  const vid = v.vod_id || id
  const next = !privateFlag.value
  if (next && !favorited.value) {
    // 设为私密时顺手收藏：否则私密空间里找不到它（历史会随浏览写入）
    favorited.value = toggleFavorite({
      site,
      vod_id: vid,
      vod_name: v.vod_name || '',
      vod_pic: v.vod_pic || '',
      vod_remarks: v.vod_remarks || '',
    })
  }
  togglePrivate(site, vid, next)
  // 设为私密后从后端收藏同步通道移除（旧通道可能已有远端副本）
  if (next) void removeStateFavorite(site, vid).catch(() => {})
  haptic(12)
}

/**
 * 详情会话缓存（2026-11-30 性能批）。
 *
 * <p>播放页 → 返回详情会重新挂载并再打一次 `/detail`（宿主 CmsSource 没有
 * 详情缓存，一次 0.2~2 秒）。详情在几分钟内不会变，这里记住"影片 + 线路表"，
 * 返回先渲染，再静默刷新。
 */
type DetailLines = Array<{ name: string; episodes: Array<{ name: string; url: string }> }>
const DETAIL_TTL = 5 * 60_000

function detailKey(s: string, i: string): string {
  return `detail:${s}:${i}`
}

function restoreDetail(): boolean {
  const hit = cacheGet<{ v: VodItem; lines: DetailLines }>(detailKey(site, id), DETAIL_TTL)
  const d = hit?.data
  if (!d?.v) return false
  item.value = d.v
  lines.value = d.lines || []
  loading.value = false
  if (lines.value.length > 1) {
    const want = getLinePref(site, d.v.vod_id || id)
    const i = lines.value.findIndex((l) => l.name === want)
    if (i >= 0) activeLine.value = i
  }
  // 本地状态（收藏/新集数）在恢复时立刻对齐，不等后台刷新
  syncFavorite()
  computeNewEpisodes(d.v)
  maybeLoadBiliComments(d.v)
  return true
}

async function load(silent = false) {
  if (!silent) {
    loading.value = true
    error.value = ''
    fallbackTitle.value = ''
  }
  try {
    const r = await fetchDetail(site, id)
    const v = r.list?.[0]
    if (!v) {
      // 静默刷新拿到空（源抖动）：保留屏幕上的旧详情，不报错也不跳搜索
      if (silent) return
      /*
       * 该源拿不到详情 → 直接转去搜索页搜片名（2026-11-03 用户要求）。
       *
       * <p><b>为什么是"转走"而不是"停在空页面"</b>：实测这类情况集中在豆瓣源——
       * 它的 `/detail` 返回空 list（列表页有海报和片名，但详情接口不给数据）。
       * 用户在首页/榜单点进海报，看到的是一整屏空白 +「未获取到详情」，
       * 唯一的出路是手动按返回再去搜。而"这个片名"恰好在进页面前就有了。
       *
       * <p>片名来源依次退：路由 query 的 `name`（入口带上来的）→ 上一次
       * 列表里记住的 → 没有就不跳（空关键词搜索页毫无意义）。
       * 跳转用 replace：详情页本身已经是死路，留在返回栈里只会让用户
       * 按返回时又回到空白页。
       */
      /*
       * 后端明确给了原因（code=-1 + msg）时**先显示它**：
       * 「加密接口，本构建不支持」「该源缺少依赖类」比"未获取到详情"有用得多，
       * 也是 issue #18 的验收口径。只有真的空 list（豆瓣这类）才走搜索兜底。
       */
      if (r.msg) {
        error.value = showSourceErrorToast(r.msg, { fallback: '未获取到详情，请稍后重试' })
        return
      }
      const t = String(route.query.name || '').trim()
      if (t) {
        const shortTitle = t.length > 16 ? `${t.slice(0, 16)}…` : t
        fallbackTitle.value = t
        showToast(
          r.srcEmpty
            ? `该源返回空数据，已为你搜索「${shortTitle}」`
            : `该源未返回详情，已为你搜索「${shortTitle}」`,
          { kind: 'error', duration: 3000 },
        )
        void router.replace({ name: 'search', query: { wd: t } })
        return
      }
      error.value = showSourceErrorToast(
        r.srcEmpty ? '该源返回空数据' : '未获取到详情',
        { fallback: '未获取到详情，请稍后重试' },
      )
      return
    }
    // 上游 vod_name 可能是 `id$$$片名$$$海报$$$备注` 的打包串（实测「荐片」）。
    // 在入口洗一次，标题/收藏/历史/play query（→弹幕 name）就全干净了；
    // 后端 cleanName() 仍是第二道防线（旧历史数据）。
    if (v.vod_name) v.vod_name = pickVodName(v.vod_name)
    item.value = v
    maybeLoadBiliComments(v)
    lines.value = parsePlayLines(v.vod_play_from || '', v.vod_play_url || '')
    // 记住这次详情：返回详情页先渲染，再静默刷新（见 restoreDetail）
    cacheSet(detailKey(site, id), { v, lines: lines.value })
    if (!lines.value.length) {
      error.value = normalizeSourceError('该片暂无播放源', { fallback: '该源未提供播放线路' })
      showToast('该源未提供播放线路，正在查找其他源', { kind: 'error', duration: 2800 })
      // 没有播放源 → 主动找「其他源」，空态直接给能播的清单（2026-11-30）
      void loadOtherSources()
    }
    computeNewEpisodes(v)
    // 优先落到用户上次在这部片上选的线路（源站改过名字就退回第一条）
    if (lines.value.length > 1) {
      const want = getLinePref(site, v.vod_id || id)
      const i = lines.value.findIndex((l) => l.name === want)
      if (i >= 0) activeLine.value = i
    }
    // 点开详情页就记一笔历史：用户可能只是想看看简介，
    // 但它确实是"最近关注过的片"，历史页该能找回。不带进度字段，
    // mergeInto 会沿用已有进度，不会把之前的续播点抹掉。
    pushHistory(
      {
        site,
        siteName: siteNameOf(site),
        vod_id: v.vod_id || id,
        vod_name: v.vod_name || '',
        vod_pic: v.vod_pic || '',
        vod_remarks: v.vod_remarks || '',
        at: Date.now(),
      },
      { notify: false },
    )
    syncFavorite()
    void loadCredits()
    void loadRecommend()
    maybePrefetchFirstDanmaku(v.vod_name || '')
  } catch (e: any) {
    if (!silent) {
      error.value = showSourceErrorToast(e, { fallback: '加载详情失败，请稍后重试' })
    }
  } finally {
    if (!silent) loading.value = false
  }
}

// ---------------------------------------------------------------- 自上次看的新集数
//
// 追剧用户的回访路径是"详情页 → 播放页"，不是收藏页。所以"有没有更新"
// 在这里判：本次 detail 响应里 remarks / 剧集表都是现成的，对比是纯本地
// 操作（读一次快照 + 写回），**零额外请求**。
//
// 基线 = favUpdates 的 seen（上次打开详情页/收藏那一刻的 remarks）。

/** 自上次看新增的集数范围（null = 没有可比基准或没有新增） */
const newEps = ref<NewEpisodesRange | null>(null)

function computeNewEpisodes(v: VodItem) {
  const vid = v.vod_id || id
  // 各线路集数可能不同（有的源线路二少几集），按最长的算 —— 标新时
  // 每条线路按自己的格子数截断，短线路自动少标
  const total = lines.value.reduce((m, l) => Math.max(m, l.episodes.length), 0)
  // 会话内已经算过（详情 → 播放 → 返回详情）就直接用，别把基线再推一遍
  newEps.value = sessionNewEpisodes(site, vid) || consumeNewEpisodes(site, vid, v.vod_remarks || '', total)
  if (newEps.value && isFavorite(site, vid)) {
    // 只给收藏中的剧挂未读提醒：顶栏红点数的是 hits 总数，
    // 非收藏的剧挂进去会让红点数字和收藏页对不上
    recordUpdateHit(site, vid, v.vod_remarks || '')
  }
}

/** 集数序号（0 起）是不是"上次看之后新出的" */
function isNewEp(index: number): boolean {
  const r = newEps.value
  return !!r && index >= r.from - 1
}

/**
 * 详情页预取第一集弹幕。
 *
 * <p><b>为什么是详情页</b>：播放页的「下集预取」只覆盖第 2 集往后，
 * **第 1 集永远是冷启动** —— 而这恰恰最常被点（新剧、试看）。
 * 用户在详情页挑线路、看简介通常停留 3–10 秒，正好够 danmu_api 跑完
 * （实测 5–14 秒，多数落在 8 秒内）；等他点播放时缓存已经热了。
 *
 * <p><b>只对「没看过」的片预取</b>（2026-11-02 用户口径：历史页进详情页没必要，
 * 正常搜索/首页进详情页才该预取）：
 * 有观看进度的片，用户要么点「继续观看」（直接跳播放页，跳过本页逻辑），
 * 要么进详情页后自己挑已看过的那一集 —— 两种都不会点第 1 集。
 * 给这样的片预取第 1 集纯属浪费一次聚合请求（还可能占上游限流额度）。
 *
 * <p>失败一律沉默：预取是纯优化，不该在详情页弹任何错误。
 * 后端自己判定（开关关闭回 disabled，已缓存回 cached）。
 */
function detailSafeDecode(s: string): string {
  if (!s.includes('%')) return s
  try {
    return decodeURIComponent(s)
  } catch {
    return s
  }
}
/** 首集探 play 的结果同时写进 PlayView 同款预取缓存，点播放少一次 fetchPlay */
function storeFirstPlayPrefetch(lineName: string, epUrl: string, pr: Awaited<ReturnType<typeof fetchPlay>>): void {
  if (!pr?.url) return
  const prUrl = typeof pr.url === 'string' ? pr.url : ''
  const prNeedsParse =
    Number(pr?.parse) === 1
    || (!!prUrl && !prUrl.startsWith('/api/') && !/^https?:/i.test(prUrl))
  if (prNeedsParse) return
  putPlayPrefetch(prefetchKey(site, lineName, detailSafeDecode(epUrl)), {
    url: pr.url,
    header: pr.header,
    parse: pr.parse,
    danmaku: typeof pr.danmaku === 'string' ? pr.danmaku : undefined,
    width: pr.width,
    height: pr.height,
  })
}
function maybePrefetchFirstDanmaku(name: string) {
  if (!name) return
  // 看过这部片（哪怕只看到 1 分钟）→ 不预取第 1 集
  if (getProgress({ site, vod_id: item.value?.vod_id || id })) return
  const line = lines.value[activeLine.value]
  const first = line?.episodes?.[0]
  if (!first?.name) return
  /*
   * 延迟 1.5s 再预取：快速浏览多部剧时只有停留的那部真正消耗上游额度；
   * 离开页面时 onBeforeUnmount 会清掉定时器，避免后台积压预取。
   */
  if (prefetchFirstTimer) window.clearTimeout(prefetchFirstTimer)
  const seq = ++prefetchFirstSeq
  prefetchFirstTimer = window.setTimeout(() => {
    prefetchFirstTimer = undefined
    const mySeq = seq
    void (async () => {
      const year = item.value?.vod_year || ''
      const dmPref = readDmSeriesPrefSource(site, item.value?.vod_id || id)
      /*
       * 2026-12-18：详情页首集预取不再只按标题。
       * 先轻量探一次 play：如果线路自带 spider 精确弹幕地址，直接预热
       * `dmu|url` 直取缓存（与播放页命中同一个 key）；没有 spider 或探取
       * 失败才回退按标题预热，保持旧行为不丢。
       */
      try {
        const pr = await fetchPlay(site, line.name, first.url)
        if (detailUnmounted || mySeq !== prefetchFirstSeq) return
        storeFirstPlayPrefetch(line.name, first.url, pr)
        const directDm = resolveDirectDanmakuTarget(pr, window.location.href)
        if (directDm) {
          prefetchDanmaku(name, first.name, year, {
            url: directDm.url,
            via: 'spider',
            header: directDm.header,
            prefer: dmPref,
          })
          return
        }
      } catch {
        if (detailUnmounted || mySeq !== prefetchFirstSeq) return
      }
      if (detailUnmounted || mySeq !== prefetchFirstSeq) return
      prefetchDanmaku(name, first.name, year, { prefer: dmPref })
    })()
  }, 1500)
}

/** 需要解析器的地址（parse=1 或非 http 的播放页地址） */
function inlineNeedsParse(pr: PlayResult): boolean {
  if (pr.parse === 1) return true
  const raw = typeof pr.url === 'string' ? pr.url : ''
  if (raw.startsWith('/api/')) return false
  return !!raw && !/^https?:/i.test(raw)
}

/** 把 play 返回的地址变成 VideoPlayer 能直接吃的地址（与 PlayView.playableSrc 同一套口径） */
function inlinePlayableSrc(pr: PlayResult): string {
  const raw =
    typeof pr.url === 'string'
      ? pr.url
      : Array.isArray(pr.url)
        ? pr.url.find((x) => /^https?:/i.test(x)) || pr.url[0] || ''
        : ''
  if (!raw) return ''
  if (raw.startsWith('/api/')) return `${apiBase().replace(/\/+$/, '')}${raw}`
  const apiRoot = apiBase().replace(/\/+$/, '')
  if (apiRoot && raw.startsWith(apiRoot + '/api/')) return raw
  if (!/^https?:/i.test(raw)) return ''
  return proxyStream(raw, pr.header, { site })
}

function buildInlineDanmakuUrl(pr: PlayResult, epName: string): string {
  const v = item.value
  const name = v?.vod_name || ''
  const year = v?.vod_year || ''
  const directDm = resolveDirectDanmakuTarget(pr, window.location.href)
  if (directDm) {
    return proxyDanmakuByUrl(directDm.url, {
      via: 'spider',
      header: directDm.header,
      fallback: name ? { name, episode: epName, year } : undefined,
    })
  }
  if (!name) return ''
  return proxyDanmaku(name, epName, { year })
}

function recordInlineHistory() {
  const v = item.value
  if (!v) return
  pushHistory(
    {
      site,
      siteName: siteNameOf(site),
      vod_id: v.vod_id || id,
      vod_name: v.vod_name || '',
      vod_pic: v.vod_pic || '',
      vod_remarks: v.vod_remarks || '',
      at: Date.now(),
    },
    { notify: false },
  )
}

function flushInlineProgress(notify = false) {
  if (!inlineActive.value) return
  const v = item.value
  const ep = inlineEp.value
  if (!v || !ep) return
  const pos = Number(inlinePlayerEl.value?.getTime?.() || 0)
  const dur = Number(inlinePlayerEl.value?.getDuration?.() || 0)
  if (!Number.isFinite(pos) || pos < 1) return
  recordInlineHistory()
  saveProgress(
    { site, vod_id: v.vod_id || id },
    {
      pos,
      dur: Number.isFinite(dur) ? dur : 0,
      flag: inlineLine.value?.name || '',
      ep: ep.name,
      epUrl: ep.url,
    },
    { notify },
  )
  historyRev.value++
}

/** 是否允许这一轮内嵌播放恢复到历史进度（从第 1 集看时显式关掉） */
let inlineResumeAllowed = true

/**
 * TV 遥控进详情后，顶部搜索框可能还留着真实 DOM 焦点（输入框）；播放器会把
 * 合成方向键当成"正在输入"忽略，focusFirstCtrlButton 也会因 activeElement 是
 * INPUT 直接放弃，导致小窗播放时方向键唤不出控制栏/浮层。开播前把输入焦点还回页面。
 */
function blurTypingFocus() {
  const ae = document.activeElement as HTMLElement | null
  if (!ae) return
  const tag = ae.tagName
  if (tag === 'INPUT' || tag === 'TEXTAREA' || ae.isContentEditable) {
    try {
      ae.blur()
    } catch {
      /* 忽略 */
    }
  }
}

async function startInline(ep: InlineEpisode, lineIdx = activeLine.value, opts: { noResume?: boolean } = {}) {
  const line = lines.value[lineIdx]
  if (!line) return
  blurTypingFocus()
  clearInlineRecover()
  const idx = line.episodes.findIndex((e) => e.url === ep.url && e.name === ep.name)
  const targetEp = idx >= 0 ? line.episodes[idx] : ep
  // 切集/换线前先把上一集进度落盘，避免 5 秒心跳间隔内的进度丢失
  if (inlineActive.value) flushInlineProgress(true)
  const myEpoch = ++inlineEpoch
  inlineActive.value = true
  inlineLoading.value = true
  inlineResumeAllowed = !opts.noResume
  inlineError.value = ''
  inlineLineIndex.value = lineIdx
  inlineEpIndex.value = idx >= 0 ? idx : 0
  inlineSrc.value = ''
  inlineDanmakuUrl.value = ''
  inlinePlay.value = null
  inlineMuted.value = false
  inlineResumedKey = ''
  clearInlineChromeTimer()
  inlineChromeVisible.value = true
  recordInlineHistory()
  try {
    let pr = await fetchPlay(site, line.name, targetEp.url)
    if (myEpoch !== inlineEpoch) return
    if (inlineNeedsParse(pr)) {
      const rawUrl = typeof pr.url === 'string' ? pr.url : ''
      if (!rawUrl) throw new Error(pr.msg || '该线路未返回播放地址')
      const parsed = await fetchParse(rawUrl, line.name, '', site)
      if (myEpoch !== inlineEpoch) return
      if (!parsed.ok || !parsed.url) {
        throw new Error(parsed.msg || '该线路需要解析，但没有可用解析器')
      }
      pr = { ...pr, parse: 0, url: parsed.url, header: parsed.header || pr.header }
    }
    const src = inlinePlayableSrc(pr)
    if (!src) throw new Error(pr.msg || '未获取到可播放地址')
    inlinePlay.value = pr
    inlineDanmakuUrl.value = buildInlineDanmakuUrl(pr, targetEp.name)
    inlineSrc.value = src
    inlineLoading.value = false
    scheduleInlineChromeHide()
  } catch (e: any) {
    if (myEpoch !== inlineEpoch) return
    inlineLoading.value = false
    inlineSrc.value = ''
    inlineError.value = showSourceErrorToast(e, { fallback: '内嵌播放加载失败，请稍后重试' })
    clearInlineChromeTimer()
    inlineChromeVisible.value = true
  }
}

function stopInline() {
  inlineEpoch++
  clearInlineChromeTimer()
  inlineChromeVisible.value = true
  try {
    inlinePlayerEl.value?.pauseSilent?.()
  } catch {
    /* 播放器已卸载 */
  }
  inlineActive.value = false
  inlineExpanded.value = false
  inlineLoading.value = false
  inlineError.value = ''
  inlineSrc.value = ''
  inlineDanmakuUrl.value = ''
  inlinePlay.value = null
  inlineMuted.value = false
  inlineEpIndex.value = -1
  inlineResumedKey = ''
}

function clearInlineRecover() {
  if (inlineRecoverTimer) {
    window.clearTimeout(inlineRecoverTimer)
    inlineRecoverTimer = 0
  }
  if (inlineRecover.value) inlineRecover.value = null
}

function armInlineRecover() {
  const ep = inlineEp.value
  if (!ep) return
  if (inlineRecoverTimer) window.clearTimeout(inlineRecoverTimer)
  inlineRecover.value = {
    ep: { name: ep.name, url: ep.url },
    lineIdx: inlineLineIndex.value,
    lineName: inlineLine.value?.name || '',
    label: inlineEpLabel.value || ep.name,
  }
  inlineRecoverTimer = window.setTimeout(() => {
    inlineRecoverTimer = 0
    inlineRecover.value = null
  }, 6500)
}

function restoreInline() {
  const r = inlineRecover.value
  if (!r) return
  clearInlineRecover()
  let idx = lines.value.findIndex((l) => l.name === r.lineName)
  if (idx < 0) idx = Math.max(0, Math.min(r.lineIdx, lines.value.length - 1))
  const line = lines.value[idx]
  const ep = line?.episodes?.find((e) => e.url === r.ep.url && e.name === r.ep.name) || r.ep
  if (!line || !ep) return
  haptic(8)
  void startInline(ep, idx)
}

function closeInline() {
  flushInlineProgress(true)
  armInlineRecover()
  stopInline()
}

function onInlineLoaded(ev?: { duration?: number }) {
  const v = item.value
  const ep = inlineEp.value
  if (!v || !ep) return
  wakeInlineChrome()
  const key = `${inlineLineIndex.value}|${ep.url}|${ep.name}`
  if (inlineResumedKey === key) return
  inlineResumedKey = key
  if (!inlineResumeAllowed) return
  const it = getProgress({ site, vod_id: v.vod_id || id }, ep.url, ep.name)
  if (!it || it.pos <= 5) return
  const realDur = Number(ev?.duration) > 0 ? Number(ev?.duration) : 0
  if ((it.dur > 0 && it.pos > it.dur - 10) || (realDur > 0 && it.pos > realDur - 10)) return
  nextTick(() => {
    try {
      inlinePlayerEl.value?.seekTo(it.pos)
      showToast(`已从 ${clock(it.pos)} 继续播放`, { duration: 2000 })
    } catch {
      /* seek 失败不影响播放 */
    }
  })
}

function onInlineProgress(p: { pos: number; dur: number; final: boolean; watched?: number }) {
  const v = item.value
  const ep = inlineEp.value
  if (!v || !ep) return
  if (!Number.isFinite(p.pos) || p.pos < 1) return
  recordInlineHistory()
  saveProgress(
    { site, vod_id: v.vod_id || id },
    {
      pos: p.pos,
      dur: Number.isFinite(p.dur) ? p.dur : 0,
      flag: inlineLine.value?.name || '',
      ep: ep.name,
      epUrl: ep.url,
    },
    { notify: p.final },
  )
  historyRev.value++
}

function onInlineSwitch(i: number) {
  const eps = inlineEpisodes.value
  const next = eps[i]
  if (next) void startInline(next, inlineLineIndex.value)
}

function onInlineLine(name: string) {
  const i = lines.value.findIndex((l) => l.name === name)
  const first = i >= 0 ? lines.value[i]?.episodes?.[0] : null
  if (i >= 0 && first) {
    activeLine.value = i
    epPage.value = 0
    void startInline(first, i)
  }
}

function onInlineEnded() {
  const next = inlineEpisodes.value[inlineEpIndex.value + 1]
  if (next) void startInline(next, inlineLineIndex.value)
}

function onInlineError(payload?: { msg?: string; failure?: { userMessage?: string } }) {
  const msg = payload?.failure?.userMessage || payload?.msg || '内嵌播放失败'
  inlineError.value = normalizeSourceError(msg, { fallback: '内嵌播放失败，请稍后重试' })
  clearInlineChromeTimer()
  inlineChromeVisible.value = true
}

function retryInline() {
  const ep = inlineEp.value
  if (ep) void startInline(ep, inlineLineIndex.value)
  else {
    const first = inlineEpisodes.value[0]
    if (first) void startInline(first, inlineLineIndex.value)
  }
}

function clearInlineChromeTimer() {
  if (!inlineChromeTimer) return
  window.clearTimeout(inlineChromeTimer)
  inlineChromeTimer = 0
}

function inlineChromeFocused(): boolean {
  if (typeof document === 'undefined') return false
  const active = document.activeElement as HTMLElement | null
  if (active && active.closest && active.closest('.detail-inline-actions')) return true
  // tv-nav 的虚拟焦点只加 class、不一定触发原生 focus()，用 class 兜底
  return !!document.querySelector('.detail-inline-actions .meow-tv-focus')
}

function scheduleInlineChromeHide() {
  clearInlineChromeTimer()
  if (!inlineActive.value || inlineExpanded.value || inlineError.value || !inlineSrc.value) return
  inlineChromeTimer = window.setTimeout(() => {
    inlineChromeTimer = 0
    if (inlineActive.value && !inlineExpanded.value && !inlineError.value) {
      // 遥控焦点停在「展开/关闭」上时不能淡出，否则当前焦点会被 visibility:hidden 吞掉
      if (inlineChromeFocused()) {
        scheduleInlineChromeHide()
        return
      }
      inlineChromeVisible.value = false
    }
  }, INLINE_CHROME_IDLE_MS)
}

function wakeInlineChrome() {
  clearInlineChromeTimer()
  inlineChromeVisible.value = true
  scheduleInlineChromeHide()
}

function onInlineChromeActivity() {
  if (!inlineActive.value || inlineExpanded.value) return
  if (!inlineChromeVisible.value) inlineChromeVisible.value = true
  scheduleInlineChromeHide()
}

function onInlineChromeKeydown(ev: KeyboardEvent) {
  if (!inlineActive.value || inlineExpanded.value) return
  const target = ev.target as HTMLElement | null
  const tag = target?.tagName || ''
  if (tag === 'INPUT' || tag === 'TEXTAREA' || target?.isContentEditable) return
  if (!inlineChromeVisible.value) inlineChromeVisible.value = true
  scheduleInlineChromeHide()
}

function enableInlineSound() {
  inlineMuted.value = false
  inlinePlayerEl.value?.unmute()
}

/** 小窗 → 全屏：复用同一个 VideoPlayer（只切外层容器 CSS），不取址、不重载、不断弹幕 */
function expandInline() {
  if (!inlineActive.value || !inlineSrc.value) return
  inlineExpanded.value = true
}

function collapseInline() {
  inlineExpanded.value = false
}

/** 错误态兜底：内嵌播不出来时仍可去完整播放页走解析/换线/诊断 */
function openFullPlayPage() {
  const ep = inlineEp.value
  if (!ep) return
  const line = inlineLine.value
  flushInlineProgress(true)
  clearInlineRecover()
  stopInline()
  goFullPlay(ep, line || undefined)
}

const inlinePageBackWin = window as unknown as { __meowTvPageBack?: () => boolean }
let inlinePrevPageBack: (() => boolean) | undefined

function handleInlinePageBack(): boolean {
  if (!inlineExpanded.value) return false
  collapseInline()
  return true
}

/** 全屏时把返回键优先用于「收回小窗」；收回/卸载时恢复原页面级拦截器 */
function syncInlinePageBack() {
  if (typeof window === 'undefined') return
  if (inlineExpanded.value) {
    if (inlinePageBackWin.__meowTvPageBack !== handleInlinePageBack) {
      inlinePrevPageBack = inlinePageBackWin.__meowTvPageBack
      inlinePageBackWin.__meowTvPageBack = handleInlinePageBack
      window.dispatchEvent(new Event('meow:tv-pageback'))
    }
    return
  }
  if (inlinePageBackWin.__meowTvPageBack === handleInlinePageBack) {
    inlinePageBackWin.__meowTvPageBack = inlinePrevPageBack
    inlinePrevPageBack = undefined
    window.dispatchEvent(new Event('meow:tv-pageback'))
  }
}
function onInlineExpandedChange(on: boolean) {
  if (typeof document !== 'undefined') {
    document.documentElement.classList.toggle('meow-inline-expanded', on)
  }
  if (on) setDetailMobileNavQuiet(false)
  clearInlineChromeTimer()
  inlineChromeVisible.value = true
  if (!on) scheduleInlineChromeHide()
  syncInlinePageBack()
}
watch(inlineExpanded, onInlineExpandedChange)

function onDetailBack() {
  if (inlineExpanded.value) collapseInline()
  else if (inlineActive.value) closeInline()
  else router.back()
}

function goFullPlay(ep: InlineEpisode, line = lines.value[activeLine.value]) {
  /*
   * 飞牛 App：点播放就顺手进全屏，进播放页后 App 自绘的标题栏/状态栏已经没了
   * （对齐影视"点开即全屏"的观感）。
   *
   * 为什么必须在**这里**：`requestFullscreen()` 要求 user activation，等播放页
   * 挂载时手势早用完了，那时调必然 NotAllowedError。点击 → 全屏 → router.push
   * 都在同一次手势链里，全屏状态挂在 document 上，跨路由不会丢。
   * 判据与实测见 `compat/shell.ts` 的 `isFnosAppWebView()`。
   * 失败一律沉默：拿不到全屏还有播放页自己的伪全屏兜底。
   */
  if (isFnosAppWebView() && !document.fullscreenElement) {
    void document.documentElement.requestFullscreen().catch(() => {})
  }
  router.push({
    name: 'play',
    params: { site },
    query: {
      flag: line?.name || '',
      // vue-router 会自己做一次编码，这里不要再手动 encode
      id: ep.url,
      name: item.value?.vod_name || '',
      ep: ep.name,
      // 影片 id：播放页用它补剧集表、记录续播进度
      vod: item.value?.vod_id || '',
      // 年份：同名不同年的剧（三体 2022 动画 / 2023 剧版）靠它选对弹幕候选。
      // 只喂弹幕打分，不参与别的判断；源站没给就传空串。
      year: item.value?.vod_year || '',
      // 把整条线路的剧集带过去，播放页据此自动连播
      list: JSON.stringify(line?.episodes || []),
    },
  })
}

function play(ep: { name: string; url: string }, opts?: { noResume?: boolean }) {
  if (inlineEnabled.value) {
    void startInline(ep, activeLine.value, opts)
    return
  }
  const line = lines.value[activeLine.value]
  goFullPlay(ep, line)
}

/** 找到第一集，用于"立即播放" / "从第 1 集看"（内嵌时明确从头开始） */
function playFirst() {
  const line = lines.value[activeLine.value]
  const ep = line?.episodes?.[0]
  if (ep) play(ep, { noResume: true })
}

/**
 * 详情有、线路为空时，"去其它源搜索"用的片名。
 *
 * <p><b>为什么现在必须有这个出口</b>（2026-11-05 用户报）：豆瓣原生源的
 * `vod_play_from` **恒空** —— 它的详情页只有简介/演员/评分，本来就不提供
 * 播放地址。于是"有详情、无线路"从边缘情况变成了豆瓣的**主路径**：
 * 每张豆瓣海报点进来都是死路，「立即播放」灰着，只能自己返回再手打片名。
 *
 * <p>片名取值：详情里的 `vod_name` 优先（最准），其次路由 query 的 `name`
 * （列表入口带上来的）。
 */
/** 集名 → 集号（"第03集" → 3；解析不到返回 0，进度条那里就只显示总数） */
function epNoOf(name: string): number {
  const m = /(\d{1,4})/.exec(name || '')
  if (!m) return 0
  const n = Number(m[1])
  return Number.isFinite(n) ? n : 0
}

const searchTitle = computed(() =>
  String(item.value?.vod_name || route.query.name || '').trim(),
)

/**
 * 去聚合搜索页搜同名片。
 *
 * <p>用 `push` 而不是 `replace`：详情页本身是有内容的（简介/演员），
 * 用户可能只是想先看看资料，再决定去哪个源 —— 返回键该能回到这一页。
 * 只有"详情都拿不到"（整页空白）那条路径才用 replace。
 */
/**
 * 豆瓣演职员头卡（2026-11-30）。
 *
 * <p>CatVod 契约的 `vod_actor` 只有名字串，没有头像 —— 只有豆瓣上游
 * （frodo /movie/{id}）才有。宿主代理一次，前端只对豆瓣源显示头像条，
 * 其他源仍用「主演：…」文本（拿不到头像，硬做只会是一排灰圈）。
 */
/** 豆瓣顺带给的类型/片长/语言（只有豆瓣源有，其他源留空） */
const creditMeta = ref<{ genre: string; duration: string; language: string }>({
  genre: '',
  duration: '',
  language: '',
})
/** 豆瓣 /credits 返回的演员卡数据（真实头像 + 角色 + id）；其他源退回 vod_actor 名字卡 */
const creditActors = ref<DoubanCreditActor[]>([])
/** 正在拉豆瓣演员资料（首开且没有 vod_actor 名字兜底时显示骨架，避免演员区晚几秒突然顶出来） */
const creditsLoading = ref(false)
/** 演员 / 推荐 / 资料本地 SWR 新鲜期：与宿主内存缓存口径一致，过期仍先展示旧值再静默刷新 */
const CREDITS_SWR_TTL_MS = 10 * 60 * 1000
const RECOMMEND_SWR_TTL_MS = 30 * 60 * 1000
const PERSON_SWR_TTL_MS = 12 * 60 * 60 * 1000

type ActorCard = {
  key: string
  id?: string
  name: string
  avatar: string
  role: string
}

function splitActorNames(raw: unknown): string[] {
  const s = String(raw || '')
    .replace(/<[^>]+>/g, '')
    .replace(/\[[^\]]*\]/g, ' ')
  const out: string[] = []
  const seen = new Set<string>()
  for (const piece of s.split(/[\/,，、|;；]+/)) {
    const name = piece.replace(/\s+/g, ' ').trim()
    if (!name || name.length > 40 || seen.has(name)) continue
    seen.add(name)
    out.push(name)
  }
  return out
}

const actorCards = computed<ActorCard[]>(() => {
  if (creditActors.value.length) {
    return creditActors.value
      .filter((a) => a && a.name)
      .slice(0, 24)
      .map((a, i) => ({
        key: a.id ? `id:${a.id}` : `name:${a.name}:${i}`,
        id: a.id || '',
        name: a.name,
        avatar: a.avatar || '',
        role: a.role && a.role !== '演员' ? a.role : '',
      }))
  }
  if (biliUgcId.value) return []
  return splitActorNames(item.value?.vod_actor)
    .slice(0, 12)
    .map((name, i) => ({ key: `name:${name}:${i}`, name, avatar: '', role: '' }))
})

function onCastAvatarError(ev: Event): void {
  const img = ev.target as HTMLElement | null
  if (img) img.style.display = 'none'
}

let creditSeq = 0

/**
 * 演员卡数据：豆瓣原生源直接按 id 取 /credits；其他源（CMS/聚合）
 * 按片名 + 年份在豆瓣匹配条目再取——否则只有 vod_actor 名字串，卡片永远是一排
 * 首字灰圈，既没有头像也没有角色。匹配不到时仍保留首字名字卡兜底。
 */
function applyCreditsData(r: DoubanCredits): void {
  creditMeta.value = {
    genre: String(r.genre || ''),
    duration: String(r.duration || ''),
    language: String(r.language || ''),
  }
  if (Array.isArray(r.actors)) {
    creditActors.value = r.actors
      .filter((a) => a && String(a.name || '').trim())
      .map((a) => ({
        id: a.id ? String(a.id) : '',
        name: String(a.name).trim(),
        avatar: String(a.avatar || ''),
        role: String(a.role || ''),
      }))
  }
}

async function loadCredits() {
  const seq = ++creditSeq
  creditActors.value = []
  creditMeta.value = { genre: '', duration: '', language: '' }
  creditsLoading.value = false
  if (isBiliSite.value) return
  const vid = String(item.value?.vod_id || id || '').trim()
  const title = String(item.value?.vod_name || '').trim()
  const year = String(item.value?.vod_year || item.value?.vod_pubdate || '').slice(0, 4)
  const isDoubanId = site === 'Douban' && /^\d{4,12}$/.test(vid)
  if (!isDoubanId && !title) return
  const cacheKey = isDoubanId ? `credits:id:${vid}` : `credits:title:${title}|${year}`
  const cached = readDoubanSwr<DoubanCredits>(cacheKey)
  if (cached && cached.data && cached.data.ok) {
    applyCreditsData(cached.data)
    if (Date.now() - cached.at < CREDITS_SWR_TTL_MS) return
  } else {
    creditsLoading.value = true
  }
  try {
    const r = isDoubanId
      ? await fetchDoubanCredits(vid)
      : await fetchDoubanCredits({ title, year })
    if (seq !== creditSeq || !r) return
    if (r.ok) {
      applyCreditsData(r)
      writeDoubanSwr(cacheKey, r)
    } else if (!cached) {
      applyCreditsData(r)
    }
  } catch {
    /* 拉不到就保持已有缓存/文本/名字卡形态，不影响详情页 */
  } finally {
    if (seq === creditSeq) creditsLoading.value = false
  }
}

// ---------------------------------------------------------------- 相关推荐（豆瓣条目）

/**
 * 相关推荐（2027-01-01，对齐 CatTV 的相关推荐栏）：
 * - 豆瓣源：直接用条目 id 取 /recommendations；
 * - 其他源：宿主按片名+年份在豆瓣匹配条目再取推荐；匹配不到就整块不渲染。
 * 与 B 站 UGC 的相关推荐（fetchBiliRelated，懒加载）互不抢占：B 站详情不走这里。
 */
const recItems = ref<VodItem[]>([])
const recLoading = ref(false)
let recSeq = 0
let recLoadedFor = ''

async function loadRecommend() {
  const v = item.value
  if (!v || isBiliSite.value) {
    recItems.value = []
    recLoading.value = false
    return
  }
  const vid = String(v.vod_id || id || '').trim()
  const title = String(v.vod_name || '').trim()
  if (!title && !(site === 'Douban' && /^\d{4,12}$/.test(vid))) {
    recItems.value = []
    return
  }
  const key = `${site}|${vid}|${title}`
  if (recLoadedFor === key) return
  recLoadedFor = key
  const seq = ++recSeq
  const year = String(v.vod_year || v.vod_pubdate || '').slice(0, 4)
  const directId = site === 'Douban' && /^\d{4,12}$/.test(vid)
  const cacheKey = directId ? `recommend:id:${vid}` : `recommend:title:${title}|${year}`
  const cached = readDoubanSwr<{ items?: VodItem[] }>(cacheKey)
  if (cached && cached.data && Array.isArray(cached.data.items)) {
    recItems.value = cached.data.items.slice(0, 12)
    recLoading.value = false
    if (Date.now() - cached.at < RECOMMEND_SWR_TTL_MS) return
  } else {
    recItems.value = []
    recLoading.value = true
  }
  try {
    const r = directId
      ? await fetchDoubanRecommend({ id: vid })
      : await fetchDoubanRecommend({ title, year })
    if (seq !== recSeq) return
    if (r && r.ok && Array.isArray(r.items)) {
      const items = r.items.slice(0, 12)
      recItems.value = items
      writeDoubanSwr(cacheKey, { items })
    } else if (!cached) {
      recItems.value = []
    }
  } catch {
    if (seq === recSeq && !cached) recItems.value = []
  } finally {
    if (seq === recSeq) recLoading.value = false
  }
}

function openRecommend(v: VodItem): void {
  const rid = String(v.vod_id || '').trim()
  if (!rid) return
  void router.push({ name: 'detail', params: { site: 'Douban', id: rid }, query: { name: v.vod_name || '' } })
}

// ---------------------------------------------------------------- 演员资料弹层

const actorSheet = ref<ActorCard | null>(null)
const actorSheetPerson = ref<{
  name?: string
  latin?: string
  avatar?: string
  shortInfo?: string
  meta?: string[][]
} | null>(null)
const actorSheetLoading = ref(false)
let actorSheetSeq = 0

const backWin = window as unknown as { __meowTvConsumeBack?: (() => boolean) | null }
let modalBackPrev: (() => boolean) | null = null
let modalBackFn: (() => boolean) | null = null

function pushModalBack(fn: () => boolean): void {
  modalBackPrev = backWin.__meowTvConsumeBack || null
  modalBackFn = fn
  backWin.__meowTvConsumeBack = fn
}

function popModalBack(fn: () => boolean): void {
  if (modalBackFn === fn && backWin.__meowTvConsumeBack === fn) {
    backWin.__meowTvConsumeBack = modalBackPrev
  }
  if (modalBackFn === fn) {
    modalBackFn = null
    modalBackPrev = null
  }
}

const actorSheetBackHandler = (): boolean => {
  closeActorSheet()
  return true
}

function openActorSheet(a: ActorCard): void {
  actorSheet.value = a
  actorSheetPerson.value = null
  actorSheetLoading.value = false
  const seq = ++actorSheetSeq
  pushModalBack(actorSheetBackHandler)
  if (a.id) {
    const cacheKey = `person:${a.id}`
    const cached = readDoubanSwr<DoubanPerson>(cacheKey)
    const cacheOk = !!(cached && cached.data && cached.data.ok)
    if (cacheOk && cached) {
      actorSheetPerson.value = cached.data
      if (Date.now() - cached.at < PERSON_SWR_TTL_MS) {
        focusTvSelector('[data-detail-sheet-first]', 80)
        return
      }
    } else {
      actorSheetLoading.value = true
    }
    void fetchDoubanPerson(a.id)
      .then((p) => {
        if (seq !== actorSheetSeq || !actorSheet.value) return
        if (p && p.ok) {
          actorSheetPerson.value = p
          writeDoubanSwr(cacheKey, p)
        }
      })
      .catch(() => {
        /* 拿不到详细资料时仍展示卡片上已有的头像/姓名 */
      })
      .finally(() => {
        if (seq === actorSheetSeq) actorSheetLoading.value = false
      })
  }
  focusTvSelector('[data-detail-sheet-first]', 80)
}

function closeActorSheet(restoreFocus = true): void {
  if (!actorSheet.value) return
  const key = actorSheet.value.key
  actorSheet.value = null
  actorSheetPerson.value = null
  actorSheetSeq++
  actorSheetLoading.value = false
  popModalBack(actorSheetBackHandler)
  if (restoreFocus) focusTvSelector(`[data-cast-key="${key.replace(/"/g, '\\"')}"]`, 80)
}

/** 全部演员弹层（2027-01-01）：演员多时横向栏只露出前几位，给一个完整网格出口 */
const allCastOpen = ref(false)
const allCastBackHandler = (): boolean => {
  closeAllCast()
  return true
}

function openAllCast(): void {
  if (!actorCards.value.length) return
  allCastOpen.value = true
  pushModalBack(allCastBackHandler)
  focusTvSelector('[data-all-cast-sheet] [data-actor-key]', 80)
}

function closeAllCast(restoreFocus = true): void {
  if (!allCastOpen.value) return
  allCastOpen.value = false
  popModalBack(allCastBackHandler)
  if (restoreFocus) focusTvSelector('[data-all-cast-trigger]', 80)
}

function openActorFromAllCast(a: ActorCard): void {
  closeAllCast(false)
  openActorSheet(a)
}

function searchActorWorks(): void {
  const name = actorSheet.value?.name || ''
  closeActorSheet(false)
  if (!name) return
  void router.push({ name: 'search', query: { wd: name } })
}
/** 从搜索页点进来的详情，返回时直接退回原搜索页（不新建一层搜索路由） */
function cameFromSearch(): boolean {
  try {
    const back = (window.history.state as { back?: string } | null)?.back || ''
    return back === '/search' || back.startsWith('/search?') || back.startsWith('/search/')
  } catch {
    return false
  }
}
function searchOtherSources() {
  const t = searchTitle.value
  if (!t) return
  if (cameFromSearch()) {
    router.back()
    return
  }
  void router.push({ name: 'search', query: { wd: t } })
}

/**
 * 「其他源」清单：无播放源时直接列出**能播的同名片**，不再把用户踢到搜索页
 * 自己翻（2026-11-30）。
 *
 * <p><b>数据从哪来</b>：聚合搜索后端已经按片名分组（`SearchGroup.sources[]`，
 * 每条带 site / vod_id / remarks），所以这里不需要新接口 —— 跑一次聚合搜索，
 * 取「片名归一化后相等」那一组，按源去重即可。
 *
 * <p><b>为什么拿到就停</b>：用户要的是"哪些源能看"，不是完整结果集。第一个
 * 快照里有匹配组就渲染，不必等 56 个源全跑完（实测首屏 0.3~1.0 秒）。
 * 最多等 9 秒，超时用已拿到的部分。
 */
const otherSources = ref<Candidate[]>([])
const otherState = ref<'idle' | 'loading' | 'done'>('idle')
/** 聚合仍在后台补充其他源（列表已先显示时给一句「仍在查找」） */
const otherScanning = ref(false)
let otherSeq = 0
/** 详情页自己起的聚合任务（卸载时要取消；复用的搜索页任务不能取消） */
let otherTaskId = ''
let otherOwnsTask = false

function normTitle(s: string): string {
  return (s || '').replace(/[\s·:：,，.。\-—_()（）\[\]【】]/g, '').toLowerCase()
}

/** 优先完全同名，其次互相包含（源站常带「2026」「全26集」后缀） */
function pickGroup(groups: SearchGroup[], wd: string): SearchGroup | null {
  const n = normTitle(wd)
  if (!n) return null
  return (
    groups.find((g) => normTitle(g.vod_name) === n) ||
    groups.find((g) => normTitle(g.vod_name).includes(n)) ||
    groups.find((g) => n.includes(normTitle(g.vod_name))) ||
    null
  )
}

/** 同一个源只留一条（多线路/多清晰度会在 sources 里重复出现同一个 site） */
function dedupeBySite(list: Candidate[]): Candidate[] {
  const seen = new Set<string>()
  const out: Candidate[] = []
  for (const c of list) {
    if (!c.site || seen.has(c.site)) continue
    seen.add(c.site)
    out.push(c)
  }
  // 有备注（集数/状态）的排前面，用户判断"全不全"就看这个
  return out.sort((a, b) => Number(!!b.remarks) - Number(!!a.remarks))
}

function applyOtherSnap(snap: any, wd: string): boolean {
  const groups = (snap.groups || []) as SearchGroup[]
  const hit = pickGroup(groups, wd)
  if (hit && hit.sources?.length) {
    const have = new Set(otherSources.value.map((c) => c.site))
    const add = dedupeBySite(hit.sources).filter((c) => !have.has(c.site))
    if (add.length) otherSources.value = [...otherSources.value, ...add]
    // 先有就先显示；后台继续补，otherScanning 控制「仍在查找」提示
    if (otherSources.value.length) otherState.value = 'done'
  }
  return !!snap.done
}

/**
 * 「换源」弹层与无源清单共用同一份聚合搜索会话；换到另一部片时把旧清单清掉，
 * 否则会把上一部的站点列给用户。
 */
let otherKey = ''
function syncOtherKey(): void {
  const k = `${site}|${id}|${searchTitle.value}`
  if (otherKey === k) return
  otherKey = k
  otherSeq++
  if (otherOwnsTask && otherTaskId) void cancelSearch(otherTaskId)
  otherTaskId = ''
  otherOwnsTask = false
  otherScanning.value = false
  otherSources.value = []
  otherState.value = 'idle'
}

async function loadOtherSources() {
  const wd = searchTitle.value
  if (!wd) return
  syncOtherKey()
  if (otherState.value !== 'idle') return
  otherState.value = 'loading'
  otherScanning.value = true
  const seq = ++otherSeq
  otherTaskId = ''
  otherOwnsTask = false
  /*
   * 2026-12-06：改成**边搜边补**。
   *
   * 原实现第一次命中「某个源有结果」就 return，聚合还在后台跑剩下的源 ——
   * 用户看到的结果永远只有最先返回的那一个（用户实报「只显示一个」）。
   * 现在：命中先渲染，with 继续轮询快照，新站逐个追加；顺序保持稳定
   * （先到的在前，后到的追加），避免 TV 上焦点框跟着重排跳。
   *
   * 截止时间 20s：聚合本身慢，9s 常把后半程源砍掉；快照是本地读，
   * 400ms 一次的成本可以忽略。snap.done 会提前退出。
   */
  const deadline = Date.now() + 20_000
  let taskDone = false
  try {
    let taskId = ''
    let snap: any = null
    /*
     * 从搜索页点进来时，搜索页的聚合任务可能还在跑或刚收尾：
     * 直接接上同一个 taskId 的快照，不再 startSearch 抢走/作废旧任务。
     */
    const reusable = getReusableSearchSession()
    if (reusable) {
      try {
        const first = await fetchSearchSnapshot(reusable.taskId)
        if (seq !== otherSeq) return
        const groups = (first as { groups?: SearchGroup[] }).groups || []
        const hit = pickGroup(groups, wd)
        if (hit && hit.sources?.length) {
          taskId = reusable.taskId
          snap = first
        }
      } catch {
        /* 会话已过期（后端 prune/重启）：退回自己起搜索 */
      }
    }
    if (!taskId) {
      const task = await startSearch(wd, getPrefs().searchThreads)
      if (seq !== otherSeq) return
      taskId = task.taskId
      otherTaskId = taskId
      otherOwnsTask = true
      snap = await fetchSearchSnapshot(taskId)
      if (seq !== otherSeq) return
    } else {
      otherTaskId = taskId
      otherOwnsTask = false
    }
    while (Date.now() < deadline) {
      if (seq !== otherSeq) return
      if (!snap) {
        snap = await fetchSearchSnapshot(taskId)
        if (seq !== otherSeq) return
      }
      if (applyOtherSnap(snap, wd)) {
        taskDone = true
        break
      }
      /*
       * 有结果后把轮询降频（400ms → 800ms）：列表已经在屏上了，没必要
       * 每秒 2.5 次读快照；20s 窗口里请求数从约 50 降到约 30。
       * 快照是读后端内存（本地 HTTP，不重新打源站），低端设备也几乎无感。
       */
      await new Promise((r) => setTimeout(r, otherState.value === 'done' ? 800 : 400))
      if (seq !== otherSeq) return
      try {
        snap = await fetchSearchSnapshot(taskId)
      } catch {
        break
      }
    }
  } catch {
    /* 搜索失败就退回「去搜索」按钮，不影响详情本身 */
  } finally {
    if (seq === otherSeq) {
      // 详情自己起、但到截止时间还没跑完的任务：卸载/收尾时取消，不再后台空转
      if (otherOwnsTask && otherTaskId && !taskDone) void cancelSearch(otherTaskId)
      otherState.value = 'done'
      otherScanning.value = false
      otherOwnsTask = false
      otherTaskId = ''
    }
  }
}

/** 跳到某个源的详情页（同片、可播） */
function goOtherSource(c: Candidate) {
  void router.push({
    name: 'detail',
    params: { site: c.site, id: c.vod_id },
    query: { name: searchTitle.value },
  })
}

/**
 * 换源弹层（2027-01-02，对齐 CatTV「换源」区）：当前源线路不好用 / 想找更全的源时，
 * 不必先退出去搜索页；按片名跑一次已有的聚合搜索，把同名分组里的其他站点列出来，
 * 点一下直达该源详情。无播放源时的「其他源清单」继续复用同一份数据。
 */
const sourceSheetOpen = ref(false)
const sourceSheetBackHandler = (): boolean => {
  closeSourceSheet()
  return true
}

/** 弹层里不重复列当前源；按站点去重已在 loadOtherSources 里做过 */
const otherSourceCandidates = computed(() =>
  otherSources.value.filter((c) => c && c.site && c.site !== site),
)

function openSourceSheet(): void {
  if (!searchTitle.value) return
  syncOtherKey()
  sourceSheetOpen.value = true
  pushModalBack(sourceSheetBackHandler)
  void loadOtherSources()
  focusTvSelector('[data-detail-sheet-first]', 80)
}

function closeSourceSheet(restoreFocus = true): void {
  if (!sourceSheetOpen.value) return
  sourceSheetOpen.value = false
  popModalBack(sourceSheetBackHandler)
  if (restoreFocus) focusTvSelector('[data-source-sheet-trigger]', 80)
}

function pickOtherSource(c: Candidate): void {
  closeSourceSheet(false)
  goOtherSource(c)
}

function sourceSearchAll(): void {
  closeSourceSheet(false)
  searchOtherSources()
}

/**
 * 上次看到哪一集。
 *
 * 直接读历史条目而不是 `getProgress()`：后者只返回秒数，
 * 续播还需要知道"是哪一集"，而这信息在条目上是 `ep` / `ep_url`。
 *
 * 按集名在当前线路里找而不是按 url——用户可能换过线路，
 * url 必然变了，但集名（「第03集」）在各线路间通常一致。
 * 名字对不上就放弃续播：宁可从第一集开始，也不要跳到一个不存在的集。
 *
 * <h3>跨源兜底（2026-11-16）</h3>
 *
 * A 源失效换 B 源时 `site` / `vod_id` 全变，上面的同源查找必然落空。
 * 此时按**归一化片名完全相等**找同剧在其他源上的记录，再用**集号**定位
 * 同一集——三个真实源实测集名是 `第01集`(AppYQK) / `01 [1080P]`(Gz360) /
 * `1`(Gulu)，集名比较在这里必然失败，只有数字能对上。
 *
 * 已知取舍：同名不同物（解说版/粤语版/深度解读）靠"归一化后完全相等"挡掉；
 * 片长不同的剪辑版会把 pos 带过去，交给播放页用**真实时长**再校验一次。
 */
const lastWatched = computed(() => {
  void historyRev.value
  const v = item.value
  if (!v) return null
  const myVod = v.vod_id || id
  const eps = lines.value[activeLine.value]?.episodes || []
  if (!eps.length) return null

  // ① 本片自己的历史（同 site + vod_id）
  const own = listHistory().find((x) => x.site === site && x.vod_id === myVod)
  if (own && typeof own.pos === 'number' && own.pos >= 1 && own.ep_at) {
    const ep =
      (own.ep ? eps.find((e) => e.name === own.ep) : undefined) ||
      eps.find((e) => e.url === own.ep_url)
    if (ep) return { ep, pos: own.pos, dur: typeof own.dur === 'number' ? own.dur : 0, label: own.ep || ep.name, flag: own.flag || '', from: '' }
  }

  // ② 跨源兜底：片名归一化相等 + 集号对得上
  for (const it of findHistoryByTitle(v.vod_name || '')) {
    if (it.site === site && it.vod_id === myVod) continue
    if (typeof it.pos !== 'number' || it.pos < 1) continue
    const want = episodeNumber(it.ep || '')
    if (!want) continue
    const ep = eps.find((e) => episodeNumber(e.name) === want)
    if (!ep) continue
    // flag 留空：B 源用自己的线路，套 A 源的线路名没有意义
    return { ep, pos: it.pos, dur: typeof it.dur === 'number' ? it.dur : 0, label: ep.name, flag: '', from: it.siteName || it.site }
  }
  return null
})

/** 继续上次那一集 */
function playResume() {
  const r = lastWatched.value
  if (r) play(r.ep)
}

// ---------------------------------------------------------------- 竖屏底部「继续看」常驻条（2027-01-01）
// 手机/竖屏往下滑到演员、推荐、评论时，主按钮早已滚出视口；
// 复用 showCompact（片名滚出顶栏）作为触发条件，只在竖屏且未内嵌播放时由 CSS 显示。
const mobileResumeTitle = computed(() => (lastWatched.value ? `继续看 ${inlineEpDisplayName(lastWatched.value.label)}` : '立即播放'))
const mobileResumeSub = computed(() => {
  const lw = lastWatched.value
  if (lw) {
    const parts = [`看到 ${clock(lw.pos)}`]
    const epNo = epNoOf(lw.label)
    if (epCount.value > 1 && epNo) parts.push(`${epNo}/${epCount.value}`)
    if (lw.from) parts.push(`来自 ${lw.from}`)
    return parts.join(' · ')
  }
  const ep = lines.value[activeLine.value]?.episodes?.[0]?.name || ''
  if (!ep) return `共 ${epCount.value} 集`
  const epNo = epNoOf(ep)
  const label = epNo ? `第 ${epNo} 集` : ep
  return epCount.value > 1 ? `${label} · 共 ${epCount.value} 集` : label
})
function onMobileResumeClick(): void {
  if (!lines.value.length) return
  haptic(8)
  if (lastWatched.value) playResume()
  else playFirst()
}

// 内嵌小窗播放中，详情页主按钮同步变成「全屏播放 / 正在加载 / 重试播放」，
// 不再一边小窗播着、下面还挂着亮绿色「立即播放」让人误以为要点两次。
const primaryPlayLabel = computed(() => {
  if (inlineActive.value) {
    if (inlineLoading.value) return '正在加载…'
    if (inlineError.value) return '重试播放'
    return '全屏播放'
  }
  if (lastWatched.value) return `继续看 ${inlineEpDisplayName(lastWatched.value.label)}`
  return '立即播放'
})
const primaryPlayDisabled = computed(() => inlineActive.value && inlineLoading.value)
const primaryPlayTitle = computed(() => {
  if (inlineActive.value) {
    if (inlineLoading.value) return '正在获取播放地址'
    if (inlineError.value) return '重新尝试获取播放地址'
    return '全屏播放（当前进度与弹幕连续，不重新加载）'
  }
  const lw = lastWatched.value
  if (!lw) return ''
  return lw.from ? `从 ${clock(lw.pos)} 继续（上次在 ${lw.from} 看的）` : `从 ${clock(lw.pos)} 继续`
})
function onPrimaryPlay(): void {
  if (inlineActive.value) {
    if (inlineLoading.value) return
    if (inlineError.value) {
      retryInline()
      return
    }
    expandInline()
    return
  }
  if (lastWatched.value) playResume()
  else playFirst()
}

// ---------------------------------------------------------------- 缓存整季

/**
 * 整季缓存的进行态。
 *
 * <p>必须先逐集走一次 `play` 拿真实媒体地址：详情页给的是**播放页地址**，
 * 而缓存是按 URL 抓分片的。拿当前集地址套到每一集会下出同一个文件
 * （源站给的是带签名的独立地址）。
 *
 * <p>需要解析器的集跳过而不是硬塞：解析出的地址通常带时效，
 * 存下来的分片过几小时就播不了。这条与 PlayView 的 downloadAll 口径一致。
 */
const cacheBusy = ref(false)
const cacheMsg = ref('')
const cacheBatchId = ref('')

const epCount = computed(() => lines.value[activeLine.value]?.episodes?.length || 0)

/**
 * 视口宽度（响应式）：长集名网格要按"横屏最少两列"重算。
 *
 * <p>不用 CSS 断点单独解决：列宽是 JS 按集名长度算出来的 inline style，
 * 纯 CSS 断点改不了它。只用 `isWideLayout()` 读一次也不行 —— 转屏/分屏
 * 时 width 变了但 computed 没有依赖，会一直停在转屏前的列数。
 */
const viewportW = ref(typeof window === 'undefined' ? 0 : window.innerWidth)
function onEpViewportResize() {
  viewportW.value = window.innerWidth
}

/**
 * 选集分段（2026-11-04 用户要求：集数过多时按 100 集分段）。
 *
 * <p>为什么必须分段 + 内部滚动：短剧/长剧动辄 100~300 集，整季一次性铺开
 * 会把整页撑到几千像素高 —— 用户想点第 200 集得先滚过 199 个按钮，
 * 而 TV 上遥控器还要一格一格移焦点。
 *
 * <p>分段后每屏最多 100 格（约 10 行），选集区自己滚，页面不动。
 */
const EP_PAGE_SIZE = 100
/** 当前选集分段下标（0 = 第 1-100 集） */
const epPage = ref(0)
/**
 * 全部剧集面板倒序开关（2027-01-01，对齐 CatTV EpisodeRow 的正/倒序切换）：
 * 只影响「全部剧集」弹层的展示顺序；货架、播放、进度记录仍按源原始顺序。
 */
const epReverse = ref(false)
/** 选集滚动容器：切换分段后要滚回顶部、TV 上还要把焦点交给首集 */
const epScrollEl = ref<HTMLElement | null>(null)
const epPages = computed(() => Math.max(1, Math.ceil(epCount.value / EP_PAGE_SIZE)))
/** 当前分段的展示区间（按当前正/倒序计算） */
const epRange = computed(() => {
  const start = epPage.value * EP_PAGE_SIZE
  return { start, end: Math.min(start + EP_PAGE_SIZE, epCount.value) }
})
/** 当前分段里的剧集（展示顺序） */
const epSlice = computed(() => {
  const all = lines.value[activeLine.value]?.episodes || []
  const ordered = epReverse.value ? all.slice().reverse() : all
  return ordered.slice(epRange.value.start, epRange.value.end)
})

/** 当前分段第 displayOffset 个格子对应的源原始集下标（播放/高亮/新集都按原始下标） */
function epOriginalIndex(displayOffset: number): number {
  if (!epCount.value) return 0
  const pos = epRange.value.start + displayOffset
  return epReverse.value ? Math.max(0, epCount.value - 1 - pos) : pos
}

/** 源原始集下标 → 展示顺序位置 */
function epDisplayPosition(originalIndex: number): number {
  if (!epCount.value) return 0
  return epReverse.value ? Math.max(0, epCount.value - 1 - originalIndex) : originalIndex
}

/** 分段胶囊文字：倒序时仍显示该段包含的原始集号区间（如 107-206） */
function epPageRangeLabel(page: number): string {
  const start = page * EP_PAGE_SIZE
  const end = Math.min(start + EP_PAGE_SIZE, epCount.value) - 1
  if (!epReverse.value) return `${start + 1}-${end + 1}`
  return `${epCount.value - end}-${epCount.value - start}`
}

// ---------------------------------------------------------------- 选集货架（2027-01-01）

/**
 * 详情页默认只展示「正在看 / 上次看到」附近的一排选集卡（对齐 CatTV EpisodeRow），
 * 完整 100+ 集网格收进「全部剧集」面板。这样首屏不再被几十个数字格淹没，
 * 横屏播放时右栏也只占一行高度，不再把详情卡挤出视口。
 */
const SHELF_MAX = 9
const shelfEl = ref<HTMLElement | null>(null)

/** 货架的中心：正在内嵌播放的那一集 > 上次看到的那一集 > 第 1 集 */
const shelfAnchorIndex = computed(() => {
  const eps = lines.value[activeLine.value]?.episodes || []
  if (!eps.length) return 0
  if (inlineActive.value && inlineLineIndex.value === activeLine.value && inlineEpIndex.value >= 0) {
    return Math.max(0, Math.min(inlineEpIndex.value, eps.length - 1))
  }
  const lw = lastWatched.value
  if (lw) {
    const i = eps.findIndex((e) => e.url === lw.ep.url && e.name === lw.ep.name)
    if (i >= 0) return i
  }
  return 0
})

/** 某一集已看百分比（0~100）：只给「上次看到/正在看」的那一集画进度细条，其他集返回 0 */
function epWatchPct(index: number): number {
  const eps = lines.value[activeLine.value]?.episodes || []
  const ep = eps[index]
  const lw = lastWatched.value
  if (!ep || !lw) return 0
  if (lw.ep.url !== ep.url || lw.ep.name !== ep.name) return 0
  if (lw.pos <= 0 || !lw.dur || lw.dur <= 0) return 0
  const pct = Math.round((lw.pos / lw.dur) * 100)
  if (pct >= 100) return 100
  return Math.max(2, Math.min(99, pct))
}

const shelfItems = computed(() => {
  const eps = lines.value[activeLine.value]?.episodes || []
  const total = eps.length
  if (!total) return []
  const withPct = (ep: { name: string; url: string }, index: number) => ({ ep, index, pct: epWatchPct(index) })
  if (total <= SHELF_MAX) return eps.map((ep, index) => withPct(ep, index))
  const anchor = shelfAnchorIndex.value
  const start = Math.max(0, Math.min(anchor - Math.floor(SHELF_MAX / 2), total - SHELF_MAX))
  return eps.slice(start, start + SHELF_MAX).map((ep, i) => withPct(ep, start + i))
})

/** 单集影片只展示一枚紧凑的正片入口；多集才铺横向货架 */
const singleEp = computed(() => (shelfItems.value.length === 1 ? shelfItems.value[0] : null))

function playSingleEp(): void {
  const s = singleEp.value
  if (!s) return
  haptic(8)
  play(s.ep)
}

function epTileNo(name: string, index: number): string {
  const n = epNoOf(name) || index + 1
  return n < 10 ? `0${n}` : String(n)
}

/** 货架卡行号已经展示集号时，纯数字/「第 N 集」不再重复显示第二行 */
function epTileSub(name: string): string {
  const s = String(name || '').trim()
  if (!s) return ''
  if (/^\d{1,4}$/.test(s)) return ''
  if (/^第?\s*0*\d{1,4}\s*[集话期]?$/.test(s)) return ''
  return s
}

function shelfTag(index: number): string {
  const eps = lines.value[activeLine.value]?.episodes || []
  const ep = eps[index]
  if (!ep) return ''
  if (inlineActive.value && inlineLineIndex.value === activeLine.value && inlineEpIndex.value === index) {
    return '正在播放'
  }
  const lw = lastWatched.value
  if (lw && lw.ep.url === ep.url && lw.ep.name === ep.name) return '上次看到'
  return ''
}

function centerRailEl(rail: HTMLElement | null, el: HTMLElement | null): void {
  if (!rail || !el) return
  if (rail.scrollWidth <= rail.clientWidth + 1) {
    rail.scrollLeft = 0
    return
  }
  const er = rail.getBoundingClientRect()
  const br = el.getBoundingClientRect()
  const delta = br.left - er.left + br.width / 2 - er.width / 2
  const max = Math.max(0, rail.scrollWidth - rail.clientWidth)
  rail.scrollLeft = Math.max(0, Math.min(max, rail.scrollLeft + delta))
}

function centerShelfCard(ev: FocusEvent): void {
  const el = ev.currentTarget as HTMLElement | null
  centerRailEl(shelfEl.value, el)
}

function centerShelfAnchor(): void {
  const rail = shelfEl.value
  if (!rail) return
  const el = rail.querySelector<HTMLElement>(`[data-shelf-index="${shelfAnchorIndex.value}"]`)
  centerRailEl(rail, el)
}

watch(
  [shelfAnchorIndex, epCount, () => lines.value[activeLine.value]?.name || '', inlineActive],
  () => {
    void nextTick(centerShelfAnchor)
  },
  { flush: 'post' },
)

/**
 * 集名长度 → 网格列宽（所有端共用，2026-12-01 用户口径）。
 *
 * <p>要求：「长内容集数怎么显示合适，所有端都要处理，尤其横屏端」。
 * 设计成**按最长那条集名自适应列宽**，而不是给一个固定值：
 *   · 先按 em 估算最长集名（CJK≈1em、ASCII≈0.55em）；
 *   · 列宽 = 最长名 px + padding + 余量，夹在 [64, 360]（22.5rem）；
 *   · 用 `minmax(min(100%, Npx), 1fr)`：竖屏再长也只占满一行，不会横向溢出；
 *     横屏（TV/PC）按宽度自动排 2~6 列，长名也有足够格子完整显示。
 *   · 超过 22.5rem 的极端集名（简介式命名）仍可在格子里横滚，聚焦自动居中。
 * 短名（≤4.5em，如「第01集」）不走这套，保持原来的密集网格（3/4/6/8 列）。
 * 阈值取 4.5 而不是 8：横屏 8 列时单格只有 ~60px，「第107集」/「01 [1080P]」
 * 这种 5em 左右的名字在密集网格里仍会被挤到横滚（2026-12-01 实测）。
 */
const epLabelMetrics = computed(() => {
  let maxEm = 0
  for (const e of epSlice.value) {
    const s = String(e.name || '')
    let em = 0
    for (const ch of s) em += ch.charCodeAt(0) > 0x2e80 ? 1 : 0.55
    if (em > maxEm) maxEm = em
  }
  // 13px 字号；+24 = 左右 padding（16）与两字余量
  const px = Math.min(360, Math.max(64, Math.round(maxEm * 13) + 24))
  return { long: maxEm > 4.5, px }
})
const epLongNames = computed(() => epLabelMetrics.value.long)
const epGridStyle = computed(() => {
  if (!epLongNames.value) return undefined
  const px = epLabelMetrics.value.px
  /*
   * 横屏最少两列（2026-12-05 用户要求）：
   * 原来 `minmax(min(100%, px), 1fr)` 在容器放不下 2×px 时直接掉成一列 ——
   * 长集名（简介式命名）横屏也只看得到一列，整页往下堆。
   * 横屏把每格上限改成 `(100% - 8px) / 2`（gap-2 = 0.5rem），
   * 这样两列必然放得下，px 较小时仍会自动排到 3~6 列。
   * 竖屏保持原样（一列铺满，不横向溢出）。
   */
  const wide = viewportW.value >= 768
  const track = wide ? `min(calc((100% - 0.5rem) / 2), ${px}px)` : `min(100%, ${px}px)`
  return { gridTemplateColumns: `repeat(auto-fill, minmax(${track}, 1fr))` }
})

/** 聚焦长集名时把文字横滚到中间（TV 上首尾都能看到） */
function revealEpLabel(ev: FocusEvent) {
  const btn = ev.currentTarget as HTMLElement | null
  const label = btn?.querySelector<HTMLElement>('.ep-label')
  if (!label) return
  label.scrollLeft = Math.max(0, (label.scrollWidth - label.clientWidth) / 2)
}

/** 换线路后回到第一段（否则会停在"第 3 段"但新线路只有 20 集，列表空着） */
function selectLine(i: number) {
  activeLine.value = i
  epPage.value = 0
  // 换线路后首集弹幕地址/解析都变了：重新评估首集预取（旧线路在途请求用 seq 作废）
  const n = item.value?.vod_name || ''
  if (n) maybePrefetchFirstDanmaku(n)
  // 详情页内嵌播放中换源：直接切到新线路第一集（否则画面还停在旧线路）
  if (inlineActive.value) {
    const first = lines.value[i]?.episodes?.[0]
    if (first) void startInline(first, i)
  }
}

/**
 * 切换选集分段。
 *
 * 两个动作缺一不可（2026-11-04 用户报）：
 *   ① 滚回顶部 —— 否则从第 2 段切回第 1 段，看到的是第 90 多集附近
 *   ② TV 上把焦点交给该段第一集 —— 用户确认胶囊后本来就想选片，
 *      停在胶囊上还得再按一次下键才进列表
 */
async function selectEpPage(p: number) {
  epPage.value = p
  await nextTick()
  const box = epScrollEl.value
  if (box) box.scrollTop = 0
  const first = box?.querySelector('button')
  const focus = (window as unknown as {
    __meowTvFocus?: (el: Element, pin?: boolean) => void
  }).__meowTvFocus
  // 只在 TV 壳里移动焦点（web/PC 没有这个全局函数，鼠标点击不该被抢焦点）
  if (first && typeof focus === 'function') focus(first, true)
}

// ---------------------------------------------------------------- 全部剧集面板（2027-01-01）

const allEpOpen = ref(false)
const allEpBackHandler = (): boolean => {
  closeAllEpisodes()
  return true
}

async function openAllEpisodes(): Promise<void> {
  if (!epCount.value) return
  const target = shelfAnchorIndex.value
  epPage.value = Math.floor(epDisplayPosition(target) / EP_PAGE_SIZE)
  allEpOpen.value = true
  pushModalBack(allEpBackHandler)
  await nextTick()
  const box = epScrollEl.value
  const cur = box?.querySelector<HTMLElement>(`[data-ep-index="${target}"]`) || null
  if (box) {
    box.scrollTop = Math.max(0, (cur?.offsetTop || 0) - Math.max(0, box.clientHeight / 2 - 32))
  }
  const w = window as unknown as { __meowTvFocus?: (el: Element, pin?: boolean) => boolean }
  if (cur && typeof w.__meowTvFocus === 'function') w.__meowTvFocus(cur, true)
  else if (!cur) focusTvSelector('[data-all-eps-sheet] [data-ep-index]', 60)
}

/**
 * 正序 / 倒序切换（2027-01-01）：保持当前段号不变并回到该段顶部——
 * 从第 1 段点倒序直接看到最新一集（如 107-206），而不是被锚点集拖到最后一页。
 */
async function toggleEpOrder(): Promise<void> {
  haptic(8)
  epReverse.value = !epReverse.value
  await nextTick()
  const box = epScrollEl.value
  if (!box) return
  box.scrollTop = 0
  const first = box.querySelector<HTMLElement>('.detail-ep-grid-btn')
  const focus = (window as unknown as { __meowTvFocus?: (el: Element, pin?: boolean) => void }).__meowTvFocus
  if (first && typeof focus === 'function') focus(first, true)
}

function closeAllEpisodes(restoreFocus = true): void {
  if (!allEpOpen.value) return
  allEpOpen.value = false
  popModalBack(allEpBackHandler)
  if (restoreFocus) focusTvSelector('[data-all-eps-trigger]', 80)
}

function headerJsonOf(h: unknown): string {
  if (!h) return ''
  if (typeof h === 'string') {
    const s = h.trim()
    return s.startsWith('{') ? s : ''
  }
  if (typeof h === 'object') {
    try {
      return JSON.stringify(h)
    } catch {
      return ''
    }
  }
  return ''
}

function isCacheablePlayUrl(u: string): boolean {
  if (!u || u.startsWith('/api/cache/')) return false
  return /^https?:/i.test(u) || u.startsWith('/api/')
}

async function cacheSeason() {
  const v = item.value
  const line = lines.value[activeLine.value]
  if (!v || !line || !line.episodes.length || cacheBusy.value) return
  cacheBusy.value = true
  cacheMsg.value = ''
  cacheBatchId.value = ''
  let needParse = 0
  try {
    const items: Array<{
      ep: string
      name: string
      url: string
      httpHeader?: string
      danmakuUrl?: string
      danmakuHeader?: string
    }> = []
    const total = line.episodes.length
    let done = 0
    for (const ep of line.episodes) {
      try {
        const r = await fetchPlay(site, line.name, ep.url)
        const u = typeof r.url === 'string' ? r.url : ''
        // 要解析器（parse=1）的集也跳过：它给的是播放页地址而不是媒体清单，
        // 缓存下来后端会在「这不是 m3u8 清单」处失败，而解析出的真实地址带时效，
        // 存几小时后就播不了。宁可少下几集，也不要塞一批注定失败的任务。
        if (r.parse === 1 || !isCacheablePlayUrl(u)) {
          needParse++
          continue
        }
        const it: (typeof items)[number] = { ep: ep.name, name: v.vod_name || '', url: u }
        const hh = headerJsonOf(r.header)
        if (hh) it.httpHeader = hh
        const dm = resolveDirectDanmakuTarget(r, window.location.href)
        if (dm?.url) {
          it.danmakuUrl = dm.url
          const dh = headerJsonOf(dm.header)
          if (dh) it.danmakuHeader = dh
        }
        items.push(it)
      } catch {
        /* 单集取不到就跳过，不要把整季拖死 */
      } finally {
        done++
        cacheMsg.value = `正在获取地址 ${done}/${total}…`
      }
    }
    if (!items.length) {
      cacheMsg.value = needParse
        ? '没有可直接下载的集（该线路需要解析器，解析出的地址带时效，存下来很快失效）'
        : '没有可直接下载的集'
      return
    }
    const r = await startBatchCache({
      site,
      vodId: v.vod_id || id,
      poster: v.vod_pic || '',
      vodName: v.vod_name || '',
      vodYear: v.vod_year || '',
      vodArea: v.vod_area || '',
      vodRemarks: v.vod_remarks || '',
      items,
    })
    if (!r.ok) {
      cacheMsg.value = r.msg || '后端没有接受任何一集'
      return
    }
    cacheBatchId.value = r.batch
    const parts = [`已加入 ${r.count} 集到下载队列`]
    if (r.skipped.length) parts.push(`后端跳过 ${r.skipped.length} 集（${r.skipped[0].reason}）`)
    if (needParse) parts.push(`${needParse} 集需解析器未加入`)
    cacheMsg.value = parts.join('，')
  } catch (e: any) {
    cacheMsg.value = `加入下载队列失败：${e?.message || String(e)}`
  } finally {
    cacheBusy.value = false
  }
}

function gotoOffline() {
  // 缓存列表已并入片库页（原「离线」页签取消），跳片库即可看到「我的缓存」分区
  void router.push({ name: 'library' })
}

function clock(s: number): string {
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const sec = Math.floor(s % 60)
  const p = (n: number) => String(n).padStart(2, '0')
  return h > 0 ? `${h}:${p(m)}:${p(sec)}` : `${m}:${p(sec)}`
}

onMounted(() => {
  // 窗口/字体变化（TV 根字号随视口阶梯）会改变行宽，折叠判定要重量
  window.addEventListener('resize', onDescResize)
  // 遥控器/键盘任意键唤回小窗顶部浮层（被自动淡出隐藏时）
  window.addEventListener('keydown', onInlineChromeKeydown, true)
  // TV 壳直接调 __meowTvNav，不产生 DOM keydown；跟随 tv-nav 焦点移动广播唤回浮层
  window.addEventListener('meow:tv-focus', onInlineChromeActivity)
  resetDetailMobileNavQuiet()
  // 有缓存先渲染（播放页返回时不再闪骨架），再静默刷新
  const had = restoreDetail()
  void load(had)
})

onBeforeUnmount(() => {
  window.removeEventListener('resize', onDescResize)
  // 停止「其他源」轮询；只有详情自己起的任务才取消，复用的搜索页任务留给返回后继续
  const taskId = otherTaskId
  const owns = otherOwnsTask
  otherSeq++
  otherScanning.value = false
  otherTaskId = ''
  otherOwnsTask = false
  commentsSeq++
  relatedSeq++
  spaceSeq++
  biliSecondaryStartSeq++
  clearBiliSecondaryTimers()
  if (owns && taskId) void cancelSearch(taskId)
  if (biliLazyCheckTimer) {
    window.clearTimeout(biliLazyCheckTimer)
    biliLazyCheckTimer = undefined
  }
  recSeq++
  actorSheetSeq++
  if (inlineActive.value) flushInlineProgress(true)
  inlineEpoch++
  if (typeof document !== 'undefined') {
    document.documentElement.classList.remove('meow-inline-expanded')
  }
  if (inlinePageBackWin.__meowTvPageBack === handleInlinePageBack) {
    inlinePageBackWin.__meowTvPageBack = inlinePrevPageBack
    inlinePrevPageBack = undefined
    window.dispatchEvent(new Event('meow:tv-pageback'))
  }
  window.removeEventListener('keydown', onInlineChromeKeydown, true)
  window.removeEventListener('meow:tv-focus', onInlineChromeActivity)
  clearInlineChromeTimer()
  clearInlineRecover()
})
</script>

<template>
  <div class="mx-auto max-w-6xl px-6 py-6 max-sm:px-3 max-sm:py-4">
    <!--
      海报氛围层：PC/Web 与横屏 TV 启用（老内核与竖屏 TV 由 useAmbient 挡掉）。
      ★ 高度跟简介展开走（2026-11-30 用户反馈）：固定 46vh 时，简介一展开
        「收起简介」按钮就掉到填色区外，视觉上像是漏了一块。
      ★ 底部渐隐（ambient-fade）+ min-h 26rem：横屏海报 336px 高会超出
        46vh(~331px)，被填色区的硬边拦腰切断（2026-12-02 用户截图）。
      ★ 全幅沉浸（2026-12-23）：横屏/TV 让背景铺满首屏高度，下方详情
        落进 detail-stage 玻璃层；滚动后内容继续在实色卡片上，不抢背景。
    -->
    <div
      v-if="ambientStyle"
      class="ambient-fade detail-ambient pointer-events-none fixed inset-x-0 top-0 -z-10 min-h-[26rem] overflow-hidden"
      :class="descExpanded ? 'h-[88vh]' : 'h-[46vh]'"
      aria-hidden="true"
    >
      <!-- 模糊海报铺顶（2026-11-30，对齐大厂详情页）：比纯色氛围更有"这部剧"的辨识度。
           老内核不启用；TV 横屏启用（去模糊只留压暗底图），竖屏 TV 走 Web 分支不渲染。 -->
      <img
        v-if="item?.vod_pic"
        :src="proxyImage(item.vod_pic)"
        alt=""
        class="ambient-poster h-full w-full scale-125 object-cover opacity-25 blur-3xl"
      />
      <div class="absolute inset-0" :style="ambientStyle" />
    </div>

    <!--
      大标题收缩条（iOS large title，2026-12-02）：片名滚过顶栏才渐显。
      贴在顶栏正下方，同层纱同档模糊，读起来是顶栏的一部分；点击滚回顶部。
      隐藏态把 pointer-events 一并关掉，别挡住下面内容的点击。
    -->
    <!-- 内嵌播放时顶部已有吸顶播放器 + 片名胶囊，不再叠大标题收缩条（会盖住播放器顶部按钮） -->
    <div
      v-if="!inlineActive"
      class="pointer-events-none fixed inset-x-0 top-[var(--header-h)] z-20 h-10 transition duration-200"
      :class="showCompact ? 'translate-y-0 opacity-100' : '-translate-y-2 opacity-0'"
      style="transition-property: opacity, transform"
    >
      <div
        class="mx-auto flex h-full max-w-[1500px] items-center px-6 max-sm:px-3"
        :class="showCompact ? 'pointer-events-auto' : 'pointer-events-none'"
        :style="{
          background: 'var(--color-header-veil)',
          backdropFilter: 'var(--mat-regular)',
          WebkitBackdropFilter: 'var(--mat-regular)',
        }"
        :title="showCompact ? '回到顶部' : undefined"
        @click="scrollTop"
      >
        <span class="truncate text-[15px] font-semibold text-ink">{{ item?.vod_name }}</span>
      </div>
    </div>
    <button
      class="mb-5 flex items-center gap-1.5 text-sm text-ink-2 transition hover:text-accent max-sm:mb-3 max-sm:text-[13px]"
      @click="router.back()"
    >
      <svg class="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
        <path d="m15 18-6-6 6-6" />
      </svg>
      返回
    </button>

    <div v-if="loading" class="flex gap-8 max-sm:gap-4">
      <div class="skeleton aspect-[2/3] w-56 shrink-0 rounded-xl max-sm:w-24" />
      <div class="flex-1 space-y-3">
        <div class="skeleton h-8 w-2/3 rounded" />
        <div class="skeleton h-4 w-1/3 rounded" />
        <div class="skeleton h-20 w-full rounded" />
      </div>
    </div>

    <div v-else-if="error && !item" class="flex flex-col items-center gap-4">
      <EmptyState icon="🎬" :title="error" hint="可以返回重试，或换个站点再搜" />
      <div class="flex flex-wrap items-center justify-center gap-2">
        <button
          class="rounded-md bg-white/10 px-4 py-2 text-sm transition hover:bg-white/16"
          @click="router.back()"
        >
          返回
        </button>
        <button
          class="rounded-md bg-accent/15 px-4 py-2 text-sm text-accent transition hover:bg-accent/25"
          @click="openLogs"
        >
          查看日志
        </button>
      </div>
    </div>

    <template v-else-if="item">
      <!--
        大屏两栏：左海报+信息，右播放源+剧集。
        ★ 为什么这样分：大屏上"选片"和"选集"是两个连续动作，
          原来上下堆叠时选集要滚一屏才看到，用户以为没有选集入口。
          左栏回答"这是什么"，右栏回答"怎么看"，视线不用上下跑。
        窄屏（<lg）保持单列：手机一屏只放得下一栏。
      -->
      <div
        class="detail-cols detail-stage flex flex-col gap-8 max-sm:gap-6 lg:flex-row lg:items-start lg:gap-10"
        :class="inlineActive ? 'detail-cols--inline' : ''"
      >
      <!--
        详情页内嵌播放（TV + 竖屏移动端原型）。
        竖屏：当前列流第一项 = 顶部全宽 16:9；
        横屏（≥lg 且 landscape）：网格放到左上角作 16:9 小窗，右栏选集仍贴顶，
        左栏海报/简介/按钮顺延到小窗下方。弹幕/控件/进度全部复用 VideoPlayer。
      -->
      <!--
        竖屏内嵌播放用 position: fixed 吸顶（2027-01-01）：
        原 sticky 的包含块是 .detail-cols，页面下方新增演员/推荐后，滚出两栏容器
        播放器就被带走。fixed + 这个等高占位块，既不跳动也能整页吸顶。
      -->
      <div v-if="inlineActive" class="detail-inline-spacer" aria-hidden="true"></div>
      <!--
        竖屏吸顶视频占位（2027-01-02）：tv-nav 的 stickyTopHeight 只认 data-sticky-top，
        不把固定的内嵌播放器高度算进「顶部遮挡」；导致方向键向上翻时焦点被顶到视频后面。
        这个透明锚点只在竖屏 fixed 且高度 = 16:9 视频；横屏 display:none 不参与。
      -->
      <div
        v-if="inlineActive && !inlineExpanded"
        class="detail-inline-sticky-anchor"
        data-sticky-top
        aria-hidden="true"
      ></div>
      <div
        v-if="inlineActive"
        class="detail-inline-player min-w-0"
        :class="[
          inlineExpanded ? 'detail-inline-player--expanded' : '',
          inlineChromeHidden ? 'detail-inline-chrome-hidden' : '',
        ]"
        @mousedown.capture="onInlineChromeActivity"
        @touchstart.passive="onInlineChromeActivity"
        @mousemove.passive="onInlineChromeActivity"
        @focusin="onInlineChromeActivity"
      >
        <div
          class="detail-inline-stage relative w-full overflow-hidden rounded-panel bg-black shadow-2xl"
          :style="inlineExpanded ? undefined : { paddingTop: '56.25%' }"
        >
          <div class="absolute inset-0">
            <VideoPlayer
              v-if="inlineSrc"
              ref="inlinePlayerEl"
              :src="inlineSrc"
              :play-format="String(inlinePlay?.format || '')"
              :poster="item?.vod_pic || ''"
              :danmaku-url="inlineDanmakuUrl"
              :series-year="item?.vod_year || ''"
              :title="inlineTitle"
              :episodes="inlineEpisodes"
              :current-index="inlineEpIndex"
              :lines="lines"
              :line-name="inlineLine?.name || ''"
              :auto-play="true"
              :muted-fallback="true"
              :inline-mode="true"
              :inline-expanded="inlineExpanded"
              :short-swipe="false"
              :mini-mode="false"
              :site="site"
              :vod-id="item?.vod_id || id"
              :dm-block-words="getPrefs().danmakuBlock || ''"
              :native-available="false"
              :can-cast="false"
              :can-download="false"
              :can-download-all="false"
              :no-audio-fallback="true"
              :no-video-fallback="true"
              @loaded="onInlineLoaded"
              @progress="onInlineProgress"
              @switch="onInlineSwitch"
              @line="onInlineLine"
              @ended="onInlineEnded"
              @error="onInlineError"
              @autoplay-muted="inlineMuted = true"
            />
            <div
              v-else
              class="detail-inline-placeholder grid h-full w-full place-items-center px-4 text-center text-white"
            >
              <div v-if="inlineLoading" class="detail-inline-loading" aria-live="polite">
                <span class="detail-inline-loading-ring" aria-hidden="true"></span>
                <p class="detail-inline-loading-title">{{ item?.vod_name || inlineTitle }}</p>
                <p v-if="inlineEp || inlineLine?.name" class="detail-inline-loading-sub">
                  <span v-if="inlineEp" class="detail-inline-loading-chip">{{ inlineEpLabel }}</span>
                  <span v-if="inlineLine?.name" class="detail-inline-loading-line">{{ inlineLine.name }}</span>
                </p>
                <div class="detail-inline-loading-bars" aria-hidden="true">
                  <i></i><i></i><i></i>
                </div>
                <p class="detail-inline-loading-hint">正在获取播放地址…</p>
              </div>
              <div v-else-if="inlineError" class="detail-inline-error" role="alert">
                <p v-if="inlineEp || inlineLine?.name" class="detail-inline-error-context">
                  <span v-if="inlineEp">{{ inlineEpLabel }}</span>
                  <span v-if="inlineLine?.name" class="detail-inline-error-line">{{ inlineLine.name }}</span>
                </p>
                <p class="detail-inline-error-msg">{{ inlineError }}</p>
                <div class="detail-inline-error-actions" data-tv-pinned-focus>
                  <button
                    type="button"
                    class="detail-inline-error-btn"
                    @click="retryInline"
                  >重试</button>
                  <button
                    type="button"
                    class="detail-inline-error-btn is-primary"
                    @click="openFullPlayPage"
                  >去完整播放页</button>
                </div>
              </div>
            </div>
          </div>
          <!-- 左上角片名/集名小胶囊：替代播放器外的一整行说明，给横屏省出纵向空间 -->
          <div
            v-if="inlineSrc && !inlineExpanded"
            class="detail-inline-title-pill pointer-events-none absolute left-2 top-2 z-30 max-w-[42%] truncate rounded-full px-2.5 py-1 text-[11px] leading-none text-white/90"
          >
            {{ inlineTitle }}
          </div>
          <!-- 展开/收起/关闭：始终浮在播放器控制层之上；遥控器也走真实按钮焦点 -->
          <div class="detail-inline-actions pointer-events-auto absolute right-2 top-2 z-40 flex items-center gap-1.5" data-tv-pinned-focus @click.stop>
            <button
              v-if="inlineMuted"
              type="button"
              class="rounded-full bg-accent px-2.5 py-1 text-[11px] font-medium text-on-accent"
              @click.stop="enableInlineSound"
            >开启声音</button>
            <button
              v-if="inlineExpanded"
              type="button"
              class="detail-inline-pill rounded-full px-2.5 py-1 text-[11px]"
              title="收回小窗，继续在详情页看"
              @click.stop="collapseInline"
            >收起小窗</button>
            <button
              v-else
              type="button"
              class="detail-inline-pill rounded-full px-2.5 py-1 text-[11px]"
              title="全屏播放（当前进度与弹幕连续，不重新加载）"
              @click.stop="expandInline"
            >展开</button>
            <button
              type="button"
              class="detail-inline-pill rounded-full px-2.5 py-1 text-[11px]"
              title="关闭内嵌播放"
              @click.stop="closeInline"
            >关闭</button>
          </div>
        </div>
      </div>

      <!-- 左栏：海报 + 信息 + 主操作 -->
      <!--
        data-tv-col：TV 上下键**只在同一列里**找目标。
        踩过（2026-11-04 用户报）：简介展开后「收起简介」的 y 恰好落在
        集数第 3 行的水平带上，从 14 按上键会因为它的纵向距离更小（1px）
        而跳到左栏。列隔离后左侧上下不到右侧、右侧上下不到左侧，
        只在左/右键时才跨列。
      -->
      <div
        data-tv-col="left"
        class="block sm:flex sm:flex-row sm:gap-8 lg:w-[30rem] lg:shrink-0 lg:gap-5"
      >
        <!--
          ★ 大屏不能给海报整栏宽：2:3 比例下 368px 宽 = 552px 高，
            叠在 640 高的电视视口里会把片名/简介/按钮全推到屏幕外
            （实测 MuMu：h1 在 y=720，完全看不见）。
            所以 lg 起改成"海报固定 11rem + 信息在右"，左栏整体也就 300px 出头。
        -->
        <div class="detail-poster w-full shrink-0 max-sm:float-left max-sm:mb-1 max-sm:mr-3.5 max-sm:w-24 sm:w-56 lg:w-44">
          <div class="aspect-[2/3] overflow-hidden rounded-xl bg-elevated shadow-2xl max-sm:rounded-lg">
            <PosterImage :src="item.vod_pic" :alt="item.vod_name" />
          </div>
        </div>

        <div class="min-w-0 flex-1">
          <h1 ref="titleEl" class="detail-title font-semibold">{{ item.vod_name }}</h1>

          <!--
            自上次看的新增集数（2026-11-06 用户点单"详情页标新"）。
            只在真的算出新增时出现；基线是上次打开详情页/收藏那一刻的
            remarks，对比在本地完成，不花任何请求。
          -->
          <div
            v-if="newEps"
            class="mt-2 inline-flex items-center gap-1.5 rounded-full bg-accent/12 px-2.5 py-1 text-xs font-medium text-accent max-sm:text-[11px]"
          >
            <span class="h-1.5 w-1.5 rounded-full bg-accent" />
            自上次看新增 {{ newEps.count }} 集
          </div>

          <div v-if="seriesSeasons.length" class="mt-2 flex flex-wrap items-center gap-1.5 max-sm:mt-2">
            <span class="text-xs text-ink-3">季：</span>
            <button
              v-for="s in seriesSeasons"
              :key="(s.site || site) + '|' + s.vod_id"
              class="hit-44 rounded-full px-2.5 py-1 text-xs transition"
              :class="s.current ? 'bg-accent text-on-accent' : 'bg-card text-ink-2 hover:bg-card-hover hover:text-ink'"
              :title="s.title || `第 ${s.season_no} 季`"
              @click="openSeason(s)"
            >{{ s.title || `第 ${s.season_no} 季` }}</button>
          </div>

          <div class="detail-meta-strip mt-3 flex flex-wrap items-center gap-x-3 gap-y-1.5 px-3 py-2 text-sm text-ink-3 max-sm:mt-2 max-sm:gap-x-2 max-sm:gap-y-1 max-sm:text-[13px]">
            <!-- 评分（2026-11-30）：豆瓣原生源单独下发 vod_score，CMS 源配置里带就显示 -->
            <span
              v-if="item.vod_score"
              class="flex items-center gap-0.5 rounded bg-warn/15 px-1.5 py-0.5 font-semibold tabular-nums text-warn"
            >
              <svg class="h-3 w-3" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                <path d="M12 3.5l2.6 5.3 5.9.9-4.3 4.1 1 5.8-5.2-2.7-5.2 2.7 1-5.8L3.5 9.7l5.9-.9z" />
              </svg>
              {{ item.vod_score }}
            </span>
            <span v-if="item.vod_pubdate || item.vod_year">{{ item.vod_pubdate || item.vod_year }}</span>
            <span v-if="item.vod_area">{{ item.vod_area }}</span>
            <!-- 类型/片长/语言（2026-11-30）：只有豆瓣源能拿到；
                 其他源没有这些字段，整行自动少几项，不会出现空占位 -->
            <span v-if="creditMeta.genre">{{ creditMeta.genre }}</span>
            <span v-if="creditMeta.duration">{{ creditMeta.duration }}</span>
            <span v-if="creditMeta.language">{{ creditMeta.language }}</span>
            <span v-if="item.vod_remarks" class="rounded bg-accent/15 px-1.5 py-0.5 text-accent">
              {{ item.vod_remarks }}
            </span>
            <!--
              来源：搜索是聚合的，同一部片可能来自十几个源；点进来后「播放源」
              列的是这个源自己的线路名（4K / 腾音-4K-限…），看不出是哪家。
              放在年份/地区这一排，不占新行、不参与焦点。
            -->
            <span v-if="siteLabel" class="rounded bg-white/8 px-1.5 py-0.5 text-ink-2">
              来源 {{ siteLabel }}
            </span>
          </div>

          <div v-if="item.vod_director && !biliUgcId" class="detail-credit-line mt-2 text-sm text-ink-3 max-sm:mt-1.5 max-sm:text-[13px]">
            导演：<span class="text-ink-2">{{ cleanLine(item.vod_director) }}</span>
          </div>
          <!-- 演职员：保持文本（frodo 的 movie 接口不回 actor.avatar，
               头卡会是一排空圈；等有头像来源再改回卡片形态）
               2027-01-01：演员阵容区已统一成演员卡（豆瓣真头像 / 其他源首字头像），
               有卡片时不再重复「主演：…」这一行，只留导演。 -->
          <div
            v-if="item.vod_actor && !biliUgcId && !actorCards.length"
            class="detail-credit-line mt-1 line-clamp-2 text-sm text-ink-3 max-sm:text-[13px]"
          >
            主演：<span class="text-ink-2">{{ cleanLine(item.vod_actor) }}</span>
          </div>
          <!-- B 站 UGC：导演/主演其实是 UP 主本人，重复两行没意义；改成头像 + 名称一行 -->
          <div
            v-if="biliUgcId && (biliUpName || biliFace)"
            class="mt-2 flex items-center gap-2 text-sm text-ink-3 max-sm:mt-1.5 max-sm:text-[13px]"
          >
            <img
              v-if="biliFace && !biliFaceFailed"
              :src="proxyImage(biliFace)"
              alt=""
              class="h-7 w-7 shrink-0 rounded-full bg-card object-cover"
              decoding="async"
              referrerpolicy="no-referrer"
              @error="biliFaceFailed = true"
            />
            <span
              v-else
              class="grid h-7 w-7 shrink-0 place-items-center rounded-full bg-accent/20 text-xs font-medium text-accent"
            >{{ (biliUpName || 'U').slice(0, 1) }}</span>
            <span class="min-w-0 truncate">
              UP主：<span class="text-ink-2">{{ biliUpName || '未知' }}</span>
            </span>
          </div>

          <template v-if="descText">
            <p
              ref="descEl"
              class="detail-desc mt-4 text-sm leading-relaxed text-ink-2 max-sm:mt-3 max-sm:text-[13px] max-sm:leading-6"
              :class="descExpanded ? '' : 'line-clamp-4'"
            >
              {{ descText }}
            </p>
            <!--
              只有真的被截断才出现（短简介不该多一个按钮）。
              按钮本身可聚焦：TV 上它是"看完整简介"的唯一入口，
              所以不能做成纯装饰的 span。
            -->
            <button
              v-if="descClamped || descExpanded"
              class="detail-desc-toggle hit-44 mt-1.5 rounded px-2 py-1.5 text-xs text-accent transition hover:underline"
              @click="descExpanded = !descExpanded"
            >
              {{ descExpanded ? '收起简介' : '展开简介' }}
            </button>
          </template>

          <div class="detail-actions mt-6 flex flex-wrap gap-3 max-sm:mt-4 max-sm:clear-both max-sm:gap-2">
            <!--
              有进度时主按钮变成"继续看第N集"，比"立即播放"更符合回来的意图。
              data-tv-first：遥控器进来就落在这儿。默认落点是 DOM 第一个可聚焦
              元素——也就是左上角的「返回」，用户要往下按两次才能播片。
            -->
            <button
              v-if="lastWatched && lines.length"
              data-tv-first
              class="detail-primary-btn flex items-center gap-2 rounded-lg bg-accent px-6 py-2.5 text-sm font-semibold text-on-accent transition hover:bg-accent-dim disabled:opacity-50 max-sm:w-full max-sm:justify-center max-sm:py-3"
              :title="primaryPlayTitle"
              :disabled="primaryPlayDisabled"
              @click="onPrimaryPlay"
            >
              <svg
                v-if="inlineActive && !inlineLoading && !inlineError"
                class="h-4 w-4"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
                stroke-linecap="round"
                stroke-linejoin="round"
              >
                <path d="M8 3H5a2 2 0 0 0-2 2v3m18 0V5a2 2 0 0 0-2-2h-3m0 18h3a2 2 0 0 0 2-2v-3M3 16v3a2 2 0 0 0 2 2h3" />
              </svg>
              <svg
                v-else-if="inlineActive && inlineError"
                class="h-4 w-4"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
                stroke-linecap="round"
                stroke-linejoin="round"
              >
                <path d="M3 12a9 9 0 0 1 15-6.7L21 8M21 3v5h-5M21 12a9 9 0 0 1-15 6.7L3 16M3 21v-5h5" />
              </svg>
              <span v-else-if="inlineActive" class="detail-primary-spin" aria-hidden="true"></span>
              <svg v-else class="h-4 w-4" viewBox="0 0 24 24" fill="currentColor">
                <path d="M8 5v14l11-7z" />
              </svg>
              {{ primaryPlayLabel }}
              <!-- 集数进度（2026-11-30 对齐大厂）：只给标签不给总数，用户不知道还剩多少 -->
              <span v-if="!inlineActive && epCount > 1" class="text-xs font-normal opacity-75">
                {{ epNoOf(lastWatched.label) || '' }}<template v-if="epNoOf(lastWatched.label)">/</template>{{ epCount }}
              </span>
              <!-- 跨源兜底时标明来处，否则用户会以为"在 A 源看过的进度"凭空出现 -->
              <span
                v-if="!inlineActive && lastWatched.from"
                class="rounded bg-black/15 px-1.5 py-0.5 text-xs font-normal opacity-90"
              >来自 {{ lastWatched.from }}</span>
            </button>
            <button
              v-else-if="lines.length"
              data-tv-first
              class="detail-primary-btn flex items-center gap-2 rounded-lg bg-accent px-6 py-2.5 text-sm font-semibold text-on-accent transition hover:bg-accent-dim disabled:opacity-50"
              :title="primaryPlayTitle"
              :disabled="primaryPlayDisabled"
              @click="onPrimaryPlay"
            >
              <svg
                v-if="inlineActive && !inlineLoading && !inlineError"
                class="h-4 w-4"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
                stroke-linecap="round"
                stroke-linejoin="round"
              >
                <path d="M8 3H5a2 2 0 0 0-2 2v3m18 0V5a2 2 0 0 0-2-2h-3m0 18h3a2 2 0 0 0 2-2v-3M3 16v3a2 2 0 0 0 2 2h3" />
              </svg>
              <svg
                v-else-if="inlineActive && inlineError"
                class="h-4 w-4"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
                stroke-linecap="round"
                stroke-linejoin="round"
              >
                <path d="M3 12a9 9 0 0 1 15-6.7L21 8M21 3v5h-5M21 12a9 9 0 0 1-15 6.7L3 16M3 21v-5h5" />
              </svg>
              <span v-else-if="inlineActive" class="detail-primary-spin" aria-hidden="true"></span>
              <svg v-else class="h-4 w-4" viewBox="0 0 24 24" fill="currentColor">
                <path d="M8 5v14l11-7z" />
              </svg>
              {{ primaryPlayLabel }}
            </button>
            <!--
              无播放源（豆瓣原生源的常态）：绿色主按钮不能是"立即播放"——
              点了没反应是最差的空态。这里直接把主按钮变成"去其他源"，
              与右侧空态卡里的入口是同一个动作（2026-11-30）。
            -->
            <button
              v-else-if="searchTitle"
              data-tv-first
              data-tv-vdown=".detail-cast-rail"
              class="detail-primary-btn flex items-center gap-2 rounded-lg bg-accent px-6 py-2.5 text-sm font-semibold text-on-accent transition hover:bg-accent-dim"
              @click="searchOtherSources"
            >
              <svg class="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">
                <circle cx="11" cy="11" r="7" />
                <path d="m20 20-3.8-3.8" />
              </svg>
              去其他源
            </button>
            <!-- 有进度时保留"从头看"的出口，否则用户只能删历史才能重看 -->
            <button
              v-if="lastWatched && lines.length"
              class="detail-secondary-btn flex items-center gap-2 rounded-lg bg-card px-5 py-2.5 text-sm font-medium text-ink-2 transition hover:bg-card-hover hover:text-ink disabled:opacity-40"
              @click="playFirst"
            >
              从第 1 集看
            </button>

            <button
              class="detail-secondary-btn flex items-center gap-2 rounded-lg px-5 py-2.5 text-sm font-medium transition"
              :class="
                favorited
                  ? 'bg-accent/15 text-accent hover:bg-accent/25'
                  : 'bg-card text-ink-2 hover:bg-card-hover hover:text-ink'
              "
              :aria-pressed="favorited"
              :title="favorited ? '取消收藏' : '加入收藏'"
              @click="onToggleFavorite"
            >
              <svg
                class="h-4 w-4"
                viewBox="0 0 24 24"
                :fill="favorited ? 'currentColor' : 'none'"
                stroke="currentColor"
                stroke-width="2"
              >
                <path d="M12 3.5l2.6 5.3 5.9.9-4.3 4.1 1 5.8-5.2-2.7-5.2 2.7 1-5.8L3.5 9.7l5.9-.9z" />
              </svg>
              {{ favorited ? '已收藏' : '收藏' }}
            </button>

            <!-- 私密标记：仅本机 + 需先在私密空间设置 PIN；普通列表与同步都排除 -->
            <button
              v-if="privacyPinSet"
              class="flex items-center gap-2 rounded-lg px-4 py-2.5 text-sm font-medium transition"
              :class="privateFlag ? 'bg-accent/15 text-accent hover:bg-accent/25' : 'bg-card text-ink-2 hover:bg-card-hover hover:text-ink'"
              :aria-pressed="privateFlag"
              :title="privateFlag ? '取消私密标记' : '设为私密（仅本机可见，不跨端同步）'"
              @click="onTogglePrivate"
            >
              <svg class="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <rect x="5" y="11" width="14" height="9" rx="2" />
                <path d="M8 11V8a4 4 0 0 1 8 0v3" />
              </svg>
              {{ privateFlag ? '已设为私密' : '设为私密' }}
            </button>

            <!--
              去搜索（2026-11-15 修4）：当前源失效/不齐时，用剧名跳搜索页
              找其他源。片名来自详情数据；空名（部分源详情字段缺失）不显示。
            -->
            <button
              v-if="item?.vod_name && lines.length"
              data-tv-vdown=".detail-cast-rail"
              class="detail-secondary-btn detail-quiet-btn flex items-center gap-2 rounded-lg bg-card px-5 py-2.5 text-sm font-medium text-ink-2 transition hover:bg-card-hover hover:text-ink"
              title="用剧名去搜索其他源"
              @click="router.push({ name: 'search', query: { wd: item.vod_name } })"
            >
              <svg class="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">
                <circle cx="11" cy="11" r="7" />
                <path d="m20 20-3.8-3.8" />
              </svg>
              去搜索
            </button>
          </div>
        </div>
      </div>

      <!-- 右栏：播放源 + 剧集 -->
      <div data-tv-col="right" class="min-w-0 flex-1 max-sm:mt-0.5">
        <!-- 播放源 -->
        <section v-if="lines.length" class="surface-1 detail-control-panel rounded-panel p-4 max-sm:p-3">
          <div class="detail-panel-head">
            <h2 class="text-sm font-medium text-ink-2">播放源</h2>
            <div class="detail-panel-head-right">
              <span v-if="lines.length > 1" class="detail-panel-hint">{{ lines.length }} 条线路</span>
              <button
                v-if="searchTitle"
                type="button"
                data-source-sheet-trigger
                class="detail-panel-action"
                :title="`在其它源找《${searchTitle}》`"
                @click="openSourceSheet"
              >换源</button>
            </div>
          </div>
          <div class="detail-source-rail mt-2.5">
            <button
              v-for="(l, i) in lines"
              :key="l.name + i"
              type="button"
              class="detail-source-pill"
              :class="i === activeLine ? 'is-active' : ''"
              :aria-pressed="i === activeLine"
              @click="selectLine(i)"
            >
              <span class="min-w-0 truncate">{{ l.name }}</span>
              <span class="detail-source-count">{{ l.episodes.length }}</span>
            </button>
          </div>

          <div v-if="epCount > 1" class="detail-ep-head mt-5">
            <div class="detail-ep-title-row">
              <h2 class="text-sm font-medium text-ink-2">剧集</h2>
              <span class="ml-2 text-[11px] text-ink-3">{{ epCount }} 集</span>
            </div>
            <div class="detail-ep-head-actions">
              <button
                type="button"
                data-all-eps-trigger
                class="detail-soft-btn"
                :title="`查看全部 ${epCount} 集`"
                @click="openAllEpisodes"
              >
                全部 {{ epCount }} 集
                <svg class="h-3 w-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <path d="m9 6 6 6-6 6" />
                </svg>
              </button>
              <button
                type="button"
                class="detail-soft-btn"
                :disabled="cacheBusy || !epCount"
                :title="`把「${lines[activeLine]?.name || ''}」这条线路的全部 ${epCount} 集加入离线缓存队列`"
                @click="cacheSeason"
              >
                {{ cacheBusy ? '准备中…' : '缓存整季' }}
              </button>
            </div>
          </div>

          <!-- 成功了要给"去哪看"的出口：缓存是后台任务，光说"已加入"用户不知道下一步 -->
          <div
            v-if="cacheMsg"
            class="mt-2.5 flex flex-wrap items-center gap-2 rounded-lg bg-field px-2.5 py-1.5 text-[11px] leading-relaxed text-ink-2"
          >
            <span class="min-w-0 flex-1">{{ cacheMsg }}</span>
            <button
              v-if="cacheBatchId"
              class="shrink-0 rounded bg-accent/15 px-2 py-0.5 text-accent transition hover:bg-accent/25"
              @click="gotoOffline"
            >
              去离线页查看进度
            </button>
          </div>

          <!--
            单集影片（电影/单期）只给一枚紧凑的正片入口 + 离线缓存：
            原来沿用货架大数字卡，一张「01 正在播放 正片」的空卡片占满整行，
            既丑又把演员/推荐顶到首屏外。多集剧集仍走下方横向货架。
          -->
          <div v-if="epCount === 1 && singleEp" class="detail-single-ep">
            <button
              type="button"
              class="detail-single-ep-main"
              :class="{
                'is-current': shelfTag(singleEp.index) !== '',
                'is-playing': inlineActive && inlineLineIndex === activeLine && inlineEpIndex === singleEp.index,
              }"
              :title="singleEp.ep.name"
              @click="playSingleEp"
            >
              <svg class="h-3.5 w-3.5" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                <path d="M8 5v14l11-7z" />
              </svg>
              <span class="detail-single-ep-name">{{ singleEp.ep.name || '正片' }}</span>
              <span v-if="shelfTag(singleEp.index)" class="detail-single-ep-tag">{{ shelfTag(singleEp.index) }}</span>
              <span v-if="singleEp.pct > 0" class="detail-single-ep-progress" aria-hidden="true">
                <i :style="{ width: singleEp.pct + '%' }"></i>
              </span>
            </button>
            <button
              type="button"
              class="detail-soft-btn detail-single-ep-cache"
              :disabled="cacheBusy || !epCount"
              :title="`把「${lines[activeLine]?.name || ''}」这集加入离线缓存队列`"
              @click="cacheSeason"
            >
              {{ cacheBusy ? '准备中…' : '缓存本片' }}
            </button>
          </div>

          <!--
            选集货架（2027-01-01）：默认只展示当前集附近的一排卡片（对齐 CatTV EpisodeRow），
            完整分段网格收进「全部 N 集」面板。货架是横向滚动，不抢页面纵向空间；
            首屏不再出现几十个数字格，横屏内嵌播放时右栏也能完整落在视口内。
          -->
          <div v-if="epCount > 1 && shelfItems.length" class="detail-ep-shelf-wrap">
            <div ref="shelfEl" class="detail-ep-shelf no-scrollbar" role="list" aria-label="附近剧集">
              <button
                v-for="{ ep, index, pct } in shelfItems"
                :key="ep.name + ep.url"
                type="button"
                role="listitem"
                class="detail-ep-card"
                :class="{
                  'is-current': shelfTag(index) !== '',
                  'is-playing': inlineActive && inlineLineIndex === activeLine && inlineEpIndex === index,
                  'detail-ep-card--plain': !epTileSub(ep.name) && !shelfTag(index),
                }"
                :data-shelf-index="index"
                :title="isNewEp(index) ? `${ep.name} · 自上次看新增` : ep.name"
                @click="haptic(8); play(ep)"
                @focus="centerShelfCard"
              >
                <span class="detail-ep-card-top">
                  <span class="detail-ep-card-no">{{ epTileNo(ep.name, index) }}</span>
                  <span v-if="isNewEp(index)" class="detail-ep-card-new" aria-hidden="true"></span>
                </span>
                <span v-if="shelfTag(index)" class="detail-ep-card-tag">{{ shelfTag(index) }}</span>
                <span v-else-if="epTileSub(ep.name)" class="detail-ep-card-name">{{ ep.name }}</span>
                <span v-if="pct > 0" class="detail-ep-progress" aria-hidden="true">
                  <i :style="{ width: pct + '%' }"></i>
                </span>
              </button>
            </div>
            <div v-if="epCount > SHELF_MAX" class="detail-ep-shelf-hint">
              左右滑动看前后集数，点「全部 {{ epCount }} 集」查看完整列表
            </div>
          </div>
        </section>

        <!--
          线路为空：给一条真正能走的出路（2026-11-05）。

          豆瓣原生源恒无线路，这不是异常而是它的常态；停在"该片暂无播放源"
          等于让用户自己返回再手打片名。按钮带 data-tv-first：播放按钮此时
          是 disabled，tv-nav 会跳过它，没有这个标记焦点会落到「返回」上。
        -->
        <div
          v-else-if="error"
          class="rounded-lg border border-line bg-surface p-6 text-center text-sm text-ink-2"
        >
          <p>{{ error }}</p>

          <!--
            其他源清单（2026-11-30）：不再让用户"先去搜索页、再自己挑源"。
            聚合搜索按片名分组，这里只取同名那一组的各源，点一下直达该源详情。
          -->
          <p v-if="otherState === 'loading'" class="mt-4 animate-pulse text-xs text-ink-3">
            正在查找其他可播的源…
          </p>
          <template v-else-if="otherSourceCandidates.length">
            <p class="mt-4 text-xs text-ink-3">
              在其他源找到 {{ otherSourceCandidates.length }} 个可播，点一下直接看<template
                v-if="otherScanning"
              ><span class="opacity-60"> · 仍在查找…</span></template>
            </p>
            <div class="mt-3 flex flex-wrap justify-center gap-2">
              <button
                v-for="(c, ci) in otherSourceCandidates"
                :key="c.site + c.vod_id"
                :data-tv-first="ci === 0 ? '' : undefined"
                class="flex max-w-full items-center gap-1.5 rounded-full bg-accent/15 px-3.5 py-2 text-xs text-accent transition hover:bg-accent/25"
                :title="`${c.site_name || c.site}${c.remarks ? ' · ' + c.remarks : ''}`"
                @click="goOtherSource(c)"
              >
                <span class="truncate font-medium">{{ c.site_name || c.site }}</span>
                <span v-if="c.remarks" class="shrink-0 opacity-75">{{ c.remarks }}</span>
              </button>
            </div>
            <button
              class="mt-3 rounded px-2 py-1 text-xs text-ink-3 transition hover:text-ink"
              @click="searchOtherSources"
            >
              查看全部搜索结果
            </button>
          </template>
          <button
            v-else-if="searchTitle"
            data-tv-first
            class="mt-4 inline-flex max-w-full items-center gap-2 rounded-lg bg-accent px-5 py-2.5 text-sm font-semibold text-on-accent transition hover:bg-accent-dim"
            @click="searchOtherSources"
          >
            <span class="truncate">在其它源搜索「{{ searchTitle }}」</span>
          </button>
        </div>
      </div><!-- /右栏 -->
      </div><!-- /两栏容器 -->

      <!--
        演员阵容（2027-01-01，对齐 CatTV 演员头卡）：
        豆瓣源用 /credits 的真实头像 + 角色；其他源退回 vod_actor 名字卡（首字头像），
        不出现一排空圈。点卡片打开资料弹层（豆瓣演员懒加载生日/简介，其他源可去搜作品）。
      -->
      <section
        v-if="actorCards.length || creditsLoading"
        class="detail-cast-section mt-6"
        data-tv-section="detail-cast"
      >
        <div class="detail-section-head">
          <h2 class="detail-section-title">演员阵容</h2>
          <span class="detail-section-sub">{{ creditActors.length ? '豆瓣资料' : '主演' }}</span>
          <button
            v-if="!creditsLoading && actorCards.length > 5"
            type="button"
            data-all-cast-trigger
            class="detail-section-more"
            :title="`查看全部 ${actorCards.length} 位演员`"
            @click="openAllCast"
          >全部 {{ actorCards.length }} 位</button>
        </div>
        <div v-if="actorCards.length" class="detail-cast-rail no-scrollbar">
          <button
            v-for="a in actorCards"
            :key="a.key"
            type="button"
            class="detail-cast-card"
            :data-cast-key="a.key"
            :title="a.role ? `${a.name} · ${a.role}` : a.name"
            @click="openActorSheet(a)"
          >
            <span class="detail-cast-avatar">
              <span class="detail-cast-initial" aria-hidden="true">{{ a.name.slice(0, 1) }}</span>
              <img
                v-if="a.avatar"
                :src="proxyImage(a.avatar)"
                alt=""
                class="detail-cast-img"
                loading="lazy"
                decoding="async"
                referrerpolicy="no-referrer"
                @error="onCastAvatarError"
              />
            </span>
            <span class="detail-cast-name">{{ a.name }}</span>
            <span v-if="a.role" class="detail-cast-role">{{ a.role }}</span>
          </button>
        </div>
        <div v-else class="detail-cast-rail" aria-hidden="true">
          <div v-for="i in 5" :key="i" class="detail-cast-card detail-cast-card--ghost">
            <span class="detail-cast-avatar skeleton"></span>
            <span class="detail-cast-ghost-line skeleton"></span>
          </div>
        </div>
      </section>

      <!-- 相关推荐（2027-01-01，对齐 CatTV 相关推荐栏；非 B 站走豆瓣条目推荐） -->
      <section
        v-if="!isBiliSite && (recItems.length || recLoading)"
        class="detail-rec-section mt-6"
        data-tv-section="detail-recommend"
      >
        <div class="detail-section-head">
          <h2 class="detail-section-title">相关推荐</h2>
          <span v-if="recLoading" class="detail-section-sub">正在为你挑选…</span>
          <span v-else class="detail-section-sub">来自豆瓣</span>
        </div>
        <div v-if="recItems.length" class="detail-rec-rail no-scrollbar">
          <button
            v-for="r in recItems"
            :key="r.vod_id"
            type="button"
            class="detail-rec-card"
            :title="r.vod_name"
            @click="openRecommend(r)"
          >
            <span class="detail-rec-poster">
              <span class="detail-rec-poster-inner">
                <PosterImage :src="r.vod_pic" :alt="r.vod_name" />
              </span>
              <span v-if="r.vod_score" class="detail-rec-score">{{ r.vod_score }}</span>
            </span>
            <span class="detail-rec-name">{{ r.vod_name }}</span>
            <span v-if="r.vod_year || r.vod_area" class="detail-rec-meta">
              {{ [r.vod_year, r.vod_area].filter(Boolean).join(' · ') }}
            </span>
          </button>
        </div>
        <div v-else class="detail-rec-rail" aria-hidden="true">
          <div v-for="i in 5" :key="i" class="detail-rec-card detail-rec-card--ghost">
            <span class="detail-rec-poster skeleton"></span>
            <span class="detail-rec-ghost-line skeleton"></span>
            <span class="detail-rec-ghost-line detail-rec-ghost-line--short skeleton"></span>
          </div>
        </div>
      </section>

      <!-- 懒加载哨兵：滚到评论区附近才拉评论/相关推荐/UP 主投稿，首屏不并发打满 TV 端运行时 -->
      <div v-if="isBiliSite && item" ref="biliLazySentinel" data-bili-lazy-sentinel class="h-px w-full"></div>
      <!-- B 站源评论区：按需懒加载，支持最热/最新切换与加载更多 -->
      <section
        v-if="isBiliSite && item"
        class="mt-5 rounded-xl border border-line bg-card/70 p-4 max-sm:px-3"
      >
        <!-- B 站互动：图标+文字分块（对齐 PiliPlus/newBV 的互动栏）；写操作需要登录 -->
        <div
          v-if="biliUgcId || biliMid"
          class="mb-3 border-b border-line pb-3"
          data-tv-section="bili-actions"
        >
          <div
            v-if="biliUgcId"
            class="grid grid-cols-3 gap-1.5 rounded-xl border border-line bg-field/45 p-1.5 sm:grid-cols-6"
          >
            <button
              type="button"
              class="flex min-w-0 flex-col items-center justify-center gap-1 rounded-lg px-1 py-2 text-xs transition disabled:opacity-50"
              :class="
                biliLiked
                  ? 'bg-[#fb7299]/15 font-medium text-[#fb7299]'
                  : 'text-ink-2 hover:bg-card-hover hover:text-ink'
              "
              :disabled="!!biliActBusy"
              :aria-pressed="biliLiked"
              :title="biliLiked ? '取消点赞' : '点赞'"
              @click="onBiliLike"
            >
              <svg class="h-5 w-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="M7 10v10H4a1 1 0 0 1-1-1v-8a1 1 0 0 1 1-1h3Z" :fill="biliLiked ? 'currentColor' : 'none'" />
                <path d="M7 10.5 10.8 4a1.6 1.6 0 0 1 2.9 1.2L13 10h4.7a2 2 0 0 1 2 2.4l-1.2 6.2a2 2 0 0 1-2 1.4H7" :fill="biliLiked ? 'currentColor' : 'none'" />
              </svg>
              <span class="flex min-w-0 items-center gap-1">
                <span class="truncate">{{ biliLiked ? '已点赞' : '点赞' }}</span>
                <span v-if="biliLikeCount" class="text-[10px] opacity-70">{{ formatBiliCount(biliLikeCount) }}</span>
              </span>
            </button>
            <button
              type="button"
              class="flex min-w-0 flex-col items-center justify-center gap-1 rounded-lg px-1 py-2 text-xs transition disabled:opacity-50"
              :class="
                biliCoined
                  ? 'bg-[#fb7299]/15 font-medium text-[#fb7299]'
                  : 'text-ink-2 hover:bg-card-hover hover:text-ink'
              "
              :disabled="!!biliActBusy || biliCoined"
              :aria-pressed="biliCoined"
              :title="biliCoined ? '已投币' : '投币'"
              @click="onBiliCoin"
            >
              <svg class="h-5 w-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <circle cx="12" cy="12" r="8.5" :fill="biliCoined ? 'currentColor' : 'none'" />
                <path d="M9 8.5h6M9 11.5h6M12 8.5v7.5" :stroke="biliCoined ? 'white' : 'currentColor'" />
              </svg>
              <span class="flex min-w-0 items-center gap-1">
                <span class="truncate">{{ biliCoined ? '已投币' : '投币' }}</span>
                <span v-if="biliCoinCount" class="text-[10px] opacity-70">{{ formatBiliCount(biliCoinCount) }}</span>
              </span>
            </button>
            <button
              type="button"
              class="flex min-w-0 flex-col items-center justify-center gap-1 rounded-lg px-1 py-2 text-xs transition disabled:opacity-50"
              :class="
                biliLiked && biliCoined && biliFaved
                  ? 'bg-[#fb7299]/15 font-medium text-[#fb7299]'
                  : 'text-ink-2 hover:bg-card-hover hover:text-ink'
              "
              :disabled="!!biliActBusy || (biliLiked && biliCoined && biliFaved)"
              :aria-pressed="biliLiked && biliCoined && biliFaved"
              title="一键三连（点赞 + 投币 + 收藏）"
              @click="onBiliTriple"
            >
              <svg class="h-5 w-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="M13 2.5 5.5 13H11l-1 8.5L18 11h-5.5l.5-8.5Z" :fill="biliLiked && biliCoined && biliFaved ? 'currentColor' : 'none'" />
              </svg>
              <span class="truncate">{{ biliActBusy === 'triple' ? '三连中…' : biliLiked && biliCoined && biliFaved ? '已三连' : '一键三连' }}</span>
            </button>
            <button
              v-if="biliUgcId"
              type="button"
              data-bili-fav-btn
              class="flex min-w-0 flex-col items-center justify-center gap-1 rounded-lg px-1 py-2 text-xs transition disabled:opacity-50"
              :class="
                biliFaved
                  ? 'bg-[#fb7299]/15 font-medium text-[#fb7299]'
                  : 'text-ink-2 hover:bg-card-hover hover:text-ink'
              "
              :disabled="!!biliActBusy"
              :aria-pressed="biliFaved"
              :title="biliFaved ? '已收藏，点击切换收藏夹' : 'B站收藏'"
              @click="onBiliFavorite"
            >
              <svg class="h-5 w-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="m12 3 2.8 5.7 6.2.9-4.5 4.4 1.1 6.2L12 17.3 6.4 20.2l1.1-6.2L3 9.6l6.2-.9L12 3Z" :fill="biliFaved ? 'currentColor' : 'none'" />
              </svg>
              <span class="flex min-w-0 items-center gap-1">
                <span class="truncate">{{ biliFaved ? '已收藏' : 'B站收藏' }}</span>
                <span v-if="biliFavCount" class="text-[10px] opacity-70">{{ formatBiliCount(biliFavCount) }}</span>
              </span>
            </button>
            <button
              v-if="biliUgcId"
              type="button"
              class="flex min-w-0 flex-col items-center justify-center gap-1 rounded-lg px-1 py-2 text-xs text-ink-2 transition hover:bg-card-hover hover:text-ink"
              title="分享视频（复制链接）"
              @click="onBiliShare"
            >
              <svg class="h-5 w-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <circle cx="18" cy="5" r="2.5" />
                <circle cx="6" cy="12" r="2.5" />
                <circle cx="18" cy="19" r="2.5" />
                <path d="m8.2 10.8 7.6-4.4M8.2 13.2l7.6 4.4" />
              </svg>
              <span class="flex min-w-0 items-center gap-1">
                <span class="truncate">分享</span>
                <span v-if="biliShareCount" class="text-[10px] opacity-70">{{ formatBiliCount(biliShareCount) }}</span>
              </span>
            </button>
            <button
              v-if="biliUgcId"
              type="button"
              class="flex min-w-0 flex-col items-center justify-center gap-1 rounded-lg px-1 py-2 text-xs text-ink-2 transition hover:bg-card-hover hover:text-ink disabled:opacity-50"
              :disabled="!!biliActBusy"
              @click="onBiliLater"
            >
              <svg class="h-5 w-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <circle cx="12" cy="12" r="8.5" />
                <path d="M12 7.5V12l3 2" />
              </svg>
              <span class="truncate">{{ biliActBusy === 'later' ? '添加中…' : '稍后再看' }}</span>
            </button>
          </div>

          <!-- B 站官方 AI 总结入口（站点专属，只在 B 站视频/番剧详情显示） -->
          <div v-if="isBiliSite && biliCommentId" class="mt-2 flex flex-wrap items-center gap-2">
            <button
              type="button"
              data-bili-ai-btn
              class="flex items-center gap-1.5 rounded-full border border-[#fb7299]/35 bg-[#fb7299]/10 px-3 py-1.5 text-xs font-medium text-[#fb7299] transition hover:bg-[#fb7299]/20"
              @click="openBiliAiSummary"
            >
              <svg class="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="M12 3.5 13.9 9l5.6 1.9-5.6 1.9L12 18.4l-1.9-5.6L4.5 10.9 10.1 9 12 3.5Z" />
                <path d="M19 16.5v4M17 18.5h4" />
              </svg>
              AI 总结
              <span class="rounded-full bg-[#fb7299]/20 px-1.5 py-0.5 text-[10px] font-normal">B站官方</span>
            </button>
          </div>

          <div v-if="biliMid || biliUgcId" class="mt-2 flex flex-wrap items-center gap-2">
            <button
              v-if="biliMid"
              type="button"
              class="flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs transition disabled:opacity-50"
              :class="
                biliFollowed
                  ? 'border-[#fb7299]/40 bg-[#fb7299]/10 font-medium text-[#fb7299]'
                  : 'border-line bg-card text-ink-2 hover:border-[#fb7299]/30 hover:bg-card-hover hover:text-ink'
              "
              :disabled="!!biliActBusy"
              :aria-pressed="biliFollowed"
              @click="onBiliFollow"
            >
              <svg class="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <circle cx="10" cy="8" r="3.2" />
                <path d="M4 20c.5-3.4 2.7-5.2 6-5.2s5.5 1.8 6 5.2M18 8v6M15 11h6" />
              </svg>
              {{ biliFollowed ? '已关注 UP 主' : `关注 ${biliFollowName}` }}
            </button>
            <button
              v-if="biliMid"
              type="button"
              class="flex items-center gap-1.5 rounded-full border border-line bg-card px-3 py-1.5 text-xs text-ink-2 transition hover:border-accent/30 hover:bg-card-hover hover:text-ink"
              @click="goBiliSpace"
            >
              <svg class="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <circle cx="10" cy="8" r="3.2" />
                <path d="M4 20c.5-3.4 2.7-5.2 6-5.2s5.5 1.8 6 5.2M16 12h5m-2.5-2.5L21 12l-2.5 2.5" />
              </svg>
              进入空间
            </button>
            <button
              v-if="biliUgcId"
              type="button"
              data-bili-more-btn
              class="flex items-center gap-1 rounded-full border px-3 py-1.5 text-xs transition"
              :class="
                biliMoreOpen || biliReportOpen
                  ? 'border-accent/40 bg-accent/10 text-accent'
                  : 'border-line bg-card text-ink-2 hover:border-accent/30 hover:bg-card-hover hover:text-ink'
              "
              :aria-expanded="biliMoreOpen || biliReportOpen"
              @click="biliMoreOpen = !biliMoreOpen; biliReportOpen = false"
            >
              更多
            </button>
            <span v-if="biliActBusy" class="text-xs text-ink-3">提交中…</span>
          </div>
          <!-- 更多操作：复制链接 / 分享 / 不感兴趣 / 举报视频 -->
          <div
            v-if="biliMoreOpen && biliUgcId"
            data-tv-scope
            data-tv-keep-open
            class="mt-2 flex flex-wrap gap-1.5 rounded-lg border border-line bg-field/50 p-2"
          >
            <button
              type="button"
              class="rounded-md border border-line bg-card px-3 py-1.5 text-xs text-ink-2 transition hover:border-accent/30 hover:text-ink"
              @click="onBiliCopyLink"
            >
              复制链接
            </button>
            <button
              type="button"
              class="rounded-md border border-line bg-card px-3 py-1.5 text-xs text-ink-2 transition hover:border-accent/30 hover:text-ink"
              @click="onBiliShare"
            >
              分享<span v-if="biliShareCount" class="ml-1 text-[10px] opacity-70">{{ formatBiliCount(biliShareCount) }}</span>
            </button>
            <button
              type="button"
              class="rounded-md border border-line bg-card px-3 py-1.5 text-xs text-ink-2 transition hover:border-accent/30 hover:text-ink"
              @click="onBiliDislike"
            >
              不感兴趣
            </button>
            <button
              type="button"
              class="rounded-md border border-rose-400/30 bg-rose-500/10 px-3 py-1.5 text-xs text-rose-400 transition hover:bg-rose-500/15"
              @click="openBiliReport"
            >
              举报视频
            </button>
          </div>
          <!-- 举报视频面板（B 站稿件投诉） -->
          <div
            v-if="biliReportOpen && biliUgcId"
            data-tv-scope
            data-tv-keep-open
            class="mt-2 rounded-lg border border-line bg-field/50 p-2.5 text-xs"
          >
            <div class="flex items-center justify-between gap-2">
              <span class="font-medium text-ink">举报视频 · 选择原因</span>
              <button
                type="button"
                data-bili-report-cancel
                class="rounded px-1.5 py-0.5 text-[11px] text-ink-3 hover:bg-card-hover hover:text-ink"
                @click="closeBiliReport"
              >
                取消
              </button>
            </div>
            <div class="mt-2 flex flex-wrap gap-1.5">
              <button
                v-for="(r, idx) in BILI_VIDEO_REPORT_REASONS"
                :key="r.tid"
                type="button"
                :data-bili-report-first="idx === 0 ? '' : undefined"
                class="rounded-full border px-2.5 py-1 text-[11px] transition"
                :class="
                  biliReportTid === r.tid
                    ? 'border-rose-400/50 bg-rose-500/15 font-medium text-rose-400'
                    : 'border-line bg-card text-ink-2 hover:text-ink'
                "
                @click="biliReportTid = r.tid"
              >
                {{ r.name }}
              </button>
            </div>
            <textarea
              v-model="biliReportDesc"
              data-tv-native-input
              rows="2"
              maxlength="200"
              spellcheck="false"
              placeholder="补充说明（选填）"
              class="mt-2 w-full resize-y rounded-md border border-line bg-field px-2.5 py-2 text-xs text-ink outline-none placeholder:text-ink-3 focus:border-accent"
            />
            <div class="mt-1.5 flex items-center gap-2">
              <button
                type="button"
                class="rounded-md bg-rose-500/85 px-3 py-1.5 text-xs font-medium text-white transition hover:bg-rose-500 disabled:opacity-50"
                :disabled="biliReportBusy"
                @click="submitBiliVideoReport"
              >
                {{ biliReportBusy ? '提交中…' : '提交举报' }}
              </button>
              <span v-if="biliReportErr" class="min-w-0 flex-1 text-[11px] leading-snug text-rose-400">
                {{ biliReportErr }}
              </span>
            </div>
          </div>
          <span v-if="biliActErr" class="mt-2 block text-xs leading-snug text-rose-400">
            {{ biliActErr }}
          </span>
          <span v-else-if="biliActMsg" class="mt-2 block text-xs leading-snug text-[#fb7299]">
            {{ biliActMsg }}
          </span>
        </div>

        <div class="flex flex-wrap items-center gap-2">
          <h2 class="text-sm font-medium text-ink">评论</h2>
          <span v-if="commentsTotal > 0" class="text-xs text-ink-3">{{ commentsTotal }}</span>
          <div class="ml-auto flex items-center gap-1">
            <button
              type="button"
              class="rounded-md px-2.5 py-1 text-xs transition"
              :class="
                onlyUpComments
                  ? 'bg-hot/20 font-medium text-hot'
                  : 'text-ink-3 hover:bg-card-hover hover:text-ink'
              "
              :aria-pressed="onlyUpComments"
              @click="onlyUpComments = !onlyUpComments"
            >
              只看UP
            </button>
            <button
              type="button"
              class="rounded-md px-2.5 py-1 text-xs transition"
              :class="
                onlyPicComments
                  ? 'bg-accent/15 font-medium text-accent'
                  : 'text-ink-3 hover:bg-card-hover hover:text-ink'
              "
              :aria-pressed="onlyPicComments"
              @click="onlyPicComments = !onlyPicComments"
            >
              只看带图
            </button>
            <button
              type="button"
              class="rounded-md px-2.5 py-1 text-xs transition"
              :class="
                commentsSort === 1
                  ? 'bg-accent/15 font-medium text-accent'
                  : 'text-ink-3 hover:bg-card-hover hover:text-ink'
              "
              :disabled="commentsLoading"
              @click="changeCommentsSort(1)"
            >
              最热
            </button>
            <button
              type="button"
              class="rounded-md px-2.5 py-1 text-xs transition"
              :class="
                commentsSort === 0
                  ? 'bg-accent/15 font-medium text-accent'
                  : 'text-ink-3 hover:bg-card-hover hover:text-ink'
              "
              :disabled="commentsLoading"
              @click="changeCommentsSort(0)"
            >
              最新
            </button>
          </div>
        </div>

        <div
          v-if="commentActionErr || commentActionMsg"
          class="mt-2 rounded-md px-2.5 py-2 text-[11px] leading-snug"
          :class="commentActionErr ? 'bg-rose-500/10 text-rose-400' : 'bg-accent/10 text-accent'"
        >
          {{ commentActionErr || commentActionMsg }}
        </div>

        <!-- 发评论（写操作需要登录；动态/直播等不支持评论的类型不显示） -->
        <div
          v-if="!commentsDisabled && biliCommentId"
          class="mt-3 rounded-lg border border-line bg-field/40 p-2.5"
        >
          <textarea
            v-model="commentDraft"
            data-tv-native-input
            rows="2"
            spellcheck="false"
            maxlength="1000"
            placeholder="发一条友善的评论…"
            class="w-full resize-y rounded-md border border-line bg-field px-2.5 py-2 text-xs text-ink outline-none placeholder:text-ink-3 focus:border-accent"
            @keydown.ctrl.enter.prevent="submitBiliComment"
          />
          <!-- 评论输入增强：快捷表情 / @用户 -->
          <div class="mt-1.5 flex flex-wrap items-center gap-1">
            <span class="mr-0.5 text-[11px] text-ink-3">表情</span>
            <button
              v-for="e in COMMENT_QUICK_EMOJIS"
              :key="e"
              type="button"
              class="rounded border border-line bg-card px-1.5 py-0.5 text-sm leading-none transition hover:border-accent/40 hover:bg-card-hover"
              :title="`插入表情 ${e}`"
              @click="insertCommentDraft(e)"
            >
              {{ e }}
            </button>
            <template v-if="commentMentionNames.length">
              <span class="ml-1 mr-0.5 text-[11px] text-ink-3">@</span>
              <button
                v-for="name in commentMentionNames"
                :key="name"
                type="button"
                class="max-w-[7.5rem] truncate rounded-full border border-line bg-card px-2 py-0.5 text-[11px] text-ink-2 transition hover:border-accent/40 hover:text-accent"
                :title="`@${name}`"
                @click="insertCommentDraft('@' + name + ' ', true)"
              >
                @{{ name }}
              </button>
            </template>
          </div>
          <div class="mt-2 flex flex-wrap items-center gap-2">
            <button
              type="button"
              class="rounded-md bg-accent px-3 py-1.5 text-xs font-medium text-on-accent transition hover:bg-accent-dim disabled:opacity-50"
              :disabled="!commentDraft.trim() || commentPosting"
              @click="submitBiliComment"
            >
              {{ commentPosting ? '发布中…' : '发布评论' }}
            </button>
            <span v-if="commentPostErr" class="basis-full text-[11px] leading-snug text-rose-400">
              {{ commentPostErr }}
            </span>
            <span v-else-if="commentPostMsg" class="basis-full text-[11px] leading-snug text-accent">
              {{ commentPostMsg }}
            </span>
          </div>
        </div>

        <div
          v-if="commentsDisabled"
          class="mt-3 rounded-lg bg-field/60 px-3 py-4 text-center text-xs text-ink-3"
        >
          {{ commentsDisabledText }}
        </div>
        <div v-else-if="commentsLoading" class="mt-3 space-y-3">
          <div v-for="i in 3" :key="i" class="flex gap-2.5">
            <div class="skeleton h-8 w-8 shrink-0 rounded-full" />
            <div class="min-w-0 flex-1 space-y-1.5">
              <div class="skeleton h-3 w-1/4 rounded" />
              <div class="skeleton h-3 w-4/5 rounded" />
            </div>
          </div>
        </div>
        <div
          v-else-if="commentsError && !commentsRef.length"
          class="mt-3 flex items-center justify-between gap-2 rounded-lg bg-field/60 px-3 py-3 text-xs text-ink-2"
        >
          <span class="min-w-0 flex-1 leading-snug">评论加载失败：{{ commentsError }}</span>
          <button
            type="button"
            class="shrink-0 rounded-md border border-line bg-card px-2.5 py-1 text-xs text-ink hover:bg-card-hover"
            @click="loadComments(true, !commentsSortTouched)"
          >
            重试
          </button>
        </div>
        <div
          v-else-if="!visibleComments.length"
          class="mt-3 rounded-lg bg-field/60 px-3 py-4 text-center text-xs text-ink-3"
        >
          {{
            onlyUpComments || onlyPicComments
              ? commentsRef.length
                ? '当前筛选条件下暂无评论，可切换筛选查看全部'
                : '暂无评论'
              : '暂无评论'
          }}
        </div>
        <template v-else>
          <div class="mt-2">
            <div
              v-for="c in visibleComments"
              :key="c.rpid"
              class="border-t border-line/70 py-3 first:border-t-0"
            >
              <div class="flex gap-2.5">
                <img
                  v-if="c.avatar"
                  :src="proxyImage(c.avatar)"
                  alt=""
                  class="h-8 w-8 shrink-0 rounded-full bg-field object-cover"
                  referrerpolicy="no-referrer"
                  loading="lazy"
                />
                <div
                  v-else
                  class="grid h-8 w-8 shrink-0 place-items-center rounded-full bg-accent/15 text-xs font-medium text-accent"
                >
                  {{ (c.uname || '匿').slice(0, 1) }}
                </div>
                <div class="min-w-0 flex-1">
                  <div class="flex flex-wrap items-center gap-1.5 text-xs">
                    <span class="font-medium text-ink">{{ c.uname || '匿名用户' }}</span>
                    <span
                      v-if="c.isTop"
                      class="rounded bg-[#fb7299]/15 px-1 py-0.5 text-[10px] leading-none text-[#fb7299]"
                    >置顶</span>
                    <span
                      v-if="c.isUp"
                      class="rounded bg-hot/20 px-1 py-0.5 text-[10px] leading-none text-hot"
                    >UP</span>
                    <span class="text-ink-3">{{ c.timeText }}</span>
                  </div>
                  <div
                    class="mt-1 whitespace-pre-wrap break-words text-[13px] leading-relaxed text-ink-2"
                    :class="isBiliCommentCollapsed(c) ? 'max-h-[4.8rem] overflow-hidden' : ''"
                  >
                    {{ c.message }}
                  </div>
                  <!-- 评论图片（B 站评论附带图片） -->
                  <div v-if="c.pictures?.length" class="mt-1.5 flex flex-wrap gap-1.5">
                    <img
                      v-for="(src, pi) in c.pictures"
                      :key="pi"
                      :src="proxyImage(src)"
                      alt="评论图片"
                      class="h-20 w-20 rounded-md border border-line bg-field object-cover"
                      referrerpolicy="no-referrer"
                      loading="lazy"
                    />
                  </div>
                  <div class="mt-1.5 flex flex-wrap items-center gap-2 text-[11px] text-ink-3">
                    <button
                      type="button"
                      class="inline-flex items-center gap-1 rounded px-1.5 py-0.5 transition hover:bg-accent/10 disabled:opacity-50"
                      :class="c.liked ? 'text-accent' : ''"
                      :disabled="!!commentLikeBusy[c.rpid]"
                      :aria-pressed="!!c.liked"
                      @click="toggleBiliCommentLike(c)"
                    >
                      {{ c.liked ? '已赞' : '赞' }} {{ c.like }}
                    </button>
                    <button
                      type="button"
                      :data-bili-reply-target="c.rpid"
                      class="rounded px-1.5 py-0.5 text-[11px] text-ink-3 transition hover:bg-accent/10 hover:text-accent"
                      @click="openBiliReply(c)"
                    >
                      回复
                    </button>
                    <span v-if="c.rcount">回复 {{ c.rcount }}</span>
                    <button
                      v-if="c.rcount || (c.replies && c.replies.length)"
                      type="button"
                      class="rounded px-1.5 py-0.5 text-[11px] text-accent transition hover:bg-accent/10"
                      @click="toggleReplies(c)"
                    >
                      {{
                        isRepliesExpanded(c)
                          ? '收起回复'
                          : (c.rcount || 0) > (c.replies?.length || 0)
                            ? `展开全部 ${c.rcount} 条回复`
                            : `查看回复 ${c.replies?.length || c.rcount || 0}`
                      }}
                    </button>
                    <button
                      v-if="isLongBiliComment(c)"
                      type="button"
                      class="rounded px-1.5 py-0.5 text-[11px] text-accent transition hover:bg-accent/10"
                      @click="toggleBiliCommentFold(c)"
                    >
                      {{ isBiliCommentCollapsed(c) ? '展开全文' : '收起' }}
                    </button>
                    <button
                      type="button"
                      class="rounded px-1.5 py-0.5 text-[11px] text-ink-3 transition hover:bg-card-hover hover:text-ink"
                      @click="openCommentReport(c)"
                    >
                      举报
                    </button>
                    <button
                      v-if="isMyBiliComment(c)"
                      type="button"
                      class="rounded px-1.5 py-0.5 text-[11px] text-rose-400 transition hover:bg-rose-500/10"
                      @click="openCommentDelete(c)"
                    >
                      删除
                    </button>
                  </div>
                  <!-- 回复某条评论 / 楼中楼（B 站评论写操作） -->
                  <div
                    v-if="replyTarget && replyTarget.root === c.rpid"
                    data-tv-scope
                    data-tv-keep-open
                    class="mt-2 rounded-lg border border-line bg-field/60 p-2"
                  >
                    <div class="mb-1 flex items-center gap-2 text-[11px] text-ink-3">
                      <span class="min-w-0 flex-1 truncate">回复 @{{ replyTarget.uname }}</span>
                      <button
                        type="button"
                        class="shrink-0 rounded px-1.5 py-0.5 text-[11px] text-ink-3 hover:bg-card-hover hover:text-ink"
                        @click="cancelBiliReply"
                      >
                        取消
                      </button>
                    </div>
                    <textarea
                      v-model="replyDraft"
                      data-bili-reply-input
                      data-tv-first
                      data-tv-native-input
                      rows="2"
                      spellcheck="false"
                      maxlength="1000"
                      placeholder="回复一条友善的评论…"
                      class="w-full resize-y rounded-md border border-line bg-field px-2.5 py-2 text-xs text-ink outline-none placeholder:text-ink-3 focus:border-accent"
                      @keydown.ctrl.enter.prevent="submitBiliReply(c)"
                    />
                    <div class="mt-1.5 flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        class="rounded-md bg-accent px-2.5 py-1 text-xs font-medium text-on-accent transition hover:bg-accent-dim disabled:opacity-50"
                        :disabled="!replyDraft.trim() || replyPosting"
                        @click="submitBiliReply(c)"
                      >
                        {{ replyPosting ? '发布中…' : '发布回复' }}
                      </button>
                      <span v-if="replyPostErr" class="basis-full text-[11px] leading-snug text-rose-400">
                        {{ replyPostErr }}
                      </span>
                      <span v-else-if="replyPostMsg" class="basis-full text-[11px] leading-snug text-accent">
                        {{ replyPostMsg }}
                      </span>
                    </div>
                  </div>
                  <div
                    v-if="isRepliesExpanded(c)"
                    class="mt-2 space-y-1.5 rounded-lg bg-field/60 px-2.5 py-2"
                  >
                    <div
                      v-for="r in replyState(c.rpid)?.list || []"
                      :key="r.rpid"
                      class="flex items-start gap-2 text-xs leading-relaxed"
                    >
                      <div class="min-w-0 flex-1 whitespace-pre-wrap break-words text-ink-2">
                        <span class="font-medium text-ink">{{ r.uname || '匿名用户' }}</span>
                        <span v-if="biliReplyTargetName(c, r)" class="text-ink-3"> 回复 @{{ biliReplyTargetName(c, r) }}</span>：
                        {{ r.message }}
                      </div>
                      <div class="flex shrink-0 items-center gap-1 text-[11px] text-ink-3">
                        <button
                          type="button"
                          class="rounded px-1 py-0.5 transition hover:bg-accent/10 disabled:opacity-50"
                          :class="r.liked ? 'text-accent' : ''"
                          :disabled="!!commentLikeBusy[r.rpid]"
                          :aria-pressed="!!r.liked"
                          @click="toggleBiliCommentLike(c, r)"
                        >
                          {{ r.liked ? '已赞' : '赞' }} {{ r.like }}
                        </button>
                        <button
                          type="button"
                          :data-bili-reply-target="r.rpid"
                          class="rounded px-1 py-0.5 transition hover:bg-accent/10 hover:text-accent"
                          @click="openBiliReply(c, r)"
                        >
                          回复
                        </button>
                        <button
                          type="button"
                          class="rounded px-1 py-0.5 transition hover:bg-card-hover hover:text-ink"
                          @click="openCommentReport(c, r)"
                        >
                          举报
                        </button>
                        <button
                          v-if="isMyBiliComment(r)"
                          type="button"
                          class="rounded px-1 py-0.5 text-rose-400 transition hover:bg-rose-500/10"
                          @click="openCommentDelete(c, r)"
                        >
                          删除
                        </button>
                      </div>
                    </div>
                    <div v-if="replyState(c.rpid)?.loading" class="text-[11px] text-ink-3">
                      正在加载回复…
                    </div>
                    <div v-else-if="replyState(c.rpid)?.error" class="flex items-center gap-2 text-[11px] text-hot">
                      <span class="min-w-0 flex-1">回复加载失败：{{ replyState(c.rpid)?.error }}</span>
                      <button
                        type="button"
                        class="shrink-0 rounded bg-card px-2 py-0.5 text-[11px] text-ink-2"
                        @click="loadReplies(c, 1, false)"
                      >
                        重试
                      </button>
                    </div>
                    <button
                      v-else-if="hasMoreReplies(c)"
                      type="button"
                      class="rounded px-1 py-0.5 text-[11px] text-accent hover:bg-accent/10 disabled:opacity-50"
                      :disabled="replyState(c.rpid)?.loadingMore"
                      @click="loadReplies(c, (replyState(c.rpid)?.page || 1) + 1, true)"
                    >
                      {{ replyState(c.rpid)?.loadingMore ? '正在加载…' : `加载更多回复（${replyState(c.rpid)?.list.length || 0}/${replyState(c.rpid)?.total || c.rcount}）` }}
                    </button>
                    <div
                      v-else-if="replyState(c.rpid)?.list?.length && !replyState(c.rpid)?.loading"
                      class="text-[11px] text-ink-3"
                    >
                      已显示全部回复
                    </div>
                  </div>
                  <div
                    v-else-if="c.replies && c.replies.length"
                    class="mt-2 space-y-1.5 rounded-lg bg-field/60 px-2.5 py-2"
                  >
                    <div
                      v-for="r in c.replies"
                      :key="r.rpid"
                      class="flex items-start gap-2 text-xs leading-relaxed"
                    >
                      <div class="min-w-0 flex-1 whitespace-pre-wrap break-words text-ink-2">
                        <span class="font-medium text-ink">{{ r.uname || '匿名用户' }}</span>
                        <span v-if="biliReplyTargetName(c, r)" class="text-ink-3"> 回复 @{{ biliReplyTargetName(c, r) }}</span>：
                        {{ r.message }}
                      </div>
                      <div class="flex shrink-0 items-center gap-1 text-[11px] text-ink-3">
                        <button
                          type="button"
                          class="rounded px-1 py-0.5 transition hover:bg-accent/10 disabled:opacity-50"
                          :class="r.liked ? 'text-accent' : ''"
                          :disabled="!!commentLikeBusy[r.rpid]"
                          :aria-pressed="!!r.liked"
                          @click="toggleBiliCommentLike(c, r)"
                        >
                          {{ r.liked ? '已赞' : '赞' }} {{ r.like }}
                        </button>
                        <button
                          type="button"
                          :data-bili-reply-target="r.rpid"
                          class="rounded px-1 py-0.5 transition hover:bg-accent/10 hover:text-accent"
                          @click="openBiliReply(c, r)"
                        >
                          回复
                        </button>
                        <button
                          type="button"
                          class="rounded px-1 py-0.5 transition hover:bg-card-hover hover:text-ink"
                          @click="openCommentReport(c, r)"
                        >
                          举报
                        </button>
                        <button
                          v-if="isMyBiliComment(r)"
                          type="button"
                          class="rounded px-1 py-0.5 text-rose-400 transition hover:bg-rose-500/10"
                          @click="openCommentDelete(c, r)"
                        >
                          删除
                        </button>
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>
          <div class="mt-2 flex justify-center">
            <button
              v-if="hasMoreComments"
              type="button"
              class="rounded-md border border-line bg-field px-3 py-1.5 text-xs text-ink-2 transition hover:bg-card-hover hover:text-ink disabled:opacity-50"
              :disabled="commentsLoadingMore"
              @click="loadComments(false, false)"
            >
              {{ commentsLoadingMore ? '正在加载…' : '加载更多评论' }}
            </button>
            <span v-else class="py-1 text-[11px] text-ink-3">已经到底了</span>
          </div>
        </template>
      </section>

      <!-- B 站 UP 主更多视频（来自 UP 主空间投稿列表） -->
      <section
        v-if="isBiliSite && item && biliMid && (spaceLoading || spaceRef.length)"
        class="mt-5 rounded-xl border border-line bg-card/70 p-4 max-sm:px-3"
        data-tv-section="bili-up-videos"
      >
        <div class="mb-3 flex items-center gap-2">
          <h2 class="text-sm font-medium text-ink">UP主更多视频</h2>
          <span class="truncate text-xs text-ink-3">{{ biliFollowName }}</span>
          <span v-if="spaceLoading" class="text-xs text-ink-3">加载中…</span>
          <button
            type="button"
            class="ml-auto shrink-0 rounded-md border border-line bg-field px-2.5 py-1 text-[11px] text-ink-2 transition hover:border-accent/40 hover:text-accent"
            @click="goBiliSpace"
          >
            查看完整空间
          </button>
        </div>
        <div v-if="spaceRef.length" class="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
          <div
            v-for="r in spaceRef"
            :key="r.vod_id"
            data-poster-card
            class="group relative min-w-0 text-left"
            @click="openRelated(r)"
          >
            <div class="pointer-events-none relative z-10">
              <div class="aspect-video overflow-hidden rounded-lg bg-field">
                <PosterImage :src="r.vod_pic" :alt="r.vod_name" :site="site" :vod-id="r.vod_id" />
              </div>
              <div class="mt-1.5 line-clamp-2 text-[13px] font-medium leading-snug text-ink group-hover:text-accent">
                {{ r.vod_name }}
              </div>
              <div class="mt-1 truncate text-[11px] text-ink-3">
                {{ r.vod_remarks }}
              </div>
            </div>
            <button
              type="button"
              data-poster-card-action
              class="absolute inset-0 z-0 rounded-lg outline-none"
              :aria-label="r.vod_name"
              @click.stop="openRelated(r)"
            ></button>
          </div>
        </div>
      </section>

      <!-- B 站相关推荐（UGC 视频），独立于评论区卡片 -->
      <section
        v-if="isBiliSite && item && (relatedLoading || relatedRef.length || relatedError)"
        class="mt-5 rounded-xl border border-line bg-card/70 p-4 max-sm:px-3"
        data-tv-section="bili-related"
      >
        <div class="mb-3 flex items-center gap-2">
          <h2 class="text-sm font-medium text-ink">相关推荐</h2>
          <span v-if="relatedLoading" class="text-xs text-ink-3">加载中…</span>
        </div>
        <div v-if="relatedError && !relatedRef.length" class="text-xs text-ink-3">
          相关推荐加载失败：{{ relatedError }}
        </div>
        <div v-else class="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
          <div
            v-for="r in relatedRef"
            :key="r.vod_id"
            data-poster-card
            class="group relative min-w-0 text-left"
            @click="openRelated(r)"
          >
            <div class="pointer-events-none relative z-10">
              <div class="aspect-video overflow-hidden rounded-lg bg-field">
                <PosterImage :src="r.vod_pic" :alt="r.vod_name" :site="site" :vod-id="r.vod_id" />
              </div>
              <div class="mt-1.5 line-clamp-2 text-[13px] font-medium leading-snug text-ink group-hover:text-accent">
                {{ r.vod_name }}
              </div>
              <div class="mt-1 truncate text-[11px] text-ink-3">
                {{ r.vod_actor }}<span v-if="r.vod_remarks"> · {{ r.vod_remarks }}</span>
              </div>
            </div>
            <button
              type="button"
              data-poster-card-action
              class="absolute inset-0 z-0 rounded-lg outline-none"
              :aria-label="r.vod_name"
              @click.stop="openRelated(r)"
            ></button>
          </div>
        </div>
      </section>
    </template>
  </div>

  <!-- 举报评论弹层：电视遥控用方向键选择原因 -->
  <div
    v-if="commentReportTarget"
    data-tv-scope
    data-tv-keep-open
    class="fixed inset-0 z-[220] grid place-items-center bg-black/60 p-4"
    @click.self="closeCommentReport"
  >
    <div class="w-full max-w-md rounded-xl border border-line bg-card p-4 text-ink shadow-2xl">
      <div class="flex items-center gap-2">
        <h3 class="flex-1 text-sm font-medium text-ink">举报评论</h3>
        <button
          type="button"
          class="rounded px-2 py-0.5 text-xs text-ink-3 transition hover:bg-card-hover hover:text-ink"
          @click="closeCommentReport"
        >
          关闭
        </button>
      </div>
      <p class="mt-1.5 line-clamp-2 text-xs leading-relaxed text-ink-3">
        @{{ commentReportTarget.uname }}：{{ commentReportTarget.message }}
      </p>
      <p class="mt-3 text-[11px] text-ink-3">选择举报原因</p>
      <div class="mt-1.5 grid grid-cols-2 gap-1.5 sm:grid-cols-3">
        <button
          v-for="(r, i) in BILI_COMMENT_REPORT_REASONS"
          :key="r.value"
          type="button"
          class="rounded-md border border-line bg-field px-2.5 py-1.5 text-xs text-ink-2 transition hover:border-accent/40 hover:bg-card-hover hover:text-ink disabled:opacity-50"
          :disabled="commentReportBusy"
          :data-bili-report-first="i === 0 ? '1' : undefined"
          :data-tv-first="i === 0 ? 'true' : undefined"
          @click="submitCommentReport(r.value)"
        >
          {{ r.label }}
        </button>
      </div>
      <p v-if="commentReportErr" class="mt-2 text-[11px] leading-snug text-rose-400">{{ commentReportErr }}</p>
      <p v-if="commentReportBusy" class="mt-2 text-[11px] text-ink-3">提交中…</p>
    </div>
  </div>

  <!-- 删除评论确认弹层（只对自己发布的评论显示入口） -->
  <div
    v-if="commentDeleteTarget"
    data-tv-scope
    data-tv-keep-open
    class="fixed inset-0 z-[220] grid place-items-center bg-black/60 p-4"
    @click.self="closeCommentDelete"
  >
    <div class="w-full max-w-sm rounded-xl border border-line bg-card p-4 text-ink shadow-2xl">
      <h3 class="text-sm font-medium text-ink">删除这条{{ commentDeleteTarget.isReply ? '回复' : '评论' }}？</h3>
      <p class="mt-1.5 line-clamp-2 text-xs leading-relaxed text-ink-3">
        @{{ commentDeleteTarget.uname }}：{{ commentDeleteTarget.message }}
      </p>
      <p class="mt-1.5 text-[11px] text-ink-3">删除后无法恢复。</p>
      <div class="mt-4 flex justify-end gap-2">
        <button
          type="button"
          data-bili-delete-cancel
          data-tv-first
          class="rounded-md border border-line bg-field px-3 py-1.5 text-xs text-ink-2 transition hover:bg-card-hover hover:text-ink"
          @click="closeCommentDelete"
        >
          取消
        </button>
        <button
          type="button"
          class="rounded-md bg-hot px-3 py-1.5 text-xs font-medium text-white transition disabled:opacity-50"
          :disabled="commentDeleteBusy"
          @click="confirmCommentDelete"
        >
          {{ commentDeleteBusy ? '删除中…' : '确认删除' }}
        </button>
      </div>
      <p v-if="commentDeleteErr" class="mt-2 text-[11px] leading-snug text-rose-400">{{ commentDeleteErr }}</p>
    </div>
  </div>

  <!-- B 站收藏夹选择弹层 -->
  <div
    v-if="favPickerOpen"
    data-tv-scope
    data-tv-keep-open
    class="fixed inset-0 z-[220] grid place-items-center bg-black/60 p-4"
    @click.self="closeBiliFavPicker"
  >
    <div class="w-full max-w-md rounded-xl border border-line bg-card p-4 text-ink shadow-2xl">
      <div class="flex items-center gap-2">
        <h3 class="flex-1 text-sm font-medium text-ink">收藏到 B 站收藏夹</h3>
        <button
          type="button"
          class="rounded px-2 py-0.5 text-xs text-ink-3 transition hover:bg-card-hover hover:text-ink"
          @click="closeBiliFavPicker"
        >
          关闭
        </button>
      </div>
      <div v-if="favPickerLoading" class="mt-3 space-y-1.5">
        <div v-for="i in 3" :key="i" class="skeleton h-10 rounded-lg" />
      </div>
      <div v-else-if="favPickerError && !favPickerList.length" class="mt-3 rounded-lg bg-field/60 px-3 py-3 text-xs text-ink-2">
        {{ favPickerError }}
      </div>
      <div v-else class="bili-fav-picker-list mt-2 space-y-1 overflow-y-auto pr-1" style="max-height: 18rem; max-height: min(18rem, 45vh)">
        <button
          v-for="(f, i) in favPickerList"
          :key="f.id"
          type="button"
          data-bili-fav-folder
          class="flex w-full items-center gap-2 rounded-lg border border-line bg-field px-3 py-2 text-left text-xs transition hover:border-accent/40 hover:bg-card-hover disabled:opacity-50"
          :disabled="!!favPickerBusyId || favPickerUnfavBusy"
          :data-tv-first="i === 0 ? 'true' : undefined"
          @click="pickBiliFavFolder(f)"
        >
          <span class="min-w-0 flex-1 truncate font-medium text-ink">{{ f.title || '未命名收藏夹' }}</span>
          <span class="shrink-0 text-[11px] text-ink-3">{{ f.count }} 个内容</span>
          <span v-if="favPickerBusyId === f.id" class="shrink-0 text-[11px] text-accent">收藏中…</span>
        </button>
      </div>
      <p v-if="favPickerError && favPickerList.length" class="mt-2 text-[11px] leading-snug text-rose-400">{{ favPickerError }}</p>
      <div v-if="!favPickerLoading" class="mt-3 flex flex-wrap items-center justify-end gap-2">
        <button
          v-if="biliFaved"
          type="button"
          class="rounded-md border border-line bg-field px-3 py-1.5 text-xs text-rose-400 transition hover:border-rose-400/50 disabled:opacity-50"
          :disabled="favPickerUnfavBusy || !!favPickerBusyId"
          @click="unfavoriteFromPicker"
        >
          {{ favPickerUnfavBusy ? '取消收藏中…' : '取消 B 站收藏' }}
        </button>
      </div>
    </div>
  </div>

  <!-- B 站官方 AI 总结弹层（站点专属，不接通用 AI 面板） -->
  <Teleport to="body">
    <div
      v-if="biliAiOpen && biliCommentId"
      data-tv-scope
      data-tv-keep-open
      class="fixed inset-0 z-[225] grid place-items-center bg-black/70 p-3 sm:p-6"
      @click.self="closeBiliAiSummary"
    >
      <div
        data-bili-ai-modal
        class="flex max-h-[88vh] w-full max-w-2xl flex-col overflow-hidden rounded-xl border border-white/10 bg-[#15161a] text-ink shadow-2xl"
      >
        <BiliAiSummaryPanel
          :site="site"
          :id="biliCommentId"
          :title="item?.vod_name"
          @close="closeBiliAiSummary"
        />
      </div>
    </div>
  </Teleport>

  <!-- 全部剧集面板（2027-01-01）：完整分段网格 + 分段胶囊，复用详情页原有选集逻辑 -->
  <Teleport to="body">
    <div
      v-if="allEpOpen"
      data-tv-scope
      data-tv-keep-open
      class="detail-sheet-backdrop detail-sheet-backdrop--ep"
      @click.self="closeAllEpisodes()"
    >
      <div data-all-eps-sheet class="detail-sheet detail-ep-sheet" role="dialog" aria-modal="true" aria-label="全部剧集">
        <div class="detail-sheet-head">
          <div class="min-w-0 flex-1">
            <h3 class="detail-sheet-title">全部剧集</h3>
            <p class="detail-sheet-sub truncate">{{ lines[activeLine]?.name || '当前线路' }} · 共 {{ epCount }} 集</p>
          </div>
          <button
            type="button"
            data-ep-order-toggle
            class="detail-soft-btn detail-ep-order-btn"
            :class="{ 'is-on': epReverse }"
            :title="epReverse ? '当前倒序，点击切回正序' : '当前正序，点击切换倒序'"
            :aria-pressed="epReverse"
            @click="toggleEpOrder"
          >
            {{ epReverse ? '倒序' : '正序' }}
          </button>
          <button
            type="button"
            data-detail-sheet-first
            class="detail-sheet-close"
            @click="closeAllEpisodes()"
          >
            关闭
          </button>
        </div>
        <!-- 分段胶囊：每 100 集一段（2026-11-04），只在真的超过 100 集时出现 -->
        <div v-if="epPages > 1" class="detail-ep-pages">
          <button
            v-for="p in epPages"
            :key="p"
            type="button"
            class="detail-page-pill"
            :class="p - 1 === epPage ? 'is-active' : ''"
            @click="selectEpPage(p - 1)"
          >
            {{ epPageRangeLabel(p - 1) }}
          </button>
        </div>
        <!--
          选集区自己滚：max-h 用视口比例，TV 的 CSS 视口比 PC 小得多。
          ★ 不给 tabindex / data-tv-scroll（2026-11-04 修正）。
            加了它会成为**焦点停靠点**，而它的矩形包住所有集数按钮，
            几何上 primary=0+0.6 折扣，于是从第 1 集按下键先落到这个
            空容器上（画一根左竖条），再按才进第 3 行。
            滚动不需要它：tv-nav 的 scrollIntoViewWithin 会滚最近的
            可滚祖先，焦点移到视口外的集数时自然跟着滚。
        -->
        <div ref="epScrollEl" class="detail-ep-scroll mt-3 -mx-2 max-h-[52vh] overflow-y-auto px-2 pb-2 pt-1">
          <div
            class="grid gap-2 max-sm:gap-1.5"
            :class="
              epLongNames
                ? /* 老内核（Chrome 66）不认 CSS min()/calc() 的网格轨道，inline style 会被丢弃；
                     横屏至少两列靠这个类兜底，新内核的 inline style 再把它细化到 2~6 列 */
                  'landscape:grid-cols-2'
                : 'grid-cols-3 max-sm:grid-cols-4 sm:grid-cols-5 md:grid-cols-8 lg:grid-cols-6 xl:grid-cols-8'
            "
            :style="epGridStyle"
          >
            <button
              v-for="(ep, epIdx) in epSlice"
              :key="ep.name + ep.url"
              type="button"
              class="detail-ep-grid-btn relative rounded-md bg-card px-2 py-2 text-center text-[13px] text-ink-2 transition hover:bg-accent/20 hover:text-accent max-sm:px-1 max-sm:py-2 max-sm:text-[12px]"
              :class="{ 'is-current': epOriginalIndex(epIdx) === shelfAnchorIndex }"
              :data-ep-index="epOriginalIndex(epIdx)"
              :title="isNewEp(epOriginalIndex(epIdx)) ? `${ep.name} · 自上次看新增` : ep.name"
              @click="haptic(8); play(ep); closeAllEpisodes(false)"
              @focus="revealEpLabel"
            >
              <!-- 长集名不截断：格子按最宽自适应；仍放不下时可横滚，聚焦自动居中 -->
              <span class="ep-label no-scrollbar block overflow-x-auto whitespace-nowrap">{{ ep.name }}</span>
              <!-- 新集数红点：格子小（一行 8 个），点比角标省地方 -->
              <span
                v-if="isNewEp(epOriginalIndex(epIdx))"
                class="absolute right-1 top-1 h-1.5 w-1.5 rounded-full bg-accent"
              />
              <span
                v-if="epWatchPct(epOriginalIndex(epIdx)) > 0"
                class="detail-ep-grid-progress"
                aria-hidden="true"
              >
                <i :style="{ width: epWatchPct(epOriginalIndex(epIdx)) + '%' }"></i>
              </span>
            </button>
          </div>
        </div>
        <div class="detail-sheet-foot">
          <span>共 {{ epCount }} 集</span>
          <span v-if="epPages > 1">第 {{ epPage + 1 }} / {{ epPages }} 段</span>
        </div>
      </div>
    </div>
  </Teleport>

  <!-- 换源弹层（2027-01-02）：当前源 + 聚合搜索找到的其他同名站点，点一下直达 -->
  <Teleport to="body">
    <div
      v-if="sourceSheetOpen"
      data-tv-scope
      data-tv-keep-open
      class="detail-sheet-backdrop"
      @click.self="closeSourceSheet()"
    >
      <div data-source-sheet class="detail-sheet detail-source-sheet" role="dialog" aria-modal="true" aria-label="换源">
        <div class="detail-sheet-head">
          <div class="min-w-0 flex-1">
            <h3 class="detail-sheet-title">换源</h3>
            <p class="detail-sheet-sub">
              <template v-if="otherState === 'loading' && !otherSourceCandidates.length">正在查找其他可播的源…</template>
              <template v-else-if="otherSourceCandidates.length">
                其他源找到 {{ otherSourceCandidates.length }} 个可播<template v-if="otherScanning"><span class="opacity-60"> · 仍在查找…</span></template>
              </template>
              <template v-else>其他源暂未找到同名可播的站点</template>
            </p>
          </div>
          <button
            type="button"
            data-detail-sheet-first
            class="detail-sheet-close"
            @click="closeSourceSheet()"
          >关闭</button>
        </div>
        <div
          class="detail-source-grid"
          :class="'detail-source-grid--n' + Math.min(3, 1 + otherSourceCandidates.length)"
        >
          <div class="detail-source-item is-current" aria-current="true">
            <span class="detail-source-item-name">{{ siteNameOf(site) }}</span>
            <span class="detail-source-item-meta">当前</span>
          </div>
          <button
            v-for="c in otherSourceCandidates"
            :key="'other:' + c.site + c.vod_id"
            type="button"
            class="detail-source-item"
            :title="`${c.site_name || c.site}${c.remarks ? ' · ' + c.remarks : ''}`"
            @click="pickOtherSource(c)"
          >
            <span class="detail-source-item-name">{{ c.site_name || c.site }}</span>
            <span v-if="c.remarks" class="detail-source-item-meta">{{ c.remarks }}</span>
          </button>
        </div>
        <div
          v-if="otherState === 'loading' && !otherSourceCandidates.length"
          class="detail-source-grid"
          aria-hidden="true"
        >
          <span v-for="i in 4" :key="'sg:' + i" class="detail-source-ghost skeleton"></span>
        </div>
        <p
          v-else-if="otherState !== 'loading' && !otherSourceCandidates.length"
          class="detail-source-empty"
        >当前源仍可正常播放；想扩大范围可以看看全部搜索结果。</p>
        <div v-if="searchTitle" class="detail-source-foot">
          <button type="button" class="detail-source-search" @click="sourceSearchAll">
            查看全部搜索结果
          </button>
        </div>
      </div>
    </div>
  </Teleport>

  <!-- 全部演员弹层（2027-01-01）：角标「全部 N 位」打开完整网格，点卡片继续进演员资料 -->
  <Teleport to="body">
    <div
      v-if="allCastOpen"
      data-tv-scope
      data-tv-keep-open
      class="detail-sheet-backdrop detail-sheet-backdrop--actor"
      @click.self="closeAllCast()"
    >
      <div data-all-cast-sheet class="detail-sheet detail-cast-sheet" role="dialog" aria-modal="true" aria-label="全部演员">
        <div class="detail-sheet-head">
          <div class="min-w-0 flex-1">
            <h3 class="detail-sheet-title">全部演员</h3>
            <p class="detail-sheet-sub">共 {{ actorCards.length }} 位 · 点卡片看资料</p>
          </div>
          <button
            type="button"
            data-detail-sheet-first
            class="detail-sheet-close"
            @click="closeAllCast()"
          >关闭</button>
        </div>
        <div class="detail-cast-grid">
          <button
            v-for="a in actorCards"
            :key="'all:' + a.key"
            type="button"
            class="detail-cast-card detail-cast-card--grid"
            :data-actor-key="a.key"
            :title="a.role ? `${a.name} · ${a.role}` : a.name"
            @click="openActorFromAllCast(a)"
          >
            <span class="detail-cast-avatar">
              <span class="detail-cast-initial" aria-hidden="true">{{ a.name.slice(0, 1) }}</span>
              <img
                v-if="a.avatar"
                :src="proxyImage(a.avatar)"
                alt=""
                class="detail-cast-img"
                loading="lazy"
                decoding="async"
                referrerpolicy="no-referrer"
                @error="onCastAvatarError"
              />
            </span>
            <span class="detail-cast-name">{{ a.name }}</span>
            <span v-if="a.role" class="detail-cast-role">{{ a.role }}</span>
          </button>
        </div>
      </div>
    </div>
  </Teleport>

  <!-- 演员资料弹层（2027-01-01）：点演员卡打开，TV 可返回/Esc 关闭 -->
  <Teleport to="body">
    <div
      v-if="actorSheet"
      data-tv-scope
      data-tv-keep-open
      class="detail-sheet-backdrop detail-sheet-backdrop--actor"
      @click.self="closeActorSheet()"
    >
      <div class="detail-sheet detail-actor-sheet" role="dialog" aria-modal="true" aria-label="演员资料">
        <div class="detail-actor-head">
          <span class="detail-cast-avatar detail-cast-avatar--lg">
            <span class="detail-cast-initial" aria-hidden="true">{{ actorSheet.name.slice(0, 1) }}</span>
            <img
              v-if="(actorSheetPerson && actorSheetPerson.avatar) || actorSheet.avatar"
              :src="proxyImage((actorSheetPerson && actorSheetPerson.avatar) || actorSheet.avatar)"
              alt=""
              class="detail-cast-img"
              referrerpolicy="no-referrer"
              @error="onCastAvatarError"
            />
          </span>
          <div class="min-w-0 flex-1">
            <h3 class="detail-sheet-title">{{ (actorSheetPerson && actorSheetPerson.name) || actorSheet.name }}</h3>
            <p v-if="actorSheetPerson && actorSheetPerson.latin" class="detail-actor-latin">{{ actorSheetPerson.latin }}</p>
            <p v-if="actorSheet.role" class="detail-actor-role">{{ actorSheet.role }}</p>
          </div>
          <button type="button" class="detail-sheet-close" @click="closeActorSheet()">关闭</button>
        </div>
        <div v-if="actorSheetLoading" class="detail-actor-loading">
          <span class="detail-actor-loading-dot"></span>
          正在加载资料…
        </div>
        <template v-else-if="actorSheetPerson">
          <p v-if="actorSheetPerson.shortInfo" class="detail-actor-short">{{ actorSheetPerson.shortInfo }}</p>
          <div v-if="actorSheetPerson.meta && actorSheetPerson.meta.length" class="detail-actor-meta">
            <div v-for="row in actorSheetPerson.meta" :key="row[0]" class="detail-actor-meta-row">
              <span class="detail-actor-meta-k">{{ row[0] }}</span>
              <span class="detail-actor-meta-v">{{ row[1] }}</span>
            </div>
          </div>
        </template>
        <p v-else class="detail-actor-empty">暂无更多资料，可以搜搜 TA 参演的作品。</p>
        <div class="detail-sheet-actions">
          <button type="button" data-detail-sheet-first class="detail-sheet-primary" @click="searchActorWorks">
            搜索 TA 的作品
          </button>
        </div>
      </div>
    </div>
  </Teleport>

  <!-- 误关小窗恢复条（2027-01-01）：点关闭/按返回误触后 6.5 秒内一键接着原进度看 -->
  <button
    v-if="inlineRecover && !inlineActive"
    type="button"
    data-inline-recover
    class="detail-inline-recover"
    :aria-label="`已关闭小窗，继续播放 ${inlineRecover.label}`"
    @click="restoreInline"
  >
    <span class="detail-inline-recover-icon" aria-hidden="true">
      <svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z" /></svg>
    </span>
    <span class="detail-inline-recover-text">已关闭小窗 · {{ inlineRecover.label }}</span>
    <span class="detail-inline-recover-action">继续播放</span>
  </button>

  <!-- 竖屏底部「继续看」常驻条（2027-01-01）：滑过主按钮后出现，内嵌播放/误关恢复时自动让位 -->
  <button
    v-if="showCompact && !inlineActive && lines.length && !inlineRecover"
    type="button"
    data-mobile-resume
    class="detail-mobile-resume"
    :aria-label="`${mobileResumeTitle}，${mobileResumeSub}`"
    @click="onMobileResumeClick"
  >
    <span class="detail-mobile-resume-play" aria-hidden="true">
      <svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z" /></svg>
    </span>
    <span class="detail-mobile-resume-body">
      <span class="detail-mobile-resume-title">{{ mobileResumeTitle }}</span>
      <span class="detail-mobile-resume-sub">{{ mobileResumeSub }}</span>
    </span>
    <svg class="detail-mobile-resume-chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d="m9 6 6 6-6 6" />
    </svg>
  </button>
</template>
