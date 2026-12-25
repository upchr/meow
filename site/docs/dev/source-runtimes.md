# 源运行时矩阵与内置引擎

> 结论先行：
>
> **HGhubX v1 源包不单开运行时，单开引擎**
>
>  —— 作为 
>
> `drpy`
>
>  进程内的第三个引擎
> （
>
> `hgx-engine.js`
>
>  \+ 
>
> `hgx-host.js`
>
> ），用 
>
> `hgx:`
>
>  前缀分派，和 Park 同构；不新增容器、端口或插件。
> 状态：设计稿（2026-12-11，基线 1.5.8）。上游规范见 HGhubX 仓库
> `docs/source-plugins/host.md`
>
> 、
>
> `sdk/source-plugin/v1/index.d.ts`
>
> ，示例包见
> `examples/sources/demo-offline`
>
> 。

## 一、判定

### 1.1 三个候选



| 方案                   | 形态                                     | 一次性成本        | 每端成本          | 发布链            | 结论 |
| -------------------- | -------------------------------------- | ------------ | ------------- | -------------- | -- |
| A 独立运行时              | 新 sidecar（`hgxrt`）+ 新端口 + 新插件          | 10–15 人日     | 5 端各加一个载荷与清单  | 多一条发版链、多一个健康检查 | ❌  |
| B drpy 内新引擎          | 同一个 Node 进程里 `require('./hgx-engine')` | 6.5–9 人日     | 4 处打包清单各加两个文件 | 跟 drpy 一起发     | ✅  |
| C 翻译成 drpy 规则 / 逐源改写 | 把命令式 JS 翻成 `var rule` 或逐站重写            | 0.5–2 人日 / 源 | 无             | 上游一改就漂         | ❌  |

选 **B**。理由不是 "省事"，是三条硬约束：



1. **同类先例已经验证过**：Park 最早就是独立容器（`parkrt`），后来被推翻并进 drpy，

   只剩 `park:` 前缀和一个可选地址键（`ApiServer.callScriptRuntime` 的 `isPark` 分支）。

   再开一个 `hgxrt` 等于把踩过的坑重走一遍。

2. **宿主原语可复用**：HGhubX 要的 `sync fetch` / DOM 查询 / 哈希与对称加密，Park 侧

   已经各有一套（`park-host.js` 的 `makeFetch`、`linkedom`、Node `crypto`）。

   独立运行时意味着这些要再实现一遍，且移动端还要再打一份。

3. **发布面可控**：PC 插件、Docker、fpk、TV node 载荷、iOS payload 五处，新增运行时

   就要五处都加 "下载 / 校验 / 启停 / 端口探测"；加引擎只改各打包清单的文件白名单。

### 1.2 "不单开运行时" 不等于 "塞进 drpy 规则"

`drpy` 现在是一个**运行时**（Node 进程 + worker 池 + 端口）承载多套**引擎**（协议适配层）：



```
drpy 运行时
├── 规则引擎（worker.js + host.js）   .js/.mjs/js:/node:
├── Park 引擎（park-engine.js）       park:<key>
└── HGhubX 引擎（本次新增）            hgx:<manifest.id>
```

HGhubX 的源是**命令式 JS**（有分支、循环、二次请求、DOM、KV 存储），

和 `var rule` 的声明式规则不等价，不能做格式转换 —— 这一点和当年 Park 的结论相同。

### 1.3 前缀：`hgx:`（HGhubX v1）与 `hpp:`（HPP）

（1.6.2 起新增猫源形态：不占用顶层配置字段，也没有 `cat:` 前缀写在配置里；导入 `.js.md5`
入口后由后端展开成 `api: cat:node` 的标准站点，详见 §十二。）

`hgx:` = HGhubX v1 源包（`{schemaVersion,manifest,code}`，单包一源），引擎文件
`hgx-engine.js` / `hgx-host.js`，源目录 `hgx-sources`，配置字段 `hgxSources`，
移动端地址键 `hgxRuntimeAddr`。

`hpp:` = HGhub Plugin Protocol（Minireel/HGhub 的 HPP 1.0，单文件 ES 模块：
`export const meta` + `export default function (hg)`，能力是异步的）。2026-12-17 接入：
引擎文件 `hpp-engine.js` / `hpp-host.js`，源目录 `hpp-sources`，配置字段 `hppSources`；
与 `hgx:` 共用同一份运行时与回落顺序（`hgxRuntimeAddr` → `drpyRuntimeAddr` → `jsRuntime`）。

## 二、现状盘点（1.5.8）

### 2.1 分派链

`ApiServer.call()` 的顺序即正确性，新增源类型只能插在合适位置：



| 顺序 | 判据                    | 执行体                                                                     |
| -- | --------------------- | ----------------------------------------------------------------------- |
| 1  | 站点名命中 `NativeSources` | 宿主内置源（豆瓣等）                                                              |
| 2  | Guard 加密源             | `Jars.forwardGuard` → companion 进程                                      |
| 3  | `api` 是 http 且不是脚本    | `CmsSource`（苹果 CMS 直连）                                                  |
| 4  | `isScriptApi(api)`    | `callScriptRuntime` → `jsRuntime` / `pyRuntimeAddr` / `parkRuntimeAddr` / `hgxRuntimeAddr` / `cat:`（Node 猫源引擎） |
| 5  | 其余（`csp_XXX`）         | spider jar 反射 `crawler.Spider`                                          |

`isScriptApi()` 已认 `.js/.mjs/js:/node:/py:/park:/hgx:/hpp:/cat:`（`hgx:` / `hpp:` 2026-12-11 补齐，
`cat:` 2026-12-19 随 1.6.2 补齐）；`hgx:`、`hpp:`、`cat:` 必须留在同一处，否则会掉到第 5 步被当成
站点名反射，报 `ClassNotFoundException`。

### 2.2 端 × 源类型



| 源类型           | PC / Docker / fpk          | TV                             | iOS                     |
| ------------- | -------------------------- | ------------------------------ | ----------------------- |
| 苹果 CMS 直连     | ✅                          | ✅                              | ✅                       |
| jar /dex（普通）  | ✅ Dex2Jvm → URLClassLoader | ✅ DexClassLoader               | ✅ 端内 JVM                |
| Guard 加密源     | ✅ unidbg companion         | ✅ ART 直接吃 dex                  | ✅ Unicorn TCI 端内解密（仅 AArch64；ARM32 壳包、guard 站点转发除外） |
| drpy 规则 `.js` | ✅ Node worker              | ✅ QuickJS / node 载荷 drpy（装 Node 后默认 Node） | ✅ Node payload          |
| Park 源        | ✅ drpy 内置引擎                | ✅ node 载荷 `park-server`（19332） | ✅ 同载荷                   |
| `.py` 源       | ✅ pyrt                     | ✅ tv-python 模块（19351+）         | ✅ 内嵌 CPython            |
| 猫源 `.js.md5` | ✅ drpy 猫源引擎（Node Worker） | ✅ Node 载荷（x86_64 同包）+ 端内网关 | ✅ drpy 载荷（Node） |
| HGhubX 源包     | ✅ drpy 第三引擎（`hgx-engine.js`） | ✅ node 载荷 19332（与 Park 同端口） | ✅ drpy 载荷               |

> **TV 的 `.js` 有两条通道**（2026-12-11 起）：
> `policy.jsRuntime` → 端内 QuickJS（19381+）；`policy.drpyRuntimeAddr` →
> node 载荷里的 drpy（19342，端口由 `NodeService` 协商）。
> `policy.jsRuntimePrefer` 决定优先顺序，默认 `node`；低内存设备首次启动由网关写
> `quickjs`。只影响优先级，不是硬开关：
> - Node 优先：连不上 Node → 回落 QuickJS
> - QuickJS 优先：QuickJS 返回 `needsNode:true`（模块系统）→ 改发 Node
> - 超时 / 脚本报错不换引擎重试（避免双倍等待和抢 CPU，保护同进程弹幕）
>
> 未装 Node 运行时：`drpyRuntimeAddr` 为空，`.js` 全走 QuickJS；x86 设备没有
> QuickJS 的 `.so`，装 Node 后 `.js` 反而可用。

### 2.3 宿主全局覆盖（JS 源）

以 `docs/Fongmi兼容-差距与待办-2026-12-11.md` 的清单为准，不重复维护：



| 全局                                          | Node（PC/Docker/TV Node） | TV QuickJS        |
| ------------------------------------------- | ---- | ----------------- |
| `req` / `joinUrl` / `getProxy` / `CryptoJS` | ✅    | ✅                 |
| `pdfh` / `pdfa` / `pd`                      | ✅    | ✅（2026-12-11 补，`Parser.java`） |
| `md5`                                       | ✅    | ✅（`Crypto.md5`）  |
| `md5X` / `aesX` / `rsaX` / `desX`           | ✅    | ✅（`Crypto.java`，`desX` 只做 3DES，与 Fongmi 一致） |
| `req` 取二进制（`buffer`）                        | ✅    | ✅（`buffer=1` Uint8Array / `3` ArrayBuffer） |

### 2.4 缺口清单

> 下表按 1.5.8 基线列，**G2/G3/G6 已补齐**；
> **G1/G4/G5 暂缓**（高天流云源已过时、当前 5 仓 0 命中），遇到真实源再说。



