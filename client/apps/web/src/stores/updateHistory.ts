/**
 * 更新 / 安装操作历史（本地持久化，最近 60 条）。
 *
 * 由 logs.ts 的 logEvent 在 tag=update/installer 时自动写入，因此更新中心、
 * 设置页、插件安装器已有的事件不需要各自改一遍；AI 的 meow_update 与诊断页
 * 读取同一份记录，回答「昨天更新到哪一步失败」时有据可查。
 */

export type UpdateHistoryAction = 'check' | 'download' | 'install' | 'fail' | 'skip' | 'info'

export interface UpdateHistoryEntry {
  id: string
  at: number
  level: 'info' | 'warn' | 'error'
  kind: 'app' | 'update' | 'installer'
  action: UpdateHistoryAction
  title: string
  detail: string
}

const KEY = 'meow.update.history.v1'
const MAX = 60

function storage(): Storage | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null
  } catch {
    return null
  }
}

export function getUpdateHistory(): UpdateHistoryEntry[] {
  try {
    const raw = storage()?.getItem(KEY)
    if (!raw) return []
    const arr = JSON.parse(raw)
    if (!Array.isArray(arr)) return []
    return arr.filter((x) => x && typeof x === 'object').slice(-MAX) as UpdateHistoryEntry[]
  } catch {
    return []
  }
}

function save(list: UpdateHistoryEntry[]): void {
  try {
    storage()?.setItem(KEY, JSON.stringify(list.slice(-MAX)))
  } catch {
    /* 配额满/隐私模式忽略 */
  }
}

function inferAction(text: string, level: string): UpdateHistoryAction {
  const t = text.toLowerCase()
  if (level === 'error' || /失败|error|failed|异常|超时/.test(t)) return 'fail'
  if (/安装|install|替换|重启|解压|完成安装/.test(t)) return 'install'
  if (/下载|download|拉取/.test(t)) return 'download'
  if (/跳过|skip/.test(t)) return 'skip'
  if (/检查|check|发现|版本|更新到/.test(t)) return 'check'
  return 'info'
}

function inferKind(tag: string): UpdateHistoryEntry['kind'] {
  return tag === 'installer' ? 'installer' : 'update'
}

/** 记录一条更新/安装事件（自动脱敏正文，避免把 token 写进本地历史）。 */
export function recordUpdateHistory(
  level: 'info' | 'warn' | 'error',
  tag: string,
  text: string,
  at = Date.now(),
): UpdateHistoryEntry {
  const clean = String(text || '').replace(/\s+/g, ' ').trim().slice(0, 500)
  const entry: UpdateHistoryEntry = {
    id: `${at}-${Math.random().toString(36).slice(2, 7)}`,
    at,
    level,
    kind: inferKind(tag),
    action: inferAction(clean, level),
    title: tag === 'installer' ? '安装器' : '更新',
    detail: clean,
  }
  const list = getUpdateHistory()
  list.push(entry)
  save(list)
  return entry
}

export function clearUpdateHistory(): void {
  try {
    storage()?.removeItem(KEY)
  } catch {
    /* ignore */
  }
}

/** 给 AI / 诊断页读的紧凑摘要（最新在前，去掉 id）。 */
export function summarizeUpdateHistory(limit = 12): Array<Omit<UpdateHistoryEntry, 'id'>> {
  return getUpdateHistory()
    .slice(-Math.max(1, limit))
    .reverse()
    .map(({ at, level, kind, action, title, detail }) => ({ at, level, kind, action, title, detail }))
}