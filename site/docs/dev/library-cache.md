# 片库与离线缓存

> 本地 / NAS 影视接入（片库）与断网可看（离线缓存）的现状说明。
> 本文只写代码里成立的事实；每条结论后面标了出处，改代码前按符号名 grep 一次。

| 域 | 代码入口 | 说明 |
|---|---|---|
| 片库核心 | `server/host/src/shared/core/Library.java` | WebDAV / SMB / 本地目录 / Alist(OpenList) 四种类型的列举、探测与路径校验 |
| 片库路由 | `server/host/src/shared/routes/LibraryRoutes.java` | `/api/webdav`、`/api/library`、`/api/library/stream` |
| 缓存核心 | `server/host/src/shared/core/VideoCache.java` | 分片落盘、清单本地化、配额淘汰、批次、弹幕缓存 |
| 缓存路由 | `server/host/src/shared/routes/CacheRoutes.java` | `/api/cache/*`、导出与合并 |
| 前端契约 | `client/apps/web/src/api/library.ts` | 片库/缓存/转码/刮削的全部前端调用与文件名解析 |
| 前端页面 | `views/LibraryView.vue`、`components/library/LibraryAddDialog.vue`、`views/PlayView.vue` | 片库浏览、添加/编辑（页内弹框）、直链播放分流 |

两条贯穿全文的边界：

- **片库与 `/api/proxy/*` 是两条通道**。代理接受任意 URL，靠 `UrlSafety` 兜 SSRF；片库只访问配置里声明过的那个根，路径由服务端拼接（`Library.java:20-26`）。不要合并。
- **缓存的目标不是省流量，是断网可看**。凡只让"第二次加载更快"的做法（HTTP 缓存、服务端代理缓存）都不满足这个口径（`VideoCache.java:22-26`）。

---

## 零、结论先行

1. **片库支持四种类型**：`webdav`、`smb`、`local`、`alist`（前端类型表见
   `components/library/LibraryAddDialog.vue` 的 `TYPES`）。`alist` 是 **Alist / OpenList**
   （同一套 v3 API）：走 `/api/fs/list`、`/api/fs/get` 与 `/d/<path>?sign=`，不依赖它们可选开启的
   WebDAV；账号密码登录换 token（原样放 `Authorization` 头，进程内缓存 12h）或直接填后台令牌，
   公开目录可空着走游客。
2. **片库不注册进 `SITES`**，因此不参与搜索/直播的全量扇出，也不进健康降级；
   代价是详情与播放走片库自己的端点，不复用 `/api/{site}/detail`（`ApiServer.java:1455-1468`）。
3. **元数据只有在线刮削一条路**：仓库没有 `.nfo` 解析器，也没有同目录图片约定
   （`grep -rn '\.nfo' server/host/src` 只命中 `Library.java:362` 的 MIME 映射
   与 `Scrape.java:20` 的一句注释）。刮削走豆瓣 `subject_suggest`，结果落盘、
   失败退化成文件名（`Scrape.java:30-33`）。
4. **缓存已实现到"断网能播完一集"**：分片 / 单文件 / DASH 分轨 + 本地清单 + 任务专属弹幕快照 + 海报
   都在磁盘上；播放页查到 `state=done` 就直接播本地清单，不再打源站，弹幕优先用本集快照
   （`PlayView.vue` 的 `pickCachedPlay`）。

---

## 一、片库：四种接入方式，一个片库层

### 1.1 四种类型的分工

| 类型 | `base` 写法 | `root` 含义 | 实现 |
|---|---|---|---|
| `webdav` | `http(s)://主机:端口/路径/` | 库根下的子目录 | `listWebdav`（`Library.java:187`） |
| `smb` | `smb://主机/共享名` | 共享内子目录 | `listSmb`（`Library.java:378`） |
| `local` | 后端所在机器的绝对路径 | 该路径下的子目录 | `listLocal`（`Library.java:232`） |
| `alist` | `http(s)://主机:5244` | Alist 里的根目录（如 `/阿里云盘/电影`） | `listAlist`（`Library.java`） |

四条分支对外返回同一形状：`{ok, dirs:[...], files:[...]}`，条目字段是
`name / path / dir / size / type / mtime`。`path` 一律是**相对库根**的路径，
前端不需要区分协议（`Library.java:310-317` 的 `relLocal` 注释明确要求与 WebDAV 保持一致）。

### 1.2 配置形状与凭据

配置存在数据目录的 `library.json`（`Library.java:52`），与 `policy.json` 同级，
不进 `config.sites.json`——后者会被 `/api/config/import` 整体覆盖，片库列表不该被别人的配置清空。

- 保存时只保留认识的字段；`id` 过滤成 `[A-Za-z0-9_-]`、最长 48 字符，`base` 必填并补尾斜杠，
  `root` 归一化成「以 `/` 开头、不以 `/` 结尾」（`Library.java:92-116`、`:140-160`）。
- **空密码 = 不改**。整表提交时前端拿不到明文（`publicConfig` 只回 `hasPass`），所以 `pass`
  缺失或为空串时沿用旧值（`Library.java:84-110`）。踩过的表现：删掉 A 库时把 B、C 一起提交，
  没带 `pass`，其余库全部 401。
- 对外输出一律抹掉密码（`Library.java:120-138`），设置页/片库页看不到明文。
- **令牌同密码语义**：`token` 缺失或为空串沿用旧值，`publicConfig` 只回 `hasToken` 不回真值；
  编辑态表单里密码/令牌留空时，`fillSecrets()` 按 `id` 回填已保存的密钥，
  让「测试连接 / 浏览目录」与保存后的行为一致（否则编辑页测连必然假装 401）。
- **网盘片库凭据**：全局 `pan-cookies.json` 由 `PanVault` 做 AES-256-GCM 静态加密，
  密钥单独放 `pan-cookies.key`，两文件与 jar 兼容副本（数据目录/Android 外存 `TVBox`）
  都限制为仅属主可读写；JVM stub 的外部存储映射到数据目录，不再往进程工作目录写明文副本。
  jar 兼容副本只在旧 jar 播放链路调用 `ensureInjected()` 前按需写入；启动、登录、刷新后会
  清理对应盘的旧副本，避免明文长期驻留。
- **Token 自动刷新与失效标记**：阿里 / 百度 / 123（Token JSON）/ 迅雷 / 光鸭 / 115（Token JSON 模式）/ 夸克（OpenList Token）的刷新协议
  统一在 `PanAccounts`，手动刷新与片库自动刷新共用同一套实现和 per-provider 单飞锁
  （`refresh_token` 会轮换，并发重复提交旧值会被上游拒绝）。片库 `PanLibrary.browse/link`
  前先经 `PanAccounts.apply()`：Token 临期（120s 内）、已过期或缺失 accessToken 时自动刷新
  并写回加密 vault；上游返回 401/403/业务码明确鉴权失败时，带 `canRefresh` 的盘会强制刷新
  重试一次，仍失败或 Cookie 盘直接鉴权失败则把失效原因写入 vault 的 `_invalid` 保留键，
  `/api/pan/status` 返回 `invalid/invalidReason/invalidAt`，前端提示「已失效，请重新登录」。
  登录、手动刷新成功或退出登录时清除失效标记；网络错误 / 5xx 不会误标失效。
  115 的纯 Cookie 串走网页端接口；开放平台 Token JSON（含 accessToken/refreshToken）
  仍保留并支持刷新，登录弹层以「OpenList Token」页签承接（见下）；Cookie 类网盘
  （夸克 / UC）与 123 手机号密码登录无 refresh_token，只在请求明确鉴权失败时标记失效。
  阿里 / 百度 / 123 / 夸克未填 client 凭据时按 OpenList 默认走
  `api.oplist.org/<driver>/renewapi` 在线刷新，填了则走官方端点；夸克 renewapi 只返回
  新 token，`app_id` / `sign_key` 缺失时补 OpenList 公开默认参数（`QUARK_DEFAULT_APP_ID/SIGN_KEY`），
  用于 `open-api-drive.quark.cn` 的 `x-pan-*` 签名。