| 编号  | 缺口                                 | 证据                                      | 影响                                  | 建议                                |
| --- | ---------------------------------- | --------------------------------------- | ----------------------------------- | --------------------------------- |
| G1  | CatVod 多文件 ESM（`import './lib/…'`） | 单文件 ESM / 裸 npm 已支持（Node）；相对路径多文件仍只认 `assets://`/白名单裸名；TV QuickJS 无模块系统 | 高天流云 `js.json` 298 站里 227 个是这种形态；当前 5 仓 0 命中 | **暂缓**（高天流云源已过时；遇到真实源再补相对路径加载） |
| G2  | TV 缺 `pdfh/pdfa/pd`                | Fongmi 交接文档                             | TV 上 Fongmi 类 `.js` 源大面积空           | ✅ 已补（`Parser.java`，真机验证） |
| G3  | `md5X/aesX/rsaX/desX` 两端都缺         | 同上                                      | 加密接口源不可用                            | ✅ 已补（Node `crypto` + `Crypto.java`，向量对拍） |
| G4  | XPath / XPathMac / XYQHiker 家族     | jar 缺类                                  | 社区包可能有；当前源包 0 命中                     | **暂缓**（遇到真实配置再补类/原生实现） |
| G5  | XBPQ 未启用 / 未实测                     | jar 有 `csp_XBPQ`，配置 0 启用                | 规则源生态少一块                            | **暂缓**（遇到启用 XBPQ 的配置再实测） |
| G6  | HGhubX v1 源包                       | 本文                                      | 新协议，生态私源为主                          | ✅ 已实现，见 §十（2026-12-11）            |
| G7  | GM userscript（WebView + jQuery）    | 无驱动层                                    | 少数源不可用                              | P4：暂不做                            |
| G8  | iOS Guard                          | 已实现（1.5.12，Unicorn TCI 解释执行）       | 仅 AArch64 访客；纯 ARM32 壳包、guard 站点转发 companion 仍不可用 | 剩余边界随真实壳包补 |
| G9  | TV x86\_64 无 QuickJS wrapper       | 只编了 arm64/armv7                         | 未装 Node 时 x86 模拟器 `.js` 不可用；装 Node 后走 drpy（同一份载荷，含 x86_64） | 已由 Node 通道兜住；QuickJS wrapper 不补 |
| G10 | 按源媒体处理（封面 AES-CBC、HLS PNG chunk）   | 只有通用图片代理                                | 个别源封面 / 播放列表解不开                     | 随源补                               |
| G11 | 账号 / 评论 / 榜单 / 图文类方法               | 前端无对应入口                                 | 即使宿主支持也用不上                          | 不做                                |

优先级（收益 ÷ 成本）：**G1 > G2 ≈ G3 > G4 > G5 > G6 > G9 > G7**。

## 三、HGhubX v1 的硬约束

只列会影响宿主的条目；字段全量以上游 `host.md` 为准。

### 3.1 包与清单



| 项                     | 约束                                                                    |
| --------------------- | --------------------------------------------------------------------- |
| 形态                    | `{schemaVersion:1, manifest:{…}, code:"…"}`，**一个包 = 一个源**             |
| `manifest.id`         | 反向域名式，稳定；站点 `api` 就是 `hgx:<id>`                                       |
| `manifest.apiVersion` | 字符串 `"1"`，与 `schemaVersion` 分开校验                                      |
| `manifest.version`    | semver，用于同 id 覆盖判断                                                    |
| `runtime`             | 目前只有 `{kind:"quickjs", entry:"inline"}`                               |
| `code`                | 内联源码，≤2 MiB                                                           |
| `network`             | `origins` / `mediaOrigins` / `publishOrigins`；`mode:"browser"` 为浏览器取页 |
| `capabilities`        | 声明式能力位，宿主可据此提前判 "不支持"                                                 |
| 签名                    | 可选 Ed25519 自签；v1 不验签，只记 `keyId`                                       |

### 3.2 宿主接口



| 接口                      | 语义                                                          | 猫窝实现                                         |
| ----------------------- | ----------------------------------------------------------- | -------------------------------------------- |
| `host.info`             | 包元信息、版本、运行模式                                                | 直接由 manifest 生成                              |
| `host.fetch(url, opts)` | **同步** HTTP；可带 cookie、重定向、base64                            | `sync-fetch`（移动端 `sync-http` worker 通道）+ 白名单 |
| `host.browserFetch`     | 隔离 WebView 取页，过挑战                                           | v1 **不实现**，导入期静态扫描标记不支持                      |
| `host.htmlQuery`        | CSS 选择器查询，返回受限节点                                            | `linkedom` 的 `parseHTML` + 上限裁剪              |
| `host.crypto`           | `sha256` / `randomBytes` / `base64` / AES-GCM / HMAC / ECDH | Node `crypto`                                |
| `host.storage`          | 每源 KV，64 键 / 单值 32 KiB                                      | `{appData}/hgx-state/<id>.json` + 配额         |
| `host.auth`             | 登录态存取                                                       | v1 不实现（无账号 UI）                               |

### 3.3 限额



| 项    | 值                 | 宿主怎么做                                  |
| ---- | ----------------- | -------------------------------------- |
| 单次调用 | 12 s（`init` 6 s）  | worker 看门狗，超时 terminate + 重建           |
| 内存   | 32 MiB            | `worker_threads` 的 `resourceLimits` 近似 |
| 响应   | 2 MiB             | 序列化后截断并报错，不静默                          |
| 请求体  | 256 KiB           | 入口校验                                   |
| 存储   | 64 键 / 32 KiB / 值 | 写入前校验，原子 rename                        |

### 3.4 与 CatVod 的三处语义差



1. **分类是静态的**：HGhubX 的分类来自 `manifest.capabilities.catalog.channels`，

   猫窝的分类来自 `home` 响应里的 `class[]`。引擎要把 channels 生成 `class[]`；

   没有 channels 时退化成一个 "最新"。

2. **详情不含播放地址**：`detail()` 只给 `episodes:[{ep_num,title,…}]`，

   地址要 `playback({id, ep})` 现取；猫窝要求 `detail` 一次给全 `vod_play_url`。

3. **ID 是数字、分页是对象**：`pagination:{page,pages,size,total}`，

   猫窝是 `{page,pagecount,limit,total,list}`，字符串 ID。

## 四、设计

### 4.1 拓扑



```
源镜像 packs/<repo>/hgx-sources/index.json + <id>.json
        │  导入时 syncHgxSources()（与 syncParkSources 同构）
        ▼
{appData}/hgx-sources/<id>.json
        │  站点 api = "hgx:<id>"
        ▼
ApiServer.call() → isScriptApi → callScriptRuntime（jsRuntime 或 hgxRuntimeAddr）
        ▼
drpy server.js / park-server.js  ── hgx: ──▶ hgx-engine.handle(id, action, body)
                                                  │
                                          hgx-host（fetch/htmlQuery/crypto/storage）
                                                  │
                                             上游站点
```

### 4.2 包注册与导入



* **配置字段**：源仓顶层加 `hgxSources`（与 `parkSources` 平级），值是 `{base}/hgx-sources`。

* **同步**：`syncHgxSources(base)` 读 `index.json`（文件名数组），逐个下载到

  `{appData}/hgx-sources/`，校验 `schemaVersion/apiVersion/id/code` 后落盘；

  失败只跳过该包，不阻断整次导入（与 Park 一致）。

* **去重**：同 `manifest.id` 比 `version`，高版本覆盖；同版本保留旧的并记一条日志。

* **站点记录**：`{"key":"<显示名>","name":"<显示名>","api":"hgx:<id>"}`。

  `type` 不参与判据（与现状一致，猫窝只看 `api` 形态）。

### 4.3 引擎与隔离



* `hgx-engine.js` 维护包缓存（读 `hgx-sources`）与**独立 worker 池**（默认 2 个），

  不复用 drpy 规则 worker：两者超时（6 s vs 12 s）、上下文生命周期不同。

* 每次调用在 worker 内 `vm.createContext` 新建上下文，注入 `host` 与**仅 ECMAScript 内建**；

  不暴露 `require/process/Buffer/fs/timers`。

* 超时由主线程看门狗负责：到点 `worker.terminate()` 并补一个新 worker，

  避免 `vm` 的 `timeout` 只能掐同步段、掐不住 `await` 之后的问题。

* 返回前统一 `JSON.stringify`：drpy 的 `send` 只吃字符串（Park 这里踩过）。

### 4.4 host shim



| 能力          | 实现要点                                                                                                         |
| ----------- | ------------------------------------------------------------------------------------------------------------ |
| `fetch`     | 默认 `sync-fetch`；移动端 `process.execPath` 不可执行时走 `sync-http` worker 通道（Park 已验证）                                |
| 重定向         | 手动跟随 ≤3 跳，**每跳都过白名单**；禁止降级到 http                                                                             |
| 私网          | 拒绝 RFC1918 /link-local/ `169.254.169.254` / `.local`                                                         |
| `htmlQuery` | `linkedom` 解析，最多返回 200 节点、单节点文本 8 KiB                                                                        |
| `crypto`    | `createHash('sha256')`、`randomBytes`、`createHmac`、`createCipheriv('aes-256-gcm')`、`createECDH('prime256v1')` |
| `storage`   | 读改写 + 原子 rename；键数 / 长度超限抛可读错误                                                                               |
| 超时          | fetch 单请求 8 s，整体 12 s                                                                                        |

### 4.5 动作映射



| 猫窝 action  | 入参（`ApiServer.callRaw`）                    | HGhubX 方法                                  | 出参转换                                |
| ---------- | ------------------------------------------ | ------------------------------------------ | ----------------------------------- |
| `home`     | `homeContent(true)`                        | `home({page:1,size})` + manifest channels  | `{class:[…], list:[…]}`             |
| `category` | `categoryContent(id, page, true, filters)` | `category({cate:id,page,size,order,sort})` | `{page,pagecount,limit,total,list}` |
| `search`   | `searchContent(wd, pg)`                    | `search({q:wd,page,size})`                 | `{list:[…]}`                        |
| `detail`   | `detailContent([id])`                      | `detail({id})`                             | `{list:[{vod_*}]}`，见 4.6            |
| `play`     | `playerContent(flag, id, flags)`           | `playback({id:videoId, ep})`               | `{parse:0,url,header}`              |

