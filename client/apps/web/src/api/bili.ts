/**
 * B 站引擎（`bili:` 源）的账号 / 配置 / 评论接口。
 *
 * 这些动作由后端 `/api/{site}/account`、`/api/{site}/comments` 透传到
 * `server/drpy/bili-engine.js`；首页/分类/搜索/详情/播放仍走通用 index.ts。
 */
import { request } from './index'
import type { VodItem } from './types'

export interface BiliConfig {
  quality: string | number
  commentsSort: number
  codec?: string
}

export interface BiliFavFolder {
  id: string
  title: string
  count: number
}

export interface BiliFavFoldersResult {
  ok: boolean
  loggedIn: boolean
  mid?: string
  msg?: string
  list: BiliFavFolder[]
}

export interface BiliAccountStatus {
  ok?: boolean
  loggedIn: boolean
  uname?: string
  mid?: string
  face?: string
  level?: number
  vip?: string
  cookieInvalid?: boolean
  msg?: string
  config?: BiliConfig
}

export interface BiliQrResult {
  ok: boolean
  url: string
  qrcode_key: string
  tip?: string
}

export interface BiliQrPollResult {
  ok: boolean
  state: 'waiting' | 'scanned' | 'expired' | 'success' | 'error'
  msg?: string
}

export interface BiliSpaceInfo {
  ok: boolean
  mid: string
  name: string
  face: string
  sign: string
  level: number
  fans: number
  following: number
  followed: boolean
  official?: string
  msg?: string
}

export interface BiliReply {
  rpid: string
  root?: string
  parent?: string
  uname: string
  avatar: string
  message: string
  pictures?: string[]
  like: number
  liked?: boolean
  isTop?: boolean
  ctime?: number
  timeText: string
  rcount?: number
  mid?: string
  isUp?: boolean
  replies?: BiliReply[]
}

export interface BiliCollection {
  id: string
  kind: string
  name: string
  cover: string
  total: number
  desc?: string
  list: VodItem[]
}

export interface BiliFollowingUser {
  mid: string
  uname: string
  face: string
  sign: string
  official?: string
  fans?: number
}

export interface BiliPageResult<T> {
  page?: number
  pagecount?: number
  total?: number
  list: T[]
  msg?: string
  offset?: string
}

export interface BiliCommentsResult {
  ok?: boolean
  page: number
  sort?: number
  total: number
  replies: BiliReply[]
  disabled?: boolean
}

export interface BiliRepliesResult {
  ok?: boolean
  page: number
  total: number
  replies: BiliReply[]
  end?: boolean
}

async function biliAction<T>(site: string, action: string, body: Record<string, unknown>): Promise<T> {
  const r = await request<T & { code?: number; msg?: string }>(`/api/${encodeURIComponent(site)}/${action}`, {
    method: 'POST',
    body,
  })
  if (r && r.code !== undefined && Number(r.code) < 0) {
    throw new Error(String(r.msg || 'B 站接口调用失败'))
  }
  return r as T
}

export function fetchBiliAccount(site: string): Promise<BiliAccountStatus> {
  return biliAction<BiliAccountStatus>(site, 'account', { op: 'status' })
}

export function biliQrGenerate(site: string): Promise<BiliQrResult> {
  return biliAction<BiliQrResult>(site, 'account', { op: 'qr_generate' })
}

export function biliQrPoll(site: string, qrcodeKey: string): Promise<BiliQrPollResult> {
  return biliAction<BiliQrPollResult>(site, 'account', { op: 'qr_poll', qrcode_key: qrcodeKey })
}

export function biliSaveCookie(site: string, cookie: string): Promise<BiliAccountStatus> {
  return biliAction<BiliAccountStatus>(site, 'account', { op: 'set_cookie', cookie })
}

export function biliLogout(site: string): Promise<BiliAccountStatus> {
  return biliAction<BiliAccountStatus>(site, 'account', { op: 'logout' })
}

export function biliSaveConfig(site: string, config: Partial<BiliConfig>): Promise<{ ok: boolean; config: BiliConfig }> {
  return biliAction<{ ok: boolean; config: BiliConfig }>(site, 'account', { op: 'set_config', config })
}

export function fetchBiliComments(
  site: string,
  id: string,
  page = 1,
  sort?: number,
): Promise<BiliCommentsResult> {
  const body: Record<string, unknown> = { id, page }
  if (sort !== undefined) body.sort = sort
  return biliAction<BiliCommentsResult>(site, 'comments', body)
}

export function fetchBiliReplies(
  site: string,
  id: string,
  root: string,
  page = 1,
): Promise<BiliRepliesResult> {
  return biliAction<BiliRepliesResult>(site, 'replies', { id, root, page })
}

export function fetchBiliRelated(site: string, id: string): Promise<{ list: VodItem[] }> {
  return biliAction<{ list: VodItem[] }>(site, 'related', { id })
}

export function fetchBiliFavFolders(site: string): Promise<BiliFavFoldersResult> {
  return biliAction<BiliFavFoldersResult>(site, 'fav_folders', {})
}

export function fetchBiliSpaceInfo(site: string, mid: string): Promise<BiliSpaceInfo> {
  return biliAction<BiliSpaceInfo>(site, 'space_info', { mid })
}

export function fetchBiliSpaceVideos(
  site: string,
  mid: string,
  page = 1,
  order = 'pubdate',
  keyword = '',
): Promise<{ list: VodItem[]; page?: number; pagecount?: number; total?: number }> {
  const body: Record<string, unknown> = { mid, page, order }
  if (keyword.trim()) body.keyword = keyword.trim()
  return biliAction(site, 'space', body)
}

