package core;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;

/**
 * 洛雪（LX）源与内置 B 站引擎的宿主侧调用封装。
 *
 * <p>协议对齐 `lx-music-desktop`：宿主 POST drpy `/lx/run`，body 带脚本与
 * `{source, action, info}`；多源按启用顺序回退，显式指定 `lxSourceId` 时只试该源。
 * 所有失败都转成结构化 `{ok:false,code,msg}`，并写 LogBuffer（tag=lx），不泄漏完整签名 URL。
 */
public final class MusicLx {

    private static final String UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 MeowMusic/1.0";

    private MusicLx() {
    }

    // ------------------------------------------------------------ 运行时

    public static String policyString(String key) {
        try {
            String raw = DataPaths.read("policy.json");
            if (raw == null || raw.trim().isEmpty()) return "";
            return new JSONObject(raw).optString(key, "").trim();
        } catch (Exception e) {
            return "";
        }
    }

    private static boolean isQuickJsAddr(String base) {
        if (base == null) return false;
        if ("quickjs".equalsIgnoreCase(policyString("jsRuntimeKind"))) return true;
        try {
            URL u = new URL(base);
            int port = u.getPort();
            return port >= 19381 && port <= 19389;
        } catch (Exception e) {
            return false;
        }
    }

    public static String trimSlash(String s) {
        if (s == null) return "";
        String r = s.trim();
        while (r.endsWith("/")) r = r.substring(0, r.length() - 1);
        return r;
    }

    public static String drpyBase() {
        String p = policyString("drpyRuntimeAddr");
        if (!p.isEmpty() && !p.startsWith("http://127.0.0.1:") && !p.startsWith("http://localhost:")) {
            return trimSlash(p);
        }
        try {
            String raw = DataPaths.read("drpy-runtime.json");
            if (raw != null && !raw.trim().isEmpty()) {
                String live = new JSONObject(raw).optString("addr", "").trim();
                if (!live.isEmpty()) return trimSlash(live);
            }
        } catch (Exception ignored) {
        }
        if (!p.isEmpty()) return trimSlash(p);
        String env = System.getenv().getOrDefault("MEOW_DRPY_RUNTIME", "").trim();
        if (!env.isEmpty()) return trimSlash(env);
        String js = policyString("jsRuntime");
        if (js.isEmpty()) js = System.getenv().getOrDefault("MEOW_JS_RUNTIME", "").trim();
        js = trimSlash(js);
        if (!js.isEmpty() && !isQuickJsAddr(js)) return js;
        return "";
    }

    public static JSONObject runtimeInfo() throws Exception {
        JSONObject o = new JSONObject();
        String base = drpyBase();
        o.put("nodeRuntime", !base.isEmpty());
        o.put("drpyBase", base);
        o.put("lxAvailable", !base.isEmpty());
        return o;
    }

    // ------------------------------------------------------------ LX 调用