字段映射（`SourceVideoCard` → `vod_*`）：



| HGhubX                          | CatVod                           |
| ------------------------------- | -------------------------------- |
| `id`                            | `vod_id`（`String()`）             |
| `title`                         | `vod_name`                       |
| `cover`                         | `vod_pic`                        |
| `tags[]`                        | `vod_class` / `vod_tag`          |
| `score`                         | `vod_score`                      |
| `episode_count` / `is_finished` | `vod_remarks`（"更新至 N 集" / "已完结"） |
| `description`                   | `vod_content`                    |
| `author.name`                   | `vod_actor`（可选）                  |

### 4.6 播放地址的懒解析

猫窝前端 `PlayView.needsParse()` 的判据是 `parse===1 || url 不是 http`，

所以**占位地址必须是 http (s)**，否则会被误送去 `/api/parse`。



* `detail` 里每集写成 `第N集$https://hgx.invalid/<packId>/<videoId>/<ep>`；

  `.invalid` 是保留 TLD，永远解析不到，保证不会被真播。

* `play` 收到 `id` 后解析 path：`packId` 必须等于本站 `api` 的 id（防跨包），

  再调 `playback({id:videoId, ep})`，返回真实地址。

* `playCache` 以 `<packId>|<videoId>|<ep>` 为键，TTL 90 s（低于常见 HLS 令牌 2 min）；

  命中直接回，避免详情页点同一集重复打上游。

* 详情页**不预取**全部集地址：12 集就是 12 次上游请求，会把详情页拖到十几秒。

### 4.7 错误、健康与熔断



* 源脚本抛错 → `{"code":-1,"msg":"<可读原因>"}`；`ApiServer` 已有的

  `HealthRoutes.classify` 会把 "接口不支持 / 浏览器取页" 归到 `unsupported`，不累计源站失败。

* 导入期静态扫描：`network.mode === "browser"` 或源码含 `browserFetch` →

  站点标记 "需要浏览器取页，当前不可用"，宁可提前说清楚，不要每次调用超时。

* 慢源沿用 `markScriptSiteSlow` 的判据（撞满超时才降档，失败且过半不算），

  HPP 的超时值不同，阈值要按 12 s 单独给。

### 4.8 安全边界



* **白名单**：只允许 `manifest.network.origins` 中的 https 源；`fetch` 的每一跳都校验。

* **不验签**：v1 只记录 `keyId`，包的可信度等于源镜像的可信度；后续要验签再加。

* **不实现 browserFetch**：PC 后端没有 WebView，TV 有但跨进程桥成本高；

  这类源直接标不支持，等真有量再单独立项。

* **存储隔离**：一个包一个 JSON，路径由 `manifest.id` 白名单字符校验后拼接，防目录穿越。

### 4.9 各端载荷



| 端      | 要改的清单                                                      | 说明                                               |
| ------ | ---------------------------------------------------------- | ------------------------------------------------ |
| PC 插件  | `server/build-plugin-drpy.ps1` 的必需清单 + 顶层 `*.js` 全量复制 | `sync-http.js`、`sync-http-worker.js`、`park-*`、`hgx-*` 都有产物断言；漏 `sync-http` 会启动即崩 |
| Docker | `deploy/docker/Dockerfile.drpy`                            | 顶层 `*.js` 全量 COPY；`RUN test -f` 断言核心文件，少一个都构建失败 |
| fpk    | 与 PC 插件共用 drpy 包                                           | 随插件版本发布                                          |
| TV     | `client/apps/tv/build-drpy-payload.ps1` + `build-park-payload.ps1` | drpy/park 两个载荷都含 `sync-http*`；`hgx:` 与 `park:` 共用一个端口 |
| iOS    | `client/apps/ios/scripts/prepare-drpy-payload.sh`          | 顶层 `*.js` 全量复制 + 核心文件断言，已含 `sync-http*`、`park-*`、`hgx-*` |

Java 侧两处：`isScriptApi()` 加 `hgx:`；`callScriptRuntime()` 加

`hgxRuntimeAddr`（TV 由 `GatewayServer` 写 19332，PC/Docker 不写则回落 `jsRuntime`）。

### 4.10 与 Park 的差异



| 维度  | Park                          | HGhubX                              |
| --- | ----------------------------- | ----------------------------------- |
| 来源  | `park-sources/<key>.js` + 源镜像 | `hgx-sources/<id>.json`（含 manifest） |
| 执行  | 进程内、同步                        | worker 池 + 每调用新上下文，可异步              |
| DOM | `linkedom`                    | 同                                   |
| 网络  | `sync-fetch`                  | 同 + 按源白名单                           |
| 存储  | 有 store                       | 有，但配额更严                             |
| 播放  | detail 预取 + playCache         | 占位 URL 懒解析 + playCache              |
| 失败面 | 单文件脚本                         | manifest 校验 + 代码扫描 + 运行时            |

## 五、实施计划



| 阶段     | 内容                                             | 产出       | 估时       |
| ------ | ---------------------------------------------- | -------- | -------- |
| P0 数据面 | `hgxSources` 字段、`syncHgxSources`、包校验、`hgx:` 分派 | 导入后站点可见  | 1–1.5 人日 |
| P1 宿主  | `hgx-host`：fetch/htmlQuery/crypto/storage + 限额 | 单测通过     | 2–2.5 人日 |
| P2 映射  | 五个动作 + 字段映射 + 占位 URL/playCache                 | 端到端可播    | 1.5–2 人日 |
| P3 隔离  | worker 池、看门狗、健康分、错误分类                          | 死循环不拖垮进程 | 1–1.5 人日 |
| P4 四端  | 五处载荷 + TV 19332 路由 + 真机回归                      | 四端一致     | 1–1.5 人日 |

合计 **6.5–9 人日**（一人）。可选加项：签名验签 0.5 人日、封面解密 / HLS 解包 1–2 人日、

browserFetch 单独立项 3–5 人日。

## 六、测试与验收



1. **离线金标**：自写一个 `hgx-sources/demo-offline.json`（同一 schema、零网络、虚构内容），

   断言 `home/category/search/detail/play` 五个动作的结构与字段映射。

2. **本地 HTTP fixture**：起一个临时服务，提供分页列表、多集 m3u8、需要 header 的播放地址，

   验证懒解析、playCache 命中与过期。

3. **失败注入**：死循环（必须 12 s 被杀且 worker 重建）、超大响应（截断报错）、

   越权 origin（拒绝）、storage 超配额（可读错误）。

4. **端到端**：`dev-serve` 起临时实例，`/api/<site>/home|search|detail|play` 逐条断言；

   TV 用 `.76` 真机走 19332 载荷。

5. **门禁**：`npx vitest run` + `verify.ps1`；新增判据进 `tests/`，不靠手工。

## 七、风险与不做



| 风险                 | 说明                            | 缓解                                        |
| ------------------ | ----------------------------- | ----------------------------------------- |
| 协议还在演进             | 上游是 v1 草案，字段可能加               | 只实现 `schemaVersion/apiVersion` 稳定面，未知字段忽略 |
| 生态规模未知             | 源以私源为主，无公开索引                  | 先做 fixture + 1 个真实源，跑通再谈全量                |
| Node 与 QuickJS 语义差 | Node `vm` 比 QuickJS 宽松        | 只暴露 ECMAScript 内建；差异写进本文，不承诺 100% 等价      |
| 占位 URL 契约脆弱        | 前端若改 `needsParse` 判据会误送 parse | 加契约测试锁住 "hgx 占位地址不触发 parse"               |
| 同步 fetch 阻塞        | 单 worker 串行会排队                | 默认 2 worker + 队列上限，超限快速失败                 |
| 许可                 | 只按规范实现，不复制上游代码                | 接入前复核上游 LICENSE                           |

**明确不做**：独立容器 / 端口；把 HGhubX 翻成 drpy 规则；`browserFetch`；签名验签；

账号 / 评论 / 榜单 / 图文方法（前端没有入口）。

## 八、决策记录



* **ADR-01**：HGhubX v1 以 `drpy` 内第三引擎接入，不新增运行时。依据：Park 的

  `parkrt` 已被推翻；宿主原语可复用；发布面最少。

* **ADR-02**：详情页不预取播放地址，用 `https://hgx.invalid/...` 占位 + `play` 懒解析。

  依据：N 集 = N 次上游请求，详情页不可接受；占位必须是 http (s) 以避开 `needsParse`。

* **ADR-03**：`browserFetch` 与签名验签 v1 不做，导入期显式标记 "不支持"。

  依据：PC 后端无 WebView，跨端桥成本高于收益；自签只证明完整性，不解决信任源。

## 九、代码锚点



* 分派与导入：`ApiServer.java` 的 `call()`、`isScriptApi()`、`callScriptRuntime()`、

  `syncParkSources()`、导入处理里的 `parkSources` 分支。

* drpy 侧：`server/drpy/server.js` 的 `park:` 分支、`park-engine.js`、`park-host.js`。

* 移动端：`park-server.js`、`client/apps/tv/GatewayServer.java` 的 `parkRuntimeAddr` 发布、

  `client/apps/tv/build-park-payload.ps1`、`client/apps/ios/scripts/prepare-drpy-payload.sh`。

* 打包：`server/build-plugin-drpy.ps1`、`deploy/docker/Dockerfile.drpy`。

* 契约：`PlayView.needsParse()`、`api/playExtras.ts`。

* 相邻文档：[配置系统](./config-system.md)、[插件系统](./plugin-system.md)、

  [TV 接入](./tv-integration.md)、[iOS 运行时](./ios-runtime.md)。

## 十、实现记录（2026-12-11，G6 收口）

### 10.1 落点

