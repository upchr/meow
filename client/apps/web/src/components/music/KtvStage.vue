<script setup lang="ts">
/**
 * TV/大屏 KTV 房间舞台：
 * - 创建/恢复房间，调用 TV 原生 LAN 桥（如果存在）拿手机可达地址
 * - 轮询房间快照，应用宿主的播放意图（播放/暂停/seek/原伴唱/音量）
 * - 播放端只负责实际播放与回报进度；队列由宿主权威维护
 * - 手机遥控页由宿主 `/ktv/remote` 提供，二维码用本地生成 SVG
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRoute } from 'vue-router'
import { qrSvg as makeQrSvg } from '@/utils/qr'
import { apiBase, tauriInvoke } from '@/api'
import { isDesktopShell } from '@/api/appUpdate'
import {
  buildRemoteUrl,
  closeKtvRoom,
  createKtvRoom,
  fetchKtvCharts,
  fetchKtvLibrary,
  fetchKtvVideos,
  toggleKtvFavorite,
  getKtvRoom,
  ktvCommand,
  searchKtvSongs,
  type KtvDanmaku,
  type KtvLibraryItem,
  type KtvOnlineTrack,
  type KtvRoom,
  type KtvQueueEntry,
  type KtvSongItem,
} from '@/api/ktv'
import { fetchLyrics, fetchTrack, musicStreamUrl, onlineResolve, type MusicTrack } from '@/api/music'
import { isTvShell } from '@/compat/shell'
import { DanmakuRenderer, type Danmu } from '@/components/player/danmaku'
import KtvRemotePanel from '@/components/music/KtvRemotePanel.vue'
import PillSelect from '@/components/common/PillSelect.vue'
import { findActiveLineIndex, formatTime, parseLyrics, type LyricLine } from '@/utils/lyrics'

const emit = defineEmits<{ (e: 'openGuide'): void }>()

const SESSION_KEY = 'meow.ktv.host'

const room = ref<KtvRoom | null>(null)
const playerToken = ref('')
const roomName = ref('Meow KTV 房间')
const busy = ref(false)
const error = ref('')
const toastMsg = ref('')
const remoteBase = ref('')
const remoteUrl = ref('')
const qrSvg = ref('')
const notesSeenAt = ref(0)

const audioEl = ref<HTMLAudioElement | null>(null)
const videoEl = ref<HTMLVideoElement | null>(null)
/** 在线去人声使用 Web Audio 后会永久接管媒体元素；退出/切换时换新元素才能彻底解绑 */
const audioElKey = ref(0)
const videoElKey = ref(0)
const mediaKind = ref<'audio' | 'mv'>('audio')
const currentEntryId = ref('')
const currentDetail = ref<MusicTrack | null>(null)
const originalTrack = ref<MusicTrack | null>(null)
const accompanimentTrack = ref<MusicTrack | null>(null)
const appliedVocal = ref<'original' | 'accompaniment'>('original')
const lyrics = ref<LyricLine[]>([])
const activeLine = ref(-1)
const positionMs = ref(0)
const durationMs = ref(0)
const needsTap = ref(false)
const mediaError = ref('')
const uploading = ref(false)
const stageEl = ref<HTMLElement | null>(null)
const fullscreen = ref(typeof document !== 'undefined' && !!document.fullscreenElement)
const pseudoFs = ref(false)
const isFullscreen = computed(() => fullscreen.value || pseudoFs.value)
/** 全屏时是否是我们把界面转了横屏（退出全屏要转回竖屏，对齐 VideoPlayer） */
let rotatedByFs = false
function shellSetOrientation(mode: 'landscape' | 'portrait') {
  const tv = (window as unknown as { meowTv?: { setOrientation?: (m: string) => void } }).meowTv
  if (tv && typeof tv.setOrientation === 'function') tv.setOrientation(mode)
  const ios = (window as unknown as { meowIos?: { setOrientation?: (m: string) => void } }).meowIos
  if (ios && typeof ios.setOrientation === 'function') ios.setOrientation(mode)
}
async function lockLandscapeQuietly() {
  const so = screen.orientation as (ScreenOrientation & { lock?: (o: string) => Promise<void> }) | undefined
  if (!so?.lock) return
  try {
    await so.lock('landscape')
  } catch {
    /* 未全屏 / 浏览器不支持：由原生桥或用户手动旋转处理 */
  }
}
function restoreFsOrientation() {
  if (!rotatedByFs) return
  rotatedByFs = false
  shellSetOrientation('portrait')
}
const danmakuEnabled = ref(true)
const queueOpen = ref(false)
const dmHostEl = ref<HTMLElement | null>(null)

interface KtvPickerRow {
  key: string
  kind: 'local' | 'online' | 'video'
  title: string
  artists: string[]
  subtitle: string
  badge: string
  cover: string
  trackId: string
  lang?: string
  online?: KtvOnlineTrack
}

const pickerOpen = ref(false)
const remoteOpen = ref(false)
const pickerTab = ref('video')
const VIDEO_TAB = { id: 'video', name: 'KTV 视频' }
const FAV_TAB = { id: 'favorites', name: 'KTV 收藏' }
const HISTORY_TAB = { id: 'history', name: '已唱' }
const LOCAL_TAB = { id: 'local', name: '本地曲库' }
const pickerTabs = ref<{ id: string; name: string }[]>([VIDEO_TAB, FAV_TAB, HISTORY_TAB, LOCAL_TAB])
/** 本次点歌台会话里已点的曲目（key → 次数），按钮上直接显示已点状态 */
const pickerPicked = ref<Record<string, number>>({})
const pickerLang = ref('')
const pickerArtist = ref('')
const PICKER_LANG_OPTIONS = [
  { value: '', label: '全部语种' },
  { value: '国语', label: '国语' },
  { value: '粤语', label: '粤语' },
  { value: '闽南语', label: '闽南语' },
  { value: '英语', label: '英语' },
  { value: '日语', label: '日语' },
  { value: '韩语', label: '韩语' },
]
function onPickerLangChange(v: string | number) {
  pickerLang.value = String(v)
  if (pickerTab.value === 'video') loadPickerTab('video')
}
const favoriteKeys = ref<string[]>([])
const favLibRows = ref<KtvPickerRow[]>([])
const historyLibRows = ref<KtvPickerRow[]>([])
const pickerFiltered = computed(() => {
  if (pickerTab.value !== 'video' && !pickerSearching.value) return pickerRows.value
  const lang = pickerLang.value.trim()
  const artist = pickerArtist.value.trim().toLowerCase()
  return pickerRows.value.filter((r) => {
    // 语种筛选只约束能拿到语种的视频（本地/在线元数据没有语种字段，不应被隐藏）
    if (lang && r.kind === 'video' && (r.lang || '').trim() !== lang) return false
    if (artist && !r.artists.join('/').toLowerCase().includes(artist) && !r.subtitle.toLowerCase().includes(artist)) return false
    return true
  })
})

const route = useRoute()
const KTV_QUALITY_KEY = 'meow.ktv.quality'
const KTV_LYRIC_OFFSET_KEY = 'meow.ktv.lyricOffset'
const onlineQuality = ref((() => {
  try { return localStorage.getItem(KTV_QUALITY_KEY) || '1080' } catch { return '1080' }
})())
const resolvedQualities = ref<{ name: string; url: string; quality?: string }[]>([])
const activeQualityName = ref('')
const skipSegments = ref<{ start: number; end: number; type?: number }[]>([])
const lyricOffsetMs = ref((() => {
  try { const n = Number(localStorage.getItem(KTV_LYRIC_OFFSET_KEY) || 0); return Number.isFinite(n) ? Math.max(-5000, Math.min(5000, n)) : 0 } catch { return 0 }
})())
const onlineVocalOff = ref(false)
const fallbackTried = ref(false)
const deepDismissed = ref(false)
const hasDeepRemote = computed(() => String(route.query.remote || '') === '1')
const deepRemoteBase = computed(() => String(route.query.ktv_base || ''))
const deepRemoteRoom = computed(() => String(route.query.ktv_room || ''))
const deepRemotePair = computed(() => String(route.query.ktv_pair || ''))
const pickerQuery = ref('')
const pickerLoading = ref(false)
const pickerError = ref('')
const pickerRows = ref<KtvPickerRow[]>([])
const pickerBusyKey = ref('')
type PickerSearchSource = 'local' | 'muse' | 'bili' | 'online'
type PickerSourceStatus = 'idle' | 'loading' | 'done' | 'error'
const PICKER_SOURCE_LABELS: Record<PickerSearchSource, string> = {
  local: '本地曲库', muse: '点歌机', bili: 'B站视频', online: '在线音乐',
}
const pickerSourceState = ref<Record<PickerSearchSource, { status: PickerSourceStatus; count: number }>>({
  local: { status: 'idle', count: 0 },
  muse: { status: 'idle', count: 0 },
  bili: { status: 'idle', count: 0 },
  online: { status: 'idle', count: 0 },
})
const pickerPendingLabels = computed(() =>
  (Object.keys(PICKER_SOURCE_LABELS) as PickerSearchSource[])
    .filter((k) => pickerSourceState.value[k].status === 'loading')
    .map((k) => PICKER_SOURCE_LABELS[k]),
)
const pickerFailedLabels = computed(() =>
  (Object.keys(PICKER_SOURCE_LABELS) as PickerSearchSource[])
    .filter((k) => pickerSourceState.value[k].status === 'error')
    .map((k) => PICKER_SOURCE_LABELS[k]),
)
let pickerLoadSeq = 0

/** 复用点播页的 Canvas 弹幕渲染器：同款字体/描边/轨道与高密度策略 */
let dmRenderer: DanmakuRenderer | null = null
let dmHost: HTMLElement | null = null
let dmQueue: Danmu[] = []
let dmClock = 0
let dmTicker: number | undefined
let dmLargeUntil = 0
let dmLargeApplied = false
let danmakuRoomId = ''
let danmakuSeenSeq = 0
let danmakuBootstrapped = false

let pollFails = 0
let pollFailSince = 0
let pollBusy = false
let pollTimer: number | undefined
let reportTimer: number | undefined
let toastTimer: number | undefined
let lastSeekNonce = -1
let lastReportAt = 0
let loadToken = 0
let mediaSwitching = false
let dashPlayer: any = null
let dashLoadToken = 0
let hlsPlayer: any = null
let hlsObjectUrl = ''
let vocalCtx: AudioContext | null = null
const vocalNodes = new Map<HTMLMediaElement, {
  bypass: GainNode
  left: GainNode
  right: GainNode
  sum: GainNode
  split: ChannelSplitterNode
  merge: ChannelMergerNode
}>()

const isMv = computed(() => mediaKind.value === 'mv')
const current = computed(() => room.value?.current || null)
const queue = computed(() => room.value?.queue || [])
const playing = computed(() => room.value?.playback?.state === 'playing' && !needsTap.value && !mediaError.value)
const progressPct = computed(() => (durationMs.value > 0 ? Math.min(100, (positionMs.value / durationMs.value) * 100) : 0))
const vocalMode = computed(() => appliedVocal.value)
const canAccompaniment = computed(() => !!accompanimentTrack.value?.id)
const lyricLines = computed(() => {
  if (!lyrics.value.length) return []
  if (activeLine.value < 0) return lyrics.value.slice(0, 3)
  return lyrics.value.slice(activeLine.value, activeLine.value + 4)
})
const lyricWindow = computed(() => {
  if (!lyrics.value.length) return []
  const idx = activeLine.value
  if (idx < 0) {
    return lyrics.value.slice(0, 3).map((ln, i) => ({ ...ln, state: i === 0 ? 'current' : 'next' }))
  }
  const out: Array<LyricLine & { state: 'prev' | 'current' | 'next' }> = []
  if (idx > 0) out.push({ ...lyrics.value[idx - 1], state: 'prev' })
  out.push({ ...lyrics.value[idx], state: 'current' })
  if (idx + 1 < lyrics.value.length) out.push({ ...lyrics.value[idx + 1], state: 'next' })
  return out
})
const activeLyricPct = computed(() => {
  const idx = activeLine.value
  if (idx < 0 || !lyrics.value[idx]) return 0
  const start = lyrics.value[idx].timeMs
  const next = lyrics.value[idx + 1]?.timeMs || durationMs.value
  if (!(next > start)) return 100
  return Math.max(0, Math.min(100, ((positionMs.value - start) / (next - start)) * 100))
})
const roomCode = computed(() => room.value?.code || '')
const queueTotal = computed(() => queue.value.length + (current.value ? 1 : 0))
const pickerSearching = computed(() => pickerTab.value === 'search')

function toast(msg: string) {
  toastMsg.value = msg
  if (toastTimer) window.clearTimeout(toastTimer)
  toastTimer = window.setTimeout(() => {
    toastMsg.value = ''
  }, 2800)
}

function mediaEl(): HTMLAudioElement | HTMLVideoElement | null {
  return mediaKind.value === 'mv' ? videoEl.value : audioEl.value
}

function reportState(stateOverride?: string) {
  const r = room.value
  const t = playerToken.value
  if (!r || !t) return
  const a = mediaEl()
  const actual = stateOverride || (a && !a.paused ? 'playing' : a && a.currentTime > 0 && a.ended ? 'ended' : 'paused')
  if (!stateOverride && !current.value) return
  lastReportAt = Date.now()
  void ktvCommand(r.id, t, 'state', {
    state: actual,
    entryId: current.value?.id || '',
    positionMs: Math.round((a?.currentTime || 0) * 1000),
    durationMs: Number.isFinite(a?.duration) && a?.duration ? Math.round(a!.duration * 1000) : durationMs.value,
    vocalMode: appliedVocal.value,
  }).catch(() => {})
}

function isActiveMediaEvent(e?: Event): boolean {
  const t = e?.target as HTMLMediaElement | null | undefined
  return !t || t === mediaEl()
}

function onMediaTime(e?: Event) {
  if (!isActiveMediaEvent(e)) return
  const a = mediaEl()
  if (!a) return
  positionMs.value = Math.round((a.currentTime || 0) * 1000)
  if (Number.isFinite(a.duration) && a.duration > 0) durationMs.value = Math.round(a.duration * 1000)
  if (lyrics.value.length) activeLine.value = findActiveLineIndex(lyrics.value, positionMs.value + lyricOffsetMs.value)
  if (room.value && current.value && Date.now() - lastReportAt > 1500) reportState()
}

function onLoadedMeta(e?: Event) {
  if (!isActiveMediaEvent(e)) return
  const a = mediaEl()
  if (!a) return
  if (Number.isFinite(a.duration) && a.duration > 0) durationMs.value = Math.round(a.duration * 1000)
  needsTap.value = false
}

function onMediaPlaying(e?: Event) {
  if (!isActiveMediaEvent(e)) return
  needsTap.value = false
  mediaError.value = ''
  reportState('playing')
}

function onMediaPaused(e?: Event) {
  if (!isActiveMediaEvent(e)) return
  if (mediaError.value || needsTap.value || mediaSwitching) return
  if (room.value?.playback?.state === 'paused') reportState('paused')
}

function onMediaEnded(e?: Event) {
  if (!isActiveMediaEvent(e) || mediaSwitching) return
  reportState('ended')
}

function onMediaError(e?: Event) {
  if (!isActiveMediaEvent(e) || mediaSwitching) return
  const t = e?.target as HTMLMediaElement | null | undefined
  // stopMedia/换源时会清空 src 再 load()，空源触发的 error 不能当成当前曲目失败。
  if (t && !t.currentSrc && !t.getAttribute('src')) return
  if (mediaError.value === 'media') return
  mediaError.value = 'media'
  needsTap.value = false
  // 视频/媒体加载失败：先尝试重解析一次当前源，再自动切到备用源
  void handleMediaFailure()
}

async function handleMediaFailure() {
  const entry = current.value
  if (!entry) return
  if (!fallbackTried.value) {
    fallbackTried.value = true
    const was = positionMs.value
    toast('播放失败，尝试重新解析当前源…')
    if (entry.online) {
      await loadEntry(entry)
      if (!mediaError.value && was > 1000) {
        const el = mediaEl()
        if (el) {
          try { el.currentTime = was / 1000 } catch { /* ignore */ }
        }
      }
      if (!mediaError.value) return
    }
  }
  if (entry.online && !fallbackSwitching) {
    fallbackSwitching = true
    try {
      const kw = [entry.title, (entry.artists || [])[0] || ''].filter(Boolean).join(' ')
      const r = await searchKtvSongs(kw, { scope: 'all', pageSize: 20 })
      const candidates: KtvPickerRow[] = []
      ;(r.videos || []).forEach((t, i) => candidates.push(normalizePickerRow(t, 'video', i)))
      ;(r.localItems || []).filter((t) => t.mediaKind === 'mv').forEach((t, i) => candidates.push(normalizePickerRow(t, 'local', i)))
      ;(r.online || []).forEach((t, i) => candidates.push(normalizePickerRow(t, 'online', i)))
      const alt = candidates.find((c) => {
        if (c.kind === 'local') return c.trackId && c.trackId !== entry.trackId
        return c.online?.remoteId && !(entry.online && c.online.platform === entry.online.platform && c.online.remoteId === entry.online.remoteId)
      })
      if (alt) {
        const rr = room.value
        const tk = playerToken.value
        if (rr && tk) {
          const payload = alt.kind === 'local' ? { trackId: alt.trackId } : { online: alt.online }
          await ktvCommand(rr.id, tk, 'enqueue', { ...payload, top: true })
          await ktvCommand(rr.id, tk, 'skip', {})
          toast(`已切换到备用源：${alt.title}`)
          mediaError.value = ''
          return
        }
      }
    } catch { /* ignore */ }
    finally { fallbackSwitching = false }
  }
  mediaError.value = '视频加载失败：源不可用或格式不支持'
  reportState('paused')
}
let fallbackSwitching = false

/**
 * 彻底断开 Web Audio 路由并换一对新的 <audio>/<video> 元素。
 * createMediaElementSource() 一旦调用就无法解绑：AudioContext 被挂起或关闭时，
 * 旧元素会永久无声，单纯把 gain 切回原唱也救不回来（老 WebView 上实测）。
 */
function resetVocalRouting() {
  const ctx = vocalCtx
  vocalCtx = null
  vocalNodes.forEach((n) => {
    for (const node of [n.bypass, n.left, n.right, n.sum, n.split, n.merge]) {
      try { node.disconnect() } catch { /* ignore */ }
    }
  })
  vocalNodes.clear()
  if (ctx) {
    try { void ctx.close().catch(() => {}) } catch { /* ignore */ }
  }
  audioElKey.value += 1
  videoElKey.value += 1
}

async function applyVocalReduction(): Promise<boolean> {
  const el = mediaEl() as HTMLMediaElement | null
  if (!el) return false
  try {
    const AC = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
    if (!AC) return false
    if (!vocalCtx || vocalCtx.state === 'closed') {
      vocalCtx = new AC()
      vocalNodes.clear()
    }
    const ctx = vocalCtx
    if (!vocalNodes.has(el)) {
      const src = ctx.createMediaElementSource(el)
      const bypass = ctx.createGain()
      bypass.gain.value = 1
      src.connect(bypass)
      bypass.connect(ctx.destination)
      const split = ctx.createChannelSplitter(2)
      const merge = ctx.createChannelMerger(2)
      const left = ctx.createGain()
      const right = ctx.createGain()
      const sum = ctx.createGain()
      left.gain.value = 0
      right.gain.value = 0
      sum.gain.value = 0
      src.connect(split)
      split.connect(left, 0)
      split.connect(right, 1)
      left.connect(sum)
      right.connect(sum)
      sum.connect(merge, 0, 0)
      sum.connect(merge, 0, 1)
      merge.connect(ctx.destination)
      vocalNodes.set(el, { bypass, left, right, sum, split, merge })
    }
    const n = vocalNodes.get(el)!
    const on = onlineVocalOff.value
    n.bypass.gain.value = on ? 0 : 1
    n.left.gain.value = on ? 1 : 0
    n.right.gain.value = on ? -1 : 0
    n.sum.gain.value = on ? 0.85 : 0
    if (ctx.state === 'suspended') {
      try { await ctx.resume() } catch { return false }
    }
    return ctx.state === 'running'
  } catch {
    return false
  }
}

function pauseAllMedia() {
  for (const el of [audioEl.value, videoEl.value]) {
    if (!el) continue
    try { el.pause() } catch { /* ignore */ }
  }
}

