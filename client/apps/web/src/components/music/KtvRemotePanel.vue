<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import {
  discoverKtvRooms,
  fetchKtvLanCharts,
  fetchKtvLanVideos,
  fetchKtvLanDesc,
  getKtvLanRoom,
  ktvLanCommand,
  normalizeKtvBase,
  pairKtvLanRoom,
  parseKtvRemoteLink,
  searchKtvLanSongs,
  type KtvLanRoom,
} from '@/api/ktvRemote'
import type { KtvChartResult, KtvOnlineTrack, KtvRoom, KtvSongItem } from '@/api/ktv'
import { formatTime } from '@/utils/lyrics'

const props = defineProps<{
  initialLink?: string
  initialBase?: string
  initialRoom?: string
  initialPair?: string
}>()
const emit = defineEmits<{ close: [] }>()

const STORE_KEY = 'meow.ktv.remote.v2'
const NAME_KEY = 'meow.ktv.remote.name'

interface Conn {
  base: string
  roomId: string
  token: string
  name: string
  roomName: string
  code: string
}

interface RemoteRow {
  key: string
  kind: 'local' | 'online' | 'video'
  title: string
  artists: string[]
  subtitle: string
  badge: string
  cover: string
  trackId: string
  online?: KtvOnlineTrack
}

const screen = ref<'discover' | 'connected'>('discover')
const scanning = ref(false)
const scanQrOpen = ref(false)
const scanQrError = ref('')
const scanQrVideo = ref<HTMLVideoElement | null>(null)
let scanQrStream: MediaStream | null = null
let scanQrTimer: number | undefined
const canScanQr = computed(() => {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') return false
  const w = window as unknown as { BarcodeDetector?: unknown }
  return !!w.BarcodeDetector && !!navigator.mediaDevices?.getUserMedia
})

async function openQrScanner() {
  scanQrError.value = ''
  if (!canScanQr.value) {
    scanQrError.value = '当前设备/浏览器不支持应用内扫码；请使用系统相机扫电视二维码，或在下方粘贴链接。'
    return
  }
  scanQrOpen.value = true
  try {
    scanQrStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' }, audio: false })
    await nextTick()
    const v = scanQrVideo.value
    if (v) {
      v.srcObject = scanQrStream
      await v.play().catch(() => {})
    }
    const Detector = (window as unknown as { BarcodeDetector: new (o?: { formats?: string[] }) => { detect: (s: CanvasImageSource) => Promise<{ rawValue?: string }[]> } }).BarcodeDetector
    const detector = new Detector({ formats: ['qr_code'] })
    const tick = async () => {
      if (!scanQrOpen.value) return
      const el = scanQrVideo.value
      if (el && el.readyState >= 2) {
        try {
          const hits = await detector.detect(el)
          const raw = hits && hits[0] && hits[0].rawValue
          if (raw) {
            closeQrScanner()
            manualLink.value = raw
            await connectManual()
            return
          }
        } catch { /* frame not ready */ }
      }
      scanQrTimer = window.setTimeout(tick, 280)
    }
    void tick()
  } catch (e) {
    scanQrError.value = '无法打开摄像头：' + (e instanceof Error ? e.message : String(e))
    closeQrScanner()
  }
}

function closeQrScanner() {
  scanQrOpen.value = false
  if (scanQrTimer) {
    window.clearTimeout(scanQrTimer)
    scanQrTimer = undefined
  }
  if (scanQrStream) {
    try { scanQrStream.getTracks().forEach((t) => t.stop()) } catch { /* ignore */ }
    scanQrStream = null
  }
  if (scanQrVideo.value) {
    try { scanQrVideo.value.srcObject = null } catch { /* ignore */ }
  }
}
const rooms = ref<KtvLanRoom[]>([])
const scanError = ref('')
const manualLink = ref('')
const manualError = ref('')
const joiningId = ref('')
const conn = ref<Conn | null>(null)
const room = ref<KtvRoom | null>(null)
const connState = ref<'connecting' | 'connected' | 'reconnecting'>('connecting')
const toastMsg = ref('')
let toastTimer: number | undefined

const activeTab = ref<'order' | 'remote' | 'dm' | 'queue'>('order')

const VIDEO_TAB = { id: 'video', name: 'KTV 视频' }
const chartTabs = ref<{ id: string; name: string }[]>([VIDEO_TAB, { id: 'local', name: '本地曲库' }])
const orderTab = ref('video')
const orderQuery = ref('')
const orderRows = ref<RemoteRow[]>([])
const orderLoading = ref(false)
const orderError = ref('')
const orderBusyKey = ref('')
const orderSearching = ref(false)
let orderSeq = 0

const dmText = ref('')
const dmColor = ref('#ffffff')
const dmStyle = ref<'scroll' | 'top' | 'bottom'>('scroll')
const dmSize = ref<'normal' | 'large'>('normal')
const dmSending = ref(false)

const volumeDraft = ref<number | null>(null)
const seekDraft = ref<number | null>(null)

let pollTimer: number | undefined
let pollBusy = false
let pollFails = 0
let disposed = false

const current = computed(() => room.value?.current || null)
const queue = computed(() => room.value?.queue || [])
const queueTotal = computed(() => queue.value.length + (current.value ? 1 : 0))
const playback = computed(() => room.value?.playback || null)
const playing = computed(() => playback.value?.state === 'playing')
const durationMs = computed(() => Math.max(0, Number(playback.value?.durationMs || 0)))
const positionMs = computed(() => {
  if (seekDraft.value != null) return seekDraft.value
  return Math.max(0, Number(playback.value?.positionMs || 0))
})
const progressPct = computed(() => (durationMs.value > 0 ? Math.min(100, (positionMs.value / durationMs.value) * 100) : 0))
const volumePct = computed(() => Math.round((volumeDraft.value != null ? volumeDraft.value : Number(playback.value?.volume ?? 1)) * 100))
const dmPreview = computed(() => {
  const styleName = { scroll: '滚动', top: '顶部', bottom: '底部' }[dmStyle.value]
  const colorName: Record<string, string> = {
    '#ffffff': '白色', '#ffd54a': '金色', '#ff8a3d': '橙色', '#ff6fb5': '粉色', '#4ce0ff': '青色', '#7ee787': '绿色',
  }
  return `${styleName} · ${colorName[dmColor.value] || '白色'} · ${dmSize.value === 'large' ? '大号' : '标准'}`
})

function toast(msg: string) {
  toastMsg.value = msg
  if (toastTimer) window.clearTimeout(toastTimer)
  toastTimer = window.setTimeout(() => { toastMsg.value = '' }, 2200)
}

