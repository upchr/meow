/**
 * 日志/诊断包统一脱敏。
 *
 * 日志页、AI 的 meow_logs、诊断包都从这里走同一套规则：URL 去掉 query/userinfo，
 * 请求头与常见令牌形态替换成 ***。原始日志文件仍保留在设备本地供开发排查，
 * 但离开采集层（显示、喂模型、打包）前不再携带凭据。
 */

const URL_RE = /https?:\/\/[^\s"'<>）)】\]]+/gi

function scrubUrl(raw: string): string {
  try {
    const u = new URL(raw)
    u.username = ''
    u.password = ''
    u.search = ''
    if (/token|key|secret|auth/i.test(u.hash)) u.hash = ''
    const barePath = raw.split(/[?#]/)[0]
    const out = u.toString()
    return u.pathname === '/' && !barePath.endsWith('/') ? out.replace(/\/$/, '') : out
  } catch {
    return raw.split(/[?#]/)[0]
  }
}

/** 任意文本 → 脱敏文本（幂等，可重复调用）。 */
export function redactSensitive(input: string): string {
  let s = String(input ?? '')
  if (!s) return s
  s = s.replace(URL_RE, (u) => scrubUrl(u))
  // Authorization / Proxy-Authorization / Cookie / X-Meow-Token 等整行头值
  s = s.replace(
    /((?:proxy-)?authorization|cookie|set-cookie|x-meow-token|x-update-token)\s*[:=]\s*[^\n\r]+/gi,
    '$1: ***',
  )
  // 常见「键=值 / 键: 值」形式
  s = s.replace(
    /(\b(?:access_token|refresh_token|id_token|token|api[_-]?key|apikey|secret|password|passwd|pwd|signature|sig|auth|key)\b\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s&,;'"<>]+)/gi,
    '$1***',
  )
  s = s.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer ***')
  // 常见凭据前缀：GitHub PAT、OpenAI/OpenRouter/Groq、Google、NVIDIA、JWT
  s = s.replace(/\b(?:gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{20,})\b/g, '***')
  s = s.replace(/\b(?:sk-[A-Za-z0-9_-]{16,}|gsk_[A-Za-z0-9_-]{16,}|nvapi-[A-Za-z0-9_-]{16,}|AIza[0-9A-Za-z_-]{20,})\b/g, '***')
  s = s.replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '***')
  return s
}

export function redactUrl(raw: string): string {
  return redactSensitive(raw)
}