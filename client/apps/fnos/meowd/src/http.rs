use std::net::SocketAddr;
use std::sync::{Arc, OnceLock};

use axum::{
    body::Body,
    extract::ConnectInfo,
    http::{header, HeaderName, HeaderValue, Request, StatusCode},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{any, get, post},
    Router,
};
use tower_http::services::{ServeDir, ServeFile};

use crate::{config::Config, deps::Deps, plugins};

#[derive(Clone)]
pub struct AppState {
    pub cfg: Arc<Config>,
    pub deps: Deps,
    pub client: reqwest::Client,
    pub plugins: plugins::Registry,
}

/// TCP（30010）入口。
///
/// <p>fpk 的 web 构建用 `--base=/app/{appname}/`（子路径部署要求，见 build-fpk.sh），
/// index.html 里所有资源引用都带前缀。但 TCP 监听一直是**裸路径**路由：
/// 直接打开 `http://<IP>:30010/` 时，浏览器去取 `/app/{appname}/assets/*.js`，
/// 被 SPA fallback 回 index.html（200 text/html）→ HTML 被当 JS 执行报错 →
/// **纯黑屏**（2026-11-16 用户实测 OECT，手机浏览器全黑）。
///
/// <p>所以 TCP 上同时提供带前缀的入口：根路径 307 到 `/app/{appname}/`，
/// 前缀路由剥掉后再交给同一套应用路由（assets 正常命中）；裸路径照旧
/// （`/api`、`/assets` 直连仍可用，不破坏已有脚本与探针）。
pub fn build_router(state: AppState) -> Router {
    // TCP（30010）入口不接受客户端自带 X-Forwarded-Prefix / X-Meow-Client-IP：
    // 前缀只由网关入口写入；客户端 IP 只信 TCP peering 地址（ConnectInfo），
    // 否则伪造 IP 就能绕过按 IP 的限流桶。
    let inner = app_routes(state)
        .layer(middleware::from_fn(inject_client_ip))
        .layer(middleware::from_fn(strip_forwarded_prefix));
    let prefix = gateway_prefix();
    let nested = format!("{prefix}/");
    Router::new()
        .route("/", get(app_root_redirect))
        .route(prefix, get(app_root_redirect))
        .nest_service(nested.as_str(), inner.clone())
        .merge(inner)
}

/// 根路径 → 带前缀入口。
///
/// ★ 只在 TCP 路由里挂：网关路由（unix）收到的是**已剥掉前缀**的路径，
///   若那里也跳 `/app/{appname}/` 会 302 回网关前缀、再剥前缀、再 302 —— 死循环。
async fn app_root_redirect() -> Response {
    Response::builder()
        .status(StatusCode::TEMPORARY_REDIRECT)
        .header(header::LOCATION, format!("{}/", gateway_prefix()))
        .body(Body::empty())
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

fn app_routes(state: AppState) -> Router {
    let cfg = state.cfg.clone();
    // SPA：命中文件就发文件，否则回 index.html（前端是 hash/history 路由）
    let static_svc = ServeDir::new(cfg.web_dir.clone())
        .append_index_html_on_directories(true)
        .fallback(ServeFile::new(cfg.web_dir.join("index.html")));

    Router::new()
        .route("/healthz", get(crate::health::healthz))
        .route("/health", get(crate::health::api_health))
        // 必须在 /api/*path 之前显式注册：否则会被当成站点名转给后端
        .route("/api/health", get(crate::health::api_health))
        .route("/api/_shell/info", get(crate::health::shell_info))
        // 运行时依赖重扫：用户刚在应用中心装完 java/node/python，不必重启应用。
        // 同样必须排在 /api/*path 之前。
        .route("/api/_shell/deps/rescan", post(crate::health::rescan_deps))
        // 卷号回查：`app/installed` 恒缺 installVolumeID/installType（跨版本实测），
        // 浏览器又够不到应用中心的 unix socket，只能由壳代查（socket 不可用时
        // 退回 TRIM_APPDEST_VOL，原因见 appcenter.rs 顶部）。必须排在 /api/*path 之前。
        .route("/api/_shell/app/detail", get(crate::appcenter::detail))
        // 自更新落盘。必须排在 /api/*path 之前，否则会被当成站点名转给后端。
        .route("/api/_shell/upgrade/fpk", crate::upgrade::route())
        // 精确路径与 Docker nginx 模板一致。
        // /proxy 不是只给 jar 做端口握手：Bili / BiliGuard / Hxq 等 jar 的
        // play 地址会展开成 /proxy?do=...，前端 selfProxySrc 会把它改成当前
        // 后端可达地址；fpk 直连和飞牛网关都必须转发到 Java，否则会落到静态
        // SPA 兜底返回 index.html（表现为播放失败）。
        .route("/config.json", any(crate::proxy::forward))
        .route("/spider-latest.jar", any(crate::proxy::forward))
        .route("/proxy", any(crate::proxy::forward))
        .route("/api/*path", any(crate::proxy::forward))
        .fallback_service(static_svc)
        .layer(middleware::from_fn(cache_headers))
        /*
         * ★ CORS 必须覆盖 meowd **自己答**的路由（/api/health、/api/_shell/…）。
         *
         * 壳内页面永远从 `http://meow.local` 加载本地资源，再跨域请求后端；
         * 这些路由原先不带 CORS 头，浏览器把 health 探测拦掉 → 前端直接报
         * 「后端未连接」，而同一后端的 /api/sites 却正常（它代理到 apiserver，
         * 那边有 CORS）。2026-11-13 TV 连 fpk 后端复现。
         */
        .layer(middleware::from_fn(cors))
        .with_state(state)
}

/// 跨端 CORS：与 apiserver 同口径（默认放行任意 Origin）。
///
/// 代理转发来的响应已经带 `access-control-allow-origin` 时不重复添加 ——
/// 重复会让浏览器按逗号拼接，反而判成无效。
async fn cors(req: Request<Body>, next: Next) -> Response {
    let origin = req
        .headers()
        .get(header::ORIGIN)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_owned());
    if req.method().as_str() == "OPTIONS" {
        if let Some(o) = origin.as_deref() {
            let mut res = StatusCode::NO_CONTENT.into_response();
            apply_cors(&mut res, o);
            return res;
        }
    }
    let mut res = next.run(req).await;
    if let Some(o) = origin.as_deref() {
        apply_cors(&mut res, o);
    }
    res
}

