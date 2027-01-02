<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import {
  addFavorite,
  addLxSource,
  addMusicLibrarySource,
  addToPlaylist,
  cleanupMusicLibrary,
  createPlaylist,
  deleteDownload,
  deleteLxSource,
  deleteMusicSource,
  deletePlaylist,
  discoverSpeakers,
  downloadAction,
  downloadFileUrl,
  exportPlaylist,
  fetchDownloads,
  fetchFavorites,
  fetchHistory,
  fetchLxFromUrl,
  fetchLxSources,
  fetchAccountPlaylists,
  fetchMusicAccounts,
  fetchMusicComments,
  fetchMusicDiagnostics,
  fetchMusicGroups,
  fetchMusicLibraryHealth,
  fetchMusicLibraryLibs,
  fetchMusicRecommend,
  fetchMusicResolvers,
  fetchLyrics,
  fetchMuseStatus,
  clearSpeakerVoiceHistory,
  fetchOnlineMeta,
  fetchSpeakerConfig,
  fetchXiaomiDevices,
  fetchXiaomiStatus,
  importTextPlaylist,
  logoutXiaomi,
  movePlaylistTrack,
  renamePlaylist,
  saveLyrics,
  setDownloadQuota,
  setMuseEnabled,
  setSpeakerConfig,
  startBatchDownloads,
  startXiaomiQr,
  testLxSource,
  updateMusicResolvers,
  updateLxSource,
  fetchMusicSources,
  fetchOnlineCharts,
  fetchPlaylists,
  fetchTrack,
  fetchTracks,
  importMusicPlaylist,
  musicAccountAction,
  onlineSearch,
  removeFavorite,
  removeFromPlaylist,
  scanMusic,
  startDownload,
  syncAccountPlaylist,
  type LxSource,
  type MusicAccountInfo,
  type MusicComment,
  type MusicDownload,
  type MusicLibraryLib,
  type MusicPlaylist,
  type MusicResolverStatus,
  type MusicRuntimeInfo,
  type MusicSource,
  type MusicTrack,
  type OnlineChartRef,
  type SpeakerConfigState,
  type SpeakerDevice,
  type SpeakerVoiceHistoryEntry,
  type UserPlaylistItem,
  type XiaomiLoginState,
  type XiaomiSpeakerStatus,
} from '@/api/music'
import { fetchLibraryDir, type LibraryList } from '@/api/library'
import {
  musicPlayer,
  moveQueueItem,
  nextTrack,
  playQueueItem,
  playTrack,
  prevTrack,
  removeQueueItem,
  restoreMusicSession,
  seekToMs,
  setOutput,
  setPlaybackRate,
  setRepeat,
  setSleepTimer,
  setVolume,
  togglePlay,
  toggleShuffle,
  type PlayableTrack,
} from '@/stores/musicPlayer'
import {
  refreshSpeakerVoiceBridgeStatus,
  setMusicVoiceEnabled,
  speakerVoiceUi,
} from '@/stores/musicVoice'
import { openLiveWebPage } from '@/api/nativeBridge'
import { isTvShell } from '@/compat/shell'
import { copyText } from '@/utils/biliInteract'
import { findActiveLineIndex, findActiveWordIndex, formatTime, parseLyrics } from '@/utils/lyrics'
import { qrSvg as makeQrSvg } from '@/utils/qr'
import KtvStage from '@/components/music/KtvStage.vue'
import ShellStatusBar from '@/components/layout/ShellStatusBar.vue'
import PillSelect from '@/components/common/PillSelect.vue'
import LibraryAddDialog from '@/components/library/LibraryAddDialog.vue'
import PanLibraryDialog from '@/components/library/PanLibraryDialog.vue'

type Tab = 'library' | 'online' | 'charts' | 'playlists' | 'ktv' | 'settings'
const TABS: { id: Tab; label: string }[] = [
  { id: 'library', label: '曲库' },
  { id: 'online', label: '在线' },
  { id: 'charts', label: '榜单' },
  { id: 'playlists', label: '歌单' },
  { id: 'ktv', label: 'KTV' },
  { id: 'settings', label: '来源与设置' },
]

const route = useRoute()
const router = useRouter()

const tab = ref<Tab>(normalizeTab(route.query.tab))

function normalizeTab(v: unknown): Tab {
  const s = String(v || '')
  if (s === 'online' || s === 'charts' || s === 'playlists' || s === 'ktv' || s === 'settings') return s
  return 'library'
}

function scrollMusicTop() {
  try {
    const reduce = typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches
    window.scrollTo({ top: 0, behavior: reduce ? 'auto' : 'smooth' })
  } catch {
    window.scrollTo(0, 0)
  }
}

function setTab(t: Tab) {
  tab.value = t
  const q: Record<string, string> = {}
  if (t !== 'library') q.tab = t
  if (route.query.now === '1') q.now = '1'
  void router.replace({ path: '/music', query: q })
  if (t === 'charts') void loadCharts()
  scrollMusicTop()
}

function exitMusic() {
  if (window.history.length > 1) router.back()
  else void router.push({ name: 'home' })
}

/**
 * TV 返回键：音乐模块内两次返回才回首页。
 *
 * 第一下只给提示并吃掉按键，2.5 秒内再按一次才 replace 到首页；
 * 取代壳默认的一次返回直接 router.back() 退出。
 */
const MUSIC_BACK_CONFIRM_MS = 2500
let lastMusicBackAt = 0
function handleMusicTvBack(): boolean {
  if (route.name !== 'music') return false
  const now = Date.now()
  if (now - lastMusicBackAt < MUSIC_BACK_CONFIRM_MS) {
    lastMusicBackAt = 0
    if (toastTimer) {
      window.clearTimeout(toastTimer)
      toastTimer = undefined
    }
    toastMsg.value = ''
    void router.replace({ name: 'home' })
    return true
  }
  lastMusicBackAt = now
  toast('再按一次返回首页')
  return true
}

watch(
  () => route.query.tab,
  (v) => {
    const t = normalizeTab(v)
    if (t !== tab.value) {
      tab.value = t
      if (t === 'charts') void loadCharts()
    }
  },
)

const toastMsg = ref('')
let toastTimer: number | undefined
function toast(msg: string) {
  toastMsg.value = msg
  if (toastTimer) window.clearTimeout(toastTimer)
  toastTimer = window.setTimeout(() => {
    toastMsg.value = ''
  }, 2600)
}

// 文档站说明：复用 nativeBridge 的端分流（TV 端内网页 / 桌面系统浏览器 / Web 新标签）
const MUSIC_GUIDE_URL = 'https://upchr.github.io/meow/guide/music'
const KTV_GUIDE_URL = 'https://upchr.github.io/meow/guide/ktv'
async function openGuidePage(url: string, what: string) {
  const mode = await openLiveWebPage(url, what, '音乐')
  if (mode === 'tv' || mode === 'ios' || mode === 'desktop') return
  const shell = document.documentElement.dataset.shell || 'web'
  if (shell === 'tv' || shell === 'tauri') {
    const ok = await copyText(url)
    toast(ok ? `已复制${what}，可在手机或电脑浏览器打开` : `${what}：${url}`)
    return
  }
  window.open(url, '_blank', 'noopener')
}
function openMusicGuide(anchor = '', what = '《音乐与音响》说明') {
  void openGuidePage(anchor ? `${MUSIC_GUIDE_URL}#${anchor}` : MUSIC_GUIDE_URL, what)
}
function openKtvGuide(anchor = '', what = '《KTV》说明') {
  void openGuidePage(anchor ? `${KTV_GUIDE_URL}#${anchor}` : KTV_GUIDE_URL, what)
}
/** 顶栏「指南」按当前分区跳到站点对应章节。 */
function openCurrentGuide() {
  if (tab.value === 'ktv') return openKtvGuide()
  if (tab.value === 'library') return openMusicGuide('一、本地曲库', '《曲库》说明')
  if (tab.value === 'online') return openMusicGuide('二、在线搜索与解析', '《在线》说明')
  if (tab.value === 'charts') return openMusicGuide('榜单', '《榜单》说明')
  if (tab.value === 'playlists') return openMusicGuide('三、歌单与平台账号同步', '《歌单》说明')
  return openMusicGuide()
}

// ------------------------------------------------------------ 曲库

const sources = ref<MusicSource[]>([])
const runtime = ref<MusicRuntimeInfo | null>(null)
const tracks = ref<MusicTrack[]>([])
const total = ref(0)
const page = ref(1)
const pageSize = 80
const libQuery = ref('')
const sourceFilter = ref('')
const kindFilter = ref<'all' | 'audio' | 'mv'>('all')
const sortFilter = ref('default')
const libraryView = ref<'list' | 'artists' | 'albums'>('list')
const libraryGroups = ref<{ name: string; count: number; coverUrl?: string }[]>([])
const loadingGroups = ref(false)
const filterArtist = ref('')
const filterAlbum = ref('')
const selectedIds = ref<string[]>([])
const sortOptions = [
  { value: 'default', label: '默认排序' },
  { value: 'recent', label: '最近添加' },
  { value: 'title', label: '按歌名' },
  { value: 'artist', label: '按歌手' },
  { value: 'album', label: '按专辑' },
  { value: 'duration', label: '按时长' },
]
const libraryViewOptions = [
  { value: 'list', label: '列表' },
  { value: 'artists', label: '歌手' },
  { value: 'albums', label: '专辑' },
]
const sourceFilterOptions = computed(() => [
  { value: '', label: '全部来源' },
  ...sources.value.map((s) => ({ value: s.id, label: s.name || s.id })),
])
const kindFilterOptions = [
  { value: 'all', label: '音频 + MV' },
  { value: 'audio', label: '仅音频' },
  { value: 'mv', label: '仅 MV' },
]
function onSourceFilterChange(v: string | number) {
  sourceFilter.value = String(v)
  page.value = 1
  void loadLibrary()
}
function onKindFilterChange(v: string | number) {
  kindFilter.value = v as 'all' | 'audio' | 'mv'
  page.value = 1
  void loadLibrary()
}
function onSortChange(v: string | number) {
  sortFilter.value = String(v)
  page.value = 1
  void loadLibrary()
}
function onLibraryViewChange(v: string | number) {
  libraryView.value = v as 'list' | 'artists' | 'albums'
  selectedIds.value = []
  if (v === 'artists') void loadGroups('artist')
  else if (v === 'albums') void loadGroups('album')
  else void loadLibrary()
}
async function loadGroups(by: 'artist' | 'album') {
  loadingGroups.value = true
  try {
    const r = await fetchMusicGroups(by)
    libraryGroups.value = r.groups || []
  } catch (e) {
    toast(e instanceof Error ? e.message : '读取分组失败')
    libraryGroups.value = []
  } finally {
    loadingGroups.value = false
  }
}
function openArtistGroup(name: string) {
  filterArtist.value = name
  filterAlbum.value = ''
  libraryView.value = 'list'
  page.value = 1
  void loadLibrary()
}
function openAlbumGroup(name: string) {
  filterAlbum.value = name
  filterArtist.value = ''
  libraryView.value = 'list'
  page.value = 1
  void loadLibrary()
}
function clearGroupFilter() {
  filterArtist.value = ''
  filterAlbum.value = ''
  page.value = 1
  void loadLibrary()
}
function toggleSelectTrack(id: string) {
  const i = selectedIds.value.indexOf(id)
  if (i >= 0) selectedIds.value.splice(i, 1)
  else selectedIds.value.push(id)
}
function selectAllVisible() {
  if (tracks.value.length && selectedIds.value.length === tracks.value.length) {
    selectedIds.value = []
    return
  }
  selectedIds.value = tracks.value.map((t) => t.id)
}
const selectedTracks = computed(() => tracks.value.filter((t) => selectedIds.value.includes(t.id)))
const loadingTracks = ref(false)
const scanning = ref(false)
const libError = ref('')
let queryTimer: number | undefined
const trackCache = reactive(new Map<string, MusicTrack>())

async function loadLibrary() {
  loadingTracks.value = true
  libError.value = ''
  try {
    const r = await fetchTracks({
      q: libQuery.value.trim(),
      source: sourceFilter.value,
      kind: kindFilter.value === 'all' ? '' : kindFilter.value,
      artist: filterArtist.value,
      album: filterAlbum.value,
      sort: sortFilter.value,
      page: page.value,
      pageSize,
    })
    tracks.value = r.items || []
    total.value = r.total || 0
    for (const t of tracks.value) trackCache.set(t.id, t)
    selectedIds.value = selectedIds.value.filter((id) => tracks.value.some((t) => t.id === id))
  } catch (e) {
    libError.value = e instanceof Error ? e.message : String(e)
    tracks.value = []
    total.value = 0
  } finally {
    loadingTracks.value = false
  }
}

function onQueryInput() {
  if (queryTimer) window.clearTimeout(queryTimer)
  queryTimer = window.setTimeout(() => {
    page.value = 1
    void loadLibrary()
  }, 280)
}

function changePage(delta: number) {
  const pages = Math.max(1, Math.ceil(total.value / pageSize))
  const next = Math.min(pages, Math.max(1, page.value + delta))
  if (next === page.value) return
  page.value = next
  void loadLibrary()
}

const totalPages = computed(() => Math.max(1, Math.ceil(total.value / pageSize)))

async function loadSources() {
  try {
    const r = await fetchMusicSources()
    sources.value = r.sources || []
    runtime.value = r.runtime || null
  } catch {
    /* 页面其他区仍可用 */
  }
}

// 音乐来源复用「影视片库」体系：本地 / WebDAV / SMB / Alist / 网盘统一从 Library 选择目录
const sourceModalOpen = ref(false)
const sourceAdding = ref(false)
const libraryLibs = ref<MusicLibraryLib[]>([])
const sourceLibId = ref('')
const sourceLibPath = ref('')
const sourceBrowse = ref<LibraryList | null>(null)
const sourceBrowseLoading = ref(false)
const sourceNewName = ref('')
const libAddDialogOpen = ref(false)
const panLibDialogOpen = ref(false)
const sourceLibCurrent = computed(() => libraryLibs.value.find((x) => x.id === sourceLibId.value) || null)

function libTypeLabel(type?: string) {
  if (type === 'local') return '本地目录'
  if (type === 'webdav') return 'WebDAV'
  if (type === 'smb') return 'SMB'
  if (type === 'alist') return 'Alist'
  if (type === 'pan') return '网盘'
  return type || '片库'
}

async function loadLibraryLibs() {
  try {
    const r = await fetchMusicLibraryLibs()
    libraryLibs.value = r.libs || []
  } catch (e) {
    toast(e instanceof Error ? e.message : '读取片库失败')
  }
}

async function openSourceModal() {
  sourceModalOpen.value = true
  sourceLibId.value = ''
  sourceLibPath.value = ''
  sourceBrowse.value = null
  sourceNewName.value = ''
  await loadLibraryLibs()
}

function closeSourceModal() {
  sourceModalOpen.value = false
  libAddDialogOpen.value = false
  panLibDialogOpen.value = false
}

async function pickLibraryForSource(libId: string, path = '') {
  sourceLibId.value = libId
  sourceLibPath.value = path
  sourceBrowseLoading.value = true
  try {
    sourceBrowse.value = await fetchLibraryDir(libId, path)
  } catch (e) {
    toast(e instanceof Error ? e.message : '读取目录失败')
    sourceBrowse.value = null
  } finally {
    sourceBrowseLoading.value = false
  }
}

function sourceCrumbParts() {
  return sourceLibPath.value ? sourceLibPath.value.split('/').filter(Boolean) : []
}
async function sourceCrumbTo(idx: number) {
  if (!sourceLibId.value) return
  const parts = sourceCrumbParts().slice(0, idx)
  await pickLibraryForSource(sourceLibId.value, parts.join('/'))
}
async function sourceEnterDir(path: string) {
  await pickLibraryForSource(sourceLibId.value, path)
}
async function onLibDialogSaved() {
  libAddDialogOpen.value = false
  panLibDialogOpen.value = false
  const before = new Set(libraryLibs.value.map((x) => x.id))
  await loadLibraryLibs()
  const fresh = libraryLibs.value.find((x) => !before.has(x.id))
  toast('片库已创建，请选择其中的音乐目录')
  if (fresh) await pickLibraryForSource(fresh.id, '')
}

async function onAddLibrarySource() {
  if (!sourceLibId.value || sourceAdding.value) return
  sourceAdding.value = true
  try {
    const r = await addMusicLibrarySource(sourceLibId.value, sourceLibPath.value, sourceNewName.value.trim())
    if (!r.ok) throw new Error(r.msg || '添加失败')
    sourceModalOpen.value = false
    toast(`已添加音乐目录「${r.source?.name || ''}」，开始扫描…`)
    await loadSources()
    await onScan()
  } catch (e) {
    toast(e instanceof Error ? e.message : '添加失败')
  } finally {
    sourceAdding.value = false
  }
}

async function onRemoveSource(id: string, name: string) {
  if (!window.confirm(`移除音乐目录「${name}」？已扫描的该目录曲目会从曲库移除，歌单里的引用保留。`)) return
  try {
    await deleteMusicSource(id)
    await loadSources()
    await loadLibrary()
    toast('已移除来源')
  } catch (e) {
    toast(e instanceof Error ? e.message : '移除失败')
  }
}

async function onScan() {
  if (scanning.value) return
  scanning.value = true
  try {
    const r = await scanMusic()
    toast(`扫描完成：${r.tracks} 首${r.errors ? `，${r.errors} 个文件跳过` : ''}（${r.elapsedMs || 0}ms）`)
    page.value = 1
    await loadLibrary()
  } catch (e) {
    toast(e instanceof Error ? e.message : '扫描失败')
  } finally {
    scanning.value = false
  }
}

function isFav(id: string) {
  return favorites.value.includes(id)
}

async function toggleFav(track: MusicTrack) {
  try {
    if (isFav(track.id)) {
      const r = await removeFavorite(track.id)
      favorites.value = r.favorites || []
    } else {
      const r = await addFavorite(track.id)
      favorites.value = r.favorites || []
    }
  } catch (e) {
    toast(e instanceof Error ? e.message : '收藏失败')
  }
}

async function batchFavoriteSelected() {
  const list = selectedTracks.value
  if (!list.length) return
  try {
    const allFav = list.every((t) => isFav(t.id))
    let last: string[] = favorites.value
    for (const t of list) {
      const r = allFav ? await removeFavorite(t.id) : await addFavorite(t.id)
      last = r.favorites || last
    }
    favorites.value = last
    toast(allFav ? `已取消收藏 ${list.length} 首` : `已收藏 ${list.length} 首`)
  } catch (e) {
    toast(e instanceof Error ? e.message : '批量收藏失败')
  }
}
function batchPlaySelected() {
  const list = selectedTracks.value
  if (!list.length) return
  playFromLibrary(list[0], list)
}
function batchDownloadSelected() {
  void onBatchDownloadTracks(selectedTracks.value)
}
function batchAddPlaylistSelected() {
  openBatchAddPlaylist(selectedTracks.value)
}
const libraryHealth = ref<{
  missing: MusicTrack[]
  duplicates: { key: string; items: MusicTrack[] }[]
  trackCount: number
} | null>(null)
const healthBusy = ref(false)
async function onCheckLibrary() {
  if (healthBusy.value) return
  healthBusy.value = true
  try {
    const r = await fetchMusicLibraryHealth()
    libraryHealth.value = { missing: r.missing || [], duplicates: r.duplicates || [], trackCount: r.trackCount || 0 }
    toast(`曲库检查完成：${libraryHealth.value.missing.length} 首缺失，${libraryHealth.value.duplicates.length} 组重复`)
  } catch (e) {
    toast(e instanceof Error ? e.message : '曲库检查失败')
  } finally {
    healthBusy.value = false
  }
}
async function onCleanupLibrary(action: 'remove_missing' | 'remove_duplicates') {
  const count = action === 'remove_missing'
    ? libraryHealth.value?.missing.length || 0
    : libraryHealth.value?.duplicates.reduce((n, g) => n + Math.max(0, g.items.length - 1), 0) || 0
  if (!count) {
    toast(action === 'remove_missing' ? '没有缺失曲目' : '没有重复曲目')
    return
  }
  if (!window.confirm(`${action === 'remove_missing' ? '清理缺失曲目' : '清理重复曲目'} ${count} 首？歌单里的引用会保留。`)) return
  healthBusy.value = true
  try {
    const r = await cleanupMusicLibrary(action)
    toast(`已清理 ${r.removed ?? 0} 首，剩余 ${r.remaining ?? ''} 首`)
    await onCheckLibrary()
    await loadLibrary()
  } catch (e) {
    toast(e instanceof Error ? e.message : '清理失败')
  } finally {
    healthBusy.value = false
  }
}

// ------------------------------------------------------------ 收藏/歌单/历史/下载

const favorites = ref<string[]>([])
const playlists = ref<MusicPlaylist[]>([])
const history = ref<{ trackId: string; at: number; posMs: number }[]>([])
const historyTracks = ref<MusicTrack[]>([])
const downloads = ref<MusicDownload[]>([])
const lxSources = ref<LxSource[]>([])
const diag = ref<Record<string, unknown> | null>(null)
const activePlaylistId = ref('')
const playlistTracks = ref<MusicTrack[]>([])

const favoriteTracks = computed(() => {
  const ids = favorites.value
  const found: MusicTrack[] = []
  for (const id of ids) {
    const t = trackCache.get(id)
    if (t) found.push(t)
  }
  return found
})

const activePlaylist = computed(() => playlists.value.find((p) => p.id === activePlaylistId.value) || null)
type CollectionView = 'playlist' | 'favorites' | 'history'
const collectionView = ref<CollectionView>('playlist')

function selectCollection(v: CollectionView) {
  collectionView.value = v
  if (v === 'history') void loadHistory()
  if (v === 'playlist' && activePlaylistId.value) void loadActivePlaylist()
}

async function resolveTracks(ids: string[], onlineTracks: MusicTrack[] = []): Promise<MusicTrack[]> {
  const onlineMap = new Map<string, MusicTrack>()
  for (const t of onlineTracks) if (t && t.id) onlineMap.set(t.id, t)
  const wanted: string[] = []
  const seen = new Set<string>()
  for (const id of ids.slice(0, 500)) {
    if (!id || seen.has(id)) continue
    seen.add(id)
    wanted.push(id)
  }
  const resolved = new Map<string, MusicTrack>()
  const missing: string[] = []
  for (const id of wanted) {
    const t = trackCache.get(id) || onlineMap.get(id)
    if (t) {
      trackCache.set(id, t)
      resolved.set(id, t)
    } else {
      missing.push(id)
    }
  }
  // 本地/历史里未被缓存的曲目并发解析（最多 6 路），避免大歌单串行等很久、切换卡顿。
  let cursor = 0
  const worker = async () => {
    while (cursor < missing.length) {
      const id = missing[cursor++]
      try {
        const r = await fetchTrack(id)
        if (r.item) {
          trackCache.set(id, r.item)
          resolved.set(id, r.item)
        }
      } catch {
        /* 曲目可能已删除 */
      }
    }
  }
  const workers: Promise<void>[] = []
  for (let i = 0; i < Math.min(6, missing.length); i++) workers.push(worker())
  await Promise.all(workers)
  const out: MusicTrack[] = []
  for (const id of wanted) {
    const t = resolved.get(id)
    if (t) out.push(t)
  }
  return out
}

async function loadPlaylists() {
  try {
    const r = await fetchPlaylists()
    playlists.value = r.playlists || []
    if (!activePlaylistId.value && playlists.value.length) activePlaylistId.value = playlists.value[0].id
    await loadActivePlaylist()
  } catch {
    /* ignore */
  }
}

async function loadActivePlaylist() {
  if (!activePlaylistId.value) {
    playlistTracks.value = []
    return
  }
  const p = playlists.value.find((x) => x.id === activePlaylistId.value)
  if (!p) {
    playlistTracks.value = []
    return
  }
  playlistTracks.value = await resolveTracks(p.trackIds || [], p.onlineTracks || [])
}

async function selectPlaylist(id: string) {
  collectionView.value = 'playlist'
  activePlaylistId.value = id
  await loadActivePlaylist()
}

const newPlaylistName = ref('')
async function onCreatePlaylist() {
  const name = newPlaylistName.value.trim()
  if (!name) return
  try {
    const r = await createPlaylist(name)
    playlists.value = r.playlists || []
    newPlaylistName.value = ''
    const created = playlists.value[playlists.value.length - 1]
    if (created) {
      activePlaylistId.value = created.id
      collectionView.value = 'playlist'
    }
    toast('已创建歌单')
  } catch (e) {
    toast(e instanceof Error ? e.message : '创建失败')
  }
}

async function onDeletePlaylist(id: string) {
  if (!window.confirm('删除这个歌单？曲库里的歌曲不受影响。')) return
  try {
    const r = await deletePlaylist(id)
    playlists.value = r.playlists || []
    if (activePlaylistId.value === id) activePlaylistId.value = playlists.value[0]?.id || ''
    await loadActivePlaylist()
    if (!activePlaylistId.value) collectionView.value = 'favorites'
  } catch (e) {
    toast(e instanceof Error ? e.message : '删除失败')
  }
}

async function onRenamePlaylist() {
  const p = activePlaylist.value
  if (!p) return
  const name = window.prompt('修改歌单名称', p.name)
  if (!name || !name.trim() || name.trim() === p.name) return
  try {
    const r = await renamePlaylist(p.id, name.trim())
    if (!r.ok) throw new Error(r.msg || '重命名失败')
    playlists.value = playlists.value.map((x) => (x.id === p.id && r.playlist ? r.playlist : x))
    toast('歌单已重命名')
  } catch (e) {
    toast(e instanceof Error ? e.message : '重命名失败')
  }
}

async function onMovePlaylistTrack(track: MusicTrack, delta: number) {
  const p = activePlaylist.value
  if (!p) return
  try {
    const r = await movePlaylistTrack(p.id, track.id, delta)
    if (!r.ok) throw new Error(r.msg || '调整顺序失败')
    if (r.playlist) {
      playlists.value = playlists.value.map((x) => (x.id === p.id ? (r.playlist as MusicPlaylist) : x))
    }
    await loadActivePlaylist()
  } catch (e) {
    toast(e instanceof Error ? e.message : '调整顺序失败')
  }
}

const textImportOpen = ref(false)
const textImportName = ref('')
const textImportContent = ref('')
const textImportBusy = ref(false)
function openTextImport() {
  textImportName.value = ''
  textImportContent.value = ''
  textImportOpen.value = true
}
async function onImportTextPlaylist() {
  const text = textImportContent.value.trim()
  if (!text || textImportBusy.value) return
  textImportBusy.value = true
  try {
    const r = await importTextPlaylist(textImportName.value.trim() || '导入的歌单', text)
    if (!r.ok) throw new Error(r.msg || '导入失败')
    playlists.value = r.playlists || playlists.value
    textImportOpen.value = false
    if (r.playlist?.id) {
      activePlaylistId.value = r.playlist.id
      collectionView.value = 'playlist'
      await loadActivePlaylist()
    }
    toast(`导入完成：共 ${r.imported || 0} 首（本地 ${r.matchedLocal || 0}，在线 ${r.matchedOnline || 0}${r.unmatched ? `，未匹配 ${r.unmatched}` : ''}）`)
  } catch (e) {
    toast(e instanceof Error ? e.message : '导入失败')
  } finally {
    textImportBusy.value = false
  }
}

