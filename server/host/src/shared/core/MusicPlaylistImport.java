package core;

import org.json.JSONArray;
import org.json.JSONObject;

import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * 从 QQ 音乐 / 网易云音乐公开歌单链接，或已绑定账号的用户歌单，导入为 Meow 歌单。
 *
 * <p>协议参考开源实现（lx-music-desktop 的 tx/wy songList 适配器）：
 * 网易云走 playlist/detail（我喜欢的音乐等特殊歌单缺 tracks 时按 trackIds 补 song/detail）；
 * QQ 音乐走 musicu.fcg 的 {@code music.srfDissInfo.aiDissInfo.uniform_get_Dissinfo}，
 * 登录账号时带上本机保存的 Cookie（用于读取私密/个人歌单）。
 */
public final class MusicPlaylistImport {

    private static final int MAX_TRACKS_PUBLIC = 1000;
    private static final int MAX_TRACKS_USER = 1000;
    private static final Pattern URL_RE = Pattern.compile("https?://[^\\s<>\"']+");
    private static final String UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0.0.0";

    private MusicPlaylistImport() {
    }

    public static JSONObject fetch(String input, String platformHint) throws Exception {
        String raw = input == null ? "" : input.trim();
        if (raw.isEmpty()) return MusicLibrary.err("empty", "请粘贴 QQ 音乐或网易云歌单链接");
        String hint = normalizePlatform(platformHint);
        String platform = hint;
        String id = "";
        String sourceUrl = "";

        // 支持 "wy:123456" / "tx:123456" 简写；也支持直接给纯数字 ID（配合平台提示或自动猜测）。
        Matcher scheme = Pattern.compile("^(wy|netease|tx|qq)\\s*[:：]\\s*([A-Za-z0-9_-]+)$", Pattern.CASE_INSENSITIVE).matcher(raw);
        if (scheme.matches()) {
            if (platform.isEmpty()) platform = normalizePlatform(scheme.group(1));
            id = scheme.group(2);
        } else if (raw.matches("^[A-Za-z0-9_-]{1,40}$")) {
            id = raw;
        } else {
            String url = extractUrl(raw);
            if (url == null) return MusicLibrary.err("bad_link", "没有识别到歌单链接，请粘贴 QQ 音乐或网易云的歌单分享链接");
            if (platform.isEmpty()) platform = detectPlatform(url);
            id = extractId(platform, url);
            if (platform.isEmpty() || id.isEmpty()) {
                String finalUrl = followRedirect(url);
                if (finalUrl != null && !finalUrl.equals(url)) {
                    url = finalUrl;
                    if (platform.isEmpty()) platform = detectPlatform(url);
                    id = extractId(platform, url);
                }
            }
            sourceUrl = url;
        }

        if (platform.isEmpty() && id.matches("^\\d{5,}$")) {
            // 纯数字且没指定平台时，先尝试网易云；失败后再试 QQ 音乐。
            JSONObject wy = tryFetch("wy", id, sourceUrl, "", MAX_TRACKS_PUBLIC);
            if (wy != null) return wy;
            JSONObject tx = tryFetch("tx", id, sourceUrl, "", MAX_TRACKS_PUBLIC);
            if (tx != null) return tx;
            return MusicLibrary.err("import_failed", "没能读取该歌单，请确认链接来自公开的 QQ 音乐或网易云歌单");
        }
        if (!"wy".equals(platform) && !"tx".equals(platform)) {
            return MusicLibrary.err("unsupported_playlist", "目前支持导入 QQ 音乐和网易云音乐的歌单链接");
        }
        if (id.isEmpty()) {
            return MusicLibrary.err("bad_link", "识别不到歌单 ID，请确认复制的是完整歌单分享链接");
        }
        JSONObject result = tryFetch(platform, id, sourceUrl, "", MAX_TRACKS_PUBLIC);
        return result == null
                ? MusicLibrary.err("import_failed", "歌单读取失败：链接可能已失效、歌单不是公开的，或平台接口暂时不可用")
                : result;
    }

