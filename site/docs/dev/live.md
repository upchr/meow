# 直播

直播页是**聚合视图**，不是逐站浏览。输入有两类：spider 的 `liveContent`（`/api/live`）与
IPTV 播放列表（`config.sites.json` 的 `lives` + 三条内置源）。后端只返回站点分组和播放列表
清单，不解析 m3u；播放列表由前端逐条交给 `/api/live/playlist` 解析，再由 `liveMerge.ts` 合并。
现有 jar 里没有类实现 `liveContent`，播放列表是实际来源。

## 一、两个来源

| 来源 | 从哪来 | 谁解析 | 现状 |
|---|---|---|---|
| 站点直播表 | spider 的 `liveContent` | 后端 `/api/live` 直接给 `groups` | jar 里 72 个类 0 个实现（`ApiServer.java:11926-11927`），通常为空 |
| IPTV 播放列表 | `config.sites.json` 的 `lives` + 内置三条 | 前端逐条调 `/api/live/playlist` | 事实上的唯一来源 |

- 用户源**存在后端**（`/api/lives` → `saveLives` → `config.sites.json`），不是前端本地；
  设置页「直播源」只动 `lives` 表，不碰 `sites`（`ApiServer.java:2885-3075`）。
- 内置源由 `livesWithBuiltin()` 注入，与用户源**并存**，不是二选一（`:12001-12027`）。

### 1.1 内置的三条源

`BUILTIN_LIVES` 预置三条（`ApiServer.java` 的 `BUILTIN_LIVES`）：

| 名称 | 地址 | 量级（上游会变） |
|---|---|---|
| 直播源（每日更新·社区维护） | `https://gh-proxy.com/raw.githubusercontent.com/vbskycn/iptv/refs/heads/master/tv/iptv4.m3u` | 约 335 个唯一台 |
| 公共直播源（每日更新） | `https://guovin.github.io/iptv-api/result.m3u` | 约 836 条 → 332 个唯一台 |
| iptv-org 中文台 | `https://iptv-org.github.io/iptv/languages/zho.m3u` | 222 个唯一台 |

**为什么用语言包而不是国家包**：zho 有 222 个唯一台，cn 只有 152 且 145 个被 zho 覆盖；
zho 独有 78 个（港澳台、CCTV-4 各洲版、CGTN 等）。一条顶替 cn+hk+tw 三条，代价是解析
0.7s 而不是 0.15s（`ApiServer.java:11946-11954`）。数量会变，判断源是否可用看
`/api/live/playlist` 的 `ok` / `channels`；Guovin 条数在代码注释里一处 836（`liveMerge.ts:11`）、
一处 837（`ApiServer.java:11931`），都是抓取快照，不必互相"纠正"。

| 行为 | 说明 |
|---|---|
| 逐条删除 | `DELETE /api/lives {url}`；内置源不在表里时写 `builtinLiveOff` **URL 数组**（兼容旧 boolean，`ApiServer.java:11965-11988`） |
| 不会自动回来 | 未清标记前不再追加。注意不是「表空/首次启动才补」——每次读列表都追加未禁用的内置源（`:12011-12027`；`:11937` 的旧注释与实现不符） |
| 恢复默认 | `POST /api/lives {resetBuiltin:true}` 清标记（`:2995-3006`） |

**三条风险**（设置页说明文字里也写了）：①第三方转播流，版权状况不明；②别人的服务器，
挂了就是挂了；③走 CDN/GitHub Pages，国内网络可能不稳（`ApiServer.java:11939-11941`）。

## 二、后端聚合：`/api/live`

返回 `{tried, failed, groups[], playlists[]}`：

| 字段 | 含义 |
|---|---|
| `tried` / `failed` | **站点数**，不是播放列表数；空返回、异常、解析失败都计入 `failed`（`ApiServer.java:2833-2854`） |
| `groups` | 只有 `liveContent` 有实现时才非空；`urls` 里的 `$备用名` 原样透传（`:2759-2760`） |
| `playlists` | `livesWithBuiltin()` 的 `{name,url}`，**没有 count**（`:2861-2872`） |

`tried == failed` 只说明所有站点的 `liveContent` 没给东西，播放列表仍可能完全可用——这正是默认状态。

- 总预算 **12 秒**（`LIVE_TOTAL_TIMEOUT_MS`，`ApiServer.java:2745`）。`CompletionService` 谁先回谁先收，但响应在预算结束（或全部返回）时**一次发出**，不是流式（`:2796-2873`）。
- body 可带 `sites` 收窄目标；默认全量并跳过 `isSiteSkipped`（`:2768-2782`）。
- **直播页首屏不再等 `/api/live`**（1.6.7）：`LiveView` 先从毫秒级的 `/api/lives` 拿源表、逐条解析 m3u/txt 并渐进合并展示；`/api/live` 的 spider 聚合只在后台刷新，有新分组才更新（`LiveView.vue` 的 `load` 与后台 `fetchLive`）。

