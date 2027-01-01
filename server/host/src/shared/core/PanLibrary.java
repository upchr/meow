package core;

import okhttp3.MediaType;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.RequestBody;
import okhttp3.Response;
import okhttp3.ResponseBody;
import org.json.JSONArray;
import org.json.JSONObject;

import javax.crypto.Mac;
import java.io.IOException;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Base64;
import java.util.Collections;
import java.util.Date;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Random;
import java.util.TimeZone;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.TimeUnit;
import java.util.zip.CRC32;

/**
 * 网盘片库：应用后端直接对接各家网盘，不经过 OpenList/AList 中转。
 *
 * <p>对外只暴露与 WebDAV/SMB/Alist 相同的目录形状（dirs/files + 相对路径），
 * 播放仍由 {@code /api/library/stream} 代理并透传 Range；各家的登录、目录 ID、
 * 直链签名和刷新逻辑都封装在下面各自的 Driver 里。
 *
 * <p>这是共享 Java 后端代码，PC / fnOS / TV 本机网关 / iOS 端内后端共用；
 * 不依赖 FUSE 或系统挂载。凭据统一由 {@link PanAccounts} 从设置页「网盘登录」
 * 的全局账号中心读取，{@code library.json} 只保存 provider/根目录等片库配置。
 *
 * <p>各家协议的上游对照（OpenList 仓库路径、固定 commit、关键符号与验证级别）见
 * {@code site/docs/dev/library-cache.md} 的「网盘驱动上游对照」；无账号回归跑
 * {@code server/host/test-fixtures/PanDriversSelfTest.java}。上游接口变动时先按表里
 * 的上游符号核对端点/字段/请求头，再改对应 Driver。
 */
public final class PanLibrary {

    private PanLibrary() {
    }

    private static final MediaType JSON_TYPE = MediaType.parse("application/json; charset=utf-8");
    private static final MediaType FORM_TYPE = MediaType.parse("application/x-www-form-urlencoded");

    private static final OkHttpClient CLIENT = new OkHttpClient.Builder()
            .followRedirects(true)
            .followSslRedirects(true)
            .connectTimeout(12, TimeUnit.SECONDS)
            .readTimeout(35, TimeUnit.SECONDS)
            .build();

    private static final OkHttpClient NO_REDIRECT = new OkHttpClient.Builder()
            .followRedirects(false)
            .followSslRedirects(false)
            .connectTimeout(12, TimeUnit.SECONDS)
            .readTimeout(20, TimeUnit.SECONDS)
            .build();

    private static final String BROWSER_UA =
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
                    + "(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

    /** 仅进程内保存刷新后的 token；原始 refreshToken 仍在 library.json 中。 */
    private static final ConcurrentHashMap<String, String[]> TOKENS = new ConcurrentHashMap<>();
    private static final ConcurrentHashMap<String, String> AUX = new ConcurrentHashMap<>();
    /**
     * 路径 → 播放直链短缓存。
     *
     * <p>播放器起播/拖动会连续发多个 Range；每个 Range 都从路径逐级列目录找文件 id
     * （网盘一次 list 往往几百毫秒），会把首播和 seek 拖到秒级。驱动层已有文件 id
     * 级缓存，但拿到 id 之前仍要跑完整路径解析；这里把解析+取链结果一起缓存几十秒。
     */
    private static final ConcurrentHashMap<String, PathLink> PATH_LINKS = new ConcurrentHashMap<>();
    /** 同一路径的并发取链（详情预取 + 播放器首个 Range 同时到达）合并成一次上游请求。 */
    private static final ConcurrentHashMap<String, CompletableFuture<Link>> PATH_INFLIGHT = new ConcurrentHashMap<>();
    private static final long PATH_LINK_TTL_MS = 300_000L;

    private static final class PathLink {
        final Link link;
        final long at;

        PathLink(Link link, long at) {
            this.link = link;
            this.at = at;
        }
    }

    public static final String[] PROVIDERS = {
            "baidu", "quark", "uc", "aliyun", "pan115", "pan123",
            "tianyi", "mobile139", "thunder", "guangya"
    };

    public static boolean isProvider(String id) {
        if (id == null) return false;
        for (String p : PROVIDERS) if (p.equals(id)) return true;
        return false;
    }

    public static String providerName(String id) {
        switch (id == null ? "" : id) {
            case "baidu": return "百度网盘";
            case "quark": return "夸克网盘";
            case "uc": return "UC 网盘";
            case "aliyun": return "阿里云盘";
            case "pan115": return "115 网盘";
            case "pan123": return "123 云盘";
            case "tianyi": return "天翼云盘";
            case "mobile139": return "中国移动云盘";
            case "thunder": return "迅雷云盘";
            case "guangya": return "光鸭云盘";
            default: return id == null ? "网盘" : id;
        }
    }

    // ------------------------------------------------------------ 对外入口

    public static JSONObject browse(JSONObject lib, String rel) throws Exception {
        String r = rel == null ? "" : rel;
        return withAuth(lib, resolved -> driverFor(resolved).browse(resolved, r));
    }

    /** 片库对外入口的统一鉴权包装：401/登录失效时刷新 Token 重试一次，仍失败则持久标记失效。 */
    private interface AuthedOp<T> {
        T run(JSONObject resolved) throws Exception;
    }

    private static <T> T withAuth(JSONObject lib, AuthedOp<T> op) throws Exception {
        JSONObject resolved = PanAccounts.apply(lib);
        String provider = resolved.optString("provider", "");
        try {
            return op.run(resolved);
        } catch (Exception first) {
            if (!PanAccounts.isAuthError(first)) throw first;
            String raw = PanAccounts.rawCredential(provider);
            if (!PanAccounts.canRefresh(provider, raw)) {
                PanAccounts.markInvalid(provider, PanAccounts.shortMessage(first));
                throw new IOException("登录已失效，请到「设置 → 网盘登录」重新登录"
                        + PanLibrary.providerName(provider) + "：" + PanAccounts.shortMessage(first), first);
            }
            try {
                PanAccounts.refreshAndStore(provider);
            } catch (Exception refreshErr) {
                PanAccounts.markInvalid(provider, PanAccounts.shortMessage(refreshErr));
                throw new IOException("登录已失效，自动刷新 Token 失败，请到「设置 → 网盘登录」重新登录"
                        + PanLibrary.providerName(provider) + "：" + PanAccounts.shortMessage(refreshErr), first);
            }
            JSONObject fresh = PanAccounts.apply(lib);
            try {
                T result = op.run(fresh);
                PanAccounts.clearInvalidIfNeeded(provider);
                return result;
            } catch (Exception again) {
                if (PanAccounts.isAuthError(again)) {
                    PanAccounts.markInvalid(provider, PanAccounts.shortMessage(again));
                    throw new IOException("登录已失效，请到「设置 → 网盘登录」重新登录"
                            + PanLibrary.providerName(provider) + "：" + PanAccounts.shortMessage(again), again);
                }
                throw again;
            }
        }
    }

    private static String pathLinkKey(JSONObject resolved, String r) {
        /*
         * 缓存 key 带上解析后的完整配置指纹（含凭据/root）：同一路径换账号、换库根
         * 或退出重登后不会误用旧签名链接。
         */
        return resolved.optString("id", "") + "|" + resolved.optString("provider", "")
                + "|" + resolved.optString("root", "") + "|"
                + Integer.toHexString(resolved.toString().hashCode()) + "|" + r;
    }

    public static Link link(JSONObject lib, String rel) throws Exception {
        String r = rel == null ? "" : rel;
        return withAuth(lib, resolved -> linkResolved(resolved, r));
    }

    private static Link linkResolved(JSONObject resolved, String r) throws Exception {
        String key = pathLinkKey(resolved, r);
        PathLink hit = PATH_LINKS.get(key);
        if (hit != null && System.currentTimeMillis() - hit.at < PATH_LINK_TTL_MS) return hit.link;
        CompletableFuture<Link> mine = new CompletableFuture<>();
        CompletableFuture<Link> running = PATH_INFLIGHT.putIfAbsent(key, mine);
        if (running != null) {
            try {
                return running.get();
            } catch (ExecutionException e) {
                Throwable cause = e.getCause();
                if (cause instanceof Exception) throw (Exception) cause;
                throw new IOException("取播放地址失败：" + cause);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
                throw new IOException("取播放地址被中断");
            }
        }
        try {
            Link link = driverFor(resolved).link(resolved, r);
            if (PATH_LINKS.size() > 128) PATH_LINKS.clear();
            PATH_LINKS.put(key, new PathLink(link, System.currentTimeMillis()));
            mine.complete(link);
            return link;
        } catch (Throwable t) {
            mine.completeExceptionally(t);
            if (t instanceof Exception) throw (Exception) t;
            throw new IOException("取播放地址失败：" + t);
        } finally {
            PATH_INFLIGHT.remove(key, mine);
        }
    }

    /** 上游拒绝旧签名链接时丢掉缓存，让下一次 link() 重新向网盘要地址。 */
    public static void forgetLink(JSONObject lib, String rel) {
        try {
            JSONObject resolved = PanAccounts.apply(lib);
            PATH_LINKS.remove(pathLinkKey(resolved, rel == null ? "" : rel));
        } catch (Exception ignored) {
        }
    }

    public static JSONObject test(JSONObject lib) throws Exception {
        JSONObject listed = browse(lib, "");
        JSONArray dirs = listed.optJSONArray("dirs");
        JSONArray files = listed.optJSONArray("files");
        JSONObject out = new JSONObject();
        out.put("ok", true);
        out.put("entries", (dirs == null ? 0 : dirs.length()) + (files == null ? 0 : files.length()));
        JSONArray brief = new JSONArray();
        if (dirs != null) {
            for (int i = 0; i < dirs.length(); i++) {
                JSONObject d = dirs.optJSONObject(i);
                if (d != null) brief.put(new JSONObject()
                        .put("name", d.optString("name", ""))
                        .put("path", d.optString("path", "")));
            }
        }
        out.put("dirs", brief);
        return out;
    }

    public static final class Link {
        public String url = "";
        public long size = 0L;
        public final Map<String, String> headers = new LinkedHashMap<>();
    }

    private static Driver driverFor(JSONObject lib) {
        String p = trim(lib == null ? "" : lib.optString("provider", "")).toLowerCase(Locale.ROOT);
        switch (p) {
            case "baidu": return new BaiduDriver();
            case "quark": return lib != null && lib.optBoolean("quarkOpen", false)
                    ? new QuarkOpenDriver() : new QuarkDriver(false);
            case "uc": return new QuarkDriver(true);
            case "aliyun": return new AliyunDriver();
            case "pan115": return new Pan115Driver();
            case "pan123": return new Pan123Driver();
            case "tianyi": return new TianyiDriver();
            case "mobile139": return new Mobile139Driver();
            case "thunder": return new ThunderDriver();
            case "guangya": return new GuangyaDriver();
            default:
                throw new IllegalArgumentException("不支持的网盘：" + (p.isEmpty() ? "未选择" : p));
        }
    }

    // ------------------------------------------------------------ 通用模型

    private static final class Node {
        String id = "";
        String name = "";
        boolean dir;
        long size;
        String mtime = "";
        String pickCode = "";
        String etag = "";
        String s3KeyFlag = "";
        int fileType = 0;
    }

    private static abstract class Driver {
        abstract String defaultRoot();

        abstract List<Node> list(JSONObject lib, String folderId) throws Exception;

        abstract Link link(JSONObject lib, String folderId, Node file) throws Exception;

        String rootId(JSONObject lib) {
            String r = trim(lib.optString("root", ""));
            return r.isEmpty() ? defaultRoot() : r;
        }

        String childFolderId(String parentId, Node dir) {
            return dir.id;
        }

        /** 该源当前登录态的播放地址是否是 HLS m3u8（阿里网页 token 的 quick_video 是）。 */
        boolean webHls(JSONObject lib) throws Exception {
            return false;
        }

        JSONObject browse(JSONObject lib, String rel) throws Exception {
            String r = cleanRel(rel);
            String folder = resolveFolder(lib, r);
            List<Node> items = list(lib, folder);
            boolean hls = false;
            try { hls = webHls(lib); } catch (Exception ignored) { }
            JSONArray dirs = new JSONArray();
            JSONArray files = new JSONArray();
            for (Node n : items) {
                if (n == null || n.name == null || n.name.isEmpty()) continue;
                JSONObject o = new JSONObject();
                o.put("name", n.name);
                o.put("path", joinRel(r, n.name));
                o.put("dir", n.dir);
                if (!n.dir) {
                    o.put("size", Math.max(0, n.size));
                    o.put("type", mimeOf(n.name));
                    if (hls) o.put("hls", true);
                }
                if (n.mtime != null && !n.mtime.isEmpty()) o.put("mtime", n.mtime);
                if (n.dir) dirs.put(o);
                else files.put(o);
            }
            return new JSONObject().put("ok", true).put("dirs", dirs).put("files", files);
        }

        String resolveFolder(JSONObject lib, String rel) throws Exception {
            String cur = rootId(lib);
            String r = cleanRel(rel);
            if (r.isEmpty()) return cur;
            for (String seg : r.split("/")) {
                if (seg.isEmpty()) continue;
                Node hit = null;
                for (Node n : list(lib, cur)) {
                    if (n != null && n.dir && seg.equals(n.name)) {
                        hit = n;
                        break;
                    }
                }
                if (hit == null) throw new IOException("目录不存在：" + seg);
                cur = childFolderId(cur, hit);
            }
            return cur;
        }

        Link link(JSONObject lib, String rel) throws Exception {
            String r = cleanRel(rel);
            if (r.isEmpty()) throw new IllegalArgumentException("path required");
            int at = r.lastIndexOf('/');
            String parentRel = at < 0 ? "" : r.substring(0, at);
            String name = at < 0 ? r : r.substring(at + 1);
            String parent = resolveFolder(lib, parentRel);
            for (Node n : list(lib, parent)) {
                if (n != null && !n.dir && name.equals(n.name)) return link(lib, parent, n);
            }
            throw new IOException("文件不存在：" + r);
        }
    }

    // ------------------------------------------------------------ 百度网盘