- **登录方式**（`core.PanLogin` + `PanRoutes`）：
  - 阿里云盘 / 百度 / 115 / 123 / 夸克的「OpenList Token」页签粘贴完整 Token JSON
    （`api.oplist.org` APIPages 返回，含 `refresh_token`；兼容 `client_uid`/`client_key`）；
    前端把后端 `methods` 里的 `token` 按 `OPENLIST_TOKEN_PROVIDERS` 拆成「粘贴 Token」与
    「OpenList Token」两个页签（百度 / 115 / 夸克只有后者，阿里 / 123 两者都有），
    并在保存前校验 OpenList JSON 必须含 `refresh_token`；
    后端解析后 `canRefresh=true`，刷新时按 token 里的 `driver_txt` 选在线接口或官方端点；
    夸克 Open token 只含 `access_token` / `refresh_token` 时自动补 OpenList 默认 `app_id` / `sign_key` 并写回 vault；
  - 天翼 189：账号密码（`newLogin` 同款 RSA 加密表单）/ Cookie；
  - 移动 139：账号密码（`step1~3` 同款，`Authorization = base64(pc:account:authToken)`）/
    Authorization（Basic）；触发 139 邮箱风控时自动发送短信验证码，前端补 `smsCode` 二次提交；
  - 迅雷：账号密码（OpenList `drivers/thunder` 同款：`xluser.core.login/v3/login` + `captcha/init` +
    `auth/signin/token`）；登录返回 `review_panel` 时后端不把外部验证页甩给前端，而是立即用
    `reviewurl` 参数调用 `v3/sendsms` 自动发短信，返回 `needSms=true + smsFlowId + maskedPhone`；
    用户在应用内输入 6 位验证码（TV 同样走 `[data-tv-scope]` 方向键聚焦 + 原生输入框），前端带
    `smsFlowId + smsCode` 二次调用 `/api/pan/login`，后端完成 `v3/checksms` + `credit/v1/report`
    换取最终 `creditkey` 后重新走账号密码登录（同一账号密码的 `deviceid=md5(账号+密码)` 固定不变，
    验证码错误保留会话可重输，10 分钟过期；也兼容直接传 `creditKey`）。登录态初始化 `captcha/init`
    按 OpenList 只传账号标识，不带 `timestamp`/`captcha_sign`；登录成功返回
    `access_token`/`refresh_token`/`captchaToken`/`expires_at`，之后过期前自动刷新；
    接口返回 `error_code=16/10/4121/4122` 触发 token 刷新重试，`error_code=9/captcha_invalid`
    （含上游实际返回的 HTTP 400 JSON）时按 `RefreshCaptchaTokenAtLogin` 重新申请 `captcha_token`
    并写回 vault。猫窝不保存账号密码，
    因此 `refresh_token` 本身失效后不能像 OpenList 那样自动重新登录，需要用户重新登录。
    也保留「粘贴 Token」网页 Bearer JWT（无 `refresh_token`，不能自动续期）与
    `refresh_token`/Token JSON 后端兼容；OpenList Token 站点不支持迅雷，不会从该站获取迅雷 Token；
  - 光鸭：两段式短信登录（必须提供 `client_id`，与 OpenList 一致）/ 网页 Bearer JWT；
    旧 token JSON 仅保留后端兼容；
  - 123：扫码 / 手机号密码 / 网页 JWT；阿里：网页 Bearer token；百度 / 115：扫码 / 网页 Cookie；
    夸克：扫码 / Cookie / OpenList Token JSON；五家均可用 OpenList Token 含 refresh_token 的完整 JSON
    （旧 OpenList token JSON 仅保留后端兼容）。

### 1.2.1 网盘片库驱动与 OpenList 上游对照

各家协议以 **OpenListTeam/OpenList** 为上游参考基线，本机只读副本在
`research/upstream/OpenList`（gitignore，不随仓库分发）。当前固定核对版本：
`8694677b03d89985cdff144daa0e92b0f14eaabf`（2026-12-24，`git -C research/upstream/OpenList rev-parse HEAD`）。
上游接口变动时，先按符号名 diff 对应 `drivers/<name>`，更新本表 commit 与 Driver 类头注释，再跑无账号契约自测。

| Provider | 我们的 Driver | OpenList 上游路径 | 关键上游符号 | 备注 / 验证 |
|---|---|---|---|---|
| `baidu` | `BaiduDriver` | `drivers/baidu_netdisk` | `List` / `Link` / `linkOfficial` | 另保留 Cookie 网页版（`loginStatus` / `api/list` / `filemetas`），与上游 token 版有差异；最终直链请求头统一 `User-Agent: pan.baidu.com`（官方大文件要求）；无独立视频转码链，非 SVIP 下载直链会限速；TV 真机目录已验证 |
| `quark` / `uc` | `QuarkDriver` | `drivers/quark_uc` | `QuarkOrUC.List` / `Link` / `getDownloadLink` | 在线播放用 `/file/v2/play`（上游 `/file/v2/play/project` 实测报 `plf_invalid`）；≥100MB 视频优先转码流、小视频先走下载直链再兜底转码；夸克真机目录已验证，UC 待账号 |
| `quark`（OpenList Token） | `QuarkOpenDriver` | `drivers/quark_open` | `QuarkOpen.List` / `Link` / `request` | `open-api-drive.quark.cn` + `x-pan-*` 签名；刷新走 `api.oplist.org/quarkyun/renewapi`；但上游 `Link` 也只有 `get_download_url`，无独立播放转码分支；真实 OpenList token 已验证目录、Range 206、刷新，缺省参数自动补 OpenList 默认 AppID/SignKey |
| `aliyun` | `AliyunDriver` | `drivers/aliyundrive_open` | `List` / `Link` / `getDriveInfo` | Token 刷新在 `PanAccounts`；OpenAPI 走 `getDownloadUrl`，网页 token 无 url 时走 `get_video_preview_play_info` 的 quick_video m3u8；仅 mock 刷新成功 + 真实失败验证，列表/直链待账号 |
| `pan123` | `Pan123Driver` | `drivers/123_open` | `List` / `Link` / `getDownloadInfo` | OpenAPI 端点与上游一致，下载接口无独立播放分支（官方称不限速）；列表/直链待账号 |
| `pan115` | `Pan115Driver` | `drivers/115`、`drivers/115_open` | `Pan115.List` / `Link`；`Open115.List` / `Link` | Cookie 端用 `proapi.115.com/app/chrome/downurl` + `Pan115Crypto` 加解密并透传 `Set-Cookie`；与上游一致只有下载地址、无独立播放转码链，原石用户链路受账号限速；TV 真机目录已验证，播放待账号 |
| `tianyi` | `TianyiDriver` | `drivers/189` | `Cloud189.List` / `Link` | 网页 Cookie + `listFiles.action` / `getFileInfo.action`，用 `downloadUrl`（上游同为下载直链，无独立播放分支）；登录密码换 Cookie 已按 `newLogin` 对齐，待账号真机验证 |
| `mobile139` | `Mobile139Driver` | `drivers/139` | `Yun139.List` / `Link` / `getLink` / `requestRoute` | 签名头与路由策略对齐上游，播放用 `getDownloadUrl` 的 `cdnUrl`（上游 `videoPreview` 仅在 Other，不作为播放链）；账号密码 + 风控短信登录已对齐，待账号真机验证 |
| `thunder` | `ThunderDriver` | `drivers/thunder` | `XunLeiCommon.List` / `Link` / `Request` / `RefreshCaptchaTokenAtLogin` | `api-pan.xunlei.com/drive/v1`；播放优先用 `medias[].link.url`，取不到再回退 `web_content_link`（网页 Bearer 已实测列目录、Range 206 和拖动；媒体链单连接约 0.27–0.30MB/s、旧下载链约 0.15MB/s，迅雷按连接限速）。PC 便携端对 ≥16MB 的迅雷片库大文件走 `LibraryRoutes.pipeThunderParallel()`：5 路并发 Range（256KB 首片 + 1MB 分片）按序下发，实测约 1.1–1.6MB/s，PlayView 1080p 起播、拖动到 30 分钟和连续播放正常、无丢帧；小文件/其他网盘仍走普通代理；重新粘贴 Token 时保留已保存的 `deviceid` / `refresh_token` / `captchaToken`；网页裸 JWT 无 `refresh_token` 不能自动续期，OpenList JSON 含 `refresh_token` 才支持自动刷新；密码登录在 `review_panel` 人机验证时改为应用内短信验证（后端自动 sendsms，前端只填 6 位验证码，后端 checksms/report 后重登）；上游短信验证码链路已用真实账号手工验证过，应用内二次提交由 `PanLoginSelfTest` mock 覆盖，账号密码直登实测 `kind=password`、`hasRefreshToken=true`、列目录 3 目录/6 文件正常，登录后保存 `expires_at` 并支持错误码 `16/10/4121/4122` 刷新 token、`9/captcha_invalid`（含 HTTP 400）自动刷新并持久化 `captcha_token`；上游 `Thunder` 在 refresh_token 失败时会用保存的账号密码重登，猫窝不保存密码，因此 refresh_token 失效后需用户重新登录 |
| `guangya` | `GuangyaDriver` | `drivers/guangyapan` | `GuangYaPan.List` / `Link` / `requestVerificationID` | `api.guangyapan.com`；播放用 `get_res_download_url` 的 `signedURL`，上游相同无独立播放分支；两段式短信 + token / 刷新已对齐，待账号真机验证 |

