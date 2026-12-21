use std::time::Duration;

use axum::{
    body::{to_bytes, Body},
    extract::State,
    http::{header, HeaderName, HeaderValue, Request, StatusCode},
    response::{IntoResponse, Response},
};
use reqwest::redirect::Policy;
use tracing::warn;

use crate::http::AppState;

/// 插件/片库上传会走 /api/**，2MB 的 axum 默认 BodyLimit 不够。
const BODY_LIMIT: usize = 256 * 1024 * 1024;

fn is_hop_by_hop(name: &HeaderName) -> bool {
    matches!(
        name.as_str(),
        "connection"
            | "keep-alive"
            | "proxy-authenticate"
            | "proxy-authorization"
            | "te"
            | "trailer"
            | "transfer-encoding"
            | "upgrade"
    )
}

pub fn build_client(data_dir: &std::path::Path) -> anyhow::Result<reqwest::Client> {
    let mut b = reqwest::Client::builder()
        // 不跟随重定向：后端有 3xx 语义（片库/转码入口），要原样交给浏览器
        .redirect(Policy::none())
        .connect_timeout(Duration::from_secs(5));
    /*
     * 出站代理跟随后端 policy.json（同一份配置）。
     *
     * reqwest 开了 socks feature：http(s) 直接透传，socks:// / socks5://
     * 统一转 socks5h://（域名交给代理解析，与 Java 端 createUnresolved 同语义）。
     * 改代理需要重启 meowd（Client 是长期复用的）。
     */
    if let Some(url) = proxy_url_from_policy(data_dir) {
        let lower = url.to_ascii_lowercase();
        let proxy = if lower.starts_with("http://") || lower.starts_with("https://") {
            url.clone()
        } else if lower.starts_with("socks://") {
            format!("socks5h://{}", &url["socks://".len()..])
        } else if lower.starts_with("socks5://") {
            format!("socks5h://{}", &url["socks5://".len()..])
        } else {
            warn!(proxy = %url, "未知代理协议，忽略");
            String::new()
        };
        if !proxy.is_empty() {
            b = b.proxy(reqwest::Proxy::all(&proxy)?);
            tracing::info!(proxy = %proxy, "outbound proxy enabled");
        }
    }
    Ok(b.build()?)
}

fn proxy_url_from_policy(data_dir: &std::path::Path) -> Option<String> {
    let raw = std::fs::read_to_string(data_dir.join("policy.json")).ok()?;
    let v: serde_json::Value = serde_json::from_str(&raw).ok()?;
    let url = v.get("proxy")?.get("url")?.as_str()?.trim();
    if url.is_empty() {
        None
    } else {
        Some(url.to_string())
    }
}

/**
 * 把 policy.proxy 展开成子进程用的代理环境变量。
 *
 * <p>JVM 自身不读这些变量（走 `core.Outbound`），但 Java 拉起的 ffmpeg、
 * drpy 的 Node、pyrt 的 Python 都按环境变量走系统代理；不注入的话
 * 「设置页配了代理，转码/JS 源仍然直连」。
 *
 * <p>SOCKS 统一写成 `socks5h://`（域名交给代理解析）；HTTP(S)_PROXY
 * 只在 HTTP 代理时设置——很多库看到 socks 方案会直接报错。
 */
pub fn proxy_env(data_dir: &std::path::Path) -> Vec<(&'static str, String)> {
    let Some(raw) = proxy_url_from_policy(data_dir) else {
        return Vec::new();
    };
    let lower = raw.to_ascii_lowercase();
    let socks = lower.starts_with("socks");
    let all = if lower.starts_with("socks://") {
        format!("socks5h://{}", &raw["socks://".len()..])
    } else if lower.starts_with("socks5://") {
        format!("socks5h://{}", &raw["socks5://".len()..])
    } else {
        raw.clone()
    };
    let mut out = vec![
        ("ALL_PROXY", all.clone()),
        ("all_proxy", all),
        (
            "NO_PROXY",
            "localhost,127.0.0.1,::1,10.0.0.0/8,192.168.0.0/16,172.16.0.0/12,.local,.lan"
                .to_string(),
        ),
        (
            "no_proxy",
            "localhost,127.0.0.1,::1,10.0.0.0/8,192.168.0.0/16,172.16.0.0/12,.local,.lan"
                .to_string(),
        ),
    ];
    if !socks {
        out.push(("HTTP_PROXY", raw.clone()));
        out.push(("HTTPS_PROXY", raw.clone()));
        out.push(("http_proxy", raw.clone()));
        out.push(("https_proxy", raw));
    }
    out
}

pub async fn forward(State(st): State<AppState>, req: Request<Body>) -> Response {
    let path_and_query = req
        .uri()
        .path_and_query()
        .map(|p| p.as_str().to_string())
        .unwrap_or_else(|| "/".to_string());
    let url = format!("{}{}", st.cfg.upstream_base(), path_and_query);

    let method = req.method().clone();
    let headers = req.headers().clone();
    let body = req.into_body();
    let bytes = match to_bytes(body, BODY_LIMIT).await {
        Ok(b) => b,
        Err(e) => {
            return (StatusCode::BAD_REQUEST, format!("request body unreadable: {e}"))
                .into_response()
        }
    };

    let mut builder = st.client.request(method, &url);
    for (name, value) in headers.iter() {
        if name == header::HOST || is_hop_by_hop(name) {
            continue;
        }
        builder = builder.header(name, value);
    }
    // ★ 必须把客户端原始 Host（含 30010 端口）带给后端：后端用它拼 m3u8 分片和
    //   /spider-latest.jar 的绝对地址，丢了端口会变成 http://127.0.0.1/api/...
    if let Some(host) = headers.get(header::HOST) {
        builder = builder.header(header::HOST, host);
    }
    if !bytes.is_empty() {
        builder = builder.body(bytes);
    }

    let resp = match builder.send().await {
        Ok(r) => r,
        Err(e) => {
            warn!("upstream {url} failed: {e}");
            return (
                StatusCode::BAD_GATEWAY,
                format!("upstream unreachable: {e}"),
            )
                .into_response();
        }
    };

    let status = StatusCode::from_u16(resp.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
    let upstream_headers = resp.headers().clone();
    let mut out = Response::builder().status(status);
    // 飞牛网关（nginx / trim_http_cgi）默认会缓冲响应；视频 Range、HLS/MPD 清单与 SSE
    // 必须边收边发，否则高码率拖动延迟、长连接被缓存或撑爆 NAS 临时盘。后端有显式值时
    // 保留，缺省只对媒体/事件流补 `X-Accel-Buffering: no`（普通 JSON 不改变行为）。
    let streaming_ct = upstream_headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .map(|v| {
            let lower = v.to_ascii_lowercase();
            lower.starts_with("video/")
                || lower.starts_with("audio/")
                || lower.starts_with("text/event-stream")
                || lower.contains("mpegurl")
                || lower.contains("dash+xml")
        })
        .unwrap_or(false);
    if let Some(map) = out.headers_mut() {
        for (name, value) in upstream_headers.iter() {
            if is_hop_by_hop(name) {
                continue;
            }
            map.insert(name, value.clone());
        }
        if streaming_ct && !map.contains_key("x-accel-buffering") {
            map.insert(
                HeaderName::from_static("x-accel-buffering"),
                HeaderValue::from_static("no"),
            );
        }
    }

    let stream_body = Body::from_stream(resp.bytes_stream());
    out.body(stream_body)
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}