    /**
     * 上游参考：OpenListTeam/OpenList @ 8694677b drivers/baidu_netdisk（List / Link / linkOfficial）。
     * 我们另外保留 Cookie 网页版链路（/api/loginStatus、/api/list、/api/filemetas），与上游 token 版不同，改动先跑 PanDriversSelfTest。
     */
    private static final class BaiduDriver extends Driver {
        String defaultRoot() { return "/"; }

        String folderChild(String parent, String name) {
            if ("/".equals(parent) || parent.isEmpty()) return "/" + name;
            return parent.endsWith("/") ? parent + name : parent + "/" + name;
        }

        String childFolderId(String parentId, Node dir) {
            return folderChild(parentId, dir.name);
        }

        String access(JSONObject lib) throws Exception {
            String a = trim(lib.optString("accessToken", ""));
            if (!a.isEmpty()) return a;
            throw new IllegalArgumentException("百度网盘 Token 登录缺少 accessToken，请重新登录");
        }

        private String cookie(JSONObject lib) {
            return trim(lib.optString("cookie", ""));
        }

        private Map<String, String> webHeaders(JSONObject lib) {
            Map<String, String> h = new LinkedHashMap<>();
            h.put("Cookie", cookie(lib));
            h.put("User-Agent", BROWSER_UA);
            h.put("Referer", "https://pan.baidu.com/disk/home");
            h.put("Accept", "application/json, text/plain, */*");
            return h;
        }

        /**
         * 百度网页版接口的 bdstoken。
         *
         * <p>旧的 /api/gettemplatevariable 对扫码登录 Cookie 会返回 errno=-6（实测），
         * 真正稳定的是 /api/loginStatus：命中 login_info.bdstoken，同时也能区分
         * “Cookie 失效”与“接口变了”。保留旧接口做兜底，避免影响已可用的环境。
         */
        private String bdstoken(JSONObject lib) throws Exception {
            String ck = cookie(lib);
            String cacheKey = "baidu-bdstoken|" + ck.hashCode() + "|" + ck.length();
            if (AUX.containsKey(cacheKey)) return AUX.get(cacheKey);
            String t = "";
            String err = "";
            try {
                JSONObject j = json("GET",
                        "https://pan.baidu.com/api/loginStatus?clienttype=0&app_id=250528&web=1",
                        webHeaders(lib), null);
                JSONObject li = j.optJSONObject("login_info");
                if (li != null) t = li.optString("bdstoken", "");
                if (t.isEmpty()) err = j.optString("errmsg", "");
            } catch (Exception e) {
                err = String.valueOf(e.getMessage());
            }
            if (t.isEmpty()) {
                try {
                    String url = "https://pan.baidu.com/api/gettemplatevariable?fields=%5B%22bdstoken%22%5D"
                            + "&channel=chunlei&clienttype=0&app_id=250528&web=1";
                    JSONObject j = json("GET", url, webHeaders(lib), null);
                    JSONObject result = j.optJSONObject("result");
                    if (result != null) t = result.optString("bdstoken", "");
                    if (t.isEmpty()) t = j.optString("bdstoken", "");
                    if (t.isEmpty() && err.isEmpty()) err = j.optString("errmsg", "");
                } catch (Exception e) {
                    if (err.isEmpty()) err = String.valueOf(e.getMessage());
                }
            }
            if (t.isEmpty()) {
                throw new IOException("百度网盘 Cookie 已失效或未返回 bdstoken：" + err);
            }
            AUX.put(cacheKey, t);
            return t;
        }

        List<Node> list(JSONObject lib, String dir) throws Exception {
            if (!cookie(lib).isEmpty()) return listWeb(lib, dir);
            String token = access(lib);
            if (dir == null || dir.isEmpty()) dir = "/";
            List<Node> out = new ArrayList<>();
            int start = 0;
            final int limit = 500;
            for (int guard = 0; guard < 40; guard++) {
                String url = "https://pan.baidu.com/rest/2.0/xpan/file?method=list&web=web&dir="
                        + enc(dir) + "&start=" + start + "&limit=" + limit
                        + "&access_token=" + enc(token);
                JSONObject j = json("GET", url, null, null);
                int errno = j.optInt("errno", 0);
                if (errno != 0) throw new IOException("百度网盘 list errno=" + errno + " " + j.optString("errmsg", ""));
                JSONArray arr = j.optJSONArray("list");
                if (arr == null || arr.length() == 0) break;
                for (int i = 0; i < arr.length(); i++) {
                    JSONObject e = arr.optJSONObject(i);
                    if (e == null) continue;
                    Node n = new Node();
                    n.id = String.valueOf(e.optLong("fs_id", 0));
                    n.name = e.optString("server_filename", "");
                    n.dir = e.optInt("isdir", 0) == 1;
                    n.size = e.optLong("size", 0);
                    long mt = e.optLong("server_mtime", e.optLong("local_mtime", 0));
                    n.mtime = mt > 0 ? iso(mt * 1000L) : "";
                    out.add(n);
                }
                if (arr.length() < limit) break;
                start += limit;
            }
            return out;
        }

        /** Cookie 模式：网页版目录接口（fid 直接用路径，与默认根 "/" 一致）。 */
        private List<Node> listWeb(JSONObject lib, String dir) throws Exception {
            if (dir == null || dir.isEmpty()) dir = "/";
            String bdt = bdstoken(lib);
            List<Node> out = new ArrayList<>();
            final int num = 1000;
            for (int page = 1; page <= 40; page++) {
                String url = "https://pan.baidu.com/api/list?order=name&desc=0&showempty=0&web=1&page="
                        + page + "&num=" + num + "&dir=" + enc(dir)
                        + "&bdstoken=" + enc(bdt)
                        + "&channel=chunlei&clienttype=0&app_id=250528";
                JSONObject j = json("GET", url, webHeaders(lib), null);
                int errno = j.optInt("errno", 0);
                if (errno != 0) throw new IOException("百度网盘网页 list errno=" + errno + " " + j.optString("errmsg", ""));
                JSONArray arr = j.optJSONArray("list");
                if (arr == null || arr.length() == 0) break;
                for (int i = 0; i < arr.length(); i++) {
                    JSONObject e = arr.optJSONObject(i);
                    if (e == null) continue;
                    Node n = new Node();
                    n.id = String.valueOf(e.optLong("fs_id", 0));
                    n.name = e.optString("server_filename", "");
                    n.dir = e.optInt("isdir", 0) == 1;
                    n.size = e.optLong("size", 0);
                    long mt = e.optLong("server_mtime", e.optLong("local_mtime", 0));
                    n.mtime = mt > 0 ? iso(mt * 1000L) : "";
                    out.add(n);
                }
                if (arr.length() < num) break;
            }
            return out;
        }

        private JSONObject loginInfo(JSONObject lib) throws Exception {
            JSONObject j = json("GET",
                    "https://pan.baidu.com/api/loginStatus?clienttype=0&app_id=250528&web=1",
                    webHeaders(lib), null);
            JSONObject li = j.optJSONObject("login_info");
            if (li == null) throw new IOException("百度网盘登录态失效：" + j.optString("errmsg", ""));
            return li;
        }

        /**
         * 网页端签名：/api/download 需要 gettemplatevariable 下发的 sign1/sign2/sign3/timestamp。
         * 实测 sign2 是固定 RC4 变体函数，输入 (sign3 为 key, sign1 为明文)，输出按字节 Base64。
         */
        private String signDownload(String sign1, String sign2, String sign3) throws Exception {
            if (sign3 == null || sign3.isEmpty() || sign1 == null) {
                throw new IOException("百度网盘下载签名参数不完整");
            }
            int[] a = new int[256];
            int[] p = new int[256];
            int v = sign3.length();
            for (int q = 0; q < 256; q++) {
                a[q] = sign3.charAt(q % v);
                p[q] = q;
            }
            int u = 0;
            for (int q = 0; q < 256; q++) {
                u = (u + p[q] + a[q]) & 255;
                int t = p[q]; p[q] = p[u]; p[u] = t;
            }
            byte[] out = new byte[sign1.length()];
            int i = 0;
            u = 0;
            for (int q = 0; q < sign1.length(); q++) {
                i = (i + 1) & 255;
                u = (u + p[i]) & 255;
                int t = p[i]; p[i] = p[u]; p[u] = t;
                int k = p[(p[i] + p[u]) & 255];
                out[q] = (byte) (sign1.charAt(q) ^ k);
            }
            return Base64.getEncoder().encodeToString(out);
        }

        private String downloadLinkWeb(JSONObject lib, String bdstoken, String fileId, Node file) throws Exception {
            JSONObject li = loginInfo(lib);
            String uk = trim(li.optString("uk", ""));
            int vip = li.optInt("vip_type", 0);
            String fields = "%5B%22sign1%22%2C%22sign2%22%2C%22sign3%22%2C%22timestamp%22%5D";
            JSONObject tv = json("GET",
                    "https://pan.baidu.com/api/gettemplatevariable?fields=" + fields
                            + "&channel=chunlei&clienttype=0&app_id=250528&web=1",
                    webHeaders(lib), null);
            JSONObject r = tv.optJSONObject("result");
            if (tv.optInt("errno", 0) != 0 || r == null) {
                throw new IOException("百度网盘取下载签名失败：errno=" + tv.optInt("errno", -1));
            }
            String sign = signDownload(r.optString("sign1", ""), r.optString("sign2", ""), r.optString("sign3", ""));
            String ts = r.optString("timestamp", "");
            String ids = fileId != null && !fileId.isEmpty() ? fileId : file.id;
            String url = "https://pan.baidu.com/api/download?fidlist=" + enc("[" + ids + "]")
                    + "&type=0&vip=" + vip + "&sign=" + enc(sign) + "&timestamp=" + enc(ts);
            JSONObject j = json("GET", url, webHeaders(lib), null);
            int errno = j.optInt("errno", 0);
            JSONArray arr = j.optJSONArray("dlink");
            String dlink = "";
            if (arr != null) {
                for (int i = 0; i < arr.length(); i++) {
                    JSONObject e = arr.optJSONObject(i);
                    if (e == null) continue;
                    String cand = trim(e.optString("dlink", ""));
                    if (!cand.isEmpty()) {
                        dlink = cand;
                        if (ids.equals(e.optString("fs_id", ""))) break;
                    }
                }
            }
            if (dlink.isEmpty()) {
                throw new IOException("百度网盘网页未返回下载地址：errno=" + errno
                        + " " + j.optString("show_msg", j.optString("errmsg", "")));
            }
            return dlink;
        }

        Link link(JSONObject lib, String folderId, Node file) throws Exception {
            if (!cookie(lib).isEmpty()) {
                String bdt = bdstoken(lib);
                String dlink;
                try {
                    dlink = downloadLinkWeb(lib, bdt, file.id, file);
                } catch (Exception e) {
                    // 兜底：老的 /api/filemetas 链路（部分账号/旧版浏览器仍可能返回可用直链）
                    String url = "https://pan.baidu.com/api/filemetas?fsids=%5B" + enc(file.id)
                            + "%5D&dlink=1&bdstoken=" + enc(bdt)
                            + "&channel=chunlei&clienttype=0&app_id=250528&web=1";
                    JSONObject j = json("GET", url, webHeaders(lib), null);
                    JSONArray arr = j.optJSONArray("info");
                    if (arr == null) arr = j.optJSONArray("list");
                    dlink = arr == null || arr.length() == 0 ? ""
                            : arr.optJSONObject(0).optString("dlink", "");
                    if (dlink.isEmpty()) throw e;
                }
                Link l = new Link();
                l.url = dlink;
                /*
                 * 最终 CDN 直链必须用 pan.baidu.com 这个 UA（官方限制，>20MB 尤其明显）；
                 * 前面调用 loginStatus / api/download 仍用浏览器 UA，这里只改播放请求头。
                 */
                l.headers.put("User-Agent", "pan.baidu.com");
                l.headers.put("Cookie", cookie(lib));
                l.headers.put("Referer", "https://pan.baidu.com/disk/home");
                return l;
            }
            String token = access(lib);
            String url = "https://pan.baidu.com/rest/2.0/xpan/multimedia?method=filemetas&fsids=["
                    + enc(file.id) + "]&dlink=1&access_token=" + enc(token);
            JSONObject j = json("GET", url, null, null);
            JSONArray arr = j.optJSONArray("list");
            if (arr == null || arr.length() == 0) throw new IOException("百度网盘未返回文件信息");
            String dlink = arr.optJSONObject(0).optString("dlink", "");
            if (dlink.isEmpty()) throw new IOException("百度网盘未返回下载地址");
            String signed = dlink + (dlink.contains("?") ? "&" : "?") + "access_token=" + enc(token);
            String loc = signed;
            try {
                Request req = new Request.Builder().url(testApiUrl(signed)).head().header("User-Agent", "pan.baidu.com").build();
                Response r = NO_REDIRECT.newCall(req).execute();
                try {
                    if (r.code() >= 300 && r.code() < 400) {
                        String h = r.header("Location");
                        if (h != null && !h.isEmpty()) loc = h;
                    }
                } finally {
                    r.close();
                }
            } catch (Exception ignored) {
                // HEAD 失败时仍交给播放器跟随原地址
            }
            Link l = new Link();
            l.url = loc;
            l.headers.put("User-Agent", "pan.baidu.com");
            return l;
        }
    }

    // ------------------------------------------------------------ 夸克 / UC

    private static final String QUARK_UA =
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
                    + "(KHTML, like Gecko) quark-cloud-drive/2.5.20 Chrome/100.0.4896.160 "
                    + "Electron/18.3.5.4-b478491100 Safari/537.36 Channel/pckk_other_ch";
    private static final String UC_UA =
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
                    + "(KHTML, like Gecko) uc-cloud-drive/2.5.20 Chrome/100.0.4896.160 "
                    + "Electron/18.3.5.4-b478491100 Safari/537.36 Channel/pckk_other_ch";

