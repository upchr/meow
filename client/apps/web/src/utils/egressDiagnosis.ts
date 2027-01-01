/**
 * 出站体检诊断（把"哪些端口疑似被防火墙拦"的判据从 SettingsView 抽出来，便于回归测试）。
 *
 * <p>背景（2027-01-01 群反馈 #1）：TV 导入聚合源后只有当前仓的站点加载失败，
 * 提示「端口 80 连接超时且同端口没有可达目标」。用户容易理解成"电视坏了"。
 * 这里统一做三件事：
 *   ① 只有"同端口所有目标都超时"才判端口被拦；
 *   ② refused / tls / dns 等非超时响应说明端口本身能摸到，归为源站失效；
 *   ③ 分别给出 TV 本地网关 / 部署机防火墙 / 同端口有响应的可行动提示。
 */
export interface EgressTargetLike {
  port: number
  kind?: string
}

export interface EgressPortStat {
  ok: number
  timeout: number
  /** refused / dns / tls / unreachable / socket / other 等非超时结果 */
  other: number
}

export function computeEgressPortStats<T extends EgressTargetLike>(
  targets: readonly T[],
): Map<number, EgressPortStat> {
  const m = new Map<number, EgressPortStat>()
  for (const t of targets) {
    if (!t.kind) continue
    const s = m.get(t.port) || { ok: 0, timeout: 0, other: 0 }
    if (t.kind === 'ok') s.ok++
    else if (t.kind === 'timeout') s.timeout++
    // refused/tls 说明 TCP/TLS 已经摸到主机，端口本身没被拦，只是源站行为。
    else s.other++
    m.set(t.port, s)
  }
  return m
}

/** 需要放行的候选端口：该端口有超时，且同端口没有任何非超时结果（全是超时）。 */
export function computeEgressBlockedPorts(stats: Map<number, EgressPortStat>): number[] {
  return [...stats.entries()]
    .filter(([, s]) => s.timeout > 0 && s.ok === 0 && s.other === 0)
    .map(([p]) => p)
    .sort((a, b) => a - b)
}

/** 同端口有其他结果（可达/拒绝/TLS/DNS 等）的超时数：多半是死域名，不是端口被拦。 */
export function countEgressDeadTimeouts<T extends EgressTargetLike>(
  targets: readonly T[],
  stats: Map<number, EgressPortStat>,
): number {
  let n = 0
  for (const t of targets) {
    if (t.kind !== 'timeout') continue
    const s = stats.get(t.port)
    if (s && (s.ok > 0 || s.other > 0)) n++
  }
  return n
}

export interface EgressHintOptions {
  blockedPorts: number[]
  deadCount: number
  /** 是否 TV 本地网关模式（出站是电视自己的网络，没有"部署机防火墙"） */
  tvLocal: boolean
}

export function egressHintText(opts: EgressHintOptions): string {
  const { blockedPorts, deadCount, tvLocal } = opts
  if (blockedPorts.length) {
    const ports = blockedPorts.join('、')
    if (tvLocal) {
      return (
        `端口 ${ports} 全是超时且同端口没有其他可达目标：电视当前网络到这些源站的 TCP 端口不通（常见于当前仓站点只走 HTTP 80、路由器/宽带限制该端口，或源站仅支持 IPv6）。` +
        `导入本身已成功；若其他仓能正常加载，说明电视和本机网关正常，换用带 HTTPS 线路的源仓，或给电视/路由器配置代理后重试。` +
        `若连接的是外部后端，请在后端机防火墙放行该端口`
      )
    }
    return (
      `端口 ${ports} 全是超时且同端口没有其他可达目标：` +
      `若部署机（如飞牛）限制了出站，请在「防火墙 → 出站规则」放行这些 TCP 端口后重试`
    )
  }
  if (deadCount > 0) {
    return `有 ${deadCount} 个目标超时，但同端口还有可达或其他响应：多为域名/源站失效，不是防火墙；可换线或换源重试`
  }
  return ''
}