async function onExportPlaylist(format: 'm3u' | 'txt') {
  const p = activePlaylist.value
  if (!p) return
  try {
    const r = await exportPlaylist(p.id, format)
    if (!r.ok || !r.text) throw new Error(r.msg || '导出失败')
    const blob = new Blob([r.text], { type: format === 'm3u' ? 'audio/x-mpegurl;charset=utf-8' : 'text/plain;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = r.filename || `${p.name}.${format}`
    document.body.appendChild(a)
    a.click()
    a.remove()
    window.setTimeout(() => URL.revokeObjectURL(url), 2000)
    toast(`已导出 ${format.toUpperCase()} 歌单`)
  } catch (e) {
    toast(e instanceof Error ? e.message : '导出失败')
  }
}

async function loadHistory() {
  try {
    const r = await fetchHistory()
    history.value = r.items || []
    const ids = history.value.slice(0, 50).map((h) => h.trackId)
    const fetched = await resolveTracks(ids)
    const map = new Map(fetched.map((t) => [t.id, t]))
    historyTracks.value = ids.map((id) => map.get(id)).filter((t): t is MusicTrack => !!t)
  } catch {
    /* ignore */
  }
}

const downloadUsed = ref(0)
const downloadQuotaMb = ref(1024)
const downloadBusyId = ref('')

async function loadDownloads() {
  try {
    const r = await fetchDownloads()
    downloads.value = r.items || []
    downloadUsed.value = r.bytesUsed || 0
    downloadQuotaMb.value = r.quotaMb || 1024
  } catch {
    /* ignore */
  }
}

function downloadPercent(d: MusicDownload) {
  if (!d.total || d.total <= 0) return d.status === 'done' ? 100 : 0
  return Math.min(100, Math.round(((d.received || 0) / d.total) * 100))
}

function downloadStatusLabel(status: string) {
  const map: Record<string, string> = {
    running: '下载中',
    queued: '排队中',
    paused: '已暂停',
    done: '已完成',
    failed: '失败',
    canceled: '已取消',
  }
  return map[status] || status
}

async function onDownloadAction(d: MusicDownload, action: 'pause' | 'resume' | 'retry' | 'cancel') {
  if (downloadBusyId.value) return
  downloadBusyId.value = d.id
  try {
    const r = await downloadAction(d.id, action)
    if (!r.ok) throw new Error(r.msg || '操作失败')
    await loadDownloads()
  } catch (e) {
    toast(e instanceof Error ? e.message : '下载操作失败')
  } finally {
    downloadBusyId.value = ''
  }
}

async function onSetDownloadQuota() {
  try {
    const r = await setDownloadQuota(Math.max(64, Math.round(Number(downloadQuotaMb.value) || 1024)))
    downloads.value = r.items || []
    downloadUsed.value = r.bytesUsed || 0
    downloadQuotaMb.value = r.quotaMb || 1024
    toast(`下载缓存上限已设为 ${downloadQuotaMb.value} MB`)
  } catch (e) {
    toast(e instanceof Error ? e.message : '设置失败')
  }
}

async function onBatchDownloadTracks(list: MusicTrack[]) {
  const online = list.filter((t) => t.platform && t.remoteId && t.online !== false && !t.streamUrl)
  if (!online.length) {
    toast('所选曲目都在本地，无需下载')
    return
  }
  try {
    const r = await startBatchDownloads(online)
    if (!r.ok) throw new Error(r.msg || '批量下载失败')
    toast(`已加入 ${r.queued || online.length} 首批量下载，可在「来源与设置 → 下载与离线」查看`)
    await loadDownloads()
  } catch (e) {
    toast(e instanceof Error ? e.message : '批量下载失败')
  }
}

async function loadLx() {
  try {
    const r = await fetchLxSources()
    lxSources.value = r.sources || []
    if (r.runtime) runtime.value = r.runtime
  } catch {
    /* ignore */
  }
}

async function loadDiagnostics() {
  try {
    diag.value = await fetchMusicDiagnostics()
  } catch {
    /* ignore */
  }
}

const diagLxEnabled = computed(() => lxSources.value.filter((s) => s.enabled).length)
const diagPlatforms = computed(() => {
  const set = new Set<string>()
  for (const s of lxSources.value) {
    if (s.enabled) for (const p of s.platforms || []) set.add(p)
  }
  return Array.from(set)
})
const diagRecentLogs = computed(() => {
  const r = (diag.value?.recentLogs || {}) as Record<string, { at: number; level: string; text: string }[]>
  const rows = [...(r.music || []), ...(r.lx || []), ...(r.ktv || []), ...(r.speaker || [])]
  rows.sort((a, b) => (a.at || 0) - (b.at || 0))
  return rows.slice(-10).reverse()
})
const diagMetrics = computed(() => (diag.value?.metrics || {}) as Record<string, number>)
async function copyDiagnostics() {
  try {
    await navigator.clipboard.writeText(JSON.stringify(diag.value || {}, null, 2))
    toast('诊断信息已复制')
  } catch {
    toast('复制失败，可长按下方诊断内容选择复制')
  }
}

async function onDeleteDownload(d: MusicDownload) {
  try {
    await deleteDownload(d.id)
    await loadDownloads()
  } catch (e) {
    toast(e instanceof Error ? e.message : '删除失败')
  }
}

// 加入歌单弹框（支持批量加入）
const playlistTarget = ref<MusicTrack | null>(null)
const playlistTargets = ref<MusicTrack[]>([])
const addToPlaylistBusy = ref(false)
async function addTargetToPlaylist(id: string) {
  const batch = playlistTargets.value.length ? playlistTargets.value : playlistTarget.value ? [playlistTarget.value] : []
  if (!batch.length || addToPlaylistBusy.value) return
  addToPlaylistBusy.value = true
  try {
    let last: MusicPlaylist | null = null
    for (const t of batch) {
      const r = await addToPlaylist(id, t)
      if (!r.ok) throw new Error(r.msg || '加入失败')
      if (r.playlist) last = r.playlist
    }
    if (last) playlists.value = playlists.value.map((p) => (p.id === id ? (last as MusicPlaylist) : p))
    await loadActivePlaylist()
    toast(`已把 ${batch.length} 首加入歌单「${playlists.value.find((p) => p.id === id)?.name || ''}」`)
    playlistTarget.value = null
    playlistTargets.value = []
  } catch (e) {
    toast(e instanceof Error ? e.message : '加入失败')
  } finally {
    addToPlaylistBusy.value = false
  }
}

function openBatchAddPlaylist(list: MusicTrack[]) {
  if (!list.length) return
  playlistTargets.value = list
  playlistTarget.value = null
}

async function removeTrackFromActive(track: MusicTrack) {
  const p = activePlaylist.value
  if (!p) return
  try {
    await removeFromPlaylist(p.id, track.id)
    await loadPlaylists()
    if (activePlaylistId.value) await selectPlaylist(activePlaylistId.value)
  } catch (e) {
    toast(e instanceof Error ? e.message : '移除失败')
  }
}

// 我的平台账号：绑定后读取用户自己的歌单并同步到本地歌单
const accounts = reactive<Record<'wy' | 'tx', MusicAccountInfo>>({
  wy: { platform: 'wy', connected: false },
  tx: { platform: 'tx', connected: false },
})
const accountModalOpen = ref(false)
const accountPlatform = ref<'wy' | 'tx'>('wy')
const accountBusy = ref(false)
const accountError = ref('')
const accountCookieInput = ref('')
const accountPlaylists = ref<UserPlaylistItem[]>([])
const accountPlaylistsLoading = ref(false)
const accountSelected = ref<string[]>([])
const accountSyncing = ref('')
const accountQrSvg = ref('')
const accountQrImage = ref('')
const accountQrKey = ref('')
const accountQrStatus = ref('')
const accountQrMsg = ref('')
const resyncBusy = ref(false)
let accountQrTimer: number | undefined
let accountQrSeq = 0

function accountLabel(platform: string): string {
  return platform === 'wy' ? '网易云音乐' : platform === 'tx' ? 'QQ 音乐' : platform
}

function applyAccountsState(r: { accounts?: Record<'wy' | 'tx', MusicAccountInfo> }) {
  if (!r.accounts) return
  accounts.wy = r.accounts.wy || { platform: 'wy', connected: false }
  accounts.tx = r.accounts.tx || { platform: 'tx', connected: false }
}

async function refreshMusicAccounts(silent = true) {
  try {
    const r = await fetchMusicAccounts()
    applyAccountsState(r)
  } catch {
    if (!silent) toast('读取平台账号状态失败')
  }
}

function stopAccountQrTimer() {
  if (accountQrTimer) {
    window.clearInterval(accountQrTimer)
    accountQrTimer = undefined
  }
}

function resetAccountQr() {
  accountQrSeq += 1
  stopAccountQrTimer()
  accountQrSvg.value = ''
  accountQrImage.value = ''
  accountQrKey.value = ''
  accountQrStatus.value = ''
  accountQrMsg.value = ''
}

function openAccountSync(platform: 'wy' | 'tx' = 'wy') {
  accountPlatform.value = platform
  accountError.value = ''
  accountCookieInput.value = ''
  accountSyncing.value = ''
  accountSelected.value = []
  accountPlaylists.value = []
  resetAccountQr()
  accountModalOpen.value = true
  void refreshMusicAccounts(false).then(() => {
    if (!accountModalOpen.value) return
    if (accounts[accountPlatform.value].connected) void loadAccountPlaylists()
    else void startAccountQr()
  })
}

function closeAccountSync() {
  resetAccountQr()
  accountModalOpen.value = false
}

function switchAccountPlatform(platform: 'wy' | 'tx') {
  if (accountPlatform.value === platform) return
  accountPlatform.value = platform
  accountError.value = ''
  accountCookieInput.value = ''
  accountSelected.value = []
  accountPlaylists.value = []
  resetAccountQr()
  if (accounts[platform].connected) void loadAccountPlaylists()
  else void startAccountQr()
}

async function pollAccountQr() {
  if (!accountQrKey.value || !accountModalOpen.value) {
    stopAccountQrTimer()
    return
  }
  const platform = accountPlatform.value
  try {
    const r = await musicAccountAction({ action: 'qrPoll', platform, key: accountQrKey.value })
    if (platform !== accountPlatform.value || !accountModalOpen.value) return
    if (!r.ok) {
      stopAccountQrTimer()
      accountQrStatus.value = 'error'
      accountQrMsg.value = r.msg || '扫码登录失败'
      return
    }
    accountQrStatus.value = r.status || 'waiting'
    accountQrMsg.value = r.msg || ''
    if (r.status === 'confirmed') {
      stopAccountQrTimer()
      accountQrSvg.value = ''
      accountQrImage.value = ''
      accountQrKey.value = ''
      applyAccountsState(r)
      await loadAccountPlaylists()
      toast(`${accountLabel(platform)}已连接`)
    } else if (r.status === 'expired' || r.status === 'error') {
      stopAccountQrTimer()
    }
  } catch (e) {
    accountQrMsg.value = e instanceof Error ? e.message : '轮询扫码状态失败'
  }
}

async function startAccountQr() {
  if (accountBusy.value || !accountModalOpen.value) return
  accountError.value = ''
  resetAccountQr()
  const seq = accountQrSeq
  accountBusy.value = true
  try {
    const platform = accountPlatform.value
    const r = await musicAccountAction({ action: 'qrStart', platform })
    if (seq !== accountQrSeq || !accountModalOpen.value) return
    if (!r.ok || !r.key || (!r.loginUrl && !r.imageDataUrl)) {
      throw new Error(r.msg || `获取${accountLabel(platform)}二维码失败`)
    }
    accountQrKey.value = r.key
    if (r.imageDataUrl) {
      accountQrImage.value = r.imageDataUrl
    } else {
      accountQrSvg.value = makeQrSvg(r.loginUrl || '', 190, 'M')
    }
    accountQrStatus.value = 'waiting'
    accountQrMsg.value = r.msg || '等待扫码…'
    accountQrTimer = window.setInterval(() => {
      void pollAccountQr()
    }, 2000)
  } catch (e) {
    if (seq === accountQrSeq) accountError.value = e instanceof Error ? e.message : '获取二维码失败'
  } finally {
    accountBusy.value = false
    // 切平台时旧的出码请求被 reset 作废：等它结束后给新平台自动补一张
    if (seq !== accountQrSeq && accountModalOpen.value && !accounts[accountPlatform.value].connected && !accountQrKey.value) {
      void startAccountQr()
    }
  }
}

async function bindAccountCookie() {
  const cookie = accountCookieInput.value.trim()
  if (!cookie || accountBusy.value) return
  accountBusy.value = true
  accountError.value = ''
  try {
    const r = await musicAccountAction({ action: 'bindCookie', platform: accountPlatform.value, cookie })
    if (!r.ok) throw new Error(r.msg || 'Cookie 校验失败')
    applyAccountsState(r)
    accountCookieInput.value = ''
    resetAccountQr()
    await loadAccountPlaylists()
    toast(`${accountLabel(accountPlatform.value)}已连接`)
  } catch (e) {
    accountError.value = e instanceof Error ? e.message : '连接账号失败'
  } finally {
    accountBusy.value = false
  }
}

async function logoutAccount(platform: 'wy' | 'tx') {
  if (accountBusy.value || accountSyncing.value) return
  accountBusy.value = true
  accountError.value = ''
  try {
    const r = await musicAccountAction({ action: 'logout', platform })
    if (!r.ok) throw new Error(r.msg || '退出失败')
    applyAccountsState(r)
    accountPlaylists.value = []
    accountSelected.value = []
    resetAccountQr()
    toast(`${accountLabel(platform)}已退出登录`)
  } catch (e) {
    accountError.value = e instanceof Error ? e.message : '退出失败'
  } finally {
    accountBusy.value = false
    // 退出后当前平台变为未连接，自动出码方便重新登录
    if (accountModalOpen.value && !accounts[accountPlatform.value].connected && !accountQrKey.value) {
      void startAccountQr()
    }
  }
}

async function loadAccountPlaylists() {
  if (!accounts[accountPlatform.value].connected) {
    accountPlaylists.value = []
    return
  }
  accountPlaylistsLoading.value = true
  accountError.value = ''
  try {
    const r = await fetchAccountPlaylists(accountPlatform.value)
    if (!r.ok) throw new Error(r.msg || '读取歌单失败')
    if (r.account) accounts[accountPlatform.value] = r.account
    accountPlaylists.value = r.playlists || []
    const ids = new Set(accountPlaylists.value.map((p) => p.id))
    accountSelected.value = accountSelected.value.filter((id) => ids.has(id))
  } catch (e) {
    accountPlaylists.value = []
    accountError.value = e instanceof Error ? e.message : '读取歌单失败'
  } finally {
    accountPlaylistsLoading.value = false
  }
}

function toggleAccountSelect(id: string) {
  if (accountSelected.value.includes(id)) accountSelected.value = accountSelected.value.filter((x) => x !== id)
  else accountSelected.value = [...accountSelected.value, id]
}

function selectAllAccountPlaylists() {
  if (accountSelected.value.length === accountPlaylists.value.length && accountPlaylists.value.length) {
    accountSelected.value = []
  } else {
    accountSelected.value = accountPlaylists.value.map((p) => p.id)
  }
}

async function syncSelectedAccountPlaylists() {
  const ids = accountSelected.value.slice()
  if (!ids.length || accountSyncing.value) return
  accountError.value = ''
  let done = 0
  let failed = 0
  let firstId = ''
  let lastId = ''
  let lastErr = ''
  for (let i = 0; i < ids.length; i++) {
    accountSyncing.value = `正在同步 ${i + 1}/${ids.length}…`
    try {
      const r = await syncAccountPlaylist(accountPlatform.value, ids[i])
      if (!r.ok) throw new Error(r.msg || '同步失败')
      if (r.playlists) playlists.value = r.playlists
      if (r.playlist) {
        if (!firstId) firstId = r.playlist.id
        lastId = r.playlist.id
      }
      done++
    } catch (e) {
      failed++
      lastErr = e instanceof Error ? e.message : '同步失败'
    }
  }
  accountSyncing.value = ''
  if (firstId) {
    activePlaylistId.value = lastId || firstId
    collectionView.value = 'playlist'
    accountModalOpen.value = false
    resetAccountQr()
    tab.value = 'playlists'
    await loadActivePlaylist()
    void router.replace({ path: '/music', query: { tab: 'playlists' } })
    toast(`已同步 ${done} 个歌单${failed ? `，${failed} 个失败` : ''}`)
  } else if (lastErr) {
    accountError.value = lastErr
  }
}

async function resyncActivePlaylist() {
  const p = activePlaylist.value
  if (!p || !p.source || !p.externalId || resyncBusy.value) return
  const platform = p.source === 'tx' ? 'tx' : 'wy'
  if (!accounts[platform].connected) {
    openAccountSync(platform)
    toast(`请先连接${accountLabel(platform)}，再点歌单里的「同步更新」`)
    return
  }
  resyncBusy.value = true
  try {
    const r = await syncAccountPlaylist(platform, p.externalId)
    if (!r.ok) throw new Error(r.msg || '同步失败')
    if (r.playlists) playlists.value = r.playlists
    await loadActivePlaylist()
    toast(r.truncated ? `已更新，歌单过长已截取前 ${r.imported ?? 0} 首` : `已同步更新「${p.name}」`)
  } catch (e) {
    toast(e instanceof Error ? e.message : '同步失败')
  } finally {
    resyncBusy.value = false
  }
}

// 外部歌单导入（QQ 音乐 / 网易云公开歌单链接）
const importOpen = ref(false)
const importUrl = ref('')
const importPlatform = ref<'auto' | 'wy' | 'tx'>('auto')
const importBusy = ref(false)
const importError = ref('')

function openImportPlaylist() {
  importError.value = ''
  importOpen.value = true
}

async function submitImportPlaylist() {
  const url = importUrl.value.trim()
  if (!url || importBusy.value) return
  importBusy.value = true
  importError.value = ''
  try {
    const r = await importMusicPlaylist(url, importPlatform.value)
    if (!r.ok) throw new Error(r.msg || '导入失败')
    if (r.playlists) playlists.value = r.playlists
    else await loadPlaylists()
    if (r.playlist) {
      activePlaylistId.value = r.playlist.id
      collectionView.value = 'playlist'
      tab.value = 'playlists'
      await loadActivePlaylist()
      void router.replace({ path: '/music', query: { tab: 'playlists' } })
    }
    importOpen.value = false
    importUrl.value = ''
    const n = r.imported ?? r.playlist?.trackIds?.length ?? 0
    toast(r.truncated ? `已导入 ${n} 首（歌单过长，已截取前 ${n} 首）` : `已导入歌单「${r.playlist?.name || ''}」共 ${n} 首`)
  } catch (e) {
    importError.value = e instanceof Error ? e.message : '导入失败'
  } finally {
    importBusy.value = false
  }
}

// ------------------------------------------------------------ 榜单

const charts = ref<OnlineChartRef[]>([])
const chartType = ref('hot')
const chartName = ref('QQ 热歌榜')
const chartItems = ref<MusicTrack[]>([])
const chartsLoading = ref(false)
const chartsError = ref('')
const chartCache = new Map<string, { items: MusicTrack[]; name: string; charts: OnlineChartRef[] }>()

async function loadCharts(type = chartType.value, force = false) {
  const key = (type || 'hot').trim() || 'hot'
  if (chartsLoading.value && !force) return
  const cached = chartCache.get(key)
  if (cached && !force) {
    chartType.value = key
    chartName.value = cached.name
    chartItems.value = cached.items
    charts.value = cached.charts
    chartsError.value = ''
    return
  }
  chartsLoading.value = true
  chartsError.value = ''
  try {
    const r = await fetchOnlineCharts(key)
    if (!r.ok) throw new Error(r.msg || '榜单加载失败')
    const items = (r.items || []).map((t) => ({ ...t, online: true }) as MusicTrack)
    const refs = r.charts || []
    const name = r.name || key
    chartType.value = key
    chartName.value = name
    chartItems.value = items
    if (refs.length) charts.value = refs
    chartCache.set(key, { items, name, charts: refs.length ? refs : charts.value })
  } catch (e) {
    chartsError.value = e instanceof Error ? e.message : '榜单加载失败'
  } finally {
    chartsLoading.value = false
  }
}

function playChartAt(index: number, deferOpen = false) {
  const t = chartItems.value[index]
  if (!t) return
  if (!canPlayOnline(t)) return
  const list = chartItems.value.map((x) => ({ ...x, online: true }) as PlayableTrack)
  if (deferOpen) openNowDeferred()
  else openNow()
  void playTrack({ ...list[index] }, list, index)
}

function playChart() {
  if (chartItems.value.length) playChartAt(0)
}

// ------------------------------------------------------------ 在线

const onlineKeyword = ref('')
const onlineItems = ref<MusicTrack[]>([])
const onlineErrors = ref<string[]>([])
const onlineLoading = ref(false)
const onlineSearched = ref(false)
const onlineInfo = ref('')
const onlineStats = ref<{ kind: string; label: string; count: number }[]>([])
const onlineFilter = ref('')
const onlineHistory = ref<string[]>([])
const onlineRecommend = ref<MusicTrack[]>([])
const onlineRecommendBasis = ref<string[]>([])
const HOT_SEARCHES = ['周杰伦', '林俊杰', '陈奕迅', '告五人', '薛之谦', '邓紫棋', 'Beyond', '经典老歌']
const onlinePlatformOptions = computed(() => [
  { value: '', label: '全部平台' },
  ...onlineStats.value.map((s) => ({ value: s.kind, label: `${s.label} ${s.count}` })),
  ...(onlineItems.value.some((t) => !['wy', 'tx', 'kg', 'kw'].includes(t.platform || ''))
    ? [{ value: 'other', label: '其他/试听' }]
    : []),
])
const filteredOnlineItems = computed(() =>
  onlineFilter.value
    ? onlineItems.value.filter((t) =>
        onlineFilter.value === 'other'
          ? !['wy', 'tx', 'kg', 'kw'].includes(t.platform || '')
          : t.platform === onlineFilter.value,
      )
    : onlineItems.value,
)
function loadOnlineHistory() {
  try {
    const raw = localStorage.getItem('meow.music.searchHistory')
    onlineHistory.value = raw ? (JSON.parse(raw) as string[]).filter((x) => typeof x === 'string') : []
  } catch {
    onlineHistory.value = []
  }
}
function rememberOnlineSearch(kw: string) {
  const next = [kw, ...onlineHistory.value.filter((x) => x !== kw)].slice(0, 10)
  onlineHistory.value = next
  try {
    localStorage.setItem('meow.music.searchHistory', JSON.stringify(next))
  } catch {
    /* ignore */
  }
}
async function loadRecommend() {
  try {
    const r = await fetchMusicRecommend()
    onlineRecommend.value = r.items || []
    onlineRecommendBasis.value = r.basis || []
  } catch {
    onlineRecommend.value = []
  }
}
function runOnlineKeyword(kw: string) {
  onlineKeyword.value = kw
  void doOnlineSearch()
}
async function doOnlineSearch() {
  const kw = onlineKeyword.value.trim()
  if (!kw || onlineLoading.value) return
  onlineLoading.value = true
  onlineSearched.value = true
  onlineErrors.value = []
  onlineInfo.value = ''
  onlineStats.value = []
  onlineFilter.value = ''
  rememberOnlineSearch(kw)
  try {
    const r = await onlineSearch(kw)
    onlineItems.value = r.items || []
    onlineErrors.value = r.errors || []
    const c = r.counts || {}
    const parts: string[] = []
    const stats: { kind: string; label: string; count: number }[] = []
    if (c.wy) {
      parts.push(`网易云 ${c.wy}`)
      stats.push({ kind: 'wy', label: '网易云', count: c.wy })
    }
    if (c.tx) {
      parts.push(`QQ 音乐 ${c.tx}`)
      stats.push({ kind: 'tx', label: 'QQ 音乐', count: c.tx })
    }
    if (c.kg) {
      parts.push(`酷狗 ${c.kg}`)
      stats.push({ kind: 'kg', label: '酷狗', count: c.kg })
    }
    if (c.kw) {
      parts.push(`酷我 ${c.kw}`)
      stats.push({ kind: 'kw', label: '酷我', count: c.kw })
    }
    if (c.itunes) {
      parts.push(`公开试听 ${c.itunes}`)
      stats.push({ kind: 'itunes', label: '公开试听', count: c.itunes })
    }
    onlineStats.value = stats
    onlineInfo.value = parts.length
      ? parts.join(' · ')
      : `网易云 ${r.netease || 0} 首 · 公开试听 ${r.itunes || 0} 首`
    if (!onlineItems.value.length) {
      toast(r.errors?.length ? '在线源暂不可用，请检查网络或稍后重试' : '没有搜索到在线歌曲')
    }
  } catch (e) {
    onlineItems.value = []
    toast(e instanceof Error ? e.message : '在线搜索失败')
  } finally {
    onlineLoading.value = false
  }
}

function lxCan(platform: string): boolean {
  const enabled = lxSources.value.filter((s) => s.enabled)
  if (!enabled.length) return false
  if (platform === 'wy' || platform === 'tx' || platform === 'kg' || platform === 'kw' || platform === 'mg') {
    const known = enabled.some((s) => (s.platforms || []).length > 0)
    if (!known) return true
    return enabled.some((s) => (s.platforms || []).includes(platform))
  }
  return false
}

function onlineResolvable(track: MusicTrack): boolean {
  if (track.previewUrl) return true
  const platform = track.platform || ''
  if (resolverStatus.value.builtinEnabled !== false && builtinPlatforms().includes(platform)) return true
  if (resolverStatus.value.lxEnabled !== false && lxCan(platform)) return true
  return false
}

function hideBrokenImage(e: Event) {
  const el = e.target as HTMLElement | null
  if (el && el.style) el.style.display = 'none'
}

function canPlayOnline(track: MusicTrack): boolean {  if (track.lxCapable && !track.previewUrl && !onlineResolvable(track)) {
    if (resolverStatus.value.builtinEnabled === false && resolverStatus.value.lxEnabled !== false && !lxSources.value.some((s) => s.enabled)) {
      toast('内置源已关闭，且还没有导入可用的洛雪源（来源与设置）')
    } else if (resolverStatus.value.builtinEnabled === false && resolverStatus.value.lxEnabled === false) {
      toast('内置源和洛雪源都已关闭，请先在 来源与设置 启用至少一个')
    } else {
      toast('当前没有可用的播放解析源，请检查 来源与设置 中的内置源/洛雪源开关')
    }
    return false
  }
  return true
}

function playOnline(track: MusicTrack, deferOpen = false) {
  if (!canPlayOnline(track)) return
  if (deferOpen) openNowDeferred()
  else openNow()
  void playTrack({ ...track, online: true })
}

function playAllOnline() {
  const list = filteredOnlineItems.value
  if (!list.length) return
  if (!canPlayOnline(list[0])) return
  nowOpen.value = true
  void playTrack({ ...list[0], online: true }, list.map((t) => ({ ...t, online: true })), 0)
}
function downloadAllOnline() {
  void onBatchDownloadTracks(filteredOnlineItems.value)
}

// ------------------------------------------------------------ 洛雪源导入

const lxName = ref('')
const lxScript = ref('')
const lxUrl = ref('')
const lxBusy = ref(false)
const lxPlatforms = ref('')
const lxImportMode = ref<'file' | 'url' | 'paste'>('url')
const lxFileName = ref('')
const lxFileInput = ref<HTMLInputElement | null>(null)

function lxStatusLabel(status: string): string {
  if (status === 'ready') return '可用'
  if (status === 'error') return '校验失败'
  if (status === 'saved') return '已保存'
  return status || '未校验'
}

function lxStatusClass(status: string): string {
  if (status === 'ready') return 'ok'
  if (status === 'error') return 'bad'
  return 'warn'
}

function inspectMessage(insp?: { ok?: boolean; platforms?: string[]; msg?: string }) {
  if (insp?.ok) return `已识别平台：${(insp.platforms || []).join(', ') || '无'}`
  return insp?.msg || '源已保存，但运行时未就绪（需要 Node 运行时）'
}

function applyLxFileText(name: string, text: string) {
  const cleaned = String(text || '').replace(/^\uFEFF/, '')
  if (!cleaned.trim()) {
    toast('源文件是空的')
    return
  }
  lxScript.value = cleaned
  lxFileName.value = name
  if (!lxName.value.trim()) lxName.value = name.replace(/\.(js|mjs|txt)$/i, '')
  lxPlatforms.value = ''
  toast(`已读取 ${name}，点击「导入并校验」完成导入`)
}

function readLxFile(file: File) {
  const reader = new FileReader()
  reader.onload = () => applyLxFileText(file.name, String(reader.result || ''))
  reader.onerror = () => toast('读取文件失败')
  reader.readAsText(file, 'utf-8')
}

function onLxFileChange(e: Event) {
  const input = e.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  if (file) readLxFile(file)
}

function pickLxFile() {
  const bridge = (window as unknown as { meowTv?: { pickFile?: () => void } }).meowTv
  // TV 遥控器 OK 是合成 click，input.click() 不会弹系统选择器；新壳走原生 pickFile。
  if (bridge && typeof bridge.pickFile === 'function') {
    ;(window as unknown as { __meowTvFilePicked?: (raw: string) => void }).__meowTvFilePicked = (raw: string) => {
      let r: { ok?: boolean; cancelled?: boolean; name?: string; data?: string; error?: string } | null = null
      try {
        r = typeof raw === 'string' ? JSON.parse(raw) : (raw as typeof r)
      } catch {
        r = null
      }
      if (!r || r.cancelled) return
      if (!r.ok) {
        toast(r.error || '读取文件失败')
        return
      }
      try {
        const bin = atob(String(r.data || ''))
        const bytes = new Uint8Array(bin.length)
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
        applyLxFileText(String(r.name || 'LX 源.js'), new TextDecoder('utf-8').decode(bytes))
      } catch (err) {
        toast(err instanceof Error ? err.message : '读取文件失败')
      }
    }
    try {
      bridge.pickFile()
      return
    } catch {
      /* 老壳没有原生选择器时退回 input */
    }
  }
  lxFileInput.value?.click()
}

async function onAddLxSource() {
  if (!lxScript.value.trim() || lxBusy.value) return
  lxBusy.value = true
  try {
    const r = await addLxSource(lxName.value.trim() || 'LX 源', lxScript.value)
    if (!r.ok) throw new Error(r.msg || '导入失败')
    lxName.value = ''
    lxScript.value = ''
    lxFileName.value = ''
    await loadLx()
    lxPlatforms.value = inspectMessage(r.inspect)
    toast(r.inspect?.ok ? '洛雪源已导入并可用' : lxPlatforms.value)
    await loadDiagnostics()
  } catch (e) {
    toast(e instanceof Error ? e.message : '导入失败')
  } finally {
    lxBusy.value = false
  }
}

async function onFetchLxUrl() {
  const url = lxUrl.value.trim()
  if (!url || lxBusy.value) return
  lxBusy.value = true
  try {
    const r = await fetchLxFromUrl(url, lxName.value.trim())
    if (!r.ok) throw new Error(r.msg || '拉取失败')
    lxUrl.value = ''
    lxName.value = ''
    await loadLx()
    lxPlatforms.value = inspectMessage(r.inspect)
    toast(r.inspect?.ok ? '远程洛雪源已导入并可用' : lxPlatforms.value)
    await loadDiagnostics()
  } catch (e) {
    toast(e instanceof Error ? e.message : '拉取失败')
  } finally {
    lxBusy.value = false
  }
}

async function onTestLx(s: LxSource) {
  try {
    const r = await testLxSource(s.id)
    await loadLx()
    lxPlatforms.value = `${s.name}：${inspectMessage(r.inspect)}`
    toast(r.ok ? `校验通过：${(r.inspect?.platforms || []).join(', ') || '无平台'}` : r.msg || '校验失败')
    await loadDiagnostics()
  } catch (e) {
    toast(e instanceof Error ? e.message : '校验失败')
  }
}

async function onToggleLx(s: LxSource) {
  try {
    const r = await updateLxSource('toggle', s.id, { enabled: !s.enabled })
    if (!r.ok) throw new Error(r.msg || '操作失败')
    lxSources.value = r.sources || []
    toast(s.enabled ? `已停用 ${s.name}` : `已启用 ${s.name}`)
  } catch (e) {
    toast(e instanceof Error ? e.message : '操作失败')
  }
}

async function onMoveLx(s: LxSource, direction: number) {
  try {
    const r = await updateLxSource('move', s.id, { direction })
    if (!r.ok) throw new Error(r.msg || '移动失败')
    lxSources.value = r.sources || []
  } catch (e) {
    toast(e instanceof Error ? e.message : '移动失败')
  }
}

async function onDeleteLx(id: string, name: string) {
  if (!window.confirm(`删除洛雪源「${name}」？`)) return
  try {
    await deleteLxSource(id)
    await loadLx()
    toast('已删除洛雪源')
    await loadDiagnostics()
  } catch (e) {
    toast(e instanceof Error ? e.message : '删除失败')
  }
}

// ------------------------------------------------------------ 正在播放

const nowOpen = ref(route.query.now === '1')
// 播放台右侧用「歌词 / 播放队列 / 评论」三个页签，避免歌词和长队列上下堆叠把面板撑爆。
const nowTab = ref<'lyrics' | 'queue' | 'comments'>('lyrics')
const nowLyricOffsetMs = ref(0)
const nowLyric = computed(() => parseLyrics(musicPlayer.current?.lyricText || ''))
const nowActiveLine = computed(() => findActiveLineIndex(nowLyric.value.lines, musicPlayer.positionMs + nowLyricOffsetMs.value))
const nowActiveWordIndex = computed(() =>
  findActiveWordIndex(nowLyric.value.lines[nowActiveLine.value]?.words, musicPlayer.positionMs + nowLyricOffsetMs.value),
)
const nowLyricFull = ref(false)
const lyricRetrying = ref(false)
const nowComments = ref<MusicComment[]>([])
const nowCommentsLoading = ref(false)
const nowCommentsError = ref('')

function seekToLyric(timeMs: number) {
  const target = Math.max(0, timeMs - nowLyricOffsetMs.value)
  seekToMs(target)
  toast(`已跳到 ${formatTime(target)}`)
}
async function reloadNowLyrics() {
  const cur = musicPlayer.current
  if (!cur || lyricRetrying.value) return
  lyricRetrying.value = true
  try {
    if (cur.online && cur.platform && cur.remoteId) {
      const m = await fetchOnlineMeta(cur)
      if (m.lyric) {
        cur.lyricText = m.lyric
        cur.lyricSource = 'online'
        if (m.coverUrl && !cur.coverUrl) cur.coverUrl = m.coverUrl
        toast('歌词已更新')
      } else {
        toast('暂未获取到歌词')
      }
    } else {
      const r = await fetchLyrics(cur.id)
      if (r.text) {
        cur.lyricText = r.text
        cur.lyricSource = r.source
        toast('歌词已更新')
      } else {
        toast('没有找到歌词文件，可手动编辑导入')
      }
    }
  } catch (e) {
    toast(e instanceof Error ? e.message : '重新获取歌词失败')
  } finally {
    lyricRetrying.value = false
  }
}
async function loadNowComments(force = false) {
  const cur = musicPlayer.current
  if (!cur || !cur.platform || !cur.remoteId) {
    nowComments.value = []
    nowCommentsError.value = ''
    return
  }
  if (!force && nowComments.value.length) return
  nowCommentsLoading.value = true
  nowCommentsError.value = ''
  try {
    const r = await fetchMusicComments(cur.platform, cur.remoteId)
    if (musicPlayer.current?.id !== cur.id) return
    nowComments.value = r.items || []
    if (!nowComments.value.length) nowCommentsError.value = r.msg || '暂无热评'
  } catch (e) {
    nowCommentsError.value = e instanceof Error ? e.message : '热评加载失败'
    nowComments.value = []
  } finally {
    nowCommentsLoading.value = false
  }
}
function selectNowTab(t: 'lyrics' | 'queue' | 'comments') {
  nowTab.value = t
  if (t === 'comments') void loadNowComments()
}
watch(
  () => musicPlayer.current?.id,
  () => {
    nowLyricFull.value = false
    nowLyricOffsetMs.value = 0
    nowComments.value = []
    nowCommentsError.value = ''
    if (nowTab.value === 'comments') void loadNowComments(true)
  },
)
watch(
  () => [nowLyricFull.value, nowActiveLine.value] as const,
  async () => {
    if (!nowLyricFull.value) return
    await nextTick()
    const el = document.querySelector('.lyric-full-line.active') as HTMLElement | null
    if (el && typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ block: 'center', behavior: 'smooth' })
    }
  },
)

// 睡眠定时 / 播放速度 / 在线音质偏好
const sleepLabel = computed(() => {
  if (!musicPlayer.sleepEndsAt) return '定时'
  const m = Math.ceil(musicPlayer.sleepRemainingMs / 60000)
  return `${m} 分后暂停`
})
function cycleSleepTimer() {
  const remain = musicPlayer.sleepEndsAt ? Math.ceil(musicPlayer.sleepRemainingMs / 60000) : 0
  let next = 0
  if (!remain) next = 15
  else if (remain <= 15) next = 30
  else if (remain <= 30) next = 60
  else next = 0
  setSleepTimer(next)
  if (!next) toast('已关闭睡眠定时')
  else toast(`已开启：${next} 分钟后暂停`)
}
const RATE_CHOICES = [0.75, 1, 1.25, 1.5, 2]
function cyclePlaybackRate() {
  const i = RATE_CHOICES.indexOf(musicPlayer.playbackRate)
  setPlaybackRate(RATE_CHOICES[(i + 1) % RATE_CHOICES.length] || 1)
}
const qualityOptions = [
  { value: '', label: '自动音质' },
  { value: '128k', label: '标准 128k' },
  { value: '320k', label: '高品 320k' },
  { value: 'flac', label: '无损 FLAC' },
]
function currentQuality(): string {
  try {
    return localStorage.getItem('meow.music.quality') || ''
  } catch {
    return ''
  }
}
function setQuality(q: string) {
  nowQuality.value = q
  try {
    if (q) localStorage.setItem('meow.music.quality', q)
    else localStorage.removeItem('meow.music.quality')
  } catch {
    /* ignore */
  }
  toast(q ? `在线音质偏好已设为 ${q}` : '已恢复自动音质')
}
const nowQuality = ref(currentQuality())
const lyricEditing = ref(false)
const lyricDraft = ref('')
const lyricSaving = ref(false)
function openLyricEditor() {
  lyricDraft.value = musicPlayer.current?.lyricText || ''
  lyricEditing.value = true
}
async function onSaveLyric() {
  const cur = musicPlayer.current
  if (!cur || lyricSaving.value) return
  lyricSaving.value = true
  try {
    const r = await saveLyrics(cur.id, lyricDraft.value)
    if (!r.ok) throw new Error('保存歌词失败')
    ;(cur as { lyricText?: string; hasLyrics?: boolean }).lyricText = lyricDraft.value
    ;(cur as { hasLyrics?: boolean }).hasLyrics = !!lyricDraft.value.trim()
    lyricEditing.value = false
    toast('歌词已保存')
  } catch (e) {
    toast(e instanceof Error ? e.message : '保存歌词失败')
  } finally {
    lyricSaving.value = false
  }
}
function shiftNowLyricOffset(delta: number) {
  nowLyricOffsetMs.value = Math.max(-5000, Math.min(5000, nowLyricOffsetMs.value + delta))
}

const queueDragFrom = ref(-1)
function onQueueDrop(to: number) {
  if (queueDragFrom.value >= 0) moveQueueItem(queueDragFrom.value, to)
  queueDragFrom.value = -1
}
function moveQueueBy(idx: number, delta: number) {
  moveQueueItem(idx, idx + delta)
}

