// B 站（bilibili）引擎 · drpy 内置形态
//
// 站点 api 是 `bili:<占位 id>`（如 `bili:bili`），与 `park:` / `hgx:` / `hpp:` / `cat:`
// 同进程、同端口，不新开运行时。动作映射：
//   home/category/search/detail/play  —— CatVod 五动作
//   account  —— 登录/登出/配置（扫码、粘贴 Cookie、画质偏好）
//   comments —— 视频/番剧评论列表（详情页展示）
// 另外提供两个 GET 路由（宿主 /api/bili/mpd、/api/bili/danmaku 转发到这里）：
//   GET /bili/mpd?kind=ugc&bvid=&cid=&aid=&qn=   —— DASH MPD（BaseURL 改写为 /api/proxy/stream）
//   GET /bili/danmaku?cid=&bvid=&aid=            —— B 站 XML 弹幕

'use strict'

const api = require('./bili-api')

const EMPTY_DANMAKU_XML = '<?xml version="1.0" encoding="UTF-8"?><i></i>'

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj)
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Access-Control-Allow-Origin': '*',
  })
  res.end(body)
}

function sendText(res, code, text, type) {
  const body = Buffer.from(String(text == null ? '' : text), 'utf8')
  res.writeHead(code, {
    'Content-Type': type || 'text/plain; charset=utf-8',
    'Content-Length': body.length,
    'Access-Control-Allow-Origin': '*',
  })
  res.end(body)
}

function countTags(xml) {
  if (!xml) return 0
  let n = 0
  let i = 0
  while ((i = String(xml).indexOf('<d ', i)) >= 0) {
    n++
    i += 3
  }
  return n
}

function firstId(body) {
  const b = body || {}
  let id = b.id
  if (id == null && b.ids != null) {
    if (Array.isArray(b.ids)) id = b.ids[0]
    else id = String(b.ids).split(',')[0]
  }
  return id == null ? '' : String(id).trim()
}

/** CatVod / 自定义动作入口；抛错由 server.js / park-server.js 的统一 catch 转成 {code:-1,msg} */
async function handle(id, action, body) {
  const b = body && typeof body === 'object' ? body : {}
  switch (String(action || '')) {
    case 'home':
      return api.home()
    case 'category': {
      const tid = String(b.tid || b.id || b.cate || '')
      const page = b.pg || b.page || '1'
      return api.category(tid, page, b.filters || {})
    }
    case 'search': {
      const wd = String(b.wd || b.key || b.q || '').trim()
      const page = b.pg || b.page || '1'
      const opts = {}
      for (const k of ['search_type', 'order', 'duration']) {
        if (b[k] != null && String(b[k]) !== '') opts[k] = String(b[k])
      }
      return api.search(wd, page, opts)
    }
    case 'detail': {
      const raw = firstId(b)
      if (!raw) return { list: [] }
      return api.detail(raw)
    }
    case 'related': {
      const raw = firstId(b)
      if (!raw) return { list: [] }
      return api.related(raw)
    }
    case 'play': {
      const raw = firstId(b)
      if (!raw) throw new Error('缺少播放参数 id')
      return api.play(raw)
    }
    case 'account': {
      const op = String(b.op || 'status').toLowerCase()
      if (op === 'status') return api.accountStatus()
      if (op === 'qr_generate') return api.qrGenerate()
      if (op === 'qr_poll') return api.qrPoll(b.qrcode_key || b.key || '')
      if (op === 'set_cookie') return api.setCookie(b.cookie || '')
      if (op === 'logout') return api.logout()
      if (op === 'set_config' || op === 'config') {
        const patch = b.config && typeof b.config === 'object'
          ? b.config
          : { quality: b.quality, commentsSort: b.commentsSort, codec: b.codec }
        return api.setConfig(patch)
      }
      throw new Error('不支持的账号操作：' + op)
    }
    case 'fav_folders':
      return api.favFolders()
    case 'space': {
      const mid = String(b.mid || b.uid || '').trim()
      return api.spaceVideos(mid, b.pg || b.page || 1, b.order, b.keyword || b.kw || b.wd || '')
    }
    case 'space_dynamics': {
      const mid = String(b.mid || b.uid || '').trim()
      return api.spaceDynamics(mid, b.pg || b.page || 1, b.offset || '')
    }
    case 'space_collections': {
      const mid = String(b.mid || b.uid || '').trim()
      return api.spaceCollections(mid, b.pg || b.page || 1)
    }
    case 'following_list':
      return api.followingList(b.page || b.pg || 1)
    case 'search_suggest':
      return api.searchSuggest(b.term || b.wd || b.q || '')
    case 'interact_state': {
      const id = firstId(b)
      return api.interactState(id)
    }
    case 'video_report': {
      const id = firstId(b)
      return api.videoReport(id, b.tid, b.desc)
    }
    case 'history_report':
      return api.historyReport(b)
    case 'space_info': {
      const mid = String(b.mid || b.uid || '').trim()
      return api.spaceInfo(mid)
    }
    case 'like': {
      const id = firstId(b)
      return api.likeVideo(id, b.like != null ? b.like : 1)
    }
    case 'coin': {
      const id = firstId(b)
      return api.coinVideo(id, b.multiply || 1, !!b.select_like)
    }
    case 'favorite': {
      const id = firstId(b)
      return api.favoriteVideo(id, b.op || b.action || 'add', b.media_id)
    }
    case 'triple': {
      const id = firstId(b)
      return api.tripleVideo(id)
    }
    case 'follow': {
      const mid = String(b.mid || b.uid || b.fid || '').trim()
      return api.followUser(mid, b.act != null ? b.act : 1)
    }
    case 'comment_add': {
      const id = firstId(b)
      return api.commentAdd(id, b.message || b.msg || b.text || '', {
        root: b.root,
        parent: b.parent,
      })
    }
    case 'comment_like': {
      const id = firstId(b)
      const rpid = String(b.rpid || '').trim()
      return api.commentLike(id, rpid, b.action != null ? b.action : (b.like != null ? b.like : 1))
    }
    case 'comment_del': {
      const id = firstId(b)
      const rpid = String(b.rpid || '').trim()
      return api.commentDelete(id, rpid)
    }
    case 'comment_report': {
      const id = firstId(b)
      const rpid = String(b.rpid || '').trim()
      return api.commentReport(id, rpid, b.reason, b.content)
    }
    case 'danmaku_send':
      return api.danmakuSend(b)
    case 'danmaku_recall':
      return api.danmakuRecall(b)
    case 'danmaku_report':
      return api.danmakuReport(b)
    case 'history_del':
      return api.historyDelete(b)
    case 'history_clear':
      return api.historyClear()
    case 'later_add':
      return api.laterAdd(b)
    case 'later_del':
      return api.laterDelete(b)
    case 'later_clear':
      return api.laterClear()
    case 'comments': {
      const id = firstId(b)
      if (!id) return { ok: true, page: 1, total: 0, replies: [] }
      return api.comments(id, { page: b.page || b.pn || 1, sort: b.sort })
    }
    case 'replies': {
      const id = firstId(b)
      const root = String(b.root || b.rpid || '').trim()
      if (!id || !root) return { ok: true, page: 1, total: 0, replies: [], end: true }
      return api.replies(id, { root, page: b.page || b.pn || 1 })
    }
    default:
      throw new Error('B 站引擎不支持的动作：' + action)
  }
}

