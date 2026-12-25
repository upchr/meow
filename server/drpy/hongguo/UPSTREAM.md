# 内置红果短剧内核（vendored）

这里不是 Meow 自研代码，而是把开源项目 **[sunnysky123/hongguo-web](https://github.com/sunnysky123/hongguo-web)**
的服务端核心整段搬进 drpy（Node）运行时，给「红果短剧」内置源用。

- 上游版本：hongguo-web **v1.4.8**
- 上游提交：`e3edde8314bac98729d0a23fb4ad3967b022d790`（2026-12-24）
- 为什么从 v1.4.2 升上来：2026-12-24 起上游 App 接口切到 Medusa-v5
  签名链并校验当前客户端封装。旧内核的列表/搜索还能出数据，但**详情/选集
  返回空 data**，表现就是点进红果短剧后直接跳搜索页、无法播放。
- 许可：MIT（根目录 `LICENSE`，随上游同步）。v1.4.2 中的 `core/thl-sign.js`
  （GPL-3.0-only 签名区域）已在新版上游删除，签名统一由 `core/medusa-v5.js`
  与 `core/pure-sign.js` 实现；`medusa-v5.js` 注明实现依据公开的线上格式整理，
  来源与许可见上游 README「致谢」。Meow 整体是 GPL-3.0-only，分发时 LICENSE
  与本说明必须保留。
- 零第三方依赖：只 require Node 内置模块（`crypto/fs/http/https/path/url/zlib`），
  所以能跑在 nodejs-mobile 18.20.4（无 JIT/WASM、不能 fork/exec）里；
  `service/transcode.js` 对 `child_process` 做了可选处理（见下方补丁）。

## 搬了哪些文件

只抄了被 `hongguo-cms.js`（门面）用到的闭包，**没有**抄上游的 `launcher.js` /
`main.js` / `server.js` HTTP 服务 / `download.js` / `share-link.js` / `selftest`：

- `server/src/core/`：`device.js` `keystore.js` `pure-sign.js` `safeguards.js` `spade.js` `mp4.js` `medusa-v5.js`
- `server/src/service/`：`client.js` `stream.js` `res.js` `app-source.js` `playback-device.js` `upstream-guard.js` `transcode.js`
- `server/src/util/`：`common.js` `config.js` `crypto.js` `http.js` `json.js` `log.js` `season.js`
- `server/config/config.json`（上游接口域名 / 固定 query，缺失会直接不可用）
- `package.json`（仅用于版本号读取）、`LICENSE`

目录结构与上游一致（`server/drpy/hongguo/server/config/config.json` 正是上游
`Config` 模块按 `__dirname` 推算的默认配置路径），所以后续同步上游只需覆盖文件。

## Meow 本地补丁（同步上游后必须保留）

1. `server/src/core/keystore.js`：`KEYS_FILE` 支持环境变量 `HONGGUO_DATA_DIR`。
   上游把它写死在「进程 cwd」下的 `server/config/apikeys.json`；在 Meow 各端 cwd 不是
   插件目录（iOS 是弹幕载荷目录、TV 是 node-danmu 载荷目录，升级会被整包重解），
   设备身份（`device_id`）放那里会丢，上游会认为换了设备。Meow 门面在 require 前把
   `HONGGUO_DATA_DIR` 指向本机持久目录（`<gateway 或 data>/hongguo`），
   `HONGGUO_STREAM_CACHE` 也随 `runtime.data_dir` 落到该目录下的 `stream-cache/`。
2. `server/src/service/transcode.js`：`child_process` 改为可选 require。TV/iOS 的
   nodejs-mobile 没有子进程能力，拿不到 `spawn` 时 `available()` 返回 false，VVC 转码
   静默关闭并退回「BVC2 不支持」提示，不影响其它播放链路。
3. P0 流式下载与协作式解密（2026-12-18 本地加固，同步上游时必须保留）：
   - `util/http.js`：新增 `downloadToFile()`（流式写盘、重定向/超时/AbortSignal、失败清理）；
   - `core/mp4.js`：新增 `decryptTrackCoop()`、`copyFdRangeCoop()`，`stripEncryption()`
     改为异步协作式（每 ~6ms 让出事件循环、支持 AbortSignal）；
   - `service/stream.js`：`download()` 走 `downloadToFile`；`offlineDecrypt()` / `toPlayable()`
     改为协作式并透传 `opts.signal`；取消时清理 `.raw/.play/.part` 半成品；
     `ensureDecrypted()` 保留 `sourceOriginal` 缓存后缀与 BVC2 转码兜底的四项 opts 透传。

## 怎么用

不在本目录里直接 `require('server.js')`。入口是同级的 `../hongguo-cms.js`：
它复用这里的 `service/client` 做搜索/榜单/详情、`service/stream` + `service/res`
做解密与 Range 串流，对外只暴露三个路由（挂载在 drpy `server.js`）：

- `GET /hongguo/cms?ac=list|detail...`：苹果 CMS 门面（Java `CmsSource` / 前端用）
- `GET /hongguo/stream?vid=&q=`：取解密后的单集 mp4（支持 Range）
- `GET /hongguo/health`：内核是否可用（含 device_id 来源、数据目录）