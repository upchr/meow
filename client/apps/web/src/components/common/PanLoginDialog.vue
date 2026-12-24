<script setup lang="ts">
/**
 * 网盘登录弹层（PC / Web / iOS / TV）。
 *
 * 背景：肥猫 jar 的网盘登录界面是 Android AlertDialog（配置中心里那些
 * 「设置XX Cookie / 设置XX Token / 设置XX账号密码」），JVM 宿主弹不出来，
 * 电脑端播放网盘资源只会报「未登录XX」。这里按同一套凭据契约做前端入口：
 *
 *   夸克 / UC / 百度 / 123 / 115  后端扫码 + 后端轮询（不依赖浏览器回调）+ 粘贴兜底
 *   123  额外保留手机号 + 密码
 *   阿里/迅雷/光鸭/移动/天翼  粘贴 Token / Cookie
 *
 * 为什么所有扫码都走后端轮询：TV WebView 不能 window.open，NAS/Docker 也
 * 没有本机浏览器回调，OAuth 授权页在这两类端根本走不通；后端拿状态、前端
 * 只渲染二维码和显示轮询结果，PC/Web/TV/iOS 才能共用同一条链路。
 *
 * 三个照搬设置页弹层的约定（与 AboutDialog 相同，踩过的坑不再重复踩）：
 *  1. Teleport to body：否则被 sticky 顶栏盖住；
 *  2. data-tv-scope：TV 方向键收窄到弹层内；
 *  3. 首项 data-tv-first + 渲染后 __meowTvFocus：Vue 重渲染会抹掉焦点 class。
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import {
  cancelPanPaste,
  createPanQr,
  deletePanCookie,
  fetchPanStatus,
  loginPanPassword,
  pollPanPaste,
  pollPanQr,
  refreshPanToken,
  savePanCookie,
  startPanPaste,
  type PanKind,
  type PanSiteStatus,
} from '@/api/pan'
import { currentShell } from '@/compat/shell'
import { qrSvg } from '@/utils/qr'

const props = defineProps<{
  open: boolean
  /** 想直接打开的网盘 id（播放页从错误信息里解析出来的那个） */
  site?: string
  /** 播放页带过来的原始错误（「未登录夸克…」），显示在提示里 */
  reason?: string
}>()

const emit = defineEmits<{
  (e: 'close'): void
  (e: 'success'): void
}>()

const sites = ref<PanSiteStatus[]>([])
const activeId = ref('')
const method = ref<PanKind>('qr')
const phase = ref<'idle' | 'loading' | 'ready' | 'expired' | 'error'>('idle')
const qrHtml = ref('')
const qrImageSrc = ref('')
const qrImageKind = ref<'text' | 'image'>('text')
const tip = ref('')
const baseTip = ref('')
const expiredMsg = ref('')
const error = ref('')
const token = ref('')
const secondsLeft = ref(0)
const manualCookie = ref('')
const busy = ref(false)
const passport = ref('')
const password = ref('')
const pasteToken = ref('')
const pasteUrl = ref('')
const pasteQrHtml = ref('')
const pastePhase = ref<'idle' | 'loading' | 'ready' | 'expired' | 'unavailable'>('idle')
const pasteMsg = ref('')
const pasteSeconds = ref(0)
const logoutArm = ref(false)
const logoutBusy = ref(false)
const statusBusy = ref(false)
const refreshBusy = ref(false)
const refreshOk = ref('')
const firstBtn = ref<HTMLElement>()
const dialogEl = ref<HTMLElement>()

let logoutArmTimer: ReturnType<typeof setTimeout> | null = null

let pollTimer: ReturnType<typeof setInterval> | null = null
let countdownTimer: ReturnType<typeof setInterval> | null = null
let pastePollTimer: ReturnType<typeof setInterval> | null = null
let pasteCountdownTimer: ReturnType<typeof setInterval> | null = null
let polling = false
let pollEpoch = 0
let pastePolling = false
let pasteEpoch = 0