function deviceName(): string {
  try {
    const saved = (localStorage.getItem(NAME_KEY) || '').trim()
    if (saved) return saved
    const custom = (localStorage.getItem('meow.cast.senderName') || '').trim()
    if (custom) return custom
  } catch { /* ignore */ }
  return '手机遥控'
}

function saveConn(c: Conn) {
  try { localStorage.setItem(STORE_KEY, JSON.stringify(c)) } catch { /* ignore */ }
}
function clearStoredConn() {
  try { localStorage.removeItem(STORE_KEY) } catch { /* ignore */ }
}
function readStoredConn(): Conn | null {
  try {
    const raw = localStorage.getItem(STORE_KEY)
    if (!raw) return null
    const o = JSON.parse(raw) as Conn
    if (!o || !o.base || !o.roomId || !o.token) return null
    return o
  } catch { return null }
}

async function scan() {
  if (scanning.value) return
  scanning.value = true
  scanError.value = ''
  try {
    rooms.value = await discoverKtvRooms(3000)
    if (!rooms.value.length) {
      scanError.value = '没有发现局域网 KTV 房间。请确认电视/电脑已开启 KTV 房间，并且手机与它在同一个 Wi-Fi；如果仍搜不到（iPhone 或路由器开了 AP 隔离较常见），请点「扫码连接」扫电视二维码，或粘贴电视端遥控链接 / 设备地址。'
    }
  } finally {
    scanning.value = false
  }
}

async function connectToRoom(roomId: string, base: string, opts: { pair?: string; code?: string; roomName?: string }) {
  joiningId.value = roomId
  manualError.value = ''
  try {
    const res = await pairKtvLanRoom(base, roomId, { pair: opts.pair, code: opts.code, name: deviceName() })
    if (!res.ok || !res.token) {
      manualError.value = res.msg || '连接失败：房间码或令牌失效'
      return
    }
    const r = res.room
    enterConnected({
      base: normalizeKtvBase(base),
      roomId,
      token: res.token,
      name: res.name || deviceName(),
      roomName: r?.name || opts.roomName || 'Meow KTV 房间',
      code: r?.code || opts.code || '',
    }, r || null)
  } finally {
    joiningId.value = ''
  }
}

function enterConnected(c: Conn, initialRoom: KtvRoom | null) {
  conn.value = c
  saveConn(c)
  screen.value = 'connected'
  connState.value = 'connecting'
  pollFails = 0
  if (initialRoom) applyRoom(initialRoom)
  startPolling()
  void initOrderTabs()
  void loadOrderVideos()
}

function leaveConnected(msg = '') {
  stopPolling()
  clearStoredConn()
  conn.value = null
  room.value = null
  screen.value = 'discover'
  activeTab.value = 'order'
  if (msg) toast(msg)
}

async function reconnectStored() {
  const c = readStoredConn()
  if (!c) return false
  conn.value = c
  screen.value = 'connected'
  connState.value = 'connecting'
  const res = await getKtvLanRoom(c.base, c.roomId, c.token)
  if (!res.ok || !res.room) {
    leaveConnected(res.code === 'unauthorized' || res.code === 'room_not_found' ? '上次连接的房间已关闭' : '')
    return false
  }
  enterConnected(c, res.room)
  return true
}

async function connectManual() {
  const raw = manualLink.value.trim()
  manualError.value = ''
  if (!raw) return
  const parsed = parseKtvRemoteLink(raw)
  if (parsed) {
    await connectToRoom(parsed.roomId, parsed.base, { pair: parsed.pair, roomName: '' })
    if (screen.value === 'connected') manualLink.value = ''
    return
  }
  const numeric = /^\d{6}$/.test(raw)
  if (numeric) {
    if (!rooms.value.length) await scan()
    const found = rooms.value.find((r) => r.code === raw)
    if (!found) {
      manualError.value = '局域网里没有找到这个房间码；请确认电视已开房或直接粘贴电视端遥控链接'
      return
    }
    await connectToRoom(found.roomId, found.base, { code: found.code, roomName: found.name })
    return
  }
  if (/^https?:\/\//i.test(raw)) {
    const base = normalizeKtvBase(raw)
    const desc = await fetchKtvLanDesc(base)
    if (!desc.ok || !desc.roomId) {
      manualError.value = desc.msg || '地址可达，但当前没有开放的 KTV 房间'
      return
    }
    const code = String(desc.code || '')
    if (!code) {
      manualError.value = '房间信息不完整，请改用电视端遥控链接'
      return
    }
    await connectToRoom(desc.roomId, base, { code, roomName: desc.roomName || desc.name })
    return
  }
  manualError.value = '请输入 6 位房间码、电视端链接或设备地址（如 http://192.168.1.77:19880）'
}

function startPolling() {
  stopPolling()
  pollTimer = window.setInterval(() => { void poll() }, 800)
  void poll()
}
function stopPolling() {
  if (pollTimer) {
    window.clearInterval(pollTimer)
    pollTimer = undefined
  }
  pollBusy = false
}

async function poll() {
  const c = conn.value
  if (!c || pollBusy) return
  pollBusy = true
  try {
    const res = await getKtvLanRoom(c.base, c.roomId, c.token)
    if (!res.ok) {
      if (res.network) {
        pollFails += 1
        if (pollFails >= 2) connState.value = 'reconnecting'
        return
      }
      if (res.code === 'unauthorized' || res.code === 'room_not_found') {
        leaveConnected('房间已关闭或令牌失效，请重新连接')
        return
      }
      return
    }
    pollFails = 0
    connState.value = 'connected'
    if (res.room) applyRoom(res.room)
  } finally {
    pollBusy = false
  }
}

function applyRoom(r: KtvRoom) {
  room.value = r
  const c = conn.value
  if (c) {
    c.roomName = r.name || c.roomName
    c.code = r.code || c.code
  }
  if (seekDraft.value == null || Math.abs(seekDraft.value - Number(r.playback?.positionMs || 0)) > 1500) {
    seekDraft.value = null
  }
}

async function sendCmd(type: string, payload: Record<string, unknown> = {}) {
  const c = conn.value
  if (!c) return null
  const res = await ktvLanCommand(c.base, c.roomId, c.token, type, payload)
  if (res.ok && res.room) applyRoom(res.room)
  else if (res.msg) toast(res.msg)
  return res
}