/**
 * GET /bili/mpd、/bili/danmaku、/bili/live、/bili/subtitle
 * （由 server.js / park-server.js 在 POST 分发前调用）。
 * 返回 true 表示已经处理并写完响应。
 */
function serveHttp(req, res, url) {
  const p = url && url.pathname
  if (p !== '/bili/mpd' && p !== '/bili/danmaku' && p !== '/bili/live' && p !== '/bili/subtitle') return false
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    sendJson(res, 405, { code: -1, msg: 'use GET' })
    return true
  }
  if (p === '/bili/live') {
    try {
      const m3u8 = api.livePlaylist(url.searchParams)
      res.writeHead(200, {
        'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8',
        'Content-Length': Buffer.byteLength(m3u8),
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': 'no-cache',
      })
      if (req.method === 'HEAD') res.end()
      else res.end(m3u8)
    } catch (e) {
      sendJson(res, 502, { code: -1, msg: String((e && e.message) || e) })
    }
    return true
  }
  if (p === '/bili/subtitle') {
    try {
      const vtt = api.subtitleVtt(url.searchParams)
      res.writeHead(200, {
        'Content-Type': 'text/vtt; charset=utf-8',
        'Content-Length': Buffer.byteLength(vtt),
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': 'no-cache',
      })
      if (req.method === 'HEAD') res.end()
      else res.end(vtt)
    } catch (e) {
      sendJson(res, 502, { code: -1, msg: String((e && e.message) || e) })
    }
    return true
  }
  if (p === '/bili/mpd') {
    try {
      const xml = api.buildMpd(url.searchParams)
      res.writeHead(200, {
        'Content-Type': 'application/dash+xml; charset=utf-8',
        'Content-Length': Buffer.byteLength(xml),
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': 'no-store',
      })
      if (req.method === 'HEAD') res.end()
      else res.end(xml)
    } catch (e) {
      sendJson(res, 502, { code: -1, msg: String((e && e.message) || e) })
    }
    return true
  }
  try {
    const xml = api.danmaku(url.searchParams)
    const out = xml && xml.indexOf('<i') >= 0 ? xml : EMPTY_DANMAKU_XML
    const n = countTags(out)
    const buf = Buffer.from(out, 'utf8')
    res.writeHead(200, {
      'Content-Type': 'text/xml; charset=utf-8',
      'Content-Length': buf.length,
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Expose-Headers': 'X-Danmaku-Source,X-Danmaku-Count,X-Danmaku-Empty',
      'X-Danmaku-Source': 'bilibili',
      'X-Danmaku-Count': String(n),
      ...(n === 0 ? { 'X-Danmaku-Empty': '1' } : {}),
      'Cache-Control': 'no-cache',
    })
    if (req.method === 'HEAD') res.end()
    else res.end(buf)
  } catch (e) {
    sendJson(res, 502, { code: -1, msg: String((e && e.message) || e) })
  }
  return true
}

module.exports = {
  handle,
  serveHttp,
  isAccountTid: (tid) => String(tid) === api.ACCOUNT_TID,
  ACCOUNT_TID: api.ACCOUNT_TID,
}