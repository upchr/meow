# host

JVM 后端宿主。生产后端主体在 `src/shared/`（`ApiServer.java` 与 `routes/` 等），PC、Docker、fnOS 与 TV 端内网关共用同一份源码；`src/SpiderHost.java` + `src/Test.java` 保留用于独立调试单个 spider jar。

## 构建与运行

```bat
build.bat          :: 编译到 classes\（产物不入库）
start-api.bat      :: 起生产 ApiServer，默认 127.0.0.1:9979
dev-serve.ps1 -DataDir tmp\<日期>-<主题>\inst   :: 开发用一次性实例（自动选 19800–19899 端口）
```

- 依赖在 `libs/`：公开依赖（okhttp、gson、android-json、bcprov 等）随库提供；`spider.jar`（dex2jar）与真实站点配置**不入库**，由应用内导入源包生成（见 `site/docs/dev/config-system.md`）。
- 开发实例统一走 `dev-serve.ps1`，勿手写 `java ... &` 留孤儿进程（登记与清理见 `dev-clean.ps1`、根 AGENTS §5.4）。
- 必须带 `-Dfile.encoding=UTF-8`，否则中文乱码。

## 端点与代码地图

- 路由显式表 + `/api/{site}/{action}` 站点分派 + `/api/proxy/*` 兜底（顺序敏感，见根 AGENTS §4.3）；`routes/` 包含 `HealthRoutes`、`CacheRoutes`、`LibraryRoutes`、`PanRoutes`、`StateRoutes`、`TraceRoutes`、`LogRoutes`、`LlmRelay`。
- `GET /api/health` 返回版本、站点/运行时数量、数据目录等；`/health` 为存活检查，`/config` 产出 CatVod 兼容配置。
- 站点来源：`sources/` 原生源层优先于 jar，其次 `ApiServer` 的静态 `SITES`/`EXT` 表与 `config.sites.json` 数据目录站点表。
- 只支持部分能力的站点：`NativeSource.search` 返回 `null` 时回退 jar/脚本运行时。

## 独立 spider 调试

```bash
java -Dfile.encoding=UTF-8 -cp "classes;libs/*" Test Jpys "https://y2s52n7.com"
```

`Test` 依次跑 home / category / detail / play 并打印结果；`SpiderHost` 仅覆盖其自身的静态 `SITES`/`EXT` 表，不是生产站点注册真源。