**无账号对齐自测**：`server/host/test-fixtures/PanDriversSelfTest.java` 用本地 mock server 覆盖
10 家 Provider 的列目录、直链解析、关键请求头/鉴权头与错误码映射。`PanLibrary` 只在设置
`-Dmeow.test.panApiBase.<provider>=http://127.0.0.1:<port>/<provider>` 时把官方 host 重写到 mock，
生产默认不生效。登录链路另有无账号 fixture：`PanLoginSelfTest.java`（189/迅雷/139 密码+风控短信/
光鸭短信 mock）与 `PanRoutesCredentialSelfTest.java`（OpenList token/refresh_token 规范化与 apply）。
运行（先 `build.bat`）：

```bash
cd server/host
javac -encoding UTF-8 -cp "classes;libs/*" -d test-fixtures/classes \
  test-fixtures/PanDriversSelfTest.java test-fixtures/PanLoginSelfTest.java \
  test-fixtures/PanRoutesCredentialSelfTest.java
java -cp "classes;test-fixtures/classes;libs/*" core.PanDriversSelfTest
java -cp "classes;test-fixtures/classes;libs/*" core.PanLoginSelfTest
java -cp "classes;test-fixtures/classes;libs/*" routes.PanRoutesCredentialSelfTest
```

这层测试能拦住“字段改名、端点路径、请求头缺失、错误码映射、直链解析、登录加密/签名格式”这类对齐回归；
真实风控、账号权限、CDN 响应头仍需要对应网盘账号做真机冒烟。

### 1.3 WebDAV：PROPFIND + 手写切片

- 用 **OkHttp** 发 `PROPFIND`。原因写死在 `Library.java:524-530`：`HttpURLConnection`
  的方法白名单不接受 `PROPFIND`（直接 `ProtocolException`），`java.net.http` 在
  `android.jar` 里完全不存在，而这份代码要跟 ApiServer 一起在 TV 端编译。
- 只请求五个字段：`displayname` / `resourcetype` / `getcontentlength` /
  `getlastmodified` / `getcontenttype`（`Library.java:535-539`）。目录条目通常没有
  `getcontentlength`，解析侧按 0 处理。
- 解析是**字符串切片，不引 DOM**（`Library.java:582-620`）：不同 NAS 用不同命名空间前缀
  （`D:` / `d:` / 无前缀），DOM 要配 namespace-aware 解析器才能读。`indexOfTag` 允许
  「空前缀或 `xxx:`」，`resourcetype` 里含 `:collection` 即判目录。
- `Depth: 1` 会把目录自身也列出来，按 href 与请求目标比对后剔除（`Library.java:196-200`）。
- href 是 URL 编码的，且**不能整体 `URLDecoder.decode`**——它会把路径里的 `+` 变成空格；
  代码按段解码并对 `+` 做转义保护（`Library.java:488-506`）。
- 单次响应体上限 **8M 字符**（Java `String.length()`），超了抛「目录列表过大」
  （`Library.java:565`）。WebDAV 没有分页，"一次列多少"只能靠这个上限 + 前端逐层点。

> **注释与实现不一致**：`Library.java:572-574` 的注释写「要禁掉自动重定向」，
> 但下面的 builder 是 `.followRedirects(true)`（`:577`）。改这块时先决定以哪个为准。

### 1.4 SMB：smbj，容器里可用

- 依赖 `server/host/libs/smbj-0.13.0.jar`（连同 `asn-one`、`slf4j-api`）。选它而不是系统
  挂载的理由在 `Library.java:368-377`：容器里没有 `mount.cifs` 权限，而 smbj 是纯 Java，
  容器 / PC / TV 共用同一份代码。
- 列目录时 `.` 与 `..` 会被列出来，必须跳过，否则前端看到两个无效条目
  （`Library.java:391-393`）。
- `user` 为空时用匿名认证；`domain` 可选，空则由 smbj 按 WORKGROUP 兜底
  （`Library.java:445-456`）。
- **只填主机时先列共享**：`smb://host` 没有共享名，`Library.browse()` 走
  `listSmbShares()`，反射调用 JVM 专属的 `jvm/SmbShareLister`（jcifs-ng，
  真实 SMB2/3 `NetShareEnum`）。前端选中共享后把 `smb://host/共享名` 补进 base，
  再走正常的目录浏览；选中目录才回填 `root`。
- **jcifs-ng 只进 JVM 端**：TV 的 sourceSets 不编 `jvm/`，反射不到时回
  「当前端不支持列共享，请直接填共享名」，避免为了一个入口把 bcprov 塞进 APK；
  共享内列目录仍由 smbj 负责。

### 1.5 本地目录：白名单根

WebDAV 靠"只接受相对路径"防穿越；本地目录天生是绝对路径，必须另做校验：

- 库根 `base + root` 必须 `toRealPath()` 成功且是目录（`Library.java` 的 `localRoot()`）。
- 请求路径先 `normalize()` 消 `..`，再 `toRealPath()` 解符号链接；对不存在的文件回退到
  「父目录 realpath + 文件名」，最后要求结果仍以库根为前缀，否则抛「路径越界」（`Library.java` 的 `resolveLocal()`）。

> **"这个根从哪来"另有一份设计**：fnOS 授权目录（`TRIM_DATA_ACCESSIBLE_PATHS`）、
> 四端目录树选择、根去重规则见 [本地目录片库与目录树](./library-local-browse.md)（设计稿）。

### 1.5.1 Alist / OpenList：JSON 接口

- 列目录 `POST /api/fs/list {path, password, page, per_page: 500}`，按 `has_more`/`total`
  翻页（最多 40 页）；条目取 `name/size/is_dir/modified`，输出的 `path` 仍**相对库根**。
- 鉴权：显式 `token`（后台「设置 → 其他」里的令牌）优先；否则 `user/pass` 走
  `POST /api/auth/login` 换 token，进程内缓存 12h（AList 对登录失败按 IP 限流，不能每次列目录都登录）；
  401 时强制重登一次，显式令牌不重试。游客可空 token，`Guest user is disabled` 会翻成
  「请填账号密码或后台令牌」。
- 路径：`alistFullPath()` 拼 `root + rel` 并拒绝 `..` 段（防越出库根）。
- 播放：`alistFileUrl()` 现取 `POST /api/fs/get → data.sign`，拼 `/d/<path>?sign=`（sign 有时效，
  不能长期缓存）；路由 `sendAlistLibraryFile()` 交给 `pipeUpstreamHttp()`，与 WebDAV 共用
  Range 透传代理——不让浏览器直连 Alist（CORS + sign 过期 + 内网 HTTP 混合内容）。
- 探测与转码与 SMB 同路：走内部回环 `/api/library/stream`（Range 正常转发）。
- **目录密码**：`dirPass` 字段（加密目录的 meta 密码），与 `pass`/`token` 同样
  「留空 = 不改」并存盘，`publicConfig` 只回 `hasDirPass` 不回真值；`fs/list`、
  `fs/get`、`fs/search` 的 `password` 都带它。
- **分享链接**：`base` 形如 `https://host/s/<shareId>` 时 `alistShare()` 解析出
  origin/shareId/子路径，走 `/api/public/share/{auth,list,get}`：分享密码填在 `pass`
  （`auth` 换 token，进程内缓存 12h，401 强刷一次），文件用返回的 `preview_url`
  优先、退 `download_url`（URL 自带 `auth` 参数）；分享不支持服务端搜索，自动走扫描。
- **搜索**：`Library.search(libId, rel, wd, limit)` 优先 `POST /api/fs/search`
  （`parent`、`keywords`、`scope:0`、`page/per_page`、`password`），索引未建/分享链接/
  其它类型退化为 `scanSearch()`（逐层 `browse`，6 秒 / 300 节点 / 命中上限预算）；
  结果 `path` 统一相对库根，`truncated` 标明是否扫完。

### 1.6 路由与 Range

| 路由 | 方法 | 行为 |
|---|---|---|
| `/api/webdav` | POST | 通用 WebDAV 转发（同步/备份用），回 `{ok,status,body}` |
| `/api/library` | GET | 不带 `lib`：配置 + 每个库的顶层目录；带 `lib&path`：列目录 |
| `/api/library` | GET | `?action=strm&lib&path`：读 `.strm` 里的首个 http(s) 地址 |
| `/api/library` | GET | `?action=search&lib&path&wd&limit`：片库内搜索（`LS_POOL` 12 秒上限，超时返回部分） |
| `/api/library` | POST | 保存整表；`?action=test` 测试连接（成功带顶层目录）；`?action=browse` 保存前浏览候选 SMB/WebDAV/Alist 目录 |
| `/api/library/stream` | GET | 片库文件流，`lib&path`，Range 透传；`.strm` 302 到 `/api/proxy/stream` |

- 三个片库路由在 `ApiServer.java:1455-1468` 显式注册，且 `path.startsWith("/api/library/")`
  直接 404。**必须这样**：落到 `/api/{site}/{action}` 兜底会把 `library` 当站点名去加载类。