    public static JSONObject lxCall(String sourceId, String action, JSONObject extra) throws Exception {
        long t0 = System.currentTimeMillis();
        JSONObject src = (sourceId == null || sourceId.isEmpty())
                ? MusicLibrary.firstLxSource()
                : MusicLibrary.lxSourceById(sourceId, true);
        if (src == null) {
            MusicLog.count("lx.call", false);
            return MusicLibrary.err("lx_source_missing", "还没有导入可用的洛雪源");
        }
        String base = drpyBase();
        if (base.isEmpty()) {
            MusicLog.count("lx.call", false);
            return MusicLibrary.err("lx_runtime_unavailable",
                    "洛雪源需要 Node 运行时：请到 设置 → 本机插件 安装并启动 Node 运行时");
        }
        String sid = src.optString("id", "");
        String script = src.optString("script", "");
        JSONObject body = new JSONObject();
        try {
            body.put("script", script);
            body.put("action", action);
            body.put("sourceId", sid);
            body.put("name", src.optString("name", ""));
            if (extra != null) {
                java.util.Iterator<String> it = extra.keys();
                while (it.hasNext()) {
                    String k = it.next();
                    body.put(k, extra.opt(k));
                }
            }
            URL url = new URL(base + "/lx/run");
            HttpURLConnection c = (HttpURLConnection) Outbound.open(url);
            try {
                c.setRequestMethod("POST");
                c.setConnectTimeout(3000);
                c.setReadTimeout(14000);
                c.setDoOutput(true);
                c.setRequestProperty("Content-Type", "application/json; charset=utf-8");
                c.setRequestProperty("X-DRPY-Api", URLEncoder.encode("lx:" + sid, "UTF-8"));
                c.getOutputStream().write(body.toString().getBytes(StandardCharsets.UTF_8));
                int code = c.getResponseCode();
                InputStream in = code >= 400 ? c.getErrorStream() : c.getInputStream();
                String text = in == null ? "" : readText(in);
                if (code >= 400) {
                    MusicLog.count("lx.call", false);
                    MusicLog.warn("lx", "source=" + sid + " action=" + action + " HTTP " + code);
                    return MusicLibrary.err("lx_runtime_unavailable", "drpy HTTP " + code + ": " + trim(text, 160));
                }
                JSONObject out = new JSONObject(text);
                long ms = System.currentTimeMillis() - t0;
                boolean ok = out.optBoolean("ok", false);
                MusicLog.count("lx.call", ok);
                if (!ok) {
                    MusicLog.warn("lx", "source=" + sid + " action=" + action + " failed code="
                            + out.optString("code", "") + " msg=" + trim(out.optString("msg", ""), 140) + " ms=" + ms);
                    return MusicLibrary.err(out.optString("code", "lx_source_failed"),
                            out.optString("msg", "洛雪源调用失败"));
                }
                MusicLog.info("lx", "source=" + sid + " action=" + action + " ok ms=" + ms);
                return out;
            } finally {
                c.disconnect();
            }
        } catch (java.net.SocketTimeoutException te) {
            MusicLog.count("lx.call", false);
            MusicLog.warn("lx", "source=" + sid + " action=" + action + " timeout");
            return MusicLibrary.err("lx_source_failed", "洛雪源超时：" + te.getMessage());
        } catch (java.net.ConnectException ce) {
            MusicLog.count("lx.call", false);
            MusicLog.warn("lx", "source=" + sid + " action=" + action + " connect failed");
            return MusicLibrary.err("lx_runtime_unavailable",
                    "洛雪源需要 Node 运行时，但当前运行时不达；请检查 设置 → 本机插件");
        } catch (Exception e) {
            MusicLog.count("lx.call", false);
            MusicLog.error("lx", "source=" + sid + " action=" + action + " error: " + e.getMessage());
            return MusicLibrary.err("lx_source_failed", String.valueOf(e.getMessage()));
        }
    }

    public static JSONObject inspectSource(String sourceId) throws Exception {
        JSONObject r = lxCall(sourceId, "inspect", new JSONObject());
        if (r.optBoolean("ok", false)) {
            JSONArray plats = r.optJSONArray("platforms");
            MusicLibrary.updateLxSourceStatus(sourceId, true,
                    plats == null ? new JSONArray() : plats, "ready", "");
        } else {
            JSONObject src = MusicLibrary.lxSourceById(sourceId, true);
            boolean enabled = src == null || src.optBoolean("enabled", true);
            MusicLibrary.updateLxSourceStatus(sourceId, enabled, null, "error",
                    r.optString("msg", "校验失败"));
        }
        return r;
    }

    private static JSONObject buildMusicInfo(JSONObject body) throws Exception {
        String platform = body.optString("platform", "");
        String remoteId = body.optString("remoteId", "");
        String title = body.optString("title", "");
        String album = body.optString("album", "");
        JSONArray artists = body.optJSONArray("artists");
        StringBuilder sb = new StringBuilder();
        if (artists != null) {
            for (int i = 0; i < artists.length(); i++) {
                if (sb.length() > 0) sb.append(" / ");
                sb.append(artists.optString(i, ""));
            }
        }
        String singer = sb.toString();
        JSONObject extra = body.optJSONObject("extra");
        if (extra == null) extra = new JSONObject();
        JSONObject m = new JSONObject();
        m.put("songmid", remoteId);
        m.put("id", remoteId);
        m.put("songId", remoteId);
        m.put("name", title);
        m.put("singer", singer);
        m.put("albumName", album);
        m.put("source", platform);
        if ("tx".equals(platform)) {
            String mediaMid = extra.optString("strMediaMid", extra.optString("mediaMid", remoteId));
            m.put("strMediaMid", mediaMid);
            m.put("albumMid", extra.optString("albumMid", ""));
            if (extra.has("songId")) m.put("id", extra.optLong("songId", 0));
        } else if ("kg".equals(platform)) {
            m.put("hash", extra.optString("hash", remoteId));
            m.put("audioId", extra.optString("audioId", remoteId));
        } else if ("mg".equals(platform)) {
            m.put("copyrightId", extra.optString("copyrightId", remoteId));
        }
        return m;
    }