function normalizeRow(t: KtvSongItem, kind: 'local' | 'online' | 'video', index: number): RemoteRow {
  const local = kind === 'local'
  const title = String(t.title || '未知歌曲')
  const artists = Array.isArray(t.artists) ? t.artists.filter(Boolean) : []
  const isMv = t.mediaKind === 'mv' || kind === 'video' || t.platform === 'muse'
  const badge = local ? (isMv ? 'MV' : t.ktv?.accompanimentId ? '分轨' : '本地') : kind === 'video' ? (t.platform === 'muse' ? '点歌机' : 'B站视频') : (t.sourceLabel || t.platform || '在线')
  const subParts = local
    ? [t.sourceName || '本地', isMv ? 'MV' : '', t.ktv?.accompanimentId ? '含伴奏' : '']
    : [t.album || t.sourceLabel || t.platform || '', t.durationMs ? formatTime(t.durationMs) : '']
  const online: KtvOnlineTrack | undefined = local ? undefined : {
    platform: String(t.platform || ''),
    remoteId: String(t.remoteId || ''),
    title, artists,
    album: t.album || '',
    coverUrl: t.coverUrl || '',
    previewUrl: t.previewUrl || '',
    mediaKind: kind === 'video' || t.platform === 'bili' || t.platform === 'muse' ? 'mv' : (t.mediaKind || 'audio'),
    sourceLabel: t.sourceLabel || '',
    extra: t.extra || {},
  }
  return {
    key: `${kind}:${t.id || t.platform || ''}:${t.remoteId || t.id || index}`,
    kind, title, artists,
    subtitle: [artists.join(' / ') || '未知歌手', ...subParts.filter(Boolean)].join(' · '),
    badge,
    cover: t.coverUrl || '',
    trackId: local ? String(t.id || '') : '',
    online,
  }
}

async function initOrderTabs() {
  const c = conn.value
  if (!c) return
  const r = await fetchKtvLanCharts(c.base, 'hot', c.token) as KtvChartResult
  if (r.ok && Array.isArray(r.charts) && r.charts.length) {
    chartTabs.value = [VIDEO_TAB, { id: 'local', name: '本地曲库' }, ...r.charts.filter((x) => x.id !== 'local')]
  }
}

async function loadOrderVideos() {
  const c = conn.value
  if (!c) return
  orderSearching.value = false
  orderTab.value = 'video'
  orderQuery.value = ''
  orderLoading.value = true
  orderError.value = ''
  const seq = ++orderSeq
  try {
    const r = await fetchKtvLanVideos(c.base, '', c.token)
    if (seq !== orderSeq) return
    if (!r.ok) {
      orderRows.value = []
      orderError.value = r.msg || 'KTV 视频读取失败'
      return
    }
    orderRows.value = (r.items || []).map((t, i) =>
      normalizeRow(t, t.platform === 'bili' || t.platform === 'muse' || t.mediaKind === 'mv' ? 'video' : 'online', i),
    )
  } catch (e) {
    if (seq === orderSeq) orderError.value = e instanceof Error ? e.message : 'KTV 视频读取失败'
  } finally {
    if (seq === orderSeq) orderLoading.value = false
  }
}

async function loadOrderLocal() {
  const c = conn.value
  if (!c) return
  orderSearching.value = false
  orderTab.value = 'local'
  orderQuery.value = ''
  orderLoading.value = true
  orderError.value = ''
  const seq = ++orderSeq
  try {
    const r = await searchKtvLanSongs(c.base, '', c.token)
    if (seq !== orderSeq) return
    if (!r.ok) {
      orderRows.value = []
      orderError.value = r.msg || '本地曲库读取失败'
      return
    }
    orderRows.value = (r.localItems || r.items || []).map((t, i) => normalizeRow(t, 'local', i))
  } finally {
    if (seq === orderSeq) orderLoading.value = false
  }
}

async function loadOrderChart(type: string) {
  const c = conn.value
  if (!c) return
  orderSearching.value = false
  orderTab.value = type
  orderQuery.value = ''
  orderLoading.value = true
  orderError.value = ''
  const seq = ++orderSeq
  try {
    const r = await fetchKtvLanCharts(c.base, type, c.token) as KtvChartResult
    if (seq !== orderSeq) return
    if (r.charts && r.charts.length) {
      chartTabs.value = [VIDEO_TAB, { id: 'local', name: '本地曲库' }, ...r.charts.filter((x) => x.id !== 'local')]
    }
    orderRows.value = (r.items || []).map((t, i) =>
      normalizeRow(t, t.platform === 'bili' || t.platform === 'muse' || t.mediaKind === 'mv' ? 'video' : 'online', i),
    )
  } finally {
    if (seq === orderSeq) orderLoading.value = false
  }
}

async function runOrderSearch() {
  const c = conn.value
  const kw = orderQuery.value.trim()
  if (!c) return
  if (!kw) {
    await loadOrderLocal()
    return
  }
  orderSearching.value = true
  orderLoading.value = true
  orderError.value = ''
  const seq = ++orderSeq
  try {
    const r = await searchKtvLanSongs(c.base, kw, c.token)
    if (seq !== orderSeq) return
    if (!r.ok) {
      orderRows.value = []
      orderError.value = r.msg || '搜索失败'
      return
    }
    const rows: RemoteRow[] = []
    const local = r.localItems || []
    ;(r.videos || []).forEach((t, i) => rows.push(normalizeRow(t, 'video', i)))
    local.filter((t) => t.ktv?.vocalMode === 'separate').forEach((t, i) => rows.push(normalizeRow(t, 'local', rows.length + i)))
    ;(r.online || []).forEach((t, i) => rows.push(normalizeRow(t, 'online', rows.length + i)))
    local.filter((t) => t.ktv?.vocalMode !== 'separate').forEach((t, i) => rows.push(normalizeRow(t, 'local', rows.length + i)))
    orderRows.value = rows
  } finally {
    if (seq === orderSeq) orderLoading.value = false
  }
}

async function enqueueRow(it: RemoteRow) {
  if (orderBusyKey.value) return
  if (it.kind === 'local' && !it.trackId) {
    toast('歌曲信息不完整')
    return
  }
  if (it.kind !== 'local' && !it.online?.remoteId) {
    toast('在线歌曲信息不完整')
    return
  }
  orderBusyKey.value = it.key
  try {
    const payload = it.kind === 'local' ? { trackId: it.trackId } : { online: it.online }
    const res = await sendCmd('enqueue', payload)
    if (res?.ok) toast(`已点：${it.title}`)
  } finally {
    orderBusyKey.value = ''
  }
}

function seekFromRange(raw: string | number) {
  const ratio = Math.max(0, Math.min(1, Number(raw) / 1000))
  if (!durationMs.value) return
  const target = Math.round(durationMs.value * ratio)
  seekDraft.value = target
  void sendCmd('seek', { positionMs: target })
}

function seekBy(deltaMs: number) {
  const base = positionMs.value + deltaMs
  const target = Math.max(0, Math.min(durationMs.value || Number.MAX_SAFE_INTEGER, base))
  seekDraft.value = target
  void sendCmd('seek', { positionMs: Math.round(target) })
}

