import { showToast } from '@/stores/toast'
import { currentShell } from '@/compat/shell'

/**
 * 源站 / 源包异常的统一文案与轻提示。
 *
 * <p>前端各页在详情、搜索、播放失败时拿到的原始信息形态不一：HTTP 500 的
 * `[POST] ... → 500`、后端业务错误的 `{code:-1,msg}`、脚本超时、加密/Guard
 * 待解、缺 jar/运行时、源站返回空……直接展示会出现英文类名或前后端两套说法。
 * 这里统一折叠成一句简短中文，并在页面错误态之外复用设置页的全局 Toast
 * （`stores/toast` / `ToastHost`），让用户立刻知道「为什么失败/为什么跳走」。
 */
export interface SourceErrorOptions {
  /** 无法归类时的兜底文案 */
  fallback?: string
  /** Toast 颜色；默认 error */
  toastKind?: 'ok' | 'error'
  /** Toast 停留时长；默认 2800ms */
  duration?: number
}

const RULES: Array<{ re: RegExp; text: string }> = [
  {
    re: /未安装.*运行时|缺少.*运行时|需要\s*(?:Node|Python)\s*运行时|运行时未|runtime.*(?:not|未|\bmissing\b)|jsRuntime\s*未配置|pyRuntime/i,
    text: '缺少运行时，请到「设置 → 运行时」安装',
  },
  {
    re: /转换中|后台.*(?:转换|解密)|稍后再试|稍后点.*再试|pending.*(?:guard|jar|加密|源包)|^(?:pending)$/i,
    text: '加密源包正在后台转换，请稍后重试',
  },
  {
    re: /guard:\s*(?:NoClassDefFoundError|ClassNotFoundException|NoSuchMethodError|NoSuchFieldError|VerifyError|ExceptionInInitializerError)/i,
    text: '该加密源缺少运行环境组件，当前端暂不支持',
  },
  {
    re: /guard:\s*.*(?:SSLHandshake|handshake_failure|SSLError)/i,
    text: '源站安全连接失败，请稍后重试',
  },
  {
    re: /解密失败|不支持加密|无法解密|guard.*(?:fail|不支持)|不支持.*guard/i,
    text: '该加密源包当前无法解密，暂不支持',
  },
  {
    re: /加密|Guard|解密|decrypt|unsupported.*encrypt/i,
    text: '该源使用了加密接口，当前暂不支持',
  },
  {
    re: /缺少依赖|依赖类|缺少.*(?:jar|源包)|源包未安装|ClassNotFound|NoClassDefFound|NoSuchMethod|Cannot resolve|找不到.*类|无法实例化/i,
    text: '该源缺少依赖，当前端暂不支持',
  },
  {
    re: /原生库|UnsatisfiedLink|JNI|ABI|\.so\b/i,
    text: '该源依赖的原生库不受当前设备支持',
  },
  {
    re: /jar 初始化未完成|Init\.loader|NativeAmns|原生组件/i,
    text: '该源依赖原生组件，当前设备暂不支持',
  },
  {
    re: /relative import only allowed|did not export __JS_SPIDER__|script did not export/i,
    text: '该源脚本不兼容当前版本',
  },
  {
    re: /assets not found|assets:\/\/js\/lib|把 .* 放进插件|依赖脚本/i,
    text: '该源缺少依赖脚本，当前端暂不支持',
  },
  {
    re: /script eval failed/i,
    text: '该源脚本运行失败，当前端暂不支持',
  },
  {
    re: /源站异常：\s*com\.github\.catvod|源站异常：\s*(?:[a-z][\w]*\.){2,}[a-z]$/i,
    text: '该源内部异常，当前端可能不兼容',
  },
  {
    re: /SSL|certificate|证书|安全连接/i,
    text: '源站安全连接失败，请稍后重试',
  },
  {
    re: /需要登录|未登录|登录.*解锁|登录后|Cookie|Unauthorized|\b401\b/i,
    text: '该源需要登录或填写 Cookie 后才能使用',
  },
  {
    re: /\b403\b|Forbidden|拒绝访问/i,
    text: '源站拒绝访问（403），可能已失效',
  },
  {
    re: /\b429\b|Too Many Requests|访问受限|访问频繁|验证码/i,
    text: '源站访问受限，请稍后重试',
  },
  {
    re: /暂不支持搜索|未实现.*(?:search|搜索)/i,
    text: '该源暂不支持搜索，请浏览分类或换源',
  },
  {
    re: /MissingSchema|Invalid URL|缺少.*(?:配置|参数|站点地址)|未配置.*(?:站点|地址)|ext\s*为空/i,
    text: '该源缺少必要配置，暂不可用',
  },
  {
    re: /\b404\b|已下架|不存在/i,
    text: '源站资源不存在或已下架',
  },
  {
    re: /超时|timeout|timed out|\b408\b/i,
    text: '源站响应超时，请稍后重试',
  },
  {
    re: /域名解析|UnknownHost|ConnectException|连不上|连接失败|无法连接|Failed to fetch|Load failed|NetworkError|ECONNREFUSED|fetch failed|stream has been aborted|连接被中断/i,
    text: '网络连接失败，请检查网络或稍后重试',
  },
  {
    re: /数据格式|格式异常|JSON|BEGIN_OBJECT|was STRING|解析失败|不是\s*JSON|Unexpected|malformed/i,
    text: '源站返回的数据格式异常',
  },
  {
    re: /内存不足|OutOfMemory|\bOOM\b|内容过大/i,
    text: '内容过大，内存不足',
  },
  {
    re: /初始化失败|配置为空|缺少宿主上下文/i,
    text: '该源初始化失败（配置缺失）',
  },
  {
    re: /需要解析|没有可用解析器|解析器.*不支持/i,
    text: '该线路需要专用解析器，当前暂不支持',
  },
  {
    re: /该源返回空|返回了空|返回空数据|空响应|未返回内容|未提供播放|未返回播放|暂无播放源|没有找到结果|未找到结果|没有找到相关内容|所有站点都没有|未获取到详情|暂无数据|empty payload|^\s*(?:\{\}|\[\]|null|undefined)\s*$/i,
    text: '该源没有返回内容（可能已失效或无结果）',
  },
  {
    re: /(?:HTTP\s*)?\b5\d\d\b|服务器错误|服务异常|服务暂时不可用/i,
    text: '源站服务异常，请稍后重试',
  },
]