    /** 把 Meow 的模糊音质档位映射成 LX 协议要求的 info.type（128k/320k/flac/flac24bit 等）。 */
    private static String lxQuality(String q) {
        String s = q == null ? "" : q.trim().toLowerCase(java.util.Locale.ROOT);
        if (s.isEmpty()) return "320k";
        if ("standard".equals(s) || "low".equals(s) || "normal".equals(s) || "128k".equals(s)) return "128k";
        if ("higher".equals(s) || "high".equals(s) || "320k".equals(s)) return "320k";
        if ("exhigh".equals(s) || "lossless".equals(s) || "flac".equals(s)) return "flac";
        if ("hires".equals(s) || "atmos".equals(s) || "atmos_plus".equals(s) || "master".equals(s) || "flac24bit".equals(s)) return "flac24bit";
        if ("192k".equals(s) || "ape".equals(s) || "wav".equals(s)) return s;
        return "320k";
    }

    private static JSONObject buildRequestInfo(JSONObject body) throws Exception {
        String platform = body.optString("platform", "");
        JSONObject info = new JSONObject();
        // LX 的 musicUrl 请求里 info.type 是音质档位，不是资源类型；写成 "song" 会让源报
        // "quality not supported: song" 或直接走到错误分支（实测 2026-12-30）。
        info.put("type", lxQuality(body.optString("quality", "")));
        info.put("source", platform);
        info.put("musicInfo", buildMusicInfo(body));
        return info;
    }