async function reloadMediaPreserving(posMs: number, wasPlaying: boolean) {
  const mode = appliedVocal.value
  const oldAudio = audioEl.value
  const oldVideo = videoEl.value
  pauseAllMedia()
  resetVocalRouting()
  await nextTick()
  // 旧元素被卸载后 iOS/部分 WebView 仍可能保留播放句柄，明确清空一次。
  for (const el of [oldAudio, oldVideo]) {
    if (!el) continue
    try {
      el.removeAttribute('src')
      el.load()
    } catch { /* ignore */ }
  }
  await setMediaSource(mode, posMs, wasPlaying)
  reportState(wasPlaying ? 'playing' : 'paused')
}

async function toggleOnlineVocal() {
  if (canAccompaniment.value) {
    void tvControl('vocal', { mode: vocalMode.value === 'accompaniment' ? 'original' : 'accompaniment' })
    return
  }
  if (!current.value) return
  const a = mediaEl()
  const pos = Math.round((a?.currentTime || 0) * 1000)
  const wasPlaying = !!a && !a.paused
  if (onlineVocalOff.value) {
    onlineVocalOff.value = false
    // 关闭去人声直接重建直连媒体元素，不再依赖可能已挂起的 AudioContext。
    await reloadMediaPreserving(pos, wasPlaying)
    toast('已切回原唱')
    return
  }
  onlineVocalOff.value = true
  const ok = await applyVocalReduction()
  if (!ok) {
    onlineVocalOff.value = false
    await reloadMediaPreserving(pos, wasPlaying)
    toast('当前设备不支持在线去人声，已保持原唱')
    return
  }
  toast('已切伴唱（在线去人声）')
}

function changeLyricOffset(delta: number) {
  lyricOffsetMs.value = Math.max(-5000, Math.min(5000, lyricOffsetMs.value + delta))
  try { localStorage.setItem(KTV_LYRIC_OFFSET_KEY, String(lyricOffsetMs.value)) } catch { /* ignore */ }
  if (lyrics.value.length) activeLine.value = findActiveLineIndex(lyrics.value, positionMs.value + lyricOffsetMs.value)
}

function lyricOffsetLabel() {
  const s = lyricOffsetMs.value / 1000
  return s > 0 ? `+${s.toFixed(1)}s` : `${s.toFixed(1)}s`
}

function skipIntroEnd(): number {
  const t = positionMs.value / 1000
  const seg = skipSegments.value.find((s) => typeof s.start === 'number' && typeof s.end === 'number' && t >= s.start - 1 && t < s.end)
  if (seg) return seg.end
  if (t < 6 && current.value) return 8
  return 0
}

const scoringOn = ref(false)
const scoreValue = ref(0)
const micFxOn = ref(false)
let micStream: MediaStream | null = null
let micCtx: AudioContext | null = null
let micAnalyser: AnalyserNode | null = null
let micSource: MediaStreamAudioSourceNode | null = null
let micWet: GainNode | null = null
let micDry: GainNode | null = null
let micRaf: number | undefined

async function toggleScoring() {
  if (scoringOn.value) {
    stopScoring()
    return
  }
  try {
    if (!navigator.mediaDevices?.getUserMedia) { toast('当前设备不支持麦克风评分'); return }
    micStream = await navigator.mediaDevices.getUserMedia({ audio: true })
    const AC = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
    if (!AC) { toast('当前设备不支持音频分析'); stopScoring(); return }
    micCtx = new AC()
    const src = micCtx.createMediaStreamSource(micStream)
    micSource = src
    micAnalyser = micCtx.createAnalyser()
    micAnalyser.fftSize = 512
    src.connect(micAnalyser)
    // 可选返听/混响：低音量 + 延迟反馈，默认不发送到扬声器
    micDry = micCtx.createGain()
    micDry.gain.value = 0.06
    const delay = micCtx.createDelay(1)
    delay.delayTime.value = 0.16
    const fb = micCtx.createGain()
    fb.gain.value = 0.22
    micWet = micCtx.createGain()
    micWet.gain.value = micFxOn.value ? 0.28 : 0
    src.connect(micDry)
    micDry.connect(micCtx.destination)
    src.connect(delay)
    delay.connect(fb)
    fb.connect(delay)
    delay.connect(micWet)
    micWet.connect(micCtx.destination)
    scoringOn.value = true
    scoreValue.value = 0
    const buf = new Uint8Array(micAnalyser.fftSize)
    const tick = () => {
      if (!scoringOn.value || !micAnalyser) return
      micAnalyser.getByteTimeDomainData(buf)
      let sum = 0
      for (let i = 0; i < buf.length; i++) { const v = (buf[i] - 128) / 128; sum += v * v }
      const rms = Math.sqrt(sum / buf.length)
      if (playing.value && rms > 0.02) {
        scoreValue.value = Math.min(100, scoreValue.value + Math.min(2.2, rms * 8))
      } else {
        scoreValue.value = Math.max(0, scoreValue.value - 0.12)
      }
      micRaf = window.setTimeout(tick, 90)
    }
    tick()
    toast('评分已开启：对着麦克风唱，分数随人声热度增长')
  } catch (e) {
    toast('无法开启麦克风：' + (e instanceof Error ? e.message : String(e)))
    stopScoring()
  }
}

function stopScoring() {
  scoringOn.value = false
  if (micRaf) { window.clearTimeout(micRaf); micRaf = undefined }
  try { micSource?.disconnect() } catch { /* ignore */ }
  try { micDry?.disconnect() } catch { /* ignore */ }
  try { micWet?.disconnect() } catch { /* ignore */ }
  if (micStream) { try { micStream.getTracks().forEach((t) => t.stop()) } catch { /* ignore */ } micStream = null }
  try { if (micCtx) void micCtx.close() } catch { /* ignore */ }
  micCtx = null; micAnalyser = null; micSource = null; micDry = null; micWet = null
  micFxOn.value = false
}

function toggleMicFx() {
  if (!scoringOn.value) { toast('先点「评分」开启麦克风'); return }
  micFxOn.value = !micFxOn.value
  if (micWet) micWet.gain.value = micFxOn.value ? 0.28 : 0
  toast(micFxOn.value ? '麦克风混响已开启' : '麦克风混响已关闭')
}

function skipIntro() {
  const end = skipIntroEnd()
  if (end > 0) seekTo(end * 1000)
}

function onUserTapPlay() {
  const a = mediaEl()
  if (!a) return
  needsTap.value = false
  void a.play().catch((e) => {
    mediaError.value = e instanceof Error ? e.message : '播放失败'
  })
}

async function loadLyricsFor(track: MusicTrack | null) {
  if (!track) {
    lyrics.value = []
    activeLine.value = -1
    return
  }
  try {
    const r = await fetchLyrics(track.id)
    const parsed = parseLyrics(r.text || '')
    lyrics.value = parsed.lines
    activeLine.value = findActiveLineIndex(parsed.lines, positionMs.value)
  } catch {
    lyrics.value = []
    activeLine.value = -1
  }
}

function destroyHls() {
  const h = hlsPlayer
  hlsPlayer = null
  if (h) {
    try { h.destroy() } catch { /* ignore */ }
  }
  if (hlsObjectUrl) {
    try { URL.revokeObjectURL(hlsObjectUrl) } catch { /* ignore */ }
    hlsObjectUrl = ''
  }
}

function destroyDash() {
  dashLoadToken += 1
  const p = dashPlayer
  dashPlayer = null
  if (p) {
    try {
      p.reset()
    } catch {
      /* ignore */
    }
  }
  destroyHls()
}

function stopMedia() {
  destroyDash()
  mediaSwitching = true
  for (const el of [audioEl.value, videoEl.value]) {
    if (!el) continue
    try {
      el.pause()
      el.removeAttribute('src')
      el.load()
    } catch {
      /* ignore */
    }
  }
  mediaSwitching = false
  positionMs.value = 0
  durationMs.value = 0
  activeLine.value = -1
  lyrics.value = []
  needsTap.value = false
  mediaError.value = ''
}

function pickMediaTrack(mode: 'original' | 'accompaniment'): MusicTrack | null {
  if (mode === 'accompaniment' && accompanimentTrack.value) return accompanimentTrack.value
  return originalTrack.value || currentDetail.value
}

