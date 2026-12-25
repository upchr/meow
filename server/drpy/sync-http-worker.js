'use strict'

/**
 * 同步 HTTP 的 worker 通道（iOS / nodejs-mobile 专用）。
 *
 * <p>为什么需要它：drpy 脚本是**同步**写法（`var r = req(url)`），宿主只能
 * 用"阻塞调用线程 + 另一条线程去取"来实现。桌面靠 `sync-fetch`，它的实现是
 * `execFileSync(process.execPath, ...)`；而 nodejs-mobile 的 `process.execPath`
 * 指向 `libnode.so`，不可执行，iOS 沙箱也不允许 fork/exec —— 每次请求都抛
 * spawn 失败（`park-engine.js` 里也记过这一点）。
 *
 * <p>这里改成 `worker_threads`：worker 用 http/https 异步取，结果落临时文件，
 * 主线程用 `Atomics.wait` 阻塞等信号。drpy 的 server.js 本来就用 Worker 池，
 * 说明 nodejs-mobile 的 worker_threads 可用。
 */

const { workerData } = require('worker_threads')
const fs = require('fs')
const http = require('http')
const https = require('https')
const zlib = require('zlib')

const { url, init, outFile, sab } = workerData
const ctl = new Int32Array(sab)

function done(state, payload) {
  let ok = false
  try {
    fs.writeFileSync(outFile, JSON.stringify(payload))
    ok = true
  } catch (e) {
    // 写入失败不能再回 state=1：主线程读不到文件会把失败当空响应。
    // 改成写错误状态，主线程按失败抛出（上一条的 mp4/m3u8 请求不会静默变空）。
    try { console.error('[sync-http] write result failed:', (e && e.message) || e) } catch (_) {}
  }
  Atomics.store(ctl, 0, ok ? state : 2)
  Atomics.notify(ctl, 0)
}

function request(target, opts, left) {
  return new Promise((resolve) => {
    let u
    try {
      u = new URL(target)
    } catch (e) {
      return resolve({ error: 'bad url: ' + target })
    }
    const lib = u.protocol === 'https:' ? https : http
    const req = lib.request(
      {
        protocol: u.protocol,
        hostname: u.hostname,
        port: u.port || (u.protocol === 'https:' ? 443 : 80),
        path: u.pathname + u.search,
        method: opts.method || 'GET',
        headers: opts.headers || {},
        timeout: opts.timeout || 20000,
      },
      (res) => {
        const status = res.statusCode || 0
        if (status >= 300 && status < 400 && res.headers.location && opts.redirect !== 'manual' && left > 0) {
          res.resume()
          let next
          try {
            next = new URL(res.headers.location, u).toString()
          } catch (e) {
            return resolve({ error: 'bad redirect: ' + res.headers.location })
          }
          return resolve(request(next, opts, left - 1))
        }
        const chunks = []
        res.on('data', (c) => chunks.push(c))
        res.on('end', () => {
          let buf = Buffer.concat(chunks)
          const enc = String(res.headers['content-encoding'] || '').toLowerCase()
          try {
            if (enc === 'gzip' || enc === 'x-gzip') {
              buf = zlib.gunzipSync(buf)
            } else if (enc === 'deflate') {
              /*
               * B 站弹幕 /x/v1/dm/list.so 会返回 `Content-Encoding: deflate`，
               * 实际负载却是 gzip（magic 1f 8b）：按 zlib.inflate 解会失败，
               * 兜底再试 gunzip —— 否则拿到的是一坨压缩字节，XML 解析成空弹幕。
               */
              if (buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b) {
                buf = zlib.gunzipSync(buf)
              } else {
                try {
                  buf = zlib.inflateSync(buf)
                } catch (e1) {
                  try {
                    // 也有站点发 raw deflate（无 zlib 头）
                    buf = zlib.inflateRawSync(buf)
                  } catch (e2) {
                    buf = zlib.gunzipSync(buf)
                  }
                }
              }
            } else if (enc === 'br') {
              buf = zlib.brotliDecompressSync(buf)
            }
          } catch (e) {
            // 解压失败按原文返回：宁可给乱码也别让脚本拿不到响应
          }
          resolve({ status, headers: res.headers, body: buf.toString('base64') })
        })
      },
    )
    req.on('timeout', () => req.destroy(new Error('timeout')))
    req.on('error', (e) => resolve({ error: (e && e.message) || String(e) }))
    if (opts.body) req.write(opts.body)
    req.end()
  })
}

request(url, init || {}, 5).then((r) => {
  if (r.error) done(2, r)
  else done(1, r)
})