    /**
     * 在线曲目解析：按平台信息构建 LX musicInfo；多源顺序回退；解析成功附带歌词。
     */
    public static JSONObject resolve(JSONObject body) throws Exception {
        String platform = body.optString("platform", "");
        String remoteId = body.optString("remoteId", "");
        String preview = body.optString("previewUrl", "");
        if (platform.isEmpty() || remoteId.isEmpty() && preview.isEmpty()) {
            return MusicLibrary.err("bad_request", "缺少 platform 或 remoteId");
        }
        if ("itunes".equals(platform) && !preview.isEmpty()) {
            return MusicLibrary.ok("url", preview).put("platform", "itunes").put("lyric", "");
        }
        if ("bili".equals(platform)) {
            return biliPlay(remoteId);
        }
        if ("muse".equals(platform)) {
            return MusicMuse.resolve(remoteId, body.optString("quality", "1080"));
        }
        if (!("wy".equals(platform) || "tx".equals(platform) || "kg".equals(platform)
                || "kw".equals(platform) || "mg".equals(platform) || "xm".equals(platform))) {
            return MusicLibrary.err("unsupported_platform", "不支持的平台：" + platform);
        }
        JSONObject cfg = MusicBuiltin.resolverConfig();
        boolean builtinOn = cfg.optBoolean("builtinEnabled", true);
        boolean lxOn = cfg.optBoolean("lxEnabled", true);
        JSONArray order = cfg.optJSONArray("order");
        // 代码内重新读 config 后 order 可能不含显式测试路径；保证存在两项
        if (order.length() == 0) {
            order.put("builtin");
            order.put("lx");
        }
        JSONArray candidates = new JSONArray();
        boolean anyEnabled = false;
        boolean anyPlatform = false;
        String explicit = body.optString("lxSourceId", "").trim();
        if (!explicit.isEmpty()) {
            // 显式指定源：兼容测试/排障，只试该洛雪源
            JSONObject one = MusicLibrary.lxSourceById(explicit, false);
            if (one == null) return MusicLibrary.err("lx_source_missing", "指定的洛雪源不存在或已停用");
            candidates.put(one);
            builtinOn = false;
            lxOn = true;
        } else if (lxOn) {
            JSONArray enabled = MusicLibrary.enabledLxSources();
            anyEnabled = enabled.length() > 0;
            for (int i = 0; i < enabled.length(); i++) {
                JSONObject s = enabled.optJSONObject(i);
                if (s == null) continue;
                JSONArray plats = s.optJSONArray("platforms");
                if (plats != null && plats.length() > 0) {
                    boolean has = false;
                    for (int j = 0; j < plats.length(); j++) {
                        if (platform.equals(plats.optString(j, ""))) {
                            has = true;
                            break;
                        }
                    }
                    if (!has) continue;
                    anyPlatform = true;
                }
                candidates.put(s);
            }
        }
        JSONObject info = buildRequestInfo(body);
        final JSONObject lxExtra = new JSONObject();
        lxExtra.put("source", platform);
        lxExtra.put("info", info);
        lxExtra.put("quality", lxQuality(body.optString("quality", "")));

        final String pf = platform;
        final String rid = remoteId;
        final JSONObject reqBody = body;
        final String builtinHealthKey = "builtin:" + platform;
        List<MusicBuiltin.Job> jobs = new ArrayList<>();
        // 按用户配置顺序提交任务；实际并发执行，谁先返回可用地址用谁（先到先得）
        for (int oi = 0; oi < order.length(); oi++) {
            String provider = order.optString(oi, "");
            if ("builtin".equals(provider) && builtinOn && MusicBuiltin.supports(platform)
                    && !ResolverHealth.cooling(builtinHealthKey)) {
                jobs.add(new MusicBuiltin.Job("内置源", () -> {
                    long t0 = System.currentTimeMillis();
                    JSONObject r = MusicBuiltin.resolve(pf, rid, reqBody);
                    boolean ok = r.optBoolean("ok", false);
                    ResolverHealth.record(builtinHealthKey, ok, System.currentTimeMillis() - t0,
                            ok ? "" : r.optString("msg", ""));
                    if (ok) return r;
                    JSONObject fail = MusicLibrary.err(r.optString("code", "resolve_failed"),
                            r.optString("msg", "内置源解析失败"));
                    if (r.has("previewOnly")) fail.put("previewOnly", r.optBoolean("previewOnly", false));
                    if (r.has("previewUrl")) fail.put("previewUrl", r.optString("previewUrl", ""));
                    if (r.has("attempts")) fail.put("attempts", r.optJSONArray("attempts"));
                    return fail;
                }));
            } else if ("lx".equals(provider) && lxOn) {
                for (int i = 0; i < candidates.length(); i++) {
                    JSONObject s = candidates.optJSONObject(i);
                    if (s == null) continue;
                    final String sid = s.optString("id", "");
                    final String sname = s.optString("name", sid);
                    final String healthKey = "lx:" + sid;
                    if (ResolverHealth.cooling(healthKey)) continue;
                    jobs.add(new MusicBuiltin.Job("洛雪源·" + sname, () -> {
                        long t0 = System.currentTimeMillis();
                        JSONObject r = lxCall(sid, "musicUrl", lxExtra);
                        String url = r.optBoolean("ok", false) ? extractUrl(r.opt("result")) : "";
                        boolean ok = r.optBoolean("ok", false) && !url.isEmpty();
                        ResolverHealth.record(healthKey, ok, System.currentTimeMillis() - t0,
                                ok ? "" : (url.isEmpty() && r.optBoolean("ok", false) ? "返回地址为空" : r.optString("msg", "")));
                        if (!ok) {
                            return r.optBoolean("ok", false) ? MusicLibrary.err("empty_url", "返回地址为空") : r;
                        }
                        JSONObject out = MusicLibrary.ok("url", url).put("platform", pf);
                        out.put("lyric", "");
                        out.put("coverUrl", "");
                        out.put("lxSourceId", sid);
                        out.put("lxSourceName", sname);
                        out.put("resolvedBy", "lx");
                        out.put("format", "");
                        return out;
                    }));
                }
            }
        }
        if (jobs.isEmpty()) {
            if (!builtinOn && !lxOn) {
                return MusicLibrary.err("resolver_disabled",
                        "内置源和洛雪源都已关闭，请到 音乐 → 来源与设置 启用至少一个播放解析源");
            }
            if (lxOn && !explicit.isEmpty()) {
                return MusicLibrary.err("lx_source_missing", "指定的洛雪源不存在或已停用");
            }
            if (builtinOn && MusicBuiltin.supports(platform) && ResolverHealth.cooling(builtinHealthKey)) {
                long sec = Math.max(1L, (ResolverHealth.coolRemainingMs(builtinHealthKey) + 999L) / 1000L);
                String tip = lxOn && candidates.length() == 0 ? "；尚未导入可用的洛雪源作为备用" : "";
                return MusicLibrary.err("resolver_cooling",
                        "内置源·" + platformLabel(platform) + "连续失败，正在冷却（约 " + sec + " 秒后自动重试）" + tip);
            }
            if (lxOn && candidates.length() == 0) {
                if (!anyEnabled) return MusicLibrary.err("lx_source_missing", "还没有导入可用的洛雪源");
                if (!anyPlatform) {
                    return MusicLibrary.err("lx_platform_unsupported",
                            "当前洛雪源不支持 " + platformLabel(platform) + "，请导入支持该平台的源");
                }
            }
            return MusicLibrary.err("resolver_unavailable",
                    "没有可用的播放解析源（内置源暂不支持 " + platformLabel(platform) + "，请导入对应洛雪源）");
        }
        long t0 = System.currentTimeMillis();
        JSONObject win = MusicBuiltin.race(jobs, 12000L);
        if (win.optBoolean("ok", false)) {
            win.put("platform", platform);
            if (!win.has("lyric")) win.put("lyric", "");
            if (!win.has("coverUrl")) win.put("coverUrl", "");
            win.put("elapsedMs", System.currentTimeMillis() - t0);
            String by = win.optString("lxSourceName", win.optString("sourceLabel", "内置源"));
            win.put("resolvedBy", win.optString("resolvedBy", "builtin"));
            win.put("sourceName", by);
            MusicLog.info("music", "resolve ok platform=" + platform + " id=" + remoteId
                    + " by=" + by + " ms=" + win.optLong("elapsedMs", 0));
            MusicLog.count("music.resolve", true);
            return win;
        }
        MusicLog.count("music.resolve", false);
        JSONArray attempts = win.optJSONArray("attempts");
        String msg = attempts != null && attempts.length() > 0
                ? "所有解析源失败：" + attempts.join("; ")
                : "所有解析源解析失败";
        MusicLog.warn("music", "resolve failed platform=" + platform + " id=" + remoteId + " " + trim(msg, 200));
        JSONObject out = MusicLibrary.err("resolve_failed", trim(msg, 300));
        out.put("attempts", attempts == null ? new JSONArray() : attempts);
        return out;
    }