- 概览（不带 `lib`）对每个库各列一次根目录，单个库连不上只在该条目上带 `error`，
  不拖垮整页（`LibraryRoutes.java:189-217`）。库多时这就是 N 次网络往返。
- `/api/library?scrape=1` 只是把 `scrape: true` 塞回响应（`LibraryRoutes.java:222-226`），
  **不返回元数据**；真正的刮削由前端另调 `/api/scrape`。
- Range 四套实现，语义一致但来源不同：WebDAV 与 Alist 共用 `pipeUpstreamHttp()` 原样转发 `Range`
  并透传 `Content-Range`（`LibraryRoutes.java`）；本地目录自己解析单段范围（支持 `bytes=a-b` 与 `bytes=-N`，
  越界回 416，`LibraryRoutes.java:386-418`）；SMB 用 `File.read(buffer, offset)` 随机读
  （`LibraryRoutes.java:470-515`）。
- **迅雷大文件并发代理**：迅雷媒体直链按单连接限速（免费账号实测约 0.28–0.30MB/s），
  `sendPanLibraryFile()` 对 `provider=thunder` 且 `Link.size ≥ 8MB` 的文件改走
  `pipeThunderParallel()`：首片 256KB、后续 1MB，最多 10 路 HTTP/1.1 Range 并发拉取
  （`LIBRARY_STREAM_CLIENT` 使用独立 `Dispatcher`，`maxRequests=64`、
  `maxRequestsPerHost=16`，避免 OkHttp 默认单 Host 5 并发成为瓶颈），
  再按 `bytes=a-b` 顺序写给播放器；首片 401/403/404/410 时丢弃缓存链接换链重试，
  5xx/429 分片最多重试 4 次（指数退避），客户端拖动/关页时取消全部上游 `Call` 和线程池。
  普通代理保留给 <8MB 文件与其他网盘。
  - 免会员账号的 `medias[]` 可能只返回转码后的 720P/480P 媒体链（`need_more_quota=true`
    的原始 1080P 项 `link` 为空），其实际长度小于列表里的原文件大小；`PanLibrary` 取媒体直链时
    必须同时用该媒体项的 `file_size` 作为 `Link.size`，否则流响应会按原文件大小返回
    `Content-Length`/`Content-Range`，越过转码文件末尾后上游返回 416、播放卡住。
  - 真实账号实测：`rbd00960.mp4` 的 720P 媒体链为 1,250,127,244 字节，单连接约 0.3MB/s；
    10 路并发取 15–16MB Range 约 2.2–2.3MB/s，中段 seek 与末尾 244 字节 tail 均返回正确 206。
- **片库单文件不能误判成 HLS**：`looksLikeHls()` 用扩展名区分单文件与清单，`mediaKind.ts`
  的 `DIRECT_MEDIA_EXT` 必须覆盖片库识别的 `iso/rmvb/m2ts/mpg/mpeg` 等后缀；否则
  `/api/library/stream?...path=xx.iso` 在 PC 端会先走 hls.js 等分片并报 `PLAY_HLS_NO_FRAGMENT`。
  `.iso` 不再在 `load()` 里提前硬拦截：先直连尝试（兼容网盘把 MP4 改名 `.iso`）；TV 壳解码失败时
  给「可先试原生播放」提示且不自动恢复；非 TV 端解码失败后，有 ffmpeg 则调用
  `tryLibraryTranscode()`，无 ffmpeg 或转码失败则给 `PLAY_LIBRARY_ISO_UNSUPPORTED` 的
  「请先转成 MP4/MKV」专用提示；iOS 端内 VLCKit 分支仍在最前放行。
- **WebDAV 分支在拼 URL 前必须挡 `..`**：OkHttp 的 `HttpUrl` 会做 dot-segment 归一化，
  `path=../../secret.mp4` 会被拼成库根之外的地址（`LibraryRoutes.java:248-264`，
  安全审计 H13 的实测结论）。本地/SMB 各自有前缀校验，Alist 由 `alistFullPath()` 显式拒绝 `..` 段。
- 本地/SMB 的流都带 `Accept-Ranges: bytes`；`Content-Type` 按扩展名映射，
  mkv 是 `video/x-matroska`、ts/m2ts/mts 是 `video/mp2t`、rmvb/rm 是
  `application/vnd.rn-realmedia-vbr`、wmv 是 `video/x-ms-wmv`、mpg/mpeg/vob 是
  `video/mpeg`、3gp 是 `video/3gpp`；`.iso` 按 `video/mp4` 返回，给把 MP4 改名 `.iso`
  的文件一次浏览器嗅探/直连机会（真 ISO 会快速失败再转码或给专用提示）。
- **`.strm`（#6）**：文件内容是一行 http(s) 直链，不是媒体字节。`action=strm`
  读出首个地址；前端把它当**在线播放**（`playableSrc` 包 `/api/proxy/stream`，
  转码走 `tryTranscode` 而非片库 `tryLibraryTranscode`，`fetchProbeRoute` 跳过 ——
  ffprobe 读文本没有编码）。直接请求 `/api/library/stream?...strm` 会 302 到代理，
  老客户端也能播。`api/library.ts` 的 `VIDEO_EXT` 把 `strm` 纳入视频条目。
- **保存前浏览（#5）**：`action=browse` 接受未保存的 `{lib}` + `path`，SMB/WebDAV/Alist
  复用同一套 `listSmb`/`listWebdav`/`listAlist`；候选库的 `id` 命中已存条目时
  `fillSecrets()` 回填 `pass`/`token`/`dirPass`，编辑页测连与浏览才和保存后一致。失败统一走 `Library.explain()` 翻成
  "找不到主机 / 端口不通 / 账号密码不对 / 共享名不存在 / 超时"，
  不把 jcifs/OkHttp 的英文栈甩给用户。
- `/api/webdav` 的响应体超过 **20 万字符**截断（`LibraryRoutes.java:143`），给"备份文件列表"定的，片库不经过它。

### 1.7 文件名解析（前端）

片库的"剧集/电影"判断全部在前端做（`api/library.ts:106-404`），后端只给目录和文件。

解析顺序（`parseVideoName`，`library.ts:140-230`）：

1. `第N部` 先摘出来，记 `part`；若它出现在开头，标题直接用 `第N部`
   （电影合集 `第1部.1972.特效中英字幕...` 砍掉部号后首段是字幕说明，不是片名）。
2. 季集依次尝试：`S01E02` → `E02/EP02` → `第N集` → 开头 1–3 位数字 + 分隔符 →
   整个名字就是 `01` 这种纯数字。`E01` 是真实片库的主写法，只写 `S(\d+)E(\d+)` 会全部
   匹配不到（`library.ts:131-136`）；开头数字必须排除 `19xx/20xx`，否则 `1917.rmvb`
   会被当成第 1917 集。
3. 年份取第一个 `19xx/20xx`，并从标题里移除。
4. 标题取年份/季集之前那段，遇到画质/编码/发布组词表就停（`noise`，`library.ts:213-214`），
   遇到「中英字幕 / 国语 / 粤语」也停。

目录名另有一套（`parseFolderName`，`library.ts:261-275`）：`S01`、`第一季` 这类**纯季目录**
返回空标题，剧名要从上一层取；`毛骗S01`、`某某 第二季` 则拆出剧名与季号。

分组（`groupByTitle`，`library.ts:293-329`）：目录内**过半文件带集号**时判定为剧集目录，
统一归到文件夹名下（否则国产剧 `01 _ 郭女俠怒砸同福店.mkv` 会刷出 80 张卡）；
否则按解析出的片名分组（教父三部曲各自独立）。组内按 `episode || part` 排序。

目录定性（`dirKindOf`，`library.ts:356-365`）：`empty / browse / mixed / series / movies`。
`series` 要求**没有子目录**——`毛骗/` 下面有 S01–S03 三个季目录，它是"剧"但不是"一部剧"。

封面用哪个名字去刮（`coverTitleFor`，`library.ts:394-404`）：剧集用目录名；单片电影用
**文件名解析出的片名**（目录名常是豆瓣上没有的中文别名）；多部合集用目录名。

### 1.8 刮削：豆瓣

- 源是豆瓣 `subject_suggest`（无需 key），详情从移动版页面 `og:description` 里取评分与简介
  （`Scrape.java:30-33`、`fillDetail`）。
- 缓存文件 `scrape-cache.json`，key 是 `[lib|]归一化片名|年份`（`Scrape.java:107-111`）。
  带 `lib` 是为了两个库各有一部《教父》时不互相覆盖；不带 `lib` 是旧格式，仍可命中。
- **命中永久保留，未命中只记 10 分钟**（`Scrape.java:49`、`:59`）。踩过的坑：把"没查到"
  也按长 TTL 缓存，一次豆瓣抖动会让一批片名永远没有海报；且失败**不许覆盖已有成功记录**，
  只更新 `missAt`（`Scrape.java:325-333`）。