function onVolumeInput(v: string | number) {
  volumeDraft.value = Math.max(0, Math.min(1, Number(v) / 100))
}

function commitVolume(v: string | number) {
  const vol = Math.max(0, Math.min(1, Number(v) / 100))
  volumeDraft.value = vol
  void sendCmd('volume', { volume: vol }).finally(() => { window.setTimeout(() => { volumeDraft.value = null }, 500) })
}

async function sendDanmaku() {
  const text = dmText.value.trim()
  if (!text) {
    toast('请输入弹幕内容')
    return
  }
  if (dmSending.value) return
  dmSending.value = true
  try {
    const res = await sendCmd('danmaku', { text, color: dmColor.value, style: dmStyle.value, size: dmSize.value })
    if (res?.ok) {
      dmText.value = ''
      toast('弹幕已发送')
    }
  } finally {
    dmSending.value = false
  }
}

function queueAction(type: 'move' | 'top' | 'remove', entryId: string, delta = 0) {
  void sendCmd(type, type === 'move' ? { entryId, delta } : { entryId })
}

function exitPanel() {
  stopPolling()
  closeQrScanner()
  emit('close')
}

async function boot() {
  const link = props.initialLink || ''
  const parsed = parseKtvRemoteLink(link)
  if (parsed) {
    await connectToRoom(parsed.roomId, parsed.base, { pair: parsed.pair })
    if (screen.value === 'connected') return
  }
  if (props.initialBase && props.initialRoom) {
    await connectToRoom(props.initialRoom, props.initialBase, { pair: props.initialPair })
    if (screen.value === 'connected') return
  }
  const restored = await reconnectStored()
  if (!restored) await scan()
}

onMounted(() => { void boot() })
onBeforeUnmount(() => {
  disposed = true
  stopPolling()
  closeQrScanner()
  if (toastTimer) window.clearTimeout(toastTimer)
})
void disposed
</script>