    public static String platformLabel(String p) {
        if ("wy".equals(p)) return "网易云";
        if ("tx".equals(p)) return "QQ 音乐";
        if ("kg".equals(p)) return "酷狗";
        if ("kw".equals(p)) return "酷我";
        if ("mg".equals(p)) return "咪咕";
        if ("bili".equals(p)) return "B站视频";
        return p;
    }

    public static String extractUrl(Object result) {
        if (result == null || result == JSONObject.NULL) return "";
        if (result instanceof String) {
            String s = ((String) result).trim();
            return (s.startsWith("http://") || s.startsWith("https://")) ? s : "";
        }
        if (result instanceof JSONObject) {
            JSONObject o = (JSONObject) result;
            String[] keys = new String[]{"url", "playUrl", "src", "link", "musicUrl"};
            for (String k : keys) {
                String u = o.optString(k, "");
                if (u.startsWith("http://") || u.startsWith("https://")) return u;
            }
            JSONObject data = o.optJSONObject("data");
            if (data != null) return extractUrl(data);
        }
        return "";
    }

    public static String extractLyric(Object result) {
        if (result == null || result == JSONObject.NULL) return "";
        if (result instanceof String) return (String) result;
        if (result instanceof JSONObject) {
            JSONObject o = (JSONObject) result;
            String[] keys = new String[]{"lyric", "lrc", "text"};
            for (String k : keys) {
                String v = o.optString(k, "");
                if (!v.isEmpty()) return v;
            }
            JSONObject data = o.optJSONObject("data");
            if (data != null) return extractLyric(data);
        }
        return "";
    }