function rawText(raw: unknown): string {
  if (raw == null) return ''
  if (typeof raw === 'string') return raw.trim()
  if (raw instanceof Error) return String(raw.message || raw.name || '').trim()
  if (typeof raw === 'object') {
    const o = raw as { msg?: unknown; message?: unknown; error?: unknown }
    for (const v of [o.msg, o.message, o.error]) {
      if (typeof v === 'string' && v.trim()) return v.trim()
    }
  }
  return String(raw).trim()
}

/** 剥掉 `[POST] /api/x → 500 ` 前缀，只留下后端给的原因。 */
function stripTransportPrefix(s: string): string {
  return s
    .replace(/^\[(?:GET|POST|PUT|DELETE|PATCH)\]\s*\S+\s*→\s*\d{3}\s*/i, '')
    .replace(/\s+/g, ' ')
    .trim()
}

function looksTechnical(s: string): boolean {
  if (/[A-Za-z]{3,}\.(?:[A-Z][A-Za-z0-9_$]*)?(?:Exception|Error)\b/.test(s)) return true
  if (/\bat\s+[\w.$]+\([^)]*\.(?:java|kt):\d+\)/.test(s)) return true
  if (/java\.(?:lang|io|net|util)\./.test(s)) return true
  if (/Exception:|Error:/.test(s)) return true
  // 英文占比很高的原始技术错误不作为主文案
  const ascii = (s.match(/[A-Za-z]/g) || []).length
  const cjk = (s.match(/[\u4e00-\u9fff]/g) || []).length
  return ascii > 16 && cjk === 0
}

function truncate(s: string, max = 64): string {
  return s.length > max ? `${s.slice(0, max - 1)}…` : s
}

/**
 * 把任意源错误折叠成一句简短中文（不返回空串）。
 *
 * <p>能识别来源时用固定短句；已经是人话的中文原因保留原句并截断；夹带英文
 * 类名/堆栈的技术原文只进日志，不直接上屏。
 */
export function normalizeSourceError(raw: unknown, opts: SourceErrorOptions = {}): string {
  const fallback = opts.fallback || '源站异常，请稍后重试'
  const original = rawText(raw)
  if (!original) return fallback
  const s = stripTransportPrefix(original)
  // 特殊：线路「登录账号解锁完整功能」属于登录限制，先于空结果命中
  if (/登录/.test(s) && /(解锁|账号|账号|会员|权限)/.test(s)) {
    return '该源需要登录后才能使用'
  }
  if (RULES[0].re.test(s)) return runtimeMissingText(s)
  for (const r of RULES.slice(1)) {
    if (r.re.test(s)) return r.text
  }
  if (looksTechnical(s)) return fallback
  return truncate(s, 64)
}

/**
 * 缺运行时提示按端区分：iOS 的 Node/CPython 都内置在 App 里，
 * 冷启动/刚导入源时是「还没就绪」而不是「没安装」，不能叫用户去下载安装。
 */
function runtimeMissingText(s: string): string {
  if (currentShell() === 'ios') {
    if (/python|pyrt|cpython|\.py\s*源|\bpy\s*runtime\b/i.test(s)) {
      return '端内 Python 运行时尚未就绪，请稍后重试'
    }
    return '端内 Node 运行时尚未就绪，请稍后重试'
  }
  return RULES[0].text
}

/** 规范化并弹全局 Toast，返回规范化后的文案（调用方也可复用到页面错误区）。 */
export function showSourceErrorToast(raw: unknown, opts: SourceErrorOptions = {}): string {
  const text = normalizeSourceError(raw, opts)
  showToast(text, {
    kind: opts.toastKind ?? 'error',
    duration: opts.duration ?? 2800,
  })
  return text
}