    /**
     * 上游参考：OpenListTeam/OpenList @ 8694677b drivers/quark_uc（QuarkOrUC.List / Link / getDownloadLink）。
     * 差异：我们的在线播放接口用 `/file/v2/play`（上游是 `/file/v2/play/project`，实测前者可用、后者报 plf_invalid）。
     */
    private static final class QuarkDriver extends Driver {
        private static final ConcurrentHashMap<String, CachedLink> LINK_CACHE = new ConcurrentHashMap<>();
        private static final long LINK_TTL_MS = 90_000L;

        private static final class CachedLink {
            final Link link;
            final long at;

            CachedLink(Link link) {
                this.link = link;
                this.at = System.currentTimeMillis();
            }
        }

        private final boolean uc;

        QuarkDriver(boolean uc) { this.uc = uc; }

        String defaultRoot() { return "0"; }

        private String base() { return uc ? "https://pc-api.uc.cn/1/clouddrive" : "https://drive.quark.cn/1/clouddrive"; }
        private String referer() { return uc ? "https://drive.uc.cn/" : "https://pan.quark.cn/"; }
        private String ua() { return uc ? UC_UA : QUARK_UA; }
        /** UC 网页端当前 pr=UCBrowser；继续用旧 pr=ucpro 会被 pc-api 判成 guest（2026-12-30 抓包实测）。 */
        private String pr() { return uc ? "pr=UCBrowser&fr=pc" : "pr=ucpro&fr=pc"; }

        private String cookieCacheKey(JSONObject lib) {
            return "quark-cookie|" + (uc ? "uc" : "quark") + "|" + lib.optString("id", "");
        }

        private static String mergeCookie(String base, String name, String value) {
            String kv = name + "=" + value;
            StringBuilder out = new StringBuilder();
            boolean replaced = false;
            if (base != null) {
                for (String part : base.split(";")) {
                    String s = part.trim();
                    if (s.isEmpty()) continue;
                    int eq = s.indexOf('=');
                    String n = eq > 0 ? s.substring(0, eq).trim() : "";
                    if (name.equals(n)) {
                        if (!replaced) {
                            out.append(kv);
                            replaced = true;
                        }
                    } else {
                        if (out.length() > 0) out.append("; ");
                        out.append(s);
                    }
                }
            }
            if (!replaced) {
                if (out.length() > 0) out.append("; ");
                out.append(kv);
            }
            return out.toString();
        }

        private Map<String, String> headers(JSONObject lib) {
            Map<String, String> h = new LinkedHashMap<>();
            String ck = trim(lib.optString("cookie", ""));
            String cached = AUX.get(cookieCacheKey(lib));
            if (cached != null && !cached.isEmpty()) ck = cached;
            if (ck.isEmpty()) throw new IllegalArgumentException((uc ? "UC" : "夸克") + "网盘需要粘贴 Cookie");
            h.put("Cookie", ck);
            h.put("Accept", "application/json, text/plain, */*");
            h.put("Referer", referer());
            h.put("User-Agent", ua());
            return h;
        }

        /**
         * 夸克/UC 的 API 响应会刷新 __puus Cookie；下载直链的 CDN 需要最新 Cookie，
         * 否则返回 412 Precondition Failed。这里把响应里的 __pus/__puus 记进进程缓存，
         * 后续 list/link 自动复用；不把其它响应头或 Cookie 带出。
         */
        private JSONObject qjson(JSONObject lib, String method, String url, Map<String, String> headers, String body)
                throws Exception {
            Request.Builder rb = new Request.Builder().url(testApiUrl(url));
            if (headers != null) {
                for (Map.Entry<String, String> e : headers.entrySet()) {
                    if (e.getKey() != null && e.getValue() != null) rb.header(e.getKey(), e.getValue());
                }
            }
            String m = method == null ? "GET" : method.toUpperCase(Locale.ROOT);
            if ("GET".equals(m) || "HEAD".equals(m)) {
                rb.method(m, null);
            } else {
                MediaType ct = JSON_TYPE;
                String type = headers == null ? null : headers.get("Content-Type");
                if (type != null && type.toLowerCase(Locale.ROOT).contains("x-www-form-urlencoded")) ct = FORM_TYPE;
                rb.method(m, RequestBody.create(ct, body == null ? "" : body));
            }
            Response resp = CLIENT.newCall(rb.build()).execute();
            try {
                for (String sc : resp.headers("Set-Cookie")) {
                    String kv = sc.split(";")[0].trim();
                    if (kv.isEmpty()) continue;
                    int eq = kv.indexOf('=');
                    if (eq <= 0) continue;
                    String name = kv.substring(0, eq).trim();
                    if (!"__pus".equals(name) && !"__puus".equals(name)) continue;
                    String cur = AUX.containsKey(cookieCacheKey(lib))
                            ? AUX.get(cookieCacheKey(lib)) : (headers == null ? "" : headers.get("Cookie"));
                    AUX.put(cookieCacheKey(lib), mergeCookie(cur, name, kv.substring(eq + 1)));
                }
                ResponseBody rbBody = resp.body();
                String s = rbBody == null ? "" : rbBody.string();
                if (!resp.isSuccessful()) {
                    throw new IOException("HTTP " + resp.code() + " " + s.substring(0, Math.min(200, s.length())));
                }
                String t = s.trim();
                if (t.isEmpty()) return new JSONObject();
                try {
                    return new JSONObject(t);
                } catch (Exception e) {
                    throw new IOException("返回不是 JSON：" + t.substring(0, Math.min(180, t.length())));
                }
            } finally {
                resp.close();
            }
        }

        List<Node> list(JSONObject lib, String fid) throws Exception {
            List<Node> out = new ArrayList<>();
            final int size = 100;
            for (int page = 1; page <= 40; page++) {
                String url = base() + "/file/sort?" + pr() + "&pdir_fid=" + enc(fid)
                        + "&_page=" + page + "&_size=" + size
                        + "&_fetch_total=1&fetch_all_file=1&fetch_risk_file_name=1"
                        + "&_sort=file_type:asc,updated_at:desc";
                JSONObject j = qjson(lib, "GET", url, headers(lib), null);
                int code = j.optInt("code", 0);
                if (code != 0 || j.optInt("status", 200) >= 400) {
                    throw new IOException((uc ? "UC" : "夸克") + "网盘 " + j.optString("message", "请求失败"));
                }
                JSONObject data = j.optJSONObject("data");
                JSONArray arr = data == null ? null : data.optJSONArray("list");
                if (arr == null || arr.length() == 0) break;
                for (int i = 0; i < arr.length(); i++) {
                    JSONObject e = arr.optJSONObject(i);
                    if (e == null) continue;
                    Node n = new Node();
                    n.id = e.optString("fid", "");
                    n.name = e.optString("file_name", "");
                    n.dir = !e.optBoolean("file", false);
                    n.size = e.optLong("size", 0);
                    long mt = e.optLong("updated_at", e.optLong("l_updated_at", 0));
                    n.mtime = mt > 0 ? iso(mt) : "";
                    out.add(n);
                }
                int total = 0;
                JSONObject meta = j.optJSONObject("metadata");
                if (meta != null) total = meta.optInt("_total", 0);
                if (arr.length() < size || (total > 0 && page * size >= total)) break;
            }
            return out;
        }

        private boolean isVideo(String name) {
            String n = (name == null ? "" : name).toLowerCase(Locale.ROOT);
            return n.endsWith(".mp4") || n.endsWith(".mkv") || n.endsWith(".mov")
                    || n.endsWith(".avi") || n.endsWith(".flv") || n.endsWith(".ts")
                    || n.endsWith(".webm") || n.endsWith(".m4v") || n.endsWith(".wmv")
                    || n.endsWith(".rmvb");
        }

        /** 在线播放地址比 /file/download 直链快得多：非会员直链会被限速到 ~0.2MB/s。 */
        private int resolutionRank(String resolution) {
            switch (resolution == null ? "" : resolution.toLowerCase(Locale.ROOT)) {
                case "4k": return 6;
                case "2k": return 5;
                case "super": return 4;
                case "high": return 3;
                case "normal": return 2;
                case "low": return 1;
                default: return 0;
            }
        }

        private String pickPlayUrl(JSONArray list) {
            String best = "";
            int bestScore = -1;
            for (int i = 0; list != null && i < list.length(); i++) {
                JSONObject item = list.optJSONObject(i);
                if (item == null) continue;
                JSONObject vi = item.optJSONObject("video_info");
                String u = vi == null ? "" : trim(vi.optString("url", ""));
                if (u.isEmpty()) continue;
                // 片库流代理只透传字节，不重写 m3u8，优先选能直接 Range 播放的 mp4
                boolean m3u8 = "m3u8".equalsIgnoreCase(vi.optString("format", ""))
                        || "m3u8".equalsIgnoreCase(vi.optString("file_format", ""))
                        || u.contains(".m3u8");
                int score = resolutionRank(item.optString("resolution", "")) + (m3u8 ? 0 : 100);
                if (score > bestScore) {
                    bestScore = score;
                    best = u;
                }
            }
            return best;
        }

        /**
         * 夸克网页/APP 的在线播放地址（转码流）：走 /file/v2/play（不是旧版
         * /file/v2/play/project，后者会返回 plf_invalid）。优先走免费可用的
         * 转码流 —— 非会员 /file/download 直链实测限速约 0.2MB/s（2.6GB 1080p
         * 根本播不动），而转码流实测约 3.6MB/s，与夸克网页播放加载速度一致。
         * /file/download 仍保留作失败兜底。
         */
        private String playUrl(JSONObject lib, String fid, Map<String, String> h) throws Exception {
            String u = playUrlAttempt(lib, fid, h, false);
            if (u.isEmpty()) u = playUrlAttempt(lib, fid, h, true);
            return u;
        }

        private String playUrlAttempt(JSONObject lib, String fid, Map<String, String> h, boolean freeRight)
                throws Exception {
            JSONObject body = new JSONObject()
                    .put("fid", fid)
                    .put("resolutions", "low,normal,high,super,2k,4k")
                    .put("supports", "fmp4,m3u8")
                    .put("support_archive", 1);
            if (freeRight) body.put("use_right", "free_limit");
            JSONObject j = qjson(lib, "POST", base() + "/file/v2/play?" + pr(), h, body.toString());
            int code = j.optInt("code", 0);
            if (code != 0) throw new IOException(j.optString("message", "获取播放地址失败"));
            JSONObject data = j.optJSONObject("data");
            JSONArray list = data == null ? null : data.optJSONArray("video_list");
            return pickPlayUrl(list);
        }

        /** 旧版扫码只保存了 __pus；下载前确认已经拿到 __puus，避免 CDN 412。 */
        private void ensureCookieFresh(JSONObject lib) {
            try {
                String ck = headers(lib).get("Cookie");
                if (ck != null && ck.contains("__puus=")) return;
                try {
                    qjson(lib, "GET", base() + "/config?" + pr(), headers(lib), null);
                } catch (Exception ignored) {
                }
                ck = headers(lib).get("Cookie");
                if (ck == null || !ck.contains("__puus=")) {
                    try {
                        list(lib, defaultRoot());
                    } catch (Exception ignored) {
                    }
                }
            } catch (Exception ignored) {
            }
        }

        private Link linkResult(String url, Map<String, String> h) {
            Link l = new Link();
            l.url = url;
            l.headers.put("User-Agent", ua());
            l.headers.put("Referer", referer());
            l.headers.put("Cookie", h.get("Cookie"));
            return l;
        }

        private Link remember(String key, Link link) {
            // 起播/拖动会连续发十几个 Range，每个都现取签名不现实；短 TTL 缓存，过期或失败再取。
            if (LINK_CACHE.size() > 64) LINK_CACHE.clear();
            LINK_CACHE.put(key, new CachedLink(link));
            return link;
        }

        Link link(JSONObject lib, String folderId, Node file) throws Exception {
            String cacheKey = cookieCacheKey(lib) + "|" + file.id + "|" + file.size;
            CachedLink hit = LINK_CACHE.get(cacheKey);
            if (hit != null && System.currentTimeMillis() - hit.at < LINK_TTL_MS) return hit.link;
            ensureCookieFresh(lib);
            Map<String, String> h = headers(lib);
            h.put("Content-Type", "application/json; charset=utf-8");
            String url = "";
            String downloadErr = "";
            // 大视频优先拿转码流：直链限速会导致首播/拖动都极慢，转码流与夸克/UC 网页一致。
            if (isVideo(file.name) && file.size >= 100L * 1024 * 1024) {
                try {
                    String play = playUrl(lib, file.id, h);
                    h = headers(lib);
                    if (!play.isEmpty()) return remember(cacheKey, linkResult(play, h));
                } catch (Exception e) {
                    downloadErr = "在线播放接口失败：" + e.getMessage();
                }
            }
            try {
                JSONObject body = new JSONObject().put("fids", new JSONArray().put(file.id));
                JSONObject j = qjson(lib, "POST", base() + "/file/download?" + pr(), h, body.toString());
                h = headers(lib);
                h.put("Content-Type", "application/json; charset=utf-8");
                int code = j.optInt("code", 0);
                if (code != 0) {
                    downloadErr = j.optString("message", "获取下载地址失败");
                } else {
                    JSONArray data = j.optJSONArray("data");
                    if (data == null || data.length() == 0) {
                        downloadErr = "网盘未返回下载地址";
                    } else {
                        url = trim(data.optJSONObject(0).optString("download_url", ""));
                        if (url.isEmpty()) downloadErr = "网盘未返回下载地址";
                    }
                }
            } catch (Exception e) {
                downloadErr = String.valueOf(e.getMessage());
            }
            if (url.isEmpty() && isVideo(file.name)) {
                try {
                    String play = playUrl(lib, file.id, h);
                    h = headers(lib);
                    if (!play.isEmpty()) return remember(cacheKey, linkResult(play, h));
                    if (downloadErr.isEmpty()) downloadErr = "网盘未返回播放地址";
                } catch (Exception e) {
                    String pe = String.valueOf(e.getMessage());
                    downloadErr = (downloadErr.isEmpty() ? "夸克网盘下载受限" : "夸克网盘：" + downloadErr)
                            + "；在线播放接口失败：" + pe;
                }
            }
            if (url.isEmpty()) throw new IOException(downloadErr.isEmpty() ? "夸克网盘未返回下载地址"
                    : (downloadErr.startsWith("夸克网盘") ? downloadErr : "夸克网盘：" + downloadErr));
            return remember(cacheKey, linkResult(url, h));
        }
    }