<template>
  <Teleport to="body">
    <div class="ktv-remote-mask" role="dialog" aria-modal="true" aria-label="KTV 遥控">
      <section class="ktv-remote-panel">
        <header class="krr-head">
          <div class="krr-brand">
            <span class="krr-logo" aria-hidden="true">♪</span>
            <div class="krr-grow">
              <div class="krr-title">{{ screen === 'connected' ? (conn?.roomName || 'KTV 房间') : '连接 KTV' }}</div>
              <div class="krr-sub">
                <template v-if="screen === 'connected'">
                  房间码 {{ conn?.code || room?.code || '—' }} · {{ connState === 'connected' ? '已连接' : connState === 'reconnecting' ? '重连中…' : '连接中…' }}
                </template>
                <template v-else>发现局域网里正在开房的 Meow KTV</template>
              </div>
            </div>
          </div>
          <button type="button" class="krr-close" @click="exitPanel">关闭</button>
        </header>

        <template v-if="screen === 'discover'">
          <div class="krr-discover">
            <div class="krr-scan-card">
              <div class="krr-scan-row">
                <div class="krr-grow">
                  <div class="krr-card-title">附近 KTV 房间</div>
                  <div class="krr-hint">手机与电视/电脑连接同一个 Wi-Fi，电视端打开 KTV 房间后即可发现；iPhone 或搜不到时可直接点「扫码连接」或下方手动连接。</div>
                </div>
                <button type="button" class="krr-btn" :disabled="scanning" @click="openQrScanner()">
                  扫码连接
                </button>
                <button type="button" class="krr-btn accent" :disabled="scanning" @click="scan()">
                  {{ scanning ? '扫描中…' : '重新扫描' }}
                </button>
              </div>
              <div v-if="scanQrError" class="krr-empty">{{ scanQrError }}</div>
              <div v-if="scanning && !rooms.length" class="krr-empty">正在扫描局域网…</div>
              <div v-else-if="scanError && !rooms.length" class="krr-empty">{{ scanError }}</div>
              <div v-else class="krr-room-list">
                <button
                  v-for="r in rooms"
                  :key="r.roomId + r.base"
                  type="button"
                  class="krr-room-item"
                  :disabled="joiningId === r.roomId"
                  @click="connectToRoom(r.roomId, r.base, { code: r.code, roomName: r.name })"
                >
                  <span class="krr-room-icon" aria-hidden="true">K</span>
                  <span class="krr-grow">
                    <span class="krr-room-name">{{ r.name || r.roomName || 'Meow KTV 房间' }}</span>
                    <span class="krr-room-meta">房间码 {{ r.code || '—' }} · {{ r.host }}</span>
                  </span>
                  <span class="krr-room-go">{{ joiningId === r.roomId ? '连接中…' : '连接' }}</span>
                </button>
              </div>
            </div>

            <div class="krr-scan-card">
              <div class="krr-card-title">手动连接</div>
              <div class="krr-hint">可输入 6 位房间码、粘贴电视端遥控链接，或填写设备地址（如 http://192.168.1.77:19880）。搜不到附近房间时优先用这一栏。</div>
              <div class="krr-manual-row">
                <input
                  v-model="manualLink"
                  class="krr-input"
                  placeholder="房间码 / 遥控链接 / 设备地址"
                  @keydown.enter.prevent="connectManual()"
                />
                <button type="button" class="krr-btn accent" :disabled="!!joiningId" @click="connectManual()">连接</button>
              </div>
              <div v-if="manualError" class="krr-error">{{ manualError }}</div>
            </div>
            <div class="krr-scan-card krr-open-app-card">
              <div class="krr-card-title">已安装 Meow 应用？</div>
              <div class="krr-hint">也可以直接用手机系统相机/微信扫电视二维码：H5 页面内提供「在 Meow 打开」按钮，会把房间码、令牌和服务地址带入应用，自动进入点歌台。</div>
            </div>
          </div>
          <div v-if="scanQrOpen" class="krr-qr-scan" role="dialog" aria-label="扫描电视二维码">
            <div class="krr-qr-scan-box">
              <div class="krr-qr-scan-title">扫描电视上的点歌二维码</div>
              <video ref="scanQrVideo" class="krr-qr-scan-video" muted playsinline />
              <div class="krr-qr-scan-hint">将电视屏幕上的二维码对准取景框，识别后自动连接房间。</div>
              <button type="button" class="krr-btn" @click="closeQrScanner()">取消</button>
            </div>
          </div>
        </template>

        <template v-else>
          <div class="krr-body">
            <!-- 点歌 -->
            <div v-show="activeTab === 'order'" class="krr-pane">
              <div class="krr-search-row">
                <input v-model="orderQuery" class="krr-input" placeholder="搜歌名 / 歌手（KTV 视频优先，也搜本地与在线）" @keydown.enter.prevent="runOrderSearch()" />
                <button type="button" class="krr-btn accent" @click="runOrderSearch()">搜索</button>
              </div>
              <div class="krr-tabs">
                <button
                  v-for="t in chartTabs"
                  :key="t.id"
                  type="button"
                  class="krr-tab"
                  :class="{ on: !orderSearching && orderTab === t.id }"
                  @click="t.id === 'video' ? loadOrderVideos() : t.id === 'local' ? loadOrderLocal() : loadOrderChart(t.id)"
                >
                  {{ t.name }}
                </button>
                <span v-if="orderSearching" class="krr-tab on">搜索结果</span>
              </div>
              <div class="krr-status">
                {{ orderLoading ? '加载中…' : orderError ? orderError : orderRows.length ? `共 ${orderRows.length} 首 · 点歌加入当前队列` : '' }}
              </div>
              <div class="krr-list">
                <div v-if="!orderLoading && !orderRows.length" class="krr-empty">
                  {{ orderError || (orderSearching ? '没有找到相关歌曲' : '本地曲库暂无歌曲，试试搜索或切换榜单') }}
                </div>
                <div v-for="it in orderRows" :key="it.key" class="krr-song">
                  <div class="krr-cover">
                    <img v-if="it.cover" :src="it.cover" alt="" loading="lazy" />
                    <span v-else>{{ it.kind === 'video' ? '▶' : '♪' }}</span>
                  </div>
                  <div class="krr-grow">
                    <div class="krr-song-title">{{ it.title }}<span class="krr-badge">{{ it.badge }}</span></div>
                    <div class="krr-song-sub">{{ it.subtitle }}</div>
                  </div>
                  <button type="button" class="krr-btn small accent" :disabled="orderBusyKey === it.key" @click="enqueueRow(it)">
                    {{ orderBusyKey === it.key ? '加入中…' : '＋ 点歌' }}
                  </button>
                </div>
              </div>
            </div>

            <!-- 遥控 -->
            <div v-show="activeTab === 'remote'" class="krr-pane">
              <div class="krr-now-card">
                <div class="krr-now-top">
                  <div class="krr-now-cover" aria-hidden="true">♪</div>
                  <div class="krr-grow">
                    <div class="krr-now-kicker">NOW SINGING</div>
                    <div class="krr-now-title">{{ current?.title || '暂无歌曲' }}</div>
                    <div class="krr-now-sub">{{ (current?.artists || []).join(' / ') || '在点歌页选一首歌' }}</div>
                  </div>
                  <span v-if="current" class="krr-badge">{{ current?.online ? '在线' : '本地' }}</span>
                </div>
                <div class="krr-bar"><i :style="{ width: progressPct + '%' }" /></div>
                <div class="krr-time-row">
                  <span>{{ formatTime(positionMs) }}</span>
                  <span>{{ formatTime(durationMs) }}</span>
                </div>
                <input
                  class="krr-range"
                  type="range"
                  min="0"
                  max="1000"
                  :value="durationMs ? Math.round((positionMs / durationMs) * 1000) : 0"
                  aria-label="播放进度"
                  @input="seekDraft = durationMs ? Math.round((Number(($event.target as HTMLInputElement).value) / 1000) * durationMs) : null"
                  @change="seekFromRange(($event.target as HTMLInputElement).value)"
                />
                <div class="krr-control-grid">
                  <button type="button" class="krr-ctrl primary" :disabled="!current" @click="sendCmd(playing ? 'pause' : 'play')">
                    {{ playing ? '暂停' : '播放' }}
                  </button>
                  <button type="button" class="krr-ctrl" :disabled="!current" @click="sendCmd('skip')">切歌</button>
                  <button type="button" class="krr-ctrl" :disabled="!current" @click="sendCmd('replay')">重唱</button>
                  <button
                    type="button"
                    class="krr-ctrl"
                    :disabled="!current"
                    @click="sendCmd('vocal', { mode: room?.playback?.vocalMode === 'accompaniment' ? 'original' : 'accompaniment' })"
                  >
                    {{ room?.playback?.vocalMode === 'accompaniment' ? '切原唱' : '切伴奏' }}
                  </button>
                </div>
                <div class="krr-quick-row">
                  <button type="button" class="krr-pill" :disabled="!current" @click="seekBy(-10000)">−10 秒</button>
                  <button type="button" class="krr-pill" :disabled="!current" @click="seekBy(10000)">+10 秒</button>
                  <span class="krr-grow" />
                  <span class="krr-code">房间码 {{ conn?.code || room?.code || '—' }}</span>
                </div>
                <div class="krr-vol-row">
                  <span>音量</span>
                  <input
                    class="krr-range"
                    type="range"
                    min="0"
                    max="100"
                    :value="volumePct"
                    aria-label="音量"
                    @input="onVolumeInput(($event.target as HTMLInputElement).value)"
                    @change="commitVolume(($event.target as HTMLInputElement).value)"
                  />
                  <span class="krr-vol-val">{{ volumePct }}%</span>
                </div>
              </div>
            </div>

            <!-- 弹幕 -->
            <div v-show="activeTab === 'dm'" class="krr-pane">
              <div class="krr-card">
                <div class="krr-card-title-row">
                  <b class="krr-card-title krr-grow">发弹幕</b>
                  <span class="krr-hint">实时显示在电视上</span>
                </div>
                <div class="krr-search-row" style="margin-top: 0.65rem">
                  <input v-model="dmText" class="krr-input" maxlength="40" placeholder="说点什么…（最多 40 字）" @keydown.enter.prevent="sendDanmaku()" />
                  <button type="button" class="krr-btn accent" :disabled="dmSending" @click="sendDanmaku()">{{ dmSending ? '发送中…' : '发送' }}</button>
                </div>
                <div class="krr-dm-preview"><span>电视弹幕预览</span><b>{{ dmPreview }}</b></div>
                <div class="krr-dm-row">
                  <button
                    v-for="c in ['#ffffff', '#ffd54a', '#ff8a3d', '#ff6fb5', '#4ce0ff', '#7ee787']"
                    :key="c"
                    type="button"
                    class="krr-dot"
                    :class="{ on: dmColor === c }"
                    :style="{ '--c': c }"
                    :aria-label="'颜色 ' + c"
                    @click="dmColor = c"
                  />
                </div>
                <div class="krr-dm-row">
                  <button type="button" class="krr-dm-pill" :class="{ on: dmStyle === 'scroll' }" @click="dmStyle = 'scroll'">滚动</button>
                  <button type="button" class="krr-dm-pill" :class="{ on: dmStyle === 'top' }" @click="dmStyle = 'top'">顶部</button>
                  <button type="button" class="krr-dm-pill" :class="{ on: dmStyle === 'bottom' }" @click="dmStyle = 'bottom'">底部</button>
                  <button type="button" class="krr-dm-pill" :class="{ on: dmSize === 'large' }" @click="dmSize = dmSize === 'large' ? 'normal' : 'large'">大号</button>
                </div>
                <div class="krr-hint" style="margin-top: 0.55rem">与点播页共用同一套弹幕渲染；每条最多 40 字，连续发送间隔约 1.2 秒。</div>
              </div>
            </div>

            <!-- 队列 -->
            <div v-show="activeTab === 'queue'" class="krr-pane">
              <div class="krr-card">
                <div class="krr-card-title-row">
                  <b class="krr-card-title krr-grow">已点队列</b>
                  <span class="krr-hint">{{ queueTotal }} 首</span>
                </div>
                <div v-if="!queue.length" class="krr-empty">还没有待唱歌曲，在「点歌」里选一首吧</div>
                <div v-for="(e, i) in queue" :key="e.id" class="krr-queue-row">
                  <div class="krr-queue-index">{{ i + 1 }}</div>
                  <div class="krr-grow">
                    <div class="krr-song-title">{{ e.title }}</div>
                    <div class="krr-song-sub">{{ (e.artists || []).join(' / ') }}<span v-if="e.singer"> · {{ e.singer }}</span></div>
                  </div>
                  <div class="krr-queue-actions">
                    <button type="button" class="krr-mini" @click="queueAction('move', e.id, -1)">↑</button>
                    <button type="button" class="krr-mini" @click="queueAction('move', e.id, 1)">↓</button>
                    <button type="button" class="krr-mini" @click="queueAction('top', e.id)">置顶</button>
                    <button type="button" class="krr-mini danger" @click="queueAction('remove', e.id)">删</button>
                  </div>
                </div>
              </div>
            </div>
          </div>

          <nav class="krr-nav" aria-label="KTV 遥控分区">
            <button type="button" class="krr-nav-item" :class="{ on: activeTab === 'order' }" @click="activeTab = 'order'"><span>♪</span><b>点歌</b></button>
            <button type="button" class="krr-nav-item" :class="{ on: activeTab === 'remote' }" @click="activeTab = 'remote'"><span>◉</span><b>遥控</b></button>
            <button type="button" class="krr-nav-item" :class="{ on: activeTab === 'dm' }" @click="activeTab = 'dm'"><span>✦</span><b>弹幕</b></button>
            <button type="button" class="krr-nav-item" :class="{ on: activeTab === 'queue' }" @click="activeTab = 'queue'"><span>≡</span><b>队列 {{ queueTotal ? `· ${queueTotal}` : '' }}</b></button>
          </nav>
        </template>

        <div v-if="toastMsg" class="krr-toast" role="status">{{ toastMsg }}</div>
      </section>
    </div>
  </Teleport>
