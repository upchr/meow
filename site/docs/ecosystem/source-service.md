# 源服务镜像（使用 / 自制）

源服务就是一个**只读静态站点**：nginx 把 `config.all.json`、爬虫 jar、直播 m3u 原样提供出去。
它不解析配置、不代理请求、不转码、不抓取。客户端在「搜索与源 → 配置地址」填它的
`config.all.json`，就能拿到站点表。

## 先选一条路

| 你的情况 | 用哪种 | 要做的事 |
|---|---|---|
| 不想跑容器，先直接导入 | 社区聚合源（GitHub Pages） | 填 `https://upchr.github.io/meow-sources-hub/vod` |
| 只想先跑起来 | 官方镜像 | 一条 `docker run` |
| 已有自己的源包，不想重建镜像 | 官方镜像 + 挂载 | `-v /path/to/sources:/mounted-sources:ro` |
| 想做成自己的镜像 / 分发给别人 | 公开骨架 + 自己的 `default-sources` | `docker build` |

聚合源当前 9 个仓（肥猫单仓、肥猫多仓、脚本源、HPP源、aiwex、Park源、LunaTV源、
Fndepot来源、18no；页面合计约 559 条站点），读取后挑一个导入；同源还提供 `/live`
（约 130 个直播频道）和 `/live-web`（约 496 个网页直播频道）。用法与换仓见
[导入源包](/guide/source-pack#现成的聚合源-github-pages)。

三条路都指向同一个入口：客户端填 `http://<主机IP>:18080/vod`（短路径，
等价于 `/config.all.json`），然后「读取 → 确认导入」。

## 用法一：官方镜像（最快）

```bash
docker pull chrplus/meow-sources:2.2.3

docker run -d --name meow-sources -p 18080:8080 \
  chrplus/meow-sources:2.2.3
```

- 镜像当前为 **2.2.3**，内置主爬虫与五个默认仓（肥猫、脚本源、18no、Fndepot、
  aiwex，合计 349 个站点条目，去重后 344 个），**不挂载任何文件就能用**。
  跟最新源包就把 tag 换成 `latest`。
- **不用传部署机器的 IP**：新镜像按客户端请求的 `Host` 生成 jar 地址——电视 / 手机
  用哪个 IP 访问，配置里的 jar 就跟着哪个地址。
- 镜像版本真源在 `deploy/docker/default-sources/source-pack.json` 的 `version` 字段；
  构建走 `deploy/scripts/build-push-sources.ps1`（独立于 Docker 四镜像 CI：
  读真源、amd64+arm64 双架构、tag 已存在拒绝覆盖），源包内容更新就升这个字段，
  不要手工 `docker tag`/`push` 更大的空版本号
  （曾出现 `2.2.0` 号大但内容旧、`2.1.2` 号小但内容新的混乱）。
- 旧镜像（2026-12 之前构建）还没有这个重写逻辑，仍要加
  `-e MEOW_SOURCES_BASE=http://<主机IP>:18080`。判断方法：不传时看容器日志有没有
  「由 nginx 按请求 Host 重写」这句。

导入：

1. 客户端 → 设置 →「搜索与源」→ 配置地址填 `http://<主机IP>:18080/vod`
   （短路径，`/config.all.json` 也认）。
2. 点「读取」→ 看清站点数 → 「确认导入」。
3. 回首页搜索一个常见片名验证。

## 用法二：挂载自己的源包（不重建镜像）

适合已经有完整源包、只想换个数据目录的情况。

```bash
docker run -d --name meow-sources -p 18080:8080 \
  -v /path/to/sources:/mounted-sources:ro \
  chrplus/meow-sources:latest
```

- `/mounted-sources` 里有 `config.all.json` 时，启动脚本会**整目录覆盖**镜像内置源。
- 挂载包里的 `__SOURCE_BASE__` 也会被 nginx 按请求 Host 重写；写绝对地址也可以。
- entrypoint 只在**容器启动时**复制一次：改完挂载目录里的文件要
  `docker restart meow-sources` 才生效。

## 用法三：自己做镜像

公开库带完整骨架，真实默认源在私仓。复制骨架 + 放自己的源包即可：

### 1. 取三个骨架文件

- `deploy/docker/Dockerfile.sources`
- `deploy/docker/nginx.sources.conf`
- `deploy/docker/entrypoint.sh`

### 2. 准备 `default-sources/`

在 `deploy/docker/` 下新建 `default-sources/`，放自己的源包（至少要有
`config.all.json` + `source-pack.json` + 一个 dex jar）。目录结构见下一节。

### 3. 构建

```bash
cd deploy/docker
docker build -f Dockerfile.sources -t my-meow-sources:latest .
```

### 4. 起容器

```bash
docker run -d --name my-meow-sources -p 18080:8080 \
  my-meow-sources:latest
```

默认按请求 Host 生成地址，不用传 IP；要固定公网域名再加
`-e MEOW_SOURCES_BASE=https://sources.example.com`。

### 5. 先验证再导入

```bash
curl -I http://127.0.0.1:18080/config.all.json
curl -I http://127.0.0.1:18080/vod
curl -I http://127.0.0.1:18080/live
curl -s http://127.0.0.1:18080/vod | head
```

### 6. 多架构发布

不要 `docker tag` 后直接 `push`（会把 manifest 覆盖成单架构）：

```bash
docker buildx build --platform linux/amd64,linux/arm64 \
  -f Dockerfile.sources \
  -t my-meow-sources:1.0.0 -t my-meow-sources:latest --push .
```

## 源包目录怎么摆

```text
default-sources/
├── config.all.json        # 多仓索引；客户端导入这个，/vod 是它的别名
├── source-pack.json       # 产物清单 / hash / profile
├── live.m3u               # 直播清单（可选）
├── index.html             # 落地页（可选）
└── packs/
    ├── fatcat/            # 一个仓
    │   ├── config.all.json
    │   ├── source-pack.json
    │   └── spider-dex.jar
    └── mine/              # 你自己的仓
        ├── config.all.json
        ├── source-pack.json
        ├── spider-dex.jar
        └── park-sources/  # 可选：Park 源脚本（index.json + <key>.js）
```

- `packs/<id>/config.all.json` 是一个完整仓：`sites`、`lives`、`parses`、`rules` 等。
- 根 `config.all.json` 只放多仓索引 `urls`，指向这些仓。
- `source-pack.json` 的 `artifacts` 要把所有 jar 列上；字段说明见
  [源包与配置格式](/ecosystem/source-format#source-pack-json)。
- 校验：

```bash
python3 deploy/source-pack/validate.py --dir default-sources \
  --base-url http://<主机IP>:18080
```

## 加一个仓

1. 新建 `default-sources/packs/mine/`，放 `config.all.json`、`source-pack.json`、dex jar。
2. 在根 `config.all.json` 的 `urls` 里加一项：

```json
{
  "urls": [
    { "name": "我的仓", "url": "__SOURCE_BASE__/packs/mine/config.all.json" },
    { "name": "默认仓", "url": "__SOURCE_BASE__/packs/fatcat/config.all.json" }
  ]
}
```

3. **想默认用新仓就放第一位**：客户端「读取」会列出全部仓并自动探测，导入前再挑一个仓。
4. 重建镜像，或改挂载目录后重启容器。
5. 客户端点「切到这个仓」选中后导入；同一时刻只有一个仓生效。

`__SOURCE_BASE__` 不用手填，nginx 会按客户端请求 Host 替换成实际地址。

## 加直播

### 静态 m3u（最简单）

1. 把 `live.m3u` 放到 `default-sources/`。
2. 在仓配置里写：

```json
"lives": [
  { "name": "我的直播", "type": 0, "url": "__SOURCE_BASE__/live.m3u" }
]
```

3. 重建镜像或重启容器。
4. 客户端首次导入时，如果本地还没有直播源，会把这份补上；**已有直播源不会被
   「切换」覆盖**，需要到 设置 →「直播源」手动添加 `http://<主机IP>:18080/live`。

`type: 0` 是 m3u / txt；`type: 3` 是走 spider 的直播实现。

### 落地页的三个入口

镜像已经提供：

| 路径 | 内容 |
|---|---|
| `/` | 源包里的 `index.html`（没有就 404） |
| `/vod` | 根多仓索引（同 `/config.all.json`） |
| `/live` | 静态 `live.m3u` |
| `/live-dynamic` | 有 drpy 时实时生成（proxy 到 `drpy:9330/live.m3u`）；没起 drpy 回落 `/live` 的静态快照 |

> 这些路由和按请求 Host 重写都是公开骨架的新增能力；2026-12 之前构建的
> `chrplus/meow-sources` 还没有，旧镜像直接用 `/config.all.json` 和 `/live.m3u`。

### 动态直播

镜像本身**不抓取、不生成**直播源，但 `/live-dynamic` 已经内置了动态入口：

- 起 drpy（park 引擎）时，`/live-dynamic` 自动 proxy 到 `drpy:9330/live.m3u`
  （10 分钟缓存）；没起 drpy 或请求失败时回落静态 `live.m3u`。
- 不想起 drpy：用外部脚本 / 定时任务生成 `live.m3u`，写进挂载目录，然后重启容器。
- 源服务本体只负责静态托管。

### 直播验活（每日 / 多出口）

`deploy/source-pack/check_lives.py` 是纯标准库验活脚本，不依赖源服务进程；可放在任意一台机器上定时跑：

```bash
# 单个检测节点：输出过滤后的 live.m3u + 状态
python3 deploy/source-pack/check_lives.py \
  --input live.m3u --out /vol2/1000/meow-sources/live.m3u \
  --status node-a.json --node 北京

# 多个出口各自检测，再合并（任一出出口判活即保留）
python3 deploy/source-pack/check_lives.py \
  --input live.m3u --status node-b.json --node 东京
python3 deploy/source-pack/check_lives.py \
  --merge node-a.json node-b.json \
  --out /vol2/1000/meow-sources/live.m3u \
  --status /vol2/1000/meow-sources/live-status.json
```

- 检测 HLS 清单 → 最高码率变体 → 媒体清单 → 首个分片；过滤 VOD/ENDLIST 和 `--freeze-sec` 下分片序号不推进的冻结流；支持 FLV/TS/网页频道，并使用 M3U 逐线路 UA/Referer。
- 生成的 `live-status.json` 与 `live.m3u` 同目录，客户端请求 `/api/live/playlist` 带 `status:true` 时自动读取同目录 `live-status.json` 展示「可播 x/y」。
- 定时任务建议写临时文件并校验通过后再覆盖正式 `live.m3u`；`/live-dynamic` 仍可继续由 drpy 生成，静态 `live-status.json` 只对应静态 `/live`。

## 验证与排错

| 现象 | 先查什么 |
|---|---|
| `/config.all.json` 404 | 文件是否在源包根；挂载目录有没有 `config.all.json`；路径大小写 |
| `/` 404 | 源包里没有 `index.html`，可忽略（不影响导入） |
| 客户端说「返回的不是 JSON」 | 反向代理是否把 404 回落成 `index.html`；源文件是否合法 JSON |
| jar 被当成文本 / 解析失败 | 访问路径是否 `.jar`；nginx 的 `application/java-archive` 是否被改掉 |
| 改了文件不生效 | 挂载模式要重启容器（entrypoint 启动时复制一次） |
| jar 地址变成 `127.0.0.1` | 旧镜像或反向代理改写了 Host；显式设 `MEOW_SOURCES_BASE` |
| 健康检查失败 | 缺 `source-pack.json` 或 `config.all.json` |

常用命令：

```bash
docker logs -f meow-sources
curl -I http://<主机IP>:18080/config.all.json
curl -I http://<主机IP>:18080/live
curl -s http://<主机IP>:18080/vod | head
```

## 边界

- 只做静态托管：**不解析配置、不代理请求、不转码、不抓取**。
- 不要把真实源包提交到公开库：`default-sources/` 在 `.gitignore`，公开库只有骨架。
- 公开库没有 `default-sources/`，新克隆直接 `docker build` 会因
  `COPY default-sources/` 失败，先建目录放自己的源包。