    // ------------------------------------------------------------ 夸克 Open（OpenList Token）
    /**
     * 上游参考：OpenListTeam/OpenList quark_open 驱动（List / Link / request）。
     * 只消费 OpenList Token 页授权得到的 access_token + refresh_token；
     * 缺 app_id / sign_key 时补 OpenList 公开默认参数；renewapi 只返回新 token。
     */
    private static final class QuarkOpenDriver extends Driver {
        private static final String API = "https://open-api-drive.quark.cn";
        private static final String OPEN_UA = "go-resty/3.0.0-beta.1 (https://resty.dev)";

        String defaultRoot() { return "0"; }

        private String clientId(JSONObject lib) {
            String s = trim(lib.optString("appId", ""));
            if (s.isEmpty()) throw new IllegalArgumentException("夸克网盘 Open Token 缺少 app_id，请重新从 OpenList Token 页获取并粘贴完整 JSON");
            return s;
        }

        private String signKey(JSONObject lib) {
            String s = trim(lib.optString("signKey", ""));
            if (s.isEmpty()) throw new IllegalArgumentException("夸克网盘 Open Token 缺少 sign_key，请重新从 OpenList Token 页获取并粘贴完整 JSON");
            return s;
        }

        private String access(JSONObject lib) {
            String s = trim(lib.optString("accessToken", ""));
            if (s.isEmpty()) throw new IllegalArgumentException("夸克网盘 Open Token 缺少 accessToken，请重新登录");
            return s;
        }

        private static String sha256Hex(String text) throws Exception {
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            byte[] b = md.digest(text.getBytes(StandardCharsets.UTF_8));
            StringBuilder sb = new StringBuilder(b.length * 2);
            for (byte x : b) sb.append(String.format("%02x", x & 0xff));
            return sb.toString();
        }

        private JSONObject request(JSONObject lib, String method, String path, JSONObject body)
                throws Exception {
            String m = method == null ? "GET" : method.toUpperCase(Locale.ROOT);
            String appId = clientId(lib);
            String signKey = signKey(lib);
            String access = access(lib);
            String tm = String.valueOf(System.currentTimeMillis());
            String panToken = sha256Hex(m + "&" + path + "&" + tm + "&" + signKey);
            String reqId = java.util.UUID.randomUUID().toString();
            String url = API + path + "?req_id=" + enc(reqId) + "&access_token=" + enc(access);
            Map<String, String> h = new LinkedHashMap<>();
            h.put("Accept", "application/json, text/plain, */*");
            h.put("User-Agent", OPEN_UA);
            h.put("x-pan-tm", tm);
            h.put("x-pan-token", panToken);
            h.put("x-pan-client-id", appId);
            h.put("Content-Type", "application/json; charset=utf-8");
            JSONObject j = json(m, url, h, body == null ? null : body.toString());
            int status = j.optInt("status", 200);
            int errno = j.optInt("errno", 0);
            String error = j.optString("error_info", j.optString("message", ""));
            if (status >= 400 || errno != 0) {
                // OpenList quark_open 在 access_token 失效时返回 status=-1, errno=11001/14001；
                // 带上「登录已失效」，PanLibrary.withAuth 才会触发一次刷新并重试。
                String prefix = (status == -1 && (errno == 11001 || errno == 14001))
                        ? "夸克网盘开放接口 登录已失效 errno="
                        : "夸克网盘开放接口 errno=";
                throw new IOException(prefix + errno + (error.isEmpty() ? "" : " " + error));
            }
            return j;
        }

        List<Node> list(JSONObject lib, String fid) throws Exception {
            List<Node> out = new ArrayList<>();
            String parent = trim(fid).isEmpty() ? defaultRoot() : fid;
            String cursorToken = "";
            String cursorVersion = "";
            for (int page = 1; page <= 40; page++) {
                JSONObject body = new JSONObject()
                        .put("parent_fid", parent)
                        .put("size", 100)
                        .put("sort", "file_name:asc");
                if (!cursorToken.isEmpty()) {
                    body.put("query_cursor", new JSONObject()
                            .put("version", cursorVersion).put("token", cursorToken));
                }
                JSONObject j = request(lib, "POST", "/open/v1/file/list", body);
                JSONObject data = j.optJSONObject("data");
                JSONArray arr = data == null ? null : data.optJSONArray("file_list");
                if (arr == null || arr.length() == 0) break;
                for (int i = 0; i < arr.length(); i++) {
                    JSONObject e = arr.optJSONObject(i);
                    if (e == null) continue;
                    Node n = new Node();
                    n.id = e.optString("fid", "");
                    n.name = e.optString("filename", e.optString("file_name", ""));
                    n.dir = "0".equals(e.optString("file_type", ""));
                    n.size = e.optLong("size", 0);
                    long mt = e.optLong("updated_at", e.optLong("created_at", 0));
                    n.mtime = mt > 0 ? iso(mt) : "";
                    out.add(n);
                }
                if (data == null || data.optBoolean("last_page", true)) break;
                JSONObject cursor = data.optJSONObject("next_query_cursor");
                if (cursor == null) break;
                cursorToken = cursor.optString("token", "");
                cursorVersion = cursor.optString("version", "");
                if (cursorToken.isEmpty()) break;
            }
            return out;
        }

        Link link(JSONObject lib, String folderId, Node file) throws Exception {
            JSONObject body = new JSONObject().put("fid", file.id);
            JSONObject j = request(lib, "POST", "/open/v1/file/get_download_url", body);
            JSONObject data = j.optJSONObject("data");
            String url = trim(data == null ? "" : data.optString("download_url", ""));
            if (url.isEmpty()) throw new IOException("夸克网盘未返回下载地址");
            Link l = new Link();
            l.url = url;
            l.headers.put("Cookie", "x_pan_client_id=" + clientId(lib)
                    + "; x_pan_access_token=" + access(lib));
            return l;
        }
    }

    // ------------------------------------------------------------ 阿里云盘

    /**
     * 上游参考：OpenListTeam/OpenList @ 8694677b drivers/aliyundrive_open（List / Link / getDriveInfo）。
     * 我们的 Token 刷新在 PanAccounts；列表/直链仍未用真实账号验证，改动优先跑 PanDriversSelfTest。
     */
    private static final class AliyunDriver extends Driver {
        String defaultRoot() { return "root"; }

        private String access(JSONObject lib) throws Exception {
            String a = trim(lib.optString("accessToken", ""));
            if (!a.isEmpty()) return a;
            throw new IllegalArgumentException("阿里云盘登录态缺少 accessToken，请重新登录");
        }

        /** 网页端登录的 JWT：payload 的 customJson 带 www.alipan.com 来源；OpenAPI token 走 openapi.alipan.com。 */
        private boolean looksWebToken(String token) {
            try {
                String[] parts = token.split("\\.");
                if (parts.length < 2) return false;
                String b64 = parts[1].replace('-', '+').replace('_', '/');
                while (b64.length() % 4 != 0) b64 += "=";
                JSONObject p = new JSONObject(new String(Base64.getDecoder().decode(b64), StandardCharsets.UTF_8));
                String custom = p.optString("customJson", "");
                return custom.contains("www.alipan.com") || custom.contains("alipan.com");
            } catch (Exception e) {
                return false;
            }
        }

        private String modeKey(JSONObject lib, String token) {
            return "aliyun-mode|" + lib.optString("id", "") + "|" + token;
        }

        private boolean webMode(JSONObject lib, String token, boolean probe) {
            String k = modeKey(lib, token);
            String m = AUX.get(k);
            if ("web".equals(m)) return true;
            if ("open".equals(m)) return false;
            if (probe) return looksWebToken(token);
            return false;
        }

        @Override
        boolean webHls(JSONObject lib) throws Exception {
            return webMode(lib, access(lib), true);
        }

        private Map<String, String> webHeaders(String token) {
            return h("Authorization", "Bearer " + token,
                    "Content-Type", "application/json; charset=utf-8",
                    "User-Agent", BROWSER_UA,
                    "origin", "https://www.alipan.com",
                    "referer", "https://www.alipan.com/");
        }

        private String driveId(JSONObject lib, String token) throws Exception {
            String d = trim(lib.optString("driveId", ""));
            if (!d.isEmpty()) return d;
            String ck = "aliyun-drive|" + lib.optString("id", "") + "|" + token;
            if (AUX.containsKey(ck)) return AUX.get(ck);
            if (!webMode(lib, token, true)) {
                try {
                    JSONObject j = json("POST", "https://openapi.alipan.com/adrive/v1.0/user/getDriveInfo",
                            h("Authorization", "Bearer " + token, "Content-Type", "application/json; charset=utf-8"),
                            "{}");
                    d = trim(j.optString("default_drive_id", ""));
                    if (d.isEmpty()) d = trim(j.optString("drive_id", ""));
                    if (d.isEmpty()) {
                        JSONArray arr = j.optJSONArray("drive_list");
                        if (arr != null && arr.length() > 0) d = trim(arr.optJSONObject(0).optString("drive_id", ""));
                    }
                    if (!d.isEmpty()) {
                        AUX.put(modeKey(lib, token), "open");
                        AUX.put(ck, d);
                        return d;
                    }
                } catch (Exception e) {
                    if (!looksWebToken(token)) throw e;
                }
            }
            JSONObject j = json("POST", "https://api.aliyundrive.com/v2/user/get", webHeaders(token), "{}");
            d = trim(j.optString("default_drive_id", ""));
            if (d.isEmpty()) d = trim(j.optString("drive_id", ""));
            if (d.isEmpty()) throw new IllegalArgumentException("阿里云盘无法获取 Drive ID，请在片库配置里填写 Drive ID");
            AUX.put(modeKey(lib, token), "web");
            AUX.put(ck, d);
            return d;
        }

        private List<Node> parseList(JSONObject j) throws Exception {
            if (j.has("code") && !j.optString("code", "").isEmpty()) {
                throw new IOException("阿里云盘 " + j.optString("code", "") + " " + j.optString("message", ""));
            }
            List<Node> out = new ArrayList<>();
            JSONArray arr = j.optJSONArray("items");
            if (arr != null) {
                for (int i = 0; i < arr.length(); i++) {
                    JSONObject e = arr.optJSONObject(i);
                    if (e == null) continue;
                    Node n = new Node();
                    n.id = e.optString("file_id", "");
                    n.name = e.optString("name", "");
                    n.dir = "folder".equals(e.optString("type", ""));
                    n.size = e.optLong("size", 0);
                    n.mtime = e.optString("updated_at", "");
                    out.add(n);
                }
            }
            return out;
        }

        private List<Node> listWeb(JSONObject lib, String token, String drive, String folderId) throws Exception {
            List<Node> out = new ArrayList<>();
            String marker = "";
            for (int guard = 0; guard < 40; guard++) {
                JSONObject body = new JSONObject()
                        .put("drive_id", drive)
                        .put("parent_file_id", folderId == null || folderId.isEmpty() ? "root" : folderId)
                        .put("limit", 200).put("all", false)
                        .put("order_by", "name").put("order_direction", "ASC").put("fields", "*");
                JSONObject j = json("POST",
                        "https://api.aliyundrive.com/adrive/v3/file/list?jsonmask=next_marker%2Citems",
                        webHeaders(token), body.toString());
                out.addAll(parseList(j));
                marker = j.optString("next_marker", "");
                if (marker.isEmpty() || "null".equalsIgnoreCase(marker)) break;
            }
            return out;
        }

        List<Node> list(JSONObject lib, String folderId) throws Exception {
            String token = access(lib);
            String drive = driveId(lib, token);
            boolean web = webMode(lib, token, true);
            if (!web) {
                try {
                    List<Node> out = new ArrayList<>();
                    String marker = "";
                    for (int guard = 0; guard < 40; guard++) {
                        JSONObject body = new JSONObject()
                                .put("drive_id", drive)
                                .put("parent_file_id", folderId == null || folderId.isEmpty() ? "root" : folderId)
                                .put("limit", 200).put("marker", marker)
                                .put("order_by", "name").put("order_direction", "ASC");
                        JSONObject j = json("POST", "https://openapi.alipan.com/adrive/v1.0/openFile/list",
                                h("Authorization", "Bearer " + token, "Content-Type", "application/json; charset=utf-8"),
                                body.toString());
                        out.addAll(parseList(j));
                        marker = j.optString("next_marker", "");
                        if (marker.isEmpty() || "null".equalsIgnoreCase(marker)) break;
                    }
                    return out;
                } catch (Exception e) {
                    if (!looksWebToken(token)) throw e;
                    // OpenAPI 拒收网页端 token 时切到网页接口重试
                    AUX.put(modeKey(lib, token), "web");
                }
            }
            return listWeb(lib, token, drive, folderId);
        }