const settingsPane = ref<'all' | 'sources' | 'lx' | 'speaker' | 'offline' | 'diag'>('all')
const resolverStatus = ref<MusicResolverStatus>({
  ok: true,
  builtinEnabled: true,
  lxEnabled: true,
  order: ['builtin', 'lx'],
  builtinPlatforms: ['wy', 'kg', 'kw', 'tx'],
})
const resolverBusy = ref(false)
const resolverOrder = computed(() => {
  const raw = resolverStatus.value.order || ['builtin', 'lx']
  const out: string[] = []
  for (const k of raw) if ((k === 'builtin' || k === 'lx') && !out.includes(k)) out.push(k)
  for (const k of ['builtin', 'lx']) if (!out.includes(k)) out.push(k)
  return out
})
function resolverEnabled(key: string): boolean {
  return key === 'builtin' ? resolverStatus.value.builtinEnabled !== false : resolverStatus.value.lxEnabled !== false
}
function resolverLabel(key: string): string {
  return key === 'builtin' ? '内置源' : '洛雪源'
}
async function loadResolvers() {
  try { resolverStatus.value = await fetchMusicResolvers() } catch { /* 保留默认：内置源开启 */ }
}
async function patchResolvers(patch: { builtinEnabled?: boolean; lxEnabled?: boolean; order?: string[] }) {
  if (resolverBusy.value) return
  resolverBusy.value = true
  try {
    const r = await updateMusicResolvers(patch)
    if (r.ok === false) throw new Error(r.msg || '保存失败')
    resolverStatus.value = r
  } catch (e) {
    toast(e instanceof Error ? e.message : '保存解析源设置失败')
  } finally {
    resolverBusy.value = false
  }
}
function toggleResolver(key: string) {
  if (key === 'builtin') void patchResolvers({ builtinEnabled: !resolverEnabled('builtin') })
  else void patchResolvers({ lxEnabled: !resolverEnabled('lx') })
  toast(`${resolverLabel(key)}已${resolverEnabled(key) ? '关闭' : '启用'}`)
}
function moveResolver(key: string, delta: number) {
  const arr = [...resolverOrder.value]
  const i = arr.indexOf(key)
  const j = i + delta
  if (i < 0 || j < 0 || j >= arr.length) return
  const [item] = arr.splice(i, 1)
  arr.splice(j, 0, item)
  void patchResolvers({ order: arr })
}
function builtinPlatforms(): string[] {
  return resolverStatus.value.builtinPlatforms || ['wy', 'kg', 'kw', 'tx']
}
function resolverHealthLabel(key: string): string {
  if (key === 'builtin') return '内置源'
  if (key.startsWith('builtin:')) {
    const p = key.slice(8)
    const name = ({ wy: '网易云', tx: 'QQ 音乐', kg: '酷狗', kw: '酷我', mg: '咪咕', xm: '喜马拉雅' } as Record<string, string>)[p] || p
    return `内置源·${name}`
  }
  if (key.startsWith('lx:')) {
    const id = key.slice(3)
    return `洛雪源·${lxSources.value.find((s) => s.id === id)?.name || id}`
  }
  return key
}
const museStatus = ref<{ enabled?: boolean; loaded?: boolean; count?: number; error?: string } | null>(null)
const museBusy = ref(false)
async function loadMuse() {
  try { museStatus.value = await fetchMuseStatus() } catch { /* ignore */ }
}
async function toggleMuse() {
  if (museBusy.value) return
  museBusy.value = true
  try {
    const next = !museStatus.value?.enabled
    const r = await setMuseEnabled(next)
    museStatus.value = r
    toast(next ? '已启用点歌机曲库（麦动 Muse）' : '已关闭点歌机曲库（麦动 Muse）')
  } catch (e) {
    toast(e instanceof Error ? e.message : '切换失败')
  } finally {
    museBusy.value = false
  }
}
const nowLyricWindow = computed(() => {
  const lines = nowLyric.value.lines
  if (!lines.length) return []
  const idx = nowActiveLine.value
  const start = Math.max(0, idx - 1)
  const end = Math.min(lines.length, start + 8)
  return lines.slice(start, Math.max(end, start + 1))
})
const nowProgressPct = computed(() => {
  const d = musicPlayer.durationMs || 0
  return d > 0 ? Math.min(100, Math.max(0, (musicPlayer.positionMs / d) * 100)) : 0
})
const viaText = computed(() => {
  const c = musicPlayer.current
  if (!c) return ''
  return c.online ? c.sourceLabel || '在线源' : c.sourceName || '本地曲库'
})

let nowOpenTimer: ReturnType<typeof setTimeout> | null = null
/** 鼠标行单击立即起播，但延迟约 240ms 再打开播放台：给双击留出判定窗口，避免第一次点击后遮罩挡住第二次点击。 */
let lastSongRowPlayAt = 0
function clearNowOpenTimer() {
  if (nowOpenTimer) {
    clearTimeout(nowOpenTimer)
    nowOpenTimer = null
  }
}
function openNow() {
  clearNowOpenTimer()
  nowOpen.value = true
}
function openNowDeferred() {
  clearNowOpenTimer()
  nowOpenTimer = setTimeout(() => {
    nowOpenTimer = null
    nowOpen.value = true
  }, 240)
}
function closeNow() {
  clearNowOpenTimer()
  outputOpen.value = false
  nowOpen.value = false
  if (route.query.now === '1') {
    const q = { ...route.query }
    delete q.now
    void router.replace({ path: '/music', query: q })
  }
}
function onNowMaskClick() {
  // 双击歌曲行的第二次点击可能落在刚弹出的遮罩上：短暂忽略遮罩关闭，播放台保持打开。
  if (Date.now() - lastSongRowPlayAt < 500) return
  closeNow()
}

// ------------------------------------------------------------ 音响输出（DLNA / 小爱）

const outputOpen = ref(false)
const speakerScanning = ref(false)
const speakerDevices = ref<SpeakerDevice[]>([])
const speakerErrors = ref<string[]>([])
const xiaomiStatus = ref<XiaomiSpeakerStatus>({ loggedIn: false, login: { status: 'idle' } })
const xiaomiBusy = ref(false)
const voiceBusy = ref(false)
const xiaomiQrSvg = ref('')
const speakerConfig = ref<SpeakerConfigState>({ ok: true, audioMode: 'auto', ips: [] })
const lanIpDraft = ref('')
const lanIpBusy = ref(false)
const speakerAudioOptions = [
  { value: 'auto', label: '原格式（自动）' },
  { value: 'mp3', label: '兼容转码 MP3（本地曲目）' },
]

function speakerProviderLabel(d: { provider?: string; providerName?: string } | null | undefined): string {
  if (!d) return '本机'
  if (d.providerName) return d.providerName
  if (d.provider === 'xiaomi') return '小爱音箱'
  if (d.provider === 'dlna') return 'DLNA 音响'
  if ((d.provider || '').startsWith('plugin:')) return '插件音响'
  return d.provider || '音响'
}

async function loadSpeakerConfig() {
  try {
    const c = await fetchSpeakerConfig()
    speakerConfig.value = c
    lanIpDraft.value = c.configuredIp || ''
  } catch {
    /* 配置读取失败不影响播放 */
  }
}

async function saveLanIp() {
  if (lanIpBusy.value) return
  lanIpBusy.value = true
  try {
    const c = await setSpeakerConfig({ lanIp: lanIpDraft.value.trim() })
    speakerConfig.value = c
    toast(c.configuredIp ? `已固定局域网地址 ${c.effectiveIp || c.configuredIp}` : '已恢复自动选择局域网地址')
  } catch (e) {
    toast(e instanceof Error ? e.message : '保存局域网地址失败')
  } finally {
    lanIpBusy.value = false
  }
}

async function onSpeakerAudioModeChange(v: string | number) {
  const mode = v === 'mp3' ? 'mp3' : 'auto'
  try {
    const c = await setSpeakerConfig({ audioMode: mode })
    speakerConfig.value = c
    if (mode === 'mp3' && !c.ffmpegAvailable) toast('已开启兼容转码，但当前后端没有 ffmpeg，转码会失败')
    else toast(mode === 'mp3' ? '本地曲目输出将转成 MP3' : '本地曲目输出保持原格式')
  } catch (e) {
    toast(e instanceof Error ? e.message : '保存音频格式设置失败')
  }
}
let xiaomiPollTimer: number | undefined
let speakerInitTimer: number | undefined

const dlnaDevices = computed(() => speakerDevices.value.filter((d) => d.provider === 'dlna'))
const xiaomiDevices = computed(() => speakerDevices.value.filter((d) => d.provider === 'xiaomi'))
const outputLabel = computed(() => (musicPlayer.output ? `输出：${musicPlayer.output.name}` : '输出：本机'))
const outputStateLabel = computed(() => {
  switch (musicPlayer.outputState) {
    case 'connecting':
      return '正在连接…'
    case 'playing':
      return '播放中'
    case 'paused':
      return '已暂停'
    case 'stopped':
      return '已停止'
    case 'error':
      return '连接失败'
    default:
      return '待播放'
  }
})

function isCurrentSpeaker(d: SpeakerDevice): boolean {
  return musicPlayer.output?.provider === d.provider && musicPlayer.output?.id === d.id
}

function stopXiaomiPoll() {
  if (xiaomiPollTimer) {
    clearInterval(xiaomiPollTimer)
    xiaomiPollTimer = undefined
  }
}

function applyXiaomiStatus(st: XiaomiSpeakerStatus) {
  xiaomiStatus.value = st
  const l: XiaomiLoginState | undefined = st.login
  if (l?.status === 'waiting' && l.loginUrl) {
    xiaomiQrSvg.value = makeQrSvg(l.loginUrl, 190, 'M')
    startXiaomiPoll()
  } else {
    xiaomiQrSvg.value = ''
    if (l?.status !== 'waiting') stopXiaomiPoll()
  }
}

function startXiaomiPoll() {
  if (xiaomiPollTimer) return
  xiaomiPollTimer = window.setInterval(async () => {
    try {
      const st = await fetchXiaomiStatus()
      xiaomiStatus.value = st
      if (st.loggedIn) {
        xiaomiQrSvg.value = ''
        stopXiaomiPoll()
        toast('米家账号已连接，可刷新设备并选择小爱音箱')
        if (tab.value === 'settings' || outputOpen.value) void loadSpeakerDevices(true)
        return
      }
      const l = st.login
      if (l?.status === 'waiting') return
      stopXiaomiPoll()
      xiaomiQrSvg.value = ''
      if (l?.status === 'expired' || l?.status === 'error') {
        toast(l.msg || '二维码已失效，请重新获取')
      }
    } catch {
      /* 单次轮询失败忽略 */
    }
  }, 1600)
}

async function refreshXiaomiStatus() {
  try {
    applyXiaomiStatus(await fetchXiaomiStatus())
  } catch {
    /* 小爱是可选插件，状态获取失败不影响本机/DLNA */
  }
}

async function startXiaomiLogin() {
  if (xiaomiBusy.value) return
  xiaomiBusy.value = true
  try {
    const r = await startXiaomiQr()
    const l = r.login || { status: 'error', msg: '获取二维码失败' }
    xiaomiStatus.value = { ...xiaomiStatus.value, login: l }
    if (l.status === 'waiting' && l.loginUrl) {
      xiaomiQrSvg.value = makeQrSvg(l.loginUrl, 190, 'M')
      startXiaomiPoll()
    } else {
      xiaomiQrSvg.value = ''
      toast(l.msg || '获取米家登录二维码失败')
    }
  } catch (e) {
    toast(e instanceof Error ? e.message : '获取米家登录二维码失败')
  } finally {
    xiaomiBusy.value = false
  }
}

async function doLogoutXiaomi() {
  if (xiaomiBusy.value) return
  xiaomiBusy.value = true
  try {
    stopXiaomiPoll()
    xiaomiQrSvg.value = ''
    const st = await logoutXiaomi()
    xiaomiStatus.value = st
    speakerDevices.value = speakerDevices.value.filter((d) => d.provider !== 'xiaomi')
    if (musicPlayer.output?.provider === 'xiaomi') await chooseSpeaker(null)
    toast('已退出米家账号')
  } catch (e) {
    toast(e instanceof Error ? e.message : '退出米家账号失败')
  } finally {
    xiaomiBusy.value = false
  }
}

async function loadSpeakerDevices(silent = false) {
  if (speakerScanning.value) return
  speakerScanning.value = true
  speakerErrors.value = []
  try {
    const [disc, xst] = await Promise.all([
      discoverSpeakers(2600),
      fetchXiaomiStatus().catch(() => null),
    ])
    speakerDevices.value = disc.devices || []
    speakerErrors.value = disc.errors || []
    if (xst) applyXiaomiStatus(xst)
    if (!silent && !speakerDevices.value.length && speakerErrors.value.length) {
      toast(speakerErrors.value[0])
    }
  } catch (e) {
    const msg = e instanceof Error ? e.message : '扫描音响失败'
    speakerErrors.value = [msg]
    if (!silent) toast(msg)
  } finally {
    speakerScanning.value = false
  }
}

function toggleOutputPanel() {
  outputOpen.value = !outputOpen.value
  if (outputOpen.value && !speakerDevices.value.length) void loadSpeakerDevices(true)
}

const speakerVoiceHistory = computed<SpeakerVoiceHistoryEntry[]>(() => speakerVoiceUi.history || [])
const speakerVoiceRecent = computed(() => speakerVoiceHistory.value.slice(-30).reverse())