const active = computed(() => sites.value.find((s) => s.id === activeId.value) || null)
const methods = computed<PanKind[]>(() => {
  const a = active.value
  if (!a) return []
  if (a.methods && a.methods.length) return a.methods
  // 兼容没有 methods 的旧后端/旧单测：旧版 kind=qr 只有夸克，且一定带 Cookie 兜底
  if (a.kind === 'qr') return ['qr', 'cookie']
  return [a.kind]
})
const isQr = computed(() => method.value === 'qr')
const isPaste = computed(() => method.value === 'cookie' || method.value === 'token')
const canGoQr = computed(() => methods.value.includes('qr'))
const pastePlaceholder = computed(() => {
  const id = activeId.value
  if (id === 'ali') return '粘贴完整 token JSON（含 oauth.access_token 与 drive.drive_id）'
  if (id === 'cloud123') return '粘贴完整 token JSON'
  if (id === 'pan115') return 'UID=...; CID=...; SEID=...'
  if (id === 'uc') return '__puus=...'
  if (id === 'quark') return '__pus=...; __puus=...'
  if (id === 'cloud189') return 'COOKIE_LOGIN_USER=...; ...'
  if (id === 'mobile139') return '授权码 / Authorization（可带 Basic 前缀）'
  if (id === 'xunlei' || id === 'guangya') return '粘贴 Token 或 token JSON'
  if (method.value !== 'cookie') return '粘贴 Token 或 JSON'
  return 'BDUSS=...; STOKEN=...'
})

/** 登录态附加信息：保存时间 / 过期 / 失效 / 是否带刷新令牌。 */
function statusDetail(s: PanSiteStatus | null): string {
  if (!s || !s.loggedIn) return ''
  if (s.invalid) {
    return s.invalidReason ? `登录已失效：${s.invalidReason}` : '登录已失效，请重新登录'
  }
  if (s.expired) return '凭据已过期，请重新登录'
  const bits: string[] = []
  if (s.hasRefreshToken) bits.push('含刷新令牌')
  if (s.expiresAt && s.expiresAt > Date.now()) {
    const d = new Date(s.expiresAt)
    bits.push(`${d.getMonth() + 1}月${d.getDate()}日到期`)
  } else if (s.savedAt && s.savedAt > 0) {
    const d = new Date(s.savedAt)
    const days = Math.floor((Date.now() - s.savedAt) / 86400000)
    bits.push(days >= 1 ? `保存于 ${days} 天前` : `保存于 ${d.getHours().toString().padStart(2, '0')}:${d.getMinutes().toString().padStart(2, '0')}`)
  }
  return bits.join(' · ')
}

function resetLogoutArm(): void {
  logoutArm.value = false
  if (logoutArmTimer) clearTimeout(logoutArmTimer)
  logoutArmTimer = null
}

async function refreshActiveToken(): Promise<void> {
  const a = active.value
  if (!a || refreshBusy.value || !a.canRefresh) return
  refreshBusy.value = true
  refreshOk.value = ''
  error.value = ''
  try {
    const r = await refreshPanToken(a.id)
    await reloadStatus()
    refreshOk.value = r.msg || 'Token 已刷新'
    emit('success')
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    refreshBusy.value = false
  }
}

async function logoutActive(): Promise<void> {
  const a = active.value
  if (!a || logoutBusy.value) return
  if (!logoutArm.value) {
    logoutArm.value = true
    if (logoutArmTimer) clearTimeout(logoutArmTimer)
    logoutArmTimer = setTimeout(() => {
      logoutArm.value = false
      logoutArmTimer = null
    }, 3000)
    return
  }
  resetLogoutArm()
  logoutBusy.value = true
  error.value = ''
  try {
    await deletePanCookie(a.id)
    await reloadStatus()
    emit('success')
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    logoutBusy.value = false
  }
}

/** 网盘首字徽标：不依赖图片资源，TV/老内核也能稳定显示。 */
const PAN_BADGES: Record<string, string> = {
  quark: '夸',
  uc: 'UC',
  baidu: '百',
  ali: '阿',
  cloud123: '123',
  pan115: '115',
  mobile139: '139',
  xunlei: '迅',
  guangya: '光',
  cloud189: '天',
}
function panBadge(id: string): string {
  return PAN_BADGES[id] || id.slice(0, 1).toUpperCase()
}

function methodLabel(m: PanKind): string {
  if (m === 'qr') return '扫码登录'
  if (m === 'cookie') return '手动粘贴 Cookie'
  if (m === 'token') return '粘贴 Token / JSON'
  if (m === 'password') return '手机号 + 密码'
  return '不支持'
}

function stopTimers(): void {
  if (pollTimer) clearInterval(pollTimer)
  if (countdownTimer) clearInterval(countdownTimer)
  pollTimer = null
  countdownTimer = null
  polling = false
  pollEpoch += 1
}

function focusEl(el: Element | null): void {
  if (!el) return
  void nextTick(() => {
    const w = window as unknown as {
      __meowTvNav?: unknown
      __meowTvFocus?: (t: Element, pin?: boolean) => boolean
    }
    if (typeof w.__meowTvNav === 'function' && typeof w.__meowTvFocus === 'function') {
      w.__meowTvFocus(el, true)
    } else if (el instanceof HTMLElement) {
      el.focus()
    }
  })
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
      el.focus()
    }
  })
}