        Link link(JSONObject lib, String folderId, Node file) throws Exception {
            String token = access(lib);
            String drive = driveId(lib, token);
            JSONObject body = new JSONObject()
                    .put("drive_id", drive).put("file_id", file.id).put("expire_sec", 14400);
            boolean web = webMode(lib, token, true);
            JSONObject j;
            if (!web) {
                try {
                    j = json("POST", "https://openapi.alipan.com/adrive/v1.0/openFile/getDownloadUrl",
                            h("Authorization", "Bearer " + token, "Content-Type", "application/json; charset=utf-8"),
                            body.toString());
                } catch (Exception e) {
                    if (!looksWebToken(token)) throw e;
                    AUX.put(modeKey(lib, token), "web");
                    web = true;
                    j = null;
                }
            } else {
                j = null;
            }
            if (web) {
                j = json("POST", "https://api.aliyundrive.com/v2/file/get_download_url",
                        webHeaders(token), body.toString());
            }
            String url = j.optString("url", "");
            if (url.isEmpty()) url = j.optString("download_url", "");
            Link l = new Link();
            if (url.isEmpty() && web) {
                /*
                 * 网页端 token 的 get_download_url 实测返回空 url；网页播放器走
                 * /v2/file/get_video_preview_play_info 拿 quick_video 的 m3u8。
                 * 这里返回 m3u8 上游地址，由片库流端点按 HLS 清单代理（见 LibraryRoutes）。
                 */
                JSONObject pb = new JSONObject().put("drive_id", drive).put("file_id", file.id);
                JSONObject pj = json("POST", "https://api.aliyundrive.com/v2/file/get_video_preview_play_info",
                        webHeaders(token), pb.toString());
                JSONObject vp = pj.optJSONObject("video_preview_play_info");
                JSONArray tasks = vp == null ? null : vp.optJSONArray("live_transcoding_task_list");
                if (tasks == null || tasks.length() == 0) {
                    tasks = vp == null ? null : vp.optJSONArray("quick_video_list");
                }
                String best = "";
                int bestScore = -1;
                if (tasks != null) {
                    for (int i = 0; i < tasks.length(); i++) {
                        JSONObject t = tasks.optJSONObject(i);
                        if (t == null) continue;
                        String u = trim(t.optString("url", ""));
                        if (u.isEmpty()) continue;
                        int score = t.optInt("template_width", 0) * t.optInt("template_height", 0);
                        if ("finished".equals(t.optString("status", "")) && score >= bestScore) {
                            bestScore = score;
                            best = u;
                        } else if (best.isEmpty() && score >= bestScore) {
                            bestScore = score;
                            best = u;
                        }
                    }
                }
                if (best.isEmpty()) {
                    throw new IOException("阿里云盘未返回播放地址：" + pj.optString("message", pj.optString("code", "")));
                }
                l.url = best;
                l.headers.put("Referer", "https://www.alipan.com/");
                l.headers.put("User-Agent", BROWSER_UA);
                return l;
            }
            if (url.isEmpty()) throw new IOException("阿里云盘未返回下载地址：" + j.optString("message", ""));
            l.url = url;
            l.headers.put("Referer", "https://www.alipan.com/");
            return l;
        }
    }

    // ------------------------------------------------------------ 123 云盘

    /**
     * 上游参考：OpenListTeam/OpenList @ 8694677b drivers/123_open（List / Link / getDownloadInfo）。
     * 端点与 OpenAPI 路径和上游一致；无账号时由 PanDriversSelfTest 锁定字段与错误码映射。
     */
    private static final class Pan123Driver extends Driver {
        private static final String WEB_TABLE = "adefghlmyijnopkqrstubcvwsz";
        String defaultRoot() { return "0"; }

        private String access(JSONObject lib) throws Exception {
            String a = trim(lib.optString("accessToken", ""));
            if (!a.isEmpty()) return a;
            String ck = "123|" + lib.optString("id", "") + "|" + lib.optString("clientId", "");
            if (TOKENS.containsKey(ck)) return TOKENS.get(ck)[0];
            String cid = trim(lib.optString("clientId", ""));
            String secret = trim(lib.optString("clientSecret", ""));
            if (cid.isEmpty() || secret.isEmpty()) {
                throw new IllegalArgumentException("123 云盘需要 Access Token，或 Client ID + Client Secret");
            }
            JSONObject body = new JSONObject().put("clientID", cid).put("clientSecret", secret);
            JSONObject j = json("POST", "https://open-api.123pan.com/api/v1/access_token",
                    h("platform", "open_platform", "Content-Type", "application/json; charset=utf-8"),
                    body.toString());
            int code = j.optInt("code", 0);
            if (code != 0) throw new IOException("123 云盘取令牌失败：" + j.optString("message", ""));
            JSONObject data = j.optJSONObject("data");
            String at = data == null ? "" : data.optString("accessToken", "");
            if (at.isEmpty()) throw new IOException("123 云盘未返回 Access Token");
            TOKENS.put(ck, new String[]{at, ""});
            return at;
        }

        /** 网页端登录的 JWT（payload 带 username / login_type）走 yun.123pan.com 网页接口。 */
        private boolean isWebToken(String token) {
            try {
                String[] parts = token.split("\\.");
                if (parts.length < 2) return false;
                String b64 = parts[1].replace('-', '+').replace('_', '/');
                while (b64.length() % 4 != 0) b64 += "=";
                JSONObject p = new JSONObject(new String(Base64.getDecoder().decode(b64), StandardCharsets.UTF_8));
                return p.has("username") || p.has("login_type") || p.has("nickname");
            } catch (Exception e) {
                return false;
            }
        }

        private Map<String, String> webHeaders(String token) {
            return h("authorization", "Bearer " + token,
                    "origin", "https://yun.123pan.com",
                    "referer", "https://yun.123pan.com/",
                    "user-agent", BROWSER_UA,
                    "platform", "web",
                    "app-version", "3",
                    "content-type", "application/json; charset=utf-8");
        }

        private long crc32(String s) {
            CRC32 c = new CRC32();
            c.update(s.getBytes(StandardCharsets.UTF_8));
            return c.getValue();
        }

        private String[] signPath(String path) throws Exception {
            String random = String.valueOf((int) (Math.random() * 10000000));
            SimpleDateFormat fmt = new SimpleDateFormat("yyyyMMddHHmm", Locale.ROOT);
            fmt.setTimeZone(TimeZone.getTimeZone("Asia/Shanghai"));
            String ns = fmt.format(new Date());
            StringBuilder mapped = new StringBuilder();
            for (int i = 0; i < ns.length(); i++) mapped.append(WEB_TABLE.charAt(ns.charAt(i) - '0'));
            String ts = String.valueOf(System.currentTimeMillis() / 1000L);
            String timeSign = String.valueOf(crc32(mapped.toString()));
            String data = ts + "|" + random + "|" + path + "|web|3|" + timeSign;
            String dataSign = String.valueOf(crc32(data));
            return new String[]{timeSign, ts + "-" + random + "-" + dataSign};
        }

        private String signedWebUrl(String raw) throws Exception {
            String path = new java.net.URL(raw).getPath();
            String[] kv = signPath(path);
            return raw + (raw.contains("?") ? "&" : "?") + enc(kv[0]) + "=" + enc(kv[1]);
        }

        private List<Node> listWeb(JSONObject lib, String token, String folderId) throws Exception {
            List<Node> out = new ArrayList<>();
            for (int page = 1; page <= 40; page++) {
                String pid = folderId == null || folderId.isEmpty() ? "0" : folderId;
                String url = "https://yun.123pan.com/b/api/file/list/new?driveId=0&limit=100&next=0"
                        + "&orderBy=file_id&orderDirection=desc&parentFileId=" + enc(pid)
                        + "&trashed=false&SearchData=&Page=" + page
                        + "&OnlyLookAbnormalFile=0&event=homeListFile&operateType=4&inDirectSpace=false";
                JSONObject j = json("GET", signedWebUrl(url), webHeaders(token), null);
                int code = j.optInt("code", 0);
                if (code != 0) throw new IOException("123 云盘 " + j.optString("message", "请求失败"));
                JSONObject data = j.optJSONObject("data");
                JSONArray arr = data == null ? null : data.optJSONArray("InfoList");
                if (arr == null || arr.length() == 0) break;
                for (int i = 0; i < arr.length(); i++) {
                    JSONObject e = arr.optJSONObject(i);
                    if (e == null) continue;
                    Node n = new Node();
                    n.id = e.optString("FileId", "");
                    n.name = e.optString("FileName", "");
                    n.fileType = e.optInt("Type", 0);
                    n.dir = n.fileType == 1;
                    n.size = e.optLong("Size", 0);
                    n.mtime = e.optString("UpdateAt", "");
                    n.etag = e.optString("Etag", "");
                    n.s3KeyFlag = e.optString("S3KeyFlag", "");
                    out.add(n);
                }
                String next = data.optString("Next", "");
                if (next.isEmpty() || "-1".equals(next) || arr.length() < 100) break;
            }
            return out;
        }

        private String decodeWebDownload(String raw) {
            try {
                java.net.URL u = new java.net.URL(raw);
                String q = u.getQuery();
                if (q != null) for (String p : q.split("&")) {
                    int eq = p.indexOf('=');
                    if (eq <= 0 || !"params".equals(p.substring(0, eq))) continue;
                    String val = java.net.URLDecoder.decode(p.substring(eq + 1), "UTF-8");
                    try {
                        String decoded = new String(Base64.getDecoder().decode(val), StandardCharsets.UTF_8);
                        if (decoded.startsWith("http")) return decoded;
                    } catch (Exception ignored) {
                    }
                }
            } catch (Exception ignored) {
            }
            return raw;
        }

        private Link linkWeb(JSONObject lib, String token, Node file) throws Exception {
            long fid = 0;
            try { fid = Long.parseLong(file.id); } catch (Exception ignored) { }
            JSONObject body = new JSONObject()
                    .put("driveId", 0).put("etag", file.etag).put("fileId", fid)
                    .put("fileName", file.name).put("s3keyFlag", file.s3KeyFlag)
                    .put("size", file.size).put("type", file.fileType);
            JSONObject j = json("POST", signedWebUrl("https://yun.123pan.com/b/api/file/download_info"),
                    webHeaders(token), body.toString());
            int code = j.optInt("code", 0);
            if (code != 0) throw new IOException("123 云盘 " + j.optString("message", "获取下载地址失败"));
            JSONObject data = j.optJSONObject("data");
            String raw = data == null ? "" : data.optString("DownloadUrl", "");
            if (raw.isEmpty()) throw new IOException("123 云盘未返回下载地址");
            Link l = new Link();
            l.url = decodeWebDownload(raw);
            l.headers.put("Referer", "https://yun.123pan.com/");
            return l;
        }

        private Map<String, String> authHeaders(JSONObject lib) throws Exception {
            return h("authorization", "Bearer " + access(lib), "platform", "open_platform",
                    "Content-Type", "application/json; charset=utf-8");
        }

        List<Node> list(JSONObject lib, String folderId) throws Exception {
            String token = access(lib);
            if (isWebToken(token)) return listWeb(lib, token, folderId);
            List<Node> out = new ArrayList<>();
            long last = 0;
            for (int guard = 0; guard < 40; guard++) {
                String url = "https://open-api.123pan.com/api/v2/file/list?parentFileId=" + enc(folderId == null || folderId.isEmpty() ? "0" : folderId)
                        + "&limit=100&lastFileId=" + last + "&trashed=false&searchMode=&searchData=";
                JSONObject j = json("GET", url, authHeaders(lib), null);
                int code = j.optInt("code", 0);
                if (code != 0) throw new IOException("123 云盘 " + j.optString("message", "请求失败"));
                JSONObject data = j.optJSONObject("data");
                JSONArray arr = data == null ? null : data.optJSONArray("fileList");
                if (arr == null || arr.length() == 0) break;
                for (int i = 0; i < arr.length(); i++) {
                    JSONObject e = arr.optJSONObject(i);
                    if (e == null) continue;
                    Node n = new Node();
                    n.id = String.valueOf(e.optLong("fileId", 0));
                    n.name = e.optString("filename", "");
                    n.dir = e.optInt("type", 0) == 1;
                    n.size = e.optLong("size", 0);
                    n.mtime = e.optString("updateAt", "");
                    out.add(n);
                }
                if (arr.length() < 100) break;
                long next = data.optLong("lastFileId", 0);
                if (next <= 0 || next == last) break;
                last = next;
            }
            return out;
        }

        Link link(JSONObject lib, String folderId, Node file) throws Exception {
            String token = access(lib);
            if (isWebToken(token)) return linkWeb(lib, token, file);
            String url = "https://open-api.123pan.com/api/v1/file/download_info?fileId=" + enc(file.id);
            JSONObject j = json("GET", url, authHeaders(lib), null);
            int code = j.optInt("code", 0);
            if (code != 0) throw new IOException("123 云盘 " + j.optString("message", "获取下载地址失败"));
            JSONObject data = j.optJSONObject("data");
            String u = data == null ? "" : data.optString("downloadUrl", "");
            if (u.isEmpty()) throw new IOException("123 云盘未返回下载地址");
            Link l = new Link();
            l.url = u;
            return l;
        }
    }

    // ------------------------------------------------------------ 115 网盘

    /**
     * 上游参考：OpenListTeam/OpenList @ 8694677b drivers/115（Cookie 网页端 List / Link）
     * 与 drivers/115_open（开放平台 List / Link）。我们额外用 proapi.115.com/app/chrome/downurl
     * 做 m115 加解密换链并透传 Set-Cookie；改这段优先对照上游并跑 PanDriversSelfTest。
     */
    private static final class Pan115Driver extends Driver {
        /** pickCode → {url, cdnCookie, at}：浏览器一次起播会连续发多个 Range，短缓存避免每次重跑加密换链。 */
        private static final ConcurrentHashMap<String, String[]> LINK_CACHE = new ConcurrentHashMap<>();
        private static final long LINK_TTL_MS = 60_000L;

        String defaultRoot() { return "0"; }

        private boolean cookieMode(JSONObject lib) {
            return !trim(lib.optString("cookie", "")).isEmpty();
        }

        private String access(JSONObject lib) throws Exception {
            String a = trim(lib.optString("accessToken", ""));
            if (!a.isEmpty()) return a;
            throw new IllegalArgumentException("115 网盘登录态缺少 accessToken，请重新登录");
        }

        List<Node> list(JSONObject lib, String folderId) throws Exception {
            if (cookieMode(lib)) return listByCookie(lib, folderId);
            List<Node> out = new ArrayList<>();
            String token = access(lib);
            int offset = 0;
            for (int guard = 0; guard < 40; guard++) {
                String url = "https://proapi.115.com/open/ufile/files?cid=" + enc(folderId == null || folderId.isEmpty() ? "0" : folderId)
                        + "&limit=100&offset=" + offset + "&show_dir=1";
                JSONObject j = json("GET", url, h("Authorization", "Bearer " + token), null);
                JSONArray arr = j.optJSONArray("data");
                if (arr == null || arr.length() == 0) break;
                for (int i = 0; i < arr.length(); i++) {
                    JSONObject e = arr.optJSONObject(i);
                    if (e == null) continue;
                    Node n = new Node();
                    n.id = e.optString("fid", e.optString("file_id", ""));
                    n.name = e.optString("fn", e.optString("file_name", e.optString("name", "")));
                    int fc = e.optInt("fc", e.optInt("file_category", -1));
                    n.dir = fc == 0 || e.optInt("is_dir", 0) == 1;
                    n.size = parseLong(e.optString("fs", e.optString("file_size", String.valueOf(e.optLong("size", 0)))));
                    n.pickCode = e.optString("pc", e.optString("pick_code", ""));
                    n.mtime = e.optString("upt", e.optString("update_time", ""));
                    out.add(n);
                }
                if (arr.length() < 100) break;
                offset += 100;
            }
            return out;
        }