### 2.1 播放列表解析 `/api/live/playlist`

- `POST {url}`。同时认 m3u（`group-title`）与 txt（`分组名,#genre#`）（`ApiServer.java` 的 `parsePlaylist`）。
- 没有分组信息归「未分组」；非 http 地址丢弃。「更新时间 / 更新日期」这类元数据分组整组丢弃，它不是频道。
- 走宽松档 SSRF：允许局域网（自建 IPTV hub 是真实场景），仍拒回环与链路本地；8s connect / 20s read。
- 响应带 `updated`（取自 `Last-Modified`）和 `epg`（取自 `#EXTM3U` 的 `x-tvg-url` / `url-tvg`，只取第一个 http(s) 地址）；前端据此显示「更新于 X 天前」和加载节目单。
- 每个频道除 `name / urls` 外还解析 `logo`（`tvg-logo`）、`epgId`（`tvg-id`）、`catchup / catchupSource / catchupDays`，以及**逐线路** `headers`（与 `urls` 下标对齐）：支持 `#EXTINF` 的 `http-user-agent` / `http-referrer` / `http-origin` / `http-cookie` / `http-header`，以及 `#EXTVLCOPT:http-*`；`#EXTGRP:` 作为无 `group-title` 时的分组兜底。
- 同目录若存在验活生成的 `live-status.json`，请求带 `status:true` 时会一并返回 `sourceHealth` 摘要（`alive/total`、最后检查时间、检测节点），不影响播放列表本身。

### 2.2 逐线路请求头与多源合并

- `liveMerge.ts` 的 `mergeSources` 把逐线路 `headers` 与 `urls` 同步合并、去重和重排；台标、EPG id、catchup 元数据取首个非空值。
- `LiveView.vue` 的 `lineHeaderOf()` 合并「线路 header + 源级 `ua`」后交给 `/api/proxy/stream`；线路显式 `User-Agent` 优先于源级 UA。
- 回看等临时地址（不在 `current.urls` 内）通过 `switchUrl(url, { headers })` 携带当前线路请求头。

### 2.3 EPG 节目单与回看

- 后端 `POST /api/live/epg {url}` 拉取 XMLTV 并解析，返回 `channels[id] = {names, programs:[{start,stop,title,desc?}]}`（时间为 epoch 毫秒）；禁用 DTD/外部实体，服务端缓存 15 分钟。
- 前端 `ensureEpg()` 按播放列表头部 `epg` 或源配置 `epg` 懒加载并合并节目表；`findEpgChannel()` 优先 `tvg-id`，再按归一化台名匹配。
- 频道顶栏与频道列表显示「当前节目 / 下一档」；底栏「节目单」打开当前台节目面板。
- 支持 M3U `catchup-source` 常见模板：`${(b)yyyyMMddHHmmss}`、`${(e)yyyyMMddHHmmss}`、`${start}`、`${end}`（Unix 秒）。已结束且有有效模板的节目标「回看」，点击切到回看地址；没有模板的节目显示「已结束」不可点。时移/暂停直播仍不支持。

### 2.4 TVBox / 源包 `lives[]` 导入

- `POST /api/live/tvbox-lives {url}`（或 `{json}`）读取 TVBox `tvbox.json` 或源包配置：
  - 根对象有 `lives[]` 时归一化返回 `sources[]`（带 `supported/reason`，`type=3` 或非 http(s) 标不支持）；
  - 根对象是多仓索引（`urls[]`）时返回 `multi:true, repos[]`，前端选仓后再读。
- `POST /api/lives/import {items:[...]}` 把勾选条目按 `url` 去重合并进本地 `lives`（不碰 `sites`），返回 `added/updated/skipped`。
- 设置页「直播源」提供「从 TVBox / 源包导入直播源」区块；配置读取预览卡也会提示源包带了多少条直播源，并可一键跳到该区块读取。
- 导入只更新元数据白名单字段（`name/url/type/ua/timeout/playerType/epg`），不覆盖已有站点表；已有直播源默认保留，仅按 URL 合并。

### 2.5 验活脚本与源状态