| 层 | 文件 / 符号 | 说明 |
| --- | --- | --- |
| 引擎 | `server/drpy/hgx-engine.js` | 包缓存/校验、vm 上下文、五动作映射、占位 URL、playCache |
| 宿主 | `server/drpy/hgx-host.js` | `fetch` / `htmlQuery` / `crypto` / `storage` / `info` + 白名单与配额 |
| drpy 分派 | `server.js` 的 `hgx:` 分支；`park-server.js` 的 `hgx:` 分支 | 与 Park 同进程、同端口，不进规则 worker |
| 宿主路由 | `ApiServer.java` 的 `isScriptApi()` / `callScriptRuntime()` / `hgxRuntimeAddr()` / `syncHgxSources()` / 导入里的 `hgxSources` | `hgx:` 不可被当成相对路径补全 |
| 健康分类 | `HealthRoutes.java` 的 `classify()` | "需要浏览器取页" → `unsupported`，不累计源站故障 |
| 打包 | `build-plugin-drpy.ps1`、`Dockerfile.drpy`、`build-park-payload.ps1`、`prepare-drpy-payload.sh`、`drpy.manifest.json` | 五处载荷 + 环境变量 `HGXRT_SOURCES` / `HGXRT_STATE` / `HGXRT_SOURCE_BASE` |
| 测试 | `server/drpy/tests/hgx.test.mjs` + `tests/fixtures/hgx/demo.offline.json` | 23 条离线金标（五动作、字段映射、占位 URL、playCache、storage 持久、错误面） |

### 10.2 与设计稿的偏差（实测驱动，别再按设计稿改回去）

1. **动作超时 7 s，不是 12 s**。后端 `SCRIPT_RUNTIME_TIMEOUT_MS = 8 s`，引擎先超时
   才能回可读原因；`host.fetch` 单请求上限 6 s（同步 HTTP 阻塞在 C 层，`vm` 的
   timeout 掐不到它）。
2. **重定向终点不要求落在 `network.origins`**。实测黄果短剧（`com.zaka.hsck`）把
   `444.9949hsck.cc` 301 到 `444.abxck.cc`，按"每跳白名单"整包不可用；现在起点严格
   （必须是 origins + https），终点只要求 https / 非私网 / 无凭据。
   **但 301 到根路径会丢 query**：放行终点只救得了"以首页为入口"的动作（`home`），
   `search` / `detail` 这类参数化 URL 仍会被重定向成首页（表现为"搜什么都是首页列表"），
   必须由源包把 `BASE` 更新到新域 —— 这属于源侧维护，引擎不能替它猜域名。
3. **不自动调用 `init()`**。每次动作新建上下文，`init()` 里"写入 this 的状态"跨调用
   不存在；调用它只会白打一次上游。需要跨调用状态的包必须走 `host.storage`。
4. **没有独立 worker 池**。v1 的 `host.fetch` 是同步的，`vm.runInContext` 的 timeout
   在同步段有效；包代码里一旦出现死循环，超时能正常抛出。异步包（await + 长 await）
   才是 worker 看门狗的必要场景，等上游出现再加。
5. **`vm` 不是安全沙箱**。语法上看不到 `require/process/Buffer`，但仍能通过宿主对象
   的构造器摸回宿主 realm。v1 的信任前提是"源包可信度 = 源镜像可信度"（上游不验签），
   不可信包需要子进程隔离，单独立项。
6. **TV 走 node 载荷（19332），不走 QuickJS**。HGhubX 的 `host.fetch` 是同步接口，
   QuickJS 侧没有同步 HTTP 原语；`GatewayServer.ensureParkRuntime()` 因此同时写
   `hgxRuntimeAddr`。TV 载荷额外带 `sync-http.js` / `sync-http-worker.js`
   （没有 curl，`sync-fetch` 不可用时退到 worker_threads + fetch）。

### 10.3 已实测

* 离线金标 23/23；`npm test` 全绿（19 smoke + 19 worker + 44 compat + 23 hgx）。
* PC 端到端：`dev-serve` 临时实例导入带 `hgxSources` 的配置 → 包落到
  `{dataDir}/hgx-sources` → `/api/<site>/home|search|detail|play` 全部返回预期结构。
* 真实包 `com.zaka.hsck`（黄果短剧，用户提供）：**包里的域名已轮换**。原包写死的
  `444.9949hsck.cc` 现在 301 到 `https://444.abxck.cc/`（根路径，query 丢失）。按原包跑：
  `home` 50 条（重定向终点就是首页，碰巧能出）；`search` **无论关键词都返回首页那 50 条**
  （实测 `zzzzzz` 也是 50 条、id 与首页前 5 条完全相同 —— 假结果）；`detail` 的
  `/api.php/provide/vod/` 拿到首页 HTML，`JSON.parse` 直接抛错。
  把包内 `BASE` 改成 `https://444.abxck.cc` 后：14 个分类 / 首页 50 条（≈0.9–1.0 s）、
  `search` 短剧 3 条 / `zzzzzz` 0 条（≈0.86 s）、`detail` ≈0.84–2.0 s、`play` 取到
  `https://t27.cdn2020.com/.../index.m3u8`（Range 206），三步连跑 3 轮全通。
  **结论：引擎没问题，卡点在这个包写死的旧域名。**
* TV 真机（`.77`，`com.meow.tv.debug`）：`hgx:` 五动作全部通过（home/detail/play/search），
  且 `host.fetch` 在 Android 上可用（节点侧走 `sync-http` 的 worker 通道，实测
  `https://example.com` 返回 200/577B）。
* TV 真机跑**真实包**（`com.zaka.hsck`，换新域后的副本）：`home` 14 分类 / 50 条、
  `search`「短剧」3 条（0.98 s）、`detail` 1 集（0.73 s）、`play` 0.69 s 返回真实 m3u8；
  再用设备侧 `/api/proxy/stream` 拉该 m3u8，拿回 10 KB / 71 个分片 / `ENDLIST`
  —— 端到端可播，卡点只在源包域名。
* ★ 顺带修掉一个**升级回归**：`NodeService` 原来只在 `node-park/park-server.js`
  不存在时才解载荷 zip，导致引擎文件永远停在安装那一版 —— 新加的 `hgx:` 分支
  在节点侧不存在，`hgx:` 请求被 park 当站点 key，报「源不存在: <站点>」而 Java
  侧路由完全正常。现在每次启动都重解（0.81MB，<100ms），清空旧目录再写。

## 十一、红果短剧内置源（2026-12-18）

**结论：不新开运行时/引擎**（不做 park/HPP 协议引擎），把上游 `hongguo-web` v1.4.8
（MIT；v1.4.2 的 `thl-sign.js` GPL 区域已被上游删除，签名统一走 `medusa-v5.js`）vendored 进 `server/drpy/hongguo/`，由 Node 门面
`hongguo-cms.js` 暴露成苹果 CMS 接口，Java 侧当「内置站」直接复用 `CmsSource.invoke`。
PC/Docker/TV/iOS 四处都跑同一份门面，独立使用时复用现有 Node 能力（drpy 插件 / 端内
node 模块）。

> 2026-12-24 上游切到 Medusa-v5 签名链后，旧 v1.4.2 内核的列表/搜索仍可用，但详情/选集
> 返回空 data（点进红果短剧直接跳搜索页）；已同步到 v1.4.8 修复。同步上游时务必保留
> `UPSTREAM.md` 里的两处本地补丁：`core/keystore.js` 的 `HONGGUO_DATA_DIR`、以及
> `service/transcode.js` 对 `child_process` 的可选处理（nodejs-mobile 无子进程能力）。

### 11.1 落点

