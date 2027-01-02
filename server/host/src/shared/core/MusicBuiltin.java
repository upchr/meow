package core;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.Base64;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.Callable;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;

/**
 * 内置播放解析源（参考 cheng8214/LenoMusicSources 的公开协议实现）。
 *
 * <p>不依赖 Node / 洛雪源脚本：网易云（jfjt / 海棠湾）、酷我（海棠湾等）、
 * 酷狗（trackercdn + HYW）、QQ（第三方聚合）直链解析；并与用户导入的洛雪源
 * 一起由 {@link MusicLx#resolve(JSONObject)} 并发赛跑，谁先返回可用地址用谁。
 */
public final class MusicBuiltin {
    private static final String CFG_FILE = "music-builtin.json";
    private static final String UA = "Mozilla/5.0 (Linux; Android 11; Pixel 5) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Mobile Safari/537.36";
    private static final String HYW_KEY = "6C1F-53W0-GRKI-EVFG";

    private MusicBuiltin() {}

    public static final class Job {
        public final String label;
        public final Callable<JSONObject> call;
        public Job(String label, Callable<JSONObject> call) {
            this.label = label;
            this.call = call;
        }
    }

    // ------------------------------------------------------------ 配置 / 开关

    private static JSONObject readConfig() {
        JSONObject o = null;
        try {
            String raw = DataPaths.read(CFG_FILE);
            if (raw != null && !raw.trim().isEmpty()) o = new JSONObject(raw);
        } catch (Exception ignored) {}
        if (o == null) o = new JSONObject();
        return o;
    }

    public static JSONObject resolverConfig() throws Exception {
        JSONObject raw = readConfig();
        JSONObject out = new JSONObject();
        out.put("builtinEnabled", raw.optBoolean("builtinEnabled", true));
        out.put("lxEnabled", raw.optBoolean("lxEnabled", true));
        JSONArray order = new JSONArray();
        JSONArray rawOrder = raw.optJSONArray("order");
        if (rawOrder != null) {
            for (int i = 0; i < rawOrder.length(); i++) {
                String v = rawOrder.optString(i, "").trim();
                if (("builtin".equals(v) || "lx".equals(v)) && !contains(order, v)) order.put(v);
            }
        }
        if (order.length() == 0) {
            // 默认内置源优先，洛雪源兜底（实际解析并发先到先得，顺序仅作展示/同速兜底）
            order.put("builtin");
            order.put("lx");
        }
        for (String v : new String[]{"builtin", "lx"}) if (!contains(order, v)) order.put(v);
        out.put("order", order);
        return out;
    }

    private static boolean contains(JSONArray arr, String v) {
        for (int i = 0; i < arr.length(); i++) if (v.equals(arr.optString(i, ""))) return true;
        return false;
    }

    public static JSONObject status() throws Exception {
        JSONObject cfg = resolverConfig();
        JSONObject out = new JSONObject();
        out.put("ok", true);
        out.put("builtinEnabled", cfg.optBoolean("builtinEnabled", true));
        out.put("lxEnabled", cfg.optBoolean("lxEnabled", true));
        out.put("order", cfg.optJSONArray("order"));
        JSONArray plats = new JSONArray();
        plats.put("wy");
        plats.put("kg");
        plats.put("kw");
        plats.put("tx");
        out.put("builtinPlatforms", plats);
        JSONArray labels = new JSONArray();
        JSONObject lm = new JSONObject();
        lm.put("builtin", "内置源");
        lm.put("lx", "洛雪源");
        labels.put(lm);
        out.put("labels", labels);
        return out;
    }

    public static JSONObject updateConfig(JSONObject body) throws Exception {
        JSONObject raw = readConfig();
        try {
            if (body.has("builtinEnabled")) raw.put("builtinEnabled", body.optBoolean("builtinEnabled", true));
            if (body.has("lxEnabled")) raw.put("lxEnabled", body.optBoolean("lxEnabled", true));
            if (body.has("order")) {
                JSONArray src = body.optJSONArray("order");
                JSONArray order = new JSONArray();
                if (src != null) {
                    for (int i = 0; i < src.length(); i++) {
                        String v = src.optString(i, "").trim();
                        if (("builtin".equals(v) || "lx".equals(v)) && !contains(order, v)) order.put(v);
                    }
                }
                for (String v : new String[]{"builtin", "lx"}) if (!contains(order, v)) order.put(v);
                raw.put("order", order);
            }
            raw.put("updatedAt", System.currentTimeMillis());
            DataPaths.write(CFG_FILE, raw.toString());
            return status();
        } catch (Exception e) {
            return MusicLibrary.err("config_failed", "保存解析源设置失败：" + e.getMessage());
        }
    }