        private List<Node> listByCookie(JSONObject lib, String folderId) throws Exception {
            List<Node> out = new ArrayList<>();
            int offset = 0;
            for (int guard = 0; guard < 40; guard++) {
                String url = "https://webapi.115.com/files?aid=1&cid="
                        + enc(folderId == null || folderId.isEmpty() ? "0" : folderId)
                        + "&o=user_ptime&asc=0&show_dir=1&limit=100&offset=" + offset
                        + "&format=json&snap=0";
                JSONObject j = json("GET", url, h("Cookie", trim(lib.optString("cookie", "")),
                        "User-Agent", "Mozilla/5.0 115Browser/27.0", "Referer", "https://115.com/"), null);
                JSONArray arr = j.optJSONArray("data");
                if (arr == null || arr.length() == 0) break;
                for (int i = 0; i < arr.length(); i++) {
                    JSONObject e = arr.optJSONObject(i);
                    if (e == null) continue;
                    Node n = new Node();
                    String fid = e.optString("fid", "");
                    String cid = e.optString("cid", "");
                    String ico = e.optString("ico", "");
                    n.dir = "folder".equalsIgnoreCase(ico) || fid.isEmpty();
                    n.id = n.dir ? (cid.isEmpty() ? fid : cid) : fid;
                    n.name = e.optString("n", "");
                    n.size = parseLong(e.optString("s", "0"));
                    n.pickCode = e.optString("pc", "");
                    n.mtime = e.optString("t", "");
                    out.add(n);
                }
                if (arr.length() < 100) break;
                offset += 100;
            }
            return out;
        }

        /** 新版 115 浏览器下载接口：Cookie → 加密 pickcode → 解密下载地址 + 响应 Cookie。 */
        private Link linkByChrome(JSONObject lib, Node file) throws Exception {
            String cookie = trim(lib.optString("cookie", ""));
            String pc = file.pickCode == null ? "" : file.pickCode;
            if (pc.isEmpty()) throw new IOException("115 文件缺少 pick_code");
            String cacheKey = "pan115|" + pc + "|" + cookie.hashCode();
            String[] cached = LINK_CACHE.get(cacheKey);
            if (cached != null && System.currentTimeMillis() - Long.parseLong(cached[2]) < LINK_TTL_MS) {
                Link hit = new Link();
                hit.url = cached[0];
                hit.headers.put("Cookie", cached[1]);
                hit.headers.put("User-Agent", "Mozilla/5.0 115Browser/35.6.0.3");
                hit.headers.put("Referer", "https://115.com/");
                return hit;
            }
            byte[] key = Pan115Crypto.newKey();
            String payload = new JSONObject().put("pickcode", pc).toString();
            String data = Pan115Crypto.encode(payload.getBytes(StandardCharsets.UTF_8), key);
            String ts = String.valueOf(System.currentTimeMillis());
            Request req = new Request.Builder()
                    .url(testApiUrl("https://proapi.115.com/app/chrome/downurl?t=" + ts))
                    .header("Cookie", cookie)
                    .header("User-Agent", "Mozilla/5.0 115Browser/35.6.0.3")
                    .header("Referer", "https://115.com/")
                    .header("Accept", "application/json, text/plain, */*")
                    .post(RequestBody.create(FORM_TYPE, "data=" + enc(data)))
                    .build();
            Response resp = CLIENT.newCall(req).execute();
            try {
                String body = resp.body() == null ? "" : resp.body().string();
                if (!resp.isSuccessful()) {
                    throw new IOException("HTTP " + resp.code() + " " + body.substring(0, Math.min(160, body.length())));
                }
                JSONObject j = new JSONObject(body);
                if (!j.optBoolean("state", false)) {
                    String msg = j.optString("msg", j.optString("error", j.optString("errno", "")));
                    throw new IOException("115 返回错误：" + msg);
                }
                String encData = j.optString("data", "");
                if (encData.isEmpty()) throw new IOException("115 未返回加密下载数据");
                byte[] plain = Pan115Crypto.decode(encData, key);
                JSONObject decoded = new JSONObject(new String(plain, StandardCharsets.UTF_8));
                String u = "";
                java.util.Iterator<String> it = decoded.keys();
                while (it.hasNext()) {
                    JSONObject item = decoded.optJSONObject(it.next());
                    if (item == null) continue;
                    Object uo = item.opt("url");
                    if (uo instanceof JSONObject) u = ((JSONObject) uo).optString("url", "");
                    else if (uo instanceof String) u = String.valueOf(uo);
                    if (!u.isEmpty()) break;
                }
                if (u.isEmpty()) throw new IOException("115 未返回下载地址");
                Link l = new Link();
                l.url = u;
                StringBuilder ck = new StringBuilder();
                List<String> setCookies = resp.headers("Set-Cookie");
                for (String c : setCookies) {
                    if (c == null) continue;
                    int semi = c.indexOf(';');
                    String kv = (semi < 0 ? c : c.substring(0, semi)).trim();
                    if (kv.isEmpty()) continue;
                    if (ck.length() > 0) ck.append("; ");
                    ck.append(kv);
                }
                l.headers.put("Cookie", ck.length() > 0 ? ck.toString() : cookie);
                l.headers.put("User-Agent", "Mozilla/5.0 115Browser/35.6.0.3");
                l.headers.put("Referer", "https://115.com/");
                if (LINK_CACHE.size() > 256) LINK_CACHE.clear();
                LINK_CACHE.put(cacheKey, new String[]{l.url, l.headers.get("Cookie"),
                        String.valueOf(System.currentTimeMillis())});
                return l;
            } finally {
                resp.close();
            }
        }

        /** 旧 web 下载接口：小文件可用；新接口异常时兜底。 */
        private Link linkByWeb(JSONObject lib, Node file) throws Exception {
            String cookie = trim(lib.optString("cookie", ""));
            String pc = file.pickCode == null ? "" : file.pickCode;
            if (pc.isEmpty()) throw new IOException("115 文件缺少 pick_code");
            String url = "https://webapi.115.com/files/download?pick_code=" + enc(pc);
            JSONObject j = json("GET", url, h("Cookie", cookie,
                    "User-Agent", "Mozilla/5.0 115Browser/27.0", "Referer", "https://115.com/"), null);
            String u = "";
            if (j.has("file_url")) u = j.optString("file_url", "");
            if (u.isEmpty() && j.has("url")) u = j.optString("url", "");
            if (u.isEmpty()) {
                JSONObject data = j.optJSONObject("data");
                if (data != null) u = data.optString("url", data.optString("file_url", ""));
            }
            if (u.isEmpty()) throw new IOException("115 未返回下载地址：" + j.optString("error", j.optString("msg", "")));
            Link l = new Link();
            l.url = u;
            l.headers.put("Cookie", cookie);
            l.headers.put("User-Agent", "Mozilla/5.0 115Browser/27.0");
            l.headers.put("Referer", "https://115.com/");
            return l;
        }

        Link link(JSONObject lib, String folderId, Node file) throws Exception {
            if (cookieMode(lib)) {
                /*
                 * 2026-12 实测：webapi.115.com/files/download 对 1GB 以上文件直接报
                 * 「文件大小超出限制，请使用115电脑端下载」。新版客户端接口
                 * proapi.115.com/app/chrome/downurl 仍可用 Cookie 换下载地址，但请求/响应
                 * 要按 m115 协议加解密，并把响应 Set-Cookie 带给 CDN（只带原 Cookie 会 403）。
                 */
                try {
                    return linkByChrome(lib, file);
                } catch (Exception e) {
                    try {
                        return linkByWeb(lib, file);
                    } catch (Exception e2) {
                        throw new IOException("115 获取下载地址失败：" + e.getMessage()
                                + "；旧接口：" + e2.getMessage());
                    }
                }
            }
            String token = access(lib);
            String pc = file.pickCode == null ? "" : file.pickCode;
            if (pc.isEmpty()) pc = file.id;
            String url = "https://proapi.115.com/open/ufile/downurl?pick_code=" + enc(pc);
            JSONObject j = json("GET", url, h("Authorization", "Bearer " + token), null);
            String u = "";
            JSONObject data = j.optJSONObject("data");
            if (data != null) {
                JSONObject item = data.optJSONObject(file.id);
                if (item != null) {
                    JSONObject uo = item.optJSONObject("url");
                    u = uo != null ? uo.optString("url", "") : item.optString("file_url", "");
                }
                if (u.isEmpty()) {
                    java.util.Iterator<String> it = data.keys();
                    while (it.hasNext()) {
                        JSONObject item2 = data.optJSONObject(it.next());
                        if (item2 == null) continue;
                        JSONObject uo2 = item2.optJSONObject("url");
                        u = uo2 != null ? uo2.optString("url", "") : item2.optString("file_url", "");
                        if (!u.isEmpty()) break;
                    }
                }
            }
            if (u.isEmpty()) throw new IOException("115 未返回下载地址：" + j.optString("message", ""));
            Link l = new Link();
            l.url = u;
            l.headers.put("User-Agent", "Mozilla/5.0 115Browser/27.0");
            return l;
        }
    }

    // ------------------------------------------------------------ 天翼云盘

    /**
     * 上游参考：OpenListTeam/OpenList @ 8694677b drivers/189（Cloud189.List / Link）。
     * 我们走网页 Cookie + /api/open/file/listFiles.action 与 /api/portal/getFileInfo.action；无真实账号，靠 PanDriversSelfTest 锁契约。
     */
    private static final class TianyiDriver extends Driver {
        String defaultRoot() { return "-11"; }

        private Map<String, String> headers(JSONObject lib) {
            String cookie = trim(lib.optString("cookie", ""));
            if (cookie.isEmpty()) throw new IllegalArgumentException("天翼云盘需要粘贴浏览器 Cookie");
            return h("Cookie", cookie, "Accept", "application/json;charset=UTF-8",
                    "Referer", "https://cloud.189.cn/", "User-Agent", BROWSER_UA);
        }

        List<Node> list(JSONObject lib, String folderId) throws Exception {
            List<Node> out = new ArrayList<>();
            for (int page = 1; page <= 40; page++) {
                String url = "https://cloud.189.cn/api/open/file/listFiles.action?noCache=" + System.nanoTime()
                        + "&pageSize=100&pageNum=" + page
                        + "&mediaType=0&folderId=" + enc(folderId == null || folderId.isEmpty() ? "-11" : folderId)
                        + "&iconOption=5&orderBy=lastOpTime&descending=true";
                JSONObject j = json("GET", url, headers(lib), null);
                JSONObject ao = j.optJSONObject("fileListAO");
                if (ao == null) throw new IOException("天翼云盘：" + j.optString("res_message", "请求失败"));
                JSONArray folders = ao.optJSONArray("folderList");
                JSONArray files = ao.optJSONArray("fileList");
                int got = 0;
                if (folders != null) for (int i = 0; i < folders.length(); i++) {
                    JSONObject e = folders.optJSONObject(i);
                    if (e == null) continue;
                    Node n = new Node();
                    n.id = e.optString("id", "");
                    n.name = e.optString("name", "");
                    n.dir = true;
                    n.mtime = e.optString("lastOpTime", "");
                    out.add(n);
                    got++;
                }
                if (files != null) for (int i = 0; i < files.length(); i++) {
                    JSONObject e = files.optJSONObject(i);
                    if (e == null) continue;
                    Node n = new Node();
                    n.id = e.optString("id", "");
                    n.name = e.optString("name", "");
                    n.dir = false;
                    n.size = e.optLong("size", 0);
                    n.mtime = e.optString("lastOpTime", "");
                    out.add(n);
                    got++;
                }
                int count = ao.optInt("count", 0);
                if (got == 0 || (count > 0 && page * 100 >= count) || got < 100) break;
            }
            return out;
        }

        Link link(JSONObject lib, String folderId, Node file) throws Exception {
            String url = "https://cloud.189.cn/api/portal/getFileInfo.action?fileId=" + enc(file.id)
                    + "&noCache=" + System.nanoTime();
            JSONObject j = json("GET", url, headers(lib), null);
            String u = j.optString("downloadUrl", "");
            if (u.isEmpty()) u = j.optString("fileDownloadUrl", "");
            if (u.isEmpty()) throw new IOException("天翼云盘未返回下载地址");
            if (u.startsWith("//")) u = "https:" + u;
            else if (u.startsWith("http://")) u = "https://" + u.substring(7);
            String loc = u;
            String cookie = trim(lib.optString("cookie", ""));
            for (int i = 0; i < 2; i++) {
                try {
                    Request req = new Request.Builder().url(testApiUrl(loc)).head()
                            .header("User-Agent", BROWSER_UA)
                            .header("Cookie", cookie)
                            .header("Referer", "https://cloud.189.cn/")
                            .build();
                    Response r = NO_REDIRECT.newCall(req).execute();
                    try {
                        if (r.code() >= 300 && r.code() < 400 && r.header("Location") != null) {
                            String next = r.header("Location");
                            loc = next.startsWith("//") ? "https:" + next : next;
                        } else break;
                    } finally {
                        r.close();
                    }
                } catch (Exception ignored) {
                    break;
                }
            }
            Link l = new Link();
            l.url = loc;
            l.headers.put("User-Agent", BROWSER_UA);
            return l;
        }
    }

    // ------------------------------------------------------------ 中国移动云盘 139

    /**
     * 上游参考：OpenListTeam/OpenList @ 8694677b drivers/139（Yun139.List / Link / getLink / requestRoute）。
     * 签名头（Mcloud-Sign、X-Yun-*）与路由策略与上游对齐；无真实账号，靠 PanDriversSelfTest 锁契约。
     */
    private static final class Mobile139Driver extends Driver {
        String defaultRoot() { return "/"; }