    // ------------------------------------------------------------ B 站视频（KTV MV 资源）

    private static JSONObject biliCall(String action, JSONObject body) throws Exception {
        long t0 = System.currentTimeMillis();
        String base = drpyBase();
        if (base.isEmpty()) {
            return MusicLibrary.err("bili_runtime_unavailable", "B站视频需要 Node 运行时（设置 → 本机插件）");
        }
        URL url = new URL(base + "/bili/" + action);
        HttpURLConnection c = (HttpURLConnection) url.openConnection();
        try {
            c.setRequestMethod("POST");
            c.setConnectTimeout(4000);
            c.setReadTimeout(15000);
            c.setDoOutput(true);
            c.setRequestProperty("Content-Type", "application/json; charset=utf-8");
            c.setRequestProperty("X-DRPY-Api", "bili:bili");
            c.getOutputStream().write((body == null ? "{}" : body.toString()).getBytes(StandardCharsets.UTF_8));
            int code = c.getResponseCode();
            InputStream in = code >= 400 ? c.getErrorStream() : c.getInputStream();
            String text = in == null ? "" : readText(in);
            if (code >= 400) {
                MusicLog.count("bili.call", false);
                return MusicLibrary.err("bili_failed", "B站引擎 HTTP " + code + ": " + trim(text, 140));
            }
            JSONObject out = new JSONObject(text);
            long ms = System.currentTimeMillis() - t0;
            if (out.has("code") && out.optInt("code", 0) < 0) {
                MusicLog.count("bili.call", false);
                return MusicLibrary.err("bili_failed", out.optString("msg", "B站接口失败"));
            }
            MusicLog.count("bili.call", true);
            MusicLog.info("music", "bili " + action + " ok ms=" + ms);
            return out;
        } catch (Exception e) {
            MusicLog.count("bili.call", false);
            MusicLog.warn("music", "bili " + action + " failed: " + e.getMessage());
            return MusicLibrary.err("bili_failed", String.valueOf(e.getMessage()));
        } finally {
            c.disconnect();
        }
    }

    public static JSONArray biliSearch(String keyword, int limit) {
        JSONArray out = new JSONArray();
        try {
            JSONObject body = new JSONObject();
            body.put("wd", keyword);
            body.put("page", 1);
            JSONObject r = biliCall("search", body);
            if (!r.optBoolean("ok", true)) return out;
            JSONArray list = r.optJSONArray("list");
            if (list == null) return out;
            int max = Math.max(1, Math.min(limit, 20));
            for (int i = 0; i < list.length() && out.length() < max; i++) {
                JSONObject v = list.optJSONObject(i);
                if (v == null) continue;
                String bvid = v.optString("vod_id", "").trim();
                if (bvid.isEmpty()) continue;
                String name = v.optString("vod_name", "B站视频");
                JSONArray artists = new JSONArray();
                String actor = v.optString("vod_actor", "");
                if (!actor.isEmpty()) artists.put(actor);
                long durMs = parseDurationMs(v.optString("vod_remarks", ""));
                JSONObject item = new JSONObject();
                item.put("id", "bili:" + bvid);
                item.put("platform", "bili");
                item.put("remoteId", bvid);
                item.put("title", name);
                item.put("artists", artists);
                item.put("album", "");
                item.put("coverUrl", v.optString("vod_pic", ""));
                item.put("durationMs", durMs);
                item.put("mediaKind", "mv");
                item.put("source", "bili");
                item.put("sourceLabel", "B站视频");
                item.put("lxCapable", false);
                JSONObject extra = new JSONObject();
                extra.put("bvid", bvid);
                extra.put("remarks", v.optString("vod_remarks", ""));
                item.put("extra", extra);
                JSONObject ktv = new JSONObject();
                ktv.put("mediaKind", "mv");
                ktv.put("vocalMode", "mixed");
                item.put("ktv", ktv);
                out.put(item);
            }
        } catch (Exception e) {
            MusicLog.warn("music", "bili search normalize failed: " + e.getMessage());
        }
        return out;
    }