    /** 已绑定账号后同步用户自己的歌单（允许读取私密歌单，单歌单最多 1000 首）。 */
    public static JSONObject fetchUser(String platform, String id, String cookie, int maxTracks) throws Exception {
        String p = normalizePlatform(platform);
        int limit = maxTracks <= 0 ? MAX_TRACKS_USER : Math.min(maxTracks, MAX_TRACKS_USER);
        if (!"wy".equals(p) && !"tx".equals(p)) return MusicLibrary.err("unsupported_playlist", "仅支持网易云音乐和 QQ 音乐");
        if (id == null || id.trim().isEmpty()) return MusicLibrary.err("bad_playlist", "缺少歌单 ID");
        String sourceUrl = "wy".equals(p)
                ? "https://music.163.com/#/playlist?id=" + id
                : "https://y.qq.com/n/ryqq/playlist/" + id;
        try {
            JSONObject r = "wy".equals(p) ? fetchWy(id, sourceUrl, cookie, limit) : fetchTx(id, sourceUrl, cookie, limit);
            if (r != null) return r;
            return MusicLibrary.err("import_failed", "歌单读取失败：歌单可能已删除，或登录状态已过期");
        } catch (Exception e) {
            MusicLog.warn("music", "user playlist " + p + ":" + id + " failed: " + trim(e.getMessage()));
            return MusicLibrary.err("import_failed", "歌单读取失败：" + trim(e.getMessage()));
        }
    }

    private static JSONObject tryFetch(String platform, String id, String sourceUrl, String cookie, int maxTracks) {
        try {
            JSONObject r = "wy".equals(platform) ? fetchWy(id, sourceUrl, cookie, maxTracks) : fetchTx(id, sourceUrl, cookie, maxTracks);
            if (r != null) return r;
        } catch (Exception e) {
            MusicLog.warn("music", "playlist import " + platform + ":" + id + " failed: " + trim(e.getMessage()));
        }
        return null;
    }

    private static JSONObject fetchWy(String id, String sourceUrl, String cookie, int maxTracks) throws Exception {
        String api = "https://music.163.com/api/v6/playlist/detail?id=" + URLEncoder.encode(id, "UTF-8") + "&n=1000&s=8";
        JSONObject root = new JSONObject(MusicOnline.httpGet(api, "https://music.163.com/", cookie, 8000));
        JSONObject pl = root.optJSONObject("playlist");
        if (pl == null) return null;
        String name = pl.optString("name", "网易云歌单 " + id);
        String cover = httpsUrl(pl.optString("coverImgUrl", ""));
        int total = pl.optInt("trackCount", 0);
        JSONArray tracks = pl.optJSONArray("tracks");
        if (tracks == null) tracks = new JSONArray();
        JSONArray items = new JSONArray();
        for (int i = 0; i < tracks.length() && items.length() < maxTracks; i++) {
            JSONObject it = normalizeWyTrack(tracks.optJSONObject(i), "");
            if (it != null) items.put(it);
        }
        // 我喜欢的音乐 / 大歌单：playlist.tracks 可能为空或不全，用 playlist.trackIds 补齐。
        JSONArray trackIds = pl.optJSONArray("trackIds");
        if (trackIds != null && items.length() < maxTracks && (tracks.length() == 0 || tracks.length() < trackIds.length())) {
            java.util.HashSet<String> have = new java.util.HashSet<String>();
            for (int i = 0; i < items.length(); i++) have.add(items.optJSONObject(i).optString("remoteId", ""));
            for (int offset = 0; offset < trackIds.length() && items.length() < maxTracks; offset += 200) {
                StringBuilder sb = new StringBuilder();
                int n = 0;
                for (int i = offset; i < trackIds.length() && n < 200 && items.length() + n < maxTracks; i++) {
                    JSONObject tid = trackIds.optJSONObject(i);
                    if (tid == null) continue;
                    long sid = tid.optLong("id", 0);
                    if (sid == 0 || have.contains(String.valueOf(sid))) continue;
                    if (sb.length() > 0) sb.append(",");
                    sb.append(sid);
                    n++;
                }
                if (sb.length() == 0) continue;
                try {
                    String detailUrl = "https://music.163.com/api/song/detail?ids="
                            + URLEncoder.encode("[" + sb + "]", "UTF-8");
                    JSONObject dr = new JSONObject(MusicOnline.httpGet(detailUrl, "https://music.163.com/", cookie, 8000));
                    JSONArray songs = dr.optJSONArray("songs");
                    if (songs == null) continue;
                    for (int i = 0; i < songs.length() && items.length() < maxTracks; i++) {
                        JSONObject it = normalizeWyTrack(songs.optJSONObject(i), "");
                        if (it != null && !have.contains(it.optString("remoteId", ""))) {
                            have.add(it.optString("remoteId", ""));
                            items.put(it);
                        }
                    }
                } catch (Exception e) {
                    MusicLog.warn("music", "wy track detail chunk failed: " + trim(e.getMessage()));
                }
            }
        }
        if (items.length() == 0 && tracks.length() == 0 && (trackIds == null || trackIds.length() == 0)) return null;
        return result("wy", id, name, cover, total, items, sourceUrl, maxTracks);
    }