- 逐级降级：全名搜不到 → 中文片段 → 第一个词（`Scrape.java` 的 `lookup`），
  解决「白夜追凶 Day and Night」这类中英混排；`pick` 只接受标题沾亲（相等/前缀/包含）
  的候选，绝不能拿“一条都不匹配”时的第一条建议兜底（否则教程文件名会被匹配成热门动画）。
- 批量走 `POST /api/scrape`（body `{groups, lib}`），后端串行 + 间隔
  （`LIMIT_STREAK=4`、`GAP_MS=900`，见 `Scrape.java`）。只有上游真的失败
  （非 200 / 网络异常）才计入连续失败；豆瓣正常返回 `200 []` 只是没匹配，不算限流。
  连续失败 4 条判定限流，剩余条目原样返回并在末尾附哨兵 `{"__meta":{"rateLimited":true}}`，
  前端负责过滤。
- 解除绑定用 `DELETE /api/scrape?title&year&lib`（`Scrape.unbind`，`Scrape.java:678-693`），
  会连带清掉旧的全局条目（`ApiServer.java:10878-10886`）。海报必须经 `/api/proxy/image`
  带豆瓣 Referer 取（`library.ts:626-631`），且该端点会**先查本地海报缓存**再发网络
  （`ApiServer.java:11176-11180`）。
- 手动选条目：`GET /api/scrape/search?title=` 返回豆瓣候选；`POST /api/scrape/bind`
  `{lib,title,year,candidate}` 写入绑定并标 `manual=true`。自动刮削只读手动绑定，
  需要用户解除绑定或主动「重新搜刮」才会换；旧缓存里的自动成功记录若命中标题与
  查询标题不沾亲，会当作未命中重查，避免严格匹配上线前的错配海报永久残留。

### 1.9 转码兜底

浏览器放不了 MKV/HEVC，片库因此有一条独立转码路：

- 产物是 HLS，写在 `cache/transcode/<id>/`，分片 **2 秒**。选 HLS 不选 mp4 是因为
  mp4 要等 moov 写完才能播，HLS 前两片出来就能起播。
- **必须重编码，不能用 `-c copy` 换容器**：HEVC 在 Chromium/WebView2 里没有解码器。
  例外是 F1 智能 remux：源本来就是 `h264 && ≤1080p`（音频 `aac && ≤2ch`）才 copy，
  其余一律真转。
- **首片必须靠 `-force_key_frames` 压到 2 秒**：`-hls_time` 只是下限，切点看源关键帧；
  这批 4K mkv 的 GOP 是 7.5s，不加就是 7.46 秒内容一片（4K 软解要 200 秒，必超时）。
- 片库转码传 `lib + path` 给后端，而不是把 URL 交给 ffmpeg：本地目录的流地址是
  127.0.0.1（被 SSRF 防线拒），SMB 的 `smb://` ffmpeg 读不了。SMB 由后端拼
  **回环流地址**（`/api/library/stream?...`，带 Range）喂 ffmpeg，不再先拷整份；
  本地直接给绝对路径（零拷贝）。
- 幂等键是 `lib|path`；`mode=status` 只查状态，且 **`playlist` 只按磁盘上真有
  `index.m3u8` 才回**——内存里的 Job 会残留 `ready/289 片`，删掉目录后若照旧返回，
  前端会拉到 404。
- **不能拿首次响应判成败**：首次只是把任务排上，`state=running` 且 `playlist` 为空。
  前端必须轮询；库转码超时 **600s**（4K 首片可能一两分钟）、在线转码 90s。
- 播放地址：`playableSrc` 里 `query.direct` 只是**首选**。预判/直连失败后要把
  `libraryNoDirect` 置真、改用 `play.value.url`（转码清单），否则 `<video>` 会一直
  挂在直连地址上，转码转完也播不到。
- **1.2.14 起 `status` 带 `duration`**（源真实总时长，落盘 `.duration`）：转码未完成时
  `video.duration` 只是已转出时长，进度条必须用 `duration`；转码中断/失败会明确提示。

#### 1.9.1 硬件转码（Rockchip：OEC / RK3566 实测）

链式：`-hwaccel rkmpp -hwaccel_output_format drm_prime` + `scale_rkrga`（RGA 硬件
缩放）+ `h264_rkmpp` VBR。三条硬约束：

1. **必须降到 ≤1080p**：RK3566 的硬编只有 1080p 级吞吐（4K 硬编 0.28x，1080p 1.28x）。
2. **缩放只能用 `scale_rkrga`**：普通 `-vf scale` 要 hwdownload 硬件帧，实测 -22。
3. 只有探测到对应 `*_rkmpp` 解码器 + `h264_rkmpp` 编码器才走硬解，失败自动回退软解
   （`transcodeHwDecode: false` 可强制软解）。

OEC 实测 4K HEVC Main10 → 1080p：首片 **13~17 秒**（纯软解 100 秒），持续 **2.0x 实时**。

**★ 设备权限（最容易踩的一脚）**：MPP/RGA 需要 `/dev/mpp_service`、`/dev/dri/card0|
renderD128`、`/dev/rga`。fnOS 上前两者是 `root:root 0600` / `root:video 0660`、
`/dev/rga` 是 `root:root 0600`，而 fpk 的 java 以 `meow` 用户跑 → ffmpeg 打不开设备，
报的是 `Error while opening decoder: Generic error in an external library`
（看着像硬件坏了，其实是权限；`/dev/rga` 没权限更直接 **Segmentation fault**）。
fpk 的生命周期脚本也以 `meow` 运行，改不了设备权限，需要 root 一次性处理：

```bash
usermod -aG video,render meow
cat > /etc/udev/rules.d/99-meow-rockchip.rules <<'EOF'
KERNEL=="mpp_service", GROUP="video", MODE="0660"
KERNEL=="rga", GROUP="video", MODE="0660"
EOF
udevadm control --reload && udevadm trigger /dev/mpp_service /dev/rga
```

不想等组生效（或只想临时试）时用 ACL 立刻放行：
`setfacl -m u:meow:rw /dev/mpp_service /dev/dri/card0 /dev/dri/renderD128 /dev/rga`。

---

## 二、客户端界面

### 2.1 入口与页面

- 顶栏「片库」与「直播」并列，是一个独立路由 `/library`（`AppHeader.vue:286-297`、
  `router/index.ts:40`）。添加/编辑是片库页内的原位弹框 `LibraryAddDialog`（2026-11-18 起），
  `/library/add` 仅为兼容旧书签的重定向（`router/index.ts:43`）。
- **片库配置不在设置页**。设置页只保留应用行为；片库的增删改在片库页本身
  设置页现在有 17 个分区（`SettingsView.vue` 的 `NAV_ITEMS`），与缓存相关的是「存储」。
- `/offline` 只是重定向到片库页的「我的缓存」页签，兼容旧书签（`OfflineView.vue:1-15`）。

### 2.2 片库页的三级结构

`LibraryView.vue` 在一个页面里完成「目录 → 影片 → 播放」，布局对齐在线源：

- 根/目录层是海报卡片墙，复用 `PosterCard` 的视觉规格；影片层是详情页那种
  「海报 + 信息 + 选集」（`LibraryView.vue:9-13`）。
- 片库与缓存用**页签**分开（`tab: 'lib' | 'cache'`，`LibraryView.vue:59`），
  不再是上下堆叠。
- 缓存管理归到「我的缓存」页签（`CachePanel.vue`，`LibraryView.vue:803`）：
  一剧一张卡、按 `site|vodId` 聚合（数据来自 `GET /api/cache/grouped`），点开是页面内换层
  而不是弹层（TV 上弹层要跨两层挪焦点），单集操作收在选集下方一条操作条，
  作用于当前聚焦的那一集（`CachePanel.vue:76`、`:333`）。
- 海报缺失时用本地镜像兜底：TV 壳把海报字节与「片名 → 文件」映射存到
  `files/library/`，后端拉不到图时改指向本地副本（`LibraryView.vue:216-280`）。

> `CachePanel.vue:5-7` 的头注释仍写着「被 `/offline` 路由以 `compact=false` 使用」，
> 但 `/offline` 现在只做重定向（`OfflineView.vue:1-15`），组件只出现在片库页的缓存页签。

### 2.3 播放页的直链分流

片库播放**不能**走 `proxyStream`：

- 片库页 push 到 `/play/__library__`，query 带 `library` / `file` / `direct`
  （`LibraryView.vue:661`）。
- `PlayView` 用 `libraryDirect` 判定片库模式（`PlayView.vue:77-81`）；
  `playableSrc` 在这个分支里**原样返回**地址，不再包代理（`:266-274`）。
- 缓存播放同理：`offlinePlay` 为真时直接用 `playlist.m3u8` 相对地址。套上 `proxyStream` 会
  变成 `/api/proxy/stream?url=%2Fapi%2Fcache%2F...` 并 403（`PlayView.vue:275-282` 的注释）。
  自家 `/api/` 开头的地址（转码产物、缓存清单）也一律原样放行（`:288-290`）。