</template>

<style scoped>
.ktv-remote-mask {
  position: fixed;
  top: 0;
  left: 0;
  width: 100%;
  height: 100%;
  z-index: 95;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(3, 6, 12, 0.72);
  -webkit-backdrop-filter: blur(10px);
  backdrop-filter: blur(10px);
  padding: 0;
}
.ktv-remote-panel {
  position: relative;
  width: 100%;
  max-width: 30rem;
  height: 100%;
  max-height: 100%;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  color: #f4f7fb;
  background:
    radial-gradient(circle at 12% 0%, rgba(3, 218, 197, 0.16), transparent 34%),
    radial-gradient(circle at 94% 4%, rgba(255, 111, 181, 0.14), transparent 30%),
    #070b13;
  box-sizing: border-box;
  --krr-accent: #03dac5;
  --krr-line: rgba(255, 255, 255, 0.09);
  --krr-muted: #8b95ab;
}
@media (min-width: 640px) {
  .ktv-remote-panel {
    height: 46rem;
    max-height: 94vh;
    border-radius: 1.5rem;
    border: 1px solid rgba(255, 255, 255, 0.12);
    box-shadow: 0 30px 90px -30px #000;
  }
}
.krr-head {
  display: flex;
  align-items: center;
  gap: 0.6rem;
  padding: calc(0.75rem + env(safe-area-inset-top)) 0.9rem 0.7rem;
  flex: 0 0 auto;
}
.krr-brand { display: flex; align-items: center; gap: 0.55rem; flex: 1; min-width: 0; }
.krr-logo {
  width: 2.3rem; height: 2.3rem; border-radius: 50%; flex: 0 0 auto;
  display: grid; place-items: center; color: #031214; font-weight: 900; font-size: 1.15rem;
  background: linear-gradient(145deg, #5cf5e6, #03dac5 60%, #0b7f78);
  box-shadow: 0 8px 22px -12px rgba(3, 218, 197, 0.85);
}
.krr-grow { flex: 1; min-width: 0; }
.krr-title { font-size: 1.02rem; font-weight: 800; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.krr-sub { margin-top: 0.12rem; font-size: 0.7rem; color: var(--krr-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.krr-close {
  height: 2.4rem; padding: 0 0.85rem; border-radius: 999px; flex: 0 0 auto;
  border: 1px solid var(--krr-line); background: rgba(255, 255, 255, 0.05); color: #fff; font: inherit; font-size: 0.78rem; cursor: pointer;
}
.krr-discover { flex: 1; overflow-y: auto; padding: 0.2rem 0.9rem calc(1.5rem + env(safe-area-inset-bottom)); }
.krr-scan-card, .krr-card {
  margin-top: 0.65rem; padding: 0.85rem; border-radius: 1.1rem;
  background: linear-gradient(165deg, rgba(20, 31, 52, 0.9), rgba(13, 19, 33, 0.88));
  border: 1px solid var(--krr-line);
}
.krr-scan-row { display: flex; align-items: center; gap: 0.6rem; }
.krr-card-title { font-size: 0.88rem; font-weight: 800; }
.krr-card-title-row { display: flex; align-items: center; gap: 0.5rem; }
.krr-hint { margin-top: 0.2rem; font-size: 0.68rem; line-height: 1.5; color: var(--krr-muted); }
.krr-btn {
  font: inherit; color: #fff; background: rgba(255, 255, 255, 0.075); border: 1px solid rgba(255, 255, 255, 0.11);
  border-radius: 0.8rem; min-height: 2.7rem; padding: 0 0.9rem; cursor: pointer; white-space: nowrap;
}
.krr-btn:disabled { opacity: 0.45; cursor: default; }
.krr-btn.accent { background: linear-gradient(135deg, #63f7e9, #03dac5); color: #031214; border-color: transparent; font-weight: 800; box-shadow: 0 10px 22px -14px rgba(3, 218, 197, 0.9); }
.krr-btn.small { min-height: 2.3rem; padding: 0 0.75rem; font-size: 0.76rem; border-radius: 0.65rem; }
.krr-empty { padding: 1.5rem 0.4rem; text-align: center; color: var(--krr-muted); font-size: 0.78rem; line-height: 1.6; }
.krr-room-list { display: flex; flex-direction: column; gap: 0.45rem; margin-top: 0.7rem; }
.krr-room-item {
  display: flex; align-items: center; gap: 0.6rem; width: 100%; text-align: left;
  padding: 0.6rem; border-radius: 0.85rem; border: 1px solid var(--krr-line); background: rgba(255, 255, 255, 0.045);
  color: #fff; font: inherit; cursor: pointer;
}
.krr-room-item:disabled { opacity: 0.6; }
.krr-room-icon {
  width: 2.4rem; height: 2.4rem; border-radius: 0.7rem; flex: 0 0 auto; display: grid; place-items: center;
  background: linear-gradient(145deg, #16313a, #142037); color: var(--krr-accent); font-weight: 900;
}
.krr-room-name { display: block; font-size: 0.84rem; font-weight: 700; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.krr-room-meta { display: block; margin-top: 0.15rem; font-size: 0.67rem; color: var(--krr-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.krr-room-go { flex: 0 0 auto; font-size: 0.74rem; font-weight: 800; color: var(--krr-accent); }
.krr-manual-row { display: flex; gap: 0.45rem; margin-top: 0.55rem; }
.krr-input {
  flex: 1; min-width: 0; width: 100%; height: 2.7rem; box-sizing: border-box; padding: 0 0.75rem;
  border-radius: 0.8rem; border: 1px solid var(--krr-line); background: rgba(4, 8, 16, 0.55);
  color: #fff; font: inherit; font-size: 0.8rem; outline: none;
}
.krr-input:focus { border-color: var(--krr-accent); box-shadow: 0 0 0 3px rgba(3, 218, 197, 0.14); }
.krr-input::placeholder { color: #6e7890; }
.krr-error { margin-top: 0.45rem; font-size: 0.72rem; line-height: 1.5; color: #ff7f8a; }
.krr-body { flex: 1; min-height: 0; display: flex; flex-direction: column; }
.krr-pane { flex: 1; min-height: 0; overflow-y: auto; padding: 0 0.9rem 0.8rem; box-sizing: border-box; }
.krr-search-row { display: flex; align-items: center; gap: 0.45rem; }
.krr-search-row .krr-btn { flex: 0 0 auto; }
.krr-tabs { display: flex; gap: 0.4rem; overflow-x: auto; padding: 0.5rem 0 0.2rem; scrollbar-width: none; }
.krr-tabs::-webkit-scrollbar { display: none; }
.krr-tab {
  flex: 0 0 auto; height: 2.1rem; padding: 0 0.75rem; border-radius: 999px;
  border: 1px solid var(--krr-line); background: rgba(255, 255, 255, 0.05); color: rgba(255, 255, 255, 0.72);
  font: inherit; font-size: 0.72rem; cursor: pointer; white-space: nowrap;
}
.krr-tab.on { background: linear-gradient(135deg, #63f7e9, #03dac5); color: #031214; border-color: transparent; font-weight: 800; }
.krr-status { min-height: 1.05rem; padding: 0.25rem 0.1rem 0.15rem; font-size: 0.66rem; color: var(--krr-muted); }
.krr-list { display: flex; flex-direction: column; gap: 0.4rem; padding-bottom: 0.4rem; }
.krr-song { display: flex; align-items: center; gap: 0.6rem; padding: 0.55rem; border-radius: 0.85rem; border: 1px solid var(--krr-line); background: rgba(255, 255, 255, 0.035); }
.krr-cover { width: 2.5rem; height: 2.5rem; border-radius: 0.65rem; overflow: hidden; flex: 0 0 auto; display: grid; place-items: center; background: linear-gradient(145deg, #17313c, #142038); color: var(--krr-accent); font-weight: 800; }
.krr-cover img { width: 100%; height: 100%; object-fit: cover; }
.krr-song-title { font-size: 0.82rem; font-weight: 700; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.krr-song-sub { margin-top: 0.15rem; font-size: 0.67rem; color: var(--krr-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.krr-badge { margin-left: 0.35rem; padding: 0.08rem 0.4rem; border-radius: 999px; border: 1px solid var(--krr-line); font-size: 0.58rem; font-weight: 600; color: rgba(255, 255, 255, 0.62); vertical-align: middle; }
.krr-now-card { margin-top: 0.4rem; padding: 0.9rem; border-radius: 1.1rem; border: 1px solid var(--krr-line); background: linear-gradient(165deg, rgba(22, 35, 58, 0.95), rgba(13, 19, 33, 0.9)); }
.krr-now-top { display: flex; align-items: center; gap: 0.65rem; }
.krr-now-cover { width: 3.4rem; height: 3.4rem; border-radius: 0.9rem; flex: 0 0 auto; display: grid; place-items: center; font-size: 1.4rem; color: var(--krr-accent); background: linear-gradient(145deg, #113b46, #142037 60%, #2a1731); border: 1px solid rgba(255, 255, 255, 0.14); }
.krr-now-kicker { font-size: 0.6rem; letter-spacing: 0.18em; font-weight: 800; color: var(--krr-accent); }
.krr-now-title { margin-top: 0.1rem; font-size: 1rem; font-weight: 850; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.krr-now-sub { margin-top: 0.15rem; font-size: 0.7rem; color: var(--krr-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.krr-bar { margin-top: 0.75rem; height: 0.35rem; border-radius: 999px; background: rgba(255, 255, 255, 0.13); overflow: hidden; }
.krr-bar > i { display: block; height: 100%; background: linear-gradient(90deg, #03dac5, #8ffff2); border-radius: inherit; }
.krr-time-row { display: flex; justify-content: space-between; margin-top: 0.25rem; font-size: 0.65rem; color: var(--krr-muted); font-variant-numeric: tabular-nums; }
.krr-range { width: 100%; min-height: 1.8rem; accent-color: var(--krr-accent); }
.krr-control-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 0.45rem; margin-top: 0.5rem; }
.krr-ctrl { min-height: 2.9rem; border-radius: 0.85rem; border: 1px solid rgba(255, 255, 255, 0.11); background: rgba(255, 255, 255, 0.07); color: #fff; font: inherit; font-size: 0.8rem; font-weight: 650; cursor: pointer; }
.krr-ctrl:disabled { opacity: 0.4; }
.krr-ctrl.primary { background: linear-gradient(135deg, #63f7e9, #03dac5); color: #031214; border-color: transparent; font-weight: 800; }
.krr-quick-row { display: flex; align-items: center; gap: 0.4rem; margin-top: 0.55rem; flex-wrap: wrap; }
.krr-pill { min-height: 2.25rem; padding: 0 0.7rem; border-radius: 999px; border: 1px solid var(--krr-line); background: rgba(255, 255, 255, 0.05); color: #fff; font: inherit; font-size: 0.72rem; cursor: pointer; }
.krr-pill:disabled { opacity: 0.4; }
.krr-code { font-size: 0.68rem; color: var(--krr-muted); }
.krr-vol-row { display: flex; align-items: center; gap: 0.5rem; margin-top: 0.5rem; padding-top: 0.55rem; border-top: 1px solid rgba(255, 255, 255, 0.07); font-size: 0.7rem; color: var(--krr-muted); }
.krr-vol-row .krr-range { flex: 1; }
.krr-vol-val { min-width: 2.4rem; text-align: right; font-weight: 700; color: var(--krr-accent); }
.krr-dm-preview { display: flex; align-items: center; justify-content: space-between; gap: 0.5rem; margin-top: 0.55rem; padding: 0.55rem 0.7rem; border-radius: 0.8rem; border: 1px dashed rgba(255, 255, 255, 0.14); font-size: 0.7rem; color: var(--krr-muted); }
.krr-dm-preview b { color: #fff; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.krr-dm-row { display: flex; align-items: center; gap: 0.45rem; flex-wrap: wrap; margin-top: 0.55rem; }
.krr-dot { width: 2.05rem; height: 2.05rem; padding: 0; border-radius: 50%; border: 2px solid transparent; background: var(--c, #fff); box-shadow: 0 0 0 1px rgba(255, 255, 255, 0.22); cursor: pointer; flex: 0 0 auto; }
.krr-dot.on { border-color: #fff; transform: scale(1.08); box-shadow: 0 0 0 1px rgba(255, 255, 255, 0.35), 0 0 14px var(--c, #fff); }
.krr-dm-pill { min-height: 2.2rem; padding: 0 0.8rem; border-radius: 999px; border: 1px solid var(--krr-line); background: rgba(255, 255, 255, 0.06); color: #fff; font: inherit; font-size: 0.72rem; cursor: pointer; }
.krr-dm-pill.on { background: linear-gradient(135deg, #63f7e9, #03dac5); color: #031214; border-color: transparent; font-weight: 800; }
.krr-queue-row { display: flex; align-items: center; gap: 0.5rem; padding: 0.55rem 0; border-bottom: 1px solid rgba(255, 255, 255, 0.06); }
.krr-queue-row:last-child { border-bottom: 0; }
.krr-queue-index { width: 1.65rem; height: 1.65rem; border-radius: 0.5rem; flex: 0 0 auto; display: grid; place-items: center; font-size: 0.68rem; font-weight: 800; color: var(--krr-accent); background: rgba(3, 218, 197, 0.1); }
.krr-queue-actions { display: flex; gap: 0.25rem; flex-wrap: wrap; justify-content: flex-end; flex: 0 0 auto; }
.krr-mini { min-height: 1.9rem; padding: 0 0.45rem; border-radius: 0.5rem; border: 1px solid var(--krr-line); background: rgba(255, 255, 255, 0.06); color: rgba(255, 255, 255, 0.85); font: inherit; font-size: 0.64rem; cursor: pointer; }
.krr-mini.danger { color: #ff9a9a; border-color: rgba(255, 123, 123, 0.28); }
.krr-nav {
  flex: 0 0 auto; display: grid; grid-template-columns: repeat(4, 1fr); gap: 0.25rem;
  margin: 0.35rem 0.75rem calc(0.55rem + env(safe-area-inset-bottom)); padding: 0.3rem;
  border-radius: 1.25rem; border: 1px solid rgba(255, 255, 255, 0.11); background: rgba(14, 21, 36, 0.9);
}
.krr-nav-item {
  min-height: 3rem; border: 0; background: transparent; color: var(--krr-muted); border-radius: 0.95rem;
  display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 0.1rem;
  font: inherit; font-size: 0.6rem; cursor: pointer;
}
.krr-nav-item span { font-size: 0.95rem; line-height: 1; }
.krr-nav-item b { font-weight: 650; font-size: 0.62rem; }
.krr-nav-item.on { color: #031214; background: linear-gradient(135deg, #63f7e9, #03dac5); }
.krr-toast {
  position: absolute; left: 50%; bottom: calc(4.7rem + env(safe-area-inset-bottom)); transform: translateX(-50%);
  max-width: 86%; padding: 0.55rem 0.9rem; border-radius: 999px; background: rgba(5, 9, 16, 0.95);
  border: 1px solid rgba(255, 255, 255, 0.15); color: #fff; font-size: 0.78rem; text-align: center; z-index: 5;
  box-shadow: 0 14px 34px -18px #000;
}
.krr-qr-scan {
  /* Chrome 66 不认 inset 简写，四边显式写全 */
  position: absolute; top: 0; right: 0; bottom: 0; left: 0; z-index: 8; display: grid; place-items: center;
  background: rgba(3, 6, 12, 0.82); padding: 1rem;
}
.krr-qr-scan-box {
  width: 100%; max-width: 22rem; box-sizing: border-box; padding: 1rem; border-radius: 1.1rem;
  border: 1px solid rgba(255, 255, 255, 0.14); background: #0b1220; display: flex; flex-direction: column; align-items: center; gap: 0.65rem;
}
.krr-qr-scan-title { font-size: 0.9rem; font-weight: 750; color: #fff; }
.krr-qr-scan-video { width: 100%; aspect-ratio: 1 / 1; object-fit: cover; border-radius: 0.8rem; background: #000; }
/*
 * 老内核没有 aspect-ratio：legacy-generated.css 会给它生成 padding-top 占位，
 * 但 <video> 没有子元素替换，height:0 会让扫码预览整个不可见。这里用
 * !important 把生成层的高特异性占位改回固定高度。
 */
html[data-legacy-css='1'] .krr-qr-scan-video {
  position: static !important;
  height: 15rem !important;
  padding-top: 0 !important;
}
.krr-qr-scan-hint { font-size: 0.7rem; line-height: 1.6; color: rgba(255, 255, 255, 0.6); text-align: center; }
.krr-open-app-card .krr-hint { margin: 0; }
</style>