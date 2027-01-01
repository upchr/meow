<p align="center">
  <img src="client/brand/logo.svg" width="96" height="96" alt="猫窝 Meow" />
</p>

<p align="center">
  <strong>简体中文</strong> · <a href="README.en.md">English</a>
</p>

<p align="center">
  <a href="https://github.com/upchr/meow/releases/latest"><img src="https://img.shields.io/github/v/release/upchr/meow?label=release" alt="Release" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/upchr/meow?label=license" alt="License" /></a>
  <img src="https://img.shields.io/badge/platform-lightgrey" alt="Platforms" /><a href="https://upchr.github.io/meow/guide/pc.html"><img src="https://img.shields.io/badge/Windows-2ea44f" alt="Windows" /></a><a href="https://upchr.github.io/meow/guide/macos.html"><img src="https://img.shields.io/badge/macOS-2ea44f" alt="macOS" /></a><a href="https://upchr.github.io/meow/guide/ios.html"><img src="https://img.shields.io/badge/iOS-2ea44f" alt="iOS" /></a><a href="https://upchr.github.io/meow/guide/tv.html"><img src="https://img.shields.io/badge/Android-2ea44f" alt="Android" /></a><a href="https://upchr.github.io/meow/guide/fnos.html"><img src="https://img.shields.io/badge/fnOS-2ea44f" alt="fnOS" /></a><a href="https://upchr.github.io/meow/guide/web-docker.html"><img src="https://img.shields.io/badge/Docker-2ea44f" alt="Docker" /></a>
  <a href="https://github.com/upchr/meow/stargazers"><img src="https://img.shields.io/github/stars/upchr/meow?label=stars" alt="Stars" /></a>
</p>

<p align="center">
  <a href="https://github.com/upchr/meow/releases/latest"><strong>⬇️ 下载最新版</strong></a>
  · <a href="https://upchr.github.io/meow/guide/quick-start.html">快速开始</a>
  · <a href="https://upchr.github.io/meow/">文档站</a>
  · <a href="https://upchr.github.io/meow/reference/changelog.html">更新日志</a>
</p>

<p align="center">
  <a href="https://upchr.github.io/meow/reference/contributing.html">参与贡献</a>
  · <a href="#交流群">交流群</a>
  · <a href="docs/00-目录索引.md">技术文档</a>
</p>

# 猫窝 Meow

**手机、电脑、电视、NAS，同源同进度。** 一套前端覆盖 Web / Windows / macOS / iOS / Android TV / fnOS；弹幕、直播、网盘片库、音乐与 KTV、AI 助手开箱即用。

- 🎨 **同一份 UI**：浏览器、Windows / macOS、iOS、Android TV 共用一套 Vue 前端，界面、交互与设置一致。
- ⚙️ **同一套功能**：播放、弹幕、直播、片库缓存、音乐与 KTV、AI 助手各端同步迭代，不分叉。
- 🔌 **同一份源能力**：同一套 spider jar 与配置语义，同一份源包各端都能加载。

<table align="center">
  <tr>
    <td align="center" width="50%"><img src="docs/screenshots/readme-home.jpg" alt="桌面首页 · 继续观看与分类" /><br /><sub>首页 · 继续观看与分类</sub></td>
    <td align="center" width="50%"><img src="docs/screenshots/readme-player.jpg" alt="播放页 · 弹幕与选集" /><br /><sub>播放 · 弹幕与选集</sub></td>
  </tr>
</table>

---

## 下载安装