- 图片侧仍走代理：`posterUrl` 固定带豆瓣 Referer（`library.ts:626-631`）。

---

## 三、三端形态差异

### 3.1 Web / PC / TV

| 端 | 片库来源 | 备注 |
|---|---|---|
| Web | 后端配置的 webdav / smb / local | `local` 指"后端那台机器"的路径，浏览器读不到用户磁盘 |
| PC | 同上，另可直接写回本机目录 | 导出到本机用 `/api/cache/export-to`，后端只接受回环调用 |
| TV | 同上 | 壳加载本地 assets，BACK 与焦点由壳/页面协商 |

### 3.2 TV 的两个约束

1. **BACK 先问页面**。壳的 `onBackPressed` 会先调页面的 `window.__meowTvConsumeBack()`，
   页面返回 true 表示已消费，否则才 `goBack()`（`MainActivity.java:1396-1416`）。
   添加/编辑是片库页内的**原位弹框**（2026-11-18 起），不用路由：BACK 由 App 派发
   Escape 到最上层 `[data-tv-scope]`，弹框按「目录浏览器 → 表单 → 关闭」逐级退出
   （`components/library/LibraryAddDialog.vue`）。
2. **`TileSelect` 在 TV 上不可用**。它的关闭路径是 `mousedown` 与 `Escape`
   （`TileSelect.vue:69-101`），而遥控器只发 D-pad 与确认键。类型选择因此做成
   自带 `data-tv-scope` 的竖排按钮弹框（不是下拉，也不是独立路由）。

### 3.3 为什么不做成 source

注册成 site 会被 `searchAll` / `liveAll` 全量扇出——每次搜索或直播都会给片库发请求；
而且首页只渲染当前源，片库会被埋进顶栏的源下拉里（`LibraryView.vue:5-8`）。
不注册的代价是详情/播放必须走片库自己的端点，这一点在路由层已落实
（`ApiServer.java:1455-1468`）。

---

## 四、离线缓存

### 4.1 判据与四个前提

判据只有一条：**拔掉网线后能完整看完一集**——画面、弹幕、拖进度、退出再进能续播
（`VideoCache.java:22-26`）。由此推出四个前提，实现分别落在：

1. 播放地址本地可达 → 按缓存类型返回本地 `playlist.m3u8` / `manifest.mpd` / `media.<ext>`；
2. 清单内引用全部本地化 → HLS 的分片、`EXT-X-KEY`、`EXT-X-MAP`、字幕改成同目录相对文件名；
   DASH 只保留选中的音视频单文件轨，MPD 改写成同目录 `dash-*.m4s`；
3. 前端不被后端离线挡住 → 播放页先查本地缓存，命中则不调 `fetchPlay`；
4. 弹幕本地读 → 缓存任务完成时写入本集专属快照 `cache/video/<id>/danmaku.xml`；
   离线播放请求 `/api/proxy/danmaku/xml?id=cache:<id>`，优先于在线弹幕解析；老缓存无快照时才退回原精确地址或标题搜索。

### 4.2 落盘布局与 id

```
data/
  library.json                      片库配置（含密码）
  scrape-cache.json                 刮削缓存
  posters/                          海报落盘 + .index.json
  cache/
    tasks.json                      任务/批次清单（刻意不在 cacheRoot 下）
    video/<id>/                     一集
      playlist.m3u8                 HLS：引用已改成同目录文件名
      seg-00001.ts ...              HLS 分片
      res-0.bin ...                 KEY / MAP / EXT-X-MEDIA 的产物
      media.mp4                     直链单文件（扩展名按 Content-Type / URL 嗅探）
      manifest.mpd                  DASH：本地改写后的静态清单
      dash-video.m4s / dash-audio.m4s  DASH 选中的单文件音视频轨
      danmaku.xml                   本集专属弹幕快照（下载完成后预取）
      poster.jpg                    按魔数嗅探扩展名
      meta.json
    danmaku/<md5(key)>.xml          全局弹幕缓存（不占视频配额）
    transcode/<id>/                 转码产物
```

- 缓存 id 是 `md5(site|vodId|ep)` 前 16 位（`VideoCache.java:211-221`）；前端有一份同算法的
  纯 JS 实现，用来"进播放页前先看本地有没有"而不多打一次网络（`library.ts:1066-1075`）。
- `meta.json` 字段：`id / site / vodId / ep / name / sourceUrl / bytes / segments /
  createdAt / at / percent / poster / posterFile / vodName / vodYear / vodArea / vodRemarks`；
  1.6.7 起另有 `kind`（`hls`/`dash`/`file`）、`file`（本地媒体文件名）、`mime`、`danmakuUrl/danmakuHeader` 与
  `danmakuCached/danmakuSource/danmakuCount/danmakuParams/danmakuStatus`。
  `at` 是最近一次访问，配额淘汰按它排序，与 `createdAt` 分开（`VideoCache.java:702-726`）。
- 缓存根默认 `cache/video`，可用 `policy.cacheDir` 指到别的盘；相对路径按数据目录解析，
  绝对路径原样用；建不出来或不可写就退回默认（`VideoCache.java:66-89`）。

### 4.3 一集的下载过程

`VideoCache.run` 先探测播放地址类型（`probeSource`）：HLS m3u8、DASH MPD（仅 `SegmentBase`
单文件轨）或单文件媒体（MP4 / WebM / MKV / TS 等）。三种完成后都走 `finishDone`：预取弹幕快照、
置 `state=done`、执行配额淘汰。

**HLS**

1. **先抓海报**。几 KB，视频几百 MB；m3u8 被防盗链拦时，卡片上至少还有图和片名。
2. 拉清单，必须以 `#EXTM3U` 开头，否则判失败（"这不是 m3u8 清单"）。
3. 主清单只取**第一档**（`EXT-X-STREAM-INF` 后第一条），多码率并存会把"缓存一集"
   变成缓存整部片的所有码率（`VideoCache.java` 的 `firstVariant`）。
4. 收集资源：分片行 + 所有 `URI="..."`（KEY / MAP / MEDIA）。字幕也一起下，否则断网时字幕消失。
5. 4 路并发下载（`PARALLEL=4`），每片先写 `.part` 再原子改名。
6. 重写清单：所有引用换成同目录文件名；没下到的分片保留原地址（这一段断网会失败，但整集
   不会全废）；缺 `#EXT-X-ENDLIST` 就补上，否则部分播放器当直播一直等。
7. 一个分片都没下到 → 失败；分片齐了才预取弹幕（抢带宽会让下载更慢，
   且 m3u8 都拉不到时白花时间）。

`EXT-X-BYTERANGE` 的分片按"整份文件各存一次"处理：同一 URL 在多行出现时按行号区分文件名。
浪费空间但不会播错——存字节区间需要额外解析 Range 语义。

不做的事：**不把 HLS 合成 mp4**。仓库没有 ffmpeg 之外的复用能力，拼容器会丢掉"边下边播"；
导出时才有合并（见 §4.9）。

**DASH（1.6.7）**

- 只支持 `SegmentBase` 单文件轨：视频 / 音频 `Representation` 必须有 `<BaseURL>`、`SegmentBase`
  的 `indexRange` 与 `Initialization` 的 `range`；分片型 `SegmentTemplate` / `SegmentList` 会明确失败
  （"仅支持 SegmentBase 单文件轨"）。
- 视频按带宽 / 编码偏好选一档，音频有则选一档；分别流式下载成 `dash-video.m4s`、`dash-audio.m4s`
  （`.part` 支持 Range 续传）。
- 本地生成静态 `manifest.mpd` 指向两条分轨；`kind=dash`、`file=manifest.mpd`，完成后走 `finishDone`。

**单文件直链（1.6.7）**

- 非 m3u8 / MPD 的 `http(s)` 媒体按 `media.<ext>` 流式落盘（`downloadDirectFile`）；扩展名与 MIME
  由 `Content-Type` 和 URL 后缀推断（mp4 / ts / webm / mkv / mov / flv 等）。
- `.part` 支持 Range 续传、暂停 / 取消；`kind=file`、`file=media.<ext>`，完成后走 `finishDone`。

### 4.4 断点续传

判据是**文件存在且非空**，不比对字节数：上游分片会随广告插入变化，比长度会让
"已下载但上游改了"的分片永远续不上（`VideoCache.java:599-609`）。

先写 `.part` 再 rename 是必须的：直接写目标文件时进程被 kill 会留下"非空但截断"的分片，
而续传判据正是"非空"，那一片会被当成下好，表现为"播到某集必卡"（`:617-623`）。