    private static JSONObject normalizeWyTrack(JSONObject t, String fallbackCover) throws Exception {
        if (t == null) return null;
        String rid = String.valueOf(t.optLong("id", 0));
        if ("0".equals(rid)) return null;
        String title = t.optString("name", "未知歌曲");
        JSONArray ar = new JSONArray();
        JSONArray ars = t.optJSONArray("ar");
        if (ars == null) ars = t.optJSONArray("artists");
        if (ars != null) {
            for (int j = 0; j < ars.length(); j++) {
                JSONObject a = ars.optJSONObject(j);
                if (a != null && !a.optString("name", "").isEmpty()) ar.put(a.optString("name", ""));
            }
        }
        JSONObject al = t.optJSONObject("al");
        if (al == null) al = t.optJSONObject("album");
        String album = al == null ? "" : al.optString("name", "");
        String pic = al == null ? "" : httpsUrl(al.optString("picUrl", ""));
        if (pic.isEmpty()) pic = fallbackCover;
        long dur = t.optLong("dt", t.optLong("duration", 0));
        JSONObject extra = new JSONObject();
        if (al != null && al.has("id")) extra.put("albumId", al.optLong("id", 0));
        JSONObject item = MusicOnline.makeItem("wy", rid, title, ar, album, pic, dur, "", true,
                "网易云音乐", extra, "audio");
        item.put("online", true);
        return item;
    }