| 层 | 文件 / 符号 | 说明 |
| --- | --- | --- |
| 上游内核 | `server/drpy/hongguo/**` + `UPSTREAM.md` | 零第三方依赖，只用 Node 内置模块；`transcode.js` 对 `child_process` 可选（nodejs-mobile 无子进程能力时自动关闭 VVC 转码）。补丁：`core/keystore.js` 的 `KEYS_FILE` 认 `HONGGUO_DATA_DIR`；`util/http.js` 新增流式下载 `downloadToFile`（不把整集缓冲进堆）；`core/mp4.js` 新增 `decryptTrackCoop` / 异步协作式 `stripEncryption`（分块拷贝 + 每 ~6ms 让出事件循环 + AbortSignal）；`service/stream.js` 接流式落盘、协作解密/减壳、abort 清理半成品 |
| 门面 | `server/drpy/hongguo-cms.js`；`server.js` 在 POST 分发前调用 | `GET /hongguo/cms`（`ac=list/detail` + `wd`）、`GET /hongguo/stream?vid=&quality=&sid=&duration=`（Range/206/416）、`GET /hongguo/danmaku?sid=&vid=&duration=`（1.6.2：B 站式 XML，`X-Danmaku-Total` 为已返回条数）、`GET /hongguo/health`（轻量：不 ensureCore/不碰 keystore/不注册设备，只回报 `coreLoaded/version/busy`）；不校验 `DRPY_TOKEN`（只读、只收 `vid` 不收任意 URL，与 `/health` 同级公开面） |
| 流保护（P0） | `hongguo-cms.js` 顶部串流任务池 | 同 `vid|quality` 单飞共享任务；新任务按 `HONGGUO_STREAM_CONCURRENCY`（默认 1，1..4）限流；排队上限 `HONGGUO_STREAM_QUEUE_MAX`（默认 4，0..32），满则 503 + `Retry-After: 2`；同一任务全部等待者断开（换集/退出）才 Abort 上游下载/解密并清理半成品；落盘后 Range 只读盘 |
| 后端路由 | `ApiServer.java`：`BUILTIN_CMS`（`红果→/hongguo/cms`）、`isBuiltinCmsSite()` / `builtinCmsBase()` | 无配置 override 时 `sitesJson` 输出 `api:"builtin:hongguo"`；`siteVisible/siteImplemented` 恒真；`callInner` 把 `directApi` 指到 Node 运行时，缺 Node 时回可操作提示；`sitesJson` 稳定排序 **豆瓣→内置源（红果）→其余**；前端 `stores/app.ts` `sortedSites` 同样把内置源固定紧跟豆瓣第二（导入多源/包排序后也不变） |
| SSRF 与超时 | `ApiServer.java`：`isRuntimeOwnUrl()`、`handleStreamInner()`、`handleTranscode()`；`CmsSource.invoke(...,readMs)` + `READ_MS_OVERRIDE` | 仅对「scheme+host+port 精确等于运行时基址且路径以 `/hongguo/` 开头」的 URL 放行回环（不放行 drpy 其他回环端点）；运行时自有流首包等头 300s、正文 120s；`CmsSource.READ_MS` 恢复 6s，仅内置源经重载按调用传 `BUILTIN_CMS_READ_MS=15s`（不拖慢普通采集站） |
| 数据目录 | 显式 `HONGGUO_DATA_DIR`；未设时门面按 `MEOW_DRPY_STATE/PARKRT_SOURCES/HGXRT_STATE/HPPRT_STATE` 同级 `hongguo/` 推出 | PC 插件 manifest：`{appData}/data/hongguo`；Docker：`/data/hongguo`（compose 挂卷）；TV：`files/gateway/hongguo`；iOS：`Documents/gateway/hongguo`。必须持久，否则丢 device_id 触发上游重注册频控 |
| 各端路由 | TV `GatewayServer.ensureDrpyRuntime` 写 `policy.drpyRuntimeAddr`；iOS `NodeBridge.writeEngineRuntimes` 增加写 `drpyRuntimeAddr` | iOS 的 `policy.jsRuntime` 可能被对齐到 pyrt（19331），不写 `drpyRuntimeAddr` 时门面和流地址放行都会打错/被拒 |
| 打包 | `deploy/payloads/drpy.json`、`drpy.manifest.json`（0.2.1）、`Dockerfile.drpy`、TV `build-drpy-payload.ps1` + 重打 zip、iOS `prepare-drpy-payload.sh` | 各处整目录打包并断言 `hongguo-cms.js` + 内核入口 |
| 测试 | `server/drpy/tests/hongguo.test.mjs`（31 条离线金标，已进 `npm test`） | 桩 client/stream + 真 Res/Device/keystore：列表/probe/翻页/搜索/详情/Range/415/502/400/轻量 health/keystore 落盘位置/P0 单飞/并发排队 503/断连 abort/health 不被阻塞 |

### 11.2 已实测（2026-12-18）

* 离线 `node tests/hongguo.test.mjs`：31 passed / 0 failed（含 P0：轻量 health 不加载内核、同 vid 单飞、并发槽+队列满 503、等待者断开 abort 上游任务并让出槽位、挂起任务期间 /health 快速响应）。
* P0 模块级实测：`downloadToFile` 1MB 整包/302 重定向/中途 abort 后临时文件清理通过；`decryptTrackCoop` 预取消抛 `ABORT_ERR`；`stripEncryption` 异常布局回落 false。
* P0 真实网络端到端（门面独立起服务，`/hongguo/cms` 搜「凤影昭昭」→详情 60 集→首集 `/hongguo/stream` Range 0-4095）：**206 / 4096B / `bytes 0-4095/12575268`**（1.79s，流式下载+协作解密+减壳全通）。
* 真实网络 + 真实 Java ApiServer（drpy 19397、Java 19877，env `MEOW_JS_RUNTIME/MEOW_DRPY_RUNTIME`）：
  `/api/sites` 出现 `{"name":"红果短剧","api":"builtin:hongguo","key":"红果"}`；
  `home` 1.14s（6 分类）；`category latest:short_play` 24 条（命中缓存 18ms）；
  `search 重生` 4.50s / 20 条；`detail` 2.01s / 1000 集（首集流地址
  `http://127.0.0.1:19397/hongguo/stream?vid=…`）；`play` 8ms；再经
  `/api/proxy/stream?url=…` + `Range: bytes=0-2047` 返回 **206 / 2048B /
  Content-Range: bytes 0-2047/6039301**（3.75s，解密+减壳+串流全通）。
* 注：上游 `search` 实测 2–5s；P0 起 `CmsSource.READ_MS` 默认恢复 6s，仅内置源按调用用 15s 读超时（`BUILTIN_CMS_READ_MS`），TV 弱机余量更足且不拖慢普通采集站。门面仍有列表/详情短缓存（`HONGGUO_CACHE_MAX_FILES=8`）。
* TV 真机（`.78`，Android 16 / SM-S9210，release 1.5.14 APK，2026-12-18）：
  端内网关 `/api/sites` 含 `红果|builtin:hongguo|unsupported=false`；
  `/api/红果/home` 4.60s、`category` 18ms/24 条、`search 重生` 4.82s/20 条、
  `detail` 0.74s/1000 集、`play` 5ms、`/api/proxy/stream` Range **206 / 2048B /
  6039301B**（11.84s）；UI 站点下拉出现「红果短剧」，切站后首页、60 集详情页、
  点击「立即播放」出画面且逐帧推进正常。
* TV 真机复验 P0（同上 `.78`，重打并覆盖安装 release APK）：
  `/api/sites` 顺序 **Douban(豆瓣) → 红果(红果短剧/builtin:hongguo)**（红果 index=1）；
  端内 Node 门面 `/hongguo/health` 返回 `coreLoaded:true, busy:{active:0,queued:0,limit:1,queueMax:4}`；
  `/api/红果/home` 恢复 6 个分类 tab（首次紧贴启动时可能命中 60s 失败短缓存，过期后恢复）；
  新集（第 2 集，未缓存）直连 `/hongguo/stream` Range 0-2047 → **206 / 2048B /
  `bytes 0-2047/11952236`**（3.23s，TV 弱机上新流式下载+协作解密+减壳全通）。
* TV 踩坑（已修）：启动预热 `siteKeysForWarmup` 把内置红果也拿去 `instance()`，
  导致 `/api/sites` 被标 `unsupported`（`cannot load spider 红果`）。现在
  `siteKeysForWarmup` / `warmInstance` / `computeUnsupportedReasons` 均跳过内置源。

### 11.3 按集弹幕（1.6.2，2026-12-19）

* 门面新增 `GET /hongguo/danmaku?sid=<seriesId>&vid=<videoId>&duration=<ms>`：校验 `sid`/`vid`
  为 10–30 位数字，`duration` 缺省时按 `sid` 用 `Client.getEpisodes` 反查本集时长，再调
  `Client.fetchAllDanmaku(sid, vid, durationMs)` 拼成 B 站式 XML；响应头 `X-Danmaku-Total`
  写本次实际返回条数（上游时间窗只是采样页，不能把上游 `danmaku_count` 全集累计值当条数）。
  缺参/参数非法 400，上游失败 502；成功但无弹幕返回合法空 XML（200）。
* `detail` 拼出的 `/hongguo/stream` 地址追加 `sid` 与本集 `duration`（毫秒）；前端
  `client/apps/web/src/utils/hongguoDanmaku.ts` 的 `hongguoDanmakuUrlFromPlayUrl` 只识别
  `/hongguo/stream`（支持绝对 URL 与带 base 的相对 URL），同参改写成 `/hongguo/danmaku`；
  `resolveDirectDanmakuTarget` 把红果派生目标排在通用 `play.danmaku` 之前，`PlayView.vue`
  在切集/回看时按当前集重新派生，不会串集。
* 前端单测 `client/apps/web/tests/hongguo-danmaku-url.test.ts` 覆盖 URL 派生与优先级（7 条用例）；
  `server/drpy` 离线金标仍为 31 条（`npm test` 通过）。
* `.76` / `.77` TV 真机：`/hongguo/danmaku?sid=...&vid=...` 返回 200 XML（第三测试剧目 105 条），
  红果搜索/详情/播放无回归；iOS 真机尚未逐端验证。

## 十二、猫源 `.js.md5` Node 整包配置源（1.6.2，2026-12-19）

### 12.1 结论与边界

猫源（Fongmi / 猫影视 / 猫爪 / xiugou-tv 系）不是一份 `config.all.json`，而是**单个
`.js.md5` 入口**：`index.js.md5` → 校验 `index.js`（引导壳）→ 校验 `index.config.js`
→ 引导壳启动远程真身 bundle → 读取 bundle 的 `/config` 展开站点。实现**不新增 sidecar、
不加新端口**，作为 drpy 内置引擎（`cat-engine.js` + `cat-worker.js`）随现有 Node 运行时
发布；入口复用「设置 → 搜索与源」配置地址，导入预览 / 合并 / 冲突 / 备份语义不变。

### 12.2 落点

