/**
 * 猫源（fongmi/xiugou-tv Node 整包源）回归测试：不联网。
 * 覆盖中文路由编码、DASH format 补齐、MPD 内回环地址改写。
 */
import { createRequire } from 'node:module'
import http from 'node:http'
import { Readable } from 'node:stream'
import os from 'node:os'
import path from 'node:path'

process.env.CATRT_DATA = path.join(os.tmpdir(), 'meow-catnode-test-' + process.pid)
const require = createRequire(import.meta.url)
const cat = require('../cat-engine.js')
const I = cat._internal

let pass = 0
let fail = 0
function check(name, cond, detail = '') {
  if (cond) { pass++; console.log('PASS | ' + name) }
  else { fail++; console.log('FAIL | ' + name + (detail ? ' | ' + detail : '')) }
}
function get(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { headers }, (r) => {
      const chunks = []
      r.on('data', (c) => chunks.push(c))
      r.on('end', () => resolve({ status: r.statusCode, headers: r.headers, body: Buffer.concat(chunks) }))
    })
    req.on('error', reject)
  })
}

const mpd = `<?xml version="1.0"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static">
  <Period><AdaptationSet><Representation>
    <BaseURL><![CDATA[http://127.0.0.1:45678/spider/bilibili/3/proxy/seg/AAA.m4s?x=1&y=2]]></BaseURL>
    <SegmentBase indexRange="1-2"><Initialization range="3-4"/></SegmentBase>
  </Representation></AdaptationSet></Period>
</MPD>`

