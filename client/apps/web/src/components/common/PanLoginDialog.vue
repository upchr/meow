<script setup lang="ts">
/**
 * 网盘登录弹层（PC / Web / iOS / TV）。
 *
 * 背景：肥猫 jar 的网盘登录界面是 Android AlertDialog（配置中心里那些
 * 「设置XX Cookie / 设置XX Token / 设置XX账号密码」），JVM 宿主弹不出来，
 * 电脑端播放网盘资源只会报「未登录XX」。这里按同一套凭据契约做前端入口：
 *
 *   夸克 / UC / 百度 / 123 / 115  后端扫码 + 后端轮询（不依赖浏览器回调）+ 粘贴兜底
 *   123 / 天翼 / 移动 139 / 迅雷  账号密码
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
  sendPanSms,
  startPanPaste,
  verifyPanSms,
  type PanKind,
  type PanSiteStatus,
  type PanVerifyReview,
} from '@/api/pan'
import { currentShell } from '@/compat/shell'
import { openLiveWebPage } from '@/api/nativeBridge'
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

type LoginMethod = PanKind | 'openlist'

const sites = ref<PanSiteStatus[]>([])
const activeId = ref('')
const method = ref<LoginMethod>('qr')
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
const smsPhone = ref('')
const smsClientId = ref('')
const smsCode = ref('')
const smsSent = ref(false)
const smsHint = ref('')
const smsBusy = ref(false)
const needSms = ref(false)
const needSmsHint = ref('')
const needVerify = ref(false)
const verifyReview = ref<PanVerifyReview | null>(null)
const verifyPage = ref('')
const creditKey = ref('')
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
const verifyJson = computed(() => (verifyReview.value ? JSON.stringify(verifyReview.value, null, 2) : ''))
const OPENLIST_TOKEN_PROVIDERS = new Set(['ali', 'cloud123', 'baidu', 'pan115', 'quark'])
/** 这几家后端 methods 里的 token 只消费 OpenList JSON；阿里 / 123 另有网页 Token。 */
const OPENLIST_ONLY_PROVIDERS = new Set(['baidu', 'pan115', 'quark'])
const methods = computed<LoginMethod[]>(() => {
  const a = active.value
  if (!a) return []
  let base: PanKind[]
  if (a.methods && a.methods.length) base = a.methods
  // 兼容没有 methods 的旧后端/旧单测：旧版 kind=qr 只有夸克，且一定带 Cookie 兜底
  else if (a.kind === 'qr') base = ['qr', 'cookie']
  else base = [a.kind]
  const out: LoginMethod[] = []
  for (const m of base) {
    if (m === 'token' && OPENLIST_TOKEN_PROVIDERS.has(a.id)) {
      if (!OPENLIST_ONLY_PROVIDERS.has(a.id)) out.push('token')
      out.push('openlist')
    } else {
      out.push(m)
    }
  }
  return out
})
const isQr = computed(() => method.value === 'qr')
const isPaste = computed(() => method.value === 'cookie' || method.value === 'token' || method.value === 'openlist')
const canGoQr = computed(() => methods.value.includes('qr'))
const showOpenListToken = computed(() => method.value === 'openlist')
const passportPlaceholder = computed(() => {
  if (activeId.value === 'cloud123') return '123 云盘手机号'
  if (activeId.value === 'cloud189') return '天翼账号（手机号 / 邮箱）'
  if (activeId.value === 'mobile139') return '移动云盘账号（手机号 / 邮箱）'
  if (activeId.value === 'xunlei') return '迅雷账号（手机号 / 邮箱 / 用户名）'
  return '账号 / 手机号'
})
const pastePlaceholder = computed(() => {
  const id = activeId.value
  if (method.value === 'openlist') return '{"access_token":"...","refresh_token":"..."}'
  if (method.value === 'cookie') {
    if (id === 'uc' || id === 'quark') return '__pus=xxxxxx; __puus=xxxxxx'
    if (id === 'baidu') return 'BDUSS=xxxxxx; STOKEN=xxxxxx; ...'
    if (id === 'pan115') return 'UID=xxxxxx; CID=xxxxxx; SEID=xxxxxx'
    if (id === 'cloud189') return 'COOKIE_LOGIN_USER=xxxxxx; ...'
    if (id === 'bili') return 'SESSDATA=xxxxxx; ...'
    return '整段 Cookie'
  }
  if (method.value === 'token') {
    if (id === 'mobile139') return 'Authorization: Basic cGM6xxxxxx'
    if (id === 'ali' || id === 'cloud123' || id === 'xunlei' || id === 'guangya') {
      return 'Authorization: Bearer eyJhbGciOi...'
    }
    return '粘贴 Token'
  }
  return '整段 Cookie'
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
    const p = (n: number) => String(n).padStart(2, '0')
    const hm = `${p(d.getHours())}:${p(d.getMinutes())}`
    const today = new Date()
    const sameDay = d.getFullYear() === today.getFullYear() && d.getMonth() === today.getMonth() && d.getDate() === today.getDate()
    bits.push(sameDay ? `今天 ${hm} 到期` : `${d.getMonth() + 1}月${d.getDate()}日 ${hm} 到期`)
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

function methodLabel(m: LoginMethod): string {
  if (m === 'qr') return '扫码登录'
  if (m === 'cookie') return '粘贴 Cookie'
  if (m === 'token') return '粘贴 Token'
  if (m === 'openlist') return 'OpenList Token'
  if (m === 'password') return '账号密码'
  if (m === 'sms') return '短信验证码'
  return '不支持'
}

const OPENLIST_TOKEN_URL = 'https://api.oplist.org/'
const PAN_GUIDE_URL = 'https://upchr.github.io/meow/guide/library#手动粘贴凭据怎么获取'

async function openExternalDoc(url: string, title: string): Promise<void> {
  error.value = ''
  try {
    const mode = await openLiveWebPage(url, title, '返回')
    if (mode !== 'browser') return
  } catch {
    /* 桌面端桥接失败时退回浏览器打开 */
  }
  const w = window.open(url, '_blank', 'noopener')
  if (!w) error.value = `浏览器没有打开，请手动访问 ${url}`
}

function openOpenListToken(): void {
  void openExternalDoc(OPENLIST_TOKEN_URL, 'OpenList Token')
}

function openPanPasteGuide(): void {
  void openExternalDoc(PAN_GUIDE_URL, '网盘登录说明')
}

function openVerifyPage(): void {
  const url = verifyPage.value || 'https://i.xunlei.com/xlcaptcha/android.html'
  void openExternalDoc(url, '迅雷人机验证')
}

async function copyVerifyJson(): Promise<void> {
  if (!verifyJson.value) return
  try {
    await navigator.clipboard.writeText(verifyJson.value)
    error.value = ''
  } catch {
    error.value = '复制失败，请手动选中上方验证数据复制'
  }
}

function resetVerify(): void {
  needVerify.value = false
  verifyReview.value = null
  verifyPage.value = ''
  creditKey.value = ''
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
 * 「粘贴 Cookie」入口），不要让 TV 焦点掉到 body，落回当前方式按钮。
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
  smsPhone.value = ''
  smsClientId.value = ''
  smsCode.value = ''
  smsSent.value = false
  smsHint.value = ''
  needSms.value = false
  needSmsHint.value = ''
  resetVerify()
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

async function switchMethod(m: LoginMethod): Promise<void> {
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
  smsCode.value = ''
  smsSent.value = false
  smsHint.value = ''
  needSms.value = false
  needSmsHint.value = ''
  resetVerify()
  if (m === 'qr') await refreshQr()
  else if (isPaste.value) await refreshPaste()
  keepFocusInDialog()
}

async function saveCredential(): Promise<void> {
  const v = manualCookie.value.trim()
  if (!v || busy.value || !active.value) return
  if (method.value === 'openlist') {
    try {
      const o = JSON.parse(v) as Record<string, unknown>
      if (!o || typeof o !== 'object' || !(o.refresh_token || o.refreshToken)) throw new Error('missing refresh_token')
    } catch {
      error.value = 'OpenList Token 需要粘贴完整 JSON（含 refresh_token）'
      return
    }
  }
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
    error.value = '账号和密码都要填'
    return
  }
  if (needSms.value && !smsCode.value.trim()) {
    error.value = '请填写短信验证码'
    return
  }
  if (needVerify.value && !creditKey.value.trim()) {
    error.value = '请先完成人机验证，并填写验证页面给出的 creditkey'
    return
  }
  busy.value = true
  error.value = ''
  try {
    const r = await loginPanPassword(
      active.value.id,
      passport.value.trim(),
      password.value,
      needSms.value ? smsCode.value.trim() : '',
      needVerify.value ? creditKey.value.trim() : '',
    )
    if (r.ok) {
      resetVerify()
      await reloadStatus()
      emit('success')
      emit('close')
    } else if (r.needSms) {
      needSms.value = true
      needSmsHint.value = r.msg || '已发送短信验证码，请填写验证码后继续登录'
    } else if (r.needVerify) {
      needVerify.value = true
      verifyReview.value = r.review || null
      verifyPage.value = r.verifyPage || 'https://i.xunlei.com/xlcaptcha/android.html'
      creditKey.value = ''
      error.value = ''
    } else {
      error.value = r.msg || '登录失败'
    }
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    busy.value = false
  }
}

// 改了账号或密码，上一次人机验证的 deviceid/creditkey 就作废了，避免拿旧验证重登。
watch([passport, password], () => {
  if (needVerify.value) resetVerify()
})

async function sendSmsCode(): Promise<void> {
  if (!active.value || smsBusy.value) return
  if (!smsPhone.value.trim() || !smsClientId.value.trim()) {
    error.value = '光鸭手机号和 API client_id 都要填'
    return
  }
  smsBusy.value = true
  error.value = ''
  smsHint.value = ''
  try {
    const r = await sendPanSms(active.value.id, smsPhone.value.trim(), smsClientId.value.trim())
    smsSent.value = true
    smsHint.value = r.msg || '验证码已发送'
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    smsBusy.value = false
  }
}

async function verifySmsLogin(): Promise<void> {
  if (!active.value || busy.value) return
  if (!smsPhone.value.trim() || !smsClientId.value.trim() || !smsCode.value.trim()) {
    error.value = '手机号、client_id 和短信验证码都要填'
    return
  }
  busy.value = true
  error.value = ''
  try {
    const r = await verifyPanSms(active.value.id, smsPhone.value.trim(), smsClientId.value.trim(), smsCode.value.trim())
    if (r.ok) {
      await reloadStatus()
      emit('success')
      emit('close')
    } else {
      error.value = r.msg || '短信登录失败'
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
          <!--
            data-tv-col：TV 方向键把左右两侧各当一列。
            →/← 走 tv-nav 的跨列兜底进入另一侧（同搜索页源列表/结果卡片），
            不要求左右行高对齐；↑/↓ 只在当前列内走，避免右侧翻登录方式时跳到左侧网盘列表。
          -->
          <div
            data-tv-col="left"
            class="shrink-0 border-b border-line p-2 md:w-52 md:border-b-0 md:border-r"
          >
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
          <div
            data-tv-col="right"
            class="min-h-0 flex-1 overflow-y-auto px-3 py-3 md:px-4 md:py-4"
          >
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
                  title="到期前自动刷新，也可手动刷新"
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
                  扫码不方便？粘贴 Cookie
                </button>
              </div>

              <!-- 账号密码（123 / 天翼 / 移动 139 / 迅雷） -->
              <div v-else-if="method === 'password'" class="space-y-2">
                <input
                  v-model="passport"
                  :type="activeId === 'cloud123' ? 'tel' : 'text'"
                  :inputmode="activeId === 'cloud123' ? 'numeric' : 'text'"
                  :placeholder="passportPlaceholder"
                  class="w-full rounded-md border border-line bg-field px-2.5 py-2 text-xs text-ink outline-none transition focus:border-accent"
                />
                <input
                  v-model="password"
                  type="password"
                  placeholder="密码"
                  class="w-full rounded-md border border-line bg-field px-2.5 py-2 text-xs text-ink outline-none transition focus:border-accent"
                  @keyup.enter="savePassword()"
                />
                <div v-if="needSms" class="space-y-1.5">
                  <p v-if="needSmsHint" class="text-[11px] leading-relaxed text-warn">{{ needSmsHint }}</p>
                  <input
                    v-model="smsCode"
                    type="text"
                    inputmode="numeric"
                    placeholder="短信验证码"
                    class="w-full rounded-md border border-line bg-field px-2.5 py-2 text-xs text-ink outline-none transition focus:border-accent"
                    @keyup.enter="savePassword()"
                  />
                </div>
                <div v-if="needVerify" class="space-y-2 rounded-md border border-line bg-field/40 p-2">
                  <p class="text-[11px] leading-relaxed text-warn">
                    本次登录需要人机验证：点「打开验证页面」，在控制台执行 reviewCb(验证数据) 并完成图片/短信验证；把页面输出（或初始数据）里的 creditkey 填到下面再登录。
                  </p>
                  <pre class="max-h-36 overflow-auto whitespace-pre-wrap break-all rounded border border-line bg-field p-2 font-mono text-[10px] leading-relaxed text-ink-2">{{ verifyJson || '（后端未返回验证数据，请重新点登录）' }}</pre>
                  <div class="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      class="shrink-0 whitespace-nowrap rounded-md border border-line bg-field px-3 py-1.5 text-xs text-ink-2 transition hover:bg-card-hover"
                      @click="openVerifyPage()"
                    >
                      打开验证页面
                    </button>
                    <button
                      type="button"
                      class="shrink-0 whitespace-nowrap rounded-md border border-line bg-field px-3 py-1.5 text-xs text-ink-2 transition hover:bg-card-hover"
                      :disabled="!verifyJson"
                      @click="copyVerifyJson()"
                    >
                      复制验证数据
                    </button>
                  </div>
                  <input
                    v-model="creditKey"
                    type="text"
                    placeholder="验证完成后回填 creditkey"
                    class="w-full rounded-md border border-line bg-field px-2.5 py-2 text-xs text-ink outline-none transition focus:border-accent"
                    @keyup.enter="savePassword()"
                  />
                </div>
                <div class="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    class="shrink-0 whitespace-nowrap rounded-md bg-accent px-3 py-1.5 text-xs font-medium text-on-accent transition hover:bg-accent-dim disabled:opacity-40"
                    :disabled="busy || !passport.trim() || !password || (needVerify && !creditKey.trim())"
                    @click="savePassword()"
                  >
                    {{ busy ? '登录中…' : needVerify ? '验证后重新登录' : '登录' }}
                  </button>
                  <span class="min-w-0 text-[11px] leading-relaxed text-ink-4">仅用于本次登录，不会保存密码</span>
                </div>
                <p v-if="error" class="text-[11px] text-warn">{{ error }}</p>
              </div>

              <!-- 短信验证码（光鸭） -->
              <div v-else-if="method === 'sms'" class="space-y-2">
                <input
                  v-model="smsPhone"
                  type="tel"
                  inputmode="tel"
                  placeholder="光鸭手机号，如 13800000000 或 +86 13800000000"
                  class="w-full rounded-md border border-line bg-field px-2.5 py-2 text-xs text-ink outline-none transition focus:border-accent"
                />
                <input
                  v-model="smsClientId"
                  type="text"
                  placeholder="光鸭 API client_id"
                  class="w-full rounded-md border border-line bg-field px-2.5 py-2 text-xs text-ink outline-none transition focus:border-accent"
                />
                <div class="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    class="shrink-0 whitespace-nowrap rounded-md border border-line bg-field px-3 py-1.5 text-xs text-ink-2 transition hover:bg-card-hover disabled:opacity-40"
                    :disabled="smsBusy || !smsPhone.trim() || !smsClientId.trim()"
                    @click="sendSmsCode()"
                  >
                    {{ smsBusy ? '发送中…' : smsSent ? '重新发送验证码' : '发送验证码' }}
                  </button>
                  <span v-if="smsHint" class="min-w-0 text-[11px] text-ok">{{ smsHint }}</span>
                </div>
                <input
                  v-model="smsCode"
                  type="text"
                  inputmode="numeric"
                  placeholder="短信验证码"
                  class="w-full rounded-md border border-line bg-field px-2.5 py-2 text-xs text-ink outline-none transition focus:border-accent"
                  @keyup.enter="verifySmsLogin()"
                />
                <div class="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    class="shrink-0 whitespace-nowrap rounded-md bg-accent px-3 py-1.5 text-xs font-medium text-on-accent transition hover:bg-accent-dim disabled:opacity-40"
                    :disabled="busy || !smsPhone.trim() || !smsClientId.trim() || !smsCode.trim()"
                    @click="verifySmsLogin()"
                  >
                    {{ busy ? '登录中…' : '登录' }}
                  </button>
                  <span class="min-w-0 text-[11px] leading-relaxed text-ink-4">先发送验证码，再填写验证码登录</span>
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
                        同一 Wi-Fi 下手机扫码粘贴，自动完成登录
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
                <div
                  v-if="showOpenListToken"
                  class="rounded-md border border-line bg-field/30 px-3 py-2 text-[11px] leading-relaxed text-ink-3"
                >
                  <div class="flex flex-wrap items-center gap-x-1.5 gap-y-1">
                    <span class="font-medium text-ink-2">获取 OpenList Token：</span>
                    <button
                      type="button"
                      class="whitespace-nowrap text-accent underline decoration-dotted underline-offset-2 transition hover:text-accent-dim"
                      @click="openOpenListToken"
                    >
                      OpenList Token 获取页
                    </button>
                    <span>→ 粘贴完整 JSON（含 refresh_token）</span>
                    <button
                      type="button"
                      class="ml-auto shrink-0 whitespace-nowrap text-accent underline decoration-dotted underline-offset-2 transition hover:text-accent-dim"
                      @click="openPanPasteGuide"
                    >
                      获取教程
                    </button>
                  </div>
                  <div class="mt-1 text-[10px] leading-relaxed text-ink-4">
                    第三方站点（含使用其默认 AppID 授权），风险自负，猫窝不承担相关责任
                  </div>
                </div>
                <div
                  v-else-if="method === 'cookie'"
                  class="flex flex-wrap items-center gap-x-1.5 gap-y-1 rounded-md border border-line bg-field/30 px-3 py-2 text-[11px] leading-relaxed text-ink-3"
                >
                  <span class="min-w-0 flex-1">获取 Cookie：浏览器登录网盘网页版 → F12 → Network → 复制请求头 Cookie</span>
                  <button
                    type="button"
                    class="shrink-0 whitespace-nowrap text-accent underline decoration-dotted underline-offset-2 transition hover:text-accent-dim"
                    @click="openPanPasteGuide"
                  >
                    获取教程
                  </button>
                </div>
                <div
                  v-else-if="method === 'token'"
                  class="flex flex-wrap items-center gap-x-1.5 gap-y-1 rounded-md border border-line bg-field/30 px-3 py-2 text-[11px] leading-relaxed text-ink-3"
                >
                  <span class="min-w-0 flex-1">获取 Token：浏览器登录网盘网页版 → F12 → Network → 复制请求头 Authorization</span>
                  <button
                    type="button"
                    class="shrink-0 whitespace-nowrap text-accent underline decoration-dotted underline-offset-2 transition hover:text-accent-dim"
                    @click="openPanPasteGuide"
                  >
                    获取教程
                  </button>
                </div>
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