续传不需要"下到第几片"的游标——文件名由清单行号决定，每个分片只由一个线程写，
`resume` 只是用同样的参数重跑（`VideoCache.java:1299-1308`）。`pause` 与 `cancel`
都只把状态置成 `paused` / `canceled`，区别只在用户意图，两者都能再续（`:1946-1954`）。
刻意不做"挂起线程再唤醒"：那要维护一组挂起中的 Future，进程重启后全丢，更脆。

### 4.5 配额与淘汰

| 项 | 默认 / 行为 | 说明 |
|---|---|---|
| `policy.cacheQuotaGb` | **缺失 / null = 自动配额** | `quotaAuto()`；安卓 / TV（ART/Dalvik）基础 8GB，其他端（桌面 / NAS / Docker 等）基础 32GB；按磁盘可用空间一半封顶（至少 128MB）。显式写入（含 0）后固定 |
| `policy.cacheEvictMode` | `lru` | `off` 只告警 / 返回提示，不删除 |
| 淘汰对象 | `state=done` | 按 `meta.at` 从小到大删，直到回到配额内；未下完、暂停、失败可续任务都不参与 |
| 磁盘安全垫 | `DISK_RESERVE_BYTES=128MB` | 可用空间 < 128MB 时，即使配额为 0（不限制）或设置了固定大配额，`lru` 也会清理最旧完成缓存；`off` 仍不删 |
| 写入值 | `0` = 不限制 | 自动配额在极端可用空间下最低 128MB（`MIN_AUTO_QUOTA_BYTES`） |

`at` 在**读取本地播放文件时**刷新（`handleCacheFile` 对 `.m3u8` 与 `media.*` 调 `touch`；DASH 的
`manifest.mpd` 目前没有触发 touch），不按创建时间：老片重看时 `createdAt` 不变，`at` 会刷新。

`GET /api/cache` 会返回 `quotaAuto` 与磁盘可用空间（`diskFreeBytes`）；缓存页「调整配额」在 4 / 8 / 16 / 32GB、
不限制、自定义 GB 与超限策略间保存，保存即把 `cacheQuotaGb` 固定写入 policy（不再走自动）。
页面「存储详情」同时展示实际缓存目录与可用空间。

改 `cacheDir` 必须重启后端：缓存根**进程内只解析一次**，否则任务跑到一半换盘，分片散落
两个目录、看起来"永远差几片"。`GET /api/cache` 的 `cacheDirReloadRequired` 就是告诉前端
这件事。

### 4.6 任务清单与重启恢复

- 清单在 `data/cache/tasks.json`，**不放 cacheRoot**：cacheRoot 可能被指到外接盘，
  换盘后还得能找到索引（`VideoCache.java:887-896`）。
- 原子写：`tasks.json.tmp` + rename；进程被 kill 不会留下半截 JSON（`:949-955`）。
- 分片进度每片都写会打满磁盘，`touchManifest` 按 **2 秒**节流（`:964-977`）。
- 启动时 `loadManifest` 把 `running` / `idle` 改判 `failed` + `error="backend restarted"`，
  有 `sourceUrl` 就置 `resumable`（`:1040-1045`）。**刻意不新增 `interrupted` 状态**：
  前端的状态联合里没有它，多一个值会让"下载中"的筛选静默漏掉这些任务。
- 清单剪枝：`done` 超过 7 天、批次超过 7 天从清单移除；失败任务不删，磁盘分片也不删
  （`pruneOldEntries`，`:1064-1085`）。

### 4.7 整季批量

`POST /api/cache/batch` 与 `POST /api/cache` 的 `items` 分支是两套东西：

- `batch` 走**全局固定 2 线程池**（`BATCH_POOL`，跨批次共享），一集下完再起下一集
  （`VideoCache.java:871-882`）。单批上限 500 集（`:884-885`）。
- 旧的 `items` 分支一次性把每集都 start，每集再 4 路分片：整季 20 集 = 80 条连接打同一源站，
  实测 429/断流（`library.ts:938-944`）。**不要退回那个分支。**
- 批次返回全部集的 id（含还没轮到的），没轮到的在任务表里是 `idle`，
  前端一拿到批次号就能渲染完整集列表（`VideoCache.java:1087-1093`）。

### 4.8 弹幕缓存与离线快照

弹幕是"离线看完一集"的一部分，分为职责不同的两层：

| 层 | 位置 | TTL / 生命周期 | 用途 |
|---|---|---|---|
| **离线快照** | `cache/video/<id>/danmaku.xml` + `meta.json` 中的 `danmaku*` 字段 | 随该集缓存；删除 / 配额淘汰视频时一起删；不受全局 30 天 TTL / LRU 影响 | 断网播放的权威来源 |
| 全局缓存（内存） | `TtlCache DANMAKU_CACHE` | 成功 30 分钟 / 失败 30 秒；上限 8 条 | 在线播放与预取复用 |
| 全局缓存（磁盘） | `cache/danmaku/<md5(key)>.xml` | 30 天（`VideoCache.DANMAKU_TTL_MS`），另有 200MB LRU 配额 | 在线播放跨重启复用；**不再是离线权威** |

全局磁盘 key 是 `dm|剧名|集`，综艺上下分段追加 `|上/下`（`ApiServer.fetchDanmakuAuto`）；
文件名取 key 的 MD5；剧名先去集号后缀，否则和播放时 key 对不上。

**离线快照（1.6.7）**

- 媒体全部下完后 `finishDone` 调 `prefetchDanmaku` → `ApiServer.resolveDanmakuForCache`，解析走与在线点播同一条链：
  1. 有精确直取地址且成功 → 直接作为快照来源（`status=direct` / `empty`，`source=spider` 或具体源）；
  2. 否则按 **片名 + 集数 + 年份 + 上/中/下分段** 并发跑各弹幕源，等到结果收敛或 15 秒上限
     （`CACHE_DANMAKU_BEST_WAIT_MS`），按在线补全同一套偏好选最优：聚合源条数不低于单源最大值的 50%
     时优先聚合源，否则取条数最多的单源；
  3. **质量门槛 `CACHE_DANMAKU_MIN_TAGS=120`**：标题搜索候选少于 120 条视为残缺 / 误匹配，直接丢弃
     （`status=low_quality`，不写快照）——离线宁可不显示，也不给错剧的弹幕。
- 快照用临时文件 + 原子改名写入 `cache/video/<id>/danmaku.xml`，同时把
  `danmakuCached / danmakuSource / danmakuCount / danmakuParams / danmakuStatus`
  写进该集 `meta.json`；`GET /api/cache?id=` 在有快照时返回
  `danmakuCacheUrl=/api/proxy/danmaku/xml?id=cache:<id>`。
- `GET /api/proxy/danmaku/xml?id=cache:<id>` 只读任务专属快照，不走上游；
  离线播放 `pickCachedPlay` 优先用它；老缓存没有快照时才退回原 `danmakuUrl` 或标题搜索。
- 预取失败 / 无结果 / 低质量**不算缓存失败**：视频照常 `done`，只是该集离线可能没有弹幕。
  删除该集缓存或配额淘汰时，快照随目录一起删除；设置页「清过期 / 全清弹幕」只清全局缓存，
  不动任何离线快照。

**全局在线缓存（仍服务在线播放）**

1. **预取复用同一解析链**，但离线采用任务专属快照，不再靠全局 key 碰运气，也不会因同名不同年 /
   错集覆盖丢弹幕。预取失败不算缓存失败。
2. **内存命中也要补落盘**：内存 30 分钟、磁盘 30 天；原来内存命中直接 return，
   "先在线看过再点缓存"的路径永远不写盘——日志说成功、磁盘零文件。
3. **"只查有没有"的探测不能复用 `danmakuDiskGet`**：那个函数命中会刷新 lastModified 并把
   activeKey 改成被探测的那一集。预取端点要用 `danmakuOnDiskUnread`。
4. **淘汰保护**：`danmakuCacheQuotaMb` 默认 200MB，`danmakuCacheEvictMode` 同 `lru|off`；
   判据是文件 `lastModified`（每次命中刷新，最久没动 = LRU）。淘汰**永不动正在播的那一集**
   （`danmakuActiveKey`），写盘后额外保护刚写完的 key（`extraProtectKey`）。
5. `GET /api/cache` 的 `danmakuBytes` / `danmakuCount` 只统计全局缓存，不占视频配额；
   `POST /api/cache/control` 的 `clearDanmaku` + `mode=expired|all` 也只清全局缓存；
   设置页「存储」给两个按钮：清过期 / 全清，后端不返回 `danmakuBytes` 时显示 `—` 而不是 `0`。

### 4.9 导出

| 端点 | 行为 |
|---|---|
| `GET /api/cache/export?id=` | 下载单个文件；有 ffmpeg 则 `-c copy` remux 成 mp4，否则按序拼成 `.ts`。Web 浏览器下载与 TV 原生「存到U盘」都用它 |
| `POST /api/cache/export-to` | 后端直接写到本机目录；**仅回环地址**可调。API 保留，但 PC / Web 的「保存到本机」入口已于 2026-10-30 删除，当前 UI 无调用方 |