    private static long parseDurationMs(String remarks) {
        if (remarks == null) return 0;
        java.util.regex.Matcher m = java.util.regex.Pattern.compile("(\\d{1,2}:\\d{2}(?::\\d{2})?)").matcher(remarks);
        if (!m.find()) return 0;
        String[] p = m.group(1).split(":");
        long s = 0;
        for (String x : p) {
            try {
                s = s * 60 + Long.parseLong(x);
            } catch (Exception ignored) {
            }
        }
        return s * 1000;
    }

    public static JSONObject biliPlay(String bvid) throws Exception {
        if (bvid == null || bvid.trim().isEmpty()) return MusicLibrary.err("miss_bvid", "缺少视频 bvid");
        JSONObject body = new JSONObject();
        body.put("id", bvid.trim());
        JSONObject r = biliCall("play", body);
        if (!r.optBoolean("ok", true)) return r;
        String url = r.optString("url", "");
        if (url.isEmpty()) return MusicLibrary.err("bili_no_url", "B站没有返回可用视频流");
        String format = r.optString("format", "application/dash+xml");
        String isDash = (format.contains("dash") || url.contains("type=mpd")) ? "dash" : "";
        JSONObject out = MusicLibrary.ok("url", url);
        out.put("platform", "bili");
        out.put("format", isDash);
        out.put("mime", format);
        out.put("lyric", "");
        if (r.has("width")) out.put("width", r.optInt("width", 0));
        if (r.has("height")) out.put("height", r.optInt("height", 0));
        if (r.optJSONArray("qualities") != null) out.put("qualities", r.optJSONArray("qualities"));
        if (r.optJSONArray("skips") != null) out.put("skips", r.optJSONArray("skips"));
        return out;
    }

    // ------------------------------------------------------------ 远程脚本导入

    /** 拉取远程 LX 脚本：仅公网 http(s)，拒绝回环/内网与重定向到内网，上限 2MB。 */
    /**
     * 把常见的代码托管文件页地址转成脚本直链：
     * - github.com/{owner}/{repo}/blob|raw/{ref}/{path} -> raw.githubusercontent.com
     * - gitee.com/{owner}/{repo}/blob/{ref}/{path} -> gitee.com/{owner}/{repo}/raw/...
     * 公众号文章里给的多是 GitHub 文件页地址，用户直接粘贴也能导入。
     */
    public static String normalizeScriptUrl(String rawUrl) {
        String s = rawUrl == null ? "" : rawUrl.trim();
        if (s.isEmpty()) return s;
        try {
            URL u = new URL(s);
            String host = u.getHost() == null ? "" : u.getHost().toLowerCase(Locale.ROOT);
            String path = u.getPath() == null ? "" : u.getPath();
            String[] seg = path.split("/");
            if (seg.length >= 6 && (host.equals("github.com") || host.equals("www.github.com"))) {
                String kind = seg[3];
                if ("blob".equals(kind) || "raw".equals(kind)) {
                    String owner = seg[1];
                    String repo = seg[2];
                    String ref = seg[4];
                    StringBuilder rest = new StringBuilder();
                    for (int i = 5; i < seg.length; i++) {
                        if (rest.length() > 0) rest.append('/');
                        rest.append(seg[i]);
                    }
                    return "https://raw.githubusercontent.com/" + owner + "/" + repo + "/" + ref + "/" + rest;
                }
            } else if (seg.length >= 6 && (host.equals("gitee.com") || host.equals("www.gitee.com"))) {
                if ("blob".equals(seg[3])) {
                    String owner = seg[1];
                    String repo = seg[2];
                    String ref = seg[4];
                    StringBuilder rest = new StringBuilder();
                    for (int i = 5; i < seg.length; i++) {
                        if (rest.length() > 0) rest.append('/');
                        rest.append(seg[i]);
                    }
                    return "https://gitee.com/" + owner + "/" + repo + "/raw/" + ref + "/" + rest;
                }
            }
        } catch (Exception ignored) {
        }
        return s;
    }

    public static JSONObject fetchRemoteScript(String rawUrl) throws Exception {
        return fetchRemoteScript(rawUrl, null);
    }

