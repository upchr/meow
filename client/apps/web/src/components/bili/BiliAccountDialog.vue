<script setup lang="ts">
/**
 * B 站账号与配置弹层（首页 `bili:` 源第一个胶囊「配置」打开）。
 *
 * 能力：
 *  - 哔哩哔哩手机客户端扫码登录（passport web qrcode generate/poll）
 *  - 手动粘贴 Cookie（含 SESSDATA）
 *  - 退出登录、刷新登录态
 *  - 画质偏好（auto / 1080P+ / 1080P / 720P / 480P / 360P）与评论排序偏好
 *
 * 沿用设置页/网盘登录弹层的 TV 约定：
 *  1. Teleport to body，避免被 sticky 顶栏盖住；
 *  2. data-tv-scope：TV 方向键收窄到弹层内；
 *  3. 首项 data-tv-first + 渲染后 __meowTvFocus；返回键接管 __meowTvConsumeBack。
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { proxyImage } from '@/api'
import SettingsAdvanced from '@/components/common/SettingsAdvanced.vue'
import {
  biliLogout,
  biliQrGenerate,
  biliQrPoll,
  biliSaveConfig,
  biliSaveCookie,
  fetchBiliAccount,
  type BiliConfig,
  type BiliAccountStatus,
} from '@/api/bili'
import { qrSvg } from '@/utils/qr'
import { detectCodecCaps } from '@/utils/codecCaps'
import { biliCodecSupported } from '@/utils/biliCodec'

const props = defineProps<{
  open: boolean
  site: string
}>()

const emit = defineEmits<{
  (e: 'close'): void
  (e: 'changed'): void
}>()

const status = ref<BiliAccountStatus | null>(null)
const statusLoading = ref(false)
const phase = ref<'idle' | 'loading' | 'ready' | 'expired' | 'error'>('idle')
const qrImage = ref('')
const qrTip = ref('')
const qrKey = ref('')
const secondsLeft = ref(180)
const error = ref('')
const notice = ref('')
const manualCookie = ref('')
const manualOpen = ref(false)
const busy = ref(false)
const savingConfig = ref(false)
const config = ref<BiliConfig>({ quality: 'auto', commentsSort: 1, codec: 'auto' })
const firstBtn = ref<HTMLElement>()

const QUALITIES: Array<{ v: string; n: string }> = [
  { v: 'auto', n: '自动' },
  { v: '127', n: '8K 超高清' },
  { v: '126', n: '杜比视界' },
  { v: '125', n: 'HDR 真彩' },
  { v: '120', n: '4K 超清' },
  { v: '116', n: '1080P 60帧' },
  { v: '112', n: '1080P+' },
  { v: '80', n: '1080P' },
  { v: '64', n: '720P' },
  { v: '32', n: '480P' },
  { v: '16', n: '360P' },
]

const CODECS: Array<{ v: string; n: string }> = [
  { v: 'auto', n: '自动 (AVC)' },
  { v: 'avc', n: 'H.264 / AVC' },
  { v: 'hevc', n: 'H.265 / HEVC' },
  { v: 'av1', n: 'AV1' },
]
const codecCaps = detectCodecCaps()
/** 按当前设备 MSE 实测能力过滤掉解不了的编码（探测不可用时保持全部） */
const codecOptions = computed(() => CODECS.filter((c) => biliCodecSupported(c.v, codecCaps)))
const codecUnsupportedName = computed(() => {
  const cur = String(config.value.codec || 'auto')
  if (biliCodecSupported(cur, codecCaps)) return ''
  return CODECS.find((c) => c.v === cur)?.n || cur
})

/** 常用画质直接露出；会员/高帧率/超高清等不常用档位收进「高级设置」 */
const COMMON_QUALITY_TABS = new Set(['auto', '80', '64', '32', '16'])
const COMMON_QUALITIES = QUALITIES.filter((q) => COMMON_QUALITY_TABS.has(q.v))
const EXTRA_QUALITIES = QUALITIES.filter((q) => !COMMON_QUALITY_TABS.has(q.v))
const extraQualityName = computed(() => {
  const q = EXTRA_QUALITIES.find((x) => String(config.value.quality) === x.v)
  return q ? q.n : ''
})
const advancedHint = computed(() => {
  const q = QUALITIES.find((x) => String(config.value.quality) === x.v)?.n || '自动'
  const c = CODECS.find((x) => String(config.value.codec || 'auto') === x.v)?.n || '自动 (AVC)'
  const s = Number(config.value.commentsSort) === 0 ? '最新' : '最热'
  return `${q} · ${c.split(' ')[0]} · 评论${s}`
})