- 验活脚本在源包仓库侧：`deploy/source-pack/check_lives.py`（纯标准库），逻辑覆盖 HLS 清单 → 最高码率变体 → 媒体清单 → 首个分片、VOD/ENDLIST、`--freeze-sec` 冻结流复验、FLV/TS/网页频道识别，并尊重逐线路请求头。
- 单出口：`--input live.m3u --out live.m3u --status node.json --node 节点名`；多出口：各节点分别产出 raw 状态，再 `--merge node-a.json node-b.json --out live.m3u --status live-status.json`，任一出出口判活即保留该线路。
- 生成的 `live-status.json` 含 `updated/nodes/total/alive/totalLines/aliveLines/channels[]`；放在播放列表同目录时，前端请求 `/api/live/playlist` 带 `status:true` 即可展示「可播 x/y」。源服务仍只做静态托管，验活由独立定时任务执行。

## 三、前端合并：`liveMerge.ts`

六个纯函数：`normChannelName` / `cleanChannelName` / `zhGroupName` / `mergeSources` /
`sourceCountOf` / `describeSources`。`mergeSources` 是两遍式（`liveMerge.ts:140-160`）：

1. 逐源逐分类建结构，**分类内**同名台只建一行；同时把每条线路塞进「归一化台名 → 线路」全局池。
2. 回填：每个分类里的台从池里取全部线路。

- **分类之间不合并行**：CCTV-1 在「央视」和「4K 专区」各出现一次，用户看到两行。全局去重
  会让分类里的台被搬走甚至整类消失（反例见 `liveMerge.ts:147-160` 的注释）。
- **线路池是全局的**：同一个台在任意分类里点，都能切它全部线路——跨源提可播率正是
  合并的目的。规范名取首次出现的写法，清掉 `[Geo-blocked]` 这类噪音（`liveMerge.ts:199-204`）；
  分类归属由源顺序决定；`LiveView.vue` 的 `orderedLives()` 会按源健康得分重排：有成功记录时
  得分高的在前，没有记录时「上次用的 → 内置每日更新 → 其余」；默认空表时 vbskycn 社区源（内置 `BUILTIN_LIVES` 首条）在列表首位。

归一化刻意不做两件事（`liveMerge.ts:53-59`）：不去 `4k` / `8k`——`CCTV-4K` 是独立频道；
不做中英互译——`Anhui TV` 与 `安徽卫视` 无法可靠关联，宁可并列两行。英文分组名按 `GROUP_ZH`
映射，未命中保留原文，不塞进「其他」。`preferUrl` 只重排线路池顺序，不改分类归属
（`:219-233`）；同一 URL 在池内去重（`:205-210`）。设置页可关掉多源合并（`prefs.liveMerge`）：
关掉就只打开上次用的那条源，退回单源行为（`LiveView.vue:468`、`:704-706`）。

实测两源归一化交集只有 14 个台（合并后约 471 个）：重复台不是主要矛盾，**分类名中文化**
才是（`liveMerge.ts:9-16`）。

## 四、坏台与坏线

```
起播 4.5 秒没画面（readyState < 3 且 currentTime == 0）
  ├─ 同台还有未尝试线路 → 未超过 9 秒试线预算 → 换线路（记录线路失败）
  │                         └─ 预算用完 → 停，给「继续试剩余线路」
  └─ 同台线路试完       → 换下一个台（跳过已知坏台；autoSkipCount++，到 5 停）
                            └─ 停，给「继续看下一个台」
```

同一个出口 `markBadAndAdvance()` 被四个入口触发：起播看门狗超时、hls.js
`fatal`、`<video>` 的 `@error`、以及"自动播放被策略拒绝 8 秒"（缓冲看门狗）。
每次判定先记**线路级**失败 `noteLiveLineFail(频道名, 来源, URL)` 并给来源扣分；
**频道级**失败 `markLiveFail(频道名)` 同一轮只记一次（`channelFailCycle`），
避免一台 6 条死线把频道连记 6 次坏。错误浮层已停在等待用户决定（`recoveryAction`）时，
后续看门狗不再重复累加失败。

- 起播窗口 `BAD_CHANNEL_MS = 4500`。原来 3 秒会把「慢但能播」的 HLS 台判成坏台
  （实测首屏 5–8 秒），整组跳完还报「全都放不出来」。
- **成功判据是 `readyState >= 3`（CAN_FUTURE_DATA）或 `currentTime > 0`**。
  旧代码用 `>= 2`：移动端常见"分片拉到了、解码不出画面"（`canplay` 是 3，
  `playing` 没来）会被误判成"这个台好的"，永远不跳台也不报错（#3）。
- 两个计数器**必须分开**。混用会让「试试下一条线路」被算成「跳了 N 个台」，
  整组很快被误判成全坏，用户看到的是「换台了但没播」。