/**
 * 切盘/切方式时如果用户原来的焦点元素被 Vue 移除了（例如二维码下方的
 * 「手动粘贴 Cookie」入口），不要让 TV 焦点掉到 body，落回当前方式按钮。
 */
function keepFocusInDialog(): void {
  void nextTick(() => {
    const root = dialogEl.value
    if (!root) return
    const ae = document.activeElement
    if (ae && root.contains(ae)) return
    const target = root.querySelector<HTMLElement>('[data-method-active="true"]')
      || root.querySelector<HTMLElement>('button:not([disabled]), textarea, input')
    focusEl(target)
  })
}

function startCountdown(totalSeconds = 240): void {
  // 后端给的是秒；限制在 30s~10min，防止异常值让用户一直等
  secondsLeft.value = Math.max(30, Math.min(totalSeconds || 240, 600))
  countdownTimer = setInterval(() => {
    secondsLeft.value = Math.max(0, secondsLeft.value - 1)
    if (secondsLeft.value <= 0) {
      stopTimers()
      expiredMsg.value = '二维码已过期，请重新获取'
      phase.value = 'expired'
    }
  }, 1000)
}

function startPoll(site: string, qrToken: string): void {
  const myEpoch = pollEpoch
  pollTimer = setInterval(async () => {
    if (polling || myEpoch !== pollEpoch) return
    polling = true
    try {
      const r = await pollPanQr(site, qrToken)
      if (myEpoch !== pollEpoch) return
      if (r.state === 'success') {
        stopTimers()
        emit('success')
        emit('close')
      } else if (r.state === 'scanned') {
        tip.value = '已扫码，请在手机上确认登录'
      } else if (r.state === 'expired' || r.state === 'canceled') {
        stopTimers()
        expiredMsg.value = r.msg || (r.state === 'canceled' ? '已取消登录，请重新扫码' : '二维码已过期，请重新获取')
        phase.value = 'expired'
      }
    } catch {
      // 单次轮询失败不打断：偶发网络抖动不该让二维码立即作废
    } finally {
      if (myEpoch === pollEpoch) polling = false
    }
  }, 1500)
}

async function refreshQr(): Promise<void> {
  if (!isQr.value || !active.value) return
  stopTimers()
  phase.value = 'loading'
  error.value = ''
  expiredMsg.value = ''
  qrHtml.value = ''
  qrImageSrc.value = ''
  const site = activeId.value
  try {
    const r = await createPanQr(site, currentShell())
    // 用户可能在请求过程中切盘/切方式/关弹层，别把旧二维码写回界面
    if (method.value !== 'qr' || activeId.value !== site) return
    token.value = r.token
    const asImage = r.qrType === 'image' || /^data:image\//.test(r.qr)
    qrImageKind.value = asImage ? 'image' : 'text'
    if (asImage) {
      qrImageSrc.value = r.qr
    } else {
      qrHtml.value = qrSvg(r.qr, 240)
    }
    baseTip.value = r.tip || '用手机扫码登录'
    tip.value = baseTip.value
    phase.value = 'ready'
    startCountdown(r.expiresIn || 240)
    startPoll(site, r.token)
  } catch (e) {
    if (method.value !== 'qr' || activeId.value !== site) return
    phase.value = 'error'
    error.value = e instanceof Error ? e.message : String(e)
  }
}

/** 停掉手机粘贴页轮询/倒计时，并按需通知后端回收一次性会话。 */
function stopPaste(cancel = false): void {
  if (pastePollTimer) clearInterval(pastePollTimer)
  if (pasteCountdownTimer) clearInterval(pasteCountdownTimer)
  pastePollTimer = null
  pasteCountdownTimer = null
  pastePolling = false
  pasteEpoch += 1
  const site = activeId.value
  const tk = pasteToken.value
  pasteToken.value = ''
  pasteUrl.value = ''
  pasteQrHtml.value = ''
  pasteSeconds.value = 0
  if (cancel && tk && site) {
    void cancelPanPaste(site, tk).catch(() => {
      /* 关闭/切盘时回收失败不影响主流程，后端按 TTL 自动过期 */
    })
  }
}

function startPasteCountdown(totalSeconds = 240): void {
  pasteSeconds.value = Math.max(30, Math.min(totalSeconds || 240, 600))
  pasteCountdownTimer = setInterval(() => {
    pasteSeconds.value = Math.max(0, pasteSeconds.value - 1)
    if (pasteSeconds.value <= 0) {
      stopPaste(false)
      pastePhase.value = 'expired'
      pasteMsg.value = '粘贴页已过期，请重新获取'
    }
  }, 1000)
}