const loggedIn = computed(() => !!status.value?.loggedIn)
const busyText = computed(() => (busy.value ? '处理中…' : ''))
const faceFailed = ref(false)

/** 兼容旧载荷返回的 vip_label 图形 JSON 字符串，账号卡片只展示可读会员名。 */
const vipText = computed(() => {
  const raw = status.value?.vip
  if (!raw) return ''
  const s = String(raw).trim()
  if (!s) return ''
  if (s.startsWith('{')) {
    try {
      const j = JSON.parse(s)
      const t = String(j && (j.text || j.name) || '').trim()
      if (t && !/^#[0-9a-f]{3,8}$/i.test(t)) return t.slice(0, 20)
      const theme = String(j && j.label_theme || '')
      if (/annual/i.test(theme)) return '年度大会员'
      return '大会员'
    } catch {
      if (/annual/i.test(s)) return '年度大会员'
      return '大会员'
    }
  }
  return s.length > 20 ? s.slice(0, 20) : s
})

let pollTimer: ReturnType<typeof setInterval> | null = null
let countdownTimer: ReturnType<typeof setInterval> | null = null
let closeTimer: ReturnType<typeof setTimeout> | null = null
let polling = false

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

function stopTimers(): void {
  if (pollTimer) clearInterval(pollTimer)
  if (countdownTimer) clearInterval(countdownTimer)
  if (closeTimer) clearTimeout(closeTimer)
  pollTimer = null
  countdownTimer = null
  closeTimer = null
  polling = false
}

function focusFirst(): void {
  void nextTick(() => {
    const el = firstBtn.value
    if (!el) return
    const w = window as unknown as {
      __meowTvNav?: unknown
      __meowTvFocus?: (t: Element, pin?: boolean) => boolean
    }
    if (typeof w.__meowTvNav === 'function' && typeof w.__meowTvFocus === 'function') {
      w.__meowTvFocus(el, true)
    } else {
      try { el.focus() } catch { /* ignore */ }
    }
  })
}

function startCountdown(): void {
  secondsLeft.value = 180
  countdownTimer = setInterval(() => {
    secondsLeft.value = Math.max(0, secondsLeft.value - 1)
    if (secondsLeft.value <= 0) {
      stopTimers()
      phase.value = 'expired'
      qrTip.value = '二维码已过期，请刷新'
    }
  }, 1000)
}

function startPoll(): void {
  if (pollTimer) clearInterval(pollTimer)
  pollTimer = setInterval(async () => {
    if (polling || !qrKey.value) return
    polling = true
    try {
      const r = await biliQrPoll(props.site, qrKey.value)
      if (r.state === 'success') {
        stopTimers()
        notice.value = '登录成功'
        await reloadStatus()
        emit('changed')
        focusFirst()
        closeTimer = setTimeout(() => close(), 800)
      } else if (r.state === 'scanned') {
        qrTip.value = r.msg || '已扫码，请在手机上确认登录'
      } else if (r.state === 'expired') {
        stopTimers()
        phase.value = 'expired'
        qrTip.value = r.msg || '二维码已过期'
      } else if (r.state === 'error') {
        qrTip.value = r.msg || '等待扫码'
      } else {
        qrTip.value = r.msg || '请用哔哩哔哩手机客户端扫码登录'
      }
    } catch {
      // 单次轮询失败不打断：偶发网络抖动不该让二维码立即作废
    } finally {
      polling = false
    }
  }, 1800)
}

async function startQr(): Promise<void> {
  stopTimers()
  phase.value = 'loading'
  error.value = ''
  qrImage.value = ''
  qrKey.value = ''
  qrTip.value = ''
  try {
    const r = await biliQrGenerate(props.site)
    qrKey.value = r.qrcode_key
    qrImage.value = qrSvg(r.url, 216)
    qrTip.value = r.tip || '请用哔哩哔哩手机客户端扫码登录'
    phase.value = 'ready'
    startCountdown()
    startPoll()
  } catch (e) {
    phase.value = 'error'
    error.value = errText(e)
  }
}

async function reloadStatus(): Promise<boolean> {
  statusLoading.value = true
  try {
    const st = await fetchBiliAccount(props.site)
    status.value = st
    faceFailed.value = false
    if (st.config) {
      config.value = {
        quality: st.config.quality ?? config.value.quality,
        commentsSort: st.config.commentsSort ?? config.value.commentsSort,
        codec: st.config.codec ?? config.value.codec ?? 'auto',
      }
    }
    return true
  } catch (e) {
    error.value = errText(e)
    return false
  } finally {
    statusLoading.value = false
  }
}

async function loadAll(): Promise<void> {
  stopTimers()
  error.value = ''
  notice.value = ''
  manualCookie.value = ''
  manualOpen.value = false
  phase.value = 'idle'
  qrImage.value = ''
  qrTip.value = ''
  qrKey.value = ''
  const ok = await reloadStatus()
  if (ok && !status.value?.loggedIn) await startQr()
  focusFirst()
}

async function refreshStatus(): Promise<void> {
  if (statusLoading.value) return
  error.value = ''
  notice.value = ''
  const ok = await reloadStatus()
  if (ok) {
    notice.value = loggedIn.value ? '登录态有效' : '当前未登录'
    if (!loggedIn.value && phase.value !== 'ready' && phase.value !== 'loading') await startQr()
  }
  focusFirst()
}

async function onManualLogin(): Promise<void> {
  const v = manualCookie.value.trim()
  if (!v) {
    error.value = '请粘贴包含 SESSDATA 的 B 站 Cookie'
    return
  }
  if (busy.value) return
  busy.value = true
  error.value = ''
  notice.value = ''
  try {
    const st = await biliSaveCookie(props.site, v)
    status.value = st
    faceFailed.value = false
    if (st.config) config.value = { ...config.value, ...st.config }
    stopTimers()
    manualCookie.value = ''
    manualOpen.value = false
    notice.value = '登录成功'
    emit('changed')
    focusFirst()
    closeTimer = setTimeout(() => close(), 800)
  } catch (e) {
    error.value = errText(e)
  } finally {
    busy.value = false
  }
}

async function onLogout(): Promise<void> {
  if (busy.value) return
  busy.value = true
  error.value = ''
  notice.value = ''
  try {
    const st = await biliLogout(props.site)
    status.value = st
    notice.value = '已退出登录'
    emit('changed')
    await startQr()
    focusFirst()
  } catch (e) {
    error.value = errText(e)
  } finally {
    busy.value = false
  }
}

async function saveQuality(v: string): Promise<void> {
  if (savingConfig.value) return
  savingConfig.value = true
  error.value = ''
  try {
    const r = await biliSaveConfig(props.site, { quality: v })
    config.value = { ...config.value, ...(r.config || { quality: v, commentsSort: config.value.commentsSort }) }
    notice.value = '画质配置已保存'
  } catch (e) {
    error.value = errText(e)
  } finally {
    savingConfig.value = false
  }
}

async function saveSort(v: number): Promise<void> {
  if (savingConfig.value) return
  savingConfig.value = true
  error.value = ''
  try {
    const r = await biliSaveConfig(props.site, { commentsSort: v })
    config.value = { ...config.value, ...(r.config || { quality: config.value.quality, commentsSort: v }) }
    notice.value = '评论排序已保存'
  } catch (e) {
    error.value = errText(e)
  } finally {
    savingConfig.value = false
  }
}

async function saveCodec(v: string): Promise<void> {
  if (savingConfig.value) return
  savingConfig.value = true
  error.value = ''
  try {
    const r = await biliSaveConfig(props.site, { codec: v })
    config.value = { ...config.value, ...(r.config || { codec: v }) }
    notice.value = '视频编码偏好已保存'
  } catch (e) {
    error.value = errText(e)
  } finally {
    savingConfig.value = false
  }
}

function close(): void {
  stopTimers()
  emit('close')
}

/* TV 返回键：只在本弹框打开期间接管，关闭后还原下层处理器。 */
let prevBackHandler: (() => boolean) | null = null
function takeOverBackKey(): void {
  const w = window as unknown as { __meowTvConsumeBack?: (() => boolean) | null }
  prevBackHandler = w.__meowTvConsumeBack || null
  w.__meowTvConsumeBack = () => {
    close()
    return true
  }
}
function releaseBackKey(): void {
  const w = window as unknown as { __meowTvConsumeBack?: (() => boolean) | null }
  w.__meowTvConsumeBack = prevBackHandler
  prevBackHandler = null
}
function onEsc(e: KeyboardEvent): void {
  if (props.open && e.key === 'Escape') close()
}

watch(
  () => props.open,
  async (v) => {
    if (!v) {
      stopTimers()
      releaseBackKey()
      return
    }
    takeOverBackKey()
    await loadAll()
  },
  { immediate: true },
)

onMounted(() => window.addEventListener('keydown', onEsc))
onBeforeUnmount(() => {
  window.removeEventListener('keydown', onEsc)
  releaseBackKey()
  stopTimers()
})
</script>

<template>
  <Teleport to="body">
    <div
      v-if="open"
      data-tv-scope
      class="fixed inset-0 z-[120] flex items-center justify-center bg-black/70 p-3 sm:p-6"
      @click.self="close"
    >
      <div
        class="glass-dialog flex max-h-[92vh] w-full max-w-3xl flex-col overflow-hidden rounded-xl border border-line-hover"
      >
        <div class="flex shrink-0 items-center gap-3 border-b border-line px-4 py-3">
          <div class="min-w-0 flex-1">
            <div class="flex items-center gap-2 text-sm font-medium text-ink">
              <span>B 站账号与配置</span>
              <span
                v-if="loggedIn"
                class="rounded-full bg-ok/15 px-2 py-0.5 text-[11px] font-normal text-ok"
              >已登录</span>
              <span
                v-else-if="status && !statusLoading"
                class="rounded-full bg-card px-2 py-0.5 text-[11px] font-normal text-ink-3"
              >未登录</span>
            </div>
            <div class="mt-0.5 text-[12px] text-ink-3">
              Cookie 仅保存在本机后端数据目录，不写日志、不上传；随时可退出登录
            </div>
          </div>
          <button
            ref="firstBtn"
            type="button"
            data-tv-first
            class="shrink-0 rounded-md border border-line bg-field px-3 py-1.5 text-xs text-ink-2 transition hover:bg-card-hover hover:text-ink"
            @click="close"
          >
            关闭
          </button>
        </div>

        <div class="min-h-0 flex-1 overflow-y-auto p-4 sm:p-5" data-tv-scroll>
          <!-- 登录态提示 -->
          <div
            v-if="error"
            class="mb-3 rounded-md border border-hot/35 bg-hot/10 px-3 py-2 text-xs leading-relaxed text-ink"
          >
            {{ error }}
          </div>
          <div
            v-if="notice"
            class="mb-3 rounded-md border border-ok/30 bg-ok/10 px-3 py-2 text-xs text-ink"
          >
            {{ notice }}
          </div>

          <div class="grid gap-4 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
            <!-- 左栏：账号 / 扫码 -->
            <section class="rounded-lg border border-line bg-field/40 p-3 sm:p-4">
              <template v-if="loggedIn">
                <div class="text-xs font-medium text-ink-2">当前账号</div>
                <div class="mt-3 flex items-center gap-3">
                  <img
                    v-if="status?.face && !faceFailed"
                    :src="proxyImage(status.face)"
                    alt=""
                    class="h-14 w-14 shrink-0 rounded-full bg-card object-cover"
                    referrerpolicy="no-referrer"
                    @error="faceFailed = true"
                  />
                  <div
                    v-else
                    class="grid h-14 w-14 shrink-0 place-items-center rounded-full bg-accent/20 text-lg font-medium text-accent"
                  >
                    {{ (status?.uname || 'B').slice(0, 1) }}
                  </div>
                  <div class="min-w-0 flex-1">
                    <div class="flex flex-wrap items-center gap-1.5">
                      <span class="truncate text-sm font-medium text-ink">{{ status?.uname || 'B 站用户' }}</span>
                      <span
                        v-if="vipText"
                        class="rounded bg-accent/15 px-1.5 py-0.5 text-[10px] text-accent"
                      >{{ vipText }}</span>
                    </div>
                    <div class="mt-1 text-[11px] text-ink-3">
                      UID {{ status?.mid || '-' }}
                      <template v-if="status?.level"> · LV{{ status.level }}</template>
                    </div>
                  </div>
                </div>
                <div class="mt-4 flex flex-wrap gap-2">
                  <button
                    type="button"
                    class="rounded-md border border-line bg-card px-3 py-1.5 text-xs text-ink transition hover:bg-card-hover disabled:opacity-50"
                    :disabled="statusLoading || busy"
                    @click="refreshStatus"
                  >
                    {{ statusLoading ? '刷新中…' : '刷新状态' }}
                  </button>
                  <button
                    type="button"
                    class="rounded-md border border-hot/40 bg-hot/10 px-3 py-1.5 text-xs text-hot transition hover:bg-hot/15 disabled:opacity-50"
                    :disabled="busy"
                    @click="onLogout"
                  >
                    {{ busy ? busyText : '退出登录' }}
                  </button>
                </div>
                <p class="mt-3 text-[11px] leading-relaxed text-ink-3">
                  登录后可按账号权限解锁更高画质（1080P+ / 1080P），并降低触发 B 站风控的概率。
                </p>
              </template>

              <template v-else>
                <div class="flex items-center justify-between gap-2">
                  <div class="text-xs font-medium text-ink-2">扫码登录</div>
                  <span v-if="phase === 'ready'" class="text-[11px] text-ink-3">
                    {{ secondsLeft }} 秒后过期
                  </span>
                </div>
                <div class="mt-3 flex flex-col items-center">
                  <div
                    v-if="phase === 'loading' || statusLoading"
                    class="flex h-[216px] w-[216px] items-center justify-center rounded-lg border border-line bg-field text-xs text-ink-3"
                  >
                    正在获取二维码…
                  </div>
                  <div
                    v-else-if="qrImage"
                    class="overflow-hidden rounded-lg border border-line bg-white p-1"
                    v-html="qrImage"
                  />
                  <div
                    v-else
                    class="flex h-[216px] w-[216px] flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-line bg-field p-3 text-center text-xs text-ink-3"
                  >
                    <span>二维码不可用</span>
                    <span v-if="phase === 'expired'">二维码已过期</span>
                  </div>
                  <div class="mt-2 min-h-[1.25rem] text-center text-[11px] leading-snug text-ink-2">
                    {{ qrTip || '请用哔哩哔哩手机客户端扫码登录' }}
                  </div>
                  <button
                    type="button"
                    class="mt-2 rounded-md border border-line bg-card px-3 py-1.5 text-xs text-ink transition hover:bg-card-hover disabled:opacity-50"
                    :disabled="phase === 'loading' || statusLoading"
                    @click="startQr"
                  >
                    {{ phase === 'expired' ? '刷新二维码' : '重新获取二维码' }}
                  </button>
                </div>

                <div class="mt-4 border-t border-line pt-3">
                  <button
                    type="button"
                    class="flex w-full items-center justify-between gap-2 rounded-md px-1 py-1 text-left text-xs text-ink-2 transition hover:text-ink"
                    @click="manualOpen = !manualOpen"
                  >
                    <span>手动填写 Cookie</span>
                    <span class="text-[11px] text-ink-3">{{ manualOpen ? '收起' : '展开' }}</span>
                  </button>
                  <div v-if="manualOpen" class="mt-2">
                    <textarea
                      v-model="manualCookie"
                      rows="3"
                      spellcheck="false"
                      autocomplete="off"
                      placeholder="粘贴含 SESSDATA 的 B 站 Cookie（如 SESSDATA=...; bili_jct=...）"
                      class="w-full resize-y rounded-md border border-line bg-field px-2.5 py-2 text-xs text-ink outline-none placeholder:text-ink-3 focus:border-accent"
                    />
                    <button
                      type="button"
                      class="mt-2 rounded-md bg-accent px-3 py-1.5 text-xs font-medium text-on-accent transition hover:bg-accent-dim disabled:opacity-50"
                      :disabled="busy"
                      @click="onManualLogin"
                    >
                      {{ busy ? busyText : '保存 Cookie 并登录' }}
                    </button>
                  </div>
                </div>
              </template>
            </section>

            <!-- 右栏：配置（常用画质直接露出，编码/评论排序/超高清档位收进高级设置） -->
            <section class="rounded-lg border border-line bg-field/40 p-3 sm:p-4">
              <div class="text-xs font-medium text-ink-2">播放画质偏好</div>
              <div class="mt-2 grid grid-cols-3 gap-1.5">
                <button
                  v-for="q in COMMON_QUALITIES"
                  :key="q.v"
                  type="button"
                  class="rounded-md border px-2 py-2 text-center text-xs transition disabled:opacity-50"
                  :class="
                    String(config.quality) === q.v
                      ? 'border-accent/50 bg-accent/15 font-medium text-accent'
                      : 'border-line bg-card text-ink-2 hover:border-accent/30 hover:bg-card-hover hover:text-ink'
                  "
                  :disabled="savingConfig"
                  @click="saveQuality(q.v)"
                >
                  {{ q.n }}
                </button>
              </div>
              <p v-if="extraQualityName" class="mt-2 text-[11px] leading-relaxed text-accent">
                当前已选高级画质：{{ extraQualityName }}（可在下方「高级设置 → 更多画质档位」调整）
              </p>
              <p class="mt-2 text-[11px] leading-relaxed text-ink-3">
                自动 = 1080P 起请求；实际清晰度受账号权限（游客最高 480P）、大会员与片源限制。
              </p>

              <SettingsAdvanced title="高级设置" :hint="advancedHint">
                <div class="text-xs font-medium text-ink-2">更多画质档位</div>
                <div class="mt-2 grid grid-cols-3 gap-1.5">
                  <button
                    v-for="q in EXTRA_QUALITIES"
                    :key="q.v"
                    type="button"
                    class="rounded-md border px-2 py-2 text-center text-xs transition disabled:opacity-50"
                    :class="
                      String(config.quality) === q.v
                        ? 'border-accent/50 bg-accent/15 font-medium text-accent'
                        : 'border-line bg-card text-ink-2 hover:border-accent/30 hover:bg-card-hover hover:text-ink'
                    "
                    :disabled="savingConfig"
                    @click="saveQuality(q.v)"
                  >
                    {{ q.n }}
                  </button>
                </div>
                <p class="mt-2 text-[11px] leading-relaxed text-ink-3">
                  8K / 杜比视界 / HDR / 4K / 高帧率 / 1080P+ 需要大会员、片源与播放设备共同支持。
                </p>

                <div class="mt-4 border-t border-line pt-3">
                  <div class="text-xs font-medium text-ink-2">视频编码偏好</div>
                  <div class="mt-2 grid grid-cols-2 gap-1.5">
                    <button
                      v-for="c in codecOptions"
                      :key="c.v"
                      type="button"
                      class="rounded-md border px-2 py-2 text-center text-xs transition disabled:opacity-50"
                      :class="
                        String(config.codec || 'auto') === c.v
                          ? 'border-accent/50 bg-accent/15 font-medium text-accent'
                          : 'border-line bg-card text-ink-2 hover:border-accent/30 hover:bg-card-hover hover:text-ink'
                      "
                      :disabled="savingConfig"
                      @click="saveCodec(c.v)"
                    >
                      {{ c.n }}
                    </button>
                  </div>
                  <p class="mt-2 text-[11px] leading-relaxed text-ink-3">
                    指定编码没有片源时自动回落到 AVC；HEVC/AV1 需要播放设备支持。
                  </p>
                  <p
                    v-if="codecUnsupportedName"
                    class="mt-1.5 text-[11px] leading-relaxed text-amber-400"
                  >
                    当前设备不支持 {{ codecUnsupportedName }} 解码，播放时会自动回落到兼容画质/AVC。
                  </p>
                </div>

                <div class="mt-4 border-t border-line pt-3">
                  <div class="text-xs font-medium text-ink-2">评论区默认排序</div>
                  <div class="mt-2 grid grid-cols-2 gap-1.5">
                    <button
                      type="button"
                      class="rounded-md border px-2 py-2 text-center text-xs transition disabled:opacity-50"
                      :class="
                        Number(config.commentsSort) === 1
                          ? 'border-accent/50 bg-accent/15 font-medium text-accent'
                          : 'border-line bg-card text-ink-2 hover:border-accent/30 hover:bg-card-hover hover:text-ink'
                      "
                      :disabled="savingConfig"
                      @click="saveSort(1)"
                    >
                      最热
                    </button>
                    <button
                      type="button"
                      class="rounded-md border px-2 py-2 text-center text-xs transition disabled:opacity-50"
                      :class="
                        Number(config.commentsSort) === 0
                          ? 'border-accent/50 bg-accent/15 font-medium text-accent'
                          : 'border-line bg-card text-ink-2 hover:border-accent/30 hover:bg-card-hover hover:text-ink'
                      "
                      :disabled="savingConfig"
                      @click="saveSort(0)"
                    >
                      最新
                    </button>
                  </div>
                </div>
              </SettingsAdvanced>

              <p v-if="savingConfig" class="mt-2 text-[11px] text-ink-3">正在保存配置…</p>
            </section>
          </div>
        </div>
      </div>
    </div>
  </Teleport>
</template>