| 层 | 文件 / 符号 | 说明 |
| --- | --- | --- |
| 引擎 | `server/drpy/cat-engine.js`、`server/drpy/cat-worker.js` | `importSource(url)` 下载校验并读 `/config`；每个源版本一个 `worker_threads` Worker，只监听 `127.0.0.1` 随机端口；`home/category/search/detail/play` 映射为 bundle HTTP 路由；profile 持久化在 `CATRT_DATA/sources/<id>/state/` |
| 配置展开 | `cat-engine.js` `buildCatConfigDoc` / `ApiServer.java` | 站点 `api` 统一为 `cat:node`，`key` 前缀 `cat_<sha256(entryUrl)[:12]>_`；`ext` 携带 `{bundleUrl,md5,configMd5,route,siteExt}`；源没有配置页时附加 `@settings`「猫源配置中心」伪站点 |
| 宿主分派 | `ApiServer.java` `isScriptApi()` / `callScriptRuntime()` / `catRuntimeAddr()` / `isCatSourceUrl()` / `handleCatProxy()` | `cat:` 走 Node 猫源运行时（优先 `drpyRuntimeAddr`，回落非 QuickJS 的 `jsRuntime` → `hgxRuntimeAddr` → `parkRuntimeAddr`）；`/api/config/import` 与探测端点识别 `.js.md5` 入口；`/api/cat/proxy` 只允许回环 `http://127.0.0.1:<port>/spider/...`，透传 Range / If-Range / Accept / User-Agent |
| 导入/代理路由 | `server/drpy/server.js`、`park-server.js` | `POST /cat/import` 供后端预览/导入；`GET /cat/proxy` 同源转发媒体；drpy 不可用时回落到 19332 同载荷 |
| 容量与超时 | `CATRT_DATA`（默认系统临时目录 `meow-catnode`，各端显式注入） | `CATRT_MAX_SOURCES` 默认 2（按最近使用淘汰，淘汰时 terminate Worker）；`CATRT_BOOT_TIMEOUT_MS` 90s、`CATRT_ACTION_TIMEOUT_MS` 6.5s、`CATRT_IMPORT_TIMEOUT_MS` 30s；脚本单文件上限 12 MiB、配置 4 MiB；bundle 单次响应上限 24 MiB |
| 安全与隔离 | `cat-worker.js` | Worker 屏蔽 bundle 的 console 输出、强制其内部 `net.Server.listen` 只绑 `127.0.0.1` 随机端口；cwd/网卡按源 id 隔离；响应超限/非 JSON/HTTP 非 2xx 转可读错误，不会把半截配置写入 `config.sites.json` |
| 各端打包 | `deploy/payloads/drpy.json`、`deploy/payloads/park.json`、`client/apps/tv/build-drpy-payload.ps1`、`build-park-payload.ps1`、`client/apps/ios/scripts/prepare-drpy-payload.sh`、`server/build-plugin-drpy.ps1`、`Dockerfile.drpy` | `*-engine.js` / `*-worker.js` 随 drpy 与 park 载荷打包（TV 与 iOS 的 Node 载荷均含 `cat-engine.js` + `cat-worker.js`）；`drpy.manifest.json` 0.2.3；PC 插件写 `CATRT_DATA={appData}/data/catnode` |
| 数据目录 | 各端注入 `CATRT_DATA` | PC：`{appData}/data/catnode`；Docker：`/data/catnode`（compose 挂卷）；TV：`files/gateway/catnode`；iOS：`Documents/gateway/catnode` |
| 测试与实测 | `server/drpy` 现有测试 + 1.6.2 真机验收 | 未单列猫源离线金标；`.76` MuMu TV（1.6.2 / Node 18.20.4.602）实测：预览 95 个猫源站点、合并导入 1.07s、总站点 44→139；`manjuhongguo` 搜索 5 条 / 详情 122 集 / 播放 5 个清晰度；`/api/cat/proxy` Range 206；TV WebView `readyState=4` 出画，升级 Node 602 后复验通过；原有 44 站与 `Douban` / `红果` 无回归 |

### 12.3 实测注意事项

* `.76` / `.77` 对测试猫源域名的 DNS 解析失败（`getaddrinfo ENOTFOUND`），主机可解析且
  真实入口 4 个文件与同内容 HTTP 镜像 MD5 一致；这只说明设备 DNS/网络限制，不代表引擎绕过
  了网络可达性要求。真实用户遇到时应检查网络 / DNS / 代理，失败时导入不会写入半截配置。
* 猫源 `/config` 里未启用的站点会被跳过；多个猫源同时导入时 `cat_` 前缀避免站点 key 冲突。
* 同一 Node 进程最多同时常驻 `CATRT_MAX_SOURCES` 个猫源版本，切站或搜索大量猫源时其余源按
  LRU 退出，下次访问需重新启动 Worker（首次启动可能等待数百毫秒到数秒）。

### 12.4 相邻文档

* [配置系统](./config-system.md) · [API 契约](./api-contract.md) · [架构](./architecture.md)
* [数据与状态](./data-state.md) · [Docker 部署](./docker.md) · [TV 接入](./tv-integration.md) · [iOS 运行时](./ios-runtime.md)

## 十三、B 站内置源（`bili:`，2026-12-23）

### 13.1 结论与配置

独立 `bili:` 源引擎随 drpy Node 运行时发布，不新增端口/插件，也不复制 BBLLTV（MITNC-1.0）；
接口实现参考 PiliPlus（GPL-3.0）与 newBV（MIT）的 Web 端公开接口。

**站点已经是内置源**（与红果一样不用导入配置）：`ApiServer` 启动时把 key=`bili`、name=`哔哩哔哩`、
api=`bili:bili` 写进内置站点基线（`BUILTIN_BILI_KEY` / `isBuiltinBiliSite`）；`/api/sites` 自动返回，
`call()` 直接走 `callScriptRuntime(site, "bili:bili", action, body)`。旧版手工导入的 `bili:` 配置会从
`sitesJson()` / `implementedSiteKeys()` 自动去重，不会出现两个 B 站入口；`/api/config/import` 也不会把
`bili:` 前缀补成配置相对地址。后续如需拆成 `danmu_api` 式独立下载载荷，再从这里拆出。
TV/Node 载荷（`node-payload-drpy.zip` 与 `node-payload-park.zip`）都包含 `bili-engine.js` /
`bili-host.js` / `bili-api.js`。

### 13.2 首页分类与自定义动作

首页胶囊（开源应用式菜单索引）：**配置**（伪胶囊 `type_id=__bili_account__`，首页/分类页选中
逻辑会跳过它，点击打开账号弹层）、推荐、热门、每周必看、入站必刷、排行榜、分区、动态、番剧、影视、直播、追番、收藏、历史、稍后再看。
`filters` 给 `分区`（`rid`）、`追番`（`type=1..6`）、`番剧`（`season_type=1/4`）、`影视`（`season_type=2/3/5/7`）使用；
`收藏` 的筛选组在前端切到该胶囊时通过 `fav_folders` 动态拉取收藏夹列表（横向胶囊）。筛选统一放在分类胶囊下方，
**横向胶囊行**（不是左侧竖栏），TV 方向键聚焦时自动把当前项滚到该行可视区中间。
历史/动态/收藏/追番/稍后再看未登录时返回可读的登录提示，不使用无意义重试；`动态` 的纯文字动态用
`vod_id=dyn:<id>` 打开正文详情，`直播` 用 `vod_id=live:<roomid>`。
历史/稍后再看列表条目携带 `bili_kid` / `bili_biz` / `bili_aid`，首页在该分类显示「可逐条移除 / 清空」工具栏
（清空带 TV 焦点确认弹层）；单 P 视频 `part` 为 UUID 时回落显示视频标题。

搜索（仅当前站点=B 站时）在搜索态显示细分筛选横向胶囊：类型（综合/视频/番剧/影视/直播）、排序
（综合/最多播放/最新发布/最多弹幕/最多收藏）与时长（全部/10分钟以下/10-30/30-60/60分钟以上），
透传 `/x/web-interface/wbi/search/type` 的 `search_type/order/duration`。

| 动作 | 说明 |
|---|---|
| `home` / `category` / `search` / `detail` / `play` | CatVod 五动作；UGC `vod_id=BV...`，PGC `vod_id=ss<season_id>`，单集占位 `bili:ugc:<bvid>:<cid>:<aid>`、`bili:pgc:<ep_id>:<cid>:<bvid>`、`bili:live:<roomid>`；PGC 详情把 `section`（预告/PV/花絮）作为 `$$$` 额外线路追加；UGC 详情把 `ugc_season` 合集作为 `$$$` 额外线路追加，并带 `bili_mid` |
| `account` | `op=status / qr_generate / qr_poll / set_cookie / logout / set_config`；扫码走 passport web qrcode，Cookie 落 `BILI_DATA_DIR/cookie.txt` 并同步 `pan-cookies.json` 的 `bili` 项；不写日志 |
| `comments` | UGC 用视频 aid、PGC 用第一集 aid 作为 `oid`，WBI `/x/v2/reply/wbi/main` 游标分页（游客也能拿 20 条），旧版 `/x/v2/reply` 兜底 |
| `replies` | `/x/v2/reply/reply` 楼中楼展开，按 `root`（主评论 rpid）+ `page` 分 20 条翻页 |
| `related` | UGC 走 `/x/web-interface/archive/related`（单页约 40 条，保留前 40，`BILI_RELATED_LIMIT`）；PGC（`ss<season_id>` / `ep<ep_id>`）走 `/pgc/view/web/season` 的 `seasons[]` 取同系列其他季（排除当前季，最多 12 条）；详情页与播放页相关推荐共用 |
| `fav_folders` | 当前账号收藏夹列表（`/x/v3/fav/folder/created/list-all`），供首页收藏筛选胶囊使用 |
| `space` | UP 主投稿列表（WBI `/x/space/wbi/arc/search`），UP 主空间页 `SpaceView` 展示头像/等级/签名/粉丝关注、关注按钮、投稿列表与排序分页 |
| `space_info` | UP 主空间资料（WBI `/x/space/wbi/acc/info` + `/x/relation/stat` + `/x/relation`，失败回落 `/x/web-interface/card`） |
| `like` / `coin` / `favorite` / `follow` / `triple` | 写操作：点赞/取消、投币、收藏/取消（可指定收藏夹 `media_id`，取消不指定时合并清全部收藏夹）、关注/取关、一键三连；表单 POST + `csrf=bili_jct`，需登录 |
| `comment_add` | 发评论（`/x/v2/reply/add`），支持 `{root,parent}` 发楼中楼回复（有 `parent` 时缺 `root` 报错）；需登录 |
| `comment_like` / `comment_del` / `comment_report` | 评论点赞/取消（`/x/v2/reply/action`）、删除（`/x/v2/reply/del`）、举报（`/x/v2/reply/report`，11 种原因）；需登录 |
| `danmaku_send` / `danmaku_recall` / `danmaku_report` | 发弹幕（`/x/v2/dm/post`，返回 `dmid`）、撤回（`/x/dm/recall`）、举报（`/x/dm/report/add`，原因 1–12）；需登录 |
| `history_del` / `history_clear` | 历史记录逐条删除（`/x/web-interface/history/delete`，kid 可由 kid/aid/bvid/ss 推导）与清空；需登录 |
| `later_add` / `later_del` / `later_clear` | 稍后再看加入（`/x/v2/history/toview/add`，aid 可由 bvid 解析）、移除、清空；需登录 |