- TV 的 U 盘导出在「我的缓存 → 打开某剧 → 卡片详情」：`存到U盘` 把第一集可播的已缓存集交给原生桥，
  由壳走 SAF 写 `content://` 外接存储；同一处可授权 / 更换导出目录（只做导出目的地，不是离线缓存目录），
  已导出文件列在缓存页顶部可直接播放。只有 TV 壳显示这个入口（`v-if="onTv"`）。
- 实际格式由响应头 `X-Meow-Export-Format` 说明（`CacheRoutes.java:437`）。
  浏览器下载读不到响应头，所以 Web 端只用它下载，格式提示交给 PC/TV。
- 合并只做 `-c copy`，超时 180 秒；`MERGING` 表挡住同一集并发导出，
  超过 10 分钟视为上次异常退出（`CacheRoutes.java:41-63`）。
- 下载中或正在合并的集拒绝导出，否则会得到一份不完整却"看起来成功"的文件。

### 4.10 端点表

```
# 必须进 ApiServer 的显式路由表（否则会被 /api/{site}/{action} 兜底当成站点名）
GET    /api/cache                      列表 + 总占用 + 配额 + 弹幕占用 + cacheDir
GET    /api/cache?id=                  单个任务状态 + 弹幕快照字段（danmakuCached/Source/Count/Params/Status/CacheUrl）
POST   /api/cache                      开始下载（单集；items 分支已不推荐）
DELETE /api/cache?id=                  删除缓存
POST   /api/cache/batch                整季批量（全局 2 路队列）
GET    /api/cache/status?batch=        批次聚合进度
GET    /api/cache/tasks                未完成任务（可续）
POST   /api/cache/resume               续传 {"id"} 或 {"ids":[]}
GET    /api/cache/export?id=           导出单文件
POST   /api/cache/export-to            写入本机目录（仅回环）
POST   /api/cache/control              暂停/取消/删除/清弹幕
GET    /api/cache/grouped              按剧聚合（「我的缓存」数据源）
GET    /api/cache/poster               本地海报

# 前缀分支，必须排在 /api/cache/ 兜底之前
GET    /api/cache/{id}/playlist.m3u8   本地 HLS 清单（断网时播它）
GET    /api/cache/{id}/manifest.mpd    DASH 本地清单（同一文件分支）
GET    /api/cache/{id}/media.<ext>     单文件直链缓存（同一文件分支）
GET    /api/cache/{id}/{file}          本地分片 / 密钥 / 弹幕快照
```

排序不是风格问题：`/api/cache/batch`、`status`、`tasks`、`resume`、`export`、`export-to`、
`control`、`grouped`、`poster` 都在 `/api/cache/` 前缀分支之前，否则会被 `handleCacheFile`
当成"取某个 id 的文件"回 404，前端看到"批量下载接口不存在"这种假故障（`ApiServer.java:1469-1533`）。

`/api/cache/{id}/{file}` 是缓存分片唯一的出口（转码产物另有 `/api/transcode/{id}/{file}`）：

- `id` 与文件名都只允许单段，出现 `..` 或分隔符直接 404；
- 文件名还要拒 `:`——Windows 上 `resolve("P:policy.json")` 是盘符相对路径，能越出缓存目录
  （安全审计 C4，`VideoCache.java:1871-1893`）；
- 只在取 `.m3u8` 时 `touch`，否则一集几十上百个分片会把 meta 写爆；
- 支持单段 Range，`Cache-Control: public, max-age=31536000, immutable`
  （`CacheRoutes.java:736-796`）。

### 4.11 海报缓存

`/api/proxy/image` 先查 `data/posters/`，命中就一次网络请求都不发；断网超过一天或
WebView 缓存被清后，整面海报墙不会裂（`PosterStore.java:14-28`、`ApiServer.java:11176-11180`）。

- 文件名是 `sha1(url) + 扩展名`，按 URL 去重，天然支持多个片名共用一张图。
- 索引 `posters/.index.json` 只用于淘汰时知道"哪个 URL 对应哪个文件、多久没访问"，
  丢了会变成 orphan 目录、下次写入时清掉。
- 配额 1GB，单张超过 8MB 不存（防把视频/畸形响应当图片），淘汰到 90% 为止
  （`PosterStore.java` 的 `MAX_BYTES` / `MAX_ONE`）。
- 索引读取用双重检查而不是整方法 `synchronized`：热路径每张海报都调，
  实测 12 线程排队时 6 张并发每张 4.1 秒（`PosterStore.java:63-75`）。

---

## 五、与既有链路的关系

1. **不复用代理**。`/api/proxy/stream` 的目标是调用方任意给的 URL，`/api/library/stream`
   只认配置里的库 + 相对路径；合并等于把"任意 URL 访问"交给片库入口。
2. **不注册成 site**。片库不计入 `/api/sites`，不参与 `searchAll` / `liveAll`，
   也不影响健康降级；详情与播放走自己的端点。
3. **不写片库目录**。片库是只读资产：刮削结果写 `scrape-cache.json`，海报写 `posters/`，
   转码产物写 `cache/transcode/`，缓存写 `cache/video/`。
4. **`/api/health` 无条件上报 `webdav` 能力**（`ApiServer.java:1654`）。即便某次部署
   连不上任何 WebDAV，前端也不会隐藏相关 UI——这是已知的粗糙点，不是判据。
5. **`/api/webdav` 没有 SSRF 校验**，且 `writeRequiresAuth` 对 GET 一律放行
   （`ApiServer.java:1038-1042`），带 body 的 GET 可以绕过写鉴权。片库端点**没有**复用它的实现；
   这条通道留给同步/备份，单独按安全整改排期。

---

## 六、改这块之前必读

**① 片库与 `/api/proxy/*` 刻意分离，不要合并**
代理接受任意 URL；片库只访问配置里声明过的根，路径由服务端拼接。合并等于把"任意 URL 访问"能力交给片库入口。

**② `/api/library/stream` 必须支持 Range**
2GB 一集没有 206 就没法 seek；本地与 SMB 分支是自己实现的单段 Range，不要换成 `Files.copy`。

**③ 整季下载走 `/api/cache/batch`，不要用 `POST /api/cache` 的 `items` 分支**
后者每集再 4 路分片并发，整季 20 集 = 80 条连接打同一源站，实测 429/断流。`batch` 走全局 2 路队列（`VideoCache.BATCH_POOL`）。

**④ 续传判据是"文件存在且非空"，不比对字节数**
上游分片会随广告插入变化；分片先写 `.part` 再 rename，避免 kill 时留下"非空但截断"的文件被当成已下好。

**⑤ `policy.cacheDir` 进程内只解析一次**
每次重读会让任务跑到一半换盘、分片散落两个目录。改它必须重启后端（`GET /api/cache` 的 `cacheDirReloadRequired` 会告诉你是否还没生效）。

**⑥ 弹幕预取必须复用播放时的抓取函数，且不能顶掉"正在播"的保护**
磁盘 key 差一点就永远命中不了；`touchDanmaku` 只能标真正在播的那一集，预取下一集要用 `enforceDanmakuQuota(extraProtectKey)`，探测是否存在要用 `danmakuOnDiskUnread`（它不动 LRU 与 activeKey）。

**⑦ 转码不能拿首次响应判成败**
`POST /api/transcode` 只是把任务排上，此时 `state=running` 且 playlist 为空，必须轮询等分片就绪（实测踩过：界面报"转码不可用"，后端其实已有 79 个分片）。

**⑧ 缓存文件端点要同时挡 `..`、分隔符与 `:`**
Windows 的盘符相对路径（`P:policy.json`）能越出缓存目录读到 `policy.json`，里面有 `authToken`（安全审计 C4）。

---

## 附：按符号名定位

行号会漂，符号名不会。改这块时按下面的名字 grep：

```bash
# 片库核心
grep -n "listWebdav\|listLocal\|listSmb\|resolveLocal\|parseMultiStatus\|propfind" \
  server/host/src/shared/core/Library.java

# 片库路由与 Range
grep -n "handleLibrary\|handleLibraryStream\|sendLocalLibraryFile\|sendSmbLibraryFile\|hasDotDotSegment" \
  server/host/src/shared/routes/LibraryRoutes.java

# 缓存核心
grep -n "cacheRoot\|idFor\|enforceQuota\|private static void run\|prefetchDanmaku\|startBatch\|loadManifest\|clearDanmaku" \
  server/host/src/shared/core/VideoCache.java

# 缓存路由
grep -n "handleCache\|handleCacheFile\|handleCacheExportTo\|MERGING" \
  server/host/src/shared/routes/CacheRoutes.java

# 文件名解析与前端契约
grep -n "parseVideoName\|parseFolderName\|groupByTitle\|dirKindOf\|coverTitleFor" \
  client/apps/web/src/api/library.ts
```