function startPastePoll(site: string, pasteTk: string): void {
  const myEpoch = pasteEpoch
  pastePollTimer = setInterval(async () => {
    if (pastePolling || myEpoch !== pasteEpoch) return
    pastePolling = true
    try {
      const r = await pollPanPaste(site, pasteTk)
      if (myEpoch !== pasteEpoch) return
      if (r.state === 'success') {
        stopPaste(false)
        emit('success')
        emit('close')
      } else if (r.state === 'expired') {
        stopPaste(false)
        pastePhase.value = 'expired'
        pasteMsg.value = r.msg || '粘贴页已过期，请重新获取'
      }
    } catch {
      // 单次轮询失败不打断：手机页面提交可能刚好在此时发生
    } finally {
      if (myEpoch === pasteEpoch) pastePolling = false
    }
  }, 2000)
}

async function refreshPaste(): Promise<void> {
  if (!isPaste.value || !active.value) return
  stopPaste(true)
  pastePhase.value = 'loading'
  pasteMsg.value = ''
  const site = activeId.value
  try {
    const r = await startPanPaste(site)
    if (!isPaste.value || activeId.value !== site) return
    if (!r.ok || !r.url) {
      pastePhase.value = 'unavailable'
      pasteMsg.value = (r as { msg?: string }).msg || '手机粘贴页暂不可用，请直接用下方输入框粘贴'
      return
    }
    pasteToken.value = r.token
    pasteUrl.value = r.url
    pasteQrHtml.value = qrSvg(r.url, 168)
    pastePhase.value = 'ready'
    startPasteCountdown(r.expiresIn || 240)
    startPastePoll(site, r.token)
  } catch (e) {
    if (!isPaste.value || activeId.value !== site) return
    pastePhase.value = 'unavailable'
    pasteMsg.value = (e instanceof Error ? e.message : String(e)) || '手机粘贴页启动失败，请直接用下方输入框粘贴'
  }
}

/** 切到另一个网盘：清掉上一个的二维码与输入，别串味。 */
async function selectSite(id: string): Promise<void> {
  stopTimers()
  stopPaste(true)
  resetLogoutArm()
  activeId.value = id
  refreshOk.value = ''
  manualCookie.value = ''
  passport.value = ''
  password.value = ''
  error.value = ''
  expiredMsg.value = ''
  qrHtml.value = ''
  qrImageSrc.value = ''
  tip.value = ''
  baseTip.value = ''
  pastePhase.value = 'idle'
  pasteMsg.value = ''
  phase.value = 'idle'
  method.value = methods.value[0] || 'qr'
  if (method.value === 'qr') await refreshQr()
  else if (isPaste.value) await refreshPaste()
  keepFocusInDialog()
}

async function switchMethod(m: PanKind): Promise<void> {
  if (m === method.value) return
  stopTimers()
  stopPaste(true)
  resetLogoutArm()
  method.value = m
  error.value = ''
  expiredMsg.value = ''
  qrHtml.value = ''
  qrImageSrc.value = ''
  pastePhase.value = 'idle'
  pasteMsg.value = ''
  phase.value = 'idle'
  if (m === 'qr') await refreshQr()
  else if (isPaste.value) await refreshPaste()
  keepFocusInDialog()
}

async function saveCredential(): Promise<void> {
  const v = manualCookie.value.trim()
  if (!v || busy.value || !active.value) return
  busy.value = true
  error.value = ''
  try {
    const r = await savePanCookie(active.value.id, v)
    if (r.ok) {
      stopPaste(true)
      await reloadStatus()
      emit('success')
      emit('close')
    }
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    busy.value = false
  }
}

async function savePassword(): Promise<void> {
  if (!active.value || busy.value) return
  if (!passport.value.trim() || !password.value) {
    error.value = '手机号和密码都要填'
    return
  }
  busy.value = true
  error.value = ''
  try {
    const r = await loginPanPassword(active.value.id, passport.value.trim(), password.value)
    if (r.ok) {
      await reloadStatus()
      emit('success')
      emit('close')
    }
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    busy.value = false
  }
}

async function reloadStatus(): Promise<void> {
  if (statusBusy.value) return
  statusBusy.value = true
  try {
    const r = await fetchPanStatus()
    sites.value = r.sites || []
  } catch {
    /* 状态刷新失败不影响本次登录结果 */
  } finally {
    statusBusy.value = false
  }
}