设备指纹自举：写接口缺少 `buvid3` 时会请求 `/x/frontend/finger/spi` 取 `b_3/b_4`，补齐
`buvid3/buvid4/b_nut` 后经 `saveCookie` 持久化，`account status` 返回 `buvidReady`。实测 `coin` 对少数视频仍可能返回
`-401 非法访问`（补齐指纹后依旧，属视频/账号侧风控差异），另一视频投币成功；不要据此声称所有视频投币都已修复。

### 13.3 播放 / 弹幕路由

* `play` 返回 DASH MPD 相对地址 `/api/bili/mpd?type=mpd&kind=ugc|pgc&qn=...`、弹幕
  `/api/bili/danmaku?cid=...` 以及字幕轨 `/api/bili/subtitle?url=...`（B 站字幕 JSON 转 WebVTT）；
  直播 `play` 返回 `/api/bili/live?url=...`（HLS 清单改写分片/密钥走 `/api/proxy/stream`，仅限 B 站 CDN）。
  有数据时还附带 `highlights`（`/x/player/wbi/v2` `view_points` type=1，最多 60 段）、`energy`（PBP 高能曲线）
  与 `skips`（官方片头片尾，毫秒段）。
  DASH 请求固定用 `qn=127` 拉完整画质阶梯，`qualities` 返回全部可用档位；默认 `url` 仍按账号 `preferQn`
  （`auto=80`，否则配置值）取最高可用 ≤ 配置档。前端切档保留当前播放位置，从该位置继续。
  无 DASH 时回落 `durl` 代理。
* 宿主 `/api/bili/mpd`、`/api/bili/danmaku`、`/api/bili/live`、`/api/bili/subtitle` 转发到 Node 运行时对应路径
  （`biliRuntimeAddr()`：`drpyRuntimeAddr → hgxRuntimeAddr → parkRuntimeAddr → 非 QuickJS jsRuntime`）。
  弹幕直取在 `handleDanmakuDirect` 里识别 `/api/bili/` 后直接取 XML，预取接口直接 skipped。
* MPD 默认只保留 AVC 视频各档最高码率与最高码率 AAC 音频（可在账号弹层切换 `auto/avc/hevc/av1`，指定编码无片源时
  回落 AVC），`SegmentBase` 透传；**每个画质 URL 的 MPD 只输出 `qn` 对应档位本身**（不再把 `≤qn` 整条阶梯放进
  同一个 MPD，避免 dash.js ABR 自动切档造成画质标记不准/切档卡顿）；`BaseURL` 用相对
  `../proxy/stream?url=...&referer=https%3A%2F%2Fwww.bilibili.com&ua=...`，兼容根路径与 fnOS 前缀。
* MuMu TV 模拟器花屏排查：B 站浮层面板移除 `backdrop-blur-xl` 后，播放过程中打开 B 菜单/弹幕管理不再整块绿屏；
  但部分视频（如 4:3 960x720 的 `BV1Lo1uBNEFC`）在 MuMu 上仍会偶发绿屏（已用 ffmpeg 抽帧确认源视频正常；
  DASH 与渐进 MP4 均可复现，疑似模拟器 WebView/OMX 解码 surface 问题，真机待验证）。
* 修复 `sync-http-worker.js` 对 B 站弹幕 `/x/v1/dm/list.so` 的 `Content-Encoding: deflate`
  （实际为 raw deflate）的解压兜底，否则 TV/iOS worker 通道拿到压缩字节 → 空弹幕。

### 13.4 环境变量与前端

* `BILI_DATA_DIR`：drpy 插件 manifest 写 `{appData}/data/bili`；Docker `ENV BILI_DATA_DIR=/data/bili`
  并挂 `/data/bili`；TV `meow-entry.cjs` 默认 `gateway/bili`；iOS `NodeBridge.swift` 设
  `Documents/gateway/bili`。
* TV 临时目录：Android TV 没有可写 `/tmp`，`NodeService.boot()` 在 `api.startProcess()` 前用 `Os.setenv` 注入 `TMPDIR/TMP/TEMP/MEOW_SYNC_HTTP_TMP` 到 `files/gateway/tmp`，`meow-entry.cjs` 加载引擎前也 envDefault；`sync-http.js` 的 `ensureTmpDir()` 探测可写目录，worker 写结果失败或主线程读不到结果时显式抛错，不再静默返回空 body（投影仪 B 站源故障根因）。
* 前端：`HomeView` 拦截伪胶囊打开 `components/bili/BiliAccountDialog.vue`（扫码/手动 Cookie/退出/
  画质、编码与评论排序配置，Teleport + `data-tv-scope` + 返回键接管）；分类下筛选为横向胶囊行（收藏夹动态拉取）；
  `CategoryView` 过滤伪胶囊；`DetailView` 为 `bili:` 源懒加载评论区（最热/最新、加载更多、楼中楼预览/展开全部回复、
  只看 UP、超 180 字评论折叠/展开）、发评论、顶层与楼中楼每条评论的「赞/已赞」「回复」「举报」与自己的评论「删除」
  （删除/举报均有确认/原因弹层，`data-tv-scope` + `data-tv-keep-open` + 返回键关闭）、行内回复框（`{root,parent}`
  提交，`Escape` 关闭后延迟把焦点归还对应回复按钮）、B 站互动按钮（点赞/投币/一键三连/收藏夹选择弹层/稍后再看/
  关注 UP/进入空间）、UP 主更多视频与相关推荐（UGC）；`SpaceView`（`/space/:mid`）展示 UP 主完整空间资料与投稿；
  `SearchView` 当前站点为 B 站时展示细分筛选横向胶囊。
* `PlayView`/`VideoPlayer` 直取 `/api/bili/subtitle` 的 WebVTT 字幕。B 站专属能力用 `isBiliPlay`
  （站点 api 以 `bili:` 开头或 `builtin:bili`）门禁，其他源不渲染。入口在播放器底栏「弹」开关左侧：
  `VideoPlayer` 新增 `#bar-extra` 插槽，`PlayView` 放一个粉色 B 图标按钮；点开是 B 站专属下拉菜单
  （哔哩哔哩：播放画质〔显示当前档位〕、字幕〔多轨时〕、弹幕设置、发弹幕、弹幕管理、一键三连、视频信息、
  相关推荐、自动连播、B站片头片尾〔存在官方标记时〕、缓存本集/整季按可用性显示）。子面板锚在底栏上方
  `bottom-[4.25rem] right-3`：画质面板（当前档位 `data-tv-first`、切换保进度并持久化 `quality`、切档后延迟把焦点
  钉回 B 图标）；发弹幕面板（滚动/顶部/底部、7 种颜色、当前进度、提交时按实际播放秒数发送，最近发送列表 2 分钟内可
  撤回）；弹幕管理面板（「我发送的」/「举报弹幕」页签，举报列表按当前播放时间距离排序取 XML 里的 dmid，12 种原因，
  TV 焦点在切页签/选条目后重新钉住）。底栏会随 5s 无操作自动隐藏，关闭面板/切档后先调用
  `VideoPlayer` 暴露的 `wake()` 唤回底栏，再把焦点钉回 `[data-bili-menu-toggle]`（B 图标），否则隐藏态下
  tv-nav 的 `items()` 会过滤掉该按钮、焦点退回暂停键。播放页壳层有 `__meowTvKeyOwner`，遥控 OK 走 `tgt.click()`
  不经过 `tv-nav` 的 `enter()`，所以弹幕输入框自己在 `detail===0` 的 TV 点击里调用
  `window.meowTv.inputText`；`DetailView` 的回复框仍走 `data-tv-native-input`。面板挂
  `data-tv-keep-open`（`tv-nav.js` 新增支持）避免 `data-tv-scope` 20s 空闲自动派发 `Escape` 把回复/弹幕面板收起；
  菜单与浮层互斥，并共用 `__meowTvConsumeBack` 返回链（先关浮层再走页面返回）。
* 封面提速：`normalizePic()` 给 B 站 `hdslb.com` / `biliimg.com` 的 `/bfs/archive/` 与 `/bfs/live/` 封面自动追加 CDN 缩略图后缀
  `@960w_540h_1c.webp`（实测单张 589KB/351ms → 73KB；原图直拉首屏多张易把电视本地图片代理占满），头像 `/bfs/face/` 保持原图；
  本地 `PosterStore` 缓存键也随之变为缩略图地址。
* 账号弹层配置项：常用画质（自动/1080P/720P/480P/360P）直接展示；高级设置用 `SettingsAdvanced` 折叠（更多画质档位
  8K/杜比视界/HDR/4K/1080P60/1080P+、视频编码 `auto/avc/hevc/av1`、评论区默认排序 `1 最热 / 0 最新`），
  不再在底部重复放「刷新登录状态」；保存到 `BILI_DATA_DIR/config.json`。