    public static boolean supports(String platform) {
        return "wy".equals(platform) || "kg".equals(platform) || "kw".equals(platform) || "tx".equals(platform);
    }

    // ------------------------------------------------------------ 直链解析

    public static JSONObject resolve(String platform, String remoteId, JSONObject body) throws Exception {
        if (!supports(platform)) return MusicLibrary.err("unsupported_platform", "内置源暂不支持该平台");
        String rid = remoteId == null ? "" : remoteId.trim();
        if (rid.isEmpty()) return MusicLibrary.err("bad_request", "缺少曲目 ID");
        JSONObject extra = body == null ? null : body.optJSONObject("extra");
        if (extra == null) extra = new JSONObject();
        List<Job> jobs = new ArrayList<>();
        try {
            if ("wy".equals(platform)) {
                jobs.add(new Job("内置源·网易云(jfjt)", () -> {
                    String b = http("POST", "https://dm.jfjt.cc/Song_V1",
                            "url=" + enc(rid) + "&level=jymaster&type=json",
                            headers("https://dm.jfjt.cc/", "application/x-www-form-urlencoded"), 6500);
                    JSONObject j = parseJson(b);
                    if (j == null || j.optInt("status", 0) != 200) return null;
                    JSONObject d = j.optJSONObject("data");
                    String u = d == null ? "" : d.optString("url", "").trim();
                    if (!isHttp(u)) return null;
                    return ok(u, "内置源 · 网易云", d.optString("pic", ""), d.optString("lyric", ""));
                }));
                jobs.add(new Job("内置源·网易云(海棠湾)", () -> {
                    String b = http("GET", "https://musicapi.haitangw.net/music/wy.php?id=" + enc(rid)
                            + "&level=jymaster&type=json", null, headers("", ""), 6500);
                    JSONObject j = parseJson(b);
                    JSONObject d = j == null ? null : j.optJSONObject("data");
                    String u = d == null ? "" : d.optString("url", "").trim();
                    if (!isHttp(u)) return null;
                    return ok(u, "内置源 · 网易云", d.optString("pic", ""), "");
                }));
            } else if ("kw".equals(platform)) {
                String kwId = rid.startsWith("MUSIC_") ? rid.substring(6) : rid;
                jobs.add(new Job("内置源·酷我(海棠湾)", () -> {
                    String b = http("GET", "https://musicapi.haitangw.net/music/kw.php?id=" + enc(kwId)
                            + "&level=lossless&type=json", null, headers("", ""), 6500);
                    JSONObject j = parseJson(b);
                    JSONObject d = j == null ? null : j.optJSONObject("data");
                    String u = d == null ? "" : d.optString("url", "").trim();
                    if (!isHttp(u)) return null;
                    return ok(u, "内置源 · 酷我", d.optString("pic", ""), "");
                }));
                jobs.add(new Job("内置源·酷我(备用)", () -> {
                    String b = http("GET", "http://music.nxinxz.com/kw.php?id=" + enc(kwId)
                            + "&level=lossless&type=json", null, headers("", ""), 5000);
                    JSONObject j = parseJson(b);
                    JSONObject d = j == null ? null : j.optJSONObject("data");
                    String u = d == null ? "" : d.optString("url", "").trim();
                    if (!isHttp(u)) return null;
                    return ok(u, "内置源 · 酷我", "", "");
                }));
            } else if ("kg".equals(platform)) {
                String hash = extra.optString("hash", "").trim();
                if (hash.isEmpty()) hash = rid;
                final String kgHash = hash;
                jobs.add(new Job("内置源·酷狗(trackercdn)", () -> {
                    String key = md5(kgHash + "kgcloudv2");
                    String u = "https://trackercdn.kugou.com/i/v2/?cdnBackup=1&behavior=download&pid=1&cmd=21&appid=1001&hash="
                            + enc(kgHash) + "&key=" + key;
                    JSONObject j = parseJson(http("GET", u, null, headers("", ""), 6500));
                    if (j == null || j.optInt("status", 0) != 1) return null;
                    String link = firstUrl(j.optJSONArray("mp3Url"));
                    if (!isHttp(link)) link = j.optString("url", "").trim();
                    if (!isHttp(link)) return null;
                    return ok(link, "内置源 · 酷狗", "", "");
                }));
                jobs.add(new Job("内置源·酷狗(HYW)", () -> {
                    String u = "http://103.79.184.97/api/music/url?source=kg&songId=" + enc(kgHash)
                            + "&quality=flac&key=" + HYW_KEY;
                    JSONObject j = parseJson(http("GET", u, null, headers("", ""), 5500));
                    if (j == null || j.optInt("code", 0) != 200) return null;
                    JSONObject d = j.optJSONObject("data");
                    String link = d == null ? "" : d.optString("url", "").trim();
                    if (!isHttp(link)) return null;
                    return ok(link, "内置源 · 酷狗", "", "");
                }));
            } else if ("tx".equals(platform)) {
                // 先并发跑可用的直链源；HYW 只作为兜底串行尝试。
                // 它返回较慢且是 decrypt 跳转链接，若与直链聚合并发竞速
                // 会在约 0.4s 抢先胜出，导致浏览器拿到 502/无扩展名地址。
                jobs.add(new Job("内置源·QQ(直链聚合)", () -> {
                    String u = "http://music.xn--q35am7h.site/?api=get_song_with_source&id=" + enc(rid)
                            + "&source=" + enc("QQ音乐");
                    JSONObject j = parseJson(http("GET", u, null, headers("", ""), 5000));
                    JSONArray arr = j == null ? null : j.optJSONArray("data");
                    if (arr == null) return null;
                    // 优先返回浏览器/老 WebView 能直接解码的容器（m4a/mp3/aac）。
                    // QQ 直链聚合把 FLAC 排第一，但上游对 FLAC 回的是错误的
                    // Content-Type（audio/x-ogg），Chrome/WebView 会按 Ogg 解 FLAC 失败，
                    // 报 "no supported source was found"。FLAC 只作为兼容格式兜底。
                    String lossless = "";
                    String compatible = "";
                    String fallback = "";
                    for (int i = 0; i < arr.length(); i++) {
                        JSONObject d = arr.optJSONObject(i);
                        if (d == null) continue;
                        String link = d.optString("url", "").trim();
                        if (!isHttp(link)) continue;
                        String type = d.optString("type", "").trim().toLowerCase(Locale.ROOT);
                        if (fallback.isEmpty()) fallback = link;
                        if ("flac".equals(type) || "ape".equals(type) || "wav".equals(type)) {
                            if (lossless.isEmpty()) lossless = link;
                        } else if (compatible.isEmpty()) {
                            compatible = link;
                        }
                    }
                    String pick = !compatible.isEmpty() ? compatible : (!lossless.isEmpty() ? lossless : fallback);
                    return pick.isEmpty() ? null : ok(pick, "内置源 · QQ音乐", "", "");
                }));
                for (int q : new int[]{10, 6, 4}) {
                    final int quality = q;
                    jobs.add(new Job("内置源·QQ(vkeys-" + q + ")", () -> {
                        String u = "https://api.vkeys.cn/music/tencent/song/link?mid=" + enc(rid)
                                + "&quality=" + quality;
                        JSONObject j = parseJson(http("GET", u, null, headers("", ""), 4500));
                        JSONObject d = j == null ? null : j.optJSONObject("data");
                        String link = d == null ? "" : d.optString("url", "").trim();
                        if (!isHttp(link)) return null;
                        return ok(link, "内置源 · QQ音乐", "", "");
                    }));
                }
                JSONObject txResult = race(jobs, 8000L);
                if (!txResult.optBoolean("ok", false)) {
                    List<Job> hywJobs = new ArrayList<>();
                    hywJobs.add(new Job("内置源·QQ(HYW)", () -> {
                        String u = "http://103.79.184.97/api/music/url?source=tx&songId=" + enc(rid)
                                + "&quality=flac&key=" + HYW_KEY;
                        JSONObject j = parseJson(http("GET", u, null, headers("", ""), 5500));
                        JSONObject d = j == null ? null : j.optJSONObject("data");
                        String link = d == null ? "" : d.optString("url", "").trim();
                        if (!isHttp(link)) return null;
                        return ok(link, "内置源 · QQ音乐", "", "");
                    }));
                    JSONObject hyw = race(hywJobs, 6000L);
                    if (hyw.optBoolean("ok", false)) {
                        txResult = hyw;
                    } else {
                        JSONArray merged = new JSONArray();
                        JSONArray a1 = txResult.optJSONArray("attempts");
                        if (a1 != null) for (int i = 0; i < a1.length(); i++) merged.put(a1.opt(i));
                        JSONArray a2 = hyw.optJSONArray("attempts");
                        if (a2 != null) for (int i = 0; i < a2.length(); i++) merged.put(a2.opt(i));
                        txResult.put("attempts", merged);
                    }
                }
                if (txResult.optBoolean("ok", false)) {
                    txResult.put("resolvedBy", "builtin");
                    MusicLog.count("music.builtin.resolve", true);
                    MusicLog.info("music", "resolve ok platform=tx id=" + rid
                            + " source=" + txResult.optString("sourceLabel", ""));
                    return txResult;
                }
                MusicLog.count("music.builtin.resolve", false);
                return txResult;
            }
            JSONObject r = race(jobs, 8000L);
            if (r.optBoolean("ok", false)) {
                r.put("resolvedBy", "builtin");
                MusicLog.count("music.builtin.resolve", true);
                MusicLog.info("music", "resolve ok platform=" + platform + " id=" + rid
                        + " source=" + r.optString("sourceLabel", ""));
                return r;
            }
            MusicLog.count("music.builtin.resolve", false);
            return r;
        } catch (Exception e) {
            return MusicLibrary.err("builtin_failed", "内置源解析失败：" + e.getMessage());
        }
    }

