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

/**
 * 从后端错误文案判断是不是「缺运行时」。
 * 后端各处的措辞不完全一致（Node 运行时 / drpy / B站引擎 / jsRuntime / pyrt / CPython），这里统一收口。
 */
export function missingRuntimeFromMessage(msg: string | null | undefined): MissingRuntime | null {
  const s = String(msg || '').trim().toLowerCase()
  if (!s) return null
  // .py 的报错也会带 jsRuntime（「jsRuntime 只支持 .js：.py 源需要 pyrt」），必须先判 Python
  if (/python|pyrt|cpython|\.py\s*源|\bpy\s*runtime\b/.test(s)) return 'python'
  if (
    /node\s*运行时|node\s*runtime|b站引擎|bili\s*runtime|drpy|park\s*runtime|hgx\s*runtime|cat\s*runtime|jsruntime|js\s*runtime|quickjs|脚本运行时|需要\s*node|需要\s*js/.test(s)
  ) {
    return 'node'
  }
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