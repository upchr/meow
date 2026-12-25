# drpy 运行时

把 `.js`（drpy）等脚本源与内置门面接到同一个 Node 进程执行；后端不内置 JS 引擎，按站点把请求转给这个进程。PC 插件、Docker、fnOS、iOS 与 TV（nodejs-mobile）共用该目录源码，通过 `deploy/payloads/drpy.json` 契约打包。

## 协议

后端发 `POST /{site}/{action}`，body 与 `/api/{site}/{action}` 一致，另带两个头：

| 头 | 含义 |
|---|---|
| `X-DRPY-Api` | 脚本地址（绝对 http/https，或本地绝对路径） |
| `X-DRPY-Ext` | 站点 ext（URL 编码，避免中文乱码） |

脚本出错也返回 `200` + `{"code":-1,"msg":...}`，后端只记一次"源失败"，不视为运行时崩了。`GET /health` 健康检查。

## 引擎与文件

- `server.js` / `worker.js`：drpy2 规则源（`.js` / `.mjs` / `js:` / `node:`）；worker 池按 CPU 自适应（`min(24, max(4, 核数×2))`，TV 侧 `DRPY_PREWARM=0`、pool=2）。
- `park-engine.js` / `park-host.js` / `park-server.js`：`park:<key>` / `parkSources`。
- `hgx-engine.js` / `hgx-host.js`：`hgx:<id>` / `hgxSources`。
- `hpp-engine.js` / `hpp-host.js`：`hpp:<id>` / `hppSources`。
- `cat-engine.js` / `cat-worker.js`：猫源整包（`cat:` 站点）。
- `hongguo-cms.js`：内置红果短剧门面（`/hongguo/*`）。
- `bili-engine.js` / `bili-host.js` / `bili-api.js`：内置 B 站源（`bili:`，含游客/登录、搜索、详情 related 与播放）。
- `sync-http.js` / `sync-http-worker.js`：同步 HTTP。移动端（nodejs-mobile 的 `execPath` 不可执行）强制走 worker_threads，经临时文件回传；`ensureTmpDir()` 探测可写目录（TV 注入 `MEOW_SYNC_HTTP_TMP` / `TMPDIR`），worker 读写失败会显式报错而不是返回空响应。

## 数据目录（环境变量）

`DRPY_PORT`（默认 9330）、`DRPY_BIND`；`PARKRT_SOURCES` / `PARKRT_CACHE`、`HGXRT_SOURCES` / `HGXRT_CACHE` / `HGXRT_STATE`、`HPPRT_SOURCES` / `HPPRT_CACHE` / `HPPRT_STATE`、`CATRT_DATA`、`BILI_DATA_DIR`、`HONGGUO_DATA_DIR`、`MEOW_DRPY_STATE`。移动端由 `meow-entry.cjs` / `NodeBridge` 默认到各自 `gateway/*`；PC 插件 manifest 与 Docker 显式注入（见 `server/plugin-manifests/drpy.manifest.json`、`deploy/docker/Dockerfile.drpy`）。

## 远程模块策略（重要）

`drpy2.min.js` 除 `assets://js/lib/*` 外还会副作用式远程 `import` 混淆脚本。默认遇到远程 import 直接报错；`DRPY_STRIP_REMOTE=1` 当作空模块跳过（不执行远程代码）；`DRPY_ALLOW_REMOTE=1` 真拉取并执行（供应链风险自担）。打包清单默认写 `DRPY_STRIP_REMOTE=1`。

## 本地跑与测试

```bash
cd server/drpy
npm install
npm test                     # smoke / worker / 兼容 / hgx / hpp / hongguo / cat / bili 子集
DRPY_PORT=9330 node server.js
curl http://127.0.0.1:9330/health
```

- `drpy2` 按站规则文件（`ext: "./js/xxx.js"` 或绝对 URL）由运行时预取源码再走 init 字符串分支（引擎自带 `request()` 会吞成空串）。
- 已支持的 CatVod JS 宿主契约：`req`（同步 HTTP，含 `returnObj`）、`pdfh` / `pdfa` / `pd`、`joinUrl`、`md5`、`base64*`、`local`、`log`、`sleep`、`json2str`、`pick`、`cheerio.jinja2`、`CryptoJS` 全局等；未支持 `aes/rsa/jsp/xbpq` 扩展算法与 `openWeb`（需要浏览器）。
- 改完先跑仓库 `./deploy/scripts/verify.ps1 -Fast`（载荷契约核对），详细设计与踩坑见 `site/docs/dev/source-runtimes.md`。