    /**
     * 网易云对 VIP/版权曲目有时会给 30/45 秒试听转码（iot*.music.126.net 下的
     * jd-musicrep-ts 路径）。实测它比完整音源返回更快，若直接按先到先得播放，
     * 同一首歌会在试听片段与完整版之间来回跳。
     */
    public static boolean isPreviewUrl(String url) {
        if (url == null || url.isEmpty()) return false;
        return url.toLowerCase(Locale.ROOT).contains("jd-musicrep-ts");
    }

    /** 并发执行多个解析任务，先返回成功的完整音源获胜；试听片段只留作诊断，不参与抢答。 */
    public static JSONObject race(List<Job> jobs, long timeoutMs) throws Exception {
        JSONObject out = new JSONObject();
        if (jobs == null || jobs.isEmpty()) {
            out.put("ok", false);
            out.put("attempts", new JSONArray());
            return out;
        }
        final BlockingQueue<JSONObject> q = new LinkedBlockingQueue<>();
        int total = jobs.size();
        for (int i = 0; i < total; i++) {
            final int idx = i;
            final Job job = jobs.get(i);
            Thread t = new Thread(() -> {
                JSONObject r;
                try {
                    r = job.call.call();
                } catch (Throwable e) {
                    JSONObject err = new JSONObject();
                    try {
                        err.put("ok", false);
                        err.put("err", e.getMessage() == null ? String.valueOf(e) : e.getMessage());
                    } catch (Exception ignored) {}
                    r = err;
                }
                try {
                    JSONObject msg = new JSONObject();
                    msg.put("idx", idx);
                    msg.put("job", job.label);
                    if (r != null && r.optBoolean("ok", false)) {
                        msg.put("win", true);
                        msg.put("result", r);
                    } else {
                        msg.put("win", false);
                        msg.put("err", r == null ? "空结果" : r.optString("msg", r.optString("err", "失败")));
                    }
                    q.put(msg);
                } catch (Exception ignored) {}
            }, "music-resolve-" + i);
            t.setDaemon(true);
            t.start();
        }
        JSONArray attempts = new JSONArray();
        JSONObject previewFallback = null;
        String previewLabel = "";
        long deadline = System.currentTimeMillis() + Math.max(1000L, timeoutMs);
        int done = 0;
        try {
            while (done < total) {
                long left = deadline - System.currentTimeMillis();
                if (left <= 0) break;
                JSONObject msg = q.poll(left, TimeUnit.MILLISECONDS);
                if (msg == null) break;
                done++;
                String label = msg.optString("job", "解析任务");
                if (msg.optBoolean("win", false)) {
                    JSONObject res = msg.optJSONObject("result");
                    if (res == null) res = new JSONObject();
                    if (isPreviewUrl(res.optString("url", ""))) {
                        if (previewFallback == null) {
                            previewFallback = res;
                            previewLabel = label;
                        }
                        attempts.put(label + ": 仅返回试听片段，已跳过");
                        continue;
                    }
                    res.put("ok", true);
                    res.put("attempts", attempts);
                    return res;
                }
                attempts.put(label + ": " + msg.optString("err", "失败"));
            }
        } catch (InterruptedException ie) {
            Thread.currentThread().interrupt();
        }
        if (previewFallback != null) {
            out.put("ok", false);
            out.put("code", "preview_only");
            out.put("previewOnly", true);
            out.put("previewUrl", previewFallback.optString("url", ""));
            out.put("attempts", attempts);
            out.put("msg", (previewLabel.isEmpty() ? "解析源" : previewLabel)
                    + " 仅返回试听片段，已跳过；未找到完整音源");
            return out;
        }
        out.put("ok", false);
        out.put("attempts", attempts);
        out.put("msg", attempts.length() > 0 ? "内置源解析失败：" + attempts.join("; ") : "内置源解析超时");
        return out;
    }