    /**
     * @param proxies 前端按「网络与加速 → GitHub 加速」配置传入的代理前缀，与配置导入同一套；
     *                为 null 时回退到已落盘的 git 加速配置（Jars.getAccelProxies）。
     */
    public static JSONObject fetchRemoteScript(String rawUrl, List<String> proxies) throws Exception {
        if (rawUrl == null || rawUrl.trim().isEmpty()) return MusicLibrary.err("miss_url", "请填写 LX 源脚本 URL");
        String normalized = normalizeScriptUrl(rawUrl);
        JSONObject first = fetchRemoteScriptOnce(normalized);
        if (first.optBoolean("ok")) return first;
        String code = first.optString("code", "");
        if (!"fetch_failed".equals(code) && !"too_many_redirects".equals(code)) return first;
        if (!GitAccel.isPublicGithubHost(normalized)) return first;
        // 复用设置页 GitHub 加速：与配置/源导入相同的代理前缀顺序，不对固定镜像写死。
        List<String> list = proxies;
        if (list == null) {
            try {
                list = Jars.getAccelProxies();
            } catch (Throwable ignored) {
                list = null;
            }
        }
        if (list != null) {
            for (String prefix : list) {
                String mirror = GitAccel.applyProxyPrefix(prefix, normalized);
                if (mirror == null || mirror.equals(normalized)) continue;
                JSONObject r = fetchRemoteScriptOnce(mirror);
                if (r.optBoolean("ok")) return r;
            }
        }
        return first;
    }

    private static JSONObject fetchRemoteScriptOnce(String scriptUrl) throws Exception {
        try {
            String current = scriptUrl;
            for (int hop = 0; hop < 4; hop++) {
                current = ConfigText.idnUrl(current);
                URL u = new URL(current);
                if (!"http".equalsIgnoreCase(u.getProtocol()) && !"https".equalsIgnoreCase(u.getProtocol())) {
                    return MusicLibrary.err("bad_url", "只支持 http/https 链接");
                }
                if (!UrlSafety.isSafeHttpUrl(current)) {
                    return MusicLibrary.err("bad_url", "不允许拉取本机或内网地址");
                }
                HttpURLConnection c = (HttpURLConnection) Outbound.open(u);
                try {
                    c.setInstanceFollowRedirects(false);
                    c.setConnectTimeout(5000);
                    c.setReadTimeout(10000);
                    c.setRequestProperty("User-Agent", UA);
                    int code = c.getResponseCode();
                    if (code >= 300 && code < 400 && c.getHeaderField("Location") != null) {
                        current = new URL(u, c.getHeaderField("Location")).toString();
                        continue;
                    }
                    if (code < 200 || code >= 300) {
                        return MusicLibrary.err("fetch_failed", "拉取脚本失败：HTTP " + code);
                    }
                    InputStream in = c.getInputStream();
                    try {
                        ByteArrayOutputStream bos = new ByteArrayOutputStream();
                        byte[] buf = new byte[8192];
                        int n;
                        while ((n = in.read(buf)) > 0) {
                            bos.write(buf, 0, n);
                            if (bos.size() > 2 * 1024 * 1024) {
                                return MusicLibrary.err("script_too_large", "LX 源脚本超过 2MB 上限");
                            }
                        }
                        String text = new String(bos.toByteArray(), StandardCharsets.UTF_8);
                        if (text.trim().isEmpty()) return MusicLibrary.err("empty_script", "拉取到的脚本为空");
                        if (ConfigText.looksLikeHtml(text)) {
                            return MusicLibrary.err("not_script", "链接返回的是网页，不是 JS 脚本；请使用 raw/直链地址");
                        }
                        return MusicLibrary.ok("script", text);
                    } finally {
                        try { in.close(); } catch (Exception ignored) {}
                    }
                } finally {
                    c.disconnect();
                }
            }
            return MusicLibrary.err("too_many_redirects", "重定向次数过多");
        } catch (Exception e) {
            MusicLog.warn("lx", "fetch remote script failed: " + e.getMessage());
            return MusicLibrary.err("fetch_failed", "拉取脚本失败：" + e.getMessage());
        }
    }

    public static String readText(InputStream in) throws Exception {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] buf = new byte[8192];
        int n;
        while ((n = in.read(buf)) != -1) out.write(buf, 0, n);
        return new String(out.toByteArray(), StandardCharsets.UTF_8);
    }

    private static String trim(String s, int max) {
        if (s == null) return "";
        String r = s.replace('\r', ' ').replace('\n', ' ').trim();
        return r.length() > max ? r.substring(0, max) + "…" : r;
    }
}