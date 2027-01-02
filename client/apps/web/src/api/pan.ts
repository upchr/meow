import { apiBase, apiFetch } from './index'

/**
 * 网盘登录（PC / Web / iOS）。
 *
 * 后端把凭据写成肥猫 jar 认的那几个文件（jar 的"未登录"判定就是看文件在不在），
 * 所以这里只需要：列状态、扫码/粘贴/账号密码三种登录方式、登出。
 *
 * 扫码登录（夸克 / UC / 百度 / 123 / 115）全部由后端申请二维码并轮询状态，
 * 不依赖浏览器回调，因此 PC、Web/Docker、TV、iOS 共用同一条链路；其余网盘
 * 按 jar 原有方式提供 Cookie / Token / 账号密码入口。
 */

/** 本端支持的登录方式：qr=扫码，cookie=粘贴 Cookie，token=粘贴 Token，password=账号密码，sms=短信验证码。 */
export type PanKind = 'qr' | 'cookie' | 'token' | 'password' | 'sms' | 'unsupported'

export interface PanSiteStatus {
  id: string
  name: string
  /** 主登录方式（旧字段，兼容旧前端） */
  kind: PanKind
  /** 本端支持的登录方式，主方式排第一（qr / cookie / token / password） */
  methods?: PanKind[]
  /** 去哪拿凭据的一句话说明（后端给，避免前后端两套说法） */
  hint: string
  loggedIn: boolean
  /** 保存时间（ms）；来自旧登录文件时为 0 */
  savedAt?: number
  /** 凭据里带 expires_at 时的过期时间（ms）；未知为 0 */
  expiresAt?: number
  expired?: boolean
  /** 凭据含 refresh_token 且该网盘驱动支持自动刷新 */
  hasRefreshToken?: boolean
  /** 真的具备刷新条件（含 refresh_token 且所需 client 凭据齐全） */
  canRefresh?: boolean
  /** 请求时上游明确返回鉴权失败，登录态已失效，需要重新登录 */
  invalid?: boolean
  /** 失效原因（已脱敏的短句） */
  invalidReason?: string
  /** 标记失效的时间（ms） */
  invalidAt?: number
}

export interface PanQr {
  ok: boolean
  site: string
  /** 本端一次性轮询 token，不是第三方 token */
  token: string
  /** text=二维码内容，交给前端渲染 SVG；image=后端已取好的图片 data URL */
  qr: string
  qrType?: 'text' | 'image'
  tip: string
  /** 二维码有效期（秒），后端给，前端倒计时按它走 */
  expiresIn?: number
}

/**
 * 后端返回非 2xx 时会带一句中文原因（"域名解析失败…"），
 * 直接 `HTTP 502` 抛出去用户看不懂，所以把 body 的 message 也带出来。
 */
async function req<T>(path: string, init?: RequestInit): Promise<T> {
  const r = await apiFetch(`${apiBase()}${path}`, init)
  if (!r.ok) {
    let detail = ''
    try {
      const j = (await r.json()) as { message?: string; error?: string; msg?: string }
      detail = j.message || j.error || j.msg || ''
    } catch {
      /* 非 JSON 响应：保持原样 */
    }
    throw new Error(detail || `HTTP ${r.status}`)
  }
  return (await r.json()) as T
}

export function fetchPanStatus(): Promise<{ ok: boolean; sites: PanSiteStatus[] }> {
  return req('/api/pan/status')
}

/**
 * 申请一张二维码。shell 用来让后端按端选设备绑定：
 * TV 壳 115 绑定 TV 端，其余壳绑定微信小程序端，避免挤掉用户的手机/网页会话。
 */
export function createPanQr(site = 'quark', shell = 'web'): Promise<PanQr> {
  return req('/api/pan/qrcode', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ site, shell }),
  })
}