    // ------------------------------------------------------------ 歌词 / 封面

    /** 播放后补全在线曲目的封面与歌词（不阻塞播放地址解析）。 */
    public static JSONObject meta(String platform, String remoteId, JSONObject extra) throws Exception {
        JSONObject out = new JSONObject();
        out.put("ok", true);
        out.put("platform", platform == null ? "" : platform);
        out.put("coverUrl", "");
        out.put("lyric", "");
        String rid = remoteId == null ? "" : remoteId.trim();
        if (rid.isEmpty()) return out;
        if (extra == null) extra = new JSONObject();
        try {
            if ("wy".equals(platform)) {
                String lyric = "";
                String cover = "";
                try {
                    String rawLyric = http("GET", "https://music.163.com/api/song/media?id=" + enc(rid),
                            null, headers("https://music.163.com/", ""), 5000);
                    JSONObject lj = parseJson(rawLyric);
                    JSONObject lrc = lj == null ? null : lj.optJSONObject("lrc");
                    if (lrc != null) lyric = lrc.optString("lyric", "");
                    if (lj != null && lyric.isEmpty()) lyric = lj.optString("lyric", "");
                    if (lyric.isEmpty()) MusicLog.warn("music", "meta wy lyric empty: " + trimText(rawLyric, 120));
                } catch (Exception e) {
                    MusicLog.warn("music", "meta wy lyric err: " + e);
                }
                try {
                    JSONObject dj = parseJson(http("GET", "https://music.163.com/api/song/detail/?ids=" + enc("[" + rid + "]"),
                            null, headers("https://music.163.com/", ""), 5000));
                    JSONArray songs = dj == null ? null : dj.optJSONArray("songs");
                    if (songs != null && songs.length() > 0) {
                        JSONObject s = songs.optJSONObject(0);
                        JSONObject al = s == null ? null : s.optJSONObject("album");
                        if (al != null) cover = al.optString("picUrl", "");
                    }
                } catch (Exception ignored) {}
                out.put("lyric", lyric);
                out.put("coverUrl", cover);
            } else if ("tx".equals(platform)) {
                String lyric = "";
                try {
                    String b = http("GET", "https://c.y.qq.com/lyric/fcgi-bin/fcg_query_lyric_new.fcg?songmid="
                            + enc(rid) + "&format=json&nobase64=1", null, headers("https://y.qq.com/", ""), 5000);
                    JSONObject lj = parseJson(b);
                    if (lj != null) lyric = lj.optString("lyric", "");
                } catch (Exception ignored) {}
                out.put("lyric", decodeEntities(lyric));
            } else if ("kg".equals(platform)) {
                String hash = extra.optString("hash", "").trim();
                if (hash.isEmpty()) hash = rid;
                String lyric = "";
                String cover = "";
                try {
                    JSONObject s = parseJson(http("GET", "https://krcs.kugou.com/search?ver=1&man=yes&client=mobi&keyword="
                            + "&duration=&hash=" + enc(hash) + "&album_audio_id=", null, headers("", ""), 5000));
                    JSONArray cands = s == null ? null : s.optJSONArray("candidates");
                    if (cands != null && cands.length() > 0) {
                        JSONObject c = cands.optJSONObject(0);
                        String id = c == null ? "" : c.optString("id", "");
                        String key = c == null ? "" : c.optString("accesskey", "");
                        if (!id.isEmpty() && !key.isEmpty()) {
                            JSONObject d = parseJson(http("GET", "https://lyrics.kugou.com/download?ver=1&client=pc&id="
                                    + enc(id) + "&accesskey=" + enc(key) + "&fmt=lrc&charset=utf8",
                                    null, headers("", ""), 5000));
                            String content = d == null ? "" : d.optString("content", "");
                            if (!content.isEmpty()) lyric = new String(Base64.getDecoder().decode(content), StandardCharsets.UTF_8);
                            if (lyric.isEmpty()) MusicLog.warn("music", "meta kg lyric download empty: " + (d == null ? "null" : trimText(d.toString(), 100)));
                        } else {
                            MusicLog.warn("music", "meta kg lyric candidate missing id/key");
                        }
                    } else {
                        MusicLog.warn("music", "meta kg lyric no candidates: " + (s == null ? "null" : trimText(s.toString(), 100)));
                    }
                    // 封面：酷狗候选结果带 img，顺便补上
                    if (cands != null && cands.length() > 0) {
                        JSONObject c0 = cands.optJSONObject(0);
                        if (c0 != null) {
                            String img = c0.optString("img", "");
                            if (isHttp(img)) cover = img;
                        }
                    }
                } catch (Exception e) {
                    MusicLog.warn("music", "meta kg lyric err: " + e);
                }
                out.put("lyric", lyric);
                out.put("coverUrl", cover);
            } else if ("kw".equals(platform)) {
                String kwId = rid.startsWith("MUSIC_") ? rid.substring(6) : rid;
                String lyric = "";
                String cover = "";
                try {
                    JSONObject j = parseJson(http("GET", "https://m.kuwo.cn/newh5/singles/songinfoandlrc?musicId="
                            + enc(kwId) + "&httpsStatus=1", null, headers("https://m.kuwo.cn/", ""), 5000));
                    JSONObject d = j == null ? null : j.optJSONObject("data");
                    if (d != null) {
                        JSONObject info = d.optJSONObject("songinfo");
                        if (info != null) cover = info.optString("pic", info.optString("albumpic", ""));
                        JSONArray list = d.optJSONArray("lrclist");
                        StringBuilder sb = new StringBuilder();
                        if (list != null) {
                            for (int i = 0; i < list.length(); i++) {
                                JSONObject l = list.optJSONObject(i);
                                if (l == null) continue;
                                double t = l.optDouble("time", 0);
                                int mm = (int) (t / 60);
                                double ss = t - mm * 60;
                                sb.append(String.format(Locale.ROOT, "[%02d:%05.2f]", mm, ss))
                                        .append(l.optString("lineLyric", "")).append('\n');
                            }
                        }
                        lyric = sb.toString();
                    }
                } catch (Exception ignored) {}
                out.put("lyric", lyric);
                out.put("coverUrl", cover);
            }
        } catch (Exception ignored) {}
        return out;
    }