    private static JSONObject fetchTx(String id, String sourceUrl, String cookie, int maxTracks) throws Exception {
        JSONObject comm = new JSONObject();
        comm.put("cv", 4747474);
        comm.put("ct", 24);
        comm.put("format", "json");
        comm.put("inCharset", "utf-8");
        comm.put("outCharset", "utf-8");
        comm.put("platform", "yqq.json");
        comm.put("needNewCode", 1);
        comm.put("uin", 0);
        JSONObject param = new JSONObject();
        param.put("disstid", Long.parseLong(id.replaceAll("[^0-9]", "")));
        param.put("userinfo", 1);
        param.put("tag", 1);
        param.put("orderlist", 1);
        param.put("song_begin", 0);
        param.put("song_num", Math.max(1000, maxTracks));
        param.put("onlysonglist", 0);
        param.put("enc_host_uin", "");
        JSONObject req = new JSONObject();
        req.put("module", "music.srfDissInfo.aiDissInfo");
        req.put("method", "uniform_get_Dissinfo");
        req.put("param", param);
        JSONObject body = new JSONObject();
        body.put("comm", comm);
        body.put("req_1", req);

        String text = MusicOnline.httpPostJson("https://u.y.qq.com/cgi-bin/musicu.fcg",
                "https://y.qq.com/", "https://y.qq.com", body.toString(), cookie, 8000);
        JSONObject root = new JSONObject(text);
        JSONObject r1 = root.optJSONObject("req_1");
        if (root.optInt("code", -1) != 0 || r1 == null || r1.optInt("code", -1) != 0) return null;
        JSONObject data = r1.optJSONObject("data");
        if (data == null) return null;
        JSONObject dir = data.optJSONObject("dirinfo");
        String name = dir == null ? "QQ 音乐歌单 " + id : dir.optString("title", "QQ 音乐歌单 " + id);
        String cover = dir == null ? "" : httpsUrl(dir.optString("picurl", ""));
        int total = data.optInt("total_song_num", 0);
        JSONArray songs = data.optJSONArray("songlist");
        if (songs == null) songs = new JSONArray();
        JSONArray items = new JSONArray();
        for (int i = 0; i < songs.length() && items.length() < maxTracks; i++) {
            JSONObject s = songs.optJSONObject(i);
            if (s == null) continue;
            String mid = s.optString("mid", "");
            if (mid.isEmpty()) continue;
            String title = s.optString("title", s.optString("name", "未知歌曲"));
            JSONArray ar = new JSONArray();
            JSONArray singers = s.optJSONArray("singer");
            String singerMid = "";
            if (singers != null) {
                for (int j = 0; j < singers.length(); j++) {
                    JSONObject a = singers.optJSONObject(j);
                    if (a != null && !a.optString("name", "").isEmpty()) {
                        ar.put(a.optString("name", ""));
                        if (j == 0) singerMid = a.optString("mid", "");
                    }
                }
            }
            JSONObject album = s.optJSONObject("album");
            String albumName = album == null ? "" : album.optString("name", "");
            String albumMid = album == null ? "" : album.optString("mid", "");
            String pic = "";
            if (albumName != null && !albumName.isEmpty() && !"空".equals(albumName) && !albumMid.isEmpty()) {
                pic = "https://y.gtimg.cn/music/photo_new/T002R500x500M000" + albumMid + ".jpg";
            } else if (!singerMid.isEmpty()) {
                pic = "https://y.gtimg.cn/music/photo_new/T001R500x500M000" + singerMid + ".jpg";
            }
            long dur = s.optLong("interval", 0) * 1000L;
            JSONObject file = s.optJSONObject("file");
            String mediaMid = file == null ? mid : file.optString("media_mid", mid);
            if (mediaMid == null || mediaMid.isEmpty()) mediaMid = mid;
            JSONObject extra = new JSONObject();
            extra.put("strMediaMid", mediaMid);
            extra.put("mediaMid", mediaMid);
            if (!albumMid.isEmpty()) extra.put("albumMid", albumMid);
            if (s.has("id")) extra.put("songId", s.optLong("id", 0));
            JSONObject item = MusicOnline.makeItem("tx", mid, title, ar, albumName, pic, dur, "", true,
                    "QQ 音乐", extra, "audio");
            item.put("online", true);
            items.put(item);
        }
        if (items.length() == 0 && songs.length() == 0) return null;
        return result("tx", id, name, cover, total, items, sourceUrl, maxTracks);
    }

    private static JSONObject result(String platform, String id, String name, String cover, int total,
                                     JSONArray items, String sourceUrl, int maxTracks) throws Exception {
        JSONObject out = new JSONObject();
        out.put("ok", true);
        out.put("platform", platform);
        out.put("externalId", id);
        out.put("name", name == null || name.trim().isEmpty() ? "导入的歌单" : name.trim());
        out.put("coverUrl", cover == null ? "" : cover);
        out.put("total", Math.max(total, items.length()));
        out.put("items", items);
        // 只有真的撞到单歌单上限才算截取；个别无效/占位曲目被跳过不算。
        out.put("truncated", items.length() >= maxTracks && total > items.length());
        if (sourceUrl != null && !sourceUrl.isEmpty()) out.put("sourceUrl", sourceUrl);
        return out;
    }