        private String auth(JSONObject lib) {
            String a = trim(lib.optString("accessToken", ""));
            if (a.isEmpty()) throw new IllegalArgumentException("中国移动云盘需要粘贴 Authorization");
            if (a.toLowerCase(Locale.ROOT).startsWith("basic ")) a = a.substring(6).trim();
            return a;
        }

        private String account(String auth) throws Exception {
            String s = new String(Base64.getDecoder().decode(auth), StandardCharsets.UTF_8);
            String[] parts = s.split(":");
            if (parts.length < 2) throw new IllegalArgumentException("Authorization 格式不正确");
            return parts[1];
        }

        private Map<String, String> signedHeaders(JSONObject lib, String body, boolean route) throws Exception {
            String auth = auth(lib);
            String ts = new SimpleDateFormat("yyyy-MM-dd HH:mm:ss", Locale.CHINA).format(new Date());
            String rand = randomStr(16);
            String sign = calSign(body, ts, rand);
            Map<String, String> h = new LinkedHashMap<>();
            h.put("Accept", "application/json, text/plain, */*");
            h.put("Authorization", "Basic " + auth);
            h.put("Content-Type", "application/json;charset=UTF-8");
            h.put("Caller", "web");
            h.put("Cms-Device", "default");
            h.put("Mcloud-Channel", "1000101");
            h.put("Mcloud-Client", "10701");
            h.put("Mcloud-Route", "001");
            h.put("Mcloud-Sign", ts + "," + rand + "," + sign);
            h.put("Mcloud-Version", "7.18.3");
            h.put("x-DeviceInfo", "||9|7.18.3|chrome|120.0.0.0|||windows 10||zh-CN|||");
            h.put("x-huawei-channelSrc", "10000034");
            h.put("x-inner-ntwk", "2");
            h.put("x-m4c-caller", "PC");
            h.put("x-m4c-src", "10002");
            h.put("x-SvcType", "1");
            h.put("X-Yun-Api-Version", "v1");
            h.put("X-Yun-App-Channel", "10000034");
            h.put("X-Yun-Channel-Source", "10000034");
            h.put("X-Yun-Client-Info", "||9|7.18.3|chrome|120.0.0.0|||windows 10||zh-CN|||");
            h.put("X-Yun-Module-Type", "100");
            h.put("X-Yun-Svc-Type", "1");
            h.put("Origin", "https://yun.139.com");
            h.put("Referer", "https://yun.139.com/w/");
            h.put("User-Agent", BROWSER_UA);
            if (!route) h.put("Inner-Hcy-Router-Https", "1");
            return h;
        }

        private String host(JSONObject lib) throws Exception {
            String ck = "139host|" + lib.optString("id", "") + "|" + lib.optString("accessToken", "");
            if (AUX.containsKey(ck)) return AUX.get(ck);
            String account = account(auth(lib));
            JSONObject body = new JSONObject()
                    .put("userInfo", new JSONObject().put("userType", 1).put("accountType", 1).put("accountName", account))
                    .put("modAddrType", 1);
            JSONObject j = json("POST", "https://user-njs.yun.139.com/user/route/qryRoutePolicy",
                    signedHeaders(lib, body.toString(), true), body.toString());
            if (!j.optBoolean("success", false)) throw new IOException("移动云盘路由失败：" + j.optString("message", ""));
            JSONArray arr = j.optJSONObject("data") == null ? null : j.optJSONObject("data").optJSONArray("routePolicyList");
            if (arr != null) for (int i = 0; i < arr.length(); i++) {
                JSONObject e = arr.optJSONObject(i);
                if (e != null && "personal".equals(e.optString("modName", ""))) {
                    String u = e.optString("httpsUrl", e.optString("httpUrl", ""));
                    if (!u.isEmpty()) {
                        AUX.put(ck, u);
                        return u;
                    }
                }
            }
            throw new IOException("移动云盘未获取到个人云地址");
        }

        private JSONObject post(JSONObject lib, String path, JSONObject body) throws Exception {
            String hurl = host(lib);
            Map<String, String> hd = signedHeaders(lib, body.toString(), false);
            return json("POST", hurl + path, hd, body.toString());
        }

        List<Node> list(JSONObject lib, String folderId) throws Exception {
            List<Node> out = new ArrayList<>();
            String cursor = "";
            for (int guard = 0; guard < 40; guard++) {
                JSONObject pageInfo = new JSONObject().put("pageCursor", cursor).put("pageSize", 100);
                JSONObject body = new JSONObject()
                        .put("imageThumbnailStyleList", new JSONArray().put("Small").put("Large"))
                        .put("orderBy", "updated_at").put("orderDirection", "DESC")
                        .put("pageInfo", pageInfo)
                        .put("parentFileId", folderId == null || folderId.isEmpty() ? "/" : folderId);
                JSONObject j = post(lib, "/file/list", body);
                if (!j.optBoolean("success", false)) throw new IOException("移动云盘：" + j.optString("message", "请求失败"));
                JSONObject data = j.optJSONObject("data");
                if (data == null) break;
                JSONArray arr = data.optJSONArray("items");
                if (arr != null) for (int i = 0; i < arr.length(); i++) {
                    JSONObject e = arr.optJSONObject(i);
                    if (e == null) continue;
                    Node n = new Node();
                    n.id = e.optString("fileId", "");
                    n.name = e.optString("name", "");
                    n.dir = "folder".equalsIgnoreCase(e.optString("type", ""));
                    n.size = e.optLong("size", 0);
                    n.mtime = e.optString("updatedAt", "");
                    out.add(n);
                }
                cursor = data.optString("nextPageCursor", "");
                // 接口末页会给 nextPageCursor: null；org.json 可能把它读成字符串 "null"，
                // 再拿它当游标请求下一页会被服务端判「游标已过期(00010020)」。
                if (cursor.isEmpty() || "null".equalsIgnoreCase(cursor)) break;
            }
            return out;
        }

        Link link(JSONObject lib, String folderId, Node file) throws Exception {
            JSONObject body = new JSONObject().put("fileId", file.id);
            JSONObject j = post(lib, "/file/getDownloadUrl", body);
            if (!j.optBoolean("success", false)) throw new IOException("移动云盘：" + j.optString("message", "获取下载地址失败"));
            JSONObject data = j.optJSONObject("data");
            String u = data == null ? "" : data.optString("cdnUrl", "");
            boolean cdnSwitch = data != null && data.optBoolean("cdnSwitch", false);
            if (u.isEmpty() || !cdnSwitch) {
                String u2 = data == null ? "" : data.optString("url", "");
                if (!u2.isEmpty() && (u.isEmpty() || !cdnSwitch)) u = u2;
            }
            if (u.isEmpty()) throw new IOException("移动云盘未返回下载地址");
            Link l = new Link();
            l.url = u;
            return l;
        }
    }

    // ------------------------------------------------------------ 迅雷云盘

    /**
     * 上游参考：OpenListTeam/OpenList @ 8694677b drivers/thunder（XunLeiCommon.List / Link；API_URL=api-pan.xunlei.com/drive/v1）。
     * 客户端头（x-device-id / x-client-id）与上游对齐；无真实账号，靠 PanDriversSelfTest 锁契约。
     */
    private static final class ThunderDriver extends Driver {
        private static final String XL_WEB_CLIENT_ID = "Xqp0kJBXWhwaTpB6";
        private static final String XL_WEB_VERSION = "1.93.56";
        private static final String XL_WEB_UA =
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) "
                        + "Chrome/159.0.0.0 Safari/537.36 Edg/159.0.0.0";
        private static final class WebCap {
            final String token;
            final long expiresAt;
            WebCap(String token, long expiresAt) { this.token = token; this.expiresAt = expiresAt; }
        }
        private static final Map<String, WebCap> WEB_CAPS = new java.util.concurrent.ConcurrentHashMap<>();

        String defaultRoot() { return ""; }

        private String deviceId(JSONObject lib) throws Exception {
            String d = trim(lib.optString("deviceId", ""));
            if (!d.isEmpty()) return d;
            /*
             * 粘贴的网页端 Token 没有随凭据保存 deviceId；如果每次启动都随机生成，
             * 重启后换设备号可能被迅雷判定 401/认证失败。按 token 派生，保证跨进程稳定。
             */
            String token = trim(lib.optString("accessToken", ""));
            if (!token.isEmpty()) return md5Hex("thunder-dev|" + token);
            String ck = "thunder-dev|" + lib.optString("id", "");
            return AUX.computeIfAbsent(ck, k -> randomHex(16));
        }

        private String access(JSONObject lib) throws Exception {
            String a = trim(lib.optString("accessToken", ""));
            if (!a.isEmpty()) return a;
            throw new IllegalArgumentException("迅雷云盘登录态缺少 accessToken，请重新登录");
        }

        private Map<String, String> apiHeaders(JSONObject lib, String action) throws Exception {
            String token = access(lib);
            String type = trim(lib.optString("tokenType", "Bearer"));
            if (type.isEmpty()) type = "Bearer";
            Map<String, String> h = new LinkedHashMap<>();
            boolean web = core.PanLogin.isXunleiWebToken(token);
            if (web) {
                // 网页端 JWT 的 aud=网页 client_id，必须配套网页端 client_id / 浏览器头 / 网页 captcha。
                h.put("user-agent", XL_WEB_UA);
                h.put("accept", "*/*");
                h.put("origin", "https://pan.xunlei.com");
                h.put("referer", "https://pan.xunlei.com/");
                h.put("x-device-id", deviceId(lib));
                h.put("x-client-id", XL_WEB_CLIENT_ID);
                h.put("Authorization", type + " " + token);
                h.put("X-Captcha-Token", webCaptcha(lib, action));
                return h;
            }
            h.put("user-agent", "ANDROID-com.xunlei.downloadprovider/8.31.0.9726 netWorkType/5G appid/40 deviceName/Xiaomi_M2004j7ac deviceModel/M2004J7AC OSVersion/12 protocolVersion/301 platformVersion/10 sdkVersion/512000 Oauth2Client/0.9 (Linux 4_14_186-perf-gddfs8vbb238b) (JAVA 0)");
            h.put("accept", "application/json;charset=UTF-8");
            h.put("x-device-id", deviceId(lib));
            h.put("x-client-id", "Xp6vsxz_7IYVw2BB");
            h.put("x-client-version", "8.31.0.9726");
            h.put("Authorization", type + " " + token);
            String cap = trim(lib.optString("captchaToken", ""));
            if (!cap.isEmpty()) h.put("X-Captcha-Token", cap);
            return h;
        }

        private String webCaptcha(JSONObject lib, String action) throws Exception {
            String token = access(lib);
            String key = token + "|" + deviceId(lib) + "|" + action;
            long now = System.currentTimeMillis();
            WebCap c = WEB_CAPS.get(key);
            if (c != null && c.expiresAt > now) return c.token;
            String cap = core.PanLogin.xunleiWebCaptchaToken(token, deviceId(lib), action);
            WEB_CAPS.put(key, new WebCap(cap, now + 4 * 60_000L));
            return cap;
        }

        private void dropWebCaptcha(JSONObject lib, String action) throws Exception {
            WEB_CAPS.remove(access(lib) + "|" + deviceId(lib) + "|" + action);
        }

        private boolean isCaptchaInvalid(JSONObject j) {
            return j != null && ("captcha_invalid".equals(j.optString("error", ""))
                    || j.optInt("error_code", 0) == 9);
        }

        /**
         * 上游业务错误（HTTP 可能是 200）：保留迅雷原始错误码/描述，让 isAuthError 能识别
         * 16/10/4121/4122 并触发 token 刷新，也避免 link() 把认证失败误报成“未返回下载地址”。
         */
        private void throwIfError(JSONObject j) throws IOException {
            if (j == null) return;
            String err = trim(j.optString("error", ""));
            String desc = trim(j.optString("error_description", j.optString("msg", "")));
            int code = j.optInt("error_code", 0);
            if ((!err.isEmpty() && !"success".equalsIgnoreCase(err)) || code != 0
                    || (!desc.isEmpty() && err.isEmpty())) {
                String msg = !desc.isEmpty() ? desc : err;
                if (msg.isEmpty()) msg = "请求失败";
                if (code != 0) msg += "（error_code=" + code + "）";
                throw new IOException("迅雷云盘 " + msg);
            }
        }

        /**
         * drive/v1 请求。captcha_token 有独立时效：
         *  - 网页端 JWT：丢掉内存缓存后按网页算法重新申请；
         *  - Android/OpenList 登录态（账号密码或 refresh_token）：按 OpenList
         *    RefreshCaptchaTokenAtLogin 重新申请（action 与实际请求一致），写回账号中心并重试一次。
         */
        private JSONObject driveJson(JSONObject lib, String url, String action) throws Exception {
            boolean web = core.PanLogin.isXunleiWebToken(access(lib));
            try {
                JSONObject j = json("GET", url, apiHeaders(lib, action), null);
                if (!isCaptchaInvalid(j)) return j;
            } catch (IOException e) {
                // 迅雷 upstream 对 captcha_invalid 实际会返回 HTTP 400（JSON 体），
                // text() 会先抛 IOException；这里同样视为验证码失效并刷新重试。
                String m = e.getMessage() == null ? "" : e.getMessage();
                if (!m.contains("captcha_invalid") && !m.contains("\"error_code\":9")) throw e;
            }
            if (web) {
                dropWebCaptcha(lib, action);
                return json("GET", url, apiHeaders(lib, action), null);
            }
            String fresh = core.PanLogin.xunleiLoginCaptchaToken(access(lib), deviceId(lib),
                    trim(lib.optString("userId", "")), action,
                    trim(lib.optString("captchaToken", "")));
            lib.put("captchaToken", fresh);
            core.PanAccounts.updateXunleiCaptchaToken(fresh);
            return json("GET", url, apiHeaders(lib, action), null);
        }