- `MAX_AUTO_SKIP = 5`，超过就停下提示「连续 5 个频道都放不出来，先停在这里。可能是网络或播放列表过期了。」，
  并给「继续看下一个台」按钮；换台/换线定位用对象引用或下标，不能用台名：
  同名频道很多（CCTV1 × 200），按名字 `findIndex` 会「换到自己」。
- **同台试线预算 `LINE_TRIAL_BUDGET_MS = 9000`**（1.6.7）：同台多条线路共享 9 秒总预算，
  未尝试集合用 `lineAttempted`，不用旧的 `lineTryCount < urls.length - 1`；预算耗尽不再继续自动试线，
  停下提示「当前频道自动试线超过 9 秒，已停止自动尝试。可继续试剩余线路或换下一个台。」，
  `recoveryAction='continue-lines'`；`continueAfterLimit()` 会重置预算起点再切下一条未试线。
- 自动跳台用 `nextHealthyChannelIndex()`，优先跳过 `isLiveBad()` 的已知坏台（24h 内连续失败 ≥2
  且之后没成功过），全坏则回到下一个台。成功后 `clearSkipError()` 只清掉连续跳台/自动试线错误，
  避免「画面已出来但红字还说全挂了」。
- `<video>` 必须挂 `@error`：`v.src = src` 的原生 HLS 分支（Safari/桌面无 hls.js、
  安卓原生 HLS、混合内容被拦）失败时没有任何事件，只有 `buffering` 永远 true（#3）。
- 自动播放：`autoPlayPending` 标记"已发起 play() 但还没 playing"；缓冲看门狗据此
  区分"用户暂停"和"策略拒绝"，后者 8 秒后按坏台处理。

### 4.1 线路级健康（`meow.live.lineHealth.v1`，1.6.7）

`stores/liveHealth.ts` 的线路健康按 `频道名 | 来源名 | 去 query/hash 的 URL` 记，TTL **7 天**，
最多 6000 条：失败 `fails++`，真的出画面 `noteLiveLineOk()` 清零。`sortLiveLines()` 稳定排序：
上次成功过的排最前 → 有失败但没到坏线 → 坏线（≥2 次失败且之后没成功）最后 → 未知保持原顺序。
线路健康只影响排序与提示，不会永久禁掉一条线。

### 4.2 频道级健康（`meow.live.health.v1`）

`/api/live` 的 `tried/failed` 是**源级**统计（多少站点返回了频道），完全不碰频道 URL；
原来界面写「已试 N 源 · 无直播 M」，用户以为"源健康 = 每个台都能播"（#1）。

`stores/liveHealth.ts` 把运行时判定落盘：

- 连续失败 ≥2 且之后没成功过 → 列表灰显 + 「上次不可播」+ 排到同组末尾
- 任意一次真的出画面（`playing`）→ 失败计数清零
- TTL 24h：直播源时好时坏，不许永久判死
- 只按**频道名**记（URL 每天变）；同组排序用稳定排序，其余保持 m3u 原顺序

## 四点五、网页频道（HTML 页面源）

直播订阅里会出现整页网页而不是媒体流：例如 `Newbox_webview.txt` 里的地方台/官网链接，以及
央视频、广东台这类网页播放器。`LiveView` 的处理顺序（`switchUrl` → `openWebChannel`）：

1. 带 `webview://` 前缀（Newbox 网页源约定，如 `webview://https://www.yangshipin.cn/tv/home?pid=...`）→ 剥掉前缀直接走网页频道，保留原始 URL 用于线路匹配；
2. 剥掉前缀后的扩展名能看出是 `.html/.htm/.xhtml` → 直接走网页频道，不进 `<video>` 与坏台看门狗；
2. `.m3u8` / `.flv` → 原有 HLS / mpegts.js 路径；
3. 其余地址经同源代理嗅探 Content-Type：
   - `text/flv` → mpegts.js；
   - `mpegurl` → hls.js；
   - `text/html` / `application/xhtml+xml` → 网页频道（嗅探阶段不启坏台看门狗）；
   - 其余 → 原生 `<video>`。

网页频道的出口按端能力自动选，不新增导航入口：