fn apply_cors(res: &mut Response, origin: &str) {
    let h = res.headers_mut();
    if h.contains_key(header::ACCESS_CONTROL_ALLOW_ORIGIN) {
        return;
    }
    let Ok(v) = HeaderValue::from_str(origin) else {
        return;
    };
    h.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, v);
    h.insert(header::VARY, HeaderValue::from_static("Origin"));
    h.insert(
        header::ACCESS_CONTROL_ALLOW_METHODS,
        HeaderValue::from_static("GET,POST,DELETE,OPTIONS"),
    );
    h.insert(
        header::ACCESS_CONTROL_ALLOW_HEADERS,
        // ★ 必须与 ApiServer 的白名单逐字一致：浏览器预检要求 allow-headers
        // 覆盖请求里的**每一个**自定义头，少一个就整条预检失败。
        // 踩过（2026-12-03 极米投影仪实测）：这里漏了 X-Meow-Trace/Scene/Goal，
        // 播放请求（在 trace 内必带这三个头）全部 "TypeError: Failed to fetch"，
        // 而首页/详情不带 trace 头所以正常 —— 表现为"只有播放失败"。
        HeaderValue::from_static(
            "Content-Type,Range,X-Meow-Token,X-Meow-Trace,X-Meow-Scene,X-Meow-Goal",
        ),
    );
    h.insert(
        header::ACCESS_CONTROL_EXPOSE_HEADERS,
        HeaderValue::from_static(
            "Content-Length,Content-Range,Accept-Ranges,X-Danmaku-Source,X-Danmaku-Count,X-Danmaku-Total,X-Danmaku-Empty,X-Danmaku-Params",
        ),
    );
}

/// 飞牛微应用入口前缀。网关（trim_http_cgi）是**带前缀**转发到 unix socket 的
/// （对照第三方样本 fn-installer：它自己在服务端剥 `/app/fn-installer`），
/// 所以剥前缀必须由我们做。只挂在 unix listener 上，TCP 30010 仍是裸路径。
///
/// ★ 前缀**必须跟 manifest 的 appname 走**（实测 2026-12-03）：fnOS 网关按
///   `/app/{appname}` 强制注册路由，ui/config 里写别的 gatewayPrefix 会被忽略
///   —— 包名从 meow 改成 com.meow.player 后，写死 `/app/meow` 的旧常量导致
///   网关入口全 404（TCP 直连正常，unix 入口 Not Found）。所以运行时从
///   TRIM_APPNAME 推导；不在 fnOS 环境（无该变量）时退回当前 manifest 的
///   appname `meowtv`（web 构建 base 也是 `/app/meowtv/`，两者必须一致）。
pub fn gateway_prefix() -> &'static str {
    static PREFIX: OnceLock<String> = OnceLock::new();
    PREFIX.get_or_init(|| match std::env::var("TRIM_APPNAME") {
        Ok(app) if !app.trim().is_empty() => format!("/app/{}", app.trim()),
        _ => "/app/meowtv".to_string(),
    })
}

