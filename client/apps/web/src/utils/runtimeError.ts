import type { Shell } from '@/compat/shell'

/** 首页/源提示里能识别出的缺失运行时类型。 */
export type MissingRuntime = 'node' | 'python'

export interface RuntimeSetupGuide {
  title: string
  hint: string
  actionLabel: string
  /** 设置页分区 id；空串表示当前端没有可直接打开的安装入口 */
  section: string
}

/*
 * 只匹配明确的「缺 / 未配置 / 未启动 / 未就绪 / 连不上」文案，不能把运行时名字
 * 本身当成缺运行时信号：drpy task timeout、js runtime SocketTimeoutException、
 * HTTP 5xx 都是运行时活着但本次调用失败，曾被首页误显示成「需要 Node 运行时」。
 */
const PYTHON_MISSING = [
  /需要\s*python\s*运行时/,
  /需要\s*pyrt/,
  /(?:未安装|缺少|缺)\s*(?:python|pyrt)(?:\s*运行时)?/,
  /(?:python|py)\s*运行时\s*(?:未|尚未)/,
  /pyrt\s*(?:未配置|未启动|未就绪|不可达)/,
  /(?:python|py)\s*runtime\s+connection refused/,
]

const NODE_MISSING = [
  /需要\s*(?:node|js)\s*运行时/,
  /需要先启动\s*(?:node|js)\s*运行时/,
  /jsruntime\s*未配置/,
  /(?:未安装|缺少|缺)\s*(?:node|js)\s*运行时/,
  /(?:node|js)\s*运行时\s*(?:未|尚未)/,
  /(?:猫源|b站引擎)运行时\s*(?:未|尚未)\s*启动/,
  /脚本运行时\s*(?:未|尚未)\s*(?:就绪|启动|配置)/,
  /(?:js|bili|cat|park|hgx)\s*runtime\s+connection refused/,
  /node\s*runtime\s+(?:missing|not\s+found|not\s+installed|not\s+ready|not\s+started|unavailable|connection refused)/,
]

/**
 * 从后端错误文案判断是不是「缺运行时」。
 * 后端各处的措辞不完全一致（Node 运行时 / B站引擎 / jsRuntime / pyrt / CPython），
 * 这里只在明确表达运行时不可用时收口。
 */
export function missingRuntimeFromMessage(msg: string | null | undefined): MissingRuntime | null {
  const s = String(msg || '').trim().toLowerCase()
  if (!s) return null
  // .py 的报错也会带 jsRuntime（「jsRuntime 只支持 .js：.py 源需要 pyrt」），必须先判 Python
  if (PYTHON_MISSING.some((re) => re.test(s))) return 'python'
  if (NODE_MISSING.some((re) => re.test(s))) return 'node'
  return null
}

/** 按壳身份给出缺运行时标题、说明与设置页落点。 */
export function runtimeSetupForShell(
  kind: MissingRuntime,
  shell: Shell,
  tvHasModule = true,
): RuntimeSetupGuide {
  const runtime = kind === 'python' ? 'Python 运行时' : 'Node 运行时'
  const title = `需要 ${runtime}`
  if (shell === 'tv') {
    if (!tvHasModule) {
      return {
        title,
        hint: `当前 TV 版本不支持应用内安装 ${runtime}，请更新 APK 后再安装`,
        actionLabel: '',
        section: '',
      }
    }
    return {
      title,
      hint: `到「设置 → 运行时」下载并安装 ${runtime}，装好后回首页刷新`,
      actionLabel: '去安装运行时',
      section: 'runtime',
    }
  }
  if (shell === 'ios') {
    return {
      title: `${runtime}未就绪`,
      hint: `端内已内置 ${runtime}，无需下载安装；首次启动或刚导入源包时通常几秒内就绪，请稍后刷新。若长时间未恢复，可到「设置 → 运行时」查看状态。`,
      actionLabel: '查看运行时',
      section: 'runtime',
    }
  }
  if (shell === 'fpk') {
    return {
      title,
      hint: `到「设置 → 运行时」检查并安装 ${runtime}，装好后回首页刷新`,
      actionLabel: '去运行时',
      section: 'runtime',
    }
  }
  if (shell === 'tauri') {
    return {
      title,
      hint: `到「设置 → 本机插件」安装并启动 ${runtime}，装好后回首页刷新`,
      actionLabel: '去本机插件',
      section: 'plugin',
    }
  }
  return {
    title,
    hint: `当前网页 / Docker 后端未启动 ${runtime}，请确认后端部署里的运行时服务已启动后刷新`,
    actionLabel: '',
    section: '',
  }
}