所有安装包都在 [GitHub Releases · 最新版](https://github.com/upchr/meow/releases/latest)（`latest` 始终指向最新一版），按设备选：

| 设备 | 装什么 | 怎么装 |
|---|---|---|
| 飞牛 fnOS | `MeowTV_01_fnos_x86_*.fpk` / `MeowTV_01_fnos_arm_*.fpk` | [飞牛指南](https://upchr.github.io/meow/guide/fnos.html) |
| 安卓电视 / 投影仪 / 手机 | `MeowTV_02_tv_*.apk` | [TV 指南](https://upchr.github.io/meow/guide/tv.html) |
| iPhone / iPad | `MeowTV_03_ios_*.ipa`（未签名，需自签） | [iPhone / iPad 指南](https://upchr.github.io/meow/guide/ios.html) |
| Windows | `MeowTV_04_win_setup_*.exe`（安装版）/ `MeowTV_04_win_portable_*.zip`（免安装） | [PC 指南](https://upchr.github.io/meow/guide/pc.html) |
| macOS | `MeowTV_05_macos_arm64_*.dmg`（Apple 芯片）/ `MeowTV_05_macos_x64_*.dmg`（Intel） | [macOS 指南](https://upchr.github.io/meow/guide/macos.html) |
| NAS / 服务器 / 浏览器 | 不下载：Docker 起后端，浏览器打开 `http://<主机>:30010` | [Web Docker](https://upchr.github.io/meow/guide/web-docker.html) |

不确定装哪个：看[快速开始 · 路线选择](https://upchr.github.io/meow/guide/quick-start.html)。完整资产清单与校验见[下载与版本](https://upchr.github.io/meow/reference/downloads.html)。

> 启动后可直接使用内置的豆瓣、红果短剧与哔哩哔哩入口；其他常见站点仍在设置页导入你自己的源配置。

更完整的构建、源包和部署说明见[文档站](https://upchr.github.io/meow/)。

<details>
<summary><strong>开发声明与内容边界</strong>（点击展开）</summary>

> **AI 全链路开发声明**：代码、文档、测试与发版流程全程由 AI 驱动，作者精力有限无法逐版本人工验证；升级请自行斟酌风险，遇问题可提 issue 或降低版本处理。
>
> 本项目不内置第三方爬虫片源；仅提供少量免配置公开入口（豆瓣元数据、红果短剧、哔哩哔哩）；哔哩哔哩支持游客浏览，登录自己的账号后可看更高清晰度、发弹幕、评论与一键三连等；其他站点配置、爬虫包与弹幕数据由用户自行导入和更新。

</details>

---

## 能做什么

1. 🧩 **一套前端，全端同源** —— 手机、电脑、电视、NAS、飞牛共用同一套界面与源生态。WebDAV 同步观看进度。
2. 🌐 **开放源生态** —— 支持 TVBox / Fongmi 爬虫包、drpy、Python、猫源等生态。
3. 🅱️ **内置 B 站与红果短剧** —— 免配置直接用；B 站登录后可用弹幕、评论、三连等账号功能。
4. ▶️ **点开就播，卡了自动换线** —— HLS / DASH / HTTP-FLV；自动换线、续播、字幕、投屏。
5. 📺 **直播与弹幕** —— 站点聚合 / IPTV / 网页直播，EPG、回看、坏台自动跳过；弹幕多源兜底、样式可调。
6. 🗂️ **网盘与 NAS 片库** —— 10 家网盘 + WebDAV / SMB / 本地，海报刮削、按需转码、离线缓存。
7. 🎵 **音乐、KTV 与音响（实验性初版）** —— 本地 / NAS 曲库、网易云 / QQ 音乐 / 酷狗 / 酷我在线搜索与榜单、洛雪源、个人平台歌单扫码同步、离线下载；客厅 KTV 扫码点歌，DLNA / 小爱音箱输出与小爱语音点歌。
8. 🧠 **AI 助手** —— 查片、查源、排错。

> 🧪 **待发布**：音乐与 KTV 已在功能分支完成开发与实机验证，尚未进入正式发布版本。

<details>
<summary><strong>已知限制（使用前请看）</strong>（点击展开）</summary>

- **源站时效**：不少源的播放地址绑定客户端 IP，几分钟后过期。
- **线路存活**：上游源经常整条失效，需要手动换线。
- **type 0 源**：Web / PC 后端没有 WebView，只能服务端抓 HTML 近似解析（苹果CMS `player_aaaa`、JSON 内嵌 m3u8 等）；纯前端 JS 拼出的地址拿不到，TV 端可完整解析。
- **多画质**：多数第三方源只在播放失败页提供「换个画质」，没有常驻选择器；**内置 B 站源**在播放页 B 菜单支持清晰度/编码切换。
- **部分投影仪**：Android 9 / armeabi-v7a 上的 32 位聚合搜索 GC 崩溃尚未根治；已隔离到 `:spider` 独立进程并自动退避重试，主界面不受影响。
- **iPhone / iPad**：IPA 未签名需自签，免费 Apple ID 7 天过期；端内无 ffmpeg 转码，纯 ARM32 壳包与 Guard 站点转发仍不支持。
- **音乐与 KTV**：在线搜索 / 解析依赖第三方公开接口，可能波动；洛雪源需要 Node 运行时；个人歌单同步目前支持网易云音乐与 QQ 音乐，Cookie 过期需重新登录；DLNA / 小爱输出受音响解码能力与局域网环境影响。

完整清单（各端边界、缓存 / 弹幕、TV 专项等）见 [已知限制](https://upchr.github.io/meow/reference/limits.html)。

</details>

---

## 音乐与 KTV（实验性初版）

顶栏「音乐与 KTV」进入。同一后端下的曲库、收藏、歌单与历史在各端共享，个人播放控制默认各端独立：

- **本地与在线**：音乐目录复用影视片库（本地 / WebDAV / SMB / Alist / 网盘）；支持按歌手 / 专辑视图浏览、多选批量操作与曲库体检清理；内置源直接搜索解析网易云、QQ 音乐、酷狗、酷我，洛雪自定义源可作补充或回退；内置 QQ 音乐公开榜单、搜索历史与基于收藏 / 播放的推荐。
- **歌单迁移**：粘贴公开歌单链接，导入 TXT / M3U 并导出；连接网易云音乐（扫码 / Cookie）或 QQ 音乐（手机 QQ 扫码 / Cookie），把「我喜欢的音乐 / 创建 / 收藏」的歌单一键同步到本地，支持歌单重命名与排序。
- **播放与输出**：播放台含歌词逐字 / 翻译 / 点击跳转 / 全屏与偏移编辑、评论、拖拽队列、随机与循环、睡眠定时、倍速、音质偏好、离线下载（批量、暂停 / 继续、配额清理）；支持 DLNA / UPnP 与米家小爱音箱输出（兼容转码 MP3）及小爱语音指令点歌。
- **客厅 KTV**：大屏开房，手机扫码或同 Wi-Fi 自动发现遥控；队列置顶 / 切歌 / 重唱、原伴唱、歌词偏移、弹幕上屏与麦克风娱乐评分。

详细玩法：[音乐与音响](https://upchr.github.io/meow/guide/music.html) · [KTV（客厅 K 歌）](https://upchr.github.io/meow/guide/ktv.html)

---

## 最近更新

<!-- 发版时同步更新本节 -->

- **音乐与 KTV**：音乐中心上线——本地 / NAS 曲库、四平台在线搜索与 QQ 音乐榜单、洛雪源与内置源并发解析、网易云 / QQ 音乐个人歌单扫码迁移、离线下载、歌词与队列、DLNA / 小爱音箱输出及小爱语音点歌；客厅 KTV 房间支持扫码点歌、队列、原伴唱与弹幕。
- **播放与隐私**：无痕播放、按集数定时停止、多季自动接续；私密空间用 4–6 位 PIN 锁住本机收藏与历史。
- **手机与桌面**：手机 / 平板 / 桌面与电视竖屏的沉浸刷剧（横屏视频保持原始比例居中）；桌面老板键、置顶小窗与外部播放器。
- **B 站与电视**：B 站官方 AI 总结、评论区、消息中心与直播弹幕；TV 搜狗样式搜索键盘与手机输入；设置页导航修正。
- **稳定性与诊断**：海报失败重试 / 空封面自动回填 / 投影仪低内核海报聚焦；播放诊断与海报失败原因统计；32 位设备本机执行；启动失败原生重试页。

[查看完整更新日志 →](https://upchr.github.io/meow/reference/changelog.html)

---

## 源生态与源包

猫窝不内置第三方爬虫片源或盗版源包；除少量免配置公开入口（豆瓣元数据、红果短剧、哔哩哔哩内置源）外，站点配置、爬虫包与令牌均由用户自行准备、导入和更新。下表列出常见生态叫法、配置入口与上游参考（上游仅表示格式/协议来源，不代表项目内置或背书其内容）：

<details>
<summary><strong>支持的源生态与源包（CatVod/TVBox/Fongmi、drpy / drpy2、Python、Park、HGhubX、HPP、猫影视/猫源、苹果CMS、多仓/源服务、直播源）</strong>（点击展开）</summary>

**一、无需额外运行时**

| 源类型 | 配置 / 站点写法 | 怎么用 | 上游 / 参考 |
|---|---|---|---|
| 🅱️ 豆瓣元数据 | 内置（免配置） | 兜底搜片与元数据，无播放线路 | —（内置） |
| 🍎 苹果CMS V10 直连 | `type: 1`，`api` 指向 `/api.php/provide/vod` | 后端按 `ac=list/detail` 直拉，不需要爬虫包 | [maccms10](https://github.com/magicblack/maccms10) |
| 📦 多仓 / 源仓索引与源服务 | `{"urls":[...]}`；静态目录源服务 | 探测各仓选一个导入；可发布 `config.all.json` + 爬虫包 + 引擎源目录；支持图片包 / Base64 伪装 | [Fongmi/TV](https://github.com/Fongmi/TV)（`parseDepot` 语义） |
| 📺 直播源 | IPTV `m3u` / `txt`、TVBox / 源包 `lives[]`、网页直播频道 | 设置页维护、刷新和排序；逐线路请求头、EPG / 回看、验活；TV 网页直播虚拟鼠标 | [Fongmi/TV](https://github.com/Fongmi/TV)（`lives[]` 兼容） |

**二、需 spider 包（jar / dex）**

| 源类型 | 配置 / 站点写法 | 怎么用 | 上游 / 参考 |
|---|---|---|---|
| 🔌 CatVod / TVBox / Fongmi 爬虫包 | `csp_XXX`；`config.json` / `config.all.json` + 顶层 `spider` jar | 支持 dex / class、站点级扩展 jar、Guard 加固壳与 `spiderJvm` 兼容字段 | [Fongmi/TV](https://github.com/Fongmi/TV)、[CatVodSpider](https://github.com/FongMi/CatVodSpider) |

**三、需 Node 运行时**

| 源类型 | 配置 / 站点写法 | 怎么用 | 上游 / 参考 |
|---|---|---|---|
| 🅱️ 内置红果短剧 / B 站 | 内置（B 站 `bili:`） | 免配置；红果与 B 站需 Node，B 站支持登录、弹幕、评论、三连等 | 内容平台公开接口（内置适配） |
| 🧩 drpy / drpy2 规则源 | `api` 为 `.js` / `.mjs` 或 `js:` / `node:` 开头 | drpy Node 运行时执行（TV / iOS 端内，PC / Docker 插件）；TV 普通 `.js` 可回退 QuickJS | [hjdhnx/dr_py](https://github.com/hjdhnx/dr_py) |
| 🎡 Park 源 | `park:<key>`，顶层 `parkSources` | 内置 Park 引擎，标准 DOM 插件；`index.json` + 逐文件下载 | [twobirdsfly/Hentai-Park](https://github.com/twobirdsfly/Hentai-Park) |
| 🧬 HGhubX 源包（v1） | `hgx:<id>`，顶层 `hgxSources` | 内置 HGhubX 引擎，整包 JSON（manifest + code） | [zxsos/HGhubX](https://github.com/zxsos/HGhubX) |
| ⚡ HPP 插件源 | `hpp:<id>`，顶层 `hppSources` | 内置 HPP 1.0 引擎，单文件 ES 模块，支持 manifest / 插件目录 | [Minireel/HGhub](https://github.com/Minireel/HGhub)（HGhub Plugin Protocol） |
| 🐱 猫影视 / 猫源整包配置 | `index.js.md5` 入口（同目录 `index.js` / `index.config.js`） | 内置猫源引擎（Node Worker 隔离），导入后展开为标准站点；只走 Node，不支持 QuickJS | [qfw66/xiugou-tv](https://github.com/qfw66/xiugou-tv)（`.js.md5` 入口形态） |

**四、需 Python 运行时**

| 源类型 | 配置 / 站点写法 | 怎么用 | 上游 / 参考 |
|---|---|---|---|
| 🐍 Python 脚本源 | `api` 为 `.py` 或 `py:` 开头 | pyrt（CPython）执行；TV 装 Python 运行时模块，iOS / PC / Docker / 飞牛自带 | —（pyrt 内置） |

> **依赖说明**：`Node 运行时` 指 drpy / Node（PC 在「本机插件」装 Node + drpy，TV 在「运行时模块」装 Node，Docker / 飞牛 / iOS 自带）；`Python 运行时` 指 pyrt / Python（PC 插件，TV 运行时模块，其余端自带）；`spider 包` 指配置顶层 `spider` 指向的 dex / class jar。

</details>

导入入口：`设置 →「搜索与源」` 填配置地址 → 读取 → 确认导入；TV 本机执行先在 `设置 →「本机执行」` 启动本机网关，之后同样在「搜索与源」导入。猫源直接把 `.js.md5` 入口填在配置地址即可，不需要源服务；不要填 `index.js`（那是引导脚本）。

更多文档：[导入源包](https://upchr.github.io/meow/guide/source-pack.html) · [源包与配置格式](https://upchr.github.io/meow/ecosystem/source-format.html) · [源服务镜像](https://upchr.github.io/meow/ecosystem/source-service.html) · [`deploy/source-pack/`](deploy/source-pack/README.md)

---

## 仓库结构

```
meow/
├── client/          前端 + 各端壳
│   ├── apps/web/       Vue 3 + TypeScript + Vite + Tailwind v4
│   ├── apps/desktop/   Tauri 2 壳（Windows / macOS）
│   ├── apps/tv/        Android WebView 壳 + 端上 ExoPlayer + 本地 jar 执行
│   ├── apps/ios/       iOS 壳（端内 OpenJDK + 同一份前端）
│   ├── apps/fnos/      飞牛 fnOS 套件（meowd + fpk 打包）
│   └── brand/          图标单一源（SVG）+ 生成脚本
├── server/          后端宿主、源运行时、插件构建
│   ├── host/           ApiServer.java + routes + android.* stub
│   ├── drpy/           drpy 外挂 Node 运行时
│   ├── pyrt/           Python 源运行时
│   └── qqbot/          QQ 群答疑 bot（独立部署）
├── site/            文档站（VitePress）
├── deploy/          Docker、compose、standalone 与发版脚本
└── data/            运行时数据挂载目录
```

`node_modules/`、`build/`、`data/` 等本地产物不入库。

<details>
<summary><strong>本地开发与构建</strong>（点击展开）</summary>

```bash
# 后端：编译并启动到 127.0.0.1:9979
cd server/host && ./build.bat && ./start-api.bat

# 前端：Vite 默认把 /api 代理到 127.0.0.1:9979
cd client && pnpm install && pnpm dev
```

完整架构、构建与部署说明见[开发文档](https://upchr.github.io/meow/dev/)。

</details>



---

## 致谢与上游

本项目站在这些开源项目的肩膀上。按使用方式分三类，各自的许可与署名归原作者所有。

### A. 代码派生 / 嵌入组件

以下项目的代码或其产物直接进入本项目（部分受 Copyleft 约束，衍生分发时须遵守其许可）：

| 项目 | 用途 | 许可 |
|---|---|---|
| [Fongmi/TV](https://github.com/Fongmi/TV) | `com/github/catvod/` 派生源码与 QuickJS wrapper，TV 端契约（`/config.json` 九字段、`spider;md5` 语义） | GPL-3.0 |
| [huangxd-/danmu_api](https://github.com/huangxd-/danmu_api) | 弹幕聚合协议与二进制载荷、两段式取弹幕 | AGPL-3.0 |
| [FongMi/CatVodSpider](https://github.com/FongMi/CatVodSpider) | spider jar 的 class 结构与 `Class.forName` 动态加载模型参考 | — |
| [pxb1988/dex2jar](https://github.com/pxb1988/dex2jar) | dex→class 转换，用于 JVM 加载外部源包（`Dex2Jvm` 与插件内 tools） | Apache-2.0 |

<details>
<summary><strong>B. 随包分发的第三方运行时</strong>（点击展开）</summary>

以下运行时的二进制件随各端安装包分发（来自上游 Release 或按上游脚本构建），本项目不修改其授权条款：

| 项目 | 用途 | 许可 |
|---|---|---|
| [Oct4Pie/lib-openjdk-9-ios](https://github.com/Oct4Pie/lib-openjdk-9-ios) | iOS 端 JVM（OpenJDK 9 Zero 静态库），fork 自 openjdk/mobile | GPLv2+CPE |
| [openjdk/mobile](https://github.com/openjdk/mobile) | 上述 JVM 的上游源 | 双重许可 |
| [nodejs-mobile/nodejs-mobile](https://github.com/nodejs-mobile/nodejs-mobile) | TV `:node` 进程与 iOS drpy / 弹幕运行时 | MIT |
| [beeware/Python-Apple-support](https://github.com/beeware/Python-Apple-support) | iOS / TV 端 CPython 预编译件（`.py` 扩展源） | PSF |
| [videolan/vlc](https://github.com/videolan/vlc) | iOS 原生播放器 MobileVLCKit | LGPL |

> 各端随包运行时的完整许可与声明见 `client/apps/ios/THIRD-PARTY-NOTICES.md`。

</details>

<details>
<summary><strong>C. 只读参考</strong>（点击展开）</summary>

以下项目只作协议、契约与交互参考，不作为运行时依赖，公开库不包含其源码：

| 项目 | 参考了什么 |
|---|---|
| [xyoye/DanDanPlayForAndroid](https://github.com/xyoye/DanDanPlayForAndroid) | 弹幕轨道调度与密度控制 |
| [LibreSpark/LibreTV](https://github.com/LibreSpark/LibreTV) | 选线规则与季数感知过滤思路 |
| [MoonTechLab/LunaTV](https://github.com/MoonTechLab/LunaTV) | 用户态存储接口化思路 |
| [orion-lib/OrionTV](https://github.com/orion-lib/OrionTV) | TV 返回键三层语义、长按连发、控制条显隐 |
| [l429609201/misaka_danmu_server](https://github.com/l429609201/misaka_danmu_server) | 弹幕服务协议差异对比 |
| [motao123/webtv](https://github.com/motao123/webtv) | Android 客户端源管理、直播、drpy 支持机制对照 |
| [qfw66/xiugou-tv](https://github.com/qfw66/xiugou-tv) | 猫源 `.js.md5` 整包配置入口形态与播放 / 配置协议参考 |
| [Nwflower/Reims-Go](https://github.com/Nwflower/Reims-Go) | macOS 虚拟构建机方案 |
| [XingYunStar/NapCatQQ](https://github.com/XingYunStar/NapCatQQ) | QQ 群答疑 bot 方案（bot 独立部署，不入库） |

> 感谢以上所有项目，以及众多提供参考但未逐一标注的开源工作。

</details>

---

## 许可

本项目采用 [GNU General Public License v3.0](LICENSE)（GPL-3.0-only）开源：

- 可以自由使用、修改、分发，也可以商用。
- 分发时必须提供对应源码、保留版权与许可声明，并以相同许可授权衍生作品。
- 「猫窝 / Meow」名称与图标不随 GPL 授权，修改版本请使用不同名称与图标。
- 本项目不内置第三方爬虫片源；仅提供少量免配置公开入口，用户自行承担所导入内容与账号使用的合规责任。

---

## 交流群

使用问题、Bug 反馈欢迎进群：猫窝 MeowTV（QQ 群 93217947），也可以[点击链接加入群聊](https://qm.qq.com/q/jSIVeE6uAw)。觉得好用的话，欢迎点个 Star ⭐

<p align="center">
  <img src="docs/qq-group.png" width="300" alt="猫窝 MeowTV QQ 群二维码（群号 93217947）" />
</p>

---

## ⭐ Star 趋势

<p align="center">
  <a href="https://star-history.com/#upchr/meow&Date">
    <img src="https://api.star-history.com/svg?repos=upchr/meow&type=Date" alt="Star History Chart" width="760">
  </a>
</p>
