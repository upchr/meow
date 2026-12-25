'use strict'

/**
 * 同步 HTTP 统一入口：桌面走 sync-fetch，iOS（nodejs-mobile）走 worker。
 *
 * <p>iOS 不能只用 sync-fetch：它是 `execFileSync(process.execPath, ...)`，
 * 而 nodejs-mobile 的 execPath 是 `libnode.so`，不可执行、iOS 也不允许
 * fork/exec —— 所有 `req()` 会直接失败。worker 版用 worker_threads +
 * `Atomics.wait` 实现同一套同步语义，见 sync-http-worker.js。
 *
 * <p>返回对象对齐 sync-fetch 的常用面：`status / ok / headers.get|forEach /
 * text() / json() / buffer() / arrayBuffer()`，host.js 与 park-engine 只用到这些。
 */

const path = require('path')
const os = require('os')
const fs = require('fs')

// 端内（iOS）强制 worker；也可以在测试里用 MEOW_SYNC_HTTP=worker 强行走同一条路
const FORCE_WORKER = process.env.MEOW_SYNC_HTTP === 'worker' || process.platform === 'ios'

function makeResponse(payload) {
  const buf = Buffer.from(payload.body || '', 'base64')
  const h = payload.headers || {}
  const status = payload.status || 0
  return {
    status,
    ok: status >= 200 && status < 400,
    headers: {
      get: (k) => h[String(k).toLowerCase()],
      forEach: (fn) => Object.keys(h).forEach((k) => fn(h[k], k)),
      ...h,
    },
    text: () => buf.toString('utf8'),
    json: () => JSON.parse(buf.toString('utf8')),
    buffer: () => buf,
    arrayBuffer: () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
  }
}

let cachedTmpDir = ''

/**
 * worker 与主线程通过临时文件传结果，目录必须可写。
 *
 * <p>Android/TV 没有可写的 `/tmp`：`os.tmpdir()` 默认返回 `/tmp`，
 * nodejs-mobile 的 `fs.writeFileSync` 会静默失败（worker 里被 catch 吞掉），
 * 主线程读不到文件就当成空响应 `{status:0, body:''}`——表现为 B 站等所有
 * HTTPS 接口“返回非 JSON / 没返回 wbi_img”（投影仪 Android 9 实测）。
 * 不能只信 `os.tmpdir()`：逐个探测可写目录，移动端由 meow-entry.cjs 显式
 * 设置 `MEOW_SYNC_HTTP_TMP` / `TMPDIR`。
 */
function ensureTmpDir() {
  if (cachedTmpDir) return cachedTmpDir
  const candidates = []
  const add = (dir) => {
    if (typeof dir === 'string' && dir.trim() && !candidates.includes(dir)) candidates.push(dir.trim())
  }
  add(process.env.MEOW_SYNC_HTTP_TMP)
  try { add(os.tmpdir()) } catch (e) { /* ignore */ }
  // 最后兜底：运行时载荷目录（Android 解包在应用私有 files 下，可写）
  add(path.join(__dirname, '.tmp'))
  const errors = []
  for (const dir of candidates) {
    try {
      fs.mkdirSync(dir, { recursive: true })
      const probe = path.join(dir, '.meow-sync-probe-' + process.pid)
      fs.writeFileSync(probe, 'ok')
      fs.unlinkSync(probe)
      cachedTmpDir = dir
      return dir
    } catch (e) {
      errors.push(dir + ': ' + String((e && e.message) || e))
    }
  }
  throw new Error('sync http: 没有可写临时目录（' + errors.join('; ') + '）')
}

function workerFetch(url, init) {
  const { Worker } = require('worker_threads')
  const sab = new SharedArrayBuffer(4)
  const ctl = new Int32Array(sab)
  const outFile = path.join(
    ensureTmpDir(),
    'meow-sync-' + process.pid + '-' + Date.now() + '-' + Math.random().toString(16).slice(2) + '.json',
  )
  const timeout = Number(init && init.timeout) || 25000
  const w = new Worker(path.join(__dirname, 'sync-http-worker.js'), {
    workerData: { url, init, outFile, sab },
  })
  let workerFailure = ''
  w.on('error', (e) => {
    workerFailure = String((e && e.message) || e)
    Atomics.store(ctl, 0, 2)
    Atomics.notify(ctl, 0)
  })
  w.on('exit', (code) => {
    if (code !== 0 && Atomics.load(ctl, 0) === 0) {
      workerFailure = workerFailure || ('worker exited code=' + code)
      Atomics.store(ctl, 0, 2)
      Atomics.notify(ctl, 0)
    }
  })
  try {
    w.unref()
  } catch (e) {
    /* 老 Node 没有 unref，忽略 */
  }
  const waited = Atomics.wait(ctl, 0, 0, timeout + 3000)
  if (waited === 'timed-out') {
    try {
      w.terminate()
    } catch (e) {
      /* ignore */
    }
    throw new Error('sync http timeout after ' + timeout + 'ms')
  }
  let payload = null
  let readError = ''
  try {
    payload = JSON.parse(fs.readFileSync(outFile, 'utf8'))
  } catch (e) {
    // 读不到 = worker 没写完（常见于临时目录不可写），必须报错，不能伪装成空响应
    readError = String((e && e.message) || e)
  }
  try {
    fs.unlinkSync(outFile)
  } catch (e) {
    /* ignore */
  }
  const ctlState = Atomics.load(ctl, 0)
  if (ctlState !== 1) {
    if (payload && payload.error) throw new Error(payload.error)
    if (workerFailure) throw new Error('sync http worker 启动/执行失败：' + workerFailure)
    throw new Error(
      'sync http worker 未返回可读结果（state=' + ctlState
      + ', read=' + readError + ', file=' + outFile + '）',
    )
  }
  if (!payload || typeof payload !== 'object') {
    throw new Error('sync http worker 结果不可读（' + readError + '）：' + outFile)
  }
  return makeResponse(payload)
}

function syncRequest(url, init) {
  if (FORCE_WORKER) return workerFetch(url, init)
  try {
    return require('sync-fetch')(url, init)
  } catch (e) {
    // 桌面偶发 exec 失败时也别让整站挂：退到 worker 再试一次
    return workerFetch(url, init)
  }
}

module.exports = { syncRequest, workerFetch }