function close(): void {
  stopTimers()
  stopPaste(true)
  resetLogoutArm()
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
      stopPaste(true)
      releaseBackKey()
      return
    }
    takeOverBackKey()
    await reloadStatus()
    // 优先打开调用方指定的网盘；否则第一个支持登录的
    const want = props.site && sites.value.some((s) => s.id === props.site)
      ? props.site
      : (sites.value.find((s) => s.kind !== 'unsupported') || sites.value[0])?.id || 'quark'
    await selectSite(want)
    // 仅首次打开主动把焦点放进弹层（关闭按钮）；之后切盘/切方式保持用户当前焦点
    focusFirst()
  },
  // immediate：调用方有可能直接以 open=true 挂载（比如诊断页深链），
  // 少了它列表会一直是空的
  { immediate: true },
)

onMounted(() => window.addEventListener('keydown', onEsc))
onBeforeUnmount(() => {
  window.removeEventListener('keydown', onEsc)
  releaseBackKey()
  stopTimers()
  stopPaste(true)
  resetLogoutArm()
})
</script>

<template>
  <Teleport to="body">
    <div
      v-if="open"
      data-tv-scope
      class="fixed inset-0 z-[120] flex items-center justify-center bg-black/70 p-3 md:p-6"
      @click.self="close"
    >
      <div
        ref="dialogEl"
        class="glass-dialog flex max-h-full w-full max-w-2xl flex-col overflow-hidden rounded-xl border border-line-hover"
      >
        <div class="flex shrink-0 items-center gap-3 border-b border-line px-4 py-3">
          <div class="min-w-0 flex-1">
            <div class="text-sm font-medium text-ink">登录网盘</div>
            <div class="mt-0.5 text-[12px] text-ink-3">
              登录一次即可，凭据加密保存在后端本机，播放时自动带上
            </div>
          </div>
          <button
            ref="firstBtn"
            type="button"
            class="shrink-0 whitespace-nowrap rounded-md border border-line bg-field px-3 py-1.5 text-xs text-ink-2 transition hover:bg-card-hover hover:text-ink"
            @click="close"
          >
            关闭
          </button>
        </div>

        <div class="flex min-h-0 flex-1 flex-col md:flex-row">
          <!-- 左侧：网盘列表（卡片式；竖屏两列、横屏左侧竖排） -->
          <div class="shrink-0 border-b border-line p-2 md:w-52 md:border-b-0 md:border-r">
            <div class="mb-1.5 flex items-center gap-2 px-1">
              <span class="text-[11px] font-medium text-ink-2">选择网盘</span>
              <span class="text-[10px] text-ink-3">
                {{ sites.length }} 个 · {{ sites.filter((x) => x.loggedIn).length }} 个已登录
              </span>
            </div>
            <div
              v-if="sites.length"
              class="grid max-h-[38vh] grid-cols-2 gap-1 overflow-y-auto md:max-h-[78vh] md:grid-cols-1"
            >
              <button
                v-for="s in sites"
                :key="s.id"
                type="button"
                class="flex min-w-0 items-center gap-2 rounded-lg border px-2 py-2 text-left text-xs transition"
                :class="
                  s.id === activeId
                    ? 'border-accent/40 bg-accent/15 text-accent'
                    : 'border-line bg-field/30 text-ink-2 hover:border-accent/30 hover:bg-card-hover hover:text-ink'
                "
                @click="selectSite(s.id)"
              >
                <span
                  class="grid h-6 w-6 shrink-0 place-items-center rounded-md text-[10px] font-medium"
                  :class="s.id === activeId ? 'bg-accent/20 text-accent' : 'bg-card-hover text-ink-2'"
                >
                  {{ panBadge(s.id) }}
                </span>
                <span class="min-w-0 flex-1 truncate">{{ s.name }}</span>
                <span
                  class="shrink-0 text-[10px]"
                  :class="
                    s.loggedIn
                      ? s.invalid || s.expired
                        ? 'text-warn'
                        : s.id === activeId
                          ? 'text-accent'
                          : 'text-ok'
                      : 'text-ink-3'
                  "
                >
                  {{ s.loggedIn ? (s.invalid ? '已失效' : s.expired ? '已过期' : '已登录') : '未登录' }}
                </span>
              </button>
            </div>
            <p v-else class="px-1 py-2 text-[11px] text-ink-3">正在读取网盘列表…</p>
          </div>

          <!-- 右侧：当前网盘的登录方式 -->
          <div class="min-h-0 flex-1 overflow-y-auto px-3 py-3 md:px-4 md:py-4">
            <p v-if="reason" class="mb-3 rounded-md bg-warn/10 px-2.5 py-2 text-[11px] text-warn">
              {{ reason }}
            </p>

            <template v-if="active">
              <div class="mb-2 flex flex-wrap items-center gap-2">
                <span class="grid h-7 w-7 shrink-0 place-items-center rounded-md bg-accent/15 text-[11px] font-medium text-accent">
                  {{ panBadge(active.id) }}
                </span>
                <span class="text-sm font-medium text-ink">{{ active.name }}</span>
                <span
                  class="rounded-full px-2 py-0.5 text-[10px]"
                  :class="
                    active.loggedIn
                      ? active.invalid || active.expired
                        ? 'bg-warn/15 text-warn'
                        : 'bg-ok/15 text-ok'
                      : 'bg-field text-ink-3'
                  "
                >
                  {{ active.loggedIn ? (active.invalid ? '已失效' : active.expired ? '已过期' : '已登录') : '未登录' }}
                </span>
                <span v-if="statusDetail(active)" class="text-[10px] text-ink-3">{{ statusDetail(active) }}</span>
                <span class="flex-1" />
                <button
                  v-if="active.loggedIn && active.canRefresh"
                  type="button"
                  class="shrink-0 whitespace-nowrap rounded-md border border-accent/40 bg-accent/10 px-2.5 py-1 text-[11px] text-accent transition hover:bg-accent/20 disabled:opacity-40"
                  :disabled="refreshBusy"
                  @click="refreshActiveToken()"
                >
                  {{ refreshBusy ? '刷新中…' : '刷新令牌' }}
                </button>
                <button
                  type="button"
                  class="shrink-0 whitespace-nowrap rounded-md border border-line bg-field px-2.5 py-1 text-[11px] text-ink-2 transition hover:bg-card-hover hover:text-ink disabled:opacity-40"
                  :disabled="statusBusy"
                  @click="reloadStatus()"
                >
                  {{ statusBusy ? '刷新中…' : '刷新状态' }}
                </button>
                <button
                  v-if="active.loggedIn"
                  type="button"
                  class="shrink-0 whitespace-nowrap rounded-md border border-line bg-field px-2.5 py-1 text-[11px] text-ink-2 transition hover:bg-card-hover hover:text-ink disabled:opacity-40"
                  :disabled="logoutBusy"
                  @click="logoutActive()"
                >
                  {{ logoutBusy ? '退出中…' : logoutArm ? '再点一次确认退出' : '退出登录' }}
                </button>
              </div>
              <p class="mb-3 text-[11px] leading-relaxed text-ink-3">{{ active.hint }}</p>
              <p
                v-if="active.canRefresh"
                class="mb-3 text-[11px] leading-relaxed text-ink-4"
              >
                含刷新令牌：片库访问时在 Token 临期/失效后会自动刷新并写回凭据，也可点「刷新令牌」立即换取新 Token；退出登录只清除本机凭据，彻底撤销授权请到对应网盘 APP/网页的授权管理。
              </p>
              <p
                v-else-if="active.hasRefreshToken"
                class="mb-3 text-[11px] leading-relaxed text-ink-4"
              >
                检测到刷新令牌，但缺少 client 凭据，无法自动刷新；退出登录只清除本机凭据，彻底撤销授权请到对应网盘 APP/网页的授权管理。
              </p>
              <p
                v-if="active.loggedIn && active.invalid"
                class="mb-3 rounded-md bg-warn/10 px-2.5 py-2 text-[11px] leading-relaxed text-warn"
              >
                登录已失效{{ active.invalidReason ? `（${active.invalidReason}）` : '' }}，请重新登录{{
                  active.canRefresh ? '；也可先点上方「刷新令牌」重试' : ''
                }}。如果重新登录后仍不识别，先点「退出登录」清除本机旧凭据再登录。
              </p>
              <p
                v-else-if="active.loggedIn && active.expired"
                class="mb-3 rounded-md bg-warn/10 px-2.5 py-2 text-[11px] leading-relaxed text-warn"
              >
                登录凭据已过期{{ active.canRefresh ? '，可点上方「刷新令牌」续期' : '，请重新登录' }}；如果网盘仍不识别，先点「退出登录」清除本机旧凭据再登录。
              </p>
              <p v-if="refreshOk" class="mb-3 text-[11px] leading-relaxed text-ok">{{ refreshOk }}</p>
              <p v-if="error" class="mb-3 text-[11px] leading-relaxed text-warn">{{ error }}</p>

              <!-- 登录方式切换（例如 123：扫码 / 密码 / Token JSON；夸克：扫码 / Cookie） -->
              <div v-if="methods.length > 1" class="mb-3 flex flex-wrap gap-1.5">
                <button
                  v-for="m in methods"
                  :key="m"
                  type="button"
                  data-method-tab
                  :data-method-active="m === method ? 'true' : 'false'"
                  class="shrink-0 whitespace-nowrap rounded-md border px-2.5 py-1 text-[11px] transition"
                  :class="
                    m === method
                      ? 'border-accent/40 bg-accent/15 text-accent'
                      : 'border-line bg-field/40 text-ink-2 hover:bg-card-hover hover:text-ink'
                  "
                  @click="switchMethod(m)"
                >
                  {{ methodLabel(m) }}
                </button>
              </div>

              <!-- 扫码 -->
              <div v-if="isQr" class="flex flex-col items-center">
                <div
                  v-if="phase === 'ready'"
                  class="flex h-[240px] w-[240px] items-center justify-center overflow-hidden rounded-2xl bg-white p-2"
                >
                  <img
                    v-if="qrImageKind === 'image'"
                    :src="qrImageSrc"
                    alt="登录二维码"
                    class="block h-full w-full object-contain"
                  />
                  <div v-else class="h-full w-full [&>svg]:block [&>svg]:h-full [&>svg]:w-full" v-html="qrHtml"></div>
                </div>
                <div
                  v-else-if="phase === 'loading'"
                  class="flex h-[240px] w-[240px] flex-col items-center justify-center gap-2 rounded-lg border border-line bg-field/40 text-xs text-ink-3"
                >
                  <span class="inline-block h-5 w-5 animate-spin rounded-full border-2 border-line border-t-accent"></span>
                  正在申请二维码…
                </div>
                <div
                  v-else
                  class="flex h-[240px] w-[240px] flex-col items-center justify-center gap-2 rounded-lg border border-line bg-field/40 px-4 text-center text-xs text-ink-3"
                >
                  <span>{{ phase === 'expired' ? (expiredMsg || '二维码已过期') : '二维码申请失败' }}</span>
                  <span v-if="error" class="text-[11px] text-ink-4">{{ error }}</span>
                </div>

                <p v-if="phase === 'ready'" class="mt-3 text-center text-xs text-ink-2">{{ tip }}</p>
                <p v-if="phase === 'ready'" class="mt-1 max-w-[260px] px-2 text-center text-[11px] leading-relaxed text-ink-4">
                  剩余 {{ Math.floor(secondsLeft / 60) }}:{{ String(secondsLeft % 60).padStart(2, '0') }}；扫码后还需在手机上点确认，确认成功会自动完成
                </p>
                <button
                  type="button"
                  class="mt-3 shrink-0 whitespace-nowrap rounded-md border border-line bg-field px-3 py-1.5 text-xs text-ink-2 transition hover:bg-card-hover disabled:opacity-40"
                  :disabled="phase === 'loading'"
                  @click="refreshQr()"
                >
                  {{ phase === 'expired' ? '刷新二维码' : '重新获取' }}
                </button>
                <button
                  v-if="methods.includes('cookie')"
                  type="button"
                  class="mt-2 text-[11px] text-ink-3 underline decoration-dotted transition hover:text-ink"
                  @click="switchMethod('cookie')"
                >
                  扫码不方便？手动粘贴 Cookie
                </button>
              </div>

              <!-- 账号密码（123） -->
              <div v-else-if="method === 'password'" class="space-y-2">
                <input
                  v-model="passport"
                  type="tel"
                  inputmode="numeric"
                  placeholder="123 云盘手机号"
                  class="w-full rounded-md border border-line bg-field px-2.5 py-2 text-xs text-ink outline-none transition focus:border-accent"
                />
                <input
                  v-model="password"
                  type="password"
                  placeholder="密码"
                  class="w-full rounded-md border border-line bg-field px-2.5 py-2 text-xs text-ink outline-none transition focus:border-accent"
                  @keyup.enter="savePassword()"
                />
                <div class="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    class="shrink-0 whitespace-nowrap rounded-md bg-accent px-3 py-1.5 text-xs font-medium text-on-accent transition hover:bg-accent-dim disabled:opacity-40"
                    :disabled="busy || !passport.trim() || !password"
                    @click="savePassword()"
                  >
                    {{ busy ? '登录中…' : '登录' }}
                  </button>
                  <span class="min-w-0 text-[11px] leading-relaxed text-ink-4">密码只发给 123 换 token，结果写进本机的登录文件（与 Android 端同格式）</span>
                </div>
                <p v-if="error" class="text-[11px] text-warn">{{ error }}</p>
              </div>

              <!-- 不支持 -->
              <div
                v-else-if="method === 'unsupported'"
                class="rounded-md border border-line bg-field/40 px-3 py-2 text-[11px] text-ink-3"
              >
                这个网盘本端登录做不了（要图形验证码）。在 Android/TV 端登录过一次后，把数据目录里对应的凭据文件拷到这台机器同样的位置即可复用。
              </div>

              <!-- 粘贴 Cookie / Token -->
              <div v-else-if="isPaste" class="space-y-2">
                <!-- 手机扫码粘贴页：TV/遥控器不方便输入时，用手机扫码粘贴后自动完成 -->
                <div class="rounded-xl border border-line bg-field/30 p-2.5">
                  <div class="flex flex-col items-center gap-3 sm:flex-row sm:items-start">
                    <div class="shrink-0">
                      <div
                        v-if="pastePhase === 'ready'"
                        class="flex h-[168px] w-[168px] items-center justify-center overflow-hidden rounded-2xl bg-white p-2"
                      >
                        <div class="h-full w-full [&>svg]:block [&>svg]:h-full [&>svg]:w-full" v-html="pasteQrHtml"></div>
                      </div>
                      <div
                        v-else-if="pastePhase === 'loading'"
                        class="flex h-[168px] w-[168px] flex-col items-center justify-center gap-2 rounded-2xl border border-line bg-field/40 px-3 text-center text-[11px] text-ink-3"
                      >
                        <span class="inline-block h-4 w-4 animate-spin rounded-full border-2 border-line border-t-accent"></span>
                        正在生成二维码…
                      </div>
                      <div
                        v-else
                        class="flex h-[168px] w-[168px] flex-col items-center justify-center gap-1 rounded-2xl border border-line bg-field/40 px-3 text-center text-[11px] text-ink-3"
                      >
                        <span>{{
                          pastePhase === 'expired'
                            ? '粘贴页已过期'
                            : pastePhase === 'idle'
                              ? '准备手机粘贴页…'
                              : '手机粘贴页不可用'
                        }}</span>
                      </div>
                    </div>
                    <div class="min-w-0 flex-1 text-center sm:text-left">
                      <div class="text-xs font-medium text-ink">手机扫码粘贴</div>
                      <p class="mt-1 text-[11px] leading-relaxed text-ink-3">
                        手机连同一个 Wi-Fi，扫码打开页面粘贴后，这里会自动完成登录；不用在电视上输入。
                      </p>
                      <template v-if="pastePhase === 'ready'">
                        <p class="mt-1.5 break-all text-[10px] leading-relaxed text-ink-4">{{ pasteUrl }}</p>
                        <p class="mt-1 text-[10px] text-ink-4">
                          剩余 {{ Math.floor(pasteSeconds / 60) }}:{{ String(pasteSeconds % 60).padStart(2, '0') }}
                        </p>
                        <button
                          type="button"
                          class="mt-2 shrink-0 whitespace-nowrap rounded-md border border-line bg-field px-3 py-1.5 text-xs text-ink-2 transition hover:bg-card-hover"
                          @click="refreshPaste()"
                        >
                          刷新粘贴页
                        </button>
                      </template>
                      <template v-else>
                        <p
                          v-if="pasteMsg"
                          class="mt-1.5 text-[11px] leading-relaxed"
                          :class="pastePhase === 'unavailable' ? 'text-warn' : 'text-ink-3'"
                        >
                          {{ pasteMsg }}
                        </p>
                        <button
                          type="button"
                          class="mt-2 shrink-0 whitespace-nowrap rounded-md border border-line bg-field px-3 py-1.5 text-xs text-ink-2 transition hover:bg-card-hover disabled:opacity-40"
                          :disabled="pastePhase === 'loading'"
                          @click="refreshPaste()"
                        >
                          {{ pastePhase === 'loading' ? '生成中…' : '重新生成二维码' }}
                        </button>
                      </template>
                    </div>
                  </div>
                </div>
                <p class="text-[11px] text-ink-4">也可以在电脑上复制后直接粘贴到下面：</p>
                <textarea
                  v-model="manualCookie"
                  rows="4"
                  spellcheck="false"
                  :placeholder="pastePlaceholder"
                  class="w-full resize-y rounded-md border border-line bg-field px-2.5 py-2 font-mono text-[11px] text-ink outline-none transition focus:border-accent"
                ></textarea>
                <div class="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    class="shrink-0 whitespace-nowrap rounded-md bg-accent px-3 py-1.5 text-xs font-medium text-on-accent transition hover:bg-accent-dim disabled:opacity-40"
                    :disabled="busy || !manualCookie.trim()"
                    @click="saveCredential()"
                  >
                    {{ busy ? '保存中…' : '保存' }}
                  </button>
                  <button
                    v-if="canGoQr"
                    type="button"
                    class="shrink-0 whitespace-nowrap rounded-md border border-line bg-field px-3 py-1.5 text-xs text-ink-2 transition hover:bg-card-hover"
                    @click="switchMethod('qr')"
                  >
                    回到扫码
                  </button>
                </div>
                <p v-if="error" class="text-[11px] text-warn">{{ error }}</p>
              </div>
            </template>
          </div>
        </div>
      </div>
    </div>
  </Teleport>
</template>