/** scanned：已扫码但还没点确认（123 / 115 / 百度可返回这个中间态）；error：上游异常，需重新获取。 */
export type PanPollState = 'pending' | 'scanned' | 'success' | 'expired' | 'canceled' | 'error'

export function pollPanQr(
  site: string,
  token: string,
  signal?: AbortSignal,
): Promise<{ ok: boolean; state: PanPollState; msg?: string }> {
  const q = new URLSearchParams({ site, token })
  return req(`/api/pan/qrcode/poll?${q}`, signal ? { signal } : undefined)
}

/** 粘贴 Cookie / Token（扫码拿不到时的兜底，也方便高级用户）。 */
export function savePanCookie(site: string, cookie: string): Promise<{ ok: boolean }> {
  return req('/api/pan/cookie', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ site, cookie }),
  })
}

/**
 * 手机扫码粘贴页（TV/PC 上不方便输入 Cookie/Token 时用）。
 * 后端开一个局域网随机端口 + 一次性 token 的旁路，只服务这一次粘贴。
 */
export interface PanPasteSession {
  ok: boolean
  token: string
  url: string
  site: string
  siteName?: string
  hint?: string
  placeholder?: string
  expiresIn?: number
}

export function startPanPaste(site: string): Promise<PanPasteSession> {
  return req('/api/pan/paste/start', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ site }),
  })
}

export function pollPanPaste(
  site: string,
  token: string,
): Promise<{ ok: boolean; state: 'pending' | 'success' | 'expired'; msg?: string }> {
  const q = new URLSearchParams({ site, token })
  return req(`/api/pan/paste/status?${q}`)
}

/** 弹层关闭/切盘时回收粘贴会话；失败不阻塞界面。 */
export function cancelPanPaste(site: string, token: string): Promise<{ ok: boolean }> {
  return req('/api/pan/paste/cancel', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ site, token }),
  })
}

/** 迅雷人机验证数据（OpenList review_panel 同款）；正常登录由服务端转成应用内短信验证。 */
export interface PanVerifyReview {
  creditkey?: string
  reviewurl?: string
  deviceid?: string
  devicesign?: string
}

/** 账号密码登录（123 / 天翼 / 移动 139 / 迅雷）：服务端按 OpenList 同款协议换登录态。 */
export function loginPanPassword(
  site: string,
  passport: string,
  password: string,
  smsCode = '',
  creditKey = '',
  smsFlowId = '',
): Promise<{
  ok: boolean
  needSms?: boolean
  needVerify?: boolean
  smsFlowId?: string
  maskedPhone?: string
  review?: PanVerifyReview
  verifyPage?: string
  msg?: string
}> {
  return req('/api/pan/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ site, passport, password, smsCode, creditKey, smsFlowId }),
  })
}

/** 光鸭短信登录：发送验证码（需要 client_id，与 OpenList 一致）。 */
export function sendPanSms(
  site: string,
  phone: string,
  clientId: string,
): Promise<{ ok: boolean; msg?: string }> {
  return req('/api/pan/sms/send', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ site, phone, clientId }),
  })
}

/** 光鸭短信登录：校验验证码并写入登录态。 */
export function verifyPanSms(
  site: string,
  phone: string,
  clientId: string,
  code: string,
): Promise<{ ok: boolean; msg?: string }> {
  return req('/api/pan/sms/verify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ site, phone, clientId, code }),
  })
}

/**
 * 真正调用上游刷新接口换新 Token，并写回后端凭据文件。
 * 只有 status.canRefresh=true 的网盘可调用；Cookie 登录会返回明确错误。
 */
export function refreshPanToken(
  site: string,
): Promise<{ ok: boolean; refreshed?: boolean; msg?: string; canRefresh?: boolean }> {
  return req('/api/pan/refresh', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ site }),
  })
}

export function deletePanCookie(site: string): Promise<{ ok: boolean }> {
  const q = new URLSearchParams({ site })
  return req(`/api/pan/cookie?${q}`, { method: 'DELETE' })
}