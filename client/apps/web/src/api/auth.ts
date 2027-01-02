/**
 * 写操作鉴权令牌（X-Meow-Token）统一注入。
 *
 * 后端开启 MEOW_AUTH_TOKEN 后，所有受保护的写端点都要求携带该请求头；
 * 前端设置页把令牌存在 localStorage['meow.authToken']。统一的 request()
 * 早已会附带，但各功能模块里还有不少原生 fetch 直连后端，漏了这一步，
 * 表现就是开启鉴权后 AI 中继 / WebDAV / 网盘扫码等一律 401。
 *
 * 这里提供不依赖 api/index 的纯函数，供任意模块按需合并请求头。
 * 只应在请求目标确定是猫窝后端时调用；外部地址、局域网设备、源站直链
 * 绝不能带上本机令牌。
 */

export const MEOW_AUTH_TOKEN_KEY = 'meow.authToken'
export const MEOW_AUTH_HEADER = 'X-Meow-Token'

/** 读取当前页面保存的写操作令牌；未设置或不可用时返回空串。 */
export function readMeowAuthToken(): string {
  try {
    if (typeof localStorage === 'undefined') return ''
    return (localStorage.getItem(MEOW_AUTH_TOKEN_KEY) || '').trim()
  } catch {
    return ''
  }
}

/**
 * 把 X-Meow-Token 合并进 headers，保留调用方已有的所有请求头。
 *
 * 用 Headers 统一各种 HeadersInit 形态（对象 / Headers / 元组数组），
 * 且不覆盖调用方显式传入的同名头（便于特殊场景显式覆盖或测试）。
 */
export function withMeowAuth(init?: RequestInit): RequestInit {
  const token = readMeowAuthToken()
  if (!token) return init ? { ...init } : {}
  const headers = new Headers(init?.headers || undefined)
  if (!headers.has(MEOW_AUTH_HEADER)) headers.set(MEOW_AUTH_HEADER, token)
  return { ...init, headers }
}

/** 确定目标是猫窝后端 API 时使用：自动带上令牌后发起 fetch。 */
export function fetchWithMeowAuth(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  return fetch(input, withMeowAuth(init))
}
