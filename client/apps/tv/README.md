# 猫窝 TV（Android TV 壳）

Android WebView 壳 + 端上原生能力，同一份 Web 前端打包进 APK，覆盖 Android TV、投影仪与 Android 手机/平板（竖屏自动切触屏布局）。

## 目录

- `app/`：主应用。`MainActivity` 内嵌前端（拦截 `http://meow.local` 供给 `assets` 里的 web dist），`tv-nav.js` 负责遥控几何选焦；`GatewayService`/`GatewayServer` 是端内网关（复用 `server/host/src/shared` 源码，回环 9978）；含本机 jar/dex 执行层、`NativePlayerActivity` 原生播放兜底、`LiveWebActivity` 网页直播频道（虚拟鼠标）与局域网推送/更新。
- `runtime-node/`：`com.meow.runtime.node` 运行时模块（nodejs-mobile；`NodeService` 跑弹幕、drpy/park/hgx/猫源以及红果/B 站引擎）。
- `runtime-python/`：`com.meow.runtime.python` Python 运行时模块（Chaquopy，`.py` 源 pyrt）。
- 载荷脚本：`check-payload.py` 校验 TV node/park zip 与 `deploy/payloads/` 契约（`server/drpy` 真源）一致；`build-drpy-payload.ps1` / `build-park-payload.ps1` 重打；`repack-node-payload.ps1` 调包。

## 构建

```powershell
$env:ANDROID_HOME = 'C:\Android'
$env:JAVA_HOME = '<JDK 17>'
cd client\apps\tv
.\build-apk.ps1                    # release 签名包 → release\v<版本>\猫窝-TV-<版本>.apk
.\build-apk.ps1 -Variant debug     # 调试包
.\build-apk.ps1 -FreshDist         # 强制重建前端 dist
```

- `build-apk.ps1` 依次校验/处理：TV node 载荷一致性（不一致自动重打）、web 与 TV 版本号及 `versionCode` 对齐、Vite `build.target` 必须 es2015–es2019（TV 要求 es2017，否则老 WebView 白屏）、release 必须有 `keystore.properties`（配 `meow-release.jks`，**均不入库、绝不提交**）、前端 `dist` 是否过期。
- 手动构建才用 Gradle（`assembleRelease` / `assembleDebug`，JDK 17、Android SDK compileSdk 34、minSdk 26）；需要 `local.properties` 的 `sdk.dir` 用正斜杠（`C:/Android`）。
- 安装：`adb install -r release/v<版本>/猫窝-TV-<版本>.apk`。release 包首次需在设置页手动开启「远程调试」并读取屏幕令牌才能连 TV MCP。

## 运行时与排障

- Node 进程的临时目录由 `NodeService.prepareProcessTempDir()` 在启动前用 `Os.setenv` 注入到 `files/gateway/tmp`（Android TV 没有可写 `/tmp`；缺失会导致 B 站等 sync-http 源不可用）。
- 载荷改动后先跑 `python check-payload.py -q`；改了 `server/drpy` 忘了升插件版本/重打载荷会被这道校验拦下。
- 架构、遥控焦点、设备四层判据、运行时模块与签名：`site/docs/dev/tv-integration.md`、`site/docs/dev/device-adaptive.md`、`site/docs/ecosystem/runtime-module.md`。