        List<Node> list(JSONObject lib, String folderId) throws Exception {
            List<Node> out = new ArrayList<>();
            String pageToken = "";
            for (int guard = 0; guard < 40; guard++) {
                String url = "https://api-pan.xunlei.com/drive/v1/files?space=" + enc(trim(lib.optString("space", "")))
                        + "&__type=drive&refresh=true&__sync=true&parent_id=" + enc(folderId == null ? "" : folderId)
                        + "&page_token=" + enc(pageToken)
                        + "&with_audit=true&limit=100"
                        + "&filters=" + enc("{\"phase\":{\"eq\":\"PHASE_TYPE_COMPLETE\"},\"trashed\":{\"eq\":false}}");
                JSONObject j = driveJson(lib, url, "GET:/drive/v1/files");
                throwIfError(j);
                JSONArray arr = j.optJSONArray("files");
                if (arr == null || arr.length() == 0) break;
                for (int i = 0; i < arr.length(); i++) {
                    JSONObject e = arr.optJSONObject(i);
                    if (e == null) continue;
                    Node n = new Node();
                    n.id = e.optString("id", "");
                    n.name = e.optString("name", "");
                    n.dir = "drive#folder".equals(e.optString("kind", ""));
                    n.size = parseLong(e.optString("size", "0"));
                    n.mtime = e.optString("modified_time", "");
                    out.add(n);
                }
                pageToken = j.optString("next_page_token", "");
                if (pageToken.isEmpty() || arr.length() < 100) break;
            }
            return out;
        }

        Link link(JSONObject lib, String folderId, Node file) throws Exception {
            String url = "https://api-pan.xunlei.com/drive/v1/files/" + enc(file.id)
                    + "?space=" + enc(trim(lib.optString("space", "")));
            JSONObject j = driveJson(lib, url, "GET:/drive/v1/files/" + file.id);
            throwIfError(j);
            /*
             * 优先用媒体直链（OpenList「视频URL / use_video_url」同款）：
             * 迅雷对非会员的下载直链 web_content_link 限速，但在线播放的
             * medias[].link.url 不限速；取不到媒体链再回退下载直链。
             */
            String u = "";
            long mediaSize = 0L;
            JSONArray medias = j.optJSONArray("medias");
            if (medias != null) for (int i = 0; i < medias.length(); i++) {
                JSONObject m = medias.optJSONObject(i);
                JSONObject lk = m == null ? null : m.optJSONObject("link");
                if (lk != null && !lk.optString("url", "").isEmpty()) {
                    u = lk.optString("url");
                    long ms = parseLong(m.optString("file_size", "0"));
                    if (ms > 0) mediaSize = ms;
                    break;
                }
            }
            if (u.isEmpty()) u = j.optString("web_content_link", "");
            if (u.isEmpty()) throw new IOException("迅雷云盘未返回下载地址");
            Link l = new Link();
            l.url = u;
            // medias 里可能是清晰度降低后的转码文件（如免会员只拿到 720P），
            // 它的实际长度小于列表里的原始文件大小；必须用该媒体项的 file_size，
            // 否则 Content-Length / Range 会按原始大小返回，越过转码文件末尾就 416。
            l.size = mediaSize > 0 ? mediaSize : Math.max(0L, file.size);
            l.headers.put("User-Agent", "Dalvik/2.1.0 (Linux; U; Android 12; M2004J7AC Build/SP1A.210812.016)");
            return l;
        }
    }

    // ------------------------------------------------------------ 光鸭云盘

    /**
     * 上游参考：OpenListTeam/OpenList @ 8694677b drivers/guangyapan（GuangYaPan.List / Link / requestVerificationID）。
     * 端点 api.guangyapan.com 与上游一致；无真实账号，靠 PanDriversSelfTest 锁契约。
     */
    private static final class GuangyaDriver extends Driver {
        String defaultRoot() { return ""; }

        private String deviceId(JSONObject lib) {
            String d = trim(lib.optString("deviceId", ""));
            if (!d.isEmpty()) return d;
            return AUX.computeIfAbsent("guangya-dev|" + lib.optString("id", ""), k -> randomHex(16));
        }

        private String access(JSONObject lib) {
            String a = trim(lib.optString("accessToken", ""));
            if (!a.isEmpty()) return a;
            throw new IllegalArgumentException("光鸭云盘登录态缺少 accessToken，请重新登录");
        }

        private Map<String, String> apiHeaders(JSONObject lib) throws Exception {
            Map<String, String> h = new LinkedHashMap<>();
            h.put("Accept", "application/json, text/plain, */*");
            h.put("Content-Type", "application/json");
            h.put("Authorization", "Bearer " + access(lib));
            h.put("Did", deviceId(lib));
            h.put("Dt", "4");
            h.put("Origin", "https://www.guangyapan.com");
            h.put("Referer", "https://www.guangyapan.com/");
            h.put("User-Agent", BROWSER_UA);
            return h;
        }

        List<Node> list(JSONObject lib, String folderId) throws Exception {
            List<Node> out = new ArrayList<>();
            int total = -1;
            for (int page = 0; page < 40; page++) {
                JSONObject body = new JSONObject()
                        .put("parentId", folderId == null ? "" : folderId)
                        .put("page", page).put("pageSize", 100)
                        .put("orderBy", 3).put("sortType", 1);
                JSONObject j = json("POST", "https://api.guangyapan.com/userres/v1/file/get_file_list",
                        apiHeaders(lib), body.toString());
                int code = j.optInt("code", 0);
                String msg = trim(j.optString("msg", ""));
                if (code != 0 && !"success".equalsIgnoreCase(msg)) throw new IOException("光鸭云盘：" + msg);
                JSONObject data = j.optJSONObject("data");
                JSONArray arr = data == null ? null : data.optJSONArray("list");
                if (arr == null || arr.length() == 0) break;
                for (int i = 0; i < arr.length(); i++) {
                    JSONObject e = arr.optJSONObject(i);
                    if (e == null) continue;
                    Node n = new Node();
                    n.id = e.optString("fileId", "");
                    n.name = e.optString("fileName", "");
                    n.dir = e.optInt("resType", 1) == 2;
                    n.size = e.optLong("fileSize", 0);
                    long ut = e.optLong("utime", 0);
                    n.mtime = ut > 0 ? iso(ut * 1000L) : "";
                    out.add(n);
                }
                if (total < 0) total = data.optInt("total", -1);
                if (arr.length() < 100 || (total > 0 && out.size() >= total)) break;
            }
            return out;
        }

        Link link(JSONObject lib, String folderId, Node file) throws Exception {
            JSONObject body = new JSONObject().put("fileId", file.id);
            JSONObject j = json("POST", "https://api.guangyapan.com/userres/v1/get_res_download_url",
                    apiHeaders(lib), body.toString());
            JSONObject data = j.optJSONObject("data");
            String u = data == null ? "" : data.optString("signedURL", "");
            if (u.isEmpty()) u = data == null ? "" : data.optString("signedUrl", "");
            if (u.isEmpty()) u = data == null ? "" : data.optString("downloadUrl", "");
            if (u.isEmpty()) throw new IOException("光鸭云盘未返回下载地址");
            Link l = new Link();
            l.url = u;
            return l;
        }
    }

    // ------------------------------------------------------------ HTTP / 工具

    /**
     * 测试用：把各家官方 API host 重写到本地 mock（-Dmeow.test.panApiBase.<provider>=http://127.0.0.1:port/<provider>）。
     * 生产未设置系统属性时原样返回；这样无账号也能对「请求头/路径/响应字段/直链解析」做行为级对齐测试。
     */
    private static final String TEST_API_BASE_PROP = "meow.test.panApiBase.";
    private static final String[][] TEST_API_HOSTS = {
            {"pan.baidu.com", "baidu"},
            {"drive.quark.cn", "quark"},
            {"open-api-drive.quark.cn", "quark"},
            {"pc-api.uc.cn", "uc"},
            {"openapi.alipan.com", "aliyun"},
            {"open-api.123pan.com", "pan123"},
            {"webapi.115.com", "pan115"},
            {"proapi.115.com", "pan115"},
            {"cloud.189.cn", "tianyi"},
            {"user-njs.yun.139.com", "mobile139"},
            {"api-pan.xunlei.com", "thunder"},
            {"api.guangyapan.com", "guangya"},
    };

    static String testApiUrl(String url) {
        if (url == null) return null;
        int sep = url.indexOf("://");
        if (sep < 0) return url;
        int slash = url.indexOf('/', sep + 3);
        String host = slash < 0 ? url.substring(sep + 3) : url.substring(sep + 3, slash);
        String rest = slash < 0 ? "" : url.substring(slash);
        for (String[] pair : TEST_API_HOSTS) {
            if (!host.equalsIgnoreCase(pair[0])) continue;
            String base = System.getProperty(TEST_API_BASE_PROP + pair[1], "").trim();
            if (base.isEmpty()) return url;
            while (base.endsWith("/")) base = base.substring(0, base.length() - 1);
            return base + rest;
        }
        return url;
    }

    private static JSONObject json(String method, String url, Map<String, String> headers, String body)
            throws Exception {
        String text = text(method, url, headers, body);
        if (text == null) return new JSONObject();
        String t = text.trim();
        if (t.isEmpty()) return new JSONObject();
        try {
            return new JSONObject(t);
        } catch (Exception e) {
            throw new IOException("返回不是 JSON：" + t.substring(0, Math.min(180, t.length())));
        }
    }

    private static String text(String method, String url, Map<String, String> headers, String body)
            throws Exception {
        Request.Builder rb = new Request.Builder().url(testApiUrl(url));
        if (headers != null) {
            for (Map.Entry<String, String> e : headers.entrySet()) {
                if (e.getKey() != null && e.getValue() != null) rb.header(e.getKey(), e.getValue());
            }
        }
        String m = method == null ? "GET" : method.toUpperCase(Locale.ROOT);
        if ("GET".equals(m) || "HEAD".equals(m)) {
            rb.method(m, null);
        } else {
            MediaType ct = JSON_TYPE;
            String type = headers == null ? null : headers.get("Content-Type");
            if (type == null && headers != null) type = headers.get("content-type");
            if (type != null && type.toLowerCase(Locale.ROOT).contains("x-www-form-urlencoded")) ct = FORM_TYPE;
            rb.method(m, RequestBody.create(ct, body == null ? "" : body));
        }
        Response resp = CLIENT.newCall(rb.build()).execute();
        try {
            ResponseBody rbBody = resp.body();
            String s = rbBody == null ? "" : rbBody.string();
            if (!resp.isSuccessful()) {
                throw new IOException("HTTP " + resp.code() + " " + s.substring(0, Math.min(200, s.length())));
            }
            return s;
        } finally {
            resp.close();
        }
    }

    private static Map<String, String> h(String... kv) {
        Map<String, String> m = new LinkedHashMap<>();
        for (int i = 0; i + 1 < kv.length; i += 2) m.put(kv[i], kv[i + 1]);
        return m;
    }

    private static String trim(String s) {
        return s == null ? "" : s.trim();
    }

    private static String enc(String s) {
        try {
            return URLEncoder.encode(s == null ? "" : s, "UTF-8").replace("+", "%20");
        } catch (Exception e) {
            return s == null ? "" : s;
        }
    }

    private static String cleanRel(String rel) {
        String s = rel == null ? "" : rel.replace('\\', '/').trim();
        while (s.startsWith("/")) s = s.substring(1);
        while (s.endsWith("/")) s = s.substring(0, s.length() - 1);
        for (String seg : s.split("/")) {
            if ("..".equals(seg)) throw new IllegalArgumentException("path must not contain '..'");
        }
        return s;
    }

    private static String joinRel(String parent, String name) {
        if (parent == null || parent.isEmpty()) return name;
        return parent + "/" + name;
    }

    private static long parseLong(String s) {
        try {
            return Long.parseLong(trim(s));
        } catch (Exception e) {
            return 0;
        }
    }

    private static String iso(long millis) {
        SimpleDateFormat f = new SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss'Z'", Locale.US);
        f.setTimeZone(TimeZone.getTimeZone("UTC"));
        return f.format(new Date(millis));
    }

    private static String mimeOf(String name) {
        String n = name == null ? "" : name.toLowerCase(Locale.ROOT);
        if (n.endsWith(".mp4") || n.endsWith(".m4v")) return "video/mp4";
        if (n.endsWith(".mkv")) return "video/x-matroska";
        if (n.endsWith(".webm")) return "video/webm";
        if (n.endsWith(".ts")) return "video/mp2t";
        if (n.endsWith(".mov")) return "video/quicktime";
        if (n.endsWith(".avi")) return "video/x-msvideo";
        if (n.endsWith(".flv")) return "video/x-flv";
        if (n.endsWith(".m3u8")) return "application/vnd.apple.mpegurl";
        return "application/octet-stream";
    }

    private static String md5Hex(String s) throws Exception {
        MessageDigest md = MessageDigest.getInstance("MD5");
        byte[] d = md.digest((s == null ? "" : s).getBytes(StandardCharsets.UTF_8));
        StringBuilder sb = new StringBuilder();
        for (byte b : d) sb.append(String.format("%02x", b & 0xff));
        return sb.toString();
    }

    private static String randomStr(int len) {
        String chars = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
        Random r = new Random();
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < len; i++) sb.append(chars.charAt(r.nextInt(chars.length())));
        return sb.toString();
    }

    private static String randomHex(int bytes) {
        byte[] b = new byte[bytes];
        new Random().nextBytes(b);
        StringBuilder sb = new StringBuilder();
        for (byte x : b) sb.append(String.format("%02x", x & 0xff));
        return sb.toString();
    }

    /** 移动云盘的 Mcloud-Sign：body 先按 JavaScript encodeURIComponent 编码，字符排序再 Base64。 */
    private static String calSign(String body, String ts, String rand) throws Exception {
        String encoded = enc(body)
                .replace("+", "%20")
                .replace("%21", "!")
                .replace("%27", "'")
                .replace("%28", "(")
                .replace("%29", ")")
                .replace("%2A", "*")
                .replace("%7E", "~");
        char[] chars = encoded.toCharArray();
        Arrays.sort(chars);
        String sorted = new String(chars);
        String b64 = Base64.getEncoder().encodeToString(sorted.getBytes(StandardCharsets.UTF_8));
        String res = md5Hex(b64) + md5Hex(ts + ":" + rand);
        return md5Hex(res).toUpperCase(Locale.ROOT);
    }
}