export function fetchBiliSpaceDynamics(
  site: string,
  mid: string,
  page = 1,
  offset = '',
): Promise<BiliPageResult<VodItem>> {
  return biliAction(site, 'space_dynamics', { mid, page, offset })
}

export function fetchBiliSpaceCollections(
  site: string,
  mid: string,
  page = 1,
): Promise<BiliPageResult<BiliCollection>> {
  return biliAction(site, 'space_collections', { mid, page })
}

export function fetchBiliFollowing(
  site: string,
  page = 1,
): Promise<BiliPageResult<BiliFollowingUser>> {
  return biliAction(site, 'following_list', { page })
}

export function fetchBiliSearchSuggest(site: string, term: string): Promise<{ list: string[] }> {
  return biliAction(site, 'search_suggest', { term })
}

export interface BiliInteractState {
  ok: boolean
  loggedIn: boolean
  liked: boolean
  coined: boolean
  favorited: boolean
}

export function fetchBiliInteractState(site: string, id: string): Promise<BiliInteractState> {
  return biliAction(site, 'interact_state', { id })
}

export function reportBiliVideo(
  site: string,
  id: string,
  tid: number,
  desc: string,
): Promise<{ ok: boolean; aid: string; tid: number }> {
  return biliAction(site, 'video_report', { id, tid, desc })
}

export function reportBiliHistory(
  site: string,
  payload: { aid?: string; cid?: string | number; bvid?: string; progress: number },
): Promise<{ ok: boolean; skipped?: boolean }> {
  return biliAction(site, 'history_report', payload)
}

export function likeBiliVideo(
  site: string,
  id: string,
  like: 1 | 2,
): Promise<{ ok: boolean; liked: boolean }> {
  return biliAction(site, 'like', { id, like })
}

export function coinBiliVideo(
  site: string,
  id: string,
  multiply = 1,
  selectLike = false,
): Promise<{ ok: boolean; coins: number }> {
  return biliAction(site, 'coin', { id, multiply, select_like: selectLike })
}

export function favoriteBiliVideo(
  site: string,
  id: string,
  op: 'add' | 'del' = 'add',
  mediaId = '',
): Promise<{ ok: boolean; favorited: boolean; media_id?: string }> {
  return biliAction(site, 'favorite', { id, op, media_id: mediaId })
}

export function tripleBiliVideo(site: string, id: string): Promise<{ ok: boolean; triple: boolean }> {
  return biliAction(site, 'triple', { id })
}

export function followBiliUser(
  site: string,
  mid: string,
  act: 1 | 2,
): Promise<{ ok: boolean; followed: boolean }> {
  return biliAction(site, 'follow', { mid, act })
}

export function postBiliComment(
  site: string,
  id: string,
  message: string,
  opts?: { root?: string; parent?: string },
): Promise<{ ok: boolean; rpid: string }> {
  const body: Record<string, unknown> = { id, message }
  if (opts?.root) body.root = opts.root
  if (opts?.parent) body.parent = opts.parent
  return biliAction(site, 'comment_add', body)
}

export function likeBiliComment(
  site: string,
  id: string,
  rpid: string,
  like: 0 | 1,
): Promise<{ ok: boolean; liked: boolean; rpid: string }> {
  return biliAction(site, 'comment_like', { id, rpid, action: like })
}

export function deleteBiliComment(
  site: string,
  id: string,
  rpid: string,
): Promise<{ ok: boolean; rpid: string }> {
  return biliAction(site, 'comment_del', { id, rpid })
}

export function reportBiliComment(
  site: string,
  id: string,
  rpid: string,
  reason: number,
  content = '',
): Promise<{ ok: boolean; rpid: string; reason: number }> {
  return biliAction(site, 'comment_report', { id, rpid, reason, content })
}

export function sendBiliDanmaku(
  site: string,
  payload: {
    id?: string
    bvid?: string
    cid?: string | number
    aid?: string
    msg: string
    progress: number
    mode?: number
    fontsize?: number
    color?: number
  },
): Promise<{ ok: boolean; dmid?: string }> {
  return biliAction(site, 'danmaku_send', payload)
}

export function recallBiliDanmaku(
  site: string,
  payload: { cid: string | number; dmid: string; bvid?: string },
): Promise<{ ok: boolean; dmid: string }> {
  return biliAction(site, 'danmaku_recall', payload)
}

export function reportBiliDanmaku(
  site: string,
  payload: { cid: string | number; dmid: string; reason: number; content?: string; bvid?: string },
): Promise<{ ok: boolean; dmid: string; reason: number }> {
  return biliAction(site, 'danmaku_report', payload)
}

export function deleteBiliHistoryItem(
  site: string,
  payload: { kid?: string; aid?: string; bvid?: string },
): Promise<{ ok: boolean; kid: string }> {
  return biliAction(site, 'history_del', payload)
}

export function clearBiliHistory(site: string): Promise<{ ok: boolean }> {
  return biliAction(site, 'history_clear', {})
}

export function deleteBiliLaterItem(
  site: string,
  payload: { aid?: string; bvid?: string },
): Promise<{ ok: boolean; aid: string }> {
  return biliAction(site, 'later_del', payload)
}

export function addBiliLater(
  site: string,
  payload: { id?: string; aid?: string; bvid?: string },
): Promise<{ ok: boolean; aid: string }> {
  return biliAction(site, 'later_add', payload)
}

export function clearBiliLater(site: string): Promise<{ ok: boolean }> {
  return biliAction(site, 'later_clear', {})
}