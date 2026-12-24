// B 站引擎的宿主底座（bili: 专用）
//
// 只做三件与运行环境相关的事，接口层全在 bili-api.js：
//   1. 同步 HTTP（桌面 sync-fetch / TV·iOS sync-http worker 通道）；
//   2. Cookie 与配置的持久化（数据目录来自 BILI_DATA_DIR，绝不写日志）；
//   3. 与既有 /api/pan/cookie（PanRoutes 的 bili 项）互通，方便老用户。
//
// ★ 同步 HTTP 与 park/hgx 同源：移动端没有可执行的 node，sync-fetch 会失败，
//   必须走 sync-http 的 worker 通道（MEOW_SYNC_HTTP=worker）。

'use strict'

const fs = require('fs')
const os = require('os')
const path = require('path')
const { syncRequest } = require('./sync-http')

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 '
  + '(KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36'
const REFERER = 'https://www.bilibili.com'

const DATA_DIR = (process.env.BILI_DATA_DIR || path.join(os.tmpdir(), 'meow-bili'))
  .replace(/[\\/]+$/, '')
const COOKIE_FILE_ENV = (process.env.BILI_COOKIE_FILE || '').trim()

function ensureDir() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true })
    return true
  } catch (_) {
    return false
  }
}

function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8')
  } catch (_) {
    return ''
  }
}

function writeAtomic(file, text) {
  try {
    ensureDir()
    const dir = path.dirname(file)
    try { fs.mkdirSync(dir, { recursive: true }) } catch (_) { /* ignore */ }
    const tmp = file + '.tmp-' + process.pid
    fs.writeFileSync(tmp, text, 'utf8')
    fs.renameSync(tmp, file)
    return true
  } catch (_) {
    return false
  }
}

/** 去掉 `Cookie:` 前缀、换行等，统一成一行 Cookie 头。 */
function normalizeCookie(raw) {
  let s = String(raw == null ? '' : raw).trim()
  if (!s) return ''
  s = s.replace(/^cookie\s*:\s*/i, '')
  s = s.replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim()
  // 只保留 key=value 片段，避免把用户复制的整段请求头带进 Cookie
  const parts = s.split(';').map((x) => x.trim()).filter((x) => /^[^=;\s]+=/.test(x))
  return parts.join('; ')
}

function cookieFile() {
  return path.join(DATA_DIR, 'cookie.txt')
}

function panCookiesFiles() {
  const out = []
  // DATA_DIR 通常是 {dataDir}/bili，PanRoutes 的 pan-cookies.json 在 {dataDir}/
  out.push(path.join(path.dirname(DATA_DIR), 'pan-cookies.json'))
  out.push(path.join(DATA_DIR, 'pan-cookies.json'))
  // 兼容 jar 的 .bili_cookie.txt（PanRoutes 写 TVBox 目录）
  out.push(path.join(path.dirname(DATA_DIR), 'TVBox', '.bili_cookie.txt'))
  out.push(path.join(path.dirname(DATA_DIR), 'TVBox', 'bili_cookie.txt'))
  out.push(path.join(path.dirname(DATA_DIR), '.bili_cookie.txt'))
  return out
}

function readPanCookie() {
  for (const f of panCookiesFiles()) {
    if (f.endsWith('.json')) {
      try {
        const j = JSON.parse(readText(f))
        const c = j && j.bili && (j.bili.cookie || '')
        if (c) return normalizeCookie(c)
      } catch (_) { /* 坏 JSON 当没有 */ }
    } else {
      const c = normalizeCookie(readText(f))
      if (c) return c
    }
  }
  return ''
}

/** 当前生效的登录 Cookie（只认含 SESSDATA 的，游客串不当登录态）。 */
function readCookie() {
  const cands = []
  if (COOKIE_FILE_ENV) cands.push(() => normalizeCookie(readText(COOKIE_FILE_ENV)))
  cands.push(() => normalizeCookie(readText(cookieFile())))
  cands.push(readPanCookie)
  for (const fn of cands) {
    const c = fn()
    if (c && /(?:^|;\s*)SESSDATA=/.test(c)) return c
  }
  return ''
}

/** 保存登录 Cookie：引擎自己的 cookie.txt + 兼容 PanRoutes 的 pan-cookies.json。 */
function saveCookie(raw) {
  const c = normalizeCookie(raw)
  if (!c || !/(?:^|;\s*)SESSDATA=/.test(c)) {
    throw new Error('Cookie 里没有 SESSDATA，无法作为 B 站登录凭据')
  }
  writeAtomic(cookieFile(), c)
  // 同步给 PanRoutes（/api/pan/status 的 bili 项与老路径能直接看到）
  for (const f of panCookiesFiles()) {
    if (!f.endsWith('.json')) continue
    try {
      const old = readText(f)
      const root = old.trim() ? JSON.parse(old) : {}
      if (!root || typeof root !== 'object' || Array.isArray(root)) continue
      root.bili = { cookie: c, at: Date.now() }
      writeAtomic(f, JSON.stringify(root))
    } catch (_) { /* 单处同步失败不影响主 cookie */ }
  }
  return true
}

function clearCookie() {
  for (const f of [cookieFile(), ...panCookiesFiles()]) {
    try {
      if (f.endsWith('.json')) {
        const old = readText(f)
        if (!old.trim()) continue
        const root = JSON.parse(old)
        if (root && typeof root === 'object' && root.bili) {
          delete root.bili
          writeAtomic(f, JSON.stringify(root))
        }
      } else if (fs.existsSync(f)) {
        fs.unlinkSync(f)
      }
    } catch (_) { /* 清理失败不阻断登出 */ }
  }
  return true
}