async function main() {
  const encoded = I.encodeCatRoutePath('/spider/初中课堂/3')
  check('中文路由按段百分号编码', encoded === '/spider/%E5%88%9D%E4%B8%AD%E8%AF%BE%E5%A0%82/3', encoded)
  check('已编码路由不二次编码', I.encodeCatRoutePath(encoded) === encoded, I.encodeCatRoutePath(encoded))
  check('路径中的空格被编码', I.encodeCatRoutePath('/spider/a b/3') === '/spider/a%20b/3', I.encodeCatRoutePath('/spider/a b/3'))

  const biliUrl = '/api/cat/proxy?url=http%3A%2F%2F127.0.0.1%3A45678%2Fspider%2Fbilibili%2F3%2Fproxy%2Fmpd%2F1%2F2%2F32%2F.bin'
  check('识别猫源代理后的 DASH 地址', I.looksLikeMpdUrl(biliUrl))
  check('识别普通 .mpd 地址', I.looksLikeMpdUrl('https://example.com/x/play.mpd?token=1'))
  check('不把 m3u8 当 DASH', !I.looksLikeMpdUrl('https://example.com/a/index.m3u8'))
  check('不把 mp4 当 DASH', !I.looksLikeMpdUrl('https://example.com/a.mp4?x=1'))

  const p1 = I.normalizePlayResult(45678, { parse: 0, url: biliUrl })
  check('缺 format 的猫源 DASH 补齐 application/dash+xml', p1.format === 'application/dash+xml', String(p1.format))
  const p2 = I.normalizePlayResult(45678, { parse: 0, url: biliUrl, format: 'application/x-custom' })
  check('已有 format 不被覆盖', p2.format === 'application/x-custom', String(p2.format))
  const p3 = I.normalizePlayResult(45678, { parse: 0, url: '/api/proxy/stream?url=https%3A%2F%2Fexample.com%2Fv.mp4' })
  check('普通 MP4 不误补 DASH format', !p3.format, String(p3.format))

  const rw = I.rewriteMpdProxyUrls(mpd, 45678)
  const m = rw.match(/<BaseURL><!\[CDATA\[proxy\?url=([^<\]]+)/)
  check('MPD BaseURL 改写到同目录相对地址 proxy?url=', !!m, rw.slice(0, 300))
  check('MPD 不再直接暴露回环播放地址', !/<BaseURL><!\[CDATA\[https?:\/\/(?:127\.0\.0\.1|localhost)/.test(rw), rw.slice(0, 400))
  check('改写目标保留原 seg 路径并正确解码 &amp;', !!m && decodeURIComponent(m[1]) === 'http://127.0.0.1:45678/spider/bilibili/3/proxy/seg/AAA.m4s?x=1&y=2', m ? decodeURIComponent(m[1]) : '')
  check('其他端口的回环地址不改写', I.rewriteMpdProxyUrls(mpd, 9999) === mpd)

  // forwardCatResponse：模拟 worker 返回 MPD，确认响应正文被改写且 Content-Length 重算
  const proxy = http.createServer((req, res) => {
    const r = new Readable({ read() {} })
    r.statusCode = 200
    r.headers = { 'content-type': 'application/dash+xml; charset=utf-8', 'content-length': String(Buffer.byteLength(mpd)) }
    r.push(mpd)
    r.push(null)
    cat.forwardCatResponse(req, res, r, 45678)
  })
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r))
  const proxyPort = proxy.address().port
  const got = await get(`http://127.0.0.1:${proxyPort}/api/cat/proxy?url=x`)
  const text = got.body.toString('utf8')
  check('forwardCatResponse 返回 200', got.status === 200, String(got.status))
  check('forwardCatResponse 改写 MPD 内容', text.includes('<BaseURL><![CDATA[proxy?url=') && !text.includes('127.0.0.1:45678/spider/'), text.slice(0, 300))
  check('forwardCatResponse 重算 Content-Length', Number(got.headers['content-length']) === got.body.length, `${got.headers['content-length']} vs ${got.body.length}`)
  proxy.close()

  // forwardCatResponse：HLS 清单里的回环分片地址同样要改写，否则远端/网关播放会连 127.0.0.1
  const m3u8 = '#EXTM3U\n#EXT-X-VERSION:3\n#EXTINF:5,\nhttp://127.0.0.1:45678/spider/example/3/proxy/seg/000.ts?token=a&b=2\n#EXT-X-ENDLIST\n'
  const hlsProxy = http.createServer((req, res) => {
    const r = new Readable({ read() {} })
    r.statusCode = 200
    r.headers = { 'content-type': 'application/vnd.apple.mpegurl', 'content-length': String(Buffer.byteLength(m3u8)) }
    r.push(m3u8)
    r.push(null)
    cat.forwardCatResponse(req, res, r, 45678)
  })
  await new Promise((r) => hlsProxy.listen(0, '127.0.0.1', r))
  const hlsPort = hlsProxy.address().port
  const hlsGot = await get(`http://127.0.0.1:${hlsPort}/api/cat/proxy?url=http%3A%2F%2F127.0.0.1%3A45678%2Fspider%2Fexample%2F3%2Fproxy%2Fm3u8%2Findex.m3u8`)
  const hlsText = hlsGot.body.toString('utf8')
  check('forwardCatResponse 改写 HLS 分片回环地址', hlsText.includes('proxy?url=') && !hlsText.includes('127.0.0.1:45678/spider/'), hlsText)
  check('forwardCatResponse HLS 重算 Content-Length', Number(hlsGot.headers['content-length']) === hlsGot.body.length, `${hlsGot.headers['content-length']} vs ${hlsGot.body.length}`)
  hlsProxy.close()

  // 二进制响应不能因 URL 查询里带 .m3u8 就被当 HLS 清单重写（否则会缓冲/改坏视频流）
  const binaryBody = Buffer.from([0x00, 0x01, 0xff, 0xfe, 0x80, 0x7f])
  const binProxy = http.createServer((req, res) => {
    const r = new Readable({ read() {} })
    r.statusCode = 200
    r.headers = { 'content-type': 'video/mp4', 'content-length': String(binaryBody.length) }
    r.push(binaryBody)
    r.push(null)
    cat.forwardCatResponse(req, res, r, 45678)
  })
  await new Promise((r) => binProxy.listen(0, '127.0.0.1', r))
  const binPort = binProxy.address().port
  const binGot = await get(`http://127.0.0.1:${binPort}/api/cat/proxy?url=http%3A%2F%2F127.0.0.1%3A45678%2Fspider%2Fexample%2F3%2Fproxy%2Fvideo.mp4%3Fnext%3Dindex.m3u8`)
  check('视频二进制不被误当 HLS 改写', binGot.body.equals(binaryBody), `${binGot.body.length} vs ${binaryBody.length}`)
  check('视频二进制保留 video/mp4 Content-Type', String(binGot.headers['content-type']).includes('video/mp4'), String(binGot.headers['content-type']))
  binProxy.close()
  console.log(`\nCAT TEST ${fail ? 'FAIL' : 'PASS'} | pass=${pass} fail=${fail}`)
  process.exit(fail ? 1 : 0)
}
main().catch((e) => { console.error(e); process.exit(1) })