* 设置 → 外观 → 首页源下拉：统一管理豆瓣/红果/B站三个内置源的开关与显示顺序（`showDoubanSource` /
  `showHongguoSource` / `showBiliSource` 与 `homeSourceOrder`，默认全开、顺序 `豆瓣→红果→B站`，存 `meow.prefs`
  并同步到 `SYNCED_PREF_KEYS` / `STATE_PREFS_SYNC`）。设置页每行有序号、上移/下移（TV 焦点重钉
  `data-home-source-move`）和 Toggle；`AppHeader` 的源下拉按开关过滤并按顺序重排内置源，监听 `meow:prefs`，
  关闭当前站点时自动回落到第一个可见源并 `setCurrent`。关闭只隐藏入口并避免停留在该源，不删除历史/收藏数据。
* 2026-12-24 补全（详情/评论/首页/空间/历史）：
  - 详情互动栏显示点赞/投币/收藏/分享数量，`interact_state` 初始化已赞/已投币/已收藏；「更多」含复制链接、分享、
    不感兴趣（本地屏蔽并从推荐流隐藏）与举报视频（`video_report` 走 B 站稿件投诉接口）；
  - 评论支持置顶徽标、评论图片展示、「只看带图」筛选、表情与 @ 用户快捷插入；排序/只看UP/加载更多沿用原实现；
  - 首页新增「每周必看」「入站必刷」「排行榜」分类，推荐流「换一换」带 `_fresh` 触发刷新；搜索页当前为 B 站时
    显示联想词（`search_suggest`）；
  - `SpaceView` 新增「动态」「合集·系列」页签、空间内搜索与「我的关注」入口；`FollowingView`（`/bili/following`）
    支持关注列表分页与取消关注（`space_dynamics` / `space_collections` / `following_list`）；
  - 历史/稍后再看管理支持多选/全选批量移除、按 UP 与时间筛选；播放页 UGC 每 15 秒（及结束/切集）调用
    `history_report` 上报观看进度。
* 2026-12-24 播放页进阶（3/4/8）：
  - 弹幕设置复用 `VideoPlayer` 现有 dm 面板（`openDanmakuSettings()`，右侧锚定）；`prefs.danmakuTypes` 新增滚动/顶部/底部
    显示类型多选过滤（mode 5 顶部、4 底部，其余滚动），切换立即重过滤当前弹幕，不另建弹幕引擎；
  - 多语言字幕：`VideoPlayer` 支持 `subs` 多轨切换（`setSubtitleTrack` / `disableSubtitle` / `subtitle-change`），
    B 菜单「字幕」打开语言选择面板（可关闭字幕）；`play` 返回 UGC 的 `bvid/cid/aid`，裸 `BV` 页也能识别为 B 站 UGC；
  - 相关推荐 / 自动连播：UGC 自动拉取 `related` 面板（最多 40 条，播放页底栏上方横向卡片轨道 `bili-related-rail`，`data-tv-scroll` + `overflow-x-auto`，电视左右键逐卡移焦并由 tv-nav 自动横滚；点击整页跳转到新 BV 播放）；播完无下一集时
    按全局 `autoNextMode` 跳转或倒计时相关推荐，`meow.bili.autonext.v1` 开关持久化；
  - 缓存/下载复用现有片库缓存队列：`ApiServer.isOwnCacheProxyUrl` 放行本机 `/api/bili/mpd` 与 `/api/proxy/stream`；
    缓存弹幕识别 `/api/bili/danmaku` 直取（`source=bilibili`）。B 菜单提供「缓存本集 / 缓存整季」，实测 MPD+弹幕
    （`BV18w41197u8`：2 文件 1.9MB + 120 条弹幕）可完成离线缓存。
* 2026-12-24 播放页增强（续）：
  - B 站多 P / 合集接入原底栏：`PlayView.ensurePlaylist()` 在只有单集占位时用 detail 返回的剧集表替换，
    `currentIndex` 支持按 `bvid+cid` / PGC `ep` 对齐；相关推荐/历史裸 BV 也能显示上一集/下一集和原「选集」面板。
  - 一键三连改为居中弹框：分别「点赞 / 投币 / 收藏 / 一键三连」，复用 `likeBiliVideo` / `coinBiliVideo` /
    `favoriteBiliVideo` / `tripleBiliVideo` 与 `fetchBiliInteractState`，显示当前已操作状态。
  - 遥控器在控制栏可见且已有焦点时再次按下键：仅 B 站 UGC 通过 `VideoPlayer` 的 `down-again` 事件打开「更多推荐」
    （`tv-nav.js` 的 `__meowTvDownFocused` 钩子，其他源不生效）。`biliRelatedFromMenu` 区分入口：B 菜单进入的面板返回仍回 B 菜单；下键快捷进入关闭后回播放主按钮且不重开 B 菜单。B 站浮层打开时 `VideoPlayer.onKey` 直接让权给 tv-nav，不抢左右键。
  - Chromium 66 兼容：面板定位必须用物理 `left-3 right-3`，不能写 `inset-x-3`（Tailwind v4 会编译成 `inset-inline`，投影仪 Chrome 66 不识别，面板会撑到全部卡片总宽、轨道 clientWidth===scrollWidth 不产生横向滚动，表现为右键翻不过去）。
  - B 菜单「视频信息」抽屉：展示简介（可折叠）、UP/发布时间/分区、互动计数、标签与热门评论前 6 条，并可跳转详情页看全部评论。
  - B 站弹幕增强（复用同一 dm 面板，仅 `biliPlay` 显示）：字幕防挡（有字幕时弹幕区域压到上方 72%）、屏蔽彩色弹幕、
    屏蔽超过 30 字的长弹幕；XML p 第 9 项是权重（0–10），见下方权重过滤。
  - 回归修复：设置页首页源开关同步到 TV 手机推送页（PushServer）并补 homeSourceOrder 豁免说明；HomeView 保持首屏一次性替换、
    海报 eager/priority 约定与左右滑越界判据；Following/Space/PlayView 改用 `--fs-lg` 字号 token；SettingsView 禁用态统一 40%。
  - 收尾修复：B 菜单/画质/发弹幕/三连弹框加 `max-h + overflow-y-auto`（对齐底栏更多弹框，遥控器方向键自动滚动）；
    B 菜单顺序调整为 播放画质→字幕→弹幕设置→发弹幕/弹幕管理/一键三连→视频信息→相关推荐→自动连播→B站片头片尾→缓存；
    PGC 视频信息抽屉用 `ep` 详情 + season id 评论；裸 BV 播放缓存键不再共用、MPD 地址补全 `bvid/cid/aid`、
    相关推荐跳转改用 `P1` 并随切集刷新标题；聚合搜索放行 B 站 BV/av 号精确匹配。
    实机验证：自动连播倒计时跳转、相关推荐标题刷新、缓存离线播放（`离线播放（本机缓存）`）、字幕关闭、
    PGC 信息抽屉/评论、`合集：步步成诗` 选集切换标题、缓存整季批量入队。
* 2026-12-24 晚间收尾（官方片头片尾 / 高能 / 续播 / 编码 / 权重 / PGC 相关推荐）：
  - 官方片头片尾：`play` 合并 `/x/player/wbi/v2` `view_points` type=3 与 PGC `/pgc/view/web/season`
    `episodes[].skip.op/ed`（秒→毫秒、去重），最多 4 段放进 `skips`；`skipWindowFrom` 保留非 0 `openingStart`
    （PGC 冷开场不误剪）。前端不再弹独立的「是否沿用」，统一并入现有跳过条；B 弹框提供
    「B站片头片尾：接收 / 不接收」开关（`prefs.biliOfficialSkip`，默认接收；关闭时 `spiderSkip` 清零，
    其他源与手动/全局标记不受影响；开启时按每集真实官方时间生效）。
  - 高能进度条：`VideoPlayer` 在 B 站播放时用 `dmHeat` 的 `highEnergyCurveData` / `highEnergyHeatData`
    优先渲染 `play.energy` / `play.highlights` 高能曲线，替换普通弹幕热力密度带。
  - 续播提示落点：`scheduleBiliResumeSeek` / `maybeGuardBiliResume` 在目标前持续补 seek（最多 4 次，30 秒超时）；
    `pendingResumeTip` 仅当进度真正落到目标 10 秒内（短目标按 20% 容差）后才显示「已从 X 继续播放」，
    再把 TV 焦点钉到提示条「从头开始」；未落点不提前弹提示。
  - 画质/编码：`utils/biliCodec.ts` 的 `filterBiliQualities` 按 `detectCodecCaps()` 过滤设备解不了的档位，
    播放失败用 `nextLowerBiliQuality` 自动降档；编码选项仍按账号配置。
  - 弹幕权重：XML `<d p>` 第 9 项（或 `w` 属性）解析为 `weight`（0–10）；`prefs.biliDmMinWeight`
    在 B 站弹幕增强面板提供「屏蔽等级」（全部 / ≥3 / ≥5 / ≥7 / ≥9）。
  - PGC 相关推荐：`related(ss.../ep...)` 返回同系列 `seasons[]`，详情页与播放页 B 菜单均可跳转其他季。
  - 长按 OK 一键三连：TV 壳 `MainActivity` 550ms 长按钩子只对 B 站播放页触发三连，短按仍走正常 OK 焦点点击。
* 单测：`server/drpy/tests/bili.test.mjs`（WBI 向量、Cookie 解析、MPD/编码与单档位输出、QR 轮询、URLSearchParams、直播 HLS、
  字幕 VTT、PGC 预告线路、历史/动态/稍后再看、收藏/追番/UP 主/合集、搜索细分筛选、互动写操作（含评论回复/点赞/删除/举报、
  弹幕发送 `rnd`/撤回/举报）、三连、历史/稍后再看管理、空间信息与风控文案、完整画质阶梯与默认档位、相关推荐与楼中楼、
  PGC skip 与 view_points 等，共 28 项）已加入 `server/drpy/package.json` 的 `test` 链；前端单测见
  `tests/bili-skip-and-weight.test.ts`、`tests/bili-advanced-interactions.test.ts`、`tests/bili-codec.test.ts`。