function formatVoiceLogTime(ts?: number) {
  if (!ts) return '--:--:--'
  const d = new Date(ts)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

function speakerHistoryLine(h: SpeakerVoiceHistoryEntry): string {
  const device = h.device ? `「${h.device}」` : ''
  if (h.kind === 'reply') {
    const text = h.text || ''
    if (h.ok === false) return `${device}回复“${text}”失败${h.error ? '：' + h.error : ''}`
    return `${device}回复“${text}”`
  }
  const raw = h.raw || h.query || ''
  const st = h.status || (h.ok ? 'ok' : 'pending')
  const xiaomi = h.xiaomiReply ? `（小爱原回复：${h.xiaomiReply.slice(0, 160)}）` : ''
  if (st === 'pending') return `${device}口令“${raw}” → 等待 App 执行${xiaomi}`
  if (st === 'ignored') return `${device}口令“${raw}” → 已忽略：${h.result || '未命中猫窝口令'}${xiaomi}`
  if (st === 'expired') return `${device}口令“${raw}” → ${h.result || '已过期未执行'}${xiaomi}`
  if (st === 'ok') return `${device}口令“${raw}” → ${h.result || '已执行'}${xiaomi}`
  if (st === 'fail') return `${device}口令“${raw}” → 失败：${h.result || '未知错误'}${xiaomi}`
  return `${device}口令“${raw}”${xiaomi}`
}

async function clearVoiceHistory() {
  if (!speakerVoiceHistory.value.length) return
  try {
    const st = await clearSpeakerVoiceHistory()
    if (st && Array.isArray(st.history)) speakerVoiceUi.history = st.history
    else await refreshSpeakerVoiceBridgeStatus()
    toast('语音记录已清空')
  } catch (e) {
    toast(e instanceof Error ? e.message : '清空语音记录失败')
  }
}

async function copySpeakerVoiceHistory() {
  if (!speakerVoiceHistory.value.length) {
    toast('暂无可复制的语音记录')
    return
  }
  const text = JSON.stringify(
    { copiedAt: new Date().toISOString(), entries: speakerVoiceHistory.value },
    null,
    2,
  )
  const ok = await copyText(text)
  toast(ok ? '语音记录已复制' : '复制失败')
}

async function toggleVoiceBridge() {
  if (voiceBusy.value) return
  voiceBusy.value = true
  try {
    const next = !speakerVoiceUi.enabled
    const st = await setMusicVoiceEnabled(next)
    if (!st) {
      toast('保存小爱语音设置失败')
      return
    }
    toast(next ? (st.loggedIn ? '小爱语音接管已开启' : '已开启，登录米家账号后开始监听') : '小爱语音接管已关闭')
  } finally {
    voiceBusy.value = false
  }
}

async function chooseSpeaker(dev: SpeakerDevice | null) {
  outputOpen.value = false
  const hadCurrent = !!musicPlayer.current && musicPlayer.playing
  await setOutput(dev)
  if (musicPlayer.error) {
    toast(musicPlayer.error)
    return
  }
  if (dev) toast(hadCurrent ? `输出已切换到 ${dev.name}` : `已选择 ${dev.name}，播放时将推送到音响`)
  else toast('已切回本机播放')
}

const showRawDiag = ref(false)

function onNowKey(e: KeyboardEvent) {
  if (e.key !== 'Escape') return
  if (outputOpen.value) {
    outputOpen.value = false
    return
  }
  if (playlistTarget.value) {
    playlistTarget.value = null
    return
  }
  if (nowOpen.value) closeNow()
}

function onSeekInput(e: Event) {
  const v = Number((e.target as HTMLInputElement).value || 0)
  seekToMs(v)
}

function onVolumeInput(e: Event) {
  const v = Number((e.target as HTMLInputElement).value || 0)
  setVolume(v / 100)
}

function toggleRepeatMode() {
  const cur = musicPlayer.repeat
  setRepeat(cur === 'off' ? 'all' : cur === 'all' ? 'one' : 'off')
}

function repeatLabel(): string {
  if (musicPlayer.repeat === 'one') return '单曲循环'
  if (musicPlayer.repeat === 'all') return '列表循环'
  return '顺序播放'
}

async function downloadCurrent() {
  const c = musicPlayer.current
  if (!c) return
  if (!c.online) {
    toast('本地曲库文件已在设备上，无需下载')
    return
  }
  if (!c.resolvedUrl) {
    toast('请先播放一次以解析在线地址')
    return
  }
  try {
    const r = await startDownload({
      url: c.resolvedUrl,
      title: c.title,
      artist: (c.artists || []).join(' / '),
      ext: c.resolvedExt || 'mp3',
      trackId: c.id,
      album: c.album || '',
      coverUrl: c.coverUrl || '',
      platform: c.platform || '',
      remoteId: c.remoteId || '',
    })
    if (!r.ok) throw new Error(r.msg || '下载失败')
    toast('已加入下载队列，可在 来源与设置 查看')
    await loadDownloads()
  } catch (e) {
    toast(e instanceof Error ? e.message : '下载失败')
  }
}

function playFromLibrary(track: MusicTrack, list: MusicTrack[] = tracks.value, deferOpen = false) {
  const idx = list.findIndex((t) => t.id === track.id)
  const queue: PlayableTrack[] = list.map((t) => ({ ...t }))
  if (deferOpen) openNowDeferred()
  else openNow()
  void playTrack({ ...track }, queue, idx >= 0 ? idx : 0)
}

function isRowControlTarget(target: EventTarget | null): boolean {
  return target instanceof Element && !!target.closest('button, a, input, label, select, textarea')
}
function activateSongRowDblclick(e: MouseEvent, play: () => void) {
  if (isRowControlTarget(e.target)) return
  openNow()
  if (Date.now() - lastSongRowPlayAt > 600) {
    lastSongRowPlayAt = Date.now()
    play()
  }
}
function onLibraryRowClick(e: MouseEvent, t: MusicTrack) {
  if (e.detail > 1) return
  lastSongRowPlayAt = Date.now()
  playFromLibrary(t, tracks.value, true)
}
function onLibraryRowDblclick(e: MouseEvent, t: MusicTrack) {
  activateSongRowDblclick(e, () => playFromLibrary(t, tracks.value))
}
function onOnlineRowClick(e: MouseEvent, t: MusicTrack) {
  if (e.detail > 1) return
  lastSongRowPlayAt = Date.now()
  playOnline(t, true)
}
function onOnlineRowDblclick(e: MouseEvent, t: MusicTrack) {
  activateSongRowDblclick(e, () => playOnline(t))
}
function onChartRowClick(e: MouseEvent, i: number) {
  if (e.detail > 1) return
  lastSongRowPlayAt = Date.now()
  playChartAt(i, true)
}
function onChartRowDblclick(e: MouseEvent, i: number) {
  activateSongRowDblclick(e, () => playChartAt(i))
}
function onTrackListRowClick(e: MouseEvent, t: MusicTrack, list: MusicTrack[]) {
  if (e.detail > 1) return
  lastSongRowPlayAt = Date.now()
  playFromLibrary(t, list, true)
}
function onTrackListRowDblclick(e: MouseEvent, t: MusicTrack, list: MusicTrack[]) {
  activateSongRowDblclick(e, () => playFromLibrary(t, list))
}
function onQueueRowDblclick(e: MouseEvent, qi: number) {
  if (isRowControlTarget(e.target)) return
  playQueueItem(qi)
}

function playFavorites() {
  if (!favoriteTracks.value.length) return
  const list = favoriteTracks.value
  playFromLibrary(list[0], list)
}

function playPlaylist() {
  if (!playlistTracks.value.length) return
  playFromLibrary(playlistTracks.value[0], playlistTracks.value)
}

function onNowEvent() {
  openNow()
}

function downloadUrl(d: MusicDownload) {
  return downloadFileUrl(d.id)
}

function fmtBytes(n?: number) {
  if (!n) return ''
  if (n > 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`
  if (n > 1024) return `${(n / 1024).toFixed(0)} KB`
  return `${n} B`
}

let refreshTimer: number | undefined
onMounted(async () => {
  window.addEventListener('keydown', onNowKey)
  window.addEventListener('meow:music-now', onNowEvent)
  if (isTvShell()) {
    ;(window as unknown as { __meowTvPageBack?: () => boolean }).__meowTvPageBack =
      handleMusicTvBack
    window.dispatchEvent(new Event('meow:tv-pageback'))
  }
  restoreMusicSession()
  loadOnlineHistory()
  await loadSources()
  await Promise.all([
    loadLibrary(),
    fetchFavorites()
      .then((r) => {
        favorites.value = r.favorites || []
      })
      .catch(() => {}),
    loadPlaylists(),
    loadHistory(),
    loadDownloads(),
    loadMuse(),
    loadResolvers(),
    loadLx(),
    loadDiagnostics(),
    refreshMusicAccounts(true),
    loadRecommend(),
  ])
  if (tab.value === 'charts') void loadCharts()
  refreshTimer = window.setInterval(() => {
    if (tab.value === 'settings' || tab.value === 'playlists') {
      void loadDownloads()
    }
  }, 3000)
  // 音响插件：后台静默扫一次局域网并同步米家登录状态，不阻塞首屏
  speakerInitTimer = window.setTimeout(() => {
    void refreshXiaomiStatus()
    void loadSpeakerDevices(true)
    void loadSpeakerConfig()
    void refreshSpeakerVoiceBridgeStatus()
  }, 450)
})

onBeforeUnmount(() => {
  window.removeEventListener('keydown', onNowKey)
  window.removeEventListener('meow:music-now', onNowEvent)
  const tvWin = window as unknown as { __meowTvPageBack?: () => boolean }
  if (tvWin.__meowTvPageBack === handleMusicTvBack) {
    tvWin.__meowTvPageBack = undefined
    window.dispatchEvent(new Event('meow:tv-pageback'))
  }
  if (refreshTimer) window.clearInterval(refreshTimer)
  if (queryTimer) window.clearTimeout(queryTimer)
  if (toastTimer) window.clearTimeout(toastTimer)
  stopAccountQrTimer()
  if (speakerInitTimer) window.clearTimeout(speakerInitTimer)
  stopXiaomiPoll()
})
</script>

<template>
  <div class="music-page">
    <div class="music-head">
      <!-- 音乐页不渲染全局 AppHeader，顶栏自带状态栏，竖屏壳下时间/电量仍落在安全区内 -->
      <ShellStatusBar />
      <div class="music-head-title">
        <span class="music-logo" aria-hidden="true">♪</span>
        <span>音乐</span>
      </div>
      <div class="music-tabs" role="tablist" aria-label="音乐分区">
        <button
          v-for="t in TABS"
          :key="t.id"
          type="button"
          role="tab"
          class="music-tab"
          :class="{ on: tab === t.id }"
          :aria-selected="tab === t.id"
          @click="setTab(t.id)"
        >
          {{ t.label }}
        </button>
      </div>
      <button type="button" class="music-exit music-head-guide" @click="openCurrentGuide()">指南</button>
      <button type="button" class="music-exit" @click="exitMusic()">退出音乐</button>
    </div>

    <!-- 曲库 -->
    <section v-if="tab === 'library'" class="music-section">
      <div class="music-toolbar music-toolbar-card">
        <input
          v-model="libQuery"
          class="music-input grow"
          placeholder="搜索本地曲库：歌名、歌手、专辑"
          @input="onQueryInput"
          @keydown.enter="loadLibrary()"
        />
        <PillSelect
          :model-value="sourceFilter"
          :options="sourceFilterOptions"
          aria-label="按来源筛选"
          @update:model-value="onSourceFilterChange"
        />
        <PillSelect
          :model-value="kindFilter"
          :options="kindFilterOptions"
          aria-label="按类型筛选"
          @update:model-value="onKindFilterChange"
        />
        <PillSelect
          :model-value="sortFilter"
          :options="sortOptions"
          aria-label="排序"
          @update:model-value="onSortChange"
        />
        <PillSelect
          :model-value="libraryView"
          :options="libraryViewOptions"
          aria-label="曲库视图"
          @update:model-value="onLibraryViewChange"
        />
        <button type="button" class="music-btn accent" :disabled="scanning" @click="onScan()">
          {{ scanning ? '扫描中…' : '重新扫描' }}
        </button>
      </div>

      <div v-if="!sources.length" class="music-empty card-panel">
        <div class="music-empty-title">还没有音乐目录</div>
        <p class="music-empty-hint">
          添加一个本机/设备上可访问的音乐文件夹，扫描后即可在这里听歌、看歌词，KTV 也会复用同一份曲库。
        </p>
        <button type="button" class="music-btn accent" @click="setTab('settings'); openSourceModal()">去添加音乐目录</button>
      </div>

      <template v-else>
        <div class="music-meta-row">
          <span>共 {{ total }} 首</span>
          <span v-if="page > 1 || totalPages > 1">第 {{ page }} / {{ totalPages }} 页</span>
          <span v-if="filterArtist">歌手：{{ filterArtist }}</span>
          <span v-if="filterAlbum">专辑：{{ filterAlbum }}</span>
          <button v-if="filterArtist || filterAlbum" type="button" class="music-link" @click="clearGroupFilter()">清除分组筛选</button>
          <span v-if="libError" class="music-err">{{ libError }}</span>
          <span class="grow" />
          <button type="button" class="music-btn small" @click="loadLibrary()">刷新</button>
        </div>

        <!-- 艺术家 / 专辑聚合视图 -->
        <div v-if="libraryView !== 'list'" class="music-group-view">
          <div v-if="loadingGroups" class="music-loading">正在整理{{ libraryView === 'artists' ? '歌手' : '专辑' }}…</div>
          <div v-else-if="!libraryGroups.length" class="music-empty-inline">暂无可聚合的{{ libraryView === 'artists' ? '歌手' : '专辑' }}信息</div>
          <div v-else class="music-group-grid">
            <button
              v-for="g in libraryGroups"
              :key="g.name"
              type="button"
              class="music-group-card"
              @click="libraryView === 'artists' ? openArtistGroup(g.name) : openAlbumGroup(g.name)"
            >
              <span class="music-group-cover">
                <img v-if="g.coverUrl" :src="g.coverUrl" alt="" loading="lazy" />
                <b v-else>{{ (g.name || '♪').slice(0, 1) }}</b>
              </span>
              <span class="music-group-name">{{ g.name }}</span>
              <span class="music-note">{{ g.count }} 首</span>
              <span class="music-group-go">查看 →</span>
            </button>
          </div>
        </div>

        <template v-else>
          <div v-if="selectedIds.length" class="music-batch-bar card-panel">
            <span>已选 <b>{{ selectedIds.length }}</b> 首</span>
            <button type="button" class="music-btn small" @click="batchPlaySelected()">播放所选</button>
            <button type="button" class="music-btn small" @click="batchFavoriteSelected()">批量收藏/取消</button>
            <button type="button" class="music-btn small" @click="batchAddPlaylistSelected()">加入歌单</button>
            <button type="button" class="music-btn small" @click="batchDownloadSelected()">批量下载</button>
            <button type="button" class="music-btn small" @click="selectedIds = []">取消选择</button>
          </div>

          <div v-if="loadingTracks" class="music-loading">正在读取曲库…</div>
          <div v-else-if="!tracks.length" class="music-empty card-panel">
            <div class="music-empty-title">曲库为空</div>
            <p class="music-empty-hint">检查音乐目录里是否有 mp3 / flac / m4a / wav 等文件，然后点「重新扫描」。</p>
          </div>
          <div v-else class="music-list card-panel">
            <div class="music-batch-head">
              <button type="button" class="music-btn small" @click="selectAllVisible()">
                {{ tracks.length && selectedIds.length === tracks.length ? '取消全选' : '全选本页' }}
              </button>
              <span class="music-note">点击行首方框选择，可批量操作</span>
            </div>
            <div v-for="(t, i) in tracks" :key="t.id" class="music-row" :class="{ playing: musicPlayer.current?.id === t.id, selected: selectedIds.includes(t.id) }" @click="onLibraryRowClick($event, t)" @dblclick="onLibraryRowDblclick($event, t)">
              <label class="music-row-check" title="选择" @click.stop>
                <input type="checkbox" :checked="selectedIds.includes(t.id)" @change="toggleSelectTrack(t.id)" />
              </label>
              <button type="button" class="music-row-play" title="播放" @click.stop="playFromLibrary(t)">▶</button>
              <div class="music-row-cover" :class="{ ph: !t.coverUrl }" aria-hidden="true">
                <img v-if="t.coverUrl" :src="t.coverUrl" alt="" loading="lazy" />
                <span v-else>{{ (t.title || '♪').trim().slice(0, 1) || '♪' }}</span>
              </div>
              <div class="music-row-main">
                <div class="music-row-title">
                  {{ t.title }}
                  <span v-if="t.mediaKind === 'mv'" class="music-badge">MV</span>
                  <span v-if="t.ktv?.vocalMode === 'separate'" class="music-badge">分轨</span>
                  <span v-if="t.hasLyrics" class="music-badge">歌词</span>
                </div>
                <div class="music-row-sub">
                  {{ (t.artists || []).join(' / ') || '未知歌手' }}
                  <span v-if="t.album"> · {{ t.album }}</span>
                  <span v-if="t.sourceName"> · {{ t.sourceName }}</span>
                  <span v-if="t.ext"> · {{ t.ext.toUpperCase() }}</span>
                </div>
              </div>
              <button type="button" class="music-icon-btn" :class="{ on: isFav(t.id) }" :title="isFav(t.id) ? '取消收藏' : '收藏'" @click.stop="toggleFav(t)">
                {{ isFav(t.id) ? '★' : '☆' }}
              </button>
              <button type="button" class="music-icon-btn" title="加入歌单" @click.stop="playlistTarget = t">＋</button>
              <span class="music-row-index">{{ (page - 1) * pageSize + i + 1 }}</span>
            </div>
          </div>

          <div v-if="totalPages > 1" class="music-pager">
            <button type="button" class="music-btn small" :disabled="page <= 1" @click="changePage(-1)">上一页</button>
            <span>{{ page }} / {{ totalPages }}</span>
            <button type="button" class="music-btn small" :disabled="page >= totalPages" @click="changePage(1)">下一页</button>
          </div>
        </template>
      </template>
    </section>

    <!-- 在线 -->
    <section v-else-if="tab === 'online'" class="music-section">
      <div class="music-toolbar music-toolbar-card">
        <input
          v-model="onlineKeyword"
          class="music-input grow"
          placeholder="搜索歌名 / 歌手：网易云 · QQ 音乐 · 酷狗 · 酷我 · 公开试听"
          @keydown.enter="doOnlineSearch()"
        />
        <button type="button" class="music-btn accent" :disabled="onlineLoading" @click="doOnlineSearch()">
          {{ onlineLoading ? '搜索中…' : '搜索' }}
        </button>
      </div>
      <div class="music-online-bar">
        <template v-if="onlineStats.length">
          <span v-for="st in onlineStats" :key="st.kind" class="music-stat-chip" :class="`st-${st.kind}`">
            {{ st.label }} <b>{{ st.count }}</b>
          </span>
        </template>
        <span v-else-if="onlineInfo" class="music-note">{{ onlineInfo }}</span>
        <span v-if="onlineErrors.length" class="music-err">部分源失败：{{ onlineErrors.join('；') }}</span>
        <span v-if="resolverStatus.builtinEnabled === false && !lxSources.length && (onlineSearched || onlineItems.length)" class="music-note">
          内置源已关闭且未导入洛雪源：
          <button type="button" class="music-link" @click="setTab('settings')">去设置</button>
        </span>
      </div>
      <div v-if="!onlineSearched && !onlineItems.length && !onlineLoading" class="music-online-hero card-panel">
        <div class="music-online-hero-ico" aria-hidden="true">◎</div>
        <div class="music-online-hero-title">搜遍全网音乐</div>
        <p class="music-online-hero-hint">
          输入歌名或歌手，一次搜索网易云、QQ 音乐、酷狗、酷我与公开试听；内置源开箱即可解析播放，导入洛雪源可作为补充或回退。
        </p>
        <div class="music-online-providers">
          <span>网易云</span><span>QQ 音乐</span><span>酷狗</span><span>酷我</span><span>公开试听</span><span>洛雪源</span>
        </div>
        <div class="music-online-quick-label">热门搜索</div>
        <div class="music-online-quick">
          <button
            v-for="kw in HOT_SEARCHES"
            :key="kw"
            type="button"
            class="music-quick-chip"
            @click="runOnlineKeyword(kw)"
          >
            {{ kw }}
          </button>
        </div>
        <template v-if="onlineHistory.length">
          <div class="music-online-quick-label">最近搜索</div>
          <div class="music-online-quick">
            <button v-for="kw in onlineHistory" :key="kw" type="button" class="music-quick-chip ghost" @click="runOnlineKeyword(kw)">
              {{ kw }}
            </button>
          </div>
        </template>
        <div class="music-online-hero-actions">
          <button type="button" class="music-btn accent" @click="runOnlineKeyword('周杰伦')">立即搜索体验</button>
          <button v-if="!lxSources.length" type="button" class="music-btn" @click="setTab('settings')">导入洛雪源</button>
        </div>
        <div v-if="onlineRecommend.length" class="music-recommend">
          <div class="music-recommend-head">
            <b>根据你的收藏与最近播放推荐</b>
            <span class="music-note">{{ onlineRecommendBasis.join(' / ') }}</span>
          </div>
          <div class="music-recommend-list">
            <button v-for="t in onlineRecommend" :key="'rec-' + t.id" type="button" class="music-recommend-item" @click="playOnline(t)">
              <span class="music-recommend-cover">
                <img v-if="t.coverUrl" :src="t.coverUrl" alt="" loading="lazy" />
                <b v-else>♪</b>
              </span>
              <span class="music-recommend-text">
                <b>{{ t.title }}</b>
                <small>{{ (t.artists || []).join(' / ') }}</small>
              </span>
            </button>
          </div>
        </div>
      </div>
      <div v-if="onlineLoading" class="music-loading">正在搜索在线源…</div>
      <template v-else-if="onlineSearched">
        <div v-if="onlineItems.length" class="music-online-bar">
          <PillSelect
            :model-value="onlineFilter"
            :options="onlinePlatformOptions"
            aria-label="按平台筛选"
            @update:model-value="onlineFilter = String($event)"
          />
          <span class="music-note">当前 {{ filteredOnlineItems.length }} / {{ onlineItems.length }} 首</span>
          <span class="grow" />
          <button type="button" class="music-btn small accent" @click="playAllOnline()">▶ 播放全部</button>
          <button type="button" class="music-btn small" @click="downloadAllOnline()">批量下载</button>
        </div>
        <div v-if="!filteredOnlineItems.length" class="music-empty card-panel">
          <div class="music-empty-title">没有结果</div>
          <p class="music-empty-hint">换一个关键词、切换平台筛选，或检查当前网络与 Node 运行时 / 洛雪源状态。</p>
        </div>
        <div v-else class="music-list card-panel">
          <div v-for="t in filteredOnlineItems" :key="t.id" class="music-row" @click="onOnlineRowClick($event, t)" @dblclick="onOnlineRowDblclick($event, t)">
            <button type="button" class="music-row-play" title="播放" @click.stop="playOnline(t)">▶</button>
            <img v-if="t.coverUrl" :src="t.coverUrl" class="music-cover-sm" alt="" loading="lazy" />
            <div v-else class="music-cover-sm music-cover-ph" aria-hidden="true">♪</div>
            <div class="music-row-main">
              <div class="music-row-title">
                {{ t.title }}
                <span class="music-badge">{{ t.sourceLabel || t.platform }}</span>
              </div>
              <div class="music-row-sub">{{ (t.artists || []).join(' / ') }}<span v-if="t.album"> · {{ t.album }}</span></div>
            </div>
            <span v-if="t.durationMs" class="music-row-dur">{{ formatTime(t.durationMs) }}</span>
            <button type="button" class="music-icon-btn" title="加入歌单" aria-label="加入歌单" @click.stop="playlistTarget = t">＋</button>
          </div>
        </div>
      </template>
    </section>

    <!-- 榜单 -->
    <section v-else-if="tab === 'charts'" class="music-section music-charts-page">
      <div class="music-chart-hero card-panel">
        <div class="music-chart-hero-text">
          <div class="music-hero-kicker">QQ 音乐 · 公开榜单</div>
          <h2 class="music-chart-hero-title">{{ chartName }}</h2>
          <p class="music-note">热歌 / 新歌 / 飙升 / 流行指数 / 综艺新歌实时榜；缓存 10 分钟，点歌走现有内置源与洛雪源并发解析。</p>
        </div>
        <div class="music-hero-actions">
          <button type="button" class="music-btn accent" :disabled="!chartItems.length || chartsLoading" @click="playChart()">
            ▶ 播放榜单
          </button>
          <button type="button" class="music-btn small" :disabled="!chartItems.length" @click="onBatchDownloadTracks(chartItems)">批量下载</button>
          <button type="button" class="music-btn small" :disabled="chartsLoading" @click="loadCharts(chartType, true)">
            {{ chartsLoading ? '刷新中…' : '刷新' }}
          </button>
        </div>
      </div>
      <div class="music-chart-pills" role="tablist" aria-label="榜单类型">
        <button
          v-for="c in charts"
          :key="c.id"
          type="button"
          class="music-chart-pill"
          :class="{ on: chartType === c.id }"
          role="tab"
          :aria-selected="chartType === c.id"
          @click="loadCharts(c.id)"
        >
          {{ c.name }}
        </button>
      </div>
      <div v-if="chartsError" class="music-err">{{ chartsError }}</div>
      <div v-if="chartsLoading && !chartItems.length" class="music-loading">正在拉取榜单…</div>
      <div v-else-if="!chartItems.length && !chartsError" class="music-empty card-panel">
        <div class="music-empty-title">榜单暂时没有数据</div>
        <p class="music-empty-hint">点「刷新」重试，或切到其它榜单。</p>
      </div>
      <div v-else-if="chartItems.length" class="music-list card-panel music-chart-list">
        <div
          v-for="(t, i) in chartItems"
          :key="t.id + '-' + i"
          class="music-row music-chart-row"
          :class="{ playing: musicPlayer.current?.id === t.id }"
          @click="onChartRowClick($event, i)"
          @dblclick="onChartRowDblclick($event, i)"
        >
          <span class="music-chart-rank" :class="{ top: i < 3 }">{{ i + 1 }}</span>
          <button type="button" class="music-row-play" title="播放" @click.stop="playChartAt(i)">▶</button>
          <div class="music-row-cover" :class="{ ph: !t.coverUrl }" aria-hidden="true">
            <img v-if="t.coverUrl" :src="t.coverUrl" alt="" loading="lazy" />
            <span v-else>♪</span>
          </div>
          <div class="music-row-main">
            <div class="music-row-title">{{ t.title }}</div>
            <div class="music-row-sub">
              {{ (t.artists || []).join(' / ') || '未知歌手' }}
              <template v-if="t.album"> · {{ t.album }}</template>
            </div>
          </div>
          <span class="music-row-dur">{{ t.durationMs ? formatTime(t.durationMs) : '' }}</span>
          <button type="button" class="music-icon-btn" title="加入歌单" aria-label="加入歌单" @click.stop="playlistTarget = t">＋</button>
        </div>
      </div>
    </section>

    <!-- 歌单 / 收藏 / 历史 -->
    <section v-else-if="tab === 'playlists'" class="music-section">
      <div class="music-lib">
        <aside class="music-lib-rail">
          <div class="music-rail-head">
            <div class="music-rail-title">音乐库</div>
            <div class="music-rail-sub">收藏、歌单与最近播放</div>
          </div>
          <div class="music-rail-group">
            <div class="music-rail-label">我的音乐</div>
            <button
              type="button"
              class="music-rail-nav"
              :class="{ on: collectionView === 'favorites' }"
              @click="selectCollection('favorites')"
            >
              <span class="music-rail-ico">♥</span>
              <span class="grow">我的收藏</span>
              <span class="music-count">{{ favorites.length }}</span>
            </button>
            <button
              type="button"
              class="music-rail-nav"
              :class="{ on: collectionView === 'history' }"
              @click="selectCollection('history')"
            >
              <span class="music-rail-ico">◷</span>
              <span class="grow">最近播放</span>
              <span class="music-count">{{ history.length }}</span>
            </button>
          </div>
          <div class="music-rail-group music-rail-playlists">
            <div class="music-rail-headline">
              <span class="music-rail-label">我的歌单</span>
              <span class="music-count">{{ playlists.length }}</span>
            </div>
            <div class="music-rail-list">
              <button
                v-for="p in playlists"
                :key="p.id"
                type="button"
                class="music-rail-nav"
                :class="{ on: collectionView === 'playlist' && activePlaylistId === p.id }"
                @click="selectPlaylist(p.id)"
              >
                <span class="music-rail-ico">♪</span>
                <span class="grow music-rail-name">{{ p.name }}</span>
                <span class="music-count">{{ p.trackIds?.length || 0 }}</span>
              </button>
              <div v-if="!playlists.length" class="music-rail-empty">还没有歌单，在下面创建或同步</div>
            </div>
            <div class="music-rail-create">
              <input
                v-model="newPlaylistName"
                class="music-input"
                placeholder="新建歌单名称"
                @keydown.enter="onCreatePlaylist()"
              />
              <button type="button" class="music-btn accent" :disabled="!newPlaylistName.trim()" @click="onCreatePlaylist()">
                ＋ 新建
              </button>
            </div>
            <button type="button" class="music-rail-import-btn primary" @click="openAccountSync('wy')">
              <span aria-hidden="true">☁</span> 同步我的平台歌单
            </button>
            <button type="button" class="music-rail-import-btn" @click="openImportPlaylist()">
              <span aria-hidden="true">⇣</span> 粘贴公开歌单链接
            </button>
          </div>
        </aside>

        <div class="music-lib-main">
          <template v-if="collectionView === 'playlist'">
            <template v-if="activePlaylist">
              <div class="music-lib-hero">
                <div class="music-hero-ico" :class="{ 'has-cover': activePlaylist.coverUrl }">
                  <span>♪</span>
                  <img v-if="activePlaylist.coverUrl" :src="activePlaylist.coverUrl" alt="" @error="hideBrokenImage" />
                </div>
                <div class="music-hero-text">
                  <div class="music-hero-kicker">歌单<template v-if="activePlaylist.source === 'wy'"> · 网易云{{ activePlaylist.syncedAt ? '同步' : '导入' }}</template><template v-else-if="activePlaylist.source === 'tx'"> · QQ 音乐{{ activePlaylist.syncedAt ? '同步' : '导入' }}</template></div>
                  <h2 class="music-hero-title">{{ activePlaylist.name }}</h2>
                  <div class="music-hero-sub">{{ playlistTracks.length }} 首歌曲<template v-if="activePlaylist.syncedAt"> · 已从平台同步{{ activePlaylist.truncated && activePlaylist.remoteTotal && activePlaylist.remoteTotal > playlistTracks.length ? `（原歌单 ${activePlaylist.remoteTotal} 首，已截取前 ${playlistTracks.length} 首）` : '' }}</template> · 按歌单顺序播放</div>
                </div>
                <div class="music-hero-actions">
                  <button type="button" class="music-btn accent" :disabled="!playlistTracks.length" @click="playPlaylist()">
                    ▶ 播放歌单
                  </button>
                  <button type="button" class="music-btn small" :disabled="!playlistTracks.length" @click="onBatchDownloadTracks(playlistTracks)">批量下载</button>
                  <button type="button" class="music-btn small" @click="onRenamePlaylist()">重命名</button>
                  <button type="button" class="music-btn small" @click="openTextImport()">导入 TXT/M3U</button>
                  <button type="button" class="music-btn small" @click="onExportPlaylist('m3u')">导出 M3U</button>
                  <button type="button" class="music-btn small" @click="onExportPlaylist('txt')">导出 TXT</button>
                  <button
                    v-if="activePlaylist.source && activePlaylist.externalId"
                    type="button"
                    class="music-btn small"
                    :disabled="resyncBusy"
                    @click="resyncActivePlaylist()"
                  >
                    {{ resyncBusy ? '同步中…' : '同步更新' }}
                  </button>
                  <button type="button" class="music-btn small danger" @click="onDeletePlaylist(activePlaylist.id)">删除</button>
                </div>
              </div>
              <div v-if="!playlistTracks.length" class="music-lib-empty">
                <div class="music-lib-empty-ico">＋</div>
                <div class="music-lib-empty-title">歌单里还没有歌曲</div>
                <p class="music-lib-empty-hint">去曲库或在线列表，点歌曲右侧的「＋」就能加进来。</p>
                <button type="button" class="music-btn accent" @click="setTab('library')">去曲库挑歌</button>
              </div>
              <div v-else class="music-lib-tracks">
                <div v-for="(t, ti) in playlistTracks" :key="t.id" class="music-row" @click="onTrackListRowClick($event, t, playlistTracks)" @dblclick="onTrackListRowDblclick($event, t, playlistTracks)">
                  <button type="button" class="music-row-play" title="播放" @click.stop="playFromLibrary(t, playlistTracks)">▶</button>
                  <div class="music-row-main">
                    <div class="music-row-title">{{ t.title }}</div>
                    <div class="music-row-sub">{{ (t.artists || []).join(' / ') || '未知歌手' }}</div>
                  </div>
                  <button type="button" class="music-icon-btn" title="上移" :disabled="ti === 0" @click.stop="onMovePlaylistTrack(t, -1)">↑</button>
                  <button type="button" class="music-icon-btn" title="下移" :disabled="ti === playlistTracks.length - 1" @click.stop="onMovePlaylistTrack(t, 1)">↓</button>
                  <button type="button" class="music-icon-btn" title="从歌单移除" @click.stop="removeTrackFromActive(t)">－</button>
                </div>
              </div>
            </template>
            <div v-else class="music-lib-empty music-lib-empty-tall">
              <div class="music-lib-empty-ico">♪</div>
              <div class="music-lib-empty-title">创建或同步你的第一个歌单</div>
              <p class="music-lib-empty-hint">在左侧新建歌单，或连接网易云音乐 / QQ 音乐账号，把你自己的歌单一键同步迁移过来；也可以粘贴公开歌单链接导入。</p>
              <div class="music-lib-empty-actions">
                <button type="button" class="music-btn accent" @click="openAccountSync('wy')">☁ 同步我的平台歌单</button>
                <button type="button" class="music-btn" @click="openImportPlaylist()">⇣ 粘贴公开歌单链接</button>
                <button type="button" class="music-btn" @click="openTextImport()">⇣ 导入 TXT / M3U 歌单</button>
              </div>
            </div>
          </template>

          <template v-else-if="collectionView === 'favorites'">
            <div class="music-lib-hero">
              <div class="music-hero-ico">♥</div>
              <div class="music-hero-text">
                <div class="music-hero-kicker">我的音乐</div>
                <h2 class="music-hero-title">我的收藏</h2>
                <div class="music-hero-sub">{{ favorites.length }} 首收藏</div>
              </div>
              <div class="music-hero-actions">
                <button type="button" class="music-btn accent" :disabled="!favoriteTracks.length" @click="playFavorites()">
                  ▶ 播放全部
                </button>
              </div>
            </div>
            <div v-if="!favorites.length" class="music-lib-empty">
              <div class="music-lib-empty-ico">♥</div>
              <div class="music-lib-empty-title">还没有收藏歌曲</div>
              <p class="music-lib-empty-hint">在曲库或在线列表点星标，喜欢的歌会出现在这里。</p>
              <button type="button" class="music-btn accent" @click="setTab('library')">去曲库看看</button>
            </div>
            <div v-else class="music-lib-tracks">
              <div v-for="t in favoriteTracks" :key="t.id" class="music-row" @click="onTrackListRowClick($event, t, favoriteTracks)" @dblclick="onTrackListRowDblclick($event, t, favoriteTracks)">
                <button type="button" class="music-row-play" title="播放" @click.stop="playFromLibrary(t, favoriteTracks)">▶</button>
                <div class="music-row-main">
                  <div class="music-row-title">{{ t.title }}</div>
                  <div class="music-row-sub">{{ (t.artists || []).join(' / ') || '未知歌手' }}</div>
                </div>
                <button type="button" class="music-icon-btn on" title="取消收藏" @click.stop="toggleFav(t)">★</button>
              </div>
            </div>
          </template>

          <template v-else>
            <div class="music-lib-hero">
              <div class="music-hero-ico">◷</div>
              <div class="music-hero-text">
                <div class="music-hero-kicker">我的音乐</div>
                <h2 class="music-hero-title">最近播放</h2>
                <div class="music-hero-sub">{{ historyTracks.length }} 首最近播放</div>
              </div>
              <div class="music-hero-actions">
                <button type="button" class="music-btn small" @click="loadHistory()">刷新</button>
              </div>
            </div>
            <div v-if="!historyTracks.length" class="music-lib-empty">
              <div class="music-lib-empty-ico">◷</div>
              <div class="music-lib-empty-title">还没有播放记录</div>
              <p class="music-lib-empty-hint">在曲库、在线或歌单里播放任意歌曲，这里会自动记录最近听过的歌。</p>
              <button type="button" class="music-btn accent" @click="setTab('library')">去曲库听歌</button>
            </div>
            <div v-else class="music-lib-tracks">
              <div v-for="t in historyTracks" :key="t.id" class="music-row" @click="onTrackListRowClick($event, t, historyTracks)" @dblclick="onTrackListRowDblclick($event, t, historyTracks)">
                <button type="button" class="music-row-play" title="播放" @click.stop="playFromLibrary(t, historyTracks)">▶</button>
                <div class="music-row-main">
                  <div class="music-row-title">{{ t.title }}</div>
                  <div class="music-row-sub">{{ (t.artists || []).join(' / ') || '未知歌手' }}</div>
                </div>
              </div>
            </div>
          </template>
        </div>
      </div>
    </section>

    <!-- KTV -->
    <section v-else-if="tab === 'ktv'" class="music-section">
      <KtvStage @open-guide="openKtvGuide()" />
    </section>

    <!-- 来源与设置 -->
    <section v-else class="music-section">
      <div class="music-settings-tabs" role="tablist" aria-label="音乐设置分组">
        <button type="button" class="music-settings-tab" :class="{ on: settingsPane === 'all' }" @click="settingsPane = 'all'">全部</button>
        <button type="button" class="music-settings-tab" :class="{ on: settingsPane === 'sources' }" @click="settingsPane = 'sources'">音乐目录</button>
        <button type="button" class="music-settings-tab" :class="{ on: settingsPane === 'lx' }" @click="settingsPane = 'lx'">洛雪与点歌机</button>
        <button type="button" class="music-settings-tab" :class="{ on: settingsPane === 'speaker' }" @click="settingsPane = 'speaker'">音响与输出</button>
        <button type="button" class="music-settings-tab" :class="{ on: settingsPane === 'offline' }" @click="settingsPane = 'offline'">下载与离线</button>
        <button type="button" class="music-settings-tab" :class="{ on: settingsPane === 'diag' }" @click="settingsPane = 'diag'">诊断</button>
      </div>
      <div class="music-settings-guide-row">
        <span class="music-note">配置说明：</span>
        <button type="button" class="music-guide-link" @click="openMusicGuide()">看《音乐与音响》说明</button>
        <button type="button" class="music-guide-link" @click="openKtvGuide()">看《KTV》说明</button>
      </div>

      <!-- 全部：总览卡片；点卡片进入对应分组，避免把所有表单直接堆成两列空白高度不齐 -->
      <div v-if="settingsPane === 'all'" class="music-settings-overview">
        <button type="button" class="music-overview-card" @click="settingsPane = 'sources'">
          <div class="music-overview-top">
            <span class="music-overview-icon" aria-hidden="true">♫</span>
            <span class="music-overview-title">音乐目录</span>
            <span class="music-count-pill">{{ sources.length }} 个</span>
          </div>
          <p class="music-overview-desc">复用影视片库的本地 / WebDAV / SMB / Alist / 网盘来源，选择音乐文件夹后扫描入库。</p>
          <div class="music-overview-foot">
            <span class="music-overview-meta">{{ sources.length ? sources.slice(0, 2).map((s) => s.name).join('、') + (sources.length > 2 ? ` 等 ${sources.length} 个` : '') : '尚未配置音乐目录' }}</span>
            <span class="music-overview-go">管理 →</span>
          </div>
        </button>

        <button type="button" class="music-overview-card" @click="settingsPane = 'lx'">
          <div class="music-overview-top">
            <span class="music-overview-icon" aria-hidden="true">◎</span>
            <span class="music-overview-title">洛雪与点歌机</span>
            <span class="music-count-pill">{{ lxSources.filter((s) => s.enabled).length }} / {{ lxSources.length }} 洛雪</span>
          </div>
          <p class="music-overview-desc">导入和管理洛雪自定义源脚本，按顺序回退解析；可选启用麦动 Muse 点歌机曲库。</p>
          <div class="music-overview-foot">
            <span class="music-overview-meta">点歌机曲库：{{ museStatus?.enabled ? `已启用${museStatus?.count ? ` · ${museStatus.count} 首` : ''}` : '未启用' }}</span>
            <span class="music-overview-go">管理 →</span>
          </div>
        </button>

        <button type="button" class="music-overview-card" @click="settingsPane = 'lx'">
          <div class="music-overview-top">
            <span class="music-overview-icon" aria-hidden="true">⇄</span>
            <span class="music-overview-title">播放解析源</span>
            <span class="music-count-pill">{{ resolverOrder.filter((k) => resolverEnabled(k)).length }} / 2 启用</span>
          </div>
          <p class="music-overview-desc">内置源与洛雪源并发解析，谁先返回可用地址就用谁；可分别启停并调整优先顺序。</p>
          <div class="music-overview-foot">
            <span class="music-overview-meta">优先：{{ resolverOrder.filter((k) => resolverEnabled(k)).map((k) => resolverLabel(k)).join(' → ') || '全部关闭' }}</span>
            <span class="music-overview-go">调整 →</span>
          </div>
        </button>

        <button type="button" class="music-overview-card" @click="settingsPane = 'speaker'">
          <div class="music-overview-top">
            <span class="music-overview-icon" aria-hidden="true">♪</span>
            <span class="music-overview-title">音响与输出</span>
            <span class="music-count-pill">{{ musicPlayer.output ? musicPlayer.output.name : '本机播放' }}</span>
          </div>
          <p class="music-overview-desc">发现并连接 DLNA / UPnP 音响、扫码连接小爱音箱，设置网络与兼容输出、小爱语音点歌。</p>
          <div class="music-overview-foot">
            <span class="music-overview-meta">小爱：{{ xiaomiStatus.loggedIn ? '已连接' : '未连接' }} · 语音接管：{{ speakerVoiceUi.enabled ? (speakerVoiceUi.running ? '监听中' : '已开启') : '已关闭' }}</span>
            <span class="music-overview-go">设置 →</span>
          </div>
        </button>

        <button type="button" class="music-overview-card" @click="settingsPane = 'offline'">
          <div class="music-overview-top">
            <span class="music-overview-icon" aria-hidden="true">↓</span>
            <span class="music-overview-title">下载与离线</span>
            <span class="music-count-pill">{{ downloads.length }} 个任务</span>
          </div>
          <p class="music-overview-desc">批量下载、暂停继续、重试与缓存上限；已下载曲目播放时优先走本地文件。</p>
          <div class="music-overview-foot">
            <span class="music-overview-meta">{{ downloads.length ? `进行中 ${downloads.filter((d) => !['done', 'failed', 'canceled'].includes(d.status)).length} · 已完成 ${downloads.filter((d) => d.status === 'done').length}` : '暂无下载任务' }}</span>
            <span class="music-overview-go">查看 →</span>
          </div>
        </button>

        <button type="button" class="music-overview-card" @click="settingsPane = 'diag'">
          <div class="music-overview-top">
            <span class="music-overview-icon" aria-hidden="true">◈</span>
            <span class="music-overview-title">音乐诊断</span>
            <span class="music-count-pill">Node {{ runtime?.nodeRuntime ? '就绪' : '未就绪' }}</span>
          </div>
          <p class="music-overview-desc">查看音乐运行时就绪状态、可用平台、搜索 / 解析指标与最近日志，便于定位源问题。</p>
          <div class="music-overview-foot">
            <span class="music-overview-meta">可用平台：{{ diagPlatforms.join(' / ') || '—' }}</span>
            <span class="music-overview-go">查看 →</span>
          </div>
        </button>
      </div>

      <div v-show="settingsPane === 'sources' || settingsPane === 'lx'" class="music-two-col single">
        <div v-show="settingsPane === 'sources'" class="card-panel">
          <div class="music-section-head">
            <div>
              <div class="music-title-row">
                <div class="music-section-title">音乐目录</div>
                <button type="button" class="music-guide-link" @click="openMusicGuide('一、本地曲库', '《音乐目录》说明')">看《音乐目录》说明</button>
              </div>
              <p class="music-note music-card-hint">
                复用「影视片库」的本地目录 / WebDAV / SMB / Alist / 网盘配置：先添加片库，再选择其中的音乐文件夹；扫描与播放沿用同一套凭据与 Range 流。
              </p>
            </div>
            <div class="music-section-actions">
              <span class="music-count-pill">{{ sources.length }} 个目录</span>
              <button type="button" class="music-btn accent" @click="openSourceModal()">＋ 添加音乐目录</button>
            </div>
          </div>
          <div v-if="sources.length" class="music-source-list">
            <div v-for="s in sources" :key="s.id" class="music-source-item">
              <div class="grow">
                <div class="music-source-name">
                  {{ s.name }}
                  <span class="music-badge">{{ libTypeLabel(s.libType || s.type) }}</span>
                  <span v-if="s.available === false" class="music-badge danger">不可用</span>
                </div>
                <div class="music-source-path">
                  <template v-if="s.type === 'library'">
                    {{ s.libName || s.libId }}<template v-if="s.path"> / {{ s.path }}</template>
                  </template>
                  <template v-else>{{ s.path }}</template>
                </div>
              </div>
              <button type="button" class="music-btn small danger" @click="onRemoveSource(s.id, s.name)">移除</button>
            </div>
          </div>
          <div v-else class="music-empty-inline">尚未配置音乐目录，点右上角「添加音乐目录」从片库选择</div>
          <div class="music-section-actions" style="margin-top: 0.75rem">
            <button type="button" class="music-btn accent" :disabled="scanning || !sources.length" @click="onScan()">
              {{ scanning ? '扫描中…' : '扫描全部目录' }}
            </button>
          </div>
          <p v-if="runtime" class="music-note music-runtime-note">
            Node 运行时：<b>{{ runtime.nodeRuntime ? '已就绪' : '未就绪' }}</b>
            <span v-if="!runtime.nodeRuntime">（洛雪源需要 Node 运行时；本地音乐与 KTV 曲库不受影响）</span>
          </p>
        </div>

        <div v-show="settingsPane === 'lx'" class="card-panel">
          <div class="music-section-head">
            <div>
              <div class="music-title-row">
                <div class="music-section-title">洛雪（LX）音乐源</div>
                <button type="button" class="music-guide-link" @click="openMusicGuide('二、在线搜索与解析', '《洛雪源》说明')">看《洛雪源》说明</button>
              </div>
              <p class="music-note music-card-hint">
                支持洛雪自定义源脚本（.js）。可导入本地文件、拉取公网直链或粘贴脚本（GitHub / Gitee 文件页地址会自动转为直链）；多个源按顺序回退，解析失败自动尝试下一个。
              </p>
            </div>
            <span class="music-count-pill">{{ lxSources.filter((s) => s.enabled).length }} / {{ lxSources.length }} 启用</span>
          </div>
          <div class="music-muse-row">
            <div class="grow">
              <div class="music-source-name">点歌机曲库（麦动 Muse，可选源）<span class="music-badge">{{ museStatus?.enabled ? '已启用' : '未启用' }}</span></div>
              <p class="music-note music-card-hint">
                启用后 KTV 视频搜索会合并 Muse 点歌机曲库，并在解析时自动跳过不可用的占位线路。
                <template v-if="museStatus?.error"> · {{ museStatus.error }}</template>
                <template v-else-if="museStatus?.enabled"> · 已加载 {{ museStatus?.count ?? 0 }} 首</template>
              </p>
            </div>
            <button type="button" class="music-btn small" :class="{ accent: !museStatus?.enabled }" :disabled="museBusy" @click="toggleMuse()">
              {{ museBusy ? '切换中…' : museStatus?.enabled ? '关闭' : '启用' }}
            </button>
          </div>
          <div class="music-lx-import">
            <div class="music-mode-tabs" role="tablist" aria-label="洛雪源导入方式">
              <button type="button" role="tab" :aria-selected="lxImportMode === 'file'" class="music-mode-tab" :class="{ on: lxImportMode === 'file' }" @click="lxImportMode = 'file'">本地文件</button>
              <button type="button" role="tab" :aria-selected="lxImportMode === 'url'" class="music-mode-tab" :class="{ on: lxImportMode === 'url' }" @click="lxImportMode = 'url'">链接导入</button>
              <button type="button" role="tab" :aria-selected="lxImportMode === 'paste'" class="music-mode-tab" :class="{ on: lxImportMode === 'paste' }" @click="lxImportMode = 'paste'">粘贴脚本</button>
            </div>
            <input v-model="lxName" class="music-input" placeholder="源名称（可选，默认取文件名 / 域名）" />
            <template v-if="lxImportMode === 'file'">
              <input ref="lxFileInput" class="music-file-input" type="file" accept=".js,.mjs,.txt" @change="onLxFileChange" />
              <div class="music-file-pick">
                <button type="button" class="music-btn accent" data-lx-pick @click="pickLxFile()">选择洛雪源文件</button>
                <span class="music-note">{{ lxFileName ? `已读取：${lxFileName}（${lxScript.length} 字符）` : '通常为洛雪「自定义源」导出的 .js 文件' }}</span>
              </div>
              <div v-if="lxScript && lxFileName" class="music-file-preview">{{ lxScript.slice(0, 120) }}…</div>
              <div class="music-section-actions">
                <button type="button" class="music-btn accent" :disabled="lxBusy || !lxScript.trim()" @click="onAddLxSource()">
                  {{ lxBusy ? '导入中…' : '导入并校验' }}
                </button>
              </div>
            </template>
            <template v-else-if="lxImportMode === 'url'">
              <div class="music-toolbar music-toolbar-tight">
                <input v-model="lxUrl" class="music-input grow" placeholder="https://…/source.js（支持 GitHub / Gitee 文件链接）" @keydown.enter="onFetchLxUrl()" />
                <button type="button" class="music-btn accent" :disabled="lxBusy || !lxUrl.trim()" @click="onFetchLxUrl()">
                  {{ lxBusy ? '拉取中…' : '拉取并导入' }}
                </button>
              </div>
              <p class="music-note">支持公网 http/https 直链与 GitHub / Gitee 文件页，自动拦截本机与内网地址；拉取后同样会隔离执行并校验平台。</p>
            </template>
            <template v-else>
              <textarea v-model="lxScript" class="music-textarea" rows="5" placeholder="粘贴洛雪自定义源脚本内容（通常以 lx.on(...) 开头）…" />
              <div class="music-section-actions">
                <button type="button" class="music-btn accent" :disabled="lxBusy || !lxScript.trim()" @click="onAddLxSource()">
                  {{ lxBusy ? '导入中…' : '导入并校验' }}
                </button>
              </div>
            </template>
            <div v-if="lxPlatforms" class="music-import-result">{{ lxPlatforms }}</div>
          </div>
          <div v-if="lxSources.length" class="music-source-list">
            <div v-for="(s, idx) in lxSources" :key="s.id" class="music-source-item music-lx-item">
              <div class="grow">
                <div class="music-source-name">
                  {{ idx + 1 }}. {{ s.name }}
                  <span class="music-badge" :class="s.enabled ? 'ok' : 'off'">{{ s.enabled ? '已启用' : '已停用' }}</span>
                  <span class="music-badge" :class="lxStatusClass(s.status)">{{ lxStatusLabel(s.status) }}</span>
                </div>
                <div class="music-source-path">
                  平台：{{ (s.platforms || []).join(', ') || '未识别' }} · {{ s.scriptLength || 0 }} 字符
                  <span v-if="s.sourceUrl"> · 远程源</span>
                </div>
                <div v-if="s.lastError" class="music-err">最近错误：{{ s.lastError }}</div>
              </div>
              <div class="music-lx-actions">
                <button type="button" class="music-btn small" :disabled="idx === 0" @click="onMoveLx(s, -1)">上移</button>
                <button type="button" class="music-btn small" :disabled="idx === lxSources.length - 1" @click="onMoveLx(s, 1)">下移</button>
                <button type="button" class="music-btn small" @click="onTestLx(s)">校验</button>
                <button type="button" class="music-btn small" @click="onToggleLx(s)">{{ s.enabled ? '停用' : '启用' }}</button>
                <button type="button" class="music-btn small danger" @click="onDeleteLx(s.id, s.name)">删除</button>
              </div>
            </div>
          </div>
          <div v-else class="music-empty-inline">尚未导入洛雪源（可选；内置源已可直接解析主流平台）</div>
        </div>

        <div v-show="settingsPane === 'lx'" class="card-panel music-resolver-card">
          <div class="music-section-head">
            <div>
              <div class="music-title-row">
                <div class="music-section-title">播放解析源</div>
                <button type="button" class="music-guide-link" @click="openMusicGuide('二、在线搜索与解析', '《解析源》说明')">看《解析源》说明</button>
              </div>
              <p class="music-note music-card-hint">
                在线曲目解析时，内置源与下方洛雪源会并发尝试，谁先返回可用地址用谁；可分别启停并调整优先级。
              </p>
            </div>
            <span class="music-count-pill">{{ resolverOrder.filter((k) => resolverEnabled(k)).length }}/2 启用</span>
          </div>
          <div class="music-source-list">
            <div v-for="(key, idx) in resolverOrder" :key="key" class="music-source-item music-resolver-item">
              <div class="grow">
                <div class="music-source-name">
                  {{ idx + 1 }}. {{ key === 'builtin' ? '内置源' : '洛雪源' }}
                  <span class="music-badge" :class="resolverEnabled(key) ? 'ok' : 'off'">{{ resolverEnabled(key) ? '已启用' : '已关闭' }}</span>
                </div>
                <div class="music-source-path">
                  <template v-if="key === 'builtin'">网易云 / QQ 音乐 / 酷狗 / 酷我（内置直链协议，开箱即用，无需导入）</template>
                  <template v-else>用户导入的 LX 脚本（当前 {{ lxSources.filter((s) => s.enabled).length }} 个启用；{{ lxSources.length ? '仍可继续导入/管理' : '暂未导入，可选' }}）</template>
                </div>
              </div>
              <div class="music-lx-actions">
                <button type="button" class="music-btn small" :disabled="idx === 0 || resolverBusy" @click="moveResolver(key, -1)">上移</button>
                <button type="button" class="music-btn small" :disabled="idx === resolverOrder.length - 1 || resolverBusy" @click="moveResolver(key, 1)">下移</button>
                <button type="button" class="music-btn small" :class="{ accent: !resolverEnabled(key) }" :disabled="resolverBusy" @click="toggleResolver(key)">{{ resolverEnabled(key) ? '关闭' : '启用' }}</button>
              </div>
            </div>
          </div>
          <div v-if="resolverStatus.health?.items?.length" class="music-resolver-health">
            <div class="music-source-name">线路健康（连续失败 3 次自动冷却 30 秒，竞速时跳过）</div>
            <div v-for="h in resolverStatus.health.items" :key="h.key" class="music-resolver-health-row">
              <span class="grow">{{ resolverHealthLabel(h.key) }} · 成功 {{ h.ok }} / 失败 {{ h.fail }} · 平均 {{ h.avgMs }}ms</span>
              <span class="music-badge" :class="h.cooling ? 'danger' : 'ok'">{{ h.cooling ? `冷却 ${Math.ceil(h.coolRemainingMs / 1000)}s` : '正常' }}</span>
            </div>
          </div>
          <p class="music-note music-card-hint">
            内置源当前覆盖：{{ builtinPlatforms().map((p) => ({ wy: '网易云', tx: 'QQ 音乐', kg: '酷狗', kw: '酷我' } as Record<string, string>)[p] || p).join(' / ') }}；咪咕等其它平台走洛雪源。两者全部关闭时在线曲目将无法播放。
          </p>
        </div>
      </div>

      <div v-show="settingsPane === 'offline' || settingsPane === 'diag'" class="music-two-col single">
        <div v-show="settingsPane === 'offline'" class="card-panel">
          <div class="music-section-head">
            <div>
              <div class="music-title-row">
                <div class="music-section-title">离线下载</div>
                <button type="button" class="music-guide-link" @click="openMusicGuide('五、离线下载', '《离线下载》说明')">看《离线下载》说明</button>
              </div>
              <div class="music-note">已用 {{ fmtBytes(downloadUsed) }} / 上限 {{ downloadQuotaMb }} MB（超出后按时间清理最旧已完成任务）</div>
            </div>
            <div class="music-section-actions">
              <input v-model.number="downloadQuotaMb" type="number" min="64" class="music-input music-quota-input" aria-label="下载缓存上限 MB" />
              <span class="music-note">MB</span>
              <button type="button" class="music-btn small" @click="onSetDownloadQuota()">保存上限</button>
              <button type="button" class="music-btn small" @click="loadDownloads()">刷新</button>
            </div>
          </div>
          <div class="music-download-usage">
            <span class="music-download-bar"><i :style="{ width: Math.min(100, downloadQuotaMb ? (downloadUsed / (downloadQuotaMb * 1024 * 1024)) * 100 : 0) + '%' }" /></span>
          </div>
          <div v-if="!downloads.length" class="music-empty-inline">暂无下载任务。可在歌单 / 榜单 / 在线结果里点「批量下载」，或在正在播放里点下载。</div>
          <div v-for="d in downloads" :key="d.id" class="music-download-item">
            <div class="music-download-main">
              <div class="music-source-name">
                {{ d.title }} <span class="music-badge" :class="'st-' + d.status">{{ downloadStatusLabel(d.status) }}</span>
                <span v-if="d.ext" class="music-badge">{{ d.ext.toUpperCase() }}</span>
              </div>
              <div class="music-source-path">
                {{ d.artist || '' }}
                <span v-if="d.total"> · {{ fmtBytes(d.received) }} / {{ fmtBytes(d.total) }} · {{ downloadPercent(d) }}%</span>
                <span v-if="d.error" class="music-err"> · {{ d.error }}</span>
              </div>
              <div v-if="d.status !== 'done' && d.status !== 'canceled'" class="music-download-bar">
                <i :style="{ width: downloadPercent(d) + '%' }" />
              </div>
            </div>
            <div class="music-download-actions">
              <button v-if="d.status === 'running' || d.status === 'queued'" type="button" class="music-btn small" :disabled="downloadBusyId === d.id" @click="onDownloadAction(d, 'pause')">暂停</button>
              <button v-if="d.status === 'paused'" type="button" class="music-btn small accent" :disabled="downloadBusyId === d.id" @click="onDownloadAction(d, 'resume')">继续</button>
              <button v-if="d.status === 'failed' || d.status === 'canceled'" type="button" class="music-btn small accent" :disabled="downloadBusyId === d.id" @click="onDownloadAction(d, 'retry')">重试</button>
              <a v-if="d.status === 'done'" class="music-btn small" :href="downloadUrl(d)" target="_blank" rel="noopener">打开</a>
              <button v-if="d.status === 'running' || d.status === 'paused' || d.status === 'queued'" type="button" class="music-btn small" :disabled="downloadBusyId === d.id" @click="onDownloadAction(d, 'cancel')">取消</button>
              <button type="button" class="music-btn small danger" @click="onDeleteDownload(d)">删除</button>
            </div>
          </div>
        </div>

        <div v-show="settingsPane === 'diag'" class="card-panel">
          <div class="music-section-head">
            <div>
              <div class="music-title-row">
                <div class="music-section-title">音乐诊断</div>
                <button type="button" class="music-guide-link" @click="openMusicGuide('七、来源与设置-诊断', '《音乐诊断》说明')">看《诊断》说明</button>
              </div>
            </div>
            <div class="music-section-actions">
              <button type="button" class="music-btn small" @click="copyDiagnostics()">复制诊断</button>
              <button type="button" class="music-btn small" @click="loadDiagnostics(); loadLx()">刷新</button>
            </div>
          </div>
          <div class="music-diag-grid">
            <div class="music-diag-cell">
              <span>Node 运行时</span>
              <b :class="{ 'music-diag-bad': !runtime?.nodeRuntime }">{{ runtime?.nodeRuntime ? '已就绪' : '未就绪' }}</b>
            </div>
            <div class="music-diag-cell">
              <span>洛雪源</span>
              <b>{{ diagLxEnabled }} / {{ lxSources.length }} 启用</b>
            </div>
            <div class="music-diag-cell">
              <span>可用平台</span>
              <b>{{ diagPlatforms.join(' / ') || '无' }}</b>
            </div>
          </div>
          <div v-if="diagMetrics['music.search.total'] || diagMetrics['music.resolve.total'] || diagMetrics['ktv.enqueue.total'] || diagMetrics['ktv.danmaku.total'] || diagMetrics['speaker.voice.total']" class="music-diag-metrics">
            <span>搜索 <b>{{ diagMetrics['music.search.ok'] || 0 }}/{{ diagMetrics['music.search.total'] || 0 }}</b></span>
            <span>解析 <b>{{ diagMetrics['music.resolve.ok'] || 0 }}/{{ diagMetrics['music.resolve.total'] || 0 }}</b></span>
            <span>KTV 点歌 <b>{{ diagMetrics['ktv.enqueue.ok'] || 0 }}/{{ diagMetrics['ktv.enqueue.total'] || 0 }}</b></span>
            <span v-if="diagMetrics['ktv.danmaku.total']">弹幕 <b>{{ diagMetrics['ktv.danmaku.ok'] || 0 }}/{{ diagMetrics['ktv.danmaku.total'] || 0 }}</b></span>
            <span v-if="diagMetrics['speaker.voice.total']">语音指令 <b>{{ diagMetrics['speaker.voice.ok'] || 0 }}/{{ diagMetrics['speaker.voice.total'] || 0 }}</b></span>
          </div>
          <div class="music-library-health">
            <div class="music-title-row">
              <div class="music-source-name">曲库整理</div>
              <button type="button" class="music-guide-link" @click="openMusicGuide('一、本地曲库', '《曲库整理》说明')">看《曲库整理》说明</button>
            </div>
            <p class="music-note music-card-hint">检查本地曲库的缺失文件与重复曲目（同歌手+歌名），一键清理；歌单引用会保留。</p>
            <div class="music-section-actions">
              <button type="button" class="music-btn small accent" :disabled="healthBusy" @click="onCheckLibrary()">{{ healthBusy ? '检查中…' : '检查曲库' }}</button>
              <button type="button" class="music-btn small" :disabled="healthBusy || !libraryHealth" @click="onCleanupLibrary('remove_missing')">清理缺失 {{ libraryHealth?.missing.length || 0 }}</button>
              <button type="button" class="music-btn small" :disabled="healthBusy || !libraryHealth" @click="onCleanupLibrary('remove_duplicates')">清理重复 {{ (libraryHealth?.duplicates || []).reduce((n, g) => n + Math.max(0, g.items.length - 1), 0) }}</button>
            </div>
            <div v-if="libraryHealth" class="music-note">
              共 {{ libraryHealth.trackCount }} 首 · 缺失 {{ libraryHealth.missing.length }} 首 · 重复 {{ libraryHealth.duplicates.length }} 组
            </div>
          </div>
          <div v-if="diagRecentLogs.length" class="music-diag-logs">
            <div v-for="(l, i) in diagRecentLogs" :key="i" class="music-diag-line" :class="{ 'music-err': l.level === 'error' }">
              [{{ l.level }}] {{ l.text }}
            </div>
          </div>
          <div class="music-section-actions music-diag-toggle">
            <button type="button" class="music-btn small" @click="showRawDiag = !showRawDiag">
              {{ showRawDiag ? '收起原始 JSON' : '查看原始 JSON' }}
            </button>
          </div>
          <pre v-if="showRawDiag" class="music-diag">{{ diag ? JSON.stringify(diag, null, 2) : '加载中…' }}</pre>
        </div>
      </div>

      <!-- 音响与输出 -->
      <div v-show="settingsPane === 'speaker'" class="music-two-col single">
        <div class="card-panel music-speaker-card">
          <div class="music-section-head">
            <div>
              <div class="music-title-row">
                <div class="music-section-title">DLNA / UPnP 音响</div>
                <button type="button" class="music-guide-link" @click="openMusicGuide('六、音响与输出', '《音响输出》说明')">看《音响输出》说明</button>
              </div>
              <p class="music-note music-card-hint">
                同一 Wi-Fi 下自动发现支持 DLNA/UPnP 的电视、功放、回音壁和网络音响；免登录，直接由本机推送音频流。设备需与本机处于同一局域网；FLAC 等格式能否解码取决于音响自身能力。
              </p>
            </div>
            <span class="music-count-pill">{{ dlnaDevices.length }} 台</span>
          </div>
          <div class="music-section-actions">
            <button type="button" class="music-btn accent" :disabled="speakerScanning" @click="loadSpeakerDevices()">
              {{ speakerScanning ? '扫描中…' : '扫描 DLNA 音响' }}
            </button>
            <span v-if="musicPlayer.output?.provider === 'dlna'" class="music-badge ok">当前输出：{{ musicPlayer.output.name }}</span>
          </div>
          <div v-if="speakerScanning && !dlnaDevices.length" class="music-loading">正在搜索同一 Wi-Fi 下的 DLNA 音响…</div>
          <div v-else-if="!dlnaDevices.length" class="music-empty-inline">未发现 DLNA 音响。确认音响已通电并连到同一 Wi-Fi 后点「扫描」。</div>
          <div v-else class="music-source-list">
            <div v-for="d in dlnaDevices" :key="'dlna-' + d.id" class="music-source-item">
              <div class="grow">
                <div class="music-source-name">{{ d.name }}</div>
                <div class="music-source-path">DLNA · {{ d.host }}<template v-if="d.canVolume"> · 支持音量控制</template></div>
              </div>
              <button type="button" class="music-btn small" :class="{ accent: !isCurrentSpeaker(d) }" :disabled="isCurrentSpeaker(d)" @click="chooseSpeaker(d)">
                {{ isCurrentSpeaker(d) ? '当前输出' : '设为输出' }}
              </button>
            </div>
          </div>
          <div v-for="(err, i) in speakerErrors.filter((e) => !e.includes('小爱'))" :key="i" class="music-err">{{ err }}</div>

          <div class="speaker-config-box">
            <div class="music-section-title">网络与输出兼容</div>
            <p class="music-note music-card-hint">
              本机局域网地址：<b>{{ speakerConfig.effectiveIp || '未识别' }}</b>
              <template v-if="speakerConfig.configuredIp">（手动固定）</template>
              <template v-else>（自动选择）</template>
              <template v-if="speakerConfig.ips?.length"> · 候选：{{ speakerConfig.ips.join('、') }}</template>
            </p>
            <div class="music-section-actions">
              <input v-model="lanIpDraft" class="music-input" placeholder="留空自动选择，或填写音箱可访问的本机 IP" />
              <button type="button" class="music-btn small" :disabled="lanIpBusy" @click="saveLanIp()">{{ lanIpBusy ? '保存中…' : '保存地址' }}</button>
            </div>
            <div class="music-section-actions speaker-audio-mode-row">
              <span class="music-note">本地曲目输出格式</span>
              <PillSelect :model-value="speakerConfig.audioMode || 'auto'" :options="speakerAudioOptions" aria-label="音响音频格式" @update:model-value="onSpeakerAudioModeChange" />
              <span v-if="speakerConfig.audioMode === 'mp3' && !speakerConfig.ffmpegAvailable" class="music-err">当前后端没有 ffmpeg，转码会失败</span>
            </div>
            <p class="music-note music-card-hint">多网卡 / 容器 / 端口转发时音箱可能访问不到自动选出的地址，可手动固定；部分小爱或老 DLNA 音响不能解码 FLAC/WAV/APE，可切到「兼容转码 MP3」（仅本地曲目）。</p>
          </div>
        </div>

        <div class="card-panel music-speaker-card">
          <div class="music-section-head">
            <div>
              <div class="music-title-row">
                <div class="music-section-title">小爱音箱（米家扫码）</div>
                <button type="button" class="music-guide-link" @click="openMusicGuide('六、音响与输出', '《小爱音箱》说明')">看《小爱音箱》说明</button>
              </div>
              <p class="music-note music-card-hint">
                用米家 App 扫码连接账号后，可把当前歌曲推送到小爱音箱并控制暂停/继续/音量。账号凭据仅保存在本机数据目录；云端接口变化时可能失效。
              </p>
            </div>
            <span class="music-count-pill">{{ xiaomiStatus.loggedIn ? `已连接${xiaomiStatus.account?.userIdTail ? ' · ' + xiaomiStatus.account.userIdTail : ''}` : '未连接' }}</span>
          </div>
          <template v-if="!xiaomiStatus.loggedIn">
            <div class="music-section-actions">
              <button type="button" class="music-btn accent" :disabled="xiaomiBusy" @click="startXiaomiLogin()">
                {{ xiaomiBusy ? '获取中…' : xiaomiQrSvg ? '刷新二维码' : '获取米家登录二维码' }}
              </button>
            </div>
            <div v-if="xiaomiQrSvg" class="speaker-qr-box">
              <div class="speaker-qr" v-html="xiaomiQrSvg" />
              <p class="music-note">{{ xiaomiStatus.login?.msg || '请使用米家 App 扫描二维码并确认登录' }}</p>
            </div>
            <p v-else-if="xiaomiStatus.login?.msg" class="music-note">{{ xiaomiStatus.login.msg }}</p>
            <p v-else class="music-note music-card-hint">不连接小爱不影响本机与 DLNA 音响的使用。</p>
          </template>
          <template v-else>
            <div class="music-section-actions">
              <button type="button" class="music-btn small accent" :disabled="speakerScanning" @click="loadSpeakerDevices()">
                {{ speakerScanning ? '刷新中…' : '刷新设备' }}
              </button>
              <button type="button" class="music-btn small danger" :disabled="xiaomiBusy" @click="doLogoutXiaomi()">退出登录</button>
            </div>
            <div v-if="!xiaomiDevices.length" class="music-empty-inline">未发现在线小爱音箱；确认设备已联网后点「刷新设备」。</div>
            <div v-else class="music-source-list">
              <div v-for="d in xiaomiDevices" :key="'xiaomi-' + d.id" class="music-source-item">
                <div class="grow">
                  <div class="music-source-name">{{ d.name }}</div>
                  <div class="music-source-path">小爱音箱 · {{ d.hardware || d.model || 'MiNA' }}</div>
                </div>
                <button type="button" class="music-btn small" :class="{ accent: !isCurrentSpeaker(d) }" :disabled="isCurrentSpeaker(d)" @click="chooseSpeaker(d)">
                  {{ isCurrentSpeaker(d) ? '当前输出' : '设为输出' }}
                </button>
              </div>
            </div>

            <div class="speaker-voice-box">
              <div class="music-section-head">
                <div>
                  <div class="music-title-row">
                    <div class="music-section-title">小爱语音指令</div>
                    <button type="button" class="music-guide-link" @click="openMusicGuide('六、音响与输出', '《小爱语音》说明')">看《小爱语音》说明</button>
                  </div>
                  <p class="music-note music-card-hint">
                    开启后对小爱说「播放晴天」「下一首」「换一首」「停止播放」「猫窝在播放什么」，会打断小爱自带回答，改用猫窝曲库/在线搜索并推送到正在对话的这台小爱；暂停/继续由小爱原生处理并同步回猫窝。
                  </p>
                </div>
                <span class="music-count-pill">{{ speakerVoiceUi.enabled ? (speakerVoiceUi.running ? '监听中' : '已开启') : '已关闭' }}</span>
              </div>
              <div class="music-section-actions">
                <button type="button" class="music-btn small" :class="{ accent: !speakerVoiceUi.enabled }" :disabled="voiceBusy" @click="toggleVoiceBridge()">
                  {{ voiceBusy ? '切换中…' : speakerVoiceUi.enabled ? '关闭语音接管' : '开启语音接管' }}
                </button>
                <button type="button" class="music-btn small" @click="refreshSpeakerVoiceBridgeStatus()">刷新状态</button>
              </div>
              <p class="music-note">
                最近指令：
                <template v-if="speakerVoiceUi.lastCommand">
                  “{{ speakerVoiceUi.lastCommand.rawQuery || speakerVoiceUi.lastCommand.query }}” → {{ speakerVoiceUi.lastCommand.result || '等待前端执行' }}
                </template>
                <template v-else>暂无</template>
                <template v-if="!speakerVoiceUi.frontendActive">（等待 App 前端心跳）</template>
              </p>
              <div class="speaker-voice-log">
                <div class="speaker-voice-log-head">
                  <span class="music-note">语音记录（最近 {{ speakerVoiceUi.history.length }} 条，仅保存在本机；包含收到的口令、执行结果和猫窝的语音回复）</span>
                  <div class="speaker-voice-log-actions">
                    <button
                      type="button"
                      class="music-btn small"
                      :disabled="!speakerVoiceUi.history.length"
                      @click="copySpeakerVoiceHistory()"
                    >复制记录</button>
                    <button
                      type="button"
                      class="music-btn small"
                      :disabled="!speakerVoiceUi.history.length"
                      @click="clearVoiceHistory()"
                    >清空</button>
                  </div>
                </div>
                <div v-if="!speakerVoiceRecent.length" class="speaker-voice-log-empty music-note">
                  暂无记录：开启语音接管后，对小爱说的口令和猫窝的回复会显示在这里，方便排查。
                </div>
                <div v-else class="speaker-voice-log-list">
                  <div
                    v-for="(h, i) in speakerVoiceRecent"
                    :key="i"
                    class="speaker-voice-log-row"
                    :class="{
                      'is-reply': h.kind === 'reply',
                      'is-fail': h.kind === 'reply' ? h.ok === false : (h.status === 'fail' || h.status === 'expired'),
                      'is-muted': h.status === 'ignored',
                    }"
                  >
                    <span class="speaker-voice-log-time">{{ formatVoiceLogTime(h.at) }}</span>
                    <span class="speaker-voice-log-tag">{{ h.kind === 'reply' ? '回复' : '口令' }}</span>
                    <span class="speaker-voice-log-text">{{ speakerHistoryLine(h) }}</span>
                  </div>
                </div>
              </div>
              <div v-if="speakerVoiceUi.lastError" class="music-err">{{ speakerVoiceUi.lastError }}</div>
            </div>
          </template>
          <div v-for="(err, i) in speakerErrors.filter((e) => e.includes('小爱'))" :key="'xe-' + i" class="music-err">{{ err }}</div>
        </div>
      </div>
    </section>

    <!-- 同步我的平台歌单 -->
    <Teleport to="body">
      <div v-if="accountModalOpen" class="music-modal-mask" data-tv-scope data-tv-keep-open @click.self="closeAccountSync()">
        <div class="music-modal music-account-modal" role="dialog" aria-modal="true" aria-label="同步我的平台歌单">
          <div class="music-modal-head">
            <div class="music-section-title">同步我的平台歌单</div>
            <button type="button" class="music-icon-btn" data-tv-first aria-label="关闭" @click="closeAccountSync()">✕</button>
          </div>
          <div class="music-account-tabs">
            <div class="music-mode-tabs" role="tablist" aria-label="平台账号">
              <button type="button" class="music-mode-tab" :class="{ on: accountPlatform === 'wy' }" @click="switchAccountPlatform('wy')">网易云音乐</button>
              <button type="button" class="music-mode-tab" :class="{ on: accountPlatform === 'tx' }" @click="switchAccountPlatform('tx')">QQ 音乐</button>
            </div>
            <span class="music-account-state-pill" :class="{ on: accounts[accountPlatform].connected }">{{ accounts[accountPlatform].connected ? '已连接' : '未连接' }}</span>
          </div>
          <p class="music-note music-account-hint">
            连接你自己的平台账号后，读取「我喜欢的音乐 / 创建的歌单 / 收藏的歌单」，勾选后一键迁移到猫窝歌单；再次同步会覆盖更新同一个歌单，不会重复创建。凭据只保存在本机数据目录。
          </p>
          <div v-if="accountError" class="music-err music-account-err">{{ accountError }}</div>

          <template v-if="!accounts[accountPlatform].connected">
            <div class="music-account-login">
              <div class="music-account-qr-row">
                <div v-if="accountQrImage" class="music-account-qr"><img :src="accountQrImage" alt="QQ 登录二维码" /></div>
                <div v-else-if="accountQrSvg" class="music-account-qr" v-html="accountQrSvg" />
                <div class="music-account-qr-copy">
                  <div class="music-account-title">扫码登录 {{ accountPlatform === 'wy' ? '网易云音乐' : 'QQ 音乐' }}</div>
                  <p v-if="accountPlatform === 'wy'" class="music-note">打开网易云音乐 App → 右上角扫码 → 在手机上确认登录；二维码过期后点「刷新二维码」。</p>
                  <p v-else class="music-note">此二维码仅支持用<b>手机 QQ</b> 扫一扫并确认授权（QQ 音乐 App 无法扫此码）；打开手机 QQ → 扫一扫 → 在手机上确认授权登录 QQ 音乐，二维码过期后点「刷新二维码」。</p>
                  <p v-if="accountQrMsg" class="music-account-qr-status" :class="accountQrStatus">{{ accountQrMsg }}</p>
                  <button type="button" class="music-btn accent" :disabled="accountBusy" @click="startAccountQr()">
                    {{ accountBusy ? '获取中…' : (accountQrSvg || accountQrImage) ? '刷新二维码' : (accountPlatform === 'wy' ? '获取登录二维码' : '获取 QQ 登录二维码') }}
                  </button>
                </div>
              </div>
              <div class="music-account-divider"><span>或者粘贴 Cookie</span></div>
            </div>
            <div class="music-account-cookie">
              <div class="music-account-title">{{ accountPlatform === 'wy' ? '粘贴网易云 Cookie' : '粘贴 QQ 音乐 Cookie' }}</div>
              <p class="music-note">
                <template v-if="accountPlatform === 'wy'">电脑浏览器登录 music.163.com 后，从开发者工具复制包含 <b>MUSIC_U</b> 的 Cookie。</template>
                <template v-else>电脑浏览器登录 y.qq.com 后，复制完整 Cookie（需要包含 <b>uin</b> 以及 <b>qm_keyst</b> / <b>qqmusic_key</b>）。</template>
              </p>
              <textarea v-model="accountCookieInput" class="music-textarea" rows="2" :placeholder="accountPlatform === 'wy' ? 'Cookie: MUSIC_U=…; __csrf=…' : 'Cookie: uin=…; qm_keyst=…'" />
              <div class="music-section-actions music-account-cookie-actions">
                <button type="button" class="music-btn accent" :disabled="accountBusy || !accountCookieInput.trim()" @click="bindAccountCookie()">
                  {{ accountBusy ? '校验中…' : '连接账号' }}
                </button>
              </div>
            </div>
          </template>

          <template v-else>
            <div class="music-account-current">
              <div class="music-account-avatar">
                <img v-if="accounts[accountPlatform].avatarUrl" :src="accounts[accountPlatform].avatarUrl" alt="" @error="hideBrokenImage" />
                <span v-else>♪</span>
              </div>
              <div class="grow music-account-current-text">
                <div class="music-account-name">{{ accounts[accountPlatform].nickname || accountLabel(accountPlatform) }}</div>
                <div class="music-note">UID {{ accounts[accountPlatform].uid }} · 凭据只保存在本机</div>
              </div>
              <button type="button" class="music-btn small" :disabled="accountPlaylistsLoading || !!accountSyncing" @click="loadAccountPlaylists()">
                {{ accountPlaylistsLoading ? '读取中…' : '刷新歌单' }}
              </button>
              <button type="button" class="music-btn small danger" :disabled="accountBusy || !!accountSyncing" @click="logoutAccount(accountPlatform)">退出登录</button>
            </div>
            <div class="music-account-toolbar">
              <span class="music-note">共 {{ accountPlaylists.length }} 个歌单，已选 {{ accountSelected.length }} 个</span>
              <button type="button" class="music-btn small" :disabled="!accountPlaylists.length || accountPlaylistsLoading" @click="selectAllAccountPlaylists()">
                {{ accountPlaylists.length && accountSelected.length === accountPlaylists.length ? '取消全选' : '全选' }}
              </button>
            </div>
            <div v-if="accountPlaylistsLoading" class="music-loading">正在读取我的歌单…</div>
            <div v-else-if="!accountPlaylists.length" class="music-empty-inline">这个账号下没有读取到歌单</div>
            <div v-else class="music-account-playlists">
              <button
                v-for="p in accountPlaylists"
                :key="p.id"
                type="button"
                class="music-account-pl"
                :class="{ on: accountSelected.includes(p.id) }"
                @click="toggleAccountSelect(p.id)"
              >
                <span class="music-account-check" aria-hidden="true">{{ accountSelected.includes(p.id) ? '✓' : '' }}</span>
                <span class="music-account-pl-cover">
                  <img v-if="p.coverUrl" :src="p.coverUrl" alt="" @error="hideBrokenImage" />
                  <span v-else>♪</span>
                </span>
                <span class="music-account-pl-main">
                  <span class="music-account-pl-name">{{ p.name }}</span>
                  <span class="music-account-pl-sub">{{ p.trackCount || 0 }} 首<template v-if="p.liked"> · 我喜欢的音乐</template><template v-else-if="p.collected"> · 收藏</template><template v-else> · 创建</template></span>
                </span>
                <span v-if="p.synced" class="music-badge ok">已同步</span>
              </button>
            </div>
            <div class="music-account-footer">
              <button type="button" class="music-btn accent" :disabled="!accountSelected.length || !!accountSyncing" @click="syncSelectedAccountPlaylists()">
                {{ accountSyncing || `同步选中歌单（${accountSelected.length}）` }}
              </button>
              <span class="music-note">单歌单最多同步前 1000 首；重复同步会更新已有歌单。</span>
            </div>
          </template>
        </div>
      </div>
    </Teleport>

    <!-- 导入外部歌单 -->
    <Teleport to="body">
      <div v-if="importOpen" class="music-modal-mask" data-tv-scope data-tv-keep-open @click.self="importOpen = false">
        <div class="music-modal music-import-modal" role="dialog" aria-modal="true" aria-label="导入外部歌单">
          <div class="music-modal-head">
            <div class="music-section-title">导入外部歌单</div>
            <button type="button" class="music-icon-btn" data-tv-first aria-label="关闭" @click="importOpen = false">✕</button>
          </div>
          <p class="music-note music-import-hint">
            粘贴 <b>QQ 音乐</b> 或 <b>网易云音乐</b> 的公开歌单分享链接即可导入为本地歌单：不需要登录，也不保存 Cookie；导入后歌曲沿用现有的内置源 / 洛雪源解析播放。
          </p>
          <div class="music-import-platforms music-mode-tabs" role="tablist" aria-label="歌单平台">
            <button type="button" class="music-mode-tab" :class="{ on: importPlatform === 'auto' }" @click="importPlatform = 'auto'">自动识别</button>
            <button type="button" class="music-mode-tab" :class="{ on: importPlatform === 'wy' }" @click="importPlatform = 'wy'">网易云音乐</button>
            <button type="button" class="music-mode-tab" :class="{ on: importPlatform === 'tx' }" @click="importPlatform = 'tx'">QQ 音乐</button>
          </div>
          <input
            v-model="importUrl"
            class="music-input music-import-input"
            placeholder="粘贴歌单链接，例如 https://music.163.com/playlist?id=… 或 https://y.qq.com/n/ryqq/playlist/…"
            @keydown.enter="submitImportPlaylist()"
          />
          <div class="music-import-examples">
            <span class="music-note">分享文案里带链接也可以直接粘贴，会自动提取链接；超长歌单截取前 1000 首。</span>
          </div>
          <div v-if="importError" class="music-err">{{ importError }}</div>
          <div class="music-section-actions music-import-actions">
            <button type="button" class="music-btn accent" :disabled="importBusy || !importUrl.trim()" @click="submitImportPlaylist()">
              {{ importBusy ? '正在读取歌单…' : '导入歌单' }}
            </button>
            <button type="button" class="music-btn" :disabled="importBusy" @click="importOpen = false">取消</button>
          </div>
        </div>
      </div>
    </Teleport>

    <!-- 加入歌单弹框 -->
    <Teleport to="body">
      <div v-if="playlistTarget || playlistTargets.length" class="music-modal-mask" data-tv-scope data-tv-keep-open @click.self="playlistTarget = null; playlistTargets = []">
        <div class="music-modal" role="dialog" aria-modal="true" aria-label="加入歌单">
          <div class="music-modal-head">
            <div class="music-section-title">{{ playlistTargets.length ? `批量加入歌单（${playlistTargets.length} 首）` : '加入歌单' }}</div>
            <button type="button" class="music-icon-btn" data-tv-first aria-label="关闭" @click="playlistTarget = null; playlistTargets = []">✕</button>
          </div>
          <div v-if="playlistTarget" class="music-note">歌曲：{{ playlistTarget.title }} — {{ (playlistTarget.artists || []).join(' / ') }}</div>
          <div v-else class="music-note">已选 {{ playlistTargets.length }} 首，选择要加入的歌单：</div>
          <div v-if="!playlists.length" class="music-empty-inline">先新建一个歌单</div>
          <div v-for="p in playlists" :key="p.id" class="music-source-item">
            <div class="grow">
              <div class="music-source-name">{{ p.name }}</div>
              <div class="music-source-path">{{ p.trackIds?.length || 0 }} 首</div>
            </div>
            <button type="button" class="music-btn small accent" :disabled="addToPlaylistBusy" @click="addTargetToPlaylist(p.id)">加入</button>
          </div>
          <div class="music-pl-create" style="margin-top: 0.75rem">
            <input v-model="newPlaylistName" class="music-input" placeholder="新歌单名称" @keydown.enter="onCreatePlaylist()" />
            <button type="button" class="music-btn small accent" @click="onCreatePlaylist()">新建并保留弹框</button>
          </div>
        </div>
      </div>
    </Teleport>

    <!-- Now Playing 全屏浮层 -->
    <Teleport to="body">
      <div v-if="nowOpen && musicPlayer.current" class="now-mask" role="dialog" aria-modal="true" aria-label="正在播放" data-tv-scope data-tv-keep-open @click.self="onNowMaskClick">
        <div class="now-panel">
          <div v-if="musicPlayer.current.coverUrl" class="now-backdrop" :style="{ backgroundImage: `url(${musicPlayer.current.coverUrl})` }" aria-hidden="true"></div>
          <div class="now-head">
            <div class="now-head-title">正在播放</div>
            <button type="button" class="music-btn now-close" data-tv-first @click="closeNow">收起</button>
          </div>
          <div class="now-body">
            <div class="now-left">
              <div class="now-cover" :class="{ playing: musicPlayer.playing }">
                <img v-if="musicPlayer.current.coverUrl" :src="musicPlayer.current.coverUrl" alt="" />
                <span v-else class="now-cover-icon">♪</span>
              </div>
              <div class="now-meta">
                <div class="now-title">{{ musicPlayer.current.title }}</div>
                <div class="now-artist">{{ (musicPlayer.current.artists || []).join(' / ') || '未知歌手' }}</div>
                <div class="now-source">{{ viaText }}{{ musicPlayer.current.ext ? ` · ${musicPlayer.current.ext.toUpperCase()}` : '' }}</div>
              </div>
            </div>
            <div class="now-right">
              <div class="now-tabs" role="tablist" aria-label="播放台面板">
                <button type="button" class="now-tab" :class="{ on: nowTab === 'lyrics' }" role="tab" :aria-selected="nowTab === 'lyrics'" @click="selectNowTab('lyrics')">歌词</button>
                <button type="button" class="now-tab" :class="{ on: nowTab === 'queue' }" role="tab" :aria-selected="nowTab === 'queue'" @click="selectNowTab('queue')">
                  播放队列<em>{{ musicPlayer.queue.length }}</em>
                </button>
                <button type="button" class="now-tab" :class="{ on: nowTab === 'comments' }" role="tab" :aria-selected="nowTab === 'comments'" @click="selectNowTab('comments')">评论</button>
                <span class="grow" />
                <div v-if="nowTab === 'lyrics'" class="now-lyrics-tools">
                  <button type="button" class="music-btn small" title="歌词提前 0.5 秒" @click="shiftNowLyricOffset(-500)">词 -0.5</button>
                  <span class="now-lyric-offset">{{ nowLyricOffsetMs > 0 ? '+' : '' }}{{ (nowLyricOffsetMs / 1000).toFixed(1) }}s</span>
                  <button type="button" class="music-btn small" title="歌词延后 0.5 秒" @click="shiftNowLyricOffset(500)">词 +0.5</button>
                  <button type="button" class="music-btn small" @click="reloadNowLyrics()">{{ lyricRetrying ? '获取中…' : '重试' }}</button>
                  <button type="button" class="music-btn small" :disabled="!nowLyric.lines.length" @click="nowLyricFull = true">全屏</button>
                  <button type="button" class="music-btn small" @click="openLyricEditor()">编辑</button>
                </div>
              </div>
              <div v-show="nowTab === 'lyrics'" class="now-lyrics">
                <div v-if="lyricEditing" class="now-lyric-editor">
                  <textarea v-model="lyricDraft" class="music-textarea" rows="6" placeholder="粘贴 LRC 歌词，例如：[00:12.00]歌词内容" />
                  <div class="music-section-actions">
                    <button type="button" class="music-btn small accent" :disabled="lyricSaving" @click="onSaveLyric()">{{ lyricSaving ? '保存中…' : '保存歌词' }}</button>
                    <button type="button" class="music-btn small" @click="lyricEditing = false">取消</button>
                  </div>
                </div>
                <template v-else>
                  <div v-if="musicPlayer.lyricLoading && !nowLyric.lines.length" class="music-empty-inline">正在获取歌词与封面…</div>
                  <div v-else-if="!nowLyric.lines.length" class="music-empty-inline">
                    {{ musicPlayer.current.online ? '在线曲目暂无歌词（可点「重试」或「编辑」粘贴歌词）' : '暂无歌词，可点「编辑」粘贴歌词或放同名 .lrc 后重新扫描' }}
                  </div>
                  <div
                    v-for="ln in nowLyricWindow"
                    :key="ln.timeMs + ln.text"
                    class="now-lyric-line"
                    :class="{ active: ln.timeMs === nowLyric.lines[nowActiveLine]?.timeMs }"
                    role="button"
                    tabindex="0"
                    title="点击跳到此句"
                    @click="seekToLyric(ln.timeMs)"
                    @keydown.enter="seekToLyric(ln.timeMs)"
                  >
                    <template v-if="ln.timeMs === nowLyric.lines[nowActiveLine]?.timeMs && ln.words?.length">
                      <span v-for="(w, wi) in ln.words" :key="wi" :class="{ 'word-on': wi <= nowActiveWordIndex }">{{ w.text }}</span>
                    </template>
                    <template v-else>{{ ln.text }}</template>
                    <span v-if="ln.translation" class="now-lyric-translation">{{ ln.translation }}</span>
                  </div>
                </template>
              </div>
              <div v-show="nowTab === 'comments'" class="now-comments">
                <div v-if="!musicPlayer.current.platform || !musicPlayer.current.remoteId" class="music-empty-inline">本地曲目暂无在线评论；在线歌曲会显示网易云 / QQ 音乐热评。</div>
                <template v-else>
                  <div class="now-queue-head">
                    <span class="music-note">歌曲热评（来源评论接口）</span>
                    <button type="button" class="music-btn small" :disabled="nowCommentsLoading" @click="loadNowComments(true)">{{ nowCommentsLoading ? '加载中…' : '刷新' }}</button>
                  </div>
                  <div v-if="nowCommentsLoading && !nowComments.length" class="music-loading">正在加载热评…</div>
                  <div v-else-if="!nowComments.length" class="music-empty-inline">{{ nowCommentsError || '暂无热评' }}</div>
                  <div v-for="(c, ci) in nowComments" :key="ci" class="now-comment-item">
                    <div class="now-comment-head">
                      <b>{{ c.author || '匿名用户' }}</b>
                      <span v-if="c.liked">♥ {{ c.liked }}</span>
                    </div>
                    <div class="now-comment-text">{{ c.content }}</div>
                  </div>
                </template>
              </div>
              <div v-show="nowTab === 'queue'" class="now-queue">
                <div class="now-queue-head">
                  <span class="music-note">{{ musicPlayer.queue.length ? `共 ${musicPlayer.queue.length} 首，当前第 ${musicPlayer.index + 1} 首` : '' }}</span>
                  <button type="button" class="music-btn small" :disabled="!musicPlayer.queue.length" @click="playQueueItem(0)">从头播放</button>
                </div>
                <div v-if="!musicPlayer.queue.length" class="music-empty-inline">队列为空</div>
                <div v-else class="now-queue-list">
                  <div v-for="(q, qi) in musicPlayer.queue" :key="q.id + '-' + qi" class="music-row now-queue-row" :class="{ playing: qi === musicPlayer.index }" draggable="true" @dragstart="queueDragFrom = qi" @dragover.prevent @drop="onQueueDrop(qi)" @dblclick="onQueueRowDblclick($event, qi)">
                    <button type="button" class="music-row-play" @click="playQueueItem(qi)">▶</button>
                    <div class="music-row-main">
                      <div class="music-row-title">{{ q.title }}</div>
                      <div class="music-row-sub">{{ (q.artists || []).join(' / ') }}</div>
                    </div>
                    <button type="button" class="music-icon-btn" title="上移" :disabled="qi === 0" @click="moveQueueBy(qi, -1)">↑</button>
                    <button type="button" class="music-icon-btn" title="下移" :disabled="qi === musicPlayer.queue.length - 1" @click="moveQueueBy(qi, 1)">↓</button>
                    <button type="button" class="music-icon-btn" title="移出队列" @click="removeQueueItem(qi)">✕</button>
                  </div>
                </div>
              </div>
            </div>
          </div>
          <div class="now-dock">
            <div class="now-progress-row">
              <span>{{ formatTime(musicPlayer.positionMs) }}</span>
              <div class="now-progress">
                <i :style="{ width: nowProgressPct + '%' }" />
                <input
                  type="range"
                  min="0"
                  :max="Math.max(1000, musicPlayer.durationMs || 1000)"
                  :value="musicPlayer.positionMs"
                  aria-label="播放进度"
                  @change="onSeekInput"
                />
              </div>
              <span>{{ formatTime(musicPlayer.durationMs) }}</span>
            </div>
            <div v-if="musicPlayer.error" class="music-err">{{ musicPlayer.error }}</div>
            <div class="now-controls">
              <div class="now-controls-side">
                <button type="button" class="music-btn ghost" :class="{ on: musicPlayer.shuffle }" title="随机播放" @click="toggleShuffle()">随机</button>
                <button type="button" class="music-btn ghost" title="切换播放模式" @click="toggleRepeatMode()">{{ repeatLabel() }}</button>
              </div>
              <div class="now-transport">
                <button type="button" class="now-transport-btn" aria-label="上一首" title="上一首" @click="prevTrack()">
                  <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6h2.2v12H6zm3.4 6L18 6v12z" /></svg>
                </button>
                <button type="button" class="now-transport-btn primary" :disabled="musicPlayer.loading" :aria-label="musicPlayer.loading ? '加载中' : musicPlayer.playing ? '暂停' : '播放'" :title="musicPlayer.loading ? '加载中' : musicPlayer.playing ? '暂停' : '播放'" @click="togglePlay()">
                  <span v-if="musicPlayer.loading" class="now-transport-loading">…</span>
                  <svg v-else-if="musicPlayer.playing" viewBox="0 0 24 24" aria-hidden="true"><path d="M7 5h3.6v14H7zm6.4 0H17v14h-3.6z" /></svg>
                  <svg v-else viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5v14l11-7z" /></svg>
                </button>
                <button type="button" class="now-transport-btn" aria-label="下一首" title="下一首" @click="nextTrack()">
                  <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15.8 6H18v12h-2.2zM6 6l8.6 6L6 18z" /></svg>
                </button>
              </div>
              <div class="now-controls-side end">
                <button type="button" class="music-btn ghost" :class="{ on: !!musicPlayer.sleepEndsAt }" title="睡眠定时（15/30/60 分钟循环）" @click="cycleSleepTimer()">{{ sleepLabel }}</button>
                <button type="button" class="music-btn ghost" title="播放速度" @click="cyclePlaybackRate()">{{ musicPlayer.playbackRate }}x</button>
                <button type="button" class="music-btn ghost" :class="{ on: isFav(musicPlayer.current.id) }" @click="toggleFav(musicPlayer.current)">
                  {{ isFav(musicPlayer.current.id) ? '★ 已收藏' : '☆ 收藏' }}
                </button>
                <button v-if="musicPlayer.current.online" type="button" class="music-btn ghost" @click="downloadCurrent()">下载</button>
              </div>
            </div>
            <div class="now-dock-bottom">
              <div class="now-output-status">
                <template v-if="musicPlayer.output">
                  <span class="now-output-dot" aria-hidden="true" />
                  <span>{{ speakerProviderLabel(musicPlayer.output) }} · {{ musicPlayer.output.name }} · {{ outputStateLabel }}</span>
                </template>
                <template v-else>
                  <span class="now-output-dot" aria-hidden="true" />
                  <span>本机播放</span>
                </template>
                <button type="button" class="music-btn small" @click="toggleOutputPanel()">更换输出</button>
                <button v-if="musicPlayer.output" type="button" class="music-btn small" @click="chooseSpeaker(null)">切回本机</button>
              </div>
              <div class="now-volume">
                <span>音量</span>
                <input type="range" min="0" max="100" :value="Math.round(musicPlayer.volume * 100)" aria-label="音量" @input="onVolumeInput" />
                <PillSelect
                  :model-value="nowQuality"
                  :options="qualityOptions"
                  aria-label="在线音质偏好"
                  @update:model-value="setQuality(String($event))"
                />
              </div>
            </div>
          </div>
        </div>
      </div>
    </Teleport>

    <!-- 播放输出选择 -->
    <Teleport to="body">
      <div v-if="outputOpen" class="music-modal-mask speaker-modal-mask" data-tv-scope data-tv-keep-open @click.self="outputOpen = false">
        <div class="music-modal speaker-modal" role="dialog" aria-modal="true" aria-label="播放输出">
          <div class="music-modal-head">
            <div class="music-section-title">播放输出</div>
            <button type="button" class="music-icon-btn" aria-label="关闭" @click="outputOpen = false">✕</button>
          </div>
          <button type="button" class="speaker-device-row" :class="{ on: !musicPlayer.output }" @click="chooseSpeaker(null)">
            <div class="grow">
              <div class="speaker-device-name">本机播放</div>
              <div class="speaker-device-meta">当前设备的扬声器 / 耳机</div>
            </div>
            <span class="speaker-device-pick">{{ !musicPlayer.output ? '当前' : '切换' }}</span>
          </button>
          <div class="speaker-modal-head">
            <span>发现音响</span>
            <button type="button" class="music-btn small" :disabled="speakerScanning" @click="loadSpeakerDevices()">
              {{ speakerScanning ? '扫描中…' : '刷新设备' }}
            </button>
          </div>
          <div v-if="speakerScanning && !speakerDevices.length" class="music-loading">正在搜索同一 Wi-Fi 下的 DLNA 音响…</div>
          <template v-else>
            <div v-for="(err, i) in speakerErrors" :key="i" class="music-err">{{ err }}</div>
            <div v-if="!speakerDevices.length" class="music-empty-inline">
              还没发现音响。确认 DLNA 音响与本机在同一局域网；小爱音箱需先到「来源与设置 → 音响与输出」扫码连接米家账号。
            </div>
            <button
              v-for="d in speakerDevices"
              :key="'pick-' + d.provider + '-' + d.id"
              type="button"
              class="speaker-device-row"
              :class="{ on: isCurrentSpeaker(d) }"
              @click="chooseSpeaker(d)"
            >
              <div class="grow">
                <div class="speaker-device-name">{{ d.name }}</div>
                <div class="speaker-device-meta">
                  {{ d.provider === 'xiaomi' ? `小爱音箱 · ${d.hardware || d.model || 'MiNA'}` : (d.plugin ? `${d.providerName || '插件音响'} · 外置插件` : `DLNA · ${d.host || ''}`) }}
                </div>
              </div>
              <span class="speaker-device-pick">{{ isCurrentSpeaker(d) ? '当前' : '连接' }}</span>
            </button>
          </template>
        </div>
      </div>
    </Teleport>

    <!-- 全屏滚动歌词 -->
    <Teleport to="body">
      <div v-if="nowLyricFull" class="lyric-full-mask" data-tv-scope data-tv-keep-open @click.self="nowLyricFull = false">
        <div class="lyric-full-panel" role="dialog" aria-modal="true" aria-label="全屏歌词">
          <div class="music-modal-head">
            <div>
              <div class="music-section-title">{{ musicPlayer.current?.title || '歌词' }}</div>
              <div class="music-note">{{ (musicPlayer.current?.artists || []).join(' / ') }} · 点击任意歌词跳转</div>
            </div>
            <button type="button" class="music-btn small" @click="nowLyricFull = false">收起</button>
          </div>
          <div class="lyric-full-lines">
            <button
              v-for="(ln, li) in nowLyric.lines"
              :key="li + '-' + ln.timeMs"
              type="button"
              class="lyric-full-line"
              :class="{ active: li === nowActiveLine, passed: li < nowActiveLine }"
              @click="seekToLyric(ln.timeMs)"
            >
              <span>{{ ln.text }}</span>
              <small v-if="ln.translation">{{ ln.translation }}</small>
            </button>
          </div>
        </div>
      </div>
    </Teleport>

    <!-- 添加音乐目录（复用影视片库） -->
    <Teleport to="body">
      <div v-if="sourceModalOpen" class="music-modal-mask" data-tv-scope data-tv-keep-open @click.self="closeSourceModal()">
        <div class="music-modal music-source-modal" role="dialog" aria-modal="true" aria-label="添加音乐目录">
          <div class="music-modal-head">
            <div class="music-section-title">添加音乐目录</div>
            <button type="button" class="music-icon-btn" data-tv-first aria-label="关闭" @click="closeSourceModal()">✕</button>
          </div>
          <p class="music-note">与影视片库共用同一套来源配置：本地目录 / WebDAV / SMB / Alist / 网盘；选择片库后再进入具体音乐文件夹。</p>
          <div class="music-section-actions music-source-top-actions">
            <button type="button" class="music-btn accent" @click="libAddDialogOpen = true">＋ 新建本地 / 网络片库</button>
            <button type="button" class="music-btn" @click="panLibDialogOpen = true">＋ 添加网盘片库</button>
          </div>
          <div v-if="!libraryLibs.length" class="music-empty-inline">还没有影视片库，先点上面「新建本地 / 网络片库」或「添加网盘片库」。</div>
          <div v-else class="music-source-lib-list">
            <button
              v-for="lib in libraryLibs"
              :key="lib.id"
              type="button"
              class="music-source-lib-item"
              :class="{ on: sourceLibId === lib.id }"
              @click="pickLibraryForSource(lib.id, '')"
            >
              <span class="grow">
                <b>{{ lib.name }}</b>
                <small>{{ libTypeLabel(lib.type) }} · {{ lib.base || lib.id }}</small>
              </span>
              <span class="music-badge">{{ sourceLibId === lib.id ? '已选择' : '选择' }}</span>
            </button>
          </div>
          <template v-if="sourceLibId">
            <div class="music-source-crumbs">
              <button type="button" class="music-link" @click="pickLibraryForSource(sourceLibId, '')">{{ sourceLibCurrent?.name || '片库' }}</button>
              <template v-for="(part, pi) in sourceCrumbParts()" :key="part + pi">
                <span>/</span>
                <button type="button" class="music-link" @click="sourceCrumbTo(pi + 1)">{{ part }}</button>
              </template>
            </div>
            <div class="music-source-dir-list">
              <div v-if="sourceBrowseLoading" class="music-loading">正在读取目录…</div>
              <template v-else>
                <button v-if="sourceCrumbParts().length" type="button" class="music-source-dir-item" @click="sourceCrumbTo(sourceCrumbParts().length - 1)">↩ 返回上一级</button>
                <div v-if="!sourceBrowse?.dirs?.length" class="music-empty-inline">当前目录没有子文件夹，可直接添加当前目录</div>
                <button v-for="d in sourceBrowse?.dirs || []" :key="d.path" type="button" class="music-source-dir-item" @click="sourceEnterDir(d.path)">
                  📁 {{ d.name }}
                </button>
              </template>
            </div>
            <div class="music-source-add-row">
              <input v-model="sourceNewName" class="music-input grow" placeholder="名称（可选，默认片库/当前文件夹名）" />
              <button type="button" class="music-btn accent" :disabled="sourceAdding || sourceBrowseLoading" @click="onAddLibrarySource()">
                {{ sourceAdding ? '添加中…' : `添加当前目录${sourceLibPath ? `（${sourceLibPath}）` : ''}` }}
              </button>
            </div>
          </template>
        </div>
      </div>
    </Teleport>
    <LibraryAddDialog v-if="sourceModalOpen && libAddDialogOpen" @close="libAddDialogOpen = false" @saved="onLibDialogSaved" />
    <PanLibraryDialog v-if="sourceModalOpen && panLibDialogOpen" @close="panLibDialogOpen = false" @saved="onLibDialogSaved" />

    <!-- 导入 TXT / M3U 歌单 -->
    <Teleport to="body">
      <div v-if="textImportOpen" class="music-modal-mask" data-tv-scope data-tv-keep-open @click.self="textImportOpen = false">
        <div class="music-modal" role="dialog" aria-modal="true" aria-label="导入 TXT / M3U 歌单">
          <div class="music-modal-head">
            <div class="music-section-title">导入 TXT / M3U 歌单</div>
            <button type="button" class="music-icon-btn" aria-label="关闭" @click="textImportOpen = false">✕</button>
          </div>
          <p class="music-note">每行一首歌，支持「歌手 - 歌名」或「歌名 - 歌手」、带 <b>#EXTINF</b> 的 M3U；先在本地曲库匹配，最多再尝试 20 首在线搜索。</p>
          <input v-model="textImportName" class="music-input" placeholder="歌单名称（默认：导入的歌单）" />
          <textarea v-model="textImportContent" class="music-textarea" rows="10" placeholder="例如：&#10;周杰伦 - 晴天&#10;林俊杰 - 江南&#10;或粘贴 M3U 内容" />
          <div class="music-section-actions">
            <button type="button" class="music-btn accent" :disabled="textImportBusy || !textImportContent.trim()" @click="onImportTextPlaylist()">{{ textImportBusy ? '正在匹配导入…' : '导入歌单' }}</button>
            <button type="button" class="music-btn" @click="textImportOpen = false">取消</button>
          </div>
        </div>
      </div>
    </Teleport>

    <Transition name="dlg-fade">
      <div v-if="toastMsg" class="music-toast" role="status">{{ toastMsg }}</div>
    </Transition>
  </div>
</template>

<style scoped>
.music-page {
  max-width: 90rem;
  margin: 0 auto;
  padding: 0 1rem 6.5rem;
}
.music-head {
  position: sticky;
  top: 0;
  z-index: 30;
  display: flex;
  align-items: center;
  gap: 0.8rem;
  flex-wrap: wrap;
  margin: 0 -1rem 0.75rem;
  padding: 0.7rem 1rem 0.55rem;
  /* 独立写在简写之后：老内核不认 env() 时保留上面的兜底 padding */
  padding-top: calc(0.7rem + env(safe-area-inset-top));
  background: var(--color-base);
  border-bottom: 1px solid var(--color-line);
  box-shadow: 0 14px 24px -24px rgba(0, 0, 0, 0.95);
}
.music-head-title {
  display: flex;
  align-items: center;
  gap: 0.55rem;
  font-size: var(--fs-title);
  font-weight: 700;
  letter-spacing: 0.015em;
  color: var(--color-ink);
}
.music-logo {
  width: 2.15rem;
  height: 2.15rem;
  border-radius: 0.72rem;
  background: var(--color-accent);
  color: var(--color-on-accent);
  display: grid;
  place-items: center;
  font-weight: 800;
  box-shadow: 0 10px 24px -12px var(--color-accent), inset 0 1px 0 rgba(255, 255, 255, 0.25);
}
.music-tabs {
  display: flex;
  gap: 0.3rem;
  flex-wrap: wrap;
  background: var(--color-card);
  border: 1px solid var(--color-line);
  padding: 0.25rem;
  border-radius: 999px;
}
@media (min-width: 720px) {
  .music-tabs {
    margin-left: auto;
  }
}
.music-tab {
  border: 0;
  background: transparent;
  color: var(--color-ink-2);
  padding: 0.44rem 0.88rem;
  border-radius: 999px;
  font-size: var(--fs-sm);
  cursor: pointer;
  white-space: nowrap;
  transition: background-color 0.16s ease, color 0.16s ease;
}
.music-tab:hover {
  color: var(--color-ink);
}
.music-tab.on {
  background: var(--color-accent);
  color: var(--color-on-accent);
  font-weight: 600;
}
.music-exit {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 2.25rem;
  padding: 0 0.95rem;
  border-radius: 999px;
  border: 1px solid var(--color-line);
  background: var(--color-card);
  color: var(--color-ink-2);
  font-size: var(--fs-sm);
  font-weight: 600;
  cursor: pointer;
  white-space: nowrap;
  transition: background-color 0.16s ease, border-color 0.16s ease, color 0.16s ease;
}
.music-exit:hover {
  color: var(--color-ink);
  background: var(--color-card-hover);
  border-color: var(--color-accent);
}
.music-section {
  display: flex;
  flex-direction: column;
  gap: 0.8rem;
}
.music-toolbar {
  display: flex;
  gap: 0.5rem;
  flex-wrap: wrap;
  align-items: center;
}
.music-toolbar-card {
  padding: 0.5rem;
  border: 1px solid var(--color-line);
  border-radius: 1rem;
  background: var(--color-card);
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.02);
}
.music-toolbar-card .music-input,
.music-toolbar-card .music-select {
  background: var(--color-surface);
}
.grow {
  flex: 1;
  min-width: 0;
}
.music-input,
.music-select,
.music-textarea {
  border: 1px solid var(--color-line);
  background: var(--color-card);
  color: var(--color-ink);
  border-radius: 0.7rem;
  padding: 0.55rem 0.75rem;
  font-size: var(--fs-sm);
  outline: none;
  min-height: 2.4rem;
}
.music-input:focus,
.music-select:focus,
.music-textarea:focus {
  border-color: var(--color-accent);
  box-shadow: 0 0 0 2px rgba(0, 0, 0, 0.01);
}
.music-input::placeholder,
.music-textarea::placeholder {
  color: var(--color-ink-3);
  opacity: 0.78;
}
.music-input-name {
  max-width: 9rem;
  flex: 0 1 9rem;
}
.music-textarea {
  width: 100%;
  resize: vertical;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: var(--fs-mini);
  line-height: 1.5;
}
.music-select {
  max-width: 10rem;
}
.music-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 0.3rem;
  border: 1px solid var(--color-line);
  background: var(--color-card);
  color: var(--color-ink);
  border-radius: 0.7rem;
  padding: 0.5rem 0.75rem;
  font-size: var(--fs-sm);
  cursor: pointer;
  text-decoration: none;
  white-space: nowrap;
  transition: background-color 0.16s ease, border-color 0.16s ease, color 0.16s ease, transform 0.1s ease;
}
.music-btn:hover:not(:disabled) {
  background: var(--color-card-hover);
  border-color: var(--color-accent);
}
.music-btn:active:not(:disabled) {
  transform: scale(0.98);
}
/* 焦点框统一交给 tv-nav 的 .meow-tv-focus，避免 outline 与 box-shadow 环叠加 */
.music-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
.music-btn.accent {
  background: var(--color-accent);
  border-color: transparent;
  color: var(--color-on-accent);
  font-weight: 600;
  box-shadow: 0 8px 20px -12px var(--color-accent);
}
.music-btn.accent:hover:not(:disabled) {
  background: var(--color-accent);
  opacity: 0.92;
}
.music-btn.danger {
  color: #ff7b7b;
}
.music-btn.small {
  padding: 0.32rem 0.55rem;
  font-size: var(--fs-mini);
  border-radius: 0.55rem;
}
.music-btn.big {
  padding: 0.65rem 1.4rem;
  font-size: var(--fs-md);
}
.music-btn.on,
.music-icon-btn.on {
  color: var(--color-accent);
  border-color: var(--color-accent);
}
.music-link {
  background: transparent;
  border: 0;
  color: var(--color-accent);
  cursor: pointer;
  padding: 0;
  font: inherit;
  text-decoration: underline;
}
.music-icon-btn {
  width: 2.1rem;
  height: 2.1rem;
  border-radius: 0.6rem;
  border: 1px solid transparent;
  background: transparent;
  color: var(--color-ink-3);
  cursor: pointer;
  font-size: var(--fs-base);
  flex-shrink: 0;
  display: grid;
  place-items: center;
}
.music-icon-btn:hover {
  background: var(--color-card-hover);
  color: var(--color-ink);
}
.card-panel {
  background: var(--color-card);
  border: 1px solid var(--color-line);
  border-radius: 1rem;
  padding: 0.95rem 1rem;
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.025), 0 16px 32px -28px rgba(0, 0, 0, 0.85);
}
.music-empty {
  text-align: center;
  padding: 2rem 1rem;
}
.music-empty-title {
  font-size: var(--fs-lg);
  font-weight: 700;
  color: var(--color-ink);
}
.music-empty-hint {
  font-size: var(--fs-sm);
  color: var(--color-ink-2);
  line-height: 1.7;
  max-width: 34rem;
  margin: 0.5rem auto 0.9rem;
}
.music-empty-inline {
  font-size: var(--fs-sm);
  color: var(--color-ink-3);
  padding: 0.75rem 0.2rem;
  line-height: 1.6;
}
.music-loading {
  font-size: var(--fs-sm);
  color: var(--color-ink-3);
  padding: 1.2rem;
  text-align: center;
}
.music-meta-row {
  display: flex;
  align-items: center;
  gap: 0.6rem;
  font-size: var(--fs-mini);
  color: var(--color-ink-3);
  flex-wrap: wrap;
}
.music-err {
  color: #ff7b7b;
  font-size: var(--fs-mini);
}
.music-list {
  padding: 0.25rem 0.75rem;
}
.music-row {
  display: flex;
  align-items: center;
  gap: 0.55rem;
  padding: 0.55rem 0.25rem;
  border-bottom: 1px solid var(--color-line);
  border-radius: 0.55rem;
  transition: background-color 0.14s ease;
}
.music-row:hover {
  background: var(--color-card-hover);
}
.music-row:last-child {
  border-bottom: 0;
}
.music-row.playing .music-row-title {
  color: var(--color-accent);
}
.music-row.playing .music-row-play {
  background: var(--color-accent);
  color: var(--color-on-accent);
}
.music-row-play {
  width: 2.1rem;
  height: 2.1rem;
  border-radius: 999px;
  border: 0;
  background: var(--color-surface);
  color: var(--color-ink);
  cursor: pointer;
  font-size: var(--fs-xs);
  flex-shrink: 0;
  display: grid;
  place-items: center;
  transition: background-color 0.15s ease, color 0.15s ease, transform 0.1s ease;
}
.music-row-play:hover {
  background: var(--color-accent);
  color: var(--color-on-accent);
}
.music-row-play:active {
  transform: scale(0.94);
}
.music-row-main {
  flex: 1;
  min-width: 0;
}
.music-row-title {
  font-size: var(--fs-sm);
  font-weight: 600;
  color: var(--color-ink);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.music-row-sub {
  font-size: var(--fs-mini);
  color: var(--color-ink-3);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  margin-top: 1px;
}
.music-row-index,
.music-row-dur {
  font-size: var(--fs-mini);
  color: var(--color-ink-3);
  font-variant-numeric: tabular-nums;
  flex-shrink: 0;
}
.music-cover-sm {
  width: 2.3rem;
  height: 2.3rem;
  border-radius: 0.55rem;
  object-fit: cover;
  flex-shrink: 0;
}
.music-cover-ph {
  display: grid;
  place-items: center;
  background: var(--color-surface);
  border: 1px solid var(--color-line);
  color: var(--color-accent);
  font-size: var(--fs-sm);
}
.music-badge {
  display: inline-block;
  margin-left: 0.35rem;
  padding: 1px 6px;
  border-radius: 999px;
  border: 1px solid var(--color-line);
  font-size: 0.65rem;
  font-weight: 400;
  color: var(--color-ink-3);
  vertical-align: middle;
}
.music-badge.ok {
  color: var(--color-accent);
  border-color: var(--color-accent);
}
.music-badge.bad {
  color: #ff7b7b;
  border-color: rgba(255, 123, 123, 0.45);
}
.music-badge.warn {
  color: #e8b25b;
  border-color: rgba(232, 178, 91, 0.45);
}
.music-badge.off {
  opacity: 0.6;
}
.music-pager {
  display: flex;
  justify-content: center;
  align-items: center;
  gap: 0.8rem;
  font-size: var(--fs-sm);
  color: var(--color-ink-2);
}
.music-note {
  font-size: var(--fs-mini);
  color: var(--color-ink-3);
  line-height: 1.6;
}
.music-section-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
  margin-bottom: 0.45rem;
  flex-wrap: wrap;
}
.music-section-head > div:first-child {
  flex: 1 1 0;
  min-width: 0;
}
.music-section-title {
  font-size: var(--fs-base);
  font-weight: 700;
  color: var(--color-ink);
}
.music-title-row {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  flex-wrap: wrap;
}
.music-settings-guide-row {
  display: flex;
  align-items: center;
  gap: 0.65rem;
  flex-wrap: wrap;
  margin: 0.15rem 0 0.05rem;
}
.music-settings-guide-row .music-note {
  margin: 0;
}
.music-guide-link {
  border: 0;
  background: transparent;
  padding: 0.15rem 0;
  color: var(--color-accent);
  font-size: var(--fs-mini);
  font-weight: 600;
  line-height: 1.4;
  cursor: pointer;
  white-space: nowrap;
}
.music-guide-link:hover,
.music-guide-link:focus-visible {
  text-decoration: underline;
}
.music-section-actions {
  display: flex;
  align-items: center;
  gap: 0.45rem;
  flex-wrap: wrap;
}
.music-two-col {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 0.75rem;
  align-items: start;
}
.music-two-col.single { grid-template-columns: minmax(0, 1fr); }
.music-settings-tabs {
  display: flex;
  flex-wrap: wrap;
  gap: 0.4rem;
  margin-bottom: 0.75rem;
}
.music-settings-tab {
  height: 2rem;
  padding: 0 0.85rem;
  border-radius: 999px;
  border: 1px solid var(--color-line);
  background: transparent;
  color: var(--color-ink-3);
  font-size: var(--fs-mini);
  cursor: pointer;
}
.music-settings-tab.on {
  color: var(--color-bg);
  background: var(--color-accent);
  border-color: transparent;
  font-weight: 700;
}
.music-settings-overview {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(17.5rem, 1fr));
  gap: 0.75rem;
  align-items: stretch;
}
.music-overview-card {
  display: flex;
  flex-direction: column;
  align-items: stretch;
  width: 100%;
  box-sizing: border-box;
  gap: 0.55rem;
  min-height: 10.25rem;
  padding: 0.9rem 1rem 0.8rem;
  border: 1px solid var(--color-line);
  border-radius: 1rem;
  background: var(--color-card);
  color: var(--color-ink);
  text-align: left;
  font: inherit;
  cursor: pointer;
  transition: border-color 0.16s ease, background-color 0.16s ease, transform 0.16s ease;
}
.music-overview-card:hover {
  border-color: var(--color-accent);
  background: var(--color-card-hover);
}
.music-overview-card:active {
  transform: scale(0.99);
}
.music-overview-top {
  display: flex;
  align-items: center;
  gap: 0.6rem;
  min-width: 0;
}
.music-overview-icon {
  flex: 0 0 auto;
  width: 2.25rem;
  height: 2.25rem;
  border-radius: 0.7rem;
  display: grid;
  place-items: center;
  border: 1px solid var(--color-line);
  background: var(--color-field);
  color: var(--color-accent);
  font-size: 1.05rem;
  font-weight: 800;
  line-height: 1;
}
.music-overview-title {
  flex: 1;
  min-width: 0;
  font-size: var(--fs-lg);
  font-weight: 700;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.music-overview-desc {
  margin: 0;
  font-size: var(--fs-mini);
  line-height: 1.65;
  color: var(--color-ink-3);
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.music-overview-foot {
  display: flex;
  width: 100%;
  box-sizing: border-box;
  align-items: center;
  justify-content: space-between;
  gap: 0.6rem;
  margin-top: auto;
  padding-top: 0.55rem;
  border-top: 1px solid var(--color-line);
  font-size: var(--fs-mini);
}
.music-overview-meta {
  min-width: 0;
  color: var(--color-ink-2);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.music-overview-go {
  flex: 0 0 auto;
  margin-left: auto;
  color: var(--color-accent);
  font-weight: 600;
}
.music-muse-row {
  display: flex;
  align-items: center;
  gap: 0.6rem;
  margin-bottom: 0.65rem;
  padding: 0.55rem 0.7rem;
  border-radius: 0.7rem;
  border: 1px solid var(--color-line);
  background: rgba(255, 255, 255, 0.03);
}
.music-muse-row .music-source-name { display: flex; align-items: center; gap: 0.4rem; flex-wrap: wrap; }
.music-row-cover {
  flex: 0 0 auto;
  width: 2.1rem;
  height: 2.1rem;
  border-radius: 0.5rem;
  overflow: hidden;
  display: grid;
  place-items: center;
  background: rgba(255, 255, 255, 0.06);
  font-size: 0.75rem;
  color: var(--color-ink-3);
}
.music-row-cover img { width: 100%; height: 100%; object-fit: cover; display: block; }
.music-playlist-grid {
  display: grid;
  grid-template-columns: 15rem minmax(0, 1fr);
  gap: 0.75rem;
  align-items: start;
}

/* ---------------- 音乐库：歌单 / 收藏 / 最近播放统一主从布局 ---------------- */
.music-lib {
  display: grid;
  grid-template-columns: 22% minmax(0, 1fr);
  min-height: 30rem;
  border: 1px solid var(--color-line);
  border-radius: 1.25rem;
  overflow: hidden;
  background: var(--color-card);
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.025), 0 24px 48px -38px rgba(0, 0, 0, 0.9);
}
.music-lib-rail {
  display: flex;
  flex-direction: column;
  gap: 0.85rem;
  min-width: 0;
  padding: 1rem 0.8rem;
  background: var(--color-surface);
  border-right: 1px solid var(--color-line);
}
.music-rail-head {
  padding: 0.1rem 0.3rem 0.25rem;
}
.music-rail-title {
  font-size: var(--fs-lg);
  font-weight: 800;
  letter-spacing: 0.01em;
  color: var(--color-ink);
}
.music-rail-sub {
  margin-top: 0.18rem;
  font-size: var(--fs-mini);
  color: var(--color-ink-3);
}
.music-rail-label {
  padding: 0 0.35rem;
  margin-bottom: 0.3rem;
  font-size: var(--fs-mini);
  letter-spacing: 0.08em;
  color: var(--color-ink-3);
}
.music-rail-headline {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding-right: 0.4rem;
  margin-bottom: 0.3rem;
}
.music-rail-headline .music-rail-label {
  margin-bottom: 0;
}
.music-rail-nav {
  width: 100%;
  display: flex;
  align-items: center;
  gap: 0.55rem;
  padding: 0.5rem 0.55rem;
  border: 1px solid transparent;
  border-radius: 0.75rem;
  background: transparent;
  color: var(--color-ink-2);
  font-size: var(--fs-sm);
  text-align: left;
  cursor: pointer;
  transition: background-color 0.15s ease, color 0.15s ease, border-color 0.15s ease;
}
.music-rail-nav:hover {
  background: var(--color-card-hover);
  color: var(--color-ink);
}
.music-rail-nav.on {
  background: var(--color-card);
  border-color: var(--color-line);
  color: var(--color-ink);
  font-weight: 600;
  box-shadow: inset 2px 0 0 var(--color-accent);
}
.music-rail-ico {
  width: 1.65rem;
  height: 1.65rem;
  border-radius: 0.5rem;
  display: grid;
  place-items: center;
  flex: 0 0 auto;
  background: var(--color-card-hover);
  color: var(--color-accent);
  font-size: var(--fs-mini);
}
.music-rail-nav.on .music-rail-ico {
  background: var(--color-accent);
  color: var(--color-on-accent);
}
.music-rail-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.music-rail-list {
  display: flex;
  flex-direction: column;
  gap: 0.15rem;
  min-height: 0;
  max-height: 18rem;
  overflow-y: auto;
}
.music-rail-empty {
  padding: 0.35rem 0.45rem;
  font-size: var(--fs-mini);
  line-height: 1.6;
  color: var(--color-ink-3);
}
.music-rail-create {
  display: flex;
  gap: 0.35rem;
  margin-top: 0.55rem;
}
.music-rail-create .music-input {
  flex: 1;
  min-width: 0;
  min-height: 2.25rem;
  padding: 0.35rem 0.55rem;
  border-radius: 0.65rem;
  font-size: var(--fs-mini);
}
.music-rail-create .music-btn {
  min-height: 2.25rem;
  padding: 0.35rem 0.65rem;
  border-radius: 0.65rem;
  font-size: var(--fs-mini);
}
.music-lib-main {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 0.85rem;
  padding: 1.1rem 1.2rem 1.25rem;
}
.music-lib-hero {
  position: relative;
  overflow: hidden;
  display: flex;
  align-items: center;
  gap: 0.85rem;
  padding: 0.85rem 0.95rem;
  border: 1px solid var(--color-line);
  border-radius: 1rem;
  background: linear-gradient(120deg, var(--color-surface), var(--color-card));
}
.music-lib-hero::after {
  content: '';
  position: absolute;
  right: -2.2rem;
  top: -2.4rem;
  width: 8.5rem;
  height: 8.5rem;
  border-radius: 50%;
  background: var(--color-accent);
  opacity: 0.08;
  pointer-events: none;
}
.music-hero-ico {
  position: relative;
  z-index: 1;
  width: 3.1rem;
  height: 3.1rem;
  border-radius: 0.95rem;
  display: grid;
  place-items: center;
  flex: 0 0 auto;
  background: var(--color-accent);
  color: var(--color-on-accent);
  font-size: 1.45rem;
  font-weight: 800;
  box-shadow: 0 14px 26px -16px var(--color-accent);
}
.music-hero-text {
  position: relative;
  z-index: 1;
  flex: 1;
  min-width: 0;
}
.music-hero-kicker {
  font-size: var(--fs-mini);
  color: var(--color-accent);
  letter-spacing: 0.08em;
}
.music-hero-title {
  margin: 0.12rem 0 0;
  font-size: var(--fs-title);
  font-weight: 800;
  color: var(--color-ink);
  line-height: 1.25;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.music-hero-sub {
  margin-top: 0.2rem;
  font-size: var(--fs-mini);
  color: var(--color-ink-3);
}
.music-hero-actions {
  position: relative;
  z-index: 1;
  display: flex;
  align-items: center;
  gap: 0.45rem;
  flex-wrap: wrap;
  margin-left: auto;
}
.music-lib-tracks {
  display: flex;
  flex-direction: column;
}
.music-lib-tracks .music-row {
  padding: 0.6rem 0.25rem;
}
.music-lib-empty {
  flex: 1;
  min-height: 16rem;
  margin-top: 0.1rem;
  padding: 2.2rem 1.2rem;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  text-align: center;
  border: 1px dashed var(--color-line);
  border-radius: 1rem;
  background: var(--color-surface);
}
.music-lib-empty-tall {
  min-height: 24rem;
}
.music-lib-empty-ico {
  width: 3.6rem;
  height: 3.6rem;
  border-radius: 1.1rem;
  display: grid;
  place-items: center;
  margin-bottom: 0.75rem;
  border: 1px solid var(--color-line);
  background: var(--color-card);
  color: var(--color-accent);
  font-size: 1.6rem;
  box-shadow: 0 16px 28px -20px var(--color-accent);
}
.music-lib-empty-title {
  font-size: var(--fs-lg);
  font-weight: 800;
  color: var(--color-ink);
}
.music-lib-empty-hint {
  max-width: 27rem;
  margin: 0.4rem auto 0.95rem;
  font-size: var(--fs-sm);
  line-height: 1.7;
  color: var(--color-ink-2);
}

/* 在线页首次进入：设计过的搜索引导空态，而不是大片留白 */
.music-online-hero {
  display: flex;
  flex-direction: column;
  align-items: center;
  text-align: center;
  padding: 2.2rem 1.4rem 2.3rem;
  border-radius: 1.2rem;
  background: linear-gradient(180deg, var(--color-card), var(--color-surface));
}
.music-online-hero-ico {
  width: 3.8rem;
  height: 3.8rem;
  border-radius: 1.2rem;
  display: grid;
  place-items: center;
  margin-bottom: 0.8rem;
  border: 1px solid var(--color-line);
  background: var(--color-card);
  color: var(--color-accent);
  font-size: 1.8rem;
  box-shadow: 0 16px 28px -20px var(--color-accent);
}
.music-online-hero-title {
  font-size: var(--fs-lg);
  font-weight: 800;
  color: var(--color-ink);
}
.music-online-hero-hint {
  max-width: 32rem;
  margin: 0.45rem auto 0;
  font-size: var(--fs-sm);
  line-height: 1.7;
  color: var(--color-ink-2);
}
.music-online-providers {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: 0.4rem;
  margin: 0.9rem 0 0.55rem;
}
.music-online-providers span {
  padding: 0.22rem 0.65rem;
  border: 1px solid var(--color-line);
  border-radius: 999px;
  background: var(--color-card);
  color: var(--color-ink-2);
  font-size: var(--fs-mini);
}
.music-online-quick {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: 0.4rem;
  margin: 0.35rem 0 1.05rem;
}
.music-quick-chip {
  padding: 0.3rem 0.75rem;
  border: 1px solid var(--color-line);
  border-radius: 999px;
  background: transparent;
  color: var(--color-ink-2);
  font-size: var(--fs-mini);
  cursor: pointer;
  transition: border-color 0.15s ease, color 0.15s ease, background-color 0.15s ease;
}
.music-quick-chip:hover {
  border-color: var(--color-accent);
  color: var(--color-accent);
  background: var(--color-card);
}
.music-online-hero-actions {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: 0.5rem;
}
@media (max-width: 860px) {
  .music-two-col,
  .music-playlist-grid {
    grid-template-columns: 1fr;
  }
  .music-lib {
    grid-template-columns: 1fr;
    min-height: 0;
  }
  .music-lib-rail {
    border-right: 0;
    border-bottom: 1px solid var(--color-line);
    padding: 0.85rem;
  }
  .music-rail-list {
    max-height: none;
  }
  .music-lib-main {
    padding: 0.85rem;
  }
  .music-lib-hero {
    flex-wrap: wrap;
    align-items: flex-start;
  }
  .music-hero-actions {
    width: 100%;
    margin-left: 0;
  }
  .music-lib-empty-tall {
    min-height: 15rem;
  }
}
.music-side-title {
  font-size: var(--fs-mini);
  color: var(--color-ink-3);
  margin-bottom: 0.35rem;
}
.music-pl-item {
  width: 100%;
  display: flex;
  align-items: center;
  gap: 0.4rem;
  padding: 0.45rem 0.55rem;
  border: 0;
  background: transparent;
  color: var(--color-ink-2);
  border-radius: 0.55rem;
  cursor: pointer;
  font-size: var(--fs-sm);
  text-align: left;
}
.music-pl-item:hover,
.music-pl-item.on {
  background: var(--color-card-hover);
  color: var(--color-ink);
}
.music-pl-item.on {
  color: var(--color-accent);
  font-weight: 600;
}
.music-count {
  font-size: var(--fs-mini);
  color: var(--color-ink-3);
}
.music-pl-create {
  display: flex;
  gap: 0.35rem;
  margin-top: 0.55rem;
}
.music-pl-create .music-input {
  min-width: 0;
  flex: 1;
  padding: 0.35rem 0.5rem;
  min-height: 2rem;
  font-size: var(--fs-mini);
}
.music-side-empty {
  font-size: var(--fs-mini);
  color: var(--color-ink-3);
  padding: 0.25rem 0;
}
.music-source-list {
  display: flex;
  flex-direction: column;
  gap: 0.4rem;
  margin-top: 0.7rem;
}
.music-source-item {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  padding: 0.5rem 0.6rem;
  border-radius: 0.65rem;
  background: var(--color-surface);
  border: 1px solid var(--color-line);
}
.music-source-name {
  font-size: var(--fs-sm);
  font-weight: 600;
  color: var(--color-ink);
}
.music-source-path {
  font-size: var(--fs-mini);
  color: var(--color-ink-3);
  word-break: break-all;
  line-height: 1.45;
  margin-top: 1px;
}
.music-diag-logs {
  margin-top: 0.5rem;
  max-height: 8rem;
  overflow: auto;
  padding: 0.45rem 0.6rem;
  border: 1px solid var(--color-line);
  border-radius: 0.5rem;
  background: var(--color-field);
  font-size: var(--fs-mini);
  line-height: 1.5;
}
.music-diag-line {
  color: var(--color-ink-2);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.music-diag {
  margin: 0;
  max-height: 18rem;
  overflow: auto;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: var(--fs-mini);
  line-height: 1.5;
  color: var(--color-ink-2);
  white-space: pre-wrap;
  word-break: break-all;
}
.music-modal-mask,
.now-mask {
  position: fixed;
  top: 0;
  left: 0;
  width: 100%;
  height: 100%;
  box-sizing: border-box;
  z-index: 70;
  background: rgba(0, 0, 0, 0.62);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 1rem;
}
.music-modal {
  width: 30rem;
  max-width: 100%;
  max-height: 80vh;
  overflow: auto;
  background: var(--color-surface);
  border: 1px solid var(--color-line);
  border-radius: 1rem;
  padding: 1rem;
}
.music-modal-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 0.4rem;
}
.now-panel {
  position: relative;
  width: 76rem;
  max-width: 100%;
  height: 46rem;
  max-height: 90vh;
  overflow: hidden;
  display: flex;
  flex-direction: column;
  background: linear-gradient(180deg, rgba(255, 255, 255, 0.045), transparent 32%), var(--color-surface);
  border: 1px solid var(--color-line);
  border-radius: 1.4rem;
  padding: 0;
  box-shadow: 0 32px 90px -28px rgba(0, 0, 0, 0.95);
}
/* 用当前曲目封面给「正在播放」铺一层模糊海报氛围，缺封面时不渲染 */
.now-backdrop {
  position: absolute;
  /* 不用 inset 简写：Chrome 66 不认，氛围层会整块消失 */
  top: 0;
  right: 0;
  bottom: 0;
  left: 0;
  z-index: 0;
  background-size: cover;
  background-position: center;
  filter: blur(72px) saturate(1.6);
  transform: scale(1.18);
  opacity: 0.34;
  pointer-events: none;
}
.now-backdrop::after {
  content: '';
  position: absolute;
  top: 0;
  right: 0;
  bottom: 0;
  left: 0;
  background: linear-gradient(180deg, rgba(8, 10, 14, 0.42), rgba(8, 10, 14, 0.78) 55%, rgba(8, 10, 14, 0.93));
}
.now-panel > *:not(.now-backdrop) {
  position: relative;
  z-index: 1;
}
.music-resolver-item {
  flex-wrap: wrap;
}
/* 「全部」两列布局时把播放解析源排在右列（洛雪卡下方），与洛雪源分组同列 */
.music-resolver-card {
  grid-column: 2;
}
.music-two-col.single .music-resolver-card {
  grid-column: auto;
}
.music-count-pill {
  font-size: var(--fs-mini);
  color: var(--color-ink-2);
  border: 1px solid var(--color-line);
  border-radius: 999px;
  padding: 0.15rem 0.55rem;
  white-space: nowrap;
}
.now-head {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 1rem 1.5rem 0.15rem;
  margin: 0;
}
.now-head-title {
  display: flex;
  align-items: center;
  gap: 0.45rem;
  font-size: var(--fs-mini);
  font-weight: 600;
  letter-spacing: 0.12em;
  color: var(--color-ink-3);
}
.now-head-title::before {
  content: '';
  width: 0.42rem;
  height: 0.42rem;
  border-radius: 50%;
  background: var(--color-accent);
  box-shadow: 0 0 0.65rem var(--color-accent);
}
.now-close {
  min-height: 2.1rem;
  padding: 0 0.9rem;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.06);
  border-color: var(--color-line);
  color: var(--color-ink-2);
  font-size: var(--fs-mini);
}
.now-body {
  flex: 1;
  min-height: 0;
  display: grid;
  grid-template-columns: 35% minmax(0, 1fr);
  gap: 1.8rem;
  align-items: stretch;
  padding: 0.35rem 1.5rem 0.7rem;
  overflow: hidden;
}
.now-left {
  min-width: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  text-align: center;
}
.now-meta {
  width: 100%;
  min-width: 0;
  margin-top: 0.95rem;
}
.now-cover {
  flex: 0 0 auto;
  width: 16.5rem;
  height: 16.5rem;
  max-width: 100%;
  margin: 0 auto;
  border-radius: 1.25rem;
  background: radial-gradient(circle at 35% 30%, var(--color-accent), var(--color-surface) 75%);
  display: grid;
  place-items: center;
  overflow: hidden;
  border: 1px solid rgba(255, 255, 255, 0.08);
  box-shadow: 0 26px 60px -26px rgba(0, 0, 0, 0.95), inset 0 0 0 1px rgba(255, 255, 255, 0.04);
  transition: box-shadow 0.25s ease;
}
.now-cover.playing {
  box-shadow: 0 0 0 1px var(--color-accent), 0 24px 64px -22px var(--color-accent);
}
.now-cover img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}
.now-cover-icon {
  font-size: 4.5rem;
  color: var(--color-on-accent);
  font-weight: 800;
}
.now-title {
  font-size: var(--fs-title);
  font-weight: 800;
  line-height: 1.35;
  letter-spacing: -0.01em;
  color: var(--color-ink);
  word-break: break-word;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.now-artist {
  font-size: var(--fs-base);
  color: var(--color-ink-2);
  margin-top: 0.35rem;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.now-source {
  display: inline-flex;
  align-items: center;
  max-width: 100%;
  margin-top: 0.5rem;
  padding: 0.16rem 0.6rem;
  border-radius: 999px;
  border: 1px solid var(--color-line);
  background: rgba(255, 255, 255, 0.04);
  font-size: var(--fs-mini);
  color: var(--color-ink-3);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  box-sizing: border-box;
}
.now-right {
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  background: rgba(255, 255, 255, 0.025);
  border: 1px solid rgba(255, 255, 255, 0.06);
  border-radius: 1rem;
  padding: 0.7rem 0.95rem 0.55rem;
  overflow: hidden;
  box-sizing: border-box;
}
.now-tabs {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  gap: 0.35rem;
  padding-bottom: 0.55rem;
  border-bottom: 1px solid var(--color-line);
  flex-wrap: nowrap;
}
.now-tab {
  flex: 0 0 auto;
  border: 0;
  background: transparent;
  color: var(--color-ink-3);
  padding: 0.38rem 0.8rem;
  border-radius: 999px;
  font-size: var(--fs-sm);
  cursor: pointer;
  white-space: nowrap;
  transition: background-color 0.16s ease, color 0.16s ease;
}
.now-tab:hover {
  color: var(--color-ink);
}
.now-tab.on {
  background: rgba(255, 255, 255, 0.08);
  color: var(--color-ink);
  font-weight: 700;
}
.now-tab em {
  font-style: normal;
  margin-left: 0.32rem;
  padding: 0.05rem 0.4rem;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.08);
  color: var(--color-ink-2);
  font-size: var(--fs-mini);
  font-weight: 500;
}
.now-lyrics-tools {
  display: flex;
  align-items: center;
  gap: 0.28rem;
  margin-left: auto;
  min-width: 0;
}
.now-lyrics-tools .music-btn {
  min-height: 1.85rem;
  padding: 0 0.5rem;
  border-color: transparent;
  background: transparent;
  color: var(--color-ink-3);
  font-size: var(--fs-mini);
}
.now-lyrics-tools .music-btn:hover {
  color: var(--color-ink);
  background: rgba(255, 255, 255, 0.06);
}
.now-lyric-offset {
  min-width: 2.3rem;
  text-align: center;
  font-size: 0.68rem;
  color: var(--color-ink-3);
  font-variant-numeric: tabular-nums;
}
.now-lyrics {
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding: 0.9rem 0.35rem 1.4rem;
  scrollbar-width: thin;
}
.now-lyric-line {
  font-size: var(--fs-base);
  color: var(--color-ink-3);
  line-height: 2.05;
  text-align: center;
  transition: color 0.2s ease, font-size 0.2s ease;
}
.now-lyric-line.active {
  font-size: var(--fs-lg);
  font-weight: 700;
  color: var(--color-accent);
}
.now-queue {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  padding-top: 0.55rem;
  overflow: hidden;
}
.now-queue-head {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
  margin-bottom: 0.35rem;
}
.now-queue-list {
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding-right: 0.2rem;
  scrollbar-width: thin;
}
.now-queue-list .music-row {
  padding: 0.45rem 0.4rem;
  border-radius: 0.65rem;
}
.now-queue-row[draggable='true'] { cursor: grab; }
.now-lyric-editor { display: flex; flex-direction: column; gap: 0.45rem; }
.music-textarea {
  width: 100%;
  box-sizing: border-box;
  border-radius: 0.6rem;
  border: 1px solid var(--color-line);
  background: rgba(255, 255, 255, 0.04);
  color: var(--color-ink);
  padding: 0.5rem 0.6rem;
  font-size: var(--fs-mini);
  line-height: 1.6;
  resize: vertical;
}
.now-dock {
  flex: 0 0 auto;
  display: flex;
  flex-direction: column;
  gap: 0.35rem;
  padding: 0.55rem 1.5rem 0.95rem;
  border-top: 1px solid var(--color-line);
  background: linear-gradient(180deg, rgba(255, 255, 255, 0.025), transparent);
}
.now-progress-row {
  display: flex;
  align-items: center;
  gap: 0.65rem;
  margin: 0;
  font-size: var(--fs-mini);
  color: var(--color-ink-3);
  font-variant-numeric: tabular-nums;
}
.now-progress {
  position: relative;
  flex: 1;
  height: 1.35rem;
  display: flex;
  align-items: center;
}
.now-progress::before {
  content: '';
  position: absolute;
  left: 0;
  right: 0;
  height: 0.3rem;
  background: rgba(255, 255, 255, 0.12);
  border-radius: 999px;
}
.now-progress > i {
  position: relative;
  display: block;
  height: 0.3rem;
  background: var(--color-accent);
  border-radius: 999px;
  pointer-events: none;
  box-shadow: 0 0 0.6rem var(--color-accent);
}
.now-progress > input {
  position: absolute;
  top: 0;
  left: 0;
  width: 100%;
  height: 100%;
  opacity: 0;
  cursor: pointer;
}
/*
 * TV：进度条必须能被方向键聚焦到（2027-01-01 投影仪基线审计唯一漏网项：
 * opacity:0 被 tv-nav 的 visible() 判成不可见）。保持 input 透明，但恢复
 * 可见性并去掉原生滑块外观，让 .meow-tv-focus 的焦点环画在进度条上。
 * 不能改回很小的 opacity，那样焦点环也会一起变淡。
 */
html[data-tv='1'] .now-progress > input {
  opacity: 1;
  -webkit-appearance: none;
  appearance: none;
  margin: 0;
  padding: 0;
  border: 0;
  border-radius: 999px;
  background: transparent;
}
html[data-tv='1'] .now-progress > input::-webkit-slider-runnable-track {
  height: 100%;
  background: transparent;
}
html[data-tv='1'] .now-progress > input::-webkit-slider-thumb {
  -webkit-appearance: none;
  width: 1px;
  height: 1px;
  background: transparent;
}
.now-controls {
  display: grid;
  grid-template-columns: 1fr auto 1fr;
  align-items: center;
  gap: 0.6rem;
  margin: 0;
  min-height: 3.4rem;
}
.now-controls-side {
  display: flex;
  align-items: center;
  gap: 0.25rem;
  min-width: 0;
  flex-wrap: wrap;
  justify-content: flex-start;
}
.now-controls-side.end {
  justify-content: flex-end;
}
.now-controls .music-btn.ghost {
  min-height: 2.1rem;
  padding: 0 0.6rem;
  border-color: transparent;
  background: transparent;
  color: var(--color-ink-2);
  font-size: var(--fs-mini);
}
.now-controls .music-btn.ghost:hover {
  color: var(--color-ink);
  background: rgba(255, 255, 255, 0.06);
}
.now-controls .music-btn.ghost.on {
  color: var(--color-accent);
}
.now-transport {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 0.7rem;
}
.now-transport-btn {
  width: 2.7rem;
  height: 2.7rem;
  padding: 0;
  border-radius: 50%;
  border: 1px solid transparent;
  background: transparent;
  color: var(--color-ink);
  display: grid;
  place-items: center;
  cursor: pointer;
  transition: background-color 0.16s ease, opacity 0.16s ease, transform 0.12s ease;
}
.now-transport-btn svg {
  width: 1.35rem;
  height: 1.35rem;
  fill: currentColor;
  display: block;
}
.now-transport-btn:hover {
  background: rgba(255, 255, 255, 0.08);
}
.now-transport-btn:active {
  transform: scale(0.94);
}
.now-transport-btn:disabled {
  opacity: 0.55;
  cursor: default;
}
.now-transport-btn.primary {
  width: 3.5rem;
  height: 3.5rem;
  background: var(--color-accent);
  color: var(--color-on-accent);
  box-shadow: 0 16px 34px -16px var(--color-accent);
}
.now-transport-btn.primary:hover {
  background: var(--color-accent);
  opacity: 0.93;
}
.now-transport-btn.primary svg {
  width: 1.6rem;
  height: 1.6rem;
}
.now-transport-loading {
  font-size: var(--fs-lg);
  font-weight: 800;
  line-height: 1;
}
.now-dock-bottom {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.6rem 1rem;
  flex-wrap: wrap;
  min-height: 1.9rem;
}
.now-output-status {
  display: flex;
  align-items: center;
  gap: 0.4rem;
  flex-wrap: wrap;
  margin: 0;
  font-size: var(--fs-mini);
  color: var(--color-ink-2);
  min-width: 0;
}
.now-output-dot {
  width: 0.42rem;
  height: 0.42rem;
  border-radius: 50%;
  background: var(--color-accent);
  box-shadow: 0 0 0.55rem var(--color-accent);
  flex: 0 0 auto;
}
.now-output-status .music-btn.small {
  min-height: 1.75rem;
  padding: 0 0.55rem;
  font-size: var(--fs-mini);
  border-radius: 999px;
}
.now-volume {
  display: flex;
  align-items: center;
  gap: 0.45rem;
  margin: 0 0 0 auto;
  font-size: var(--fs-mini);
  color: var(--color-ink-3);
}
.now-volume input {
  flex: 0 0 auto;
  width: 8rem;
  max-width: 28vw;
  accent-color: var(--color-accent);
}
.speaker-modal-mask {
  z-index: 80;
}
.speaker-modal {
  width: 34rem;
}
.speaker-modal-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.6rem;
  margin-top: 0.9rem;
  font-size: var(--fs-mini);
  color: var(--color-ink-3);
}
.speaker-device-row {
  display: flex;
  align-items: center;
  gap: 0.6rem;
  width: 100%;
  box-sizing: border-box;
  margin-top: 0.5rem;
  padding: 0.6rem 0.75rem;
  border: 1px solid var(--color-line);
  border-radius: 0.8rem;
  background: rgba(255, 255, 255, 0.04);
  color: var(--color-ink);
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.speaker-device-row:hover,
.speaker-device-row.on {
  border-color: var(--color-accent);
  background: rgba(255, 255, 255, 0.07);
}
.speaker-device-name {
  font-size: var(--fs-base);
  font-weight: 600;
  color: var(--color-ink);
  overflow-wrap: anywhere;
}
.speaker-device-meta {
  margin-top: 0.15rem;
  font-size: var(--fs-mini);
  color: var(--color-ink-3);
  overflow-wrap: anywhere;
}
.speaker-device-pick {
  flex: 0 0 auto;
  font-size: var(--fs-mini);
  font-weight: 600;
  color: var(--color-accent);
}
.speaker-voice-box,
.speaker-config-box {
  margin-top: 0.9rem;
  padding-top: 0.85rem;
  border-top: 1px solid var(--border, rgba(255, 255, 255, 0.12));
}

.speaker-voice-log {
  margin-top: 0.7rem;
  padding: 0.65rem 0.75rem;
  border: 1px solid var(--color-line);
  border-radius: 0.65rem;
  background: rgba(0, 0, 0, 0.16);
}
.speaker-voice-log-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
  margin-bottom: 0.45rem;
}
.speaker-voice-log-head .music-btn {
  flex: 0 0 auto;
}
.speaker-voice-log-actions {
  display: flex;
  align-items: center;
  gap: 0.35rem;
  flex: 0 0 auto;
}
.speaker-voice-log-empty {
  margin: 0;
}
.speaker-voice-log-list {
  display: flex;
  flex-direction: column;
  gap: 0.35rem;
  max-height: 13rem;
  overflow-y: auto;
  padding-right: 0.15rem;
}
.speaker-voice-log-row {
  display: flex;
  align-items: flex-start;
  gap: 0.4rem;
  font-size: var(--fs-mini);
  line-height: 1.45;
  color: var(--color-ink-2);
}
.speaker-voice-log-time {
  flex: 0 0 auto;
  color: var(--color-ink-3);
  font-variant-numeric: tabular-nums;
}
.speaker-voice-log-tag {
  flex: 0 0 auto;
  padding: 0 0.35rem;
  border-radius: 0.3rem;
  border: 1px solid var(--color-line);
  color: var(--color-ink-3);
  font-size: 0.65rem;
  line-height: 1.45;
}
.speaker-voice-log-row.is-reply .speaker-voice-log-tag {
  border-color: var(--color-accent);
  color: var(--color-accent);
}
.speaker-voice-log-row.is-fail .speaker-voice-log-text {
  color: var(--color-error, #f87171);
}
.speaker-voice-log-row.is-muted .speaker-voice-log-text {
  color: var(--color-ink-3);
}
.speaker-voice-log-text {
  min-width: 0;
  overflow-wrap: anywhere;
}

.speaker-config-box .music-section-actions {
  margin-top: 0.45rem;
}

.speaker-audio-mode-row {
  align-items: center;
  gap: 0.5rem;
}

.speaker-qr-box {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 0.55rem;
  margin-top: 0.75rem;
  padding: 0.9rem;
  border: 1px dashed var(--color-line);
  border-radius: 0.8rem;
  text-align: center;
}
.speaker-qr {
  width: 12.5rem;
  height: 12.5rem;
  max-width: 100%;
  padding: 0.5rem;
  box-sizing: border-box;
  border-radius: 0.5rem;
  background: #fff;
  display: flex;
  align-items: center;
  justify-content: center;
}
.speaker-qr :deep(svg) {
  width: 100%;
  height: 100%;
  display: block;
}
.music-speaker-card .music-section-actions {
  flex-wrap: wrap;
}
.music-online-bar {
  display: flex;
  align-items: center;
  gap: 0.45rem;
  flex-wrap: wrap;
  min-height: 1.75rem;
}
.music-stat-chip {
  display: inline-flex;
  align-items: center;
  gap: 0.35rem;
  padding: 0.2rem 0.55rem;
  border-radius: 999px;
  border: 1px solid var(--color-line);
  background: var(--color-card);
  font-size: var(--fs-mini);
  color: var(--color-ink-2);
  white-space: nowrap;
}
.music-stat-chip::before {
  content: '';
  width: 0.42rem;
  height: 0.42rem;
  border-radius: 50%;
  background: var(--color-accent);
  flex: 0 0 auto;
}
.music-stat-chip b {
  color: var(--color-ink);
  font-variant-numeric: tabular-nums;
}
.music-stat-chip.st-itunes::before {
  background: #e8b25b;
}
.music-card-hint {
  margin: 0.25rem 0 0;
  max-width: 44rem;
}
.music-count-pill {
  display: inline-flex;
  align-items: center;
  padding: 0.2rem 0.55rem;
  border-radius: 999px;
  background: var(--color-surface);
  border: 1px solid var(--color-line);
  font-size: var(--fs-mini);
  color: var(--color-ink-2);
  white-space: nowrap;
  flex: 0 0 auto;
}
.music-runtime-note {
  margin: 0.6rem 0 0;
}
.music-lx-import {
  display: flex;
  flex-direction: column;
  gap: 0.55rem;
  margin-top: 0.65rem;
  padding: 0.7rem;
  border: 1px solid var(--color-line);
  border-radius: 0.85rem;
  background: var(--color-surface);
}
.music-mode-tabs {
  display: inline-flex;
  align-items: center;
  gap: 0.2rem;
  padding: 0.2rem;
  border-radius: 0.65rem;
  background: var(--color-field);
  align-self: flex-start;
  max-width: 100%;
  flex-wrap: wrap;
}
.music-mode-tab {
  border: 0;
  background: transparent;
  color: var(--color-ink-2);
  padding: 0.4rem 0.8rem;
  border-radius: 0.5rem;
  font-size: var(--fs-mini);
  cursor: pointer;
  white-space: nowrap;
  transition: background-color 0.16s ease, color 0.16s ease;
}
.music-mode-tab:hover {
  color: var(--color-ink);
}
.music-mode-tab.on {
  background: var(--color-accent);
  color: var(--color-on-accent);
  font-weight: 600;
}
.music-toolbar-tight {
  width: 100%;
}
.music-file-input {
  display: none;
}
.music-file-pick {
  display: flex;
  align-items: center;
  gap: 0.6rem;
  flex-wrap: wrap;
}
.music-file-preview {
  padding: 0.45rem 0.55rem;
  border-radius: 0.5rem;
  background: var(--color-field);
  border: 1px solid var(--color-line);
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: var(--fs-mini);
  color: var(--color-ink-3);
  line-height: 1.5;
  overflow: hidden;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
}
.music-import-result {
  font-size: var(--fs-mini);
  color: var(--color-accent);
  line-height: 1.5;
}
.music-lx-item {
  flex-wrap: wrap;
}
.music-lx-actions {
  display: flex;
  gap: 0.35rem;
  flex-wrap: wrap;
  justify-content: flex-end;
  margin-left: auto;
}
.music-diag-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 0.5rem;
  margin-top: 0.55rem;
}
.music-diag-cell {
  min-width: 0;
  padding: 0.55rem 0.65rem;
  border-radius: 0.65rem;
  background: var(--color-field);
  border: 1px solid var(--color-line);
}
.music-diag-cell span {
  display: block;
  font-size: var(--fs-mini);
  color: var(--color-ink-3);
  margin-bottom: 0.15rem;
}
.music-diag-cell b {
  display: block;
  font-size: var(--fs-sm);
  color: var(--color-ink);
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.music-diag-bad {
  color: #ff7b7b !important;
}
.music-diag-metrics {
  display: flex;
  flex-wrap: wrap;
  gap: 0.35rem 0.9rem;
  margin-top: 0.55rem;
  font-size: var(--fs-mini);
  color: var(--color-ink-3);
}
.music-diag-metrics b {
  color: var(--color-ink-2);
  font-variant-numeric: tabular-nums;
}
.music-diag-toggle {
  margin-top: 0.55rem;
}
/* ------------------------------------------------------------ 榜单 / 外部歌单导入 / 交互动效 */
.music-hero-ico.has-cover {
  position: relative;
  padding: 0;
  overflow: hidden;
  background: var(--color-field);
}
.music-hero-ico.has-cover img {
  position: absolute;
  top: 0;
  right: 0;
  bottom: 0;
  left: 0;
  z-index: 1;
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}
.music-rail-import-btn {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 0.35rem;
  width: 100%;
  box-sizing: border-box;
  min-height: 2.35rem;
  margin-top: 0.45rem;
  padding: 0 0.75rem;
  border: 1px dashed var(--color-line);
  border-radius: 0.7rem;
  background: transparent;
  color: var(--color-ink-2);
  font-size: var(--fs-mini);
  font-weight: 600;
  cursor: pointer;
  transition: border-color 0.16s ease, color 0.16s ease, background-color 0.16s ease;
}
.music-rail-import-btn:hover {
  border-color: var(--color-accent);
  color: var(--color-accent);
  background: var(--color-card);
}
.music-charts-page {
  gap: 0.7rem;
}
.music-chart-hero {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.8rem 1rem;
  flex-wrap: wrap;
  overflow: hidden;
  padding: 1.05rem 1.15rem;
  background: linear-gradient(120deg, var(--color-card), var(--color-surface));
}
.music-chart-hero::before {
  content: '';
  position: absolute;
  right: -2.5rem;
  top: -4rem;
  width: 11rem;
  height: 11rem;
  border-radius: 50%;
  background: var(--color-accent);
  opacity: 0.12;
  pointer-events: none;
}
.music-chart-hero-text {
  position: relative;
  z-index: 1;
  flex: 1;
  min-width: 12rem;
}
.music-chart-hero-title {
  margin: 0.12rem 0 0.3rem;
  font-size: var(--fs-title);
  font-weight: 800;
  letter-spacing: -0.01em;
  color: var(--color-ink);
  line-height: 1.25;
}
.music-chart-hero .music-hero-actions {
  z-index: 1;
}
.music-chart-pills {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 0.4rem;
}
.music-chart-pill {
  height: 2.15rem;
  padding: 0 0.95rem;
  border-radius: 999px;
  border: 1px solid var(--color-line);
  background: var(--color-card);
  color: var(--color-ink-2);
  font-size: var(--fs-mini);
  white-space: nowrap;
  cursor: pointer;
  transition: border-color 0.16s ease, color 0.16s ease, background-color 0.16s ease;
}
.music-chart-pill:hover {
  border-color: var(--color-accent);
  color: var(--color-ink);
}
.music-chart-pill.on {
  border-color: transparent;
  background: var(--color-accent);
  color: var(--color-on-accent);
  font-weight: 700;
}
.music-chart-list {
  padding: 0.25rem 0.85rem;
}
.music-chart-rank {
  flex: 0 0 auto;
  width: 1.9rem;
  text-align: center;
  font-size: var(--fs-sm);
  font-weight: 800;
  color: var(--color-ink-3);
  font-variant-numeric: tabular-nums;
}
.music-chart-rank.top {
  color: var(--color-accent);
  font-size: var(--fs-lg);
}
.music-lib-empty-actions {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 0.5rem;
  flex-wrap: wrap;
}
.music-rail-import-btn.primary {
  border-style: solid;
  border-color: var(--color-accent);
  color: var(--color-accent);
  background: var(--color-card);
  font-weight: 700;
}
.music-rail-import-btn.primary:hover {
  background: var(--color-card-hover);
  color: var(--color-accent);
}
.music-account-modal {
  width: 46rem;
  max-height: 88vh;
  overflow: auto;
}
.music-account-tabs {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
  flex-wrap: wrap;
  margin-bottom: 0.4rem;
}
.music-account-state-pill {
  font-size: var(--fs-mini);
  padding: 0.18rem 0.62rem;
  border-radius: 999px;
  border: 1px solid var(--color-line);
  color: var(--color-ink-3);
  white-space: nowrap;
}
.music-account-state-pill.on {
  color: var(--color-accent);
  border-color: var(--color-accent);
}
.music-account-hint {
  margin: 0 0 0.25rem;
  line-height: 1.65;
}
.music-account-err {
  margin: 0.1rem 0 0.25rem;
}
.music-account-title {
  font-size: var(--fs-sm);
  font-weight: 700;
  color: var(--color-ink);
}
.music-account-login {
  display: flex;
  flex-direction: column;
  gap: 0.55rem;
}
.music-account-qr-row {
  display: flex;
  align-items: center;
  gap: 1rem;
  padding: 0.65rem;
  border: 1px solid var(--color-line);
  border-radius: 0.9rem;
  background: var(--color-surface);
}
.music-account-qr {
  flex: 0 0 auto;
  width: 10.5rem;
  height: 10.5rem;
  padding: 0.45rem;
  box-sizing: border-box;
  border-radius: 0.85rem;
  background: #fff;
  display: grid;
  place-items: center;
  overflow: hidden;
}
.music-account-qr :deep(svg),
.music-account-qr img {
  width: 100%;
  height: 100%;
  display: block;
  object-fit: contain;
}
.music-account-qr img {
  image-rendering: pixelated;
}
.music-account-qr-copy {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 0.45rem;
}
.music-account-qr-copy .music-note {
  margin: 0;
  line-height: 1.6;
}
.music-account-qr-status {
  margin: 0;
  min-height: 1.2em;
  font-size: var(--fs-mini);
  color: var(--color-accent);
}
.music-account-qr-status.expired,
.music-account-qr-status.error {
  color: #ff7b7b;
}
.music-account-qr-status.scanned {
  color: var(--color-ink-2);
}
.music-account-divider {
  display: flex;
  align-items: center;
  gap: 0.6rem;
  color: var(--color-ink-3);
  font-size: var(--fs-mini);
}
.music-account-divider::before,
.music-account-divider::after {
  content: '';
  flex: 1;
  height: 1px;
  background: var(--color-line);
}
.music-account-cookie {
  display: flex;
  flex-direction: column;
  gap: 0.4rem;
}
.music-account-cookie .music-note {
  margin: 0;
  line-height: 1.6;
}
.music-account-cookie .music-textarea {
  min-height: 3.4rem;
}
.music-account-cookie-actions {
  justify-content: flex-end;
}
.music-account-current {
  display: flex;
  align-items: center;
  gap: 0.6rem;
  flex-wrap: wrap;
  padding: 0.6rem 0.7rem;
  border: 1px solid var(--color-line);
  border-radius: 0.85rem;
  background: var(--color-surface);
}
.music-account-avatar {
  flex: 0 0 auto;
  width: 2.5rem;
  height: 2.5rem;
  border-radius: 50%;
  overflow: hidden;
  display: grid;
  place-items: center;
  background: var(--color-accent);
  color: var(--color-on-accent);
  font-weight: 800;
}
.music-account-avatar img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}
.music-account-current-text {
  min-width: 8rem;
}
.music-account-name {
  font-size: var(--fs-sm);
  font-weight: 700;
  color: var(--color-ink);
  word-break: break-word;
}
.music-account-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
  flex-wrap: wrap;
}
.music-account-playlists {
  display: flex;
  flex-direction: column;
  gap: 0.4rem;
  max-height: 22rem;
  overflow: auto;
  padding-right: 0.15rem;
}
.music-account-pl {
  display: flex;
  align-items: center;
  gap: 0.6rem;
  width: 100%;
  box-sizing: border-box;
  padding: 0.45rem 0.55rem;
  border: 1px solid var(--color-line);
  border-radius: 0.75rem;
  background: var(--color-surface);
  color: var(--color-ink);
  text-align: left;
  font: inherit;
  cursor: pointer;
  transition: border-color 0.16s ease, background-color 0.16s ease;
}
.music-account-pl:hover {
  border-color: var(--color-accent);
}
.music-account-pl.on {
  border-color: var(--color-accent);
  background: var(--color-card-hover);
}
.music-account-check {
  flex: 0 0 auto;
  width: 1.25rem;
  height: 1.25rem;
  display: grid;
  place-items: center;
  border-radius: 0.35rem;
  border: 1px solid var(--color-line);
  color: var(--color-on-accent);
  font-size: 0.8rem;
  font-weight: 800;
  line-height: 1;
}
.music-account-pl.on .music-account-check {
  background: var(--color-accent);
  border-color: transparent;
}
.music-account-pl-cover {
  flex: 0 0 auto;
  width: 2.45rem;
  height: 2.45rem;
  border-radius: 0.55rem;
  overflow: hidden;
  display: grid;
  place-items: center;
  background: var(--color-field);
  color: var(--color-ink-3);
}
.music-account-pl-cover img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}
.music-account-pl-main {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 0.12rem;
}
.music-account-pl-name {
  font-size: var(--fs-sm);
  font-weight: 600;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.music-account-pl-sub {
  font-size: var(--fs-mini);
  color: var(--color-ink-3);
}
.music-account-footer {
  display: flex;
  align-items: center;
  gap: 0.6rem;
  flex-wrap: wrap;
  margin-top: 0.2rem;
  padding-top: 0.55rem;
  border-top: 1px solid var(--color-line);
}
.music-account-footer .music-note {
  flex: 1;
  min-width: 10rem;
  margin: 0;
  line-height: 1.5;
}
.music-import-modal {
  width: 35rem;
}
.music-import-hint {
  margin: 0.15rem 0 0.8rem;
  line-height: 1.7;
}
.music-import-hint b {
  color: var(--color-ink-2);
}
.music-import-platforms {
  margin-bottom: 0.7rem;
}
.music-import-input {
  width: 100%;
  box-sizing: border-box;
}
.music-import-examples {
  margin: 0.45rem 0 0.15rem;
  line-height: 1.6;
}
.music-import-actions {
  margin-top: 0.85rem;
  justify-content: flex-end;
}
@keyframes music-fade-up {
  from { opacity: 0; transform: translateY(8px); }
  to { opacity: 1; transform: none; }
}
@keyframes music-pop-in {
  from { opacity: 0; transform: translateY(10px) scale(0.985); }
  to { opacity: 1; transform: none; }
}
@keyframes music-mask-in {
  from { opacity: 0; }
  to { opacity: 1; }
}
@keyframes music-toast-in {
  from { opacity: 0; transform: translateX(-50%) translateY(8px); }
  to { opacity: 1; transform: translateX(-50%); }
}
.music-section {
  animation: music-fade-up 0.22s ease both;
}
.music-modal-mask,
.now-mask {
  animation: music-mask-in 0.16s ease both;
}
.music-modal,
.now-panel {
  animation: music-pop-in 0.22s cubic-bezier(0.2, 0.8, 0.2, 1) both;
}
.music-toast {
  animation: music-toast-in 0.2s ease both;
}
.music-row {
  transition: background-color 0.16s ease;
}
/* 列表整行可点播放；播放台队列行不整行触发，保持默认指针 */
.music-list .music-row,
.music-lib-tracks .music-row {
  cursor: pointer;
}
.music-row:hover {
  background-color: var(--color-card-hover);
}
.music-row-play,
.music-icon-btn,
.music-btn,
.music-tab {
  transition-property: background-color, border-color, color, opacity, transform, box-shadow;
  transition-duration: 0.16s;
  transition-timing-function: ease;
}
@media (prefers-reduced-motion: reduce) {
  .music-section,
  .music-modal-mask,
  .now-mask,
  .music-modal,
  .now-panel,
  .music-toast {
    animation: none !important;
  }
  .music-row,
  .music-row-play,
  .music-icon-btn,
  .music-btn,
  .music-tab,
  .music-overview-card,
  .music-chart-pill {
    transition: none !important;
  }
}
.music-toast {
  position: fixed;
  left: 50%;
  bottom: 5.6rem;
  transform: translateX(-50%);
  z-index: 80;
  background: rgba(0, 0, 0, 0.86);
  color: #fff;
  padding: 0.55rem 1rem;
  border-radius: 999px;
  font-size: var(--fs-sm);
  max-width: 86vw;
  text-align: center;
}
@media (max-width: 720px) {
  .music-diag-grid {
    grid-template-columns: 1fr;
  }
  .music-lx-actions {
    width: 100%;
    justify-content: flex-start;
    margin-left: 0;
  }
  .music-input-name {
    max-width: none;
    flex: 1 1 100%;
  }
  /* 竖屏：头部分两行且 tabs 横向滚动；列表触控目标放大、隐藏次要序号 */
  .music-page {
    /* 音乐页隐藏了底部 tabbar，只给贴底的迷你播放条留高度 */
    padding: 0 0.75rem calc(5.2rem + env(safe-area-inset-bottom));
  }
  .music-head {
    position: sticky;
    top: 0;
    z-index: 20;
    margin: 0 -0.75rem 0.6rem;
    padding: 0.45rem 0.75rem 0.55rem;
    padding-top: calc(0.45rem + env(safe-area-inset-top));
    background: var(--color-base);
    border-bottom: 1px solid var(--color-line);
    box-shadow: none;
    flex-wrap: wrap;
    gap: 0.45rem;
  }
  .music-head-title {
    flex: 1;
    min-width: 0;
    font-size: var(--fs-lg);
  }
  .music-logo {
    width: 1.9rem;
    height: 1.9rem;
    border-radius: 0.62rem;
  }
  .music-tabs {
    order: 3;
    width: 100%;
    margin-left: 0;
    flex-wrap: nowrap;
    overflow-x: auto;
    -webkit-overflow-scrolling: touch;
    scrollbar-width: none;
    gap: 0.25rem;
    padding: 0.2rem;
    border-radius: 0.85rem;
  }
  .music-tabs::-webkit-scrollbar {
    display: none;
  }
  .music-tab {
    flex: 0 0 auto;
    min-height: 2.35rem;
    padding: 0.45rem 0.6rem;
  }
  /* 竖屏 440dp：6 个分区能一屏排下，不把「来源与设置」裁到边缘外 */
  .music-tabs {
    justify-content: space-between;
  }
  .music-section-head > div:first-child {
    flex: 1 1 100%;
  }
  .music-section-head > .music-section-actions {
    width: 100%;
    justify-content: flex-start;
  }
  .music-exit {
    height: 2.35rem;
    padding: 0 0.8rem;
  }
  .music-toolbar {
    gap: 0.45rem;
  }
  .music-toolbar .music-input.grow {
    flex: 1 1 100%;
  }
  .music-toolbar .music-select {
    flex: 1 1 calc(50% - 0.225rem);
    max-width: none;
    min-width: 0;
  }
  .music-toolbar > .music-btn {
    flex: 1 1 100%;
    min-height: 2.7rem;
  }
  .music-input,
  .music-select,
  .music-btn {
    min-height: 2.7rem;
    font-size: var(--fs-sm);
  }
  .music-btn.small {
    min-height: 2.2rem;
  }
  .music-list {
    padding: 0.15rem 0.55rem;
  }
  .music-row {
    padding: 0.55rem 0.1rem;
    gap: 0.4rem;
  }
  .music-row-play {
    width: 2.5rem;
    height: 2.5rem;
    font-size: var(--fs-sm);
  }
  .music-icon-btn {
    width: 2.45rem;
    height: 2.45rem;
  }
  .music-row-index {
    display: none;
  }
  .music-cover-sm {
    width: 2.55rem;
    height: 2.55rem;
  }
  .music-row-dur {
    display: none;
  }
  .music-btn:active,
  .music-tab:active,
  .music-row-play:active,
  .music-icon-btn:active {
    transform: scale(0.95);
  }

  /* Now Playing 竖屏底部抽屉 */
  .music-modal-mask,
  .now-mask {
    padding: 0;
    align-items: flex-end;
  }
  .now-panel {
    width: 100%;
    max-width: none;
    height: 92vh;
    max-height: 92vh;
    border-radius: 1.2rem 1.2rem 0 0;
    padding: 0;
  }
  .now-head {
    padding: 0.85rem 1rem 0.2rem;
  }
  .now-close {
    min-height: 2.3rem;
  }
  .now-body {
    display: flex;
    flex-direction: column;
    gap: 0.55rem;
    padding: 0.25rem 0.9rem 0.5rem;
  }
  .now-left {
    flex: 0 0 auto;
    flex-direction: row;
    align-items: center;
    text-align: left;
    gap: 0.75rem;
  }
  .now-cover {
    width: 5.2rem;
    height: 5.2rem;
    margin: 0;
    border-radius: 0.9rem;
  }
  .now-cover-icon {
    font-size: 2.3rem;
  }
  .now-meta {
    margin-top: 0;
    flex: 1;
    min-width: 0;
  }
  .now-title {
    font-size: var(--fs-lg);
    -webkit-line-clamp: 2;
  }
  .now-artist {
    font-size: var(--fs-sm);
    margin-top: 0.2rem;
  }
  .now-source {
    margin-top: 0.3rem;
    font-size: 0.65rem;
  }
  .now-right {
    flex: 1;
    padding: 0.55rem 0.7rem 0.45rem;
  }
  .now-tabs {
    gap: 0.2rem;
    flex-wrap: wrap;
  }
  .now-tab {
    padding: 0.34rem 0.65rem;
    font-size: var(--fs-mini);
  }
  .now-lyrics-tools {
    width: 100%;
    margin-left: 0;
    justify-content: flex-end;
    flex-wrap: wrap;
  }
  .now-lyrics {
    padding: 0.65rem 0.2rem 0.9rem;
  }
  .now-lyric-line {
    line-height: 1.8;
  }
  .now-queue-list .music-row {
    padding: 0.4rem 0.25rem;
  }
  .now-dock {
    padding: 0.45rem 0.9rem calc(0.75rem + env(safe-area-inset-bottom));
  }
  .now-progress-row {
    margin: 0;
  }
  .now-controls {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.25rem;
    min-height: 3rem;
  }
  .now-controls-side {
    flex: 1 1 0;
    gap: 0.1rem;
  }
  .now-controls .music-btn.ghost {
    padding: 0 0.4rem;
    font-size: 0.68rem;
  }
  .now-transport {
    gap: 0.3rem;
  }
  .now-transport-btn {
    width: 2.3rem;
    height: 2.3rem;
  }
  .now-transport-btn.primary {
    width: 3rem;
    height: 3rem;
  }
  .now-dock-bottom {
    gap: 0.35rem;
  }
  .now-output-status {
    font-size: 0.68rem;
  }
  .now-volume input {
    width: 5.2rem;
  }
}

/* 大屏 / TV：10-foot 可读性与遥控焦点目标 */
html[data-tv='1'] .music-page {
  padding: 0 1rem 5.8rem;
}
html[data-tv='1'] .music-head {
  margin-bottom: 0.5rem;
  padding: 0.55rem 1rem 0.42rem;
}
/* 竖屏 TV 壳：老 WebView 不认 env()，改用原生注入的挖孔高度，状态栏与头部内容都不进刘海 */
@media (orientation: portrait) {
  html[data-tv='1'] .music-head {
    padding-top: calc(0.55rem + var(--meow-safe-top, 0px));
  }
}
html[data-tv='1'] .music-logo {
  width: 2.35rem;
  height: 2.35rem;
  border-radius: 0.8rem;
}
html[data-tv='1'] .music-tab {
  min-height: 2.55rem;
  padding: 0.52rem 1.05rem;
  font-size: var(--fs-sm);
}
html[data-tv='1'] .music-section {
  gap: 0.65rem;
}
html[data-tv='1'] .music-input,
html[data-tv='1'] .music-select,
html[data-tv='1'] .music-textarea {
  min-height: 2.75rem;
  padding: 0.6rem 0.85rem;
  font-size: var(--fs-sm);
}
html[data-tv='1'] .music-textarea {
  min-height: 7rem;
}
html[data-tv='1'] .music-btn {
  min-height: 2.7rem;
  padding: 0.58rem 0.95rem;
  font-size: var(--fs-sm);
}
html[data-tv='1'] .music-btn.small {
  min-height: 2.25rem;
  padding: 0.38rem 0.68rem;
  font-size: var(--fs-mini);
}
html[data-tv='1'] .music-icon-btn {
  width: 2.55rem;
  height: 2.55rem;
  font-size: var(--fs-md);
}
html[data-tv='1'] .music-row {
  padding: 0.6rem 0.35rem;
  gap: 0.65rem;
}
html[data-tv='1'] .music-row-play {
  width: 2.55rem;
  height: 2.55rem;
  font-size: var(--fs-sm);
}
html[data-tv='1'] .music-cover-sm {
  width: 2.65rem;
  height: 2.65rem;
}
html[data-tv='1'] .music-list {
  padding: 0.25rem 0.85rem;
}
html[data-tv='1'] .music-rail-nav {
  min-height: 2.75rem;
  padding: 0.55rem 0.6rem;
}
html[data-tv='1'] .music-rail-create .music-input,
html[data-tv='1'] .music-rail-create .music-btn {
  min-height: 2.6rem;
}
html[data-tv='1'] .music-online-hero {
  padding: 1.8rem 1.4rem;
}
html[data-tv='1'] .card-panel {
  padding: 0.85rem 1rem;
}
html[data-tv='1'] .music-mode-tab {
  min-height: 2.25rem;
  padding: 0.38rem 0.85rem;
  font-size: var(--fs-mini);
}
html[data-tv='1'] .music-lx-import {
  padding: 0.65rem;
}
html[data-tv='1'] .music-lx-actions {
  gap: 0.35rem;
}
html[data-tv='1'] .music-diag-logs {
  max-height: 5.4rem;
}
html[data-tv='1'] .music-overview-card {
  min-height: 11rem;
  padding: 1rem 1.1rem 0.9rem;
}
html[data-tv='1'] .music-overview-title {
  font-size: var(--fs-lg);
}
html[data-tv='1'] .now-panel {
  width: 82rem;
  max-width: 100%;
  height: 86vh;
  max-height: 90vh;
  padding: 0;
}
/* 半透明遮罩在电视上会透出底部迷你条和 AI 悬浮球，加深到接近纯色 */
html[data-tv='1'] .now-mask {
  background: rgba(4, 6, 10, 0.88);
}
html[data-tv='1'] .now-tab:not(.on),
html[data-tv='1'] .now-lyrics-tools .music-btn:not(:disabled),
html[data-tv='1'] .now-progress-row {
  color: var(--color-ink-2);
}
html[data-tv='1'] .now-progress {
  height: 1.9rem;
}
html[data-tv='1'] .now-head {
  padding: 0.9rem 1.5rem 0.15rem;
}
html[data-tv='1'] .now-body {
  grid-template-columns: 36% minmax(0, 1fr);
  gap: 1.5rem;
  padding: 0.35rem 1.5rem 0.65rem;
}
html[data-tv='1'] .now-cover {
  width: 15rem;
  height: 15rem;
}
html[data-tv='1'] .now-cover-icon {
  font-size: 4rem;
}
html[data-tv='1'] .now-title {
  font-size: var(--fs-title);
}
html[data-tv='1'] .now-lyrics {
  padding: 0.9rem 0.35rem 1.3rem;
}
html[data-tv='1'] .now-dock {
  padding: 0.5rem 1.5rem 0.85rem;
}
html[data-tv='1'] .now-controls {
  gap: 0.6rem;
  min-height: 3.3rem;
}
html[data-tv='1'] .now-transport-btn {
  width: 2.75rem;
  height: 2.75rem;
}
html[data-tv='1'] .now-transport-btn.primary {
  width: 3.5rem;
  height: 3.5rem;
}
html[data-tv='1'] .music-chart-pill {
  min-height: 2.55rem;
  padding: 0 1.05rem;
  font-size: var(--fs-sm);
}
html[data-tv='1'] .music-chart-hero {
  padding: 1.1rem 1.25rem;
}
html[data-tv='1'] .music-chart-rank {
  width: 2.25rem;
  font-size: var(--fs-base);
}
html[data-tv='1'] .music-chart-rank.top {
  font-size: var(--fs-title);
}
html[data-tv='1'] .music-rail-import-btn {
  min-height: 2.65rem;
  font-size: var(--fs-sm);
}
html[data-tv='1'] .music-import-modal {
  width: 40rem;
}
html[data-tv='1'] .music-account-modal {
  width: 48rem;
}
html[data-tv='1'] .music-account-pl,
html[data-tv='1'] .music-account-current .music-btn {
  min-height: 2.6rem;
}
@media (max-width: 720px) {
  .music-account-modal {
    width: 100%;
    max-height: 92vh;
  }
  .music-account-qr-row {
    flex-direction: column;
    align-items: flex-start;
  }
  .music-account-qr {
    align-self: center;
  }
  .music-account-current .music-btn {
    min-height: 2.4rem;
  }
  .music-account-footer .music-btn {
    flex: 1 1 100%;
    min-height: 2.7rem;
  }
  .music-account-playlists {
    max-height: 38vh;
  }
}
@media (max-width: 720px) {
  .music-rail-import-btn {
    min-height: 2.75rem;
    font-size: var(--fs-sm);
  }
  .music-chart-hero {
    padding: 0.9rem 0.95rem;
  }
  .music-chart-hero-title {
    font-size: var(--fs-lg);
  }
  .music-chart-hero .music-hero-actions {
    width: 100%;
  }
  .music-chart-hero .music-hero-actions .music-btn {
    flex: 1 1 auto;
  }
  .music-chart-pills {
    flex-wrap: nowrap;
    overflow-x: auto;
    -webkit-overflow-scrolling: touch;
    scrollbar-width: none;
    padding-bottom: 0.15rem;
  }
  .music-chart-pills::-webkit-scrollbar {
    display: none;
  }
  .music-chart-pill {
    flex: 0 0 auto;
    height: 2.4rem;
  }
  .music-chart-list {
    padding: 0.15rem 0.55rem;
  }
  .music-chart-rank {
    width: 1.55rem;
    font-size: var(--fs-mini);
  }
  .music-chart-rank.top {
    font-size: var(--fs-base);
  }
  .music-import-modal {
    width: 100%;
  }
  .music-import-platforms {
    display: flex;
    flex-wrap: wrap;
  }
  .music-import-actions .music-btn {
    flex: 1 1 auto;
    min-height: 2.7rem;
  }
}

/* ------------------------------------------------------------ 曲库增强 / 来源片库 / 下载 / 歌词 */
.music-group-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(9.5rem, 1fr));
  gap: 0.75rem;
}
.music-group-card {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 0.25rem;
  padding: 0.65rem;
  border: 1px solid var(--color-line);
  border-radius: 0.9rem;
  background: var(--color-surface);
  color: var(--color-ink);
  text-align: left;
  cursor: pointer;
  transition: border-color 0.18s ease, transform 0.18s ease;
}
.music-group-card:hover {
  border-color: var(--color-accent);
  transform: translateY(-1px);
}
.music-group-cover {
  width: 100%;
  aspect-ratio: 1 / 1;
  border-radius: 0.7rem;
  overflow: hidden;
  background: rgba(255, 255, 255, 0.05);
  display: grid;
  place-items: center;
  color: var(--color-accent);
  font-size: 1.5rem;
}
.music-group-cover img {
  width: 100%;
  height: 100%;
  object-fit: cover;
}
.music-group-name {
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-weight: 600;
}
.music-group-go {
  color: var(--color-accent);
  font-size: var(--fs-mini);
}
.music-batch-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.5rem;
  padding: 0.55rem 0.75rem;
  margin-bottom: 0.6rem;
}
.music-batch-head {
  display: flex;
  align-items: center;
  gap: 0.6rem;
  padding: 0.35rem 0.5rem 0.5rem;
}
.music-row-check {
  display: grid;
  place-items: center;
  width: 1.6rem;
  flex: 0 0 auto;
}
.music-row-check input {
  width: 1rem;
  height: 1rem;
  accent-color: var(--color-accent);
}
.music-row.selected {
  background: rgba(45, 212, 191, 0.08);
}
.music-online-quick-label {
  margin-top: 0.75rem;
  color: var(--color-ink-dim);
  font-size: var(--fs-mini);
}
.music-quick-chip.ghost {
  background: transparent;
}
.music-recommend {
  margin-top: 1rem;
  padding-top: 0.85rem;
  border-top: 1px solid var(--color-line);
}
.music-recommend-head {
  display: flex;
  align-items: baseline;
  gap: 0.6rem;
  margin-bottom: 0.55rem;
}
.music-recommend-list {
  display: flex;
  gap: 0.6rem;
  overflow-x: auto;
  padding-bottom: 0.25rem;
}
.music-recommend-item {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  gap: 0.5rem;
  width: 13rem;
  padding: 0.45rem;
  border: 1px solid var(--color-line);
  border-radius: 0.8rem;
  background: var(--color-surface);
  color: var(--color-ink);
  text-align: left;
  cursor: pointer;
}
.music-recommend-cover {
  width: 2.6rem;
  height: 2.6rem;
  flex: 0 0 auto;
  border-radius: 0.5rem;
  overflow: hidden;
  display: grid;
  place-items: center;
  background: rgba(255, 255, 255, 0.06);
  color: var(--color-accent);
}
.music-recommend-cover img {
  width: 100%;
  height: 100%;
  object-fit: cover;
}
.music-recommend-text {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 0.1rem;
}
.music-recommend-text b,
.music-recommend-text small {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.music-recommend-text small {
  color: var(--color-ink-dim);
  font-size: var(--fs-mini);
}
.music-download-usage {
  margin: 0.4rem 0 0.65rem;
}
.music-download-bar {
  display: block;
  height: 0.32rem;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.08);
  overflow: hidden;
}
.music-download-bar i {
  display: block;
  height: 100%;
  border-radius: 999px;
  background: var(--color-accent);
  transition: width 0.2s ease;
}
.music-download-item {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.65rem;
  padding: 0.65rem 0;
  border-bottom: 1px solid var(--color-line);
}
.music-download-main {
  flex: 1 1 12rem;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 0.3rem;
}
.music-download-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 0.4rem;
  align-items: center;
}
.music-quota-input {
  width: 5.5rem;
  min-width: 4.5rem;
}
.music-library-health {
  margin: 0.8rem 0;
  padding: 0.7rem;
  border: 1px solid var(--color-line);
  border-radius: 0.75rem;
  background: rgba(255, 255, 255, 0.02);
}
.music-resolver-health {
  margin-top: 0.65rem;
  padding-top: 0.55rem;
  border-top: 1px solid var(--color-line);
  display: flex;
  flex-direction: column;
  gap: 0.35rem;
}
.music-resolver-health-row {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  font-size: var(--fs-mini);
  color: var(--color-ink-dim);
}
.music-source-modal {
  width: 44rem;
  max-width: 94vw;
  max-height: 88vh;
  overflow-y: auto;
}
.music-source-top-actions {
  margin: 0.6rem 0;
}
.music-source-lib-list,
.music-source-dir-list {
  display: flex;
  flex-direction: column;
  gap: 0.35rem;
  margin: 0.5rem 0;
  max-height: 12rem;
  overflow-y: auto;
}
.music-source-lib-item,
.music-source-dir-item {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  width: 100%;
  padding: 0.55rem 0.65rem;
  border: 1px solid var(--color-line);
  border-radius: 0.65rem;
  background: var(--color-surface);
  color: var(--color-ink);
  text-align: left;
  cursor: pointer;
}
.music-source-lib-item small {
  display: block;
  color: var(--color-ink-dim);
  font-size: var(--fs-mini);
}
.music-source-lib-item.on {
  border-color: var(--color-accent);
}
.music-source-crumbs {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.35rem;
  font-size: var(--fs-mini);
}
.music-source-add-row {
  display: flex;
  flex-wrap: wrap;
  gap: 0.5rem;
  align-items: center;
  margin-top: 0.5rem;
}
.now-lyric-line {
  cursor: pointer;
}
.now-lyric-line .word-on {
  color: var(--color-accent);
}
.now-lyric-translation {
  display: block;
  margin-top: 0.2rem;
  font-size: 0.85em;
  opacity: 0.72;
}
.now-comments {
  max-height: 22rem;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 0.55rem;
}
.now-comment-item {
  padding: 0.55rem 0.65rem;
  border: 1px solid var(--color-line);
  border-radius: 0.7rem;
  background: rgba(255, 255, 255, 0.025);
}
.now-comment-head {
  display: flex;
  justify-content: space-between;
  gap: 0.5rem;
  color: var(--color-ink-dim);
  font-size: var(--fs-mini);
}
.now-comment-text {
  margin-top: 0.3rem;
  white-space: pre-wrap;
  word-break: break-word;
}
.lyric-full-mask {
  position: fixed;
  z-index: 1200;
  left: 0;
  top: 0;
  right: 0;
  bottom: 0;
  background: rgba(4, 8, 12, 0.88);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 1rem;
}
.lyric-full-panel {
  width: 52rem;
  max-width: 94vw;
  max-height: 88vh;
  display: flex;
  flex-direction: column;
  padding: 1rem;
  border: 1px solid var(--color-line);
  border-radius: 1rem;
  background: var(--color-surface);
}
.lyric-full-lines {
  margin-top: 0.75rem;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 0.25rem;
}
.lyric-full-line {
  display: block;
  width: 100%;
  padding: 0.55rem 0.5rem;
  border: 0;
  background: transparent;
  color: var(--color-ink-dim);
  text-align: center;
  font-size: 1.15rem;
  line-height: 1.5;
  cursor: pointer;
}
.lyric-full-line small {
  display: block;
  margin-top: 0.15rem;
  font-size: 0.78em;
  opacity: 0.75;
}
.lyric-full-line.passed {
  opacity: 0.45;
}
.lyric-full-line.active {
  color: var(--color-accent);
  font-size: 1.35rem;
  font-weight: 700;
  opacity: 1;
}
@media (max-width: 720px) {
  /* TV 壳的手机竖屏（HTML data-tv=1 且 data-form=phone）沿用更紧凑的分区标签，6 个一屏排下 */
  html[data-tv='1'] .music-tab {
    padding: 0.45rem 0.6rem;
  }
}
</style>