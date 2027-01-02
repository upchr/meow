import { apiBase, apiFetch } from './index'
import type { KtvChartResult, KtvRoom, KtvSearchResult } from './ktv'

export interface KtvLanRoom {
  roomId: string
  name: string
  roomName?: string
  code: string
  base: string
  host: string
  udn?: string
}

export interface KtvRemoteResult<T = unknown> {
  ok: boolean
  network?: boolean
  msg?: string
  code?: string
  token?: string
  role?: string
  name?: string
  room?: KtvRoom
}

function normalizeBase(base: string): string {
  let b = String(base || '').trim()
  if (!b) return ''
  if (!/^https?:\/\//i.test(b)) b = 'http://' + b
  return b.replace(/\/+$/, '')
}

/** 通过本机后端 SSDP 发现局域网里开放的 KTV 房间。 */
export async function discoverKtvRooms(timeoutMs = 2500): Promise<KtvLanRoom[]> {
  try {
    const r = await apiFetch(`${apiBase()}/api/ktv/discover?timeout=${encodeURIComponent(String(timeoutMs))}`)
    if (!r.ok) return []
    const j = (await r.json()) as { rooms?: KtvLanRoom[] }
    return (j.rooms || []).filter((x) => x && x.roomId && x.base)
  } catch {
    return []
  }
}

async function remoteReq<T extends KtvRemoteResult>(
  base: string,
  path: string,
  init: RequestInit = {},
  token = '',
  timeoutMs = 12000,
): Promise<T> {
  const root = normalizeBase(base)
  if (!root) return { ok: false, msg: '缺少 KTV 设备地址' } as T
  const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null
  const timer = ctrl ? window.setTimeout(() => ctrl.abort(), timeoutMs) : undefined
  try {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...((init.headers || {}) as Record<string, string>),
    }
    if (token) headers['X-Ktv-Token'] = token
    const r = await fetch(root + path, { ...init, headers, signal: ctrl?.signal })
    let data: unknown = null
    try {
      data = await r.json()
    } catch {
      data = null
    }
    if (!r.ok && !(data && typeof data === 'object' && 'ok' in data)) {
      return { ok: false, msg: `HTTP ${r.status}` } as T
    }
    return ((data as T) || { ok: false, msg: '响应为空' }) as T
  } catch (e) {
    return {
      ok: false,
      network: true,
      msg: e instanceof Error ? e.message : '网络连接失败',
    } as T
  } finally {
    if (timer) window.clearTimeout(timer)
  }
}

export function pairKtvLanRoom(
  base: string,
  roomId: string,
  opts: { pair?: string; code?: string; name?: string },
) {
  return remoteReq<KtvRemoteResult>(base, `/api/ktv/rooms/${encodeURIComponent(roomId)}/pair`, {
    method: 'POST',
    body: JSON.stringify({ pair: opts.pair || '', code: opts.code || '', name: opts.name || '' }),
  })
}

export function getKtvLanRoom(base: string, roomId: string, token: string) {
  return remoteReq<KtvRemoteResult>(base, `/api/ktv/rooms/${encodeURIComponent(roomId)}`, {}, token)
}

let remoteCmdSeq = 0
export function ktvLanCommand(
  base: string,
  roomId: string,
  token: string,
  type: string,
  payload: Record<string, unknown> = {},
) {
  remoteCmdSeq += 1
  return remoteReq<KtvRemoteResult>(base, `/api/ktv/rooms/${encodeURIComponent(roomId)}/command`, {
    method: 'POST',
    body: JSON.stringify({
      cmdId: `remote-${Date.now()}-${remoteCmdSeq}-${Math.random().toString(36).slice(2, 7)}`,
      type,
      payload,
    }),
  }, token)
}

export function searchKtvLanSongs(base: string, q: string, token = '', pageSize = 30) {
  const params = new URLSearchParams({ q, scope: 'all', page: '1', pageSize: String(pageSize) })
  return remoteReq<KtvSearchResult & KtvRemoteResult>(base, `/api/ktv/songs?${params.toString()}`, {}, token)
}

export function fetchKtvLanVideos(base: string, q = '', token = '') {
  const qs = q ? `?q=${encodeURIComponent(q)}` : ''
  return remoteReq<KtvRemoteResult & { items?: import('./ktv').KtvSongItem[]; q?: string }>(
    base,
    `/api/ktv/videos${qs}`,
    {},
    token,
    20000,
  )
}

export function fetchKtvLanCharts(base: string, type = 'hot', token = '') {
  return remoteReq<KtvChartResult & KtvRemoteResult>(
    base,
    `/api/ktv/charts?type=${encodeURIComponent(type)}`,
    {},
    token,
  )
}

export function fetchKtvLanDesc(base: string) {
  return remoteReq<KtvRemoteResult & { roomId?: string; code?: string; roomName?: string; port?: number; udn?: string }>(
    base,
    '/api/ktv/desc',
    {},
    '',
    5000,
  )
}

/** 从 TV 遥控页链接里提取 base / room / pair，便于手动粘贴。 */
export function parseKtvRemoteLink(raw: string): { base: string; roomId: string; pair: string } | null {
  try {
    const u = new URL(String(raw || '').trim())
    const room = u.searchParams.get('room') || ''
    if (!room) return null
    const pair = u.searchParams.get('pair') || ''
    const path = u.pathname.replace(/\/ktv\/remote\/?$/, '')
    const base = `${u.protocol}//${u.host}${path === '/' ? '' : path}`
    return { base: normalizeBase(base), roomId: room, pair }
  } catch {
    return null
  }
}

export { normalizeBase as normalizeKtvBase }