async function setMediaSource(mode: 'original' | 'accompaniment', startAtMs = 0, autoplay = true) {
  const track = pickMediaTrack(mode)
  if (!track) return
  const url = musicStreamUrl(track)
  const isDash = track.streamFormat === 'dash' || /type=mpd|[?&]type=mpd|\.mpd(?:[?#]|$)/i.test(url)
  const isTs = track.streamFormat === 'ts' || /\.ts(?:[?#]|$)/i.test(url)
  appliedVocal.value = mode
  const isVideoFile = /\.(mp4|webm|mov|m4v)(?:[?#]|$)/i.test(url) || /^(mp4|webm|mov|m4v)$/i.test(track.streamFormat || '')
  const kind = track.mediaKind === 'mv' || isVideoFile || isTs ? 'mv' : 'audio'
  mediaKind.value = kind
  destroyDash()
  await nextTick()
  const target = kind === 'mv' ? videoEl.value : audioEl.value
  if (!target) return
  const token = ++dashLoadToken
  mediaSwitching = true
  // 换源/换类型（MV ↔ 音频）时旧元素必须停掉清空，否则会继续在后台出声，
  // 或旧元素的 pause/error/ended 事件把新曲目状态带偏。
  for (const el of [audioEl.value, videoEl.value]) {
    if (!el) continue
    try { el.pause() } catch { /* ignore */ }
    if (el !== target) {
      try {
        el.removeAttribute('src')
        el.load()
      } catch { /* ignore */ }
    }
  }
  try { target.removeAttribute('src') } catch { /* ignore */ }
  target.volume = Math.max(0, Math.min(1, room.value?.playback?.volume ?? 1))
  needsTap.value = false
  mediaError.value = ''
  if (isTs && kind === 'mv') {
    // 点歌机 Muse 返回单个 MPEG-TS（video/MP2T）：包成单分片 HLS，经同源代理喂给 hls.js。
    const playNativeTs = () => {
      target.src = url
      if (startAtMs > 0) {
        const restore = () => {
          try { target.currentTime = startAtMs / 1000 } catch { /* ignore */ }
          target.removeEventListener('loadedmetadata', restore)
        }
        target.addEventListener('loadedmetadata', restore)
      }
      target.load()
      if (autoplay) void target.play().catch(() => { needsTap.value = true })
    }
    const nativeCanTs = () =>
      !!target.canPlayType('application/vnd.apple.mpegurl') || !!target.canPlayType('video/mp2t')
    try {
      const mod = await import('hls.js')
      if (token !== dashLoadToken) return
      const Hls: any = (mod as any).default || mod
      // 动态 import 解包后 Hls 就是构造函数，不能再取一次 default（踩过：那会得到 undefined 直接抛错）
      const hls = Hls && typeof Hls.isSupported === 'function' && Hls.isSupported()
        ? new Hls({ enableWorker: true, lowLatencyMode: false })
        : null
      const proxied = `${apiBase()}/api/proxy/stream?url=${encodeURIComponent(url)}`
      if (hls) {
        hlsPlayer = hls
        const manifest = `#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:3600\n#EXT-X-MEDIA-SEQUENCE:0\n#EXTINF:3600,\n${proxied}\n#EXT-X-ENDLIST\n`
        hlsObjectUrl = URL.createObjectURL(new Blob([manifest], { type: 'application/vnd.apple.mpegurl' }))
        hls.on(Hls.Events.MANIFEST_PARSED, () => {
          if (startAtMs > 0) { try { target.currentTime = startAtMs / 1000 } catch { /* ignore */ } }
          if (autoplay) void target.play().catch(() => { needsTap.value = true })
        })
        hls.on(Hls.Events.ERROR, (_evt: unknown, data: any) => {
          if (data && data.fatal) onMediaError()
        })
        hls.loadSource(hlsObjectUrl)
        hls.attachMedia(target)
      } else if (nativeCanTs()) {
        playNativeTs()
      } else {
        mediaSwitching = false
        mediaError.value = '当前内核不支持 TS 视频播放'
        return
      }
      mediaSwitching = false
      if (onlineVocalOff.value && !canAccompaniment.value) void applyVocalReduction()
      return
    } catch (e) {
      if (token !== dashLoadToken) return
      destroyHls()
      // hls.js 加载/初始化失败时，不要让支持原生 MP2T 的电视 WebView 陪葬
      if (nativeCanTs()) {
        playNativeTs()
        mediaSwitching = false
        if (onlineVocalOff.value && !canAccompaniment.value) void applyVocalReduction()
        return
      }
      mediaSwitching = false
      needsTap.value = true
      mediaError.value = `TS 视频播放器初始化失败：${e instanceof Error ? e.message : String(e)}`
      return
    }
  }
  if (isDash) {
    try {
      const mod = await import('dashjs')
      if (token !== dashLoadToken) return
      const dashjs: any = (mod as any).default || mod
      const player = dashjs.MediaPlayer().create()
      dashPlayer = player
      player.on('error', () => {
        mediaError.value = '视频流加载失败：格式或网络不可用'
      })
      if (startAtMs > 0) {
        const seekOnce = () => {
          try {
            player.seek(startAtMs / 1000)
            target.currentTime = startAtMs / 1000
          } catch {
            /* ignore */
          }
        }
        player.on('playbackMetaDataLoaded', seekOnce)
      }
      mediaSwitching = false
      player.initialize(target, url, autoplay)
      if (!autoplay) target.pause()
      return
    } catch (e) {
      mediaSwitching = false
      needsTap.value = true
      mediaError.value = `视频播放器初始化失败：${e instanceof Error ? e.message : String(e)}`
      return
    }
  }
  target.src = url
  target.currentTime = 0
  target.load()
  if (startAtMs > 0) {
    const restore = () => {
      try {
        target.currentTime = startAtMs / 1000
      } catch {
        /* ignore */
      }
      target.removeEventListener('loadedmetadata', restore)
    }
    target.addEventListener('loadedmetadata', restore)
  }
  mediaSwitching = false
  if (onlineVocalOff.value && !canAccompaniment.value) void applyVocalReduction()
  if (autoplay) {
    try {
      await target.play()
    } catch (e) {
      const name = e instanceof Error ? e.name : ''
      if (name === 'NotAllowedError') needsTap.value = true
      else mediaError.value = 'media'
    }
  }
}

/** 画质/线路切换：B 站走已返回的清晰度阶梯；点歌机 Muse 重新按分辨率解析 */
async function cycleQuality() {
  const cur = current.value
  if (!cur?.online) return
  const a = mediaEl()
  const pos = Math.round((a?.currentTime || 0) * 1000)
  const wasPlaying = !!a && !a.paused
  if (cur.online.platform === 'muse') {
    const next = onlineQuality.value === '1080' ? '720' : '1080'
    try {
      const r = await onlineResolve({
        id: cur.trackId,
        title: cur.title,
        artists: cur.artists || [],
        platform: 'muse',
        remoteId: cur.online.remoteId,
        mediaKind: 'mv',
        sourceLabel: '点歌机视频',
        extra: cur.online.extra || {},
      }, '', next)
      if (!r.ok || !r.url) { toast(r.msg || '切换画质失败'); return }
      onlineQuality.value = next
      try { localStorage.setItem(KTV_QUALITY_KEY, next) } catch { /* ignore */ }
      activeQualityName.value = next === '720' ? '720P' : '1080P'
      resolvedQualities.value = [
        { name: '1080P', url: r.url, quality: '1080' },
        { name: '720P', url: r.url, quality: '720' },
      ]
      const t = originalTrack.value || currentDetail.value
      if (t) { t.streamUrl = r.url; t.streamFormat = r.format || 'ts' }
      await setMediaSource('original', pos, wasPlaying)
      toast(`已切换画质：${activeQualityName.value}`)
    } catch (e) {
      toast(e instanceof Error ? e.message : '切换画质失败')
    }
    return
  }
  if (resolvedQualities.value.length > 1) {
    const idx = Math.max(0, resolvedQualities.value.findIndex((q) => q.name === activeQualityName.value))
    const q = resolvedQualities.value[(idx + 1) % resolvedQualities.value.length]
    const t = originalTrack.value
    if (!q || !t) return
    activeQualityName.value = q.name
    t.streamUrl = q.url
    t.streamFormat = 'dash'
    await setMediaSource('original', pos, wasPlaying)
    toast(`已切换线路：${q.name}`)
  }
}

function qualityLabel() {
  if (!current.value?.online) return ''
  if (activeQualityName.value) return activeQualityName.value
  if (current.value.online.platform === 'muse') return onlineQuality.value === '720' ? '720P' : '1080P'
  return ''
}

async function loadEntry(entry: KtvQueueEntry | null) {
  const token = ++loadToken
  // 新曲目一律回到直连音频：清掉上一首可能残留的 Web Audio 去人声路由。
  onlineVocalOff.value = false
  stopMedia()
  resetVocalRouting()
  await nextTick()
  if (!entry) {
    currentEntryId.value = ''
    currentDetail.value = null
    originalTrack.value = null
    accompanimentTrack.value = null
    return
  }
  currentEntryId.value = entry.id
  scoreValue.value = 0
  mediaError.value = ''
  fallbackTried.value = false
  resolvedQualities.value = []
  skipSegments.value = []
  activeQualityName.value = ''
  if (entry.online && entry.online.platform && entry.online.remoteId) {
    const o = entry.online
    const kind = o.mediaKind === 'mv' || o.platform === 'bili' || o.platform === 'muse' ? 'mv' : 'audio'
    try {
      const r = await onlineResolve({
        id: entry.trackId,
        title: entry.title,
        artists: entry.artists || [],
        platform: o.platform,
        remoteId: o.remoteId,
        album: o.album || '',
        coverUrl: o.coverUrl || '',
        previewUrl: o.previewUrl || '',
        mediaKind: kind,
        sourceLabel: o.sourceLabel || '',
        extra: o.extra || {},
      }, '', o.platform === 'muse' ? onlineQuality.value : '')
      if (token !== loadToken) return
      if (!r.ok || !r.url) {
        mediaError.value = `在线曲目解析失败：${r.msg || '请检查洛雪源或网络'}`
        toast(mediaError.value)
        return
      }
      const ext = r as unknown as {
        qualities?: { name?: string; url?: string }[]
        skips?: { start?: number; end?: number; type?: number }[]
      }
      if (o.platform === 'muse') {
        resolvedQualities.value = [
          { name: '1080P', url: r.url, quality: '1080' },
          { name: '720P', url: r.url, quality: '720' },
        ]
        activeQualityName.value = onlineQuality.value === '720' ? '720P' : '1080P'
      } else if (Array.isArray(ext.qualities) && ext.qualities.length) {
        const originBase = /^https?:\/\//i.test(r.url) ? r.url : (apiBase() || location.origin) + '/'
        resolvedQualities.value = ext.qualities
          .filter((q) => q && q.url)
          .map((q) => {
            let u = String(q.url)
            if (!/^https?:\/\//i.test(u)) {
              try { u = new URL(u, originBase).toString() } catch { /* keep */ }
            }
            return { name: String(q.name || '默认'), url: u }
          })
        const cur = resolvedQualities.value.find((q) => q.url === r.url)
        activeQualityName.value = cur?.name || ''
      } else {
        activeQualityName.value = ''
      }
      skipSegments.value = (ext.skips || [])
        .filter((s) => typeof s?.start === 'number' && typeof s?.end === 'number')
        .map((s) => ({ start: Number(s.start), end: Number(s.end), type: s.type }))
      const pseudo: MusicTrack = {
        id: entry.trackId,
        title: entry.title,
        artists: entry.artists || [],
        mediaKind: kind,
        streamUrl: r.url,
        streamFormat: r.format || '',
        online: true,
        sourceLabel: o.sourceLabel || (o.platform === 'bili' ? 'B站视频' : o.platform === 'muse' ? '点歌机视频' : '在线源'),
        hasLyrics: !!r.lyric,
        lyricText: r.lyric || '',
        ktv: { mediaKind: kind, vocalMode: 'mixed' },
      }
      currentDetail.value = pseudo
      originalTrack.value = pseudo
      accompanimentTrack.value = null
      const parsed = r.lyric ? parseLyrics(r.lyric) : { lines: [] }
      lyrics.value = parsed.lines || []
      activeLine.value = findActiveLineIndex(lyrics.value, 0)
      await setMediaSource('original', 0, true)
      if (token !== loadToken) return
    } catch (e) {
      if (token !== loadToken) return
      mediaError.value = `在线曲目解析失败：${e instanceof Error ? e.message : String(e)}`
      toast(mediaError.value)
    }
    return
  }
  const r = await fetchTrack(entry.trackId).catch(() => null)
  if (token !== loadToken) return
  const detail = r?.item || null
  if (!detail) {
    error.value = `歌曲 ${entry.title} 已不在曲库中`
    mediaError.value = `歌曲 ${entry.title} 已不在曲库中`
    toast(mediaError.value)
    return
  }
  currentDetail.value = detail
  originalTrack.value = detail
  const accId = detail.ktv?.accompanimentId || ''
  if (accId && accId !== detail.id) {
    const ar = await fetchTrack(accId).catch(() => null)
    accompanimentTrack.value = ar?.item || null
  } else {
    accompanimentTrack.value = null
  }
  if (token !== loadToken) return
  let mode: 'original' | 'accompaniment' = room.value?.playback?.vocalMode === 'accompaniment' ? 'accompaniment' : 'original'
  if (mode === 'accompaniment' && !accompanimentTrack.value) {
    mode = 'original'
    toast('该歌曲未提供伴奏音轨，已播放原唱')
  }
  await setMediaSource(mode, 0, true)
  void loadLyricsFor(pickMediaTrack(mode))
}

async function switchVocal(mode: 'original' | 'accompaniment') {
  if (mode === appliedVocal.value) return
  if (mode === 'accompaniment' && !accompanimentTrack.value) {
    toast('该歌曲未提供伴奏音轨')
    reportState()
    return
  }
  const a = mediaEl()
  const pos = Math.round((a?.currentTime || 0) * 1000)
  const wasPlaying = !!a && !a.paused
  if (onlineVocalOff.value || vocalCtx || vocalNodes.size) {
    onlineVocalOff.value = false
    pauseAllMedia()
    resetVocalRouting()
    await nextTick()
  }
  await setMediaSource(mode, pos, wasPlaying)
  await loadLyricsFor(pickMediaTrack(mode))
  reportState(wasPlaying ? 'playing' : 'paused')
}

async function syncPlayback(r: KtvRoom) {
  const p = r.playback
  if (!p) return
  const a = mediaEl()
  if (!a || !current.value) return
  if (p.volume !== undefined && Math.abs(a.volume - p.volume) > 0.01) a.volume = Math.max(0, Math.min(1, p.volume))
  if (p.seekNonce !== lastSeekNonce) {
    lastSeekNonce = p.seekNonce
    const target = Math.max(0, p.positionMs || 0) / 1000
    if (Number.isFinite(target)) {
      try {
        a.currentTime = target
      } catch {
        /* metadata 未就绪时忽略 */
      }
    }
    if (p.state === 'playing') {
      try {
        await a.play()
        needsTap.value = false
      } catch {
        needsTap.value = true
      }
    } else if (p.state === 'paused') a.pause()
    return
  }
  if (p.vocalMode && p.vocalMode !== appliedVocal.value) {
    await switchVocal(p.vocalMode === 'accompaniment' ? 'accompaniment' : 'original')
    return
  }
  if (p.state === 'paused') {
    if (!a.paused) a.pause()
  } else if (p.state === 'playing' || p.state === 'idle') {
    if (a.paused && !needsTap.value && !mediaError.value) {
      try {
        await a.play()
      } catch {
        needsTap.value = true
      }
    }
  }
}

function startDanmakuTicker() {
  if (dmTicker) return
  dmTicker = window.setInterval(() => {
    if (!dmRenderer) return
    const boosted = Date.now() < dmLargeUntil
    if (boosted !== dmLargeApplied) applyDmLargeScale(boosted)
    dmClock += 0.14
    dmRenderer.sync(dmClock)
  }, 140)
}

function stopDanmakuTicker() {
  if (dmTicker) {
    window.clearInterval(dmTicker)
    dmTicker = undefined
  }
}

function destroyDanmakuRenderer() {
  stopDanmakuTicker()
  if (dmRenderer) {
    try {
      dmRenderer.destroy()
    } catch {
      /* ignore */
    }
    dmRenderer = null
  }
  dmQueue = []
  dmHost = null
  dmClock = 0
  dmLargeUntil = 0
  dmLargeApplied = false
}

function baseDmScale(): number {
  return isTvShell() ? 1.22 : 1.08
}

function applyDmLargeScale(boost: boolean) {
  if (!dmRenderer) return
  dmLargeApplied = boost
  dmRenderer.setOptions({ scale: baseDmScale() * (boost ? 1.34 : 1) })
}

function ensureDanmakuRenderer() {
  const host = dmHostEl.value
  if (!host) return
  if (dmRenderer && dmHost === host) return
  destroyDanmakuRenderer()
  dmHost = host
  const boosted = Date.now() < dmLargeUntil
  dmLargeApplied = boosted
  dmRenderer = new DanmakuRenderer(host, {
    opacity: 1,
    // 点播页默认 22px；TV 大屏略放大，投影仪 1280×720 下也清晰
    scale: baseDmScale() * (boosted ? 1.34 : 1),
    duration: 10,
    area: 0.56,
  })
  dmRenderer.setEnabled(danmakuEnabled.value)
  dmRenderer.start()
  if (dmQueue.length) dmRenderer.replaceQueue(dmQueue, Math.max(0, dmClock))
  startDanmakuTicker()
}

function clearDanmakuVisuals() {
  if (dmRenderer) {
    dmRenderer.clear()
    dmRenderer.setEnabled(danmakuEnabled.value)
  }
  dmQueue = []
  dmClock = 0
  dmLargeUntil = 0
  dmLargeApplied = false
}

function resetDanmakuRuntime() {
  destroyDanmakuRenderer()
  danmakuRoomId = ''
  danmakuSeenSeq = 0
  danmakuBootstrapped = false
}

function toPlaybackDanmu(m: KtvDanmaku): Danmu | null {
  const text = String(m.text || '').trim()
  if (!text) return null
  const color = /^#[0-9a-fA-F]{6}$/.test(String(m.color || '')) ? String(m.color) : '#ffffff'
  const mode = m.style === 'top' ? 5 : m.style === 'bottom' ? 4 : 1
  return {
    time: dmClock,
    mode,
    size: m.size === 'large' ? 28 : 25,
    color,
    text,
  }
}

function pushKtvDanmaku(m: KtvDanmaku) {
  ensureDanmakuRenderer()
  if (!dmRenderer) return
  const d = toPlaybackDanmu(m)
  if (!d) return
  dmQueue.push(d)
  // 只保留最近 60 条给渲染器做时间轴队列；Canvas 会自己按轨道/密度淘汰
  if (dmQueue.length > 60) dmQueue = dmQueue.slice(-60)
  // 大号弹幕：DanmakuRenderer 使用全局字号，这里临时抬高整体渲染比例，
  // 并在该条停留周期结束后恢复，保证「大号」是可感知的真实行为。
  if (m.size === 'large') {
    const hold = dmStyleHoldMs(m)
    dmLargeUntil = Math.max(dmLargeUntil, Date.now() + hold)
    if (!dmLargeApplied) applyDmLargeScale(true)
  }
  // replaceQueue 保留在场弹幕，只替换后续队列；再同步一次把新消息发出去
  dmRenderer.replaceQueue(dmQueue, dmClock)
  dmRenderer.sync(dmClock)
}

function dmStyleHoldMs(m: KtvDanmaku): number {
  if (m.style === 'top' || m.style === 'bottom') return 4200
  return 9000
}

function ingestDanmaku(room: KtvRoom) {
  const list = room.danmaku || []
  if (danmakuRoomId !== room.id) {
    destroyDanmakuRenderer()
    danmakuRoomId = room.id
    danmakuSeenSeq = 0
    danmakuBootstrapped = false
  }
  const maxSeq = Number(room.danmakuSeq || 0) || (list.length ? Number(list[list.length - 1].seq || 0) : 0)
  if (!danmakuBootstrapped) {
    danmakuBootstrapped = true
    danmakuSeenSeq = maxSeq
    return
  }
  if (!danmakuEnabled.value) {
    if (maxSeq > danmakuSeenSeq) danmakuSeenSeq = maxSeq
    return
  }
  for (const m of list) {
    if ((m.seq || 0) > danmakuSeenSeq) pushKtvDanmaku(m)
  }
  if (maxSeq > danmakuSeenSeq) danmakuSeenSeq = maxSeq
}

function toggleDanmaku() {
  danmakuEnabled.value = !danmakuEnabled.value
  if (dmRenderer) dmRenderer.setEnabled(danmakuEnabled.value)
  if (!danmakuEnabled.value) {
    dmQueue = []
    dmClock = 0
  }
}

async function applyRoom(r: KtvRoom) {
  room.value = r
  ingestDanmaku(r)
  void nextTick(() => ensureDanmakuRenderer())
  const notes = r.notes || []
  if (notes.length) {
    const latest = notes[notes.length - 1]
    if (latest.at > notesSeenAt.value) {
      notesSeenAt.value = latest.at
      toast(latest.text)
    }
  }
  const entry = r.current || null
  if ((entry?.id || '') !== currentEntryId.value) {
    lastSeekNonce = -1
    await loadEntry(entry)
    if (entry && room.value) {
      // 新歌曲默认开始播放（宿主将 state 重置为 idle），同步一次播放意图
      await syncPlayback(room.value)
    }
    return
  }
  await syncPlayback(r)
}

async function poll() {
  const r = room.value
  const t = playerToken.value
  if (!r || !t || pollBusy) return
  pollBusy = true
  let res: Awaited<ReturnType<typeof getKtvRoom>> | null = null
  try {
    res = await getKtvRoom(r.id, t)
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    if (/房间不存在|已关闭|room_not_found/i.test(msg)) {
      pollFails += 1
      if (!pollFailSince) pollFailSince = Date.now()
      // 800ms 轮询连续 3 次（2.4s）就退房太激进：后端短暂重启/网关 404 会直接打断包间。
      // 给 6 次且至少 5 秒观察窗，期间保留现场并提示重连。
      if (pollFails >= 6 && Date.now() - pollFailSince >= 5000) leaveLocal('房间已关闭')
      else error.value = '房间连接中断，正在重连…'
    } else {
      error.value = `连接房间失败：${msg}（自动重试中）`
    }
    pollBusy = false
    return
  }
  pollFails = 0
  pollFailSince = 0
  error.value = ''
  try {
    if (res.ok && res.room) await applyRoom(res.room)
    // 冷启动时 Wi-Fi/网卡可能尚未就绪：局域网桥先绑端口但拿不到 IP，
    // 等后续轮询再取一次地址，拿到后补二维码并保存会话。
    if (!remoteBase.value && isTvShell()) {
      const base = computeRemoteBase()
      if (base) {
        remoteBase.value = base
        await refreshQr()
        saveSession()
      }
    }
  } catch (e) {
    error.value = `应用房间状态失败：${e instanceof Error ? e.message : String(e)}`
  } finally {
    pollBusy = false
  }
}

function computeRemoteBase(): string {
  try {
    const w = window as unknown as {
      meowTv?: {
        ktvBridgeStart?: () => string
        ktvBridgeStop?: () => void
      }
    }
    if (w.meowTv && typeof w.meowTv.ktvBridgeStart === 'function') {
      const raw = String(w.meowTv.ktvBridgeStart() || '')
      if (raw) {
        const o = JSON.parse(raw) as { ok?: boolean; baseUrl?: string }
        if (o.ok && o.baseUrl) return o.baseUrl.replace(/\/$/, '')
      }
    }
  } catch {
    /* 老壳没有桥，继续走共享后端地址 */
  }
  const b = apiBase()
  if (/^https?:\/\//i.test(b)) {
    try {
      const u = new URL(b)
      if (!/^(127\.0\.0\.1|localhost|\[::1\])$/i.test(u.hostname)) {
        const path = u.pathname.replace(/\/$/, '')
        return `${u.origin}${path === '/' ? '' : path}`
      }
    } catch {
      /* ignore */
    }
  }
  // TV 本机模式没有 LAN 桥时，apiBase 是 127.0.0.1:9978，页面源是 meow.local，
  // 两者手机都不可达；不要再回退 location.origin 生成假地址。
  if (isTvShell()) return ''
  if (typeof location !== 'undefined' && /^https?:$/.test(location.protocol)) {
    try {
      return new URL('.', location.href).href.replace(/\/$/, '')
    } catch {
      return location.origin
    }
  }
  return ''
}

function syncBridgeRoom() {
  const r = room.value
  if (!r) return
  try {
    const w = window as unknown as {
      meowTv?: { ktvBridgeRoom?: (id: string, code: string, name: string) => void }
    }
    if (w.meowTv && typeof w.meowTv.ktvBridgeRoom === 'function') {
      w.meowTv.ktvBridgeRoom(r.id, r.code || '', r.name || '')
    }
  } catch {
    /* 老壳没有房间同步接口时忽略 */
  }
}

async function refreshQr() {
  const r = room.value
  if (!r) return
  syncBridgeRoom()
  if (!remoteBase.value) {
    remoteUrl.value = ''
    qrSvg.value = ''
    return
  }
  const url = buildRemoteUrl(r, remoteBase.value)
  remoteUrl.value = url
  try {
    qrSvg.value = makeQrSvg(url, 230, 'M')
  } catch {
    qrSvg.value = ''
  }
}

async function startRoom() {
  if (busy.value) return
  busy.value = true
  error.value = ''
  try {
    remoteBase.value = computeRemoteBase()
    const res = await createKtvRoom(roomName.value.trim() || 'Meow KTV 房间', isTvShell() ? 'tv' : 'web')
    room.value = res.room
    playerToken.value = res.playerToken
    await refreshQr()
    saveSession()
    notesSeenAt.value = 0
    lastSeekNonce = -1
    if (pollTimer) window.clearInterval(pollTimer)
    pollTimer = window.setInterval(() => void poll(), 800)
    if (reportTimer) window.clearInterval(reportTimer)
    reportTimer = window.setInterval(() => {
      if (room.value?.current && !needsTap.value && !mediaError.value) reportState()
    }, 1800)
    toast('房间已开启，手机扫码点歌')
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    busy.value = false
  }
}

function saveSession() {
  if (!room.value) return
  try {
    localStorage.setItem(
      SESSION_KEY,
      JSON.stringify({
        roomId: room.value.id,
        playerToken: playerToken.value,
        remoteBase: remoteBase.value,
      }),
    )
  } catch {
    /* ignore */
  }
}

function stopTimers() {
  if (pollTimer) window.clearInterval(pollTimer)
  if (reportTimer) window.clearInterval(reportTimer)
  pollTimer = undefined
  reportTimer = undefined
}

function stopBridge() {
  try {
    const w = window as unknown as { meowTv?: { ktvBridgeStop?: () => void } }
    if (w.meowTv && typeof w.meowTv.ktvBridgeStop === 'function') w.meowTv.ktvBridgeStop()
  } catch {
    /* ignore */
  }
}

function clearSession() {
  try {
    localStorage.removeItem(SESSION_KEY)
  } catch {
    /* ignore */
  }
}

function leaveLocal(msg = '') {
  stopTimers()
  stopScoring()
  stopMedia()
  onlineVocalOff.value = false
  resetVocalRouting()
  stopBridge()
  clearSession()
  resetDanmakuRuntime()
  queueOpen.value = false
  pickerOpen.value = false
  void exitFullscreen()
  room.value = null
  playerToken.value = ''
  currentEntryId.value = ''
  remoteUrl.value = ''
  qrSvg.value = ''
  if (msg) toast(msg)
}

async function restoreRoom() {
  try {
    const raw = localStorage.getItem(SESSION_KEY)
    if (!raw) return
    const s = JSON.parse(raw) as { roomId?: string; playerToken?: string; remoteBase?: string }
    if (!s.roomId || !s.playerToken) return
    playerToken.value = s.playerToken
    remoteBase.value = computeRemoteBase()
    pollFails = 0
    const res = await getKtvRoom(s.roomId, s.playerToken)
    if (!res.ok || !res.room) {
      clearSession()
      playerToken.value = ''
      return
    }
    room.value = res.room
    await refreshQr()
    if (pollTimer) window.clearInterval(pollTimer)
    pollTimer = window.setInterval(() => void poll(), 800)
    if (reportTimer) window.clearInterval(reportTimer)
    reportTimer = window.setInterval(() => {
      if (room.value?.current && !needsTap.value && !mediaError.value) reportState()
    }, 1800)
    await applyRoom(res.room)
    saveSession()
  } catch {
    clearSession()
  }
}

async function closeRoom() {
  if (!room.value) return
  try {
    await closeKtvRoom(room.value.id, playerToken.value)
  } catch {
    /* 即使请求失败也本地收起 */
  }
  leaveLocal('房间已关闭')
}

async function tvControl(type: string, payload: Record<string, unknown> = {}) {
  const r = room.value
  const t = playerToken.value
  if (!r || !t) return
  try {
    const res = await ktvCommand(r.id, t, type, payload)
    if (res.room) await applyRoom(res.room)
  } catch (e) {
    toast(e instanceof Error ? e.message : '操作失败')
  }
}

// ------------------------------------------------------------ 应用内点歌台
function normalizePickerRow(t: KtvSongItem, kind: 'local' | 'online' | 'video', index: number): KtvPickerRow {
  const local = kind === 'local'
  const title = String(t.title || '未知歌曲')
  const artists = Array.isArray(t.artists) ? t.artists.filter(Boolean) : []
  const isMv = t.mediaKind === 'mv' || kind === 'video'
  const badge = local
    ? (isMv ? 'MV' : t.ktv?.accompanimentId ? '分轨' : '本地')
    : kind === 'video'
      ? (t.platform === 'muse' ? '点歌机' : 'B站视频')
      : (t.sourceLabel || t.platform || '在线')
  const subParts = local
    ? [t.sourceName || '本地曲库', isMv ? 'MV' : '', t.ktv?.accompanimentId ? '含伴奏分轨' : '']
    : [t.album || t.sourceLabel || t.platform || '', t.durationMs ? formatTime(t.durationMs) : '']
  const online: KtvOnlineTrack | undefined = local
    ? undefined
    : {
        platform: String(t.platform || ''),
        remoteId: String(t.remoteId || ''),
        title,
        artists,
        album: t.album || '',
        coverUrl: t.coverUrl || '',
        previewUrl: t.previewUrl || '',
        // B 站条目永远是视频；即便旧数据丢了 mediaKind 也不能回退成唱片音频
        mediaKind: kind === 'video' || t.platform === 'bili' ? 'mv' : (t.mediaKind || 'audio'),
        sourceLabel: t.sourceLabel || '',
        extra: t.extra || {},
      }
  return {
    key: `${kind}:${t.id || t.platform || ''}:${t.remoteId || t.id || index}`,
    kind,
    title,
    artists,
    subtitle: [artists.join(' / ') || '未知歌手', ...subParts.filter(Boolean)].join(' · '),
    badge,
    cover: t.coverUrl || '',
    trackId: local ? String(t.id || '') : '',
    lang: (t as KtvSongItem & { lang?: string }).lang || '',
    online,
  }
}

async function ensurePickerCharts() {
  if (pickerTabs.value.length > 4) return
  try {
    const r = await fetchKtvCharts('hot')
    if (Array.isArray(r.charts) && r.charts.length) {
      pickerTabs.value = [
        VIDEO_TAB,
        FAV_TAB,
        HISTORY_TAB,
        LOCAL_TAB,
        ...r.charts.filter((c) => c.id !== 'local'),
      ]
    }
  } catch {
    /* 榜单失败不影响本地曲库点歌 */
  }
}

function rowFromLibraryItem(t: KtvLibraryItem, idx: number): KtvPickerRow {
  const online = t.online
  const kind: KtvPickerRow['kind'] = online ? ((t.mediaKind === 'mv' || online.mediaKind === 'mv' || online.platform === 'bili' || online.platform === 'muse') ? 'video' : 'online') : 'local'
  return {
    key: `${kind}:${online ? `${online.platform}:${online.remoteId}` : t.trackId || idx}`,
    kind,
    title: String(t.title || '未知歌曲'),
    artists: t.artists || [],
    subtitle: `${(t.artists || []).join(' / ') || '未知歌手'}${online ? ` · ${online.sourceLabel || online.platform || '在线'}` : ' · 本地'}`,
    badge: online ? (online.sourceLabel || (online.platform === 'muse' ? '点歌机' : online.platform === 'bili' ? 'B站视频' : '在线')) : '本地',
    cover: online?.coverUrl || '',
    trackId: t.trackId || '',
    online,
  }
}

async function refreshKtvLibrary() {
  try {
    const r = await fetchKtvLibrary()
    const favs = r.favorites || []
    favoriteKeys.value = favs.map((x) => itemFavKey(x)).filter(Boolean)
    favLibRows.value = favs.map((x, i) => rowFromLibraryItem(x, i))
    historyLibRows.value = (r.history || []).slice().reverse().map((x, i) => rowFromLibraryItem(x, i))
  } catch { /* ignore */ }
}

function itemFavKey(t: { online?: KtvOnlineTrack; trackId?: string; key?: string }): string {
  if (t.key) return t.key
  if (t.online?.remoteId) return `online:${t.online.platform}:${t.online.remoteId}`
  return t.trackId ? `local:${t.trackId}` : ''
}

function rowFavKey(it: KtvPickerRow): string {
  return it.online?.remoteId ? `online:${it.online.platform}:${it.online.remoteId}` : (it.trackId ? `local:${it.trackId}` : '')
}

function isRowFav(it: KtvPickerRow): boolean {
  return favoriteKeys.value.includes(rowFavKey(it))
}

async function toggleRowFavorite(it: KtvPickerRow) {
  const r = await toggleKtvFavorite({
    trackId: it.trackId || undefined,
    title: it.title,
    artists: it.artists,
    mediaKind: it.kind === 'local' ? undefined : 'mv',
    online: it.online,
  }).catch(() => null)
  if (!r?.ok) { toast(r?.msg || '收藏失败'); return }
  toast(r.favorited ? `已收藏：${it.title}` : `已取消收藏：${it.title}`)
  await refreshKtvLibrary()
}

function openPicker(tab = 'video') {
  if (!room.value) return
  queueOpen.value = false
  pickerOpen.value = true
  pickerQuery.value = ''
  pickerError.value = ''
  pickerBusyKey.value = ''
  pickerPicked.value = {}
  pickerTab.value = tab
  void refreshKtvLibrary()
  void ensurePickerCharts()
  void loadPickerTab(tab)
}

function openPickerFromQueue() {
  queueOpen.value = false
  openPicker('video')
}

function openQueueFromPicker() {
  pickerOpen.value = false
  queueOpen.value = true
}

function pickerPickedCount(key: string) {
  return pickerPicked.value[key] || 0
}

async function loadPickerTab(tab: string) {
  pickerTab.value = tab
  pickerQuery.value = ''
  pickerLoading.value = true
  pickerError.value = ''
  pickerRows.value = []
  pickerSourceState.value = {
    local: { status: 'idle', count: 0 },
    muse: { status: 'idle', count: 0 },
    bili: { status: 'idle', count: 0 },
    online: { status: 'idle', count: 0 },
  }
  const seq = ++pickerLoadSeq
  try {
    if (tab === 'video') {
      const r = await fetchKtvVideos('', pickerLang.value.trim())
      if (seq !== pickerLoadSeq) return
      const items = r.items || []
      pickerRows.value = items.map((t, i) => normalizePickerRow(t, 'video', i))
    } else if (tab === 'favorites' || tab === 'history') {
      await refreshKtvLibrary()
      if (seq !== pickerLoadSeq) return
      pickerRows.value = tab === 'favorites' ? favLibRows.value : historyLibRows.value
    } else if (tab === 'local') {
      const r = await searchKtvSongs('', { scope: 'local', pageSize: 60 })
      if (seq !== pickerLoadSeq) return
      const items = r.localItems || r.items || []
      pickerRows.value = items.map((t, i) => normalizePickerRow(t, 'local', i))
    } else {
      const r = await fetchKtvCharts(tab)
      if (seq !== pickerLoadSeq) return
      if (Array.isArray(r.charts) && r.charts.length) {
        pickerTabs.value = [
          VIDEO_TAB,
          FAV_TAB,
          HISTORY_TAB,
          LOCAL_TAB,
          ...r.charts.filter((c) => c.id !== 'local'),
        ]
      }
      const items = r.items || []
      pickerRows.value = items.map((t, i) =>
        normalizePickerRow(t, t.platform === 'bili' ? 'video' : 'online', i),
      )
    }
  } catch (e) {
    if (seq !== pickerLoadSeq) return
    pickerRows.value = []
    pickerError.value = e instanceof Error ? e.message : '加载失败，请稍后重试'
  } finally {
    if (seq === pickerLoadSeq) pickerLoading.value = false
  }
}

async function runPickerSearch() {
  const kw = pickerQuery.value.trim()
  if (!kw) {
    void loadPickerTab(pickerTab.value === 'search' ? 'video' : pickerTab.value)
    return
  }
  const lang = pickerLang.value.trim()
  pickerTab.value = 'search'
  pickerLoading.value = true
  pickerError.value = ''
  pickerRows.value = []
  pickerSourceState.value = {
    local: { status: 'loading', count: 0 },
    muse: { status: 'loading', count: 0 },
    bili: { status: 'loading', count: 0 },
    online: { status: 'loading', count: 0 },
  }
  const seq = ++pickerLoadSeq
  const seen = new Set<string>()
  const mark = (key: PickerSearchSource, status: PickerSourceStatus, count = 0) => {
    if (seq !== pickerLoadSeq) return
    pickerSourceState.value = {
      ...pickerSourceState.value,
      [key]: { status, count },
    }
  }
  const append = (key: PickerSearchSource, rows: KtvPickerRow[]) => {
    if (seq !== pickerLoadSeq) return
    let added = 0
    for (const r of rows) {
      if (seen.has(r.key)) continue
      seen.add(r.key)
      pickerRows.value.push(r)
      added++
    }
    mark(key, 'done', added)
  }
  const fail = (key: PickerSearchSource, e: unknown) => {
    if (seq !== pickerLoadSeq) return
    mark(key, 'error')
    console.warn('[ktv] search source failed:', key, e)
  }

  // 和各端视频搜索页同一思路：各源并行发出，谁先返回谁先追加到列表，
  // 不等待最慢的源；搜索按钮/状态行只显示仍在等待的源。
  const localTask = searchKtvSongs(kw, { scope: 'local', pageSize: 40 })
    .then((r) => {
      const items = r.localItems || r.items || []
      append('local', items.map((t, i) => normalizePickerRow(t, 'local', i)))
    })
    .catch((e) => fail('local', e))
  const museTask = fetchKtvVideos(kw, lang, 'muse')
    .then((r) => {
      const items = r.items || []
      append('muse', items.map((t, i) => normalizePickerRow(t, 'video', i)))
    })
    .catch((e) => fail('muse', e))
  const biliTask = fetchKtvVideos(kw, lang, 'bili')
    .then((r) => {
      const items = r.items || []
      append('bili', items.map((t, i) => normalizePickerRow(t, 'video', i)))
    })
    .catch((e) => fail('bili', e))
  const onlineTask = searchKtvSongs(kw, { scope: 'music', pageSize: 20 })
    .then((r) => {
      const items = r.online || []
      append('online', items.map((t, i) => normalizePickerRow(t, 'online', i)))
    })
    .catch((e) => fail('online', e))

  await Promise.allSettled([localTask, museTask, biliTask, onlineTask])
  if (seq !== pickerLoadSeq) return
  pickerLoading.value = false
  if (!pickerRows.value.length && pickerFailedLabels.value.length) {
    pickerError.value = `搜索失败：${pickerFailedLabels.value.join(' / ')} 暂时不可用`
  }
}

function clearPickerSearch() {
  pickerQuery.value = ''
  void loadPickerTab('video')
}

async function enqueuePicker(it: KtvPickerRow) {
  const r = room.value
  const t = playerToken.value
  if (!r || !t || pickerBusyKey.value) return
  if (it.kind === 'local' && !it.trackId) {
    toast('本地歌曲信息不完整，无法点歌')
    return
  }
  if (it.kind !== 'local' && !it.online?.remoteId) {
    toast('在线歌曲信息不完整，无法点歌')
    return
  }
  pickerBusyKey.value = it.key
  try {
    const payload = it.kind === 'local' ? { trackId: it.trackId } : { online: it.online }
    const res = await ktvCommand(r.id, t, 'enqueue', payload)
    if (res.room) await applyRoom(res.room)
    pickerPicked.value = { ...pickerPicked.value, [it.key]: (pickerPicked.value[it.key] || 0) + 1 }
    toast(`已点：${it.title}`)
  } catch (e) {
    toast(e instanceof Error ? e.message : '点歌失败')
  } finally {
    pickerBusyKey.value = ''
  }
}

function seekTo(ms: number) {
  void tvControl('seek', { positionMs: Math.max(0, Math.round(ms)) })
}

function seekBy(deltaMs: number) {
  if (!current.value) return
  const max = durationMs.value > 0 ? durationMs.value : Number.MAX_SAFE_INTEGER
  seekTo(Math.max(0, Math.min(max, positionMs.value + deltaMs)))
}

/** 与点播播放器一致：PC 伪全屏时补一次窗口全屏（WebView2 只撑满 WebView 不够） */
let winFsOn = false
async function setWindowFullscreen(on: boolean) {
  if (!isDesktopShell() || winFsOn === on) return
  try {
    await tauriInvoke('desktop_set_fullscreen', { enabled: on })
    winFsOn = on
  } catch {
    /* 老版本桌面壳没有这条命令：保持伪全屏即可 */
  }
}

async function exitFullscreen() {
  if (isDesktopShell()) void setWindowFullscreen(false)
  pseudoFs.value = false
  if (document.fullscreenElement) await document.exitFullscreen().catch(() => {})
  fullscreen.value = !!document.fullscreenElement
}

/**
 * 对齐点播播放器（VideoPlayer.toggleFullscreen）：
 * 容器级 requestFullscreen，成功即真全屏；被拒（TV WebView 没有
 * onShowCustomView）时降级为 fixed 撑满视口的伪全屏，并通过
 * meow:pseudofs 通知 App 收起悬浮入口。
 */
async function toggleFullscreen() {
  const el = stageEl.value
  if (!el) return
  if (pseudoFs.value || document.fullscreenElement) {
    await exitFullscreen()
    return
  }
  try {
    await el.requestFullscreen()
    fullscreen.value = true
    if (isDesktopShell()) void setWindowFullscreen(true)
  } catch {
    pseudoFs.value = true
    fullscreen.value = true
    if (isDesktopShell()) void setWindowFullscreen(true)
  }
}

function onFullscreenChange() {
  fullscreen.value = !!document.fullscreenElement
  if (document.fullscreenElement) pseudoFs.value = false
}

watch(pseudoFs, (v) => {
  window.dispatchEvent(new CustomEvent('meow:pseudofs', { detail: v }))
})

let fsFocusTimer: number | undefined
function focusFsToggle() {
  const w = window as unknown as { __meowTvFocus?: (el: Element, pin?: boolean) => void }
  const btn = stageEl.value?.querySelector('[data-tv-fs-toggle]') as HTMLElement | null
  if (btn && typeof w.__meowTvFocus === 'function') w.__meowTvFocus(btn, true)
}

watch(
  isFullscreen,
  (on) => {
    document.documentElement.classList.toggle('ktv-fullscreen-open', on)
    if (on) {
      // 对齐点播全屏：竖屏进入全屏时把 Activity 转横屏；横屏 / TV 不动
      if (!rotatedByFs && window.innerHeight > window.innerWidth) {
        rotatedByFs = true
        shellSetOrientation('landscape')
        void lockLandscapeQuietly()
      }
    } else {
      restoreFsOrientation()
    }
    // Vue 重渲染会重写 className，遥控器焦点要在下一拍补回全屏切换按钮；
    // 退出时 App 的 scope 关闭逻辑可能晚一拍清焦点，稍等再落一次。
    if (isTvShell()) {
      if (fsFocusTimer) window.clearTimeout(fsFocusTimer)
      if (on) void nextTick(focusFsToggle)
      else fsFocusTimer = window.setTimeout(focusFsToggle, 80)
    }
  },
  { immediate: true },
)

function onKtvKey(e: KeyboardEvent) {
  if (e.key !== 'Escape') return
  if (remoteOpen.value) {
    e.preventDefault()
    remoteOpen.value = false
    return
  }
  if (pickerOpen.value) {
    e.preventDefault()
    pickerOpen.value = false
    return
  }
  if (queueOpen.value) {
    e.preventDefault()
    queueOpen.value = false
    return
  }
  if (isFullscreen.value) {
    e.preventDefault()
    void exitFullscreen()
  }
}

function onProgressClick(e: MouseEvent) {
  const target = e.currentTarget as HTMLElement | null
  if (!target || !durationMs.value) return
  const rect = target.getBoundingClientRect()
  const ratio = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width))
  seekTo(ratio * durationMs.value)
}

onMounted(() => {
  window.addEventListener('keydown', onKtvKey)
  document.addEventListener('fullscreenchange', onFullscreenChange)
  void restoreRoom()
})

onBeforeUnmount(() => {
  if (fsFocusTimer) {
    window.clearTimeout(fsFocusTimer)
    fsFocusTimer = undefined
  }
  window.removeEventListener('keydown', onKtvKey)
  document.removeEventListener('fullscreenchange', onFullscreenChange)
  if (pseudoFs.value) {
    pseudoFs.value = false
    window.dispatchEvent(new CustomEvent('meow:pseudofs', { detail: false }))
  }
  if (document.fullscreenElement && stageEl.value?.contains(document.fullscreenElement)) {
    void document.exitFullscreen().catch(() => {})
  }
  restoreFsOrientation()
  if (isDesktopShell()) void setWindowFullscreen(false)
  document.documentElement.classList.remove('ktv-fullscreen-open')
  resetDanmakuRuntime()
  stopTimers()
  stopScoring()
  stopMedia()
  stopBridge()
})
</script>

<template>
  <div
    ref="stageEl"
    class="ktv-stage"
    :class="{ 'is-fullscreen': isFullscreen, 'is-setup': !room, 'is-idle': !current, 'has-song': !!current }"
    :data-tv-scope="isFullscreen ? '' : undefined"
    :data-tv-keep-open="isFullscreen ? '' : undefined"
  >
    <div v-if="!room" class="ktv-setup card-panel">
      <div class="ktv-setup-icon" aria-hidden="true">🎤</div>
      <div class="ktv-setup-title-row">
        <h2 class="ktv-setup-title">KTV 房间模式</h2>
        <button type="button" class="ktv-guide-link" @click="emit('openGuide')">看《KTV》说明</button>
      </div>
      <p class="ktv-setup-hint">
        在电视上开一个房间，手机/平板打开本应用「音乐 → KTV」即可自动发现并连接遥控；也可以继续用扫码遥控。曲库支持本地/NAS 音乐与 MV、在线音乐（需洛雪源）以及 B 站 KTV 视频（需 Node 运行时）。
      </p>
      <div class="ktv-setup-row">
        <input
          v-model="roomName"
          class="ktv-input"
          maxlength="24"
          placeholder="房间名称（如：客厅 KTV）"
          @keydown.enter="startRoom()"
        />
        <button type="button" class="ktv-btn accent" :disabled="busy" @click="startRoom()">
          {{ busy ? '开启中…' : '开启 KTV 房间' }}
        </button>
      </div>
      <div class="ktv-setup-remote">
        <button type="button" class="ktv-btn" @click="remoteOpen = true">
          连接附近 KTV（手机遥控）
        </button>
        <span class="ktv-setup-tip">同一 Wi-Fi 下自动发现已开房的电视 / 电脑，无需打开浏览器网页</span>
      </div>
      <p v-if="error" class="ktv-err">{{ error }}</p>
      <p class="ktv-setup-tip">
        提示：电视本机模式没有局域网自动桥接时，请改用「设置 → 后端地址」连接家庭 NAS / PC / Docker 后端后再开房。
      </p>
    </div>

    <template v-else>
      <div class="ktv-atmo" aria-hidden="true">
        <span class="ktv-atmo-orb one" />
        <span class="ktv-atmo-orb two" />
        <span class="ktv-atmo-grid" />
      </div>

      <header class="ktv-topbar">
        <div class="ktv-brand">
          <span class="ktv-logo" aria-hidden="true">♪</span>
          <div class="ktv-brand-text">
            <div class="ktv-roomname">{{ room.name }}</div>
            <div class="ktv-roommeta">房间码 <b>{{ roomCode }}</b> · {{ queueTotal }} 首</div>
          </div>
        </div>
        <div class="ktv-top-actions">
          <button type="button" class="ktv-chip primary" @click="openPicker('video')">
            ＋ 点歌
          </button>
          <button
            type="button"
            class="ktv-chip"
            :class="{ on: danmakuEnabled }"
            :aria-pressed="danmakuEnabled"
            @click="toggleDanmaku()"
          >
            <span class="ktv-chip-dot" />弹幕 {{ danmakuEnabled ? '开' : '关' }}
          </button>
          <button type="button" class="ktv-chip" :class="{ on: queueTotal > 0 }" @click="queueOpen = true">
            已点 {{ queueTotal }}
          </button>
          <button
            type="button"
            class="ktv-chip primary"
            data-tv-fs-toggle
            :data-tv-first="isFullscreen ? '' : undefined"
            @click="toggleFullscreen()"
          >
            {{ isFullscreen ? '退出全屏' : '全屏' }}
          </button>
          <button type="button" class="ktv-chip danger" @click="closeRoom()">关闭房间</button>
        </div>
      </header>

      <!-- 候场/待机：大二维码 + 包厢氛围 -->
      <section v-if="!current" class="ktv-idle-hero">
        <div class="ktv-idle-copy">
          <div class="ktv-eyebrow">MEOW KTV · 客厅包厢</div>
          <h2 class="ktv-idle-title">今晚开唱</h2>
          <p class="ktv-idle-sub">本机点歌 · 手机扫码点歌 · 遥控切歌 · 切原伴唱 · 发弹幕</p>
          <div class="ktv-idle-room-row">
            <div class="ktv-idle-room">
              <span>房间码</span>
              <b>{{ roomCode }}</b>
            </div>
            <button type="button" class="ktv-idle-pick" @click="openPicker('video')">
              ＋ 本机点歌
            </button>
          </div>
          <div class="ktv-idle-steps">
            <span><i>1</i> 本机 / 手机点歌</span>
            <span><i>2</i> 搜索或选榜单</span>
            <span><i>3</i> 开麦开唱</span>
          </div>
          <div class="ktv-idle-eq" aria-hidden="true">
            <i v-for="n in 18" :key="n" :style="{ '--i': String(n) }" />
          </div>
        </div>
        <aside class="ktv-idle-qr-card">
          <div class="ktv-qr-eyebrow">SCAN TO SING</div>
          <div class="ktv-qr-title">手机扫码点歌</div>
          <!-- eslint-disable-next-line vue/no-v-html -->
          <div v-if="qrSvg" class="ktv-qr" v-html="qrSvg" />
          <div v-else class="ktv-qr-fallback">请用手机浏览器打开下方地址</div>
          <div class="ktv-qr-code">房间码 <b>{{ roomCode }}</b></div>
          <div class="ktv-qr-url">{{ remoteUrl || '当前无法生成手机可达地址：请在设置配置共享后端，或检查 TV 局域网桥' }}</div>
          <div v-if="!qrSvg && roomCode" class="ktv-qr-hint">也可在手机遥控页手动输入房间码 {{ roomCode }}（需共享后端模式）</div>
          <div class="ktv-qr-hint">手机和电视需在同一局域网</div>
        </aside>
      </section>

      <!-- 演唱舞台：全幅 MV / 音频视觉 + 歌词 + 弹幕 + 底部控制坞 -->
      <section v-else class="ktv-main-stage">
        <div class="ktv-media-wrap" :class="{ 'is-mv': isMv, 'is-playing': playing, 'has-lyrics': lyricWindow.length > 0 }">
          <audio
            :key="'audio-' + audioElKey"
            ref="audioEl"
            class="ktv-audio-hidden"
            preload="metadata"
            @timeupdate="onMediaTime"
            @durationchange="onLoadedMeta"
            @loadedmetadata="onLoadedMeta"
            @play="onMediaPlaying"
            @pause="onMediaPaused"
            @ended="onMediaEnded"
            @error="onMediaError"
          />
          <video
            :key="'video-' + videoElKey"
            ref="videoEl"
            v-show="isMv"
            class="ktv-video"
            playsinline
            preload="metadata"
            @timeupdate="onMediaTime"
            @durationchange="onLoadedMeta"
            @loadedmetadata="onLoadedMeta"
            @play="onMediaPlaying"
            @pause="onMediaPaused"
            @ended="onMediaEnded"
            @error="onMediaError"
          />
          <div v-if="!isMv" class="ktv-audio-bg" aria-hidden="true">
            <span class="ktv-bg-orb" />
            <span class="ktv-bg-orb second" />
            <div class="ktv-vinyl-wrap">
              <div class="ktv-disc" :class="{ spinning: playing }"><span>♪</span></div>
              <div class="ktv-eq" :class="{ on: playing }">
                <i v-for="n in 16" :key="n" />
              </div>
            </div>
          </div>

          <!-- 复用点播页 Canvas 弹幕：支持滚动/顶部/底部、颜色、密度与轨道策略 -->
          <div ref="dmHostEl" class="ktv-dm-layer" aria-hidden="true" />

          <div v-if="lyricWindow.length" class="ktv-media-lyrics" :class="{ 'is-mv': isMv }">
            <div
              v-for="(ln, i) in lyricWindow"
              :key="ln.timeMs + '-' + i"
              class="ktv-lyric-line"
              :class="ln.state"
            >
              <template v-if="ln.state === 'current'">
                <span class="ktv-lyric-fill" :style="{ '--p': activeLyricPct + '%' }">{{ ln.text }}</span>
              </template>
              <template v-else>{{ ln.text }}</template>
            </div>
          </div>
          <div v-else-if="!isMv" class="ktv-no-lyric-overlay">暂无歌词</div>

          <div v-if="scoringOn" class="ktv-score-card">
            <span class="ktv-score-label">人声评分</span>
            <b>{{ Math.round(scoreValue) }}</b>
            <i :style="{ width: Math.round(scoreValue) + '%' }" />
          </div>
          <div class="ktv-song-overlay">
            <div class="ktv-song-kicker">{{ isMv ? 'MV 演唱' : '伴奏演唱' }}</div>
            <div class="ktv-song-title">{{ current?.title || '等待点歌' }}</div>
            <div class="ktv-song-sub">
              {{ (current?.artists || []).join(' / ') || '本地曲库' }}
              <span v-if="current?.singer" class="ktv-singer"> · {{ current.singer }} 点</span>
            </div>
            <div class="ktv-song-tags">
              <span class="ktv-tag accent">{{ canAccompaniment ? (vocalMode === 'accompaniment' ? '伴奏' : '原唱') : onlineVocalOff ? '去人声' : '在线混音' }}</span>
              <span v-if="current?.online && current.online.platform === 'muse'" class="ktv-tag">点歌机</span>
              <span v-else-if="current?.online" class="ktv-tag">在线</span>
              <span v-if="isMv" class="ktv-tag">MV</span>
            </div>
          </div>

          <button
            v-if="qrSvg"
            type="button"
            class="ktv-qr-badge"
            title="扫码点歌"
            @click="queueOpen = true"
          >
            <!-- eslint-disable-next-line vue/no-v-html -->
            <span class="ktv-qr-badge-code" v-html="qrSvg" />
            <span class="ktv-qr-badge-label">扫码点歌</span>
          </button>

          <div v-if="needsTap" class="ktv-tap-cover">
            <button type="button" class="ktv-btn accent big" @click="onUserTapPlay()">点按开始播放</button>
          </div>
          <div v-if="mediaError" class="ktv-media-error">{{ mediaError }}</div>
        </div>

        <div class="ktv-bottom-dock">
          <div class="ktv-dock-top">
            <div class="ktv-progress-row">
              <span class="ktv-time">{{ formatTime(positionMs) }}</span>
              <div class="ktv-progress" role="slider" aria-label="播放进度" @click="onProgressClick">
                <i :style="{ width: progressPct + '%' }" />
              </div>
              <span class="ktv-time">{{ formatTime(durationMs) }}</span>
            </div>
            <div class="ktv-dock-tools">
              <button
                v-if="current && skipIntroEnd() > 0 && positionMs < skipIntroEnd() * 1000"
                type="button"
                class="ktv-queue-btn"
                @click="skipIntro()"
              >
                跳过片头
              </button>
              <button v-if="current && qualityLabel()" type="button" class="ktv-queue-btn" @click="cycleQuality()">
                画质 {{ qualityLabel() }}
              </button>
              <button v-if="lyrics.length" type="button" class="ktv-queue-btn" title="歌词提前 0.5 秒" @click="changeLyricOffset(-500)">
                词 -0.5
              </button>
              <span v-if="lyrics.length" class="ktv-queue-btn static">{{ lyricOffsetLabel() }}</span>
              <button v-if="lyrics.length" type="button" class="ktv-queue-btn" title="歌词延后 0.5 秒" @click="changeLyricOffset(500)">
                词 +0.5
              </button>
              <button type="button" class="ktv-queue-btn" :class="{ on: scoringOn }" @click="toggleScoring()">
                {{ scoringOn ? `评分 ${Math.round(scoreValue)}` : '评分' }}
              </button>
              <button v-if="scoringOn" type="button" class="ktv-queue-btn" :class="{ on: micFxOn }" @click="toggleMicFx()">
                混响
              </button>
              <button type="button" class="ktv-queue-btn" @click="queueOpen = true">
                已点 <b>{{ queueTotal }}</b>
              </button>
            </div>
          </div>
          <div class="ktv-controls">
            <button type="button" class="ktv-ctrl" :disabled="!current" @click="seekBy(-10000)">
              <span class="ic">−10</span><span>后退</span>
            </button>
            <button type="button" class="ktv-ctrl" :disabled="!current" @click="tvControl('replay')">
              <span class="ic">↺</span><span>重唱</span>
            </button>
            <button
              type="button"
              class="ktv-ctrl primary"
              :disabled="!current"
              @click="tvControl(playing ? 'pause' : 'play')"
            >
              <span class="ic">{{ playing ? '❚❚' : '▶' }}</span><span>{{ playing ? '暂停' : '播放' }}</span>
            </button>
            <button type="button" class="ktv-ctrl" :disabled="!current" @click="seekBy(10000)">
              <span class="ic">+10</span><span>前进</span>
            </button>
            <button type="button" class="ktv-ctrl" :disabled="!current" @click="tvControl('skip')">
              <span class="ic">⏭</span><span>切歌</span>
            </button>
            <button
              type="button"
              class="ktv-ctrl"
              :disabled="!current"
              :title="canAccompaniment ? '切换原唱/伴奏' : '在线曲目：用声道去人声模拟伴唱'"
              @click="toggleOnlineVocal()"
            >
              <span class="ic">{{ canAccompaniment ? (vocalMode === 'accompaniment' ? '原' : '伴') : '伴' }}</span>
              <span>{{ canAccompaniment ? (vocalMode === 'accompaniment' ? '切原唱' : '切伴奏') : (onlineVocalOff ? '切原唱' : '切伴唱') }}</span>
            </button>
          </div>
        </div>
      </section>

      <!-- 已点队列抽屉 -->
      <Transition name="ktv-drawer-fade">
        <div v-if="queueOpen" class="ktv-drawer-mask" @click.self="queueOpen = false">
          <aside class="ktv-drawer" data-tv-scope data-tv-keep-open>
            <div class="ktv-drawer-head">
              <div>
                <div class="ktv-drawer-title">已点队列</div>
                <div class="ktv-drawer-sub">已点 {{ queueTotal }} 首 · 待唱 {{ queue.length }} 首</div>
              </div>
              <div class="ktv-drawer-head-actions">
                <button type="button" class="ktv-chip primary" @click="openPickerFromQueue()">＋ 点歌</button>
                <button type="button" class="ktv-chip" data-tv-first @click="queueOpen = false">关闭</button>
              </div>
            </div>
            <div v-if="current" class="ktv-drawer-now">
              <div class="ktv-drawer-now-main">
                <span class="ktv-drawer-now-label">正在唱</span>
                <div class="ktv-drawer-now-title">{{ current.title }}</div>
                <div class="ktv-drawer-now-sub">{{ (current.artists || []).join(' / ') }}</div>
              </div>
              <div class="ktv-drawer-now-actions">
                <button type="button" class="ktv-mini-btn" @click="tvControl('replay')">重唱</button>
                <button type="button" class="ktv-mini-btn danger" @click="tvControl('skip')">切歌</button>
              </div>
            </div>
            <div v-if="!queue.length" class="ktv-queue-empty">
              <span>还没有待唱歌曲，可以继续点歌或让手机扫码加入</span>
              <button type="button" class="ktv-mini-btn accent" @click="openPickerFromQueue()">＋ 继续点歌</button>
            </div>
            <div class="ktv-drawer-list">
              <div v-for="(e, i) in queue" :key="e.id" class="ktv-queue-item">
                <div class="ktv-queue-index">{{ String(i + 1).padStart(2, '0') }}</div>
                <div class="ktv-queue-main">
                  <div class="ktv-queue-title">{{ e.title }}</div>
                  <div class="ktv-queue-sub">
                    {{ (e.artists || []).join(' / ') }}<span v-if="e.singer"> · {{ e.singer }}</span>
                  </div>
                </div>
                <div class="ktv-queue-actions">
                  <button type="button" class="ktv-mini-btn" @click="tvControl('top', { entryId: e.id })">置顶</button>
                  <button type="button" class="ktv-mini-btn danger" @click="tvControl('remove', { entryId: e.id })">删除</button>
                </div>
              </div>
            </div>
            <div class="ktv-drawer-foot">
              <div class="ktv-drawer-qr" v-if="qrSvg" v-html="qrSvg" />
              <div class="ktv-drawer-foot-text">
                <div>也可手机扫码点歌</div>
                <div class="ktv-drawer-foot-url">{{ remoteUrl || '请在设置配置共享后端或检查 TV 局域网桥' }}</div>
              </div>
            </div>
          </aside>
        </div>
      </Transition>

      <!-- 应用内点歌台：TV/PC/Web 自身即可搜歌、看榜单、点歌 -->
      <Transition name="ktv-drawer-fade">
        <div v-if="pickerOpen" class="ktv-picker-mask" @click.self="pickerOpen = false">
          <section class="ktv-picker" data-tv-scope data-tv-keep-open aria-label="应用内点歌台">
            <header class="ktv-picker-head">
              <div>
                <div class="ktv-picker-title">点歌台</div>
                <div class="ktv-picker-sub">KTV 视频优先 · 也支持本地曲库、在线音乐与 B 站视频</div>
              </div>
              <div class="ktv-picker-head-actions">
                <button
                  type="button"
                  class="ktv-chip"
                  :class="{ on: queueTotal > 0 }"
                  @click="openQueueFromPicker()"
                >
                  已点 {{ queueTotal }}
                </button>
                <button type="button" class="ktv-chip" data-tv-first @click="pickerOpen = false">关闭</button>
              </div>
            </header>
            <div class="ktv-picker-search">
              <input
                v-model="pickerQuery"
                class="ktv-picker-input"
                maxlength="60"
                placeholder="搜索歌名 / 歌手（留空则浏览当前分类）"
                @keydown.enter.prevent="runPickerSearch()"
              />
              <button
                type="button"
                class="ktv-chip primary ktv-picker-search-btn"
                :disabled="pickerLoading && pickerSearching"
                @click="runPickerSearch()"
              >
                <i v-if="pickerLoading && pickerSearching" class="ktv-spin" aria-hidden="true"></i>
                {{ pickerLoading && pickerSearching ? '搜索中…' : '搜索' }}
              </button>
              <button v-if="pickerSearching || pickerQuery" type="button" class="ktv-chip" @click="clearPickerSearch()">清空</button>
            </div>
            <div class="ktv-picker-tabs">
              <button
                v-for="t in pickerTabs"
                :key="t.id"
                type="button"
                class="ktv-picker-tab"
                :class="{ on: !pickerSearching && pickerTab === t.id }"
                @click="loadPickerTab(t.id)"
              >
                {{ t.name }}
              </button>
              <span v-if="pickerSearching" class="ktv-picker-tab on">搜索结果</span>
            </div>
            <div class="ktv-picker-filters">
              <PillSelect
                :model-value="pickerLang"
                :options="PICKER_LANG_OPTIONS"
                aria-label="按语种筛选"
                @update:model-value="onPickerLangChange"
              />
              <input v-model="pickerArtist" class="ktv-filter-input" placeholder="按歌手/分类筛选当前列表" />
              <span v-if="!pickerLoading" class="ktv-picker-filter-count">{{ pickerFiltered.length }} / {{ pickerRows.length }} 首</span>
            </div>
            <div class="ktv-picker-status" :class="{ loading: pickerLoading, error: !!pickerError && !pickerLoading }" :aria-busy="pickerLoading">
              <template v-if="pickerLoading">
                <i class="ktv-spin" aria-hidden="true"></i>
                <span>{{ pickerSearching ? `正在搜索「${pickerQuery.trim()}」…` : '正在加载…' }}</span>
                <template v-if="pickerSearching">
                  <em v-if="pickerRows.length">已到 {{ pickerRows.length }} 首</em>
                  <em v-if="pickerPendingLabels.length">等待：{{ pickerPendingLabels.join(' / ') }}</em>
                </template>
              </template>
              <template v-else-if="pickerError">{{ pickerError }}</template>
              <template v-else>
                <span v-if="pickerRows.length">共 {{ pickerFiltered.length }} 首 · 点歌后加入队列</span>
                <em v-if="pickerSearching && pickerFailedLabels.length" class="ktv-picker-partial-fail">部分源失败：{{ pickerFailedLabels.join(' / ') }}</em>
              </template>
            </div>
            <div class="ktv-picker-list">
              <div v-if="pickerLoading && !pickerRows.length" class="ktv-picker-skeleton" aria-hidden="true">
                <div v-for="n in 4" :key="n" class="ktv-skel-row">
                  <span class="ktv-skel-cover" />
                  <div class="ktv-skel-main">
                    <i class="ktv-skel-line long" />
                    <i class="ktv-skel-line short" />
                  </div>
                  <span class="ktv-skel-btn" />
                </div>
              </div>
              <div v-if="!pickerLoading && !pickerFiltered.length" class="ktv-picker-empty">
                {{ pickerError || (pickerSearching ? '没有找到相关歌曲，换个关键词试试' : pickerTab === 'favorites' ? '还没有 KTV 收藏，点歌曲右侧的 ☆ 即可收藏' : pickerTab === 'history' ? '还没有已唱记录' : '暂无歌曲，可搜索或切换热门榜单') }}
              </div>
              <div v-for="it in pickerFiltered" :key="it.key" class="ktv-picker-row">
                <div class="ktv-picker-cover" :class="{ mv: it.kind === 'video' }">
                  <img v-if="it.cover" :src="it.cover" alt="" loading="lazy" @error="it.cover = ''" />
                  <span v-else>{{ it.kind === 'video' ? '▶' : '♪' }}</span>
                </div>
                <div class="ktv-picker-main">
                  <div class="ktv-picker-name">
                    {{ it.title }}<span class="ktv-picker-badge">{{ it.badge }}</span>
                  </div>
                  <div class="ktv-picker-meta">{{ it.subtitle }}</div>
                </div>
                <button
                  type="button"
                  class="ktv-mini-btn ktv-pick-fav"
                  :class="{ on: isRowFav(it) }"
                  :title="isRowFav(it) ? '取消收藏' : '收藏到 KTV'"
                  @click="toggleRowFavorite(it)"
                >
                  {{ isRowFav(it) ? '★' : '☆' }}
                </button>
                <button
                  type="button"
                  class="ktv-mini-btn"
                  :class="{ accent: !pickerPickedCount(it.key), picked: pickerPickedCount(it.key) > 0 }"
                  :disabled="pickerBusyKey === it.key"
                  @click="enqueuePicker(it)"
                >
                  {{ pickerBusyKey === it.key ? '加入中…' : pickerPickedCount(it.key) ? `已点 ×${pickerPickedCount(it.key)}` : '＋ 点歌' }}
                </button>
              </div>
            </div>
            <footer class="ktv-picker-foot">
              本机可连续点歌；手机扫码点歌、遥控与弹幕继续同时可用。
            </footer>
          </section>
        </div>
      </Transition>
    </template>

    <Transition name="dlg-fade">
      <div v-if="toastMsg" class="ktv-toast" role="status">{{ toastMsg }}</div>
    </Transition>

    <KtvRemotePanel
      v-if="remoteOpen || (hasDeepRemote && !deepDismissed)"
      :initial-base="hasDeepRemote ? deepRemoteBase : undefined"
      :initial-room="hasDeepRemote ? deepRemoteRoom : undefined"
      :initial-pair="hasDeepRemote ? deepRemotePair : undefined"
      @close="remoteOpen = false; deepDismissed = true"
    />
  </div>
</template>

<style scoped>
.ktv-stage {
  --ktv-accent: var(--color-accent, #03dac5);
  --ktv-pink: #ff6fb5;
  --ktv-amber: #ffd166;
  --ktv-panel: rgba(10, 15, 26, 0.72);
  position: relative;
  color: #fff;
}
.ktv-stage.is-setup {
  display: block;
  height: auto;
}
.ktv-stage.is-fullscreen {
  position: fixed;
  top: 0;
  right: 0;
  bottom: 0;
  left: 0;
  width: auto;
  height: auto;
  max-width: none;
  max-height: none;
  min-height: 0;
  aspect-ratio: auto;
  margin: 0;
  border-radius: 0;
  border: 0;
  /* 盖过 App 顶栏 / 悬浮入口 / 底栏（它们在 30 / 40 层） */
  z-index: 1000;
}
.ktv-setup-remote {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 0.6rem;
  flex-wrap: wrap;
  margin-top: 0.75rem;
}
.ktv-setup-remote .ktv-setup-tip {
  margin: 0;
}
.ktv-setup {
  max-width: 50rem;
  margin: 1rem auto;
  text-align: center;
  padding: 2.4rem 1.6rem 2rem;
  border-radius: 1.5rem;
  border: 1px solid var(--color-line);
  background:
    radial-gradient(circle at 50% 0%, rgba(3, 218, 197, 0.16), transparent 58%),
    linear-gradient(180deg, var(--color-card), var(--color-surface));
  box-shadow: 0 24px 60px -34px rgba(0, 0, 0, 0.85);
  position: relative;
  overflow: hidden;
}
.ktv-setup::before {
  content: '';
  position: absolute;
  top: -40%;
  left: 50%;
  width: 36rem;
  height: 12rem;
  margin-left: -18rem;
  background: radial-gradient(ellipse at center, rgba(255, 111, 181, 0.14), transparent 70%);
  pointer-events: none;
}
.ktv-setup-icon {
  width: 4.4rem;
  height: 4.4rem;
  margin: 0 auto;
  display: grid;
  place-items: center;
  border-radius: 50%;
  background: linear-gradient(145deg, rgba(3, 218, 197, 0.22), rgba(255, 111, 181, 0.22));
  border: 1px solid rgba(255, 255, 255, 0.16);
  font-size: 2rem;
  box-shadow: 0 18px 42px -22px var(--color-accent);
}
.ktv-setup-title {
  font-size: 1.65rem;
  font-weight: 800;
  letter-spacing: 0.01em;
  color: var(--color-ink);
  margin-top: 0.7rem;
}
.ktv-setup-title-row {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 0.7rem;
  flex-wrap: wrap;
  margin-top: 0.7rem;
}
.ktv-setup-title-row .ktv-setup-title {
  margin-top: 0;
}
.ktv-guide-link {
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
.ktv-guide-link:hover,
.ktv-guide-link:focus-visible {
  text-decoration: underline;
}
.ktv-setup-hint {
  font-size: var(--fs-base);
  color: var(--color-ink-2);
  line-height: 1.75;
  margin: 0.65rem auto 1.35rem;
  max-width: 36rem;
}
.ktv-setup-row {
  display: flex;
  gap: 0.6rem;
  justify-content: center;
  flex-wrap: wrap;
}
.ktv-input {
  min-width: 16rem;
  flex: 1;
  max-width: 24rem;
  padding: 0.7rem 0.9rem;
  border-radius: 0.85rem;
  border: 1px solid var(--color-line);
  background: var(--color-surface);
  color: var(--color-ink);
  font-size: var(--fs-base);
  outline: none;
}
.ktv-input:focus {
  border-color: var(--color-accent);
  box-shadow: 0 0 0 3px rgba(3, 218, 197, 0.16);
}
.ktv-setup-tip {
  font-size: var(--fs-mini);
  color: var(--color-ink-3);
  line-height: 1.65;
  margin-top: 1.2rem;
}
.ktv-err {
  color: #ff7b7b;
  font-size: var(--fs-sm);
  margin-top: 0.6rem;
}
.ktv-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 0.55rem 0.85rem;
  border-radius: 0.75rem;
  border: 1px solid var(--color-line);
  background: var(--color-surface);
  color: var(--color-ink);
  font-size: var(--fs-sm);
  cursor: pointer;
  white-space: nowrap;
}
.ktv-btn:hover:not(:disabled) {
  background: var(--color-card-hover);
  border-color: var(--color-accent);
}
/* 焦点框统一交给 tv-nav 的 .meow-tv-focus，避免 outline 与 box-shadow 环叠加 */
.ktv-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
.ktv-btn.accent {
  background: var(--color-accent);
  border-color: transparent;
  color: var(--color-on-accent);
  font-weight: 700;
  box-shadow: 0 10px 24px -14px var(--color-accent);
}
.ktv-btn.on {
  color: var(--color-accent);
  border-color: var(--color-accent);
}
.ktv-btn.danger {
  color: #ff7b7b;
}
.ktv-btn.big {
  padding: 0.95rem 1.6rem;
  font-size: var(--fs-lg);
  border-radius: 1rem;
}

/* ---------------- 房间主舞台 ---------------- */
/*
 * 默认值同时是老内核（WebView 66，不支持 aspect-ratio / @supports / min()）
 * 的兜底：按 78vh 高度反推 16:9 宽度并居中。之前写 width:100% + 68vh，
 * 老内核又整段忽略下面的 @supports，1280×720 上被拉成 2.54:1 的扁条。
 * 现代内核随后由 @supports 覆盖为 width:100% + aspect-ratio:16/9。
 */
.ktv-stage:not(.is-setup):not(.is-fullscreen) {
  /* 78vh × 16 / 9 = 138.67vh；直接写 vh，不依赖 calc 乘法或 @supports */
  width: 138.67vh;
  height: 78vh;
  min-height: 0;
  max-width: 100%;
  margin-left: auto;
  margin-right: auto;
  border-radius: 1.5rem;
  overflow: hidden;
  border: 1px solid rgba(255, 255, 255, 0.09);
  background: #070a12;
  box-shadow: 0 28px 70px -36px rgba(0, 0, 0, 0.9);
  isolation: isolate;
}
@supports (aspect-ratio: 16 / 9) {
  .ktv-stage:not(.is-setup):not(.is-fullscreen) {
    width: 100%;
    height: auto;
    min-height: 0;
    aspect-ratio: 16 / 9;
    max-width: min(100%, calc(78vh * 16 / 9));
    margin-inline: auto;
  }
}
.ktv-atmo {
  position: absolute;
  top: 0;
  left: 0;
  width: 100%;
  height: 100%;
  z-index: 0;
  overflow: hidden;
  background:
    radial-gradient(circle at 16% 18%, rgba(3, 218, 197, 0.16), transparent 38%),
    radial-gradient(circle at 86% 12%, rgba(255, 111, 181, 0.16), transparent 36%),
    linear-gradient(145deg, #0b1220 0%, #070a12 55%, #0d0a17 100%);
}
.ktv-atmo-orb {
  position: absolute;
  border-radius: 50%;
  filter: blur(48px);
  opacity: 0.38;
  pointer-events: none;
}
.ktv-atmo-orb.one {
  width: 22rem;
  height: 22rem;
  left: -6rem;
  bottom: -8rem;
  background: #03dac5;
}
.ktv-atmo-orb.two {
  width: 20rem;
  height: 20rem;
  right: -5rem;
  top: -7rem;
  background: #ff6fb5;
}
.ktv-atmo-grid {
  position: absolute;
  top: 0;
  left: 0;
  width: 100%;
  height: 100%;
  opacity: 0.12;
  background-image:
    linear-gradient(rgba(255, 255, 255, 0.12) 1px, transparent 1px),
    linear-gradient(90deg, rgba(255, 255, 255, 0.12) 1px, transparent 1px);
  background-size: 44px 44px;
  -webkit-mask-image: linear-gradient(180deg, rgba(0, 0, 0, 0.6), transparent 70%);
  mask-image: linear-gradient(180deg, rgba(0, 0, 0, 0.6), transparent 70%);
}

.ktv-topbar {
  position: absolute;
  top: 0;
  left: 0;
  right: 0;
  z-index: 18;
  display: flex;
  align-items: center;
  justify-content: space-between;
  min-height: 3.5rem;
  padding: 0.55rem 1.25rem;
  background: linear-gradient(180deg, rgba(3, 6, 12, 0.78), rgba(3, 6, 12, 0));
}
.ktv-brand {
  display: flex;
  align-items: center;
  min-width: 0;
  padding: 0.22rem 0.75rem 0.22rem 0.3rem;
  border-radius: 999px;
  border: 1px solid rgba(255, 255, 255, 0.08);
  background: rgba(4, 8, 16, 0.58);
  -webkit-backdrop-filter: blur(10px);
  backdrop-filter: blur(10px);
}
.ktv-logo {
  width: 2.25rem;
  height: 2.25rem;
  flex: 0 0 auto;
  margin-right: 0.65rem;
  border-radius: 50%;
  display: grid;
  place-items: center;
  background: linear-gradient(145deg, #03dac5, #0b7f78);
  color: #041113;
  font-size: 1.15rem;
  font-weight: 800;
  box-shadow: 0 0 22px rgba(3, 218, 197, 0.35);
}
.ktv-brand-text {
  min-width: 0;
}
.ktv-roomname {
  font-size: 1rem;
  font-weight: 700;
  line-height: 1.25;
  color: #fff;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 18rem;
}
.ktv-roommeta {
  margin-top: 0.12rem;
  font-size: 0.72rem;
  color: rgba(255, 255, 255, 0.58);
  letter-spacing: 0.02em;
}
.ktv-roommeta b {
  color: var(--ktv-accent);
  font-weight: 700;
  letter-spacing: 0.08em;
}
.ktv-top-actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  justify-content: flex-end;
  margin-left: 0.75rem;
}
.ktv-top-actions > * {
  margin-left: 0.45rem;
}
.ktv-chip {
  height: 2.15rem;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 0 0.85rem;
  border-radius: 999px;
  border: 1px solid rgba(255, 255, 255, 0.16);
  background: rgba(8, 13, 24, 0.55);
  color: rgba(255, 255, 255, 0.86);
  font-size: 0.78rem;
  font-weight: 600;
  cursor: pointer;
  white-space: nowrap;
  -webkit-backdrop-filter: blur(12px);
  backdrop-filter: blur(12px);
}
.ktv-chip:hover {
  border-color: rgba(255, 255, 255, 0.34);
  background: rgba(255, 255, 255, 0.1);
}
.ktv-chip.on {
  color: var(--ktv-accent);
  border-color: rgba(3, 218, 197, 0.55);
  background: rgba(3, 218, 197, 0.12);
}
.ktv-chip.primary {
  color: #031214;
  background: linear-gradient(135deg, #4ff3e2, #03dac5);
  border-color: transparent;
  box-shadow: 0 8px 20px -12px rgba(3, 218, 197, 0.9);
}
.ktv-chip.danger {
  color: #ff9a9a;
  border-color: rgba(255, 123, 123, 0.28);
}
.ktv-chip-dot {
  width: 0.4rem;
  height: 0.4rem;
  margin-right: 0.38rem;
  border-radius: 50%;
  background: currentColor;
  box-shadow: 0 0 8px currentColor;
}

/* ---------------- 候场/待机 ---------------- */
.ktv-idle-hero {
  position: absolute;
  top: 3.5rem;
  left: 0;
  right: 0;
  bottom: 0;
  z-index: 4;
  display: grid;
  grid-template-columns: minmax(0, 1fr) 21.5rem;
  grid-gap: 2rem;
  align-items: center;
  padding: 1.4rem 2.6rem 1.8rem;
}
.ktv-idle-copy {
  min-width: 0;
  padding-left: 0.4rem;
}
.ktv-eyebrow {
  font-size: 0.72rem;
  font-weight: 700;
  letter-spacing: 0.28em;
  color: var(--ktv-accent);
  text-transform: uppercase;
}
.ktv-idle-title {
  margin: 0.5rem 0 0.45rem;
  font-size: 4rem;
  line-height: 1.02;
  font-weight: 900;
  letter-spacing: -0.02em;
  background: linear-gradient(105deg, #ffffff 0%, #d9fffb 42%, #ffc6e4 100%);
  -webkit-background-clip: text;
  background-clip: text;
  color: transparent;
  -webkit-text-fill-color: transparent;
  text-shadow: 0 8px 40px rgba(3, 218, 197, 0.16);
}
.ktv-idle-sub {
  margin: 0;
  font-size: 0.98rem;
  color: rgba(255, 255, 255, 0.64);
  letter-spacing: 0.03em;
}
.ktv-idle-room {
  display: inline-flex;
  align-items: baseline;
  margin-top: 1.15rem;
  padding: 0.45rem 0.9rem;
  border-radius: 999px;
  border: 1px solid rgba(255, 255, 255, 0.14);
  background: rgba(255, 255, 255, 0.06);
  color: rgba(255, 255, 255, 0.55);
  font-size: 0.78rem;
  letter-spacing: 0.08em;
}
.ktv-idle-room b {
  margin-left: 0.55rem;
  font-size: 1.05rem;
  color: var(--ktv-accent);
  letter-spacing: 0.16em;
  font-weight: 800;
}
.ktv-idle-room-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 0.75rem;
  margin-top: 1.15rem;
}
.ktv-idle-room-row .ktv-idle-room {
  margin-top: 0;
}
.ktv-idle-pick {
  height: 2.6rem;
  padding: 0 1.15rem;
  border: 0;
  border-radius: 999px;
  background: linear-gradient(135deg, #63f7e9, #03dac5);
  color: #031214;
  font-size: 0.86rem;
  font-weight: 800;
  cursor: pointer;
  box-shadow: 0 12px 26px -14px rgba(3, 218, 197, 0.9);
}
.ktv-idle-steps {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  grid-gap: 0.7rem;
  margin-top: 1.15rem;
  max-width: 33rem;
}
.ktv-idle-steps span {
  display: flex;
  align-items: center;
  padding: 0.55rem 0.6rem;
  border-radius: 0.9rem;
  background: rgba(255, 255, 255, 0.055);
  border: 1px solid rgba(255, 255, 255, 0.08);
  color: rgba(255, 255, 255, 0.72);
  font-size: 0.78rem;
  white-space: nowrap;
}
.ktv-idle-steps i {
  width: 1.35rem;
  height: 1.35rem;
  margin-right: 0.45rem;
  flex: 0 0 auto;
  display: grid;
  place-items: center;
  border-radius: 50%;
  background: rgba(3, 218, 197, 0.16);
  color: var(--ktv-accent);
  font-style: normal;
  font-size: 0.68rem;
  font-weight: 800;
}
.ktv-idle-eq {
  display: flex;
  align-items: flex-end;
  height: 2.5rem;
  margin-top: 1.15rem;
  opacity: 0.85;
}
.ktv-idle-eq i {
  display: block;
  width: 0.3rem;
  height: 1rem;
  margin-right: 0.28rem;
  border-radius: 0.2rem;
  background: linear-gradient(180deg, #ff7fc2 0%, #03dac5 100%);
  opacity: 0.8;
}
.ktv-idle-eq i:nth-child(3n) {
  height: 2.1rem;
}
.ktv-idle-eq i:nth-child(3n + 1) {
  height: 1.45rem;
}
.ktv-idle-eq i:nth-child(4n + 2) {
  height: 1.85rem;
}
.ktv-idle-qr-card {
  padding: 1rem 1.1rem 0.9rem;
  border-radius: 1.35rem;
  border: 1px solid rgba(255, 255, 255, 0.16);
  background: linear-gradient(165deg, rgba(255, 255, 255, 0.12), rgba(255, 255, 255, 0.045));
  box-shadow: 0 28px 60px -30px rgba(0, 0, 0, 0.95), inset 0 1px 0 rgba(255, 255, 255, 0.12);
  -webkit-backdrop-filter: blur(18px);
  backdrop-filter: blur(18px);
  text-align: center;
}
.ktv-qr-eyebrow {
  font-size: 0.58rem;
  letter-spacing: 0.24em;
  color: rgba(255, 255, 255, 0.45);
  font-weight: 700;
}
.ktv-qr-title {
  margin-top: 0.25rem;
  font-size: 1rem;
  font-weight: 700;
  color: #fff;
}
.ktv-qr {
  width: 10.2rem;
  height: 10.2rem;
  margin: 0.65rem auto 0.55rem;
  padding: 0.55rem;
  border-radius: 1rem;
  background: #fff;
  box-sizing: border-box;
  box-shadow: 0 10px 30px -14px rgba(0, 0, 0, 0.6);
}
.ktv-qr :deep(svg) {
  display: block;
  width: 100%;
  height: 100%;
}
.ktv-qr-fallback {
  width: 10.2rem;
  min-height: 7rem;
  margin: 0.65rem auto 0.55rem;
  padding: 0.7rem;
  border-radius: 1rem;
  border: 1px dashed rgba(255, 255, 255, 0.24);
  color: rgba(255, 255, 255, 0.65);
  font-size: 0.75rem;
  display: flex;
  align-items: center;
  justify-content: center;
}
.ktv-qr-code {
  display: inline-flex;
  align-items: baseline;
  padding: 0.26rem 0.7rem;
  border-radius: 999px;
  background: rgba(3, 218, 197, 0.12);
  border: 1px solid rgba(3, 218, 197, 0.28);
  color: rgba(255, 255, 255, 0.65);
  font-size: 0.7rem;
  letter-spacing: 0.06em;
}
.ktv-qr-code b {
  margin-left: 0.4rem;
  font-size: 0.92rem;
  color: var(--ktv-accent);
  letter-spacing: 0.14em;
}
.ktv-qr-url {
  margin-top: 0.45rem;
  font-size: 0.62rem;
  line-height: 1.45;
  color: rgba(255, 255, 255, 0.42);
  word-break: break-all;
  max-height: 2.9em;
  overflow: hidden;
}
.ktv-qr-hint {
  margin-top: 0.32rem;
  font-size: 0.64rem;
  line-height: 1.45;
  color: rgba(255, 255, 255, 0.38);
}

/* ---------------- 演唱舞台 ---------------- */
.ktv-main-stage {
  position: absolute;
  top: 0;
  left: 0;
  right: 0;
  bottom: 0;
  z-index: 2;
}
.ktv-media-wrap {
  position: absolute;
  top: 0;
  left: 0;
  width: 100%;
  height: 100%;
  overflow: hidden;
  background: radial-gradient(circle at 50% 36%, #18223b 0%, #05070c 68%);
}
.ktv-audio-hidden {
  display: none;
}
.ktv-video {
  position: absolute;
  top: 0;
  left: 0;
  width: 100%;
  height: 100%;
  object-fit: cover;
  background: #000;
}
.ktv-audio-bg {
  position: absolute;
  top: 0;
  left: 0;
  width: 100%;
  height: 100%;
  overflow: hidden;
  background:
    radial-gradient(circle at 28% 24%, rgba(3, 218, 197, 0.22), transparent 38%),
    radial-gradient(circle at 76% 26%, rgba(255, 111, 181, 0.2), transparent 36%),
    linear-gradient(150deg, #0a1424 0%, #070a12 52%, #140b1a 100%);
}
.ktv-bg-orb {
  position: absolute;
  width: 24rem;
  height: 24rem;
  left: 38%;
  top: 30%;
  border-radius: 50%;
  background: rgba(3, 218, 197, 0.18);
  filter: blur(70px);
  pointer-events: none;
}
.ktv-bg-orb.second {
  width: 21rem;
  height: 21rem;
  left: auto;
  top: auto;
  right: 8%;
  bottom: -12%;
  background: rgba(255, 111, 181, 0.16);
}
.ktv-vinyl-wrap {
  position: absolute;
  top: 42%;
  left: 50%;
  width: 13rem;
  height: 13rem;
  margin-top: -8rem;
  margin-left: -6.5rem;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
}
.ktv-media-wrap.has-lyrics .ktv-vinyl-wrap {
  margin-top: -10rem;
}
.ktv-disc {
  width: 9.2rem;
  height: 9.2rem;
  border-radius: 50%;
  display: grid;
  place-items: center;
  background:
    radial-gradient(circle at 50% 50%, #0c1525 0%, #0c1525 34%, rgba(255, 255, 255, 0.1) 35%, rgba(255, 255, 255, 0.04) 50%, #080d17 51%, #05080f 100%);
  border: 1px solid rgba(255, 255, 255, 0.14);
  box-shadow: 0 24px 60px -24px rgba(0, 0, 0, 0.9), 0 0 50px rgba(3, 218, 197, 0.12);
  position: relative;
}
.ktv-disc span {
  width: 3.2rem;
  height: 3.2rem;
  border-radius: 50%;
  display: grid;
  place-items: center;
  background: linear-gradient(145deg, #03dac5, #0c7c76);
  color: #041113;
  font-size: 1.4rem;
  font-weight: 800;
}
.ktv-eq {
  display: flex;
  align-items: flex-end;
  height: 2.1rem;
  margin-top: 0.75rem;
  opacity: 0.75;
}
.ktv-eq i {
  display: block;
  width: 0.25rem;
  height: 0.7rem;
  margin: 0 0.14rem;
  border-radius: 0.2rem;
  background: linear-gradient(180deg, #ff7fc2, #03dac5);
}
.ktv-eq i:nth-child(3n) {
  height: 1.8rem;
}
.ktv-eq i:nth-child(4n + 1) {
  height: 1.15rem;
}
.ktv-eq i:nth-child(5n + 2) {
  height: 1.5rem;
}
.ktv-dm-layer {
  position: absolute;
  top: 3.7rem;
  left: 0;
  right: 0;
  bottom: 4.2rem;
  z-index: 10;
  pointer-events: none;
}

.ktv-media-lyrics {
  position: absolute;
  left: 4%;
  right: 4%;
  bottom: 6.4rem;
  z-index: 11;
  display: flex;
  flex-direction: column;
  align-items: center;
  text-align: center;
  pointer-events: none;
  text-shadow: 0 2px 14px rgba(0, 0, 0, 0.95), 0 0 26px rgba(0, 0, 0, 0.55);
}
.ktv-media-lyrics.is-mv {
  bottom: 5.9rem;
}
.ktv-lyric-line {
  max-width: 92%;
  line-height: 1.25;
  color: rgba(255, 255, 255, 0.78);
}
.ktv-lyric-line.prev {
  font-size: 1rem;
  opacity: 0.34;
  margin-bottom: 0.35rem;
}
.ktv-lyric-line.current {
  font-size: 2.25rem;
  font-weight: 800;
  letter-spacing: 0.02em;
  color: #fff;
}
.ktv-lyric-line.next {
  font-size: 1.02rem;
  opacity: 0.5;
  margin-top: 0.35rem;
}
.ktv-lyric-fill {
  display: inline-block;
  color: #fff;
}
@supports (-webkit-background-clip: text) {
  .ktv-lyric-fill {
    background-image: linear-gradient(90deg, #03dac5 0%, #a8fff5 var(--p, 0%), #ffffff var(--p, 0%), #ffffff 100%);
    -webkit-background-clip: text;
    background-clip: text;
    -webkit-text-fill-color: transparent;
    color: transparent;
  }
}
.ktv-no-lyric-overlay {
  position: absolute;
  left: 50%;
  bottom: 6rem;
  z-index: 8;
  transform: translateX(-50%);
  color: rgba(255, 255, 255, 0.48);
  font-size: 0.85rem;
  letter-spacing: 0.08em;
}
.ktv-song-overlay {
  position: absolute;
  left: 1.4rem;
  top: 4.45rem;
  z-index: 14;
  max-width: 48%;
  text-shadow: 0 2px 16px rgba(0, 0, 0, 0.9);
  pointer-events: none;
}
.ktv-song-kicker {
  font-size: 0.64rem;
  font-weight: 700;
  letter-spacing: 0.2em;
  color: var(--ktv-accent);
}
.ktv-song-title {
  margin-top: 0.18rem;
  font-size: 1.35rem;
  line-height: 1.25;
  font-weight: 800;
  color: #fff;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ktv-song-sub {
  margin-top: 0.15rem;
  font-size: 0.82rem;
  color: rgba(255, 255, 255, 0.65);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.ktv-singer {
  color: #ffc6e4;
}
.ktv-song-tags {
  display: flex;
  align-items: center;
  margin-top: 0.45rem;
}
.ktv-tag {
  display: inline-flex;
  align-items: center;
  height: 1.35rem;
  margin-right: 0.4rem;
  padding: 0 0.55rem;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.1);
  border: 1px solid rgba(255, 255, 255, 0.14);
  color: rgba(255, 255, 255, 0.78);
  font-size: 0.64rem;
  letter-spacing: 0.04em;
}
.ktv-tag.accent {
  color: #031214;
  background: var(--ktv-accent);
  border-color: transparent;
  font-weight: 700;
}
.ktv-qr-badge {
  position: absolute;
  right: 1.25rem;
  top: 4.45rem;
  z-index: 14;
  display: flex;
  flex-direction: column;
  align-items: center;
  padding: 0.45rem 0.45rem 0.35rem;
  border-radius: 1rem;
  border: 1px solid rgba(255, 255, 255, 0.18);
  background: rgba(7, 11, 20, 0.58);
  color: rgba(255, 255, 255, 0.82);
  cursor: pointer;
  -webkit-backdrop-filter: blur(12px);
  backdrop-filter: blur(12px);
}
.ktv-qr-badge-code {
  width: 4.4rem;
  height: 4.4rem;
  padding: 0.28rem;
  border-radius: 0.55rem;
  background: #fff;
  box-sizing: border-box;
}
.ktv-qr-badge-code :deep(svg) {
  display: block;
  width: 100%;
  height: 100%;
}
.ktv-qr-badge-label {
  margin-top: 0.28rem;
  font-size: 0.6rem;
  letter-spacing: 0.08em;
}
.ktv-stage.is-fullscreen .ktv-qr-badge {
  display: none;
}
.ktv-tap-cover {
  position: absolute;
  top: 0;
  left: 0;
  width: 100%;
  height: 100%;
  z-index: 30;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(0, 0, 0, 0.45);
}
.ktv-media-error {
  position: absolute;
  left: 50%;
  bottom: 6rem;
  z-index: 35;
  transform: translateX(-50%);
  padding: 0.5rem 0.9rem;
  border-radius: 0.6rem;
  background: rgba(80, 12, 20, 0.85);
  border: 1px solid rgba(255, 123, 123, 0.4);
  color: #ffd0d0;
  font-size: 0.82rem;
}

/* ---------------- 底部控制坞 ---------------- */
.ktv-bottom-dock {
  position: absolute;
  left: 0;
  right: 0;
  bottom: 0;
  z-index: 15;
  padding: 3.2rem 1.25rem 0.8rem;
  background: linear-gradient(180deg, rgba(3, 6, 12, 0) 0%, rgba(3, 6, 12, 0.62) 42%, rgba(3, 6, 12, 0.94) 100%);
}
.ktv-dock-top {
  display: flex;
  align-items: center;
}
.ktv-progress-row {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
}
.ktv-time {
  width: 2.6rem;
  flex: 0 0 auto;
  font-size: 0.68rem;
  color: rgba(255, 255, 255, 0.52);
  font-variant-numeric: tabular-nums;
  text-align: center;
}
.ktv-progress {
  position: relative;
  flex: 1;
  height: 0.32rem;
  margin: 0 0.35rem;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.2);
  cursor: pointer;
  overflow: hidden;
}
.ktv-progress i {
  display: block;
  height: 100%;
  border-radius: inherit;
  background: linear-gradient(90deg, #03dac5, #7ff7e8);
  box-shadow: 0 0 10px rgba(3, 218, 197, 0.6);
}
.ktv-queue-btn {
  height: 1.9rem;
  margin-left: 0.8rem;
  padding: 0 0.8rem;
  border-radius: 999px;
  border: 1px solid rgba(255, 255, 255, 0.16);
  background: rgba(255, 255, 255, 0.08);
  color: rgba(255, 255, 255, 0.86);
  font-size: 0.72rem;
  cursor: pointer;
  white-space: nowrap;
}
.ktv-dock-tools {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 0.35rem;
  flex: 0 1 auto;
  min-width: 0;
}
.ktv-dock-tools .ktv-queue-btn {
  margin-left: 0;
  padding: 0 0.6rem;
}
.ktv-queue-btn.static {
  cursor: default;
  color: rgba(255, 255, 255, 0.55);
  border-color: transparent;
  background: transparent;
  padding: 0 0.25rem;
}
.ktv-queue-btn.on {
  color: #031214;
  background: linear-gradient(135deg, #63f7e9, #03dac5);
  border-color: transparent;
  font-weight: 700;
}
.ktv-score-card {
  position: absolute;
  top: 4.7rem;
  left: 1.25rem;
  z-index: 16;
  min-width: 7.5rem;
  padding: 0.45rem 0.7rem 0.55rem;
  border-radius: 0.85rem;
  border: 1px solid rgba(255, 209, 102, 0.4);
  background: rgba(7, 11, 20, 0.72);
  display: flex;
  align-items: baseline;
  gap: 0.45rem;
  flex-wrap: wrap;
  -webkit-backdrop-filter: blur(10px);
  backdrop-filter: blur(10px);
}
.ktv-score-label { font-size: 0.65rem; color: rgba(255, 255, 255, 0.65); }
.ktv-score-card b { font-size: 1.15rem; color: #ffd166; font-variant-numeric: tabular-nums; }
.ktv-score-card i { flex: 0 0 100%; height: 0.22rem; border-radius: 999px; background: linear-gradient(90deg, #03dac5, #ffd166); transition: width 0.12s linear; }
.ktv-queue-btn b {
  color: var(--ktv-accent);
  font-size: 0.82rem;
}
.ktv-controls {
  display: flex;
  align-items: center;
  justify-content: center;
  margin-top: 0.55rem;
}
.ktv-ctrl {
  height: 2.65rem;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  margin: 0 0.24rem;
  padding: 0 0.85rem;
  border-radius: 0.85rem;
  border: 1px solid rgba(255, 255, 255, 0.12);
  background: rgba(255, 255, 255, 0.075);
  color: rgba(255, 255, 255, 0.9);
  font-size: 0.78rem;
  font-weight: 600;
  cursor: pointer;
  white-space: nowrap;
}
.ktv-ctrl:hover:not(:disabled) {
  background: rgba(255, 255, 255, 0.14);
  border-color: rgba(255, 255, 255, 0.25);
}
.ktv-ctrl:disabled {
  opacity: 0.38;
  cursor: not-allowed;
}
.ktv-ctrl .ic {
  margin-right: 0.32rem;
  font-size: 0.85rem;
  font-weight: 800;
}
.ktv-ctrl.primary {
  min-width: 6rem;
  color: #031214;
  background: linear-gradient(135deg, #5cf5e6, #03dac5);
  border-color: transparent;
  box-shadow: 0 8px 24px -12px rgba(3, 218, 197, 0.9);
}
.ktv-ctrl.primary:hover:not(:disabled) {
  background: linear-gradient(135deg, #7cf8ec, #03dac5);
}

/* ---------------- 焦点态（TV 遥控器） ----------------
 * 统一交给 tv-nav 注入的 `.meow-tv-focus`：
 * - 普通区域：白内线 + accent 外环/发光；
 * - [data-tv-scope] 弹层内（点歌台/队列抽屉等）：白内线 + accent 内嵌双环。
 * 这里不要再叠加 outline/box-shadow，否则会和 tv-nav 的 inset 环叠成
 * “内环 + 外环”双环；设置页与各弹层都用同一套，视觉保持一致。
 */

/* ---------------- 已点队列抽屉 ---------------- */
.ktv-drawer-mask {
  position: absolute;
  top: 0;
  left: 0;
  width: 100%;
  height: 100%;
  z-index: 40;
  display: flex;
  justify-content: flex-end;
  background: rgba(3, 6, 12, 0.62);
}
.ktv-drawer {
  /* 按舞台宽度比例收窄，避免 TV 根字号放大后 25rem 变成半屏方块 */
  width: 30%;
  min-width: 300px;
  max-width: 34%;
  height: 100%;
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  padding: 1.25rem;
  background: linear-gradient(180deg, #101829 0%, #070b13 100%);
  border-left: 1px solid rgba(255, 255, 255, 0.12);
  box-shadow: -24px 0 60px -28px rgba(0, 0, 0, 0.9);
}
.ktv-drawer-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex: 0 0 auto;
}
.ktv-drawer-title {
  font-size: 1.05rem;
  font-weight: 800;
  color: #fff;
}
.ktv-drawer-sub {
  margin-top: 0.2rem;
  font-size: 0.68rem;
  color: rgba(255, 255, 255, 0.5);
}
.ktv-drawer-now {
  margin-top: 0.95rem;
  padding: 0.7rem 0.8rem;
  border-radius: 0.9rem;
  border: 1px solid rgba(3, 218, 197, 0.25);
  background: rgba(3, 218, 197, 0.09);
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  gap: 0.5rem;
}
.ktv-drawer-now-main {
  flex: 1 1 auto;
  min-width: 0;
}
.ktv-drawer-now-actions {
  display: flex;
  align-items: center;
  flex: 0 0 auto;
}
.ktv-drawer-now-label {
  font-size: 0.62rem;
  letter-spacing: 0.16em;
  color: var(--ktv-accent);
  font-weight: 700;
}
.ktv-drawer-now-title {
  margin-top: 0.2rem;
  font-size: 0.92rem;
  font-weight: 700;
  color: #fff;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.ktv-drawer-now-sub {
  margin-top: 0.12rem;
  font-size: 0.7rem;
  color: rgba(255, 255, 255, 0.55);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.ktv-drawer-list {
  flex: 1 1 auto;
  min-height: 0;
  margin-top: 0.8rem;
  overflow-y: auto;
}
.ktv-queue-empty {
  padding: 1.2rem 0.8rem;
  text-align: center;
  font-size: 0.78rem;
  color: rgba(255, 255, 255, 0.45);
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 0.65rem;
}
.ktv-queue-item {
  display: flex;
  align-items: center;
  padding: 0.65rem 0.5rem;
  margin-bottom: 0.45rem;
  border-radius: 0.85rem;
  border: 1px solid rgba(255, 255, 255, 0.07);
  background: rgba(255, 255, 255, 0.04);
}
.ktv-queue-index {
  width: 1.9rem;
  flex: 0 0 auto;
  font-size: 0.72rem;
  font-weight: 800;
  color: var(--ktv-accent);
  letter-spacing: 0.04em;
}
.ktv-queue-main {
  flex: 1;
  min-width: 0;
}
.ktv-queue-title {
  font-size: 0.85rem;
  font-weight: 700;
  color: #fff;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.ktv-queue-sub {
  margin-top: 0.15rem;
  font-size: 0.68rem;
  color: rgba(255, 255, 255, 0.48);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.ktv-queue-actions {
  display: flex;
  align-items: center;
  margin-left: 0.45rem;
  flex: 0 0 auto;
}
.ktv-mini-btn {
  height: 1.75rem;
  margin-left: 0.3rem;
  padding: 0 0.55rem;
  border-radius: 0.55rem;
  border: 1px solid rgba(255, 255, 255, 0.14);
  background: rgba(255, 255, 255, 0.06);
  color: rgba(255, 255, 255, 0.82);
  font-size: 0.68rem;
  cursor: pointer;
}
.ktv-mini-btn.danger {
  color: #ff9a9a;
  border-color: rgba(255, 123, 123, 0.28);
}
.ktv-mini-btn.accent {
  color: #031214;
  background: linear-gradient(135deg, #4ff3e2, #03dac5);
  border-color: transparent;
  font-weight: 800;
}
.ktv-mini-btn:disabled {
  opacity: 0.5;
  cursor: default;
}
.ktv-drawer-head-actions {
  display: flex;
  align-items: center;
  gap: 0.4rem;
  flex: 0 0 auto;
}
.ktv-drawer-foot {
  display: flex;
  align-items: center;
  flex: 0 0 auto;
  margin-top: 0.7rem;
  padding-top: 0.75rem;
  border-top: 1px solid rgba(255, 255, 255, 0.08);
}
/* 全屏观看距离更远：二维码按大屏尺寸放大，避免扫码要凑到屏幕前 */
.ktv-stage.is-fullscreen .ktv-qr-badge {
  top: 4.6rem;
  right: 1.6rem;
  padding: 0.55rem 0.55rem 0.45rem;
}
.ktv-stage.is-fullscreen .ktv-qr-badge-code {
  width: 7rem;
  height: 7rem;
  padding: 0.38rem;
}
.ktv-stage.is-fullscreen .ktv-qr-badge-label {
  font-size: 0.82rem;
  margin-top: 0.35rem;
}
.ktv-stage.is-fullscreen .ktv-drawer-qr {
  width: 7rem;
  height: 7rem;
  padding: 0.4rem;
  margin-right: 0.85rem;
  border-radius: 0.8rem;
}
.ktv-stage.is-fullscreen .ktv-drawer-foot-text {
  font-size: 0.85rem;
}
.ktv-stage.is-fullscreen .ktv-drawer-foot-url {
  font-size: 0.7rem;
  max-height: none;
  line-height: 1.45;
}
.ktv-drawer-qr {
  width: 4rem;
  height: 4rem;
  flex: 0 0 auto;
  margin-right: 0.7rem;
  padding: 0.3rem;
  border-radius: 0.6rem;
  background: #fff;
  box-sizing: border-box;
}
.ktv-drawer-qr :deep(svg) {
  display: block;
  width: 100%;
  height: 100%;
}
.ktv-drawer-foot-text {
  min-width: 0;
  font-size: 0.72rem;
  color: rgba(255, 255, 255, 0.7);
}
.ktv-drawer-foot-url {
  margin-top: 0.18rem;
  font-size: 0.6rem;
  color: rgba(255, 255, 255, 0.38);
  word-break: break-all;
  max-height: 2.6em;
  overflow: hidden;
}

.ktv-toast {
  position: absolute;
  left: 50%;
  bottom: 6.2rem;
  z-index: 60;
  transform: translateX(-50%);
  padding: 0.55rem 1rem;
  border-radius: 999px;
  border: 1px solid rgba(255, 255, 255, 0.18);
  background: rgba(6, 10, 18, 0.9);
  color: #fff;
  font-size: 0.78rem;
  white-space: nowrap;
  box-shadow: 0 12px 30px -16px rgba(0, 0, 0, 0.8);
  pointer-events: none;
}

.dlg-fade-enter-active,
.dlg-fade-leave-active,
.ktv-drawer-fade-enter-active,
.ktv-drawer-fade-leave-active {
  transition: opacity 0.18s ease;
}
.dlg-fade-enter-from,
.dlg-fade-leave-to,
.ktv-drawer-fade-enter-from,
.ktv-drawer-fade-leave-to {
  opacity: 0;
}

/* ---------------- 自适应 ---------------- */
@media (max-width: 900px) {
  .ktv-idle-hero {
    grid-template-columns: minmax(0, 1fr) 17rem;
    grid-gap: 1rem;
    padding: 1rem 1.4rem 1.4rem;
  }
  .ktv-idle-title {
    font-size: 3.1rem;
  }
  .ktv-idle-steps {
    grid-template-columns: 1fr;
  }
  .ktv-song-overlay {
    max-width: 58%;
  }
  .ktv-ctrl {
    padding: 0 0.6rem;
    font-size: 0.72rem;
  }
}
/* ---------------- 应用内点歌台 ---------------- */
.ktv-picker-mask {
  position: absolute;
  top: 0;
  left: 0;
  width: 100%;
  height: 100%;
  z-index: 80;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 1rem;
  box-sizing: border-box;
  background: rgba(3, 6, 12, 0.72);
  -webkit-backdrop-filter: blur(8px);
  backdrop-filter: blur(8px);
}
.ktv-picker {
  width: 64%;
  max-width: 68rem;
  height: 88%;
  max-height: 100%;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  border-radius: 1.2rem;
  border: 1px solid rgba(255, 255, 255, 0.14);
  background: linear-gradient(180deg, #111a2c 0%, #070b13 100%);
  box-shadow: 0 30px 90px -32px #000;
}
.ktv-picker-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.7rem;
  padding: 1rem 1.2rem 0.75rem;
  flex: 0 0 auto;
}
.ktv-picker-head-actions {
  display: flex;
  align-items: center;
  gap: 0.4rem;
  flex: 0 0 auto;
}
.ktv-picker-title {
  font-size: 1.15rem;
  font-weight: 850;
  color: #fff;
}
.ktv-picker-sub {
  margin-top: 0.2rem;
  font-size: 0.7rem;
  color: rgba(255, 255, 255, 0.5);
}
.ktv-picker-search {
  display: flex;
  align-items: center;
  gap: 0.45rem;
  padding: 0 1.2rem 0.65rem;
  flex: 0 0 auto;
}
.ktv-picker-input {
  flex: 1;
  min-width: 0;
  height: 2.3rem;
  box-sizing: border-box;
  padding: 0 0.8rem;
  border-radius: 0.75rem;
  border: 1px solid rgba(255, 255, 255, 0.14);
  background: rgba(4, 8, 16, 0.62);
  color: #fff;
  font-size: 0.8rem;
  outline: none;
}
.ktv-picker-input:focus {
  border-color: var(--ktv-accent);
  box-shadow: 0 0 0 2px rgba(3, 218, 197, 0.2);
}
.ktv-picker-tabs {
  display: flex;
  align-items: center;
  gap: 0.4rem;
  padding: 0 1.2rem 0.55rem;
  overflow-x: auto;
  flex: 0 0 auto;
  scrollbar-width: none;
}
.ktv-picker-tabs::-webkit-scrollbar {
  display: none;
}
.ktv-picker-tab {
  flex: 0 0 auto;
  height: 1.9rem;
  padding: 0 0.8rem;
  border-radius: 999px;
  border: 1px solid rgba(255, 255, 255, 0.12);
  background: rgba(255, 255, 255, 0.05);
  color: rgba(255, 255, 255, 0.72);
  font-size: 0.72rem;
  cursor: pointer;
  white-space: nowrap;
}
.ktv-picker-tab.on {
  background: linear-gradient(135deg, #63f7e9, #03dac5);
  color: #031214;
  border-color: transparent;
  font-weight: 800;
}
.ktv-picker-status {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 0.35rem;
  padding: 0 1.25rem 0.4rem;
  font-size: 0.66rem;
  color: rgba(255, 255, 255, 0.45);
  min-height: 1rem;
  flex: 0 0 auto;
}
.ktv-picker-status.loading {
  color: rgba(255, 255, 255, 0.82);
  font-size: 0.74rem;
}
.ktv-picker-status em {
  font-style: normal;
  font-size: 0.62rem;
  color: rgba(255, 255, 255, 0.42);
}
.ktv-picker-status.error { color: #ff9b9b; }
.ktv-spin {
  width: 0.78rem;
  height: 0.78rem;
  flex: 0 0 auto;
  border-radius: 50%;
  border: 2px solid rgba(3, 218, 197, 0.25);
  border-top-color: var(--ktv-accent);
  display: inline-block;
  animation: ktv-spin 0.75s linear infinite;
}
.ktv-picker-search-btn {
  display: inline-flex;
  align-items: center;
  gap: 0.35rem;
  min-width: 4.2rem;
  justify-content: center;
}
.ktv-picker-search-btn:disabled {
  opacity: 0.8;
  cursor: wait;
}
.ktv-picker-search-btn .ktv-spin {
  width: 0.72rem;
  height: 0.72rem;
  border-color: rgba(3, 18, 20, 0.25);
  border-top-color: #031214;
}
@keyframes ktv-spin { to { transform: rotate(360deg); } }
.ktv-picker-skeleton { padding: 0.1rem 0.25rem; }
.ktv-skel-row {
  display: flex;
  align-items: center;
  gap: 0.7rem;
  padding: 0.55rem 0.2rem;
  border-bottom: 1px solid rgba(255, 255, 255, 0.04);
}
.ktv-skel-cover,
.ktv-skel-line,
.ktv-skel-btn {
  background: linear-gradient(90deg, rgba(255, 255, 255, 0.05), rgba(255, 255, 255, 0.11), rgba(255, 255, 255, 0.05));
  background-size: 200% 100%;
  animation: ktv-skel 1.3s ease-in-out infinite;
}
.ktv-skel-cover { width: 2.5rem; height: 2.5rem; border-radius: 0.65rem; flex: 0 0 auto; }
.ktv-skel-main { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 0.42rem; }
.ktv-skel-line { display: block; height: 0.62rem; border-radius: 999px; }
.ktv-skel-line.long { width: 55%; }
.ktv-skel-line.short { width: 34%; opacity: 0.75; }
.ktv-skel-btn { width: 4.2rem; height: 1.9rem; border-radius: 0.65rem; flex: 0 0 auto; }
@keyframes ktv-skel { 0% { background-position: 100% 0; } 100% { background-position: -100% 0; } }
@media (prefers-reduced-motion: reduce) {
  .ktv-spin, .ktv-skel-cover, .ktv-skel-line, .ktv-skel-btn { animation: none; }
}
.ktv-picker-list {
  flex: 1;
  overflow-y: auto;
  padding: 0 1rem 0.4rem;
  min-height: 0;
}
.ktv-picker-empty {
  padding: 2.2rem 1rem;
  text-align: center;
  color: rgba(255, 255, 255, 0.5);
  font-size: 0.82rem;
}
.ktv-picker-row {
  display: flex;
  align-items: center;
  gap: 0.7rem;
  padding: 0.55rem 0.45rem;
  border-radius: 0.8rem;
  border-bottom: 1px solid rgba(255, 255, 255, 0.055);
}
.ktv-picker-row:last-child {
  border-bottom: 0;
}
.ktv-picker-cover {
  width: 2.5rem;
  height: 2.5rem;
  flex: 0 0 auto;
  border-radius: 0.65rem;
  display: flex;
  align-items: center;
  justify-content: center;
  overflow: hidden;
  background: linear-gradient(145deg, #17313c, #142038);
  color: var(--ktv-accent);
  font-size: 1rem;
  font-weight: 800;
}
.ktv-picker-cover.mv {
  color: #ffd166;
}
.ktv-picker-cover img {
  width: 100%;
  height: 100%;
  object-fit: cover;
}
.ktv-picker-main {
  flex: 1;
  min-width: 0;
}
.ktv-picker-name {
  font-size: 0.84rem;
  font-weight: 750;
  color: #fff;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.ktv-picker-badge {
  margin-left: 0.45rem;
  padding: 0.1rem 0.4rem;
  border-radius: 999px;
  border: 1px solid rgba(255, 255, 255, 0.14);
  font-size: 0.58rem;
  font-weight: 600;
  color: rgba(255, 255, 255, 0.62);
  vertical-align: middle;
}
.ktv-picker-meta {
  margin-top: 0.15rem;
  font-size: 0.68rem;
  color: rgba(255, 255, 255, 0.5);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.ktv-picker-filters {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 0.45rem;
  padding: 0.15rem 1.2rem 0.45rem;
  flex: 0 0 auto;
}
.ktv-filter-input {
  flex: 1;
  min-width: 8rem;
  height: 1.95rem;
  box-sizing: border-box;
  padding: 0 0.65rem;
  border-radius: 0.6rem;
  border: 1px solid var(--color-line);
  background: var(--color-field);
  color: var(--color-ink);
  font-size: 0.72rem;
  outline: none;
  transition: border-color 0.15s ease;
}
.ktv-filter-input::placeholder { color: var(--color-ink-3); }
.ktv-filter-input:focus { border-color: var(--color-accent); }
.ktv-picker-partial-fail { color: #ffb86b; }
.ktv-picker-filter-count { font-size: 0.68rem; color: rgba(255, 255, 255, 0.45); }
.ktv-picker-row .ktv-pick-fav {
  width: 2rem;
  padding: 0;
  margin-left: 0;
  font-size: 0.95rem;
  color: rgba(255, 255, 255, 0.55);
}
.ktv-picker-row .ktv-pick-fav.on {
  color: #ffd166;
  border-color: rgba(255, 209, 102, 0.55);
  background: rgba(255, 209, 102, 0.12);
}
.ktv-picker-row .ktv-mini-btn {
  height: 2rem;
  padding: 0 0.85rem;
  font-size: 0.74rem;
  margin-left: 0;
}
.ktv-picker-row .ktv-mini-btn.picked {
  color: var(--ktv-accent);
  border-color: rgba(3, 218, 197, 0.45);
  background: rgba(3, 218, 197, 0.12);
  font-weight: 700;
}
.ktv-picker-foot {
  flex: 0 0 auto;
  padding: 0.65rem 1.25rem 0.85rem;
  border-top: 1px solid rgba(255, 255, 255, 0.07);
  font-size: 0.66rem;
  color: rgba(255, 255, 255, 0.45);
}

@media (max-width: 720px) {
  .ktv-stage:not(.is-setup):not(.is-fullscreen) {
    width: 100%;
    height: 64vh;
    min-height: 400px;
    max-width: 100%;
    aspect-ratio: auto;
    margin-left: 0;
    margin-right: 0;
    border-radius: 1rem;
  }
  .ktv-picker {
    width: 92%;
    height: 94%;
  }
  .ktv-picker-search {
    flex-wrap: wrap;
  }
  .ktv-topbar {
    padding: 0.45rem 0.65rem;
    flex-wrap: wrap;
  }
  .ktv-roomname {
    max-width: 10rem;
    font-size: 0.86rem;
  }
  .ktv-top-actions {
    margin-left: 0;
  }
  .ktv-top-actions > * {
    margin-left: 0.3rem;
  }
  .ktv-chip {
    height: 1.85rem;
    padding: 0 0.6rem;
    font-size: 0.68rem;
  }
  .ktv-idle-hero {
    top: 3.8rem;
    grid-template-columns: 1fr;
    grid-gap: 0.8rem;
    align-content: start;
    padding: 0.6rem 0.9rem 1rem;
    overflow-y: auto;
  }
  .ktv-idle-title {
    font-size: 2.5rem;
  }
  .ktv-idle-sub {
    font-size: 0.82rem;
  }
  .ktv-idle-steps {
    display: none;
  }
  .ktv-idle-eq {
    display: none;
  }
  .ktv-idle-qr-card {
    padding: 0.7rem;
  }
  .ktv-qr {
    width: 8rem;
    height: 8rem;
  }
  .ktv-qr-fallback {
    width: 8rem;
    min-height: 6rem;
  }
  .ktv-song-overlay {
    left: 0.8rem;
    top: 4rem;
    max-width: 72%;
  }
  .ktv-song-title {
    font-size: 1.05rem;
  }
  .ktv-qr-badge {
    right: 0.75rem;
    top: 4.1rem;
  }
  .ktv-media-lyrics {
    bottom: 6.5rem;
  }
  .ktv-lyric-line.current {
    font-size: 1.45rem;
  }
  .ktv-lyric-line.prev,
  .ktv-lyric-line.next {
    font-size: 0.82rem;
  }
  .ktv-bottom-dock {
    padding: 2.4rem 0.65rem 0.55rem;
  }
  .ktv-controls {
    justify-content: flex-start;
    overflow-x: auto;
    padding-bottom: 0.15rem;
  }
  .ktv-ctrl {
    height: 2.35rem;
    margin: 0 0.16rem;
    padding: 0 0.55rem;
  }
  .ktv-ctrl.primary {
    min-width: 4.8rem;
  }
  .ktv-drawer {
    width: 88%;
    min-width: 0;
    max-width: none;
    padding: 0.9rem;
  }
}
/*
 * 竖屏手机：舞台改为流式纵向布局（顶栏 → 待机/画面 → 底部控制坞），
 * 不再让顶栏、歌名、二维码、歌词互相用 absolute + top 值叠在一起。
 * 只作用于普通舞台；全屏（.is-fullscreen）保留横屏/TV 的铺满叠层布局。
 */
@media (max-width: 720px) {
  .ktv-stage:not(.is-setup):not(.is-fullscreen) {
    display: flex;
    flex-direction: column;
    width: 100%;
    height: auto;
    min-height: 0;
    max-width: 100%;
    aspect-ratio: auto;
    margin-left: 0;
    margin-right: 0;
    border-radius: 1rem;
  }
  .ktv-stage:not(.is-setup):not(.is-fullscreen) .ktv-topbar {
    position: relative;
    flex: 0 0 auto;
    flex-wrap: wrap;
    gap: 0.4rem;
    min-height: 0;
    padding: 0.5rem 0.65rem 0.45rem;
    background: rgba(6, 10, 18, 0.92);
  }
  .ktv-stage:not(.is-setup):not(.is-fullscreen) .ktv-brand {
    padding: 0.16rem 0.55rem 0.16rem 0.22rem;
  }
  .ktv-stage:not(.is-setup):not(.is-fullscreen) .ktv-logo {
    width: 1.8rem;
    height: 1.8rem;
    margin-right: 0.4rem;
    font-size: 0.95rem;
  }
  .ktv-stage:not(.is-setup):not(.is-fullscreen) .ktv-roomname {
    max-width: 9.5rem;
    font-size: 0.86rem;
  }
  .ktv-stage:not(.is-setup):not(.is-fullscreen) .ktv-roommeta {
    margin-top: 0;
    font-size: 0.62rem;
  }
  .ktv-stage:not(.is-setup):not(.is-fullscreen) .ktv-top-actions {
    width: 100%;
    margin-left: 0;
    flex-wrap: nowrap;
    justify-content: flex-start;
    overflow-x: auto;
    overflow-y: hidden;
    -webkit-overflow-scrolling: touch;
    scrollbar-width: none;
    padding-bottom: 0.1rem;
  }
  .ktv-stage:not(.is-setup):not(.is-fullscreen) .ktv-top-actions::-webkit-scrollbar {
    display: none;
  }
  .ktv-stage:not(.is-setup):not(.is-fullscreen) .ktv-top-actions > * {
    margin-left: 0;
    margin-right: 0.3rem;
    flex: 0 0 auto;
  }
  .ktv-stage:not(.is-setup):not(.is-fullscreen) .ktv-chip {
    height: 1.85rem;
    padding: 0 0.6rem;
    font-size: 0.68rem;
  }

  /* 待机态：标题、房间信息、二维码全部回到文档流 */
  .ktv-stage:not(.is-setup):not(.is-fullscreen) .ktv-idle-hero {
    position: relative;
    top: auto;
    right: auto;
    bottom: auto;
    left: auto;
    display: flex;
    flex-direction: column;
    align-items: stretch;
    gap: 0.55rem;
    padding: 0.75rem 0.85rem 0.9rem;
    overflow: visible;
  }
  .ktv-stage:not(.is-setup):not(.is-fullscreen) .ktv-idle-copy {
    padding-left: 0;
  }
  .ktv-stage:not(.is-setup):not(.is-fullscreen) .ktv-eyebrow {
    font-size: 0.62rem;
    letter-spacing: 0.18em;
  }
  .ktv-stage:not(.is-setup):not(.is-fullscreen) .ktv-idle-title {
    margin: 0.2rem 0 0.25rem;
    font-size: 2.2rem;
  }
  .ktv-stage:not(.is-setup):not(.is-fullscreen) .ktv-idle-sub {
    font-size: 0.76rem;
    line-height: 1.5;
  }
  .ktv-stage:not(.is-setup):not(.is-fullscreen) .ktv-idle-room-row {
    margin-top: 0.6rem;
    gap: 0.5rem;
  }
  .ktv-stage:not(.is-setup):not(.is-fullscreen) .ktv-idle-room {
    padding: 0.35rem 0.7rem;
    font-size: 0.7rem;
  }
  .ktv-stage:not(.is-setup):not(.is-fullscreen) .ktv-idle-pick {
    height: 2.25rem;
    padding: 0 0.95rem;
    font-size: 0.78rem;
  }
  .ktv-stage:not(.is-setup):not(.is-fullscreen) .ktv-idle-steps,
  .ktv-stage:not(.is-setup):not(.is-fullscreen) .ktv-idle-eq {
    display: none;
  }
  .ktv-stage:not(.is-setup):not(.is-fullscreen) .ktv-idle-qr-card {
    box-sizing: border-box;
    width: 100%;
    padding: 0.7rem 0.75rem 0.65rem;
    border-radius: 1rem;
  }
  .ktv-stage:not(.is-setup):not(.is-fullscreen) .ktv-qr {
    width: 7.2rem;
    height: 7.2rem;
    margin: 0.4rem auto 0.35rem;
    padding: 0.4rem;
  }
  .ktv-stage:not(.is-setup):not(.is-fullscreen) .ktv-qr-fallback {
    width: 7.2rem;
    min-height: 5rem;
    margin: 0.4rem auto 0.35rem;
  }
  .ktv-stage:not(.is-setup):not(.is-fullscreen) .ktv-qr-url {
    max-height: 2.9em;
    font-size: 0.58rem;
    word-break: break-all;
  }

  /* 演唱态：16:9 画面 + 文档流内的控制坞 */
  .ktv-stage:not(.is-setup):not(.is-fullscreen) .ktv-main-stage {
    position: relative;
    top: auto;
    right: auto;
    bottom: auto;
    left: auto;
    z-index: 2;
    display: flex;
    flex-direction: column;
    flex: 1 1 auto;
    min-height: 0;
  }
  .ktv-stage:not(.is-setup):not(.is-fullscreen) .ktv-media-wrap {
    position: relative;
    flex: 0 0 auto;
    width: 100%;
    height: 56.25vw;
    max-height: 44vh;
    min-height: 180px;
  }
  .ktv-stage:not(.is-setup):not(.is-fullscreen) .ktv-dm-layer {
    top: 0;
    bottom: 0;
  }
  .ktv-stage:not(.is-setup):not(.is-fullscreen) .ktv-song-overlay {
    top: 0.65rem;
    left: 0.65rem;
    max-width: calc(100% - 5rem);
  }
  .ktv-stage:not(.is-setup):not(.is-fullscreen) .ktv-song-kicker {
    font-size: 0.58rem;
    letter-spacing: 0.14em;
  }
  .ktv-stage:not(.is-setup):not(.is-fullscreen) .ktv-song-title {
    font-size: 0.98rem;
  }
  .ktv-stage:not(.is-setup):not(.is-fullscreen) .ktv-song-sub {
    font-size: 0.72rem;
  }
  .ktv-stage:not(.is-setup):not(.is-fullscreen) .ktv-song-tags {
    margin-top: 0.3rem;
  }
  .ktv-stage:not(.is-setup):not(.is-fullscreen) .ktv-tag {
    height: 1.2rem;
    margin-right: 0.3rem;
    font-size: 0.58rem;
  }
  .ktv-stage:not(.is-setup):not(.is-fullscreen) .ktv-qr-badge {
    top: 0.55rem;
    right: 0.55rem;
    padding: 0.25rem;
    border-radius: 0.75rem;
  }
  .ktv-stage:not(.is-setup):not(.is-fullscreen) .ktv-qr-badge-code {
    width: 3rem;
    height: 3rem;
    padding: 0.18rem;
  }
  .ktv-stage:not(.is-setup):not(.is-fullscreen) .ktv-qr-badge-label {
    display: none;
  }
  .ktv-stage:not(.is-setup):not(.is-fullscreen) .ktv-media-lyrics,
  .ktv-stage:not(.is-setup):not(.is-fullscreen) .ktv-media-lyrics.is-mv {
    right: 3%;
    bottom: 0.45rem;
    left: 3%;
  }
  .ktv-stage:not(.is-setup):not(.is-fullscreen) .ktv-lyric-line.current {
    font-size: 1.18rem;
  }
  .ktv-stage:not(.is-setup):not(.is-fullscreen) .ktv-lyric-line.prev,
  .ktv-stage:not(.is-setup):not(.is-fullscreen) .ktv-lyric-line.next {
    margin-top: 0.18rem;
    margin-bottom: 0.18rem;
    font-size: 0.72rem;
  }
  .ktv-stage:not(.is-setup):not(.is-fullscreen) .ktv-no-lyric-overlay {
    bottom: 0.7rem;
  }
  .ktv-stage:not(.is-setup):not(.is-fullscreen) .ktv-score-card {
    top: 0.55rem;
    left: 0.55rem;
    min-width: 5.6rem;
    padding: 0.3rem 0.5rem 0.4rem;
  }
  .ktv-stage:not(.is-setup):not(.is-fullscreen) .ktv-bottom-dock {
    position: relative;
    right: auto;
    bottom: auto;
    left: auto;
    padding: 0.5rem 0.65rem 0.65rem;
    background: linear-gradient(180deg, rgba(3, 6, 12, 0.95), rgba(3, 6, 12, 0.99));
  }
  .ktv-stage:not(.is-setup):not(.is-fullscreen) .ktv-dock-top {
    flex-direction: column;
    align-items: stretch;
  }
  .ktv-stage:not(.is-setup):not(.is-fullscreen) .ktv-progress-row {
    width: 100%;
  }
  .ktv-stage:not(.is-setup):not(.is-fullscreen) .ktv-dock-tools {
    width: 100%;
    flex-wrap: nowrap;
    justify-content: flex-start;
    overflow-x: auto;
    margin-top: 0.35rem;
    padding-bottom: 0.1rem;
    scrollbar-width: none;
  }
  .ktv-stage:not(.is-setup):not(.is-fullscreen) .ktv-dock-tools::-webkit-scrollbar {
    display: none;
  }
  .ktv-stage:not(.is-setup):not(.is-fullscreen) .ktv-dock-tools .ktv-queue-btn {
    flex: 0 0 auto;
    height: 1.75rem;
  }
  .ktv-stage:not(.is-setup):not(.is-fullscreen) .ktv-controls {
    flex-wrap: wrap;
    justify-content: flex-start;
    overflow: visible;
    margin-top: 0.4rem;
    row-gap: 0.35rem;
  }
  .ktv-stage:not(.is-setup):not(.is-fullscreen) .ktv-ctrl {
    flex: 0 0 auto;
    height: 2.3rem;
    margin: 0 0.16rem 0 0;
    padding: 0 0.55rem;
    font-size: 0.7rem;
  }
  .ktv-stage:not(.is-setup):not(.is-fullscreen) .ktv-ctrl.primary {
    min-width: 4.4rem;
  }
}
/* 手机横屏（高度很矮）的非全屏舞台：不能按 78vh 缩成 610px 小舞台，
   否则顶栏换行、待机页标题/二维码被固定比例裁掉；放宽到接近视口高度 */
@media (orientation: landscape) and (max-height: 560px) and (min-width: 721px) {
  .ktv-stage:not(.is-setup):not(.is-fullscreen) {
    max-width: min(100%, calc(100vh * 16 / 9));
  }
}
@media (prefers-reduced-motion: reduce) {
  .dlg-fade-enter-active,
  .dlg-fade-leave-active,
  .ktv-drawer-fade-enter-active,
  .ktv-drawer-fade-leave-active {
    transition: none !important;
  }
}
</style>

<style>
/*
 * 沉浸全屏：music-section 的入场动画（fill-mode: both）与 .mobile-tabbar /
 * .music-head 的层叠上下文会让 fixed 全屏被限制在内容区，实测会只剩一条顶栏。
 * 全屏时把这些祖先的 transform/animation 清掉，并直接隐藏页面 chrome 兜底。
 */
html.ktv-fullscreen-open main {
  z-index: auto !important;
}
html.ktv-fullscreen-open .music-page,
html.ktv-fullscreen-open .music-section,
html.ktv-fullscreen-open .page-fade {
  animation: none !important;
  transform: none !important;
  opacity: 1 !important;
}
html.ktv-fullscreen-open .music-head,
html.ktv-fullscreen-open .mobile-tabbar,
html.ktv-fullscreen-open .music-mini {
  display: none !important;
}
html.ktv-fullscreen-open body {
  overflow: hidden;
}
</style>