| 端 | 打开方式 | 实现 |
|---|---|---|
| Android TV | 端内全屏 WebView 页 | `meowTv.openLiveWebThemed` → `LiveWebActivity`（桌面 UA、媒体自动播放、返回键/返回按钮先 `goBackOrFinish()` 退网页上一页，网页历史到根才回直播页；方向键驱动主题色「围巾小熊」虚拟鼠标（概念稿三态贴纸：正常坐姿小熊 / 悬浮举爪跳跃小熊 / 点击趴地眯眼小熊；素材青色围巾/耳内在运行时替换为当前强调色，发送原生 hover + mouseover/mousemove 事件，OK 键在指针位置注入原生触摸点击，指针贴到上下边缘再按同方向时调用 `__meowTvCursorScroll` 自动滚动页面（优先滚指针所在可滚动容器，找不到再滚 window），CH+/CH- 或 PageUp/PageDown 翻页；强调色取页面 `--color-accent`，返回文案由调用方传入；步伐 12/24/36/48dp 由设置页「直播源 → 网页直播鼠标」在 TV 横屏显示并同步到 `LiveWebActivity` 的 SharedPreferences） |
| iOS | 端内 Safari 视图 | `meowIos.openLiveWeb` → `SFSafariViewController` |
| Windows / macOS 桌面 | 系统默认浏览器 | 复用现有 `desktop_open_url` Tauri 命令 |
| 纯浏览器 | 当前错误浮层的 `target=_blank` 打开链接 | 无原生桥时的兜底 |

设置页各配置区的「看《…》说明」在 TV 横屏复用同一端内网页（`openLiveWebPage(url, what, '设置')`），
带虚拟鼠标、边缘滚动与逐级返回；TV 竖屏或老壳仍走复制链接兜底。

注意：`Newbox_webview.txt` 中大多数 `live.ottiptv.cc` 链接实测会 302 到斗鱼/虎牙/YY 的 FLV，
现有“代理跟随跳转 + Content-Type 嗅探 + mpegts.js”链路即可播放；只有最终响应为 HTML 的
地址才进入网页频道分支。网页频道的登录/会员/DRM 由页面自己处理，不做绕过。

## 五、缓存

- **模块级会话缓存**必须写在普通 `<script>` 而不是 `<script setup>`：后者每个组件实例一份，
  退出再进就重新初始化，缓存永远命不中（`LiveView.vue:1-16`）。
- 磁盘缓存 `meow.live.disk.v1`（localStorage），TTL **6 小时**，只存「拿到分组」的结果；
  900 台约 120KB（`LiveView.vue:378-390`）。
- stale-while-revalidate：命中缓存先起播，后台再拉 `/api/live` 与 m3u，新数据回来才替换，
  正在播的流不受影响（`LiveView.vue:603-627`）。写盘防抖 **800ms**：渐进合并时每条源回来
  都会触发快照（`LiveView.vue:401-431`）。
- m3u 解析结果按 URL 缓存（`PARSE_TTL` = 10 分钟，`LiveView.vue:23`）；手动刷新会先清掉它
  （`:624-625`）。
- 初次 `loading` 是 `false`：有缓存时不能再用全屏转圈盖住已起播的画面（`LiveView.vue:59-70`）。

## 六、EPG 与频道体验

- 全仓有 EPG 解析（`liveEpg` + 后端 `/api/live/epg`），但只展示当前/下一档和当前台节目面板；不做录制、时移。
- 直播页频道面板（触屏/桌面）支持台名/当前节目搜索、收藏（`meow.live.favorites.v1`）、隐藏已知不可播（`meow.live.hideBad.v1`，当前台不隐藏）。
- 遥控器数字键可输入 1–3 位频道号，停 750ms 自动跳台；频道号按当前分类去重列表的 1-based 序号计算。
- 面板内不能放原生 `<input>/<button>`（tv-nav 会抢方向键）；搜索框用 `contenteditable` div，且 TV 形态隐藏，TV 仍走原页面状态机。

## 七、改这块之前

| 要改什么 | 先看 |
|---|---|
| 加 / 改内置源 | `BUILTIN_LIVES` + `builtinLiveOff`；设置页「836 / 222」是写死文案（`SettingsView.vue:5455-5457`），改常量要同步改 |
| 改去重 / 合并规则 | `liveMerge.ts` + `tests/live-merge.test.ts`。仓库没有 `test` 脚本，在 `client/apps/web` 下跑 `./node_modules/.bin/vitest run tests/live-merge.test.ts` |
| 改换台策略 | 两个计数器 + `MAX_AUTO_SKIP` / `BAD_CHANNEL_MS`，见 §四 |
| 改缓存时长 / 首屏 | `DISK_KEY` / `DISK_TTL` / `PARSE_TTL`，注意模块级 `cache` 的位置 |
| 改播放列表格式 | `parsePlaylist` + `isMetadataGroup`；txt 的 `#genre#` 是行业写法，不能删 |

## 相关

- 用户操作：[点播与直播](/guide/vod-live)
- 源包 `lives` 字段：[源包与配置格式](/ecosystem/source-format)
- 前端整体结构：[前端手册](./frontend.md)