    // ------------------------------------------------------------ 基础工具

    private static JSONObject ok(String url, String label, String cover, String lyric) throws Exception {
        JSONObject r = new JSONObject();
        r.put("ok", true);
        r.put("url", url);
        r.put("format", extOfUrl(url));
        r.put("sourceLabel", label);
        r.put("coverUrl", cover == null ? "" : cover);
        r.put("lyric", lyric == null ? "" : lyric);
        return r;
    }

    private static String firstUrl(JSONArray arr) {
        if (arr == null) return "";
        for (int i = 0; i < arr.length(); i++) {
            String u = arr.optString(i, "").trim();
            if (isHttp(u)) return u;
        }
        return "";
    }

    private static boolean isHttp(String u) {
        return u != null && (u.startsWith("http://") || u.startsWith("https://"));
    }

    private static String extOfUrl(String url) {
        try {
            String path = new URL(url).getPath().toLowerCase(Locale.ROOT);
            if (path.endsWith(".flac")) return "flac";
            if (path.endsWith(".mp3")) return "mp3";
            if (path.endsWith(".m4a")) return "m4a";
            if (path.endsWith(".ogg")) return "ogg";
            if (path.endsWith(".wav")) return "wav";
            if (path.endsWith(".ape")) return "ape";
        } catch (Exception ignored) {}
        return "";
    }

    private static String trimText(String s, int n) {
        if (s == null) return "";
        String r = s.replace('\r', ' ').replace('\n', ' ').trim();
        return r.length() > n ? r.substring(0, n) + "…" : r;
    }

    private static String decodeEntities(String s) {
        if (s == null) return "";
        return s.replace("&apos;", "'").replace("&quot;", "\"")
                .replace("&amp;", "&").replace("&lt;", "<").replace("&gt;", ">")
                .replace("&#64;", "@").replace("&#58;", ":").replace("&#39;", "'");
    }

    private static String enc(String s) throws Exception {
        return URLEncoder.encode(s == null ? "" : s, "UTF-8");
    }

    private static Map<String, String> headers(String referer, String contentType) {
        Map<String, String> h = new HashMap<>();
        h.put("User-Agent", UA);
        h.put("Accept", "*/*");
        if (referer != null && !referer.isEmpty()) h.put("Referer", referer);
        if (contentType != null && !contentType.isEmpty()) h.put("Content-Type", contentType);
        return h;
    }

    private static String http(String method, String url, String body, Map<String, String> headers, int timeoutMs) throws Exception {
        HttpURLConnection c = (HttpURLConnection) Outbound.open(new URL(url));
        try {
            c.setConnectTimeout(Math.min(4000, timeoutMs));
            c.setReadTimeout(timeoutMs);
            c.setRequestMethod(method);
            c.setInstanceFollowRedirects(true);
            if (headers != null) {
                for (Map.Entry<String, String> e : headers.entrySet()) c.setRequestProperty(e.getKey(), e.getValue());
            }
            if ("POST".equalsIgnoreCase(method)) {
                c.setDoOutput(true);
                byte[] data = (body == null ? "" : body).getBytes(StandardCharsets.UTF_8);
                try (OutputStream os = c.getOutputStream()) {
                    os.write(data);
                }
            }
            int code = c.getResponseCode();
            InputStream in = code >= 400 ? c.getErrorStream() : c.getInputStream();
            if (in == null) return "";
            ByteArrayOutputStream bo = new ByteArrayOutputStream();
            byte[] buf = new byte[8192];
            int n;
            while ((n = in.read(buf)) > 0) bo.write(buf, 0, n);
            in.close();
            return new String(bo.toByteArray(), StandardCharsets.UTF_8);
        } finally {
            c.disconnect();
        }
    }

    private static JSONObject parseJson(String s) {
        if (s == null) return null;
        try {
            int i = s.indexOf('{');
            if (i < 0) return null;
            return new JSONObject(s.substring(i));
        } catch (Exception e) {
            return null;
        }
    }

    private static String md5(String s) throws Exception {
        MessageDigest md = MessageDigest.getInstance("MD5");
        StringBuilder sb = new StringBuilder();
        for (byte b : md.digest(s.getBytes(StandardCharsets.UTF_8))) sb.append(String.format("%02x", b & 0xff));
        return sb.toString();
    }
}