function hasLoginCookie() {
  return !!readCookie()
}

// ---------------------------------------------------------------- 配置

const DEFAULT_CONFIG = {
  // auto = 请求 1080P（qn 80），实际以接口返回/账号权限为准
  quality: 'auto',
  // 详情页评论默认排序：1 热度 / 0 时间
  commentsSort: 1,
  // 视频编码偏好：auto（优先 AVC）/ avc / hevc / av1
  codec: 'auto',
}

const QUALITY_VALUES = ['auto', '127', '126', '125', '120', '116', '112', '80', '74', '64', '32', '16']
const CODEC_VALUES = ['auto', 'avc', 'hevc', 'av1']

function configFile() {
  return path.join(DATA_DIR, 'config.json')
}

function readConfig() {
  const out = Object.assign({}, DEFAULT_CONFIG)
  try {
    const raw = readText(configFile())
    if (raw.trim()) {
      const j = JSON.parse(raw)
      if (j && typeof j === 'object') {
        if (QUALITY_VALUES.includes(String(j.quality))) {
          out.quality = String(j.quality)
        }
        if (j.commentsSort === 0 || j.commentsSort === 1) out.commentsSort = j.commentsSort
        if (CODEC_VALUES.includes(String(j.codec))) out.codec = String(j.codec)
      }
    }
  } catch (_) { /* 坏配置按默认 */ }
  return out
}

function saveConfig(patch) {
  const cur = readConfig()
  const next = Object.assign({}, cur)
  const p = patch && typeof patch === 'object' ? patch : {}
  if (p.quality !== undefined) {
    const q = String(p.quality)
    if (!QUALITY_VALUES.includes(q)) {
      throw new Error('不支持的画质档位：' + q)
    }
    next.quality = q
  }
  if (p.commentsSort !== undefined) {
    next.commentsSort = Number(p.commentsSort) === 0 ? 0 : 1
  }
  if (p.codec !== undefined) {
    const c = String(p.codec)
    if (!CODEC_VALUES.includes(c)) throw new Error('不支持的视频编码：' + c)
    next.codec = c
  }
  writeAtomic(configFile(), JSON.stringify(next, null, 2))
  return next
}

// ---------------------------------------------------------------- HTTP

function headerValue(headers, name) {
  if (!headers) return ''
  if (typeof headers.get === 'function') {
    try {
      const v = headers.get(name)
      if (v != null) return String(v)
    } catch (_) { /* ignore */ }
  }
  const low = String(name).toLowerCase()
  for (const k of Object.keys(headers)) {
    if (String(k).toLowerCase() === low) {
      const v = headers[k]
      return Array.isArray(v) ? v.join(', ') : String(v == null ? '' : v)
    }
  }
  return ''
}

/**
 * 同步请求 B 站接口。
 *
 * opts: { method, headers, body, timeout, referer, cookie, rawCookie(不自动注入) }
 * 返回：{ status, ok, headers, text, json }
 */
function request(url, opts) {
  const o = opts || {}
  const headers = Object.assign({
    'User-Agent': UA,
    'Referer': o.referer || REFERER,
    'Origin': 'https://www.bilibili.com',
    'Accept': 'application/json, text/plain, */*',
    'Accept-Language': 'zh-CN,zh;q=0.9',
  }, o.headers || {})
  const target = String(url || '')
  if (!o.rawCookie && !headers.Cookie && !headers.cookie
      && /(^|\.)bilibili\.com|hdslb\.com|bilivideo\.(com|cn)|akamaized\.net/i.test(target)) {
    const ck = o.cookie !== undefined ? normalizeCookie(o.cookie) : readCookie()
    if (ck) headers.Cookie = ck
  }
  const timeout = Math.max(1500, Math.min(Number(o.timeout) || 4500, 6000))
  let res
  try {
    res = syncRequest(target, {
      method: o.method || 'GET',
      headers,
      body: o.body,
      timeout,
      redirect: 'follow',
    })
  } catch (e) {
    throw new Error('B 站网络请求失败：' + String((e && e.message) || e))
  }
  const status = Number(res && res.status) || 0
  let text = ''
  try {
    text = typeof res.text === 'function' ? res.text() : String((res && res.body) || '')
  } catch (_) {
    text = ''
  }
  let json = null
  try { json = JSON.parse(text) } catch (_) { /* 非 JSON（XML / HTML） */ }
  return {
    status,
    ok: status >= 200 && status < 400,
    headers: (res && res.headers) || {},
    text,
    json,
  }
}

function setCookiesOf(res) {
  const h = (res && res.headers) || {}
  try {
    if (typeof h.getSetCookie === 'function') {
      const arr = h.getSetCookie()
      if (Array.isArray(arr) && arr.length) return arr.join('\n')
    }
  } catch (_) { /* ignore */ }
  const v = headerValue(h, 'set-cookie')
  return v || ''
}

module.exports = {
  UA,
  REFERER,
  DATA_DIR,
  request,
  headerValue,
  setCookiesOf,
  normalizeCookie,
  readCookie,
  saveCookie,
  clearCookie,
  hasLoginCookie,
  readConfig,
  saveConfig,
  writeAtomic,
  readText,
}