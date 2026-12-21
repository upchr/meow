/**
 * 诊断包导出：客户端现场采集 + 后端打包下载。
 *
 * 诊断中心页面与 AI 面板确认动作（sys.export_diagnostics）共用这一份实现，
 * 避免两处各拼一份 client.json 导致字段口径漂移。
 */
import { apiBase } from '@/api'
import { readClientLogs, readEvents } from '@/api/logs'
import { iosSaveUrl } from '@/api/nativeBridge'
import {
  buildDiagnosticSnapshot,
  formatDiagnosticEnvText,
  type DiagnosticSnapshot,
} from '@/utils/diagnosticEnv'
import { redactSensitive } from '@/utils/redact'

/** 诊断包里的 URL 去掉 query（可能有 token），并脱敏请求头/常见令牌。 */
export function redactText(s: string): string {
  return redactSensitive(String(s || ''))
}

/** 前端现场：客户端事件、网络失败、进程日志、原生网关状态/崩溃记录与本机环境。 */
export function buildClientDiagnosticsSnapshot(
  env?: DiagnosticSnapshot | null,
): Record<string, unknown> {
  const events = [...readClientLogs(), ...readEvents()]
    .sort((a, b) => a.at - b.at)
    .slice(-300)
    .map((e) => ({
      at: e.at,
      level: e.level,
      tag: e.tag,
      text: redactText(String(e.text || '')).slice(0, 800),
    }))
  let native: Record<string, unknown> | null = null
  try {
    const tv = (window as unknown as {
      meowTv?: { connState?: () => string; crashLog?: () => string }
    }).meowTv
    const raw = tv?.connState?.()
    native = {
      conn: raw ? JSON.parse(raw) : null,
      crash: redactText(String(tv?.crashLog?.() || '')).slice(0, 4000),
    }
  } catch {
    native = null
  }
  return {
    generatedAt: Date.now(),
    route: typeof location !== 'undefined' ? location.hash : '',
    events,
    native,
    env: env ? { ...env, envText: formatDiagnosticEnvText(env) } : null,
  }
}

/**
 * 导出诊断包：先把客户端现场 POST 给后端，再取 zip（包内含 client.json）。
 *
 * iOS 必须走原生（WKWebView 不支持 `<a download>`）；其它端用 blob 触发下载。
 */
export async function exportDiagnosticsBundle(
  env?: DiagnosticSnapshot | null,
): Promise<{ ok: boolean; message: string }> {
  const snapshot = env ?? (await buildDiagnosticSnapshot().catch(() => null))
  const token =
    typeof localStorage !== 'undefined' ? localStorage.getItem('meow.authToken') || '' : ''
  const headers: Record<string, string> = {}
  if (token) headers['X-Meow-Token'] = token
  try {
    await fetch(`${apiBase()}/api/diagnostics/client`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify(buildClientDiagnosticsSnapshot(snapshot)),
    })
  } catch {
    /* 旧后端没有这个端点：仍然下载服务端部分 */
  }
  if (iosSaveUrl(`${apiBase()}/api/diagnostics/bundle`, 'meow-diagnostics.zip', headers)) {
    return { ok: true, message: '已交给系统下载，完成后可存到「文件」或用其它 App 打开。' }
  }
  const r = await fetch(`${apiBase()}/api/diagnostics/bundle`, { headers })
  if (!r.ok) throw new Error(`HTTP ${r.status}`)
  const blob = await r.blob()
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = 'meow-diagnostics.zip'
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 5000)
  return { ok: true, message: '已开始下载。' }
}