    private static String normalizePlatform(String s) {
        if (s == null) return "";
        String p = s.trim().toLowerCase();
        if ("wy".equals(p) || "netease".equals(p) || "163".equals(p)) return "wy";
        if ("tx".equals(p) || "qq".equals(p) || "qqmusic".equals(p)) return "tx";
        return "";
    }

    private static String extractUrl(String raw) {
        Matcher m = URL_RE.matcher(raw);
        if (!m.find()) return null;
        String u = m.group();
        while (u.length() > 8 && ".,);，。！!?？\"'".indexOf(u.charAt(u.length() - 1)) >= 0) {
            u = u.substring(0, u.length() - 1);
        }
        return u;
    }

    private static String detectPlatform(String url) {
        String u = url == null ? "" : url.toLowerCase();
        if (u.contains("music.163.com") || u.contains("163cn.tv") || u.contains("y.music.163.com")) return "wy";
        if (u.contains("y.qq.com") || u.contains("i.y.qq.com") || u.contains("qq.com")) return "tx";
        return "";
    }

    private static String extractId(String platform, String url) {
        if (url == null) return "";
        String u = url;
        if ("wy".equals(platform)) {
            Matcher a = Pattern.compile("[?&#]id=(\\d+)").matcher(u);
            if (a.find()) return a.group(1);
            Matcher b = Pattern.compile("/playlist/(\\d+)").matcher(u);
            if (b.find()) return b.group(1);
            return u.matches("^\\d+$") ? u : "";
        }
        if ("tx".equals(platform)) {
            Matcher a = Pattern.compile("/playlist/(\\d+)").matcher(u);
            if (a.find()) return a.group(1);
            Matcher b = Pattern.compile("[?&#](?:id|disstid|playlistId)=(\\d+)").matcher(u);
            if (b.find()) return b.group(1);
            return u.matches("^\\d+$") ? u : "";
        }
        if (u.matches("^\\d+$")) return u;
        Matcher a = Pattern.compile("[?&#]id=(\\d+)").matcher(u);
        if (a.find()) return a.group(1);
        Matcher b = Pattern.compile("/playlist/(\\d+)").matcher(u);
        if (b.find()) return b.group(1);
        return "";
    }

    /** 短链（163cn.tv、url.cn、QQ 分享短链等）最多跟随 4 次跳转，拿到真正的歌单地址。 */
    private static String followRedirect(String url) {
        String cur = url;
        for (int i = 0; i < 4; i++) {
            HttpURLConnection c = null;
            try {
                c = (HttpURLConnection) Outbound.open(new URL(cur));
                c.setInstanceFollowRedirects(false);
                c.setConnectTimeout(4000);
                c.setReadTimeout(4500);
                c.setRequestProperty("User-Agent", UA);
                int code = c.getResponseCode();
                String loc = c.getHeaderField("Location");
                if (code >= 300 && code < 400 && loc != null && !loc.isEmpty()) {
                    if (loc.startsWith("/")) {
                        URL base = new URL(cur);
                        loc = base.getProtocol() + "://" + base.getHost() + loc;
                    }
                    cur = loc;
                    continue;
                }
                return cur;
            } catch (Exception e) {
                return cur;
            } finally {
                if (c != null) c.disconnect();
            }
        }
        return cur;
    }

    private static String httpsUrl(String u) {
        if (u == null) return "";
        String s = u.trim();
        if (s.startsWith("http://")) return "https://" + s.substring(7);
        return s;
    }

    private static String trim(String s) {
        if (s == null) return "";
        return s.length() > 120 ? s.substring(0, 120) + "…" : s;
    }
}