/// 网关入口：`nest_service` 在**路由匹配阶段**就剥掉 `/app/meowtv/`
/// （`/app/meowtv/healthz` → `/healthz`、`/app/meowtv/api/*` → `/api/*`）。
///
/// 实测不能改用 `Router::layer`：axum 的 layer 是路由命中之后才执行，
/// `/app/meowtv/healthz` 那时已经落到 ServeDir 兜底并返回 index.html 了。
pub fn build_gateway_router(state: AppState) -> Router {
    // ★ 用 app_routes 而不是 build_router：后者带"根路径 307 到 /app/meowtv/"，
    //   而网关收到的是**已剥前缀**的路径，"/" 再跳回前缀会 302 死循环。
    let inner = app_routes(state).layer(middleware::from_fn(set_forwarded_prefix));
    let prefix = gateway_prefix();
    let nested = format!("{prefix}/");
    Router::new()
        // iframe 入口 url 不带尾斜杠（与 FnDepot 一致），统一 301 过去
        .route(prefix, get(gateway_redirect))
        .nest_service(nested.as_str(), inner)
}

async fn gateway_redirect(req: Request<Body>) -> Response {
    let location = match req.uri().query() {
        Some(q) => format!("{}/?{q}", gateway_prefix()),
        None => format!("{}/", gateway_prefix()),
    };
    Response::builder()
        .status(StatusCode::MOVED_PERMANENTLY)
        .header(header::LOCATION, location)
        .body(Body::empty())
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

/// 后端拼绝对地址（m3u8 分片等）时只拿得到 Host，必须靠这个头把子路径补回去；
/// 该头不是逐跳头，proxy::forward 会原样透传给 Java。
///
/// ★ 必须**无条件覆盖**：fnOS 网关会透传客户端自带的 `X-Forwarded-Prefix`，以前只在
///   头不存在时写入，客户端带 `/evil` 就能让 /config.json、302 Location 等全部串到
///   错误前缀。网关入口的真实前缀只由 gateway_prefix() 决定。
async fn set_forwarded_prefix(mut req: Request<Body>, next: Next) -> Response {
    // 网关入口（unix socket）拿不到真实 TCP 客户端地址，且请求里可能带外部伪造头：
    // 清掉后交给 Java，clientIp 会回退到原有信任策略（loopback / trustProxy）。
    req.headers_mut().remove("x-meow-client-ip");
    req.headers_mut().insert(
        HeaderName::from_static("x-forwarded-prefix"),
        HeaderValue::from_str(gateway_prefix()).expect("gateway prefix is a valid header value"),
    );
    next.run(req).await
}

/// TCP 直连入口：清掉客户端自带的 X-Forwarded-Prefix（路径前缀仅网关入口使用）。
async fn strip_forwarded_prefix(mut req: Request<Body>, next: Next) -> Response {
    req.headers_mut().remove("x-forwarded-prefix");
    next.run(req).await
}

/// TCP 直连入口：从连接信息写可信的 X-Meow-Client-IP（同机多设备限流分桶用）。
/// 先无条件移除客户端自带值，拿不到 ConnectInfo 时保持无此头（Java 回退旧逻辑）。
async fn inject_client_ip(mut req: Request<Body>, next: Next) -> Response {
    let ip = req
        .extensions()
        .get::<ConnectInfo<SocketAddr>>()
        .map(|ci| ci.0.ip().to_string());
    req.headers_mut().remove("x-meow-client-ip");
    if let Some(ip) = ip {
        if let Ok(v) = HeaderValue::from_str(&ip) {
            req.headers_mut()
                .insert(HeaderName::from_static("x-meow-client-ip"), v);
        }
    }
    next.run(req).await
}

async fn cache_headers(req: Request<Body>, next: Next) -> Response {
    let path = req.uri().path().to_string();
    let is_asset = path.starts_with("/assets/");
    let is_index = path == "/" || path.ends_with("index.html");
    let mut res = next.run(req).await;
    let value = if is_asset {
        // 构建产物带内容哈希，可长期缓存
        Some(HeaderValue::from_static("public, max-age=31536000, immutable"))
    } else if is_index {
        Some(HeaderValue::from_static("no-cache"))
    } else {
        None
    };
    if let Some(v) = value {
        res.headers_mut().insert(header::CACHE_CONTROL, v);
    }
    res
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    use tower::ServiceExt;

    fn test_state() -> AppState {
        let root = std::env::temp_dir().join(format!(
            "meowd-gateway-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        let web = root.join("web");
        let _ = std::fs::create_dir_all(&web);
        std::fs::write(web.join("index.html"), "<html>meow</html>").unwrap();
        // TCP 前缀路由的判据：真实资源文件（不是 SPA fallback 的 index.html）
        let assets = web.join("assets");
        let _ = std::fs::create_dir_all(&assets);
        std::fs::write(assets.join("probe.js"), "console.log('meow')").unwrap();
        let cfg = Config {
            bind: "127.0.0.1".to_string(),
            shell_port: 0,
            api_bind: "127.0.0.1".to_string(),
            api_port: 1, // 测试只断言壳路由，不 probe 后端
            app_dest: root.clone(),
            gateway_socket: root.join("meowtv.sock"),
            pkg_var: root.join("var"),
            web_dir: web,
            seed_dir: root.join("seed"),
            data_dir: root.join("data"),
            run_dir: root.join("run"),
            log_dir: root.join("logs"),
        };
        let client = crate::proxy::build_client(&cfg.data_dir).unwrap();
        let state_cfg = Arc::new(cfg);
        AppState {
            cfg: state_cfg,
            deps: Deps::probe(&PathBuf::from(".")),
            client,
            plugins: plugins::new_registry(),
        }
    }

    async fn request(uri: &str) -> Response {
        build_gateway_router(test_state())
            .oneshot(Request::builder().uri(uri).body(Body::empty()).unwrap())
            .await
            .unwrap()
    }

    #[tokio::test]
    async fn gateway_redirects_root_to_trailing_slash() {
        let res = request("/app/meowtv?x=1").await;
        assert_eq!(res.status(), StatusCode::MOVED_PERMANENTLY);
        assert_eq!(
            res.headers().get(header::LOCATION).unwrap(),
            "/app/meowtv/?x=1"
        );
    }

    #[tokio::test]
    async fn gateway_strips_prefix_for_shell_routes() {
        let res = request("/app/meowtv/healthz").await;
        assert_eq!(res.status(), StatusCode::OK);
        let bytes = axum::body::to_bytes(res.into_body(), 1 << 20)
            .await
            .unwrap();
        let json: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(json["ok"], serde_json::json!(true));
    }

    #[tokio::test]
    async fn gateway_serves_spa_through_prefix() {
        let res = request("/app/meowtv/settings").await;
        assert_eq!(res.status(), StatusCode::OK);
    }

    #[tokio::test]
    async fn gateway_rejects_prefix_collision() {
        let res = request("/app/meowtvx").await;
        assert_eq!(res.status(), StatusCode::NOT_FOUND);
    }

    // ---------------- TCP（30010）入口：带前缀的 web 资源必须真命中文件 ----------------
    //
    // 2026-11-16 用户实测：直接开 `http://<IP>:30010/` 黑屏。根因是 fpk 的 web
    // 构建 base=/app/meowtv/，index 引用 `/app/meowtv/assets/*`，而 TCP router 只有
    // 裸路径 → 被 SPA fallback 成 index.html（200 text/html），浏览器把 HTML
    // 当 JS 执行报错 → 全黑。

    async fn request_tcp(uri: &str) -> Response {
        build_router(test_state())
            .oneshot(Request::builder().uri(uri).body(Body::empty()).unwrap())
            .await
            .unwrap()
    }

    #[tokio::test]
    async fn tcp_root_redirects_to_app_prefix() {
        let res = request_tcp("/").await;
        assert_eq!(res.status(), StatusCode::TEMPORARY_REDIRECT);
        assert_eq!(res.headers().get(header::LOCATION).unwrap(), "/app/meowtv/");
    }

    #[tokio::test]
    async fn tcp_serves_assets_behind_prefix() {
        let res = request_tcp("/app/meowtv/assets/probe.js").await;
        assert_eq!(res.status(), StatusCode::OK);
        let ct = res
            .headers()
            .get(header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");
        assert!(ct.contains("javascript"), "content-type 应为 JS，实际 {ct}");
        let bytes = axum::body::to_bytes(res.into_body(), 1 << 20).await.unwrap();
        assert_eq!(bytes.as_ref(), b"console.log('meow')");
    }

    #[tokio::test]
    async fn tcp_keeps_bare_paths_for_api_and_assets() {
        // 裸 /healthz 仍可用（探针/脚本依赖）
        let res = request_tcp("/healthz").await;
        assert_eq!(res.status(), StatusCode::OK);
        // 裸 /assets 也仍可用（不破坏已有直连）
        let res = request_tcp("/assets/probe.js").await;
        assert_eq!(res.status(), StatusCode::OK);
    }

    async fn echo_prefix(req: Request<Body>) -> String {
        req.headers()
            .get("x-forwarded-prefix")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_string()
    }

    #[tokio::test]
    async fn gateway_overrides_client_forwarded_prefix() {
        let app = Router::new()
            .route("/echo", get(echo_prefix))
            .layer(middleware::from_fn(set_forwarded_prefix));
        let res = app
            .oneshot(
                Request::builder()
                    .uri("/echo")
                    .header("x-forwarded-prefix", "/evil")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        let bytes = axum::body::to_bytes(res.into_body(), 1 << 20).await.unwrap();
        assert_eq!(bytes.as_ref(), gateway_prefix().as_bytes());
    }

    #[tokio::test]
    async fn tcp_strips_client_forwarded_prefix() {
        let app = Router::new()
            .route("/echo", get(echo_prefix))
            .layer(middleware::from_fn(strip_forwarded_prefix));
        let res = app
            .oneshot(
                Request::builder()
                    .uri("/echo")
                    .header("x-forwarded-prefix", "/evil")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        let bytes = axum::body::to_bytes(res.into_body(), 1 << 20).await.unwrap();
        assert!(bytes.is_empty(), "TCP 入口应清掉外部 X-Forwarded-Prefix");
    }

    async fn echo_client_ip(req: Request<Body>) -> String {
        req.headers()
            .get("x-meow-client-ip")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_string()
    }

    #[tokio::test]
    async fn tcp_injects_peer_ip_and_strips_spoofed_header() {
        let app = Router::new()
            .route("/echo-ip", get(echo_client_ip))
            .layer(middleware::from_fn(inject_client_ip));
        let mut req = Request::builder()
            .uri("/echo-ip")
            .header("x-meow-client-ip", "10.9.9.9")
            .body(Body::empty())
            .unwrap();
        req.extensions_mut()
            .insert(ConnectInfo(SocketAddr::from(([192, 168, 1, 77], 12345))));
        let res = app.oneshot(req).await.unwrap();
        let bytes = axum::body::to_bytes(res.into_body(), 1 << 20).await.unwrap();
        assert_eq!(bytes.as_ref(), b"192.168.1.77", "TCP 入口应写真实 peer IP，且不采信伪造头");
    }

    #[tokio::test]
    async fn tcp_without_connect_info_drops_spoofed_ip() {
        let app = Router::new()
            .route("/echo-ip", get(echo_client_ip))
            .layer(middleware::from_fn(inject_client_ip));
        let res = app
            .oneshot(
                Request::builder()
                    .uri("/echo-ip")
                    .header("x-meow-client-ip", "10.9.9.9")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        let bytes = axum::body::to_bytes(res.into_body(), 1 << 20).await.unwrap();
        assert!(bytes.is_empty(), "拿不到 ConnectInfo 时不能采信客户端自带的 IP 头");
    }

    #[tokio::test]
    async fn gateway_drops_spoofed_client_ip() {
        let app = Router::new()
            .route("/echo-ip", get(echo_client_ip))
            .layer(middleware::from_fn(set_forwarded_prefix));
        let res = app
            .oneshot(
                Request::builder()
                    .uri("/echo-ip")
                    .header("x-meow-client-ip", "10.9.9.9")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        let bytes = axum::body::to_bytes(res.into_body(), 1 << 20).await.unwrap();
        assert!(bytes.is_empty(), "网关入口必须清掉外部伪造的 X-Meow-Client-IP");
    }
}
