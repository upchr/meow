package core;

import com.sun.net.httpserver.Headers;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import org.json.JSONArray;
import org.json.JSONObject;

import java.io.IOException;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Base64;
import java.util.Map;
import java.util.concurrent.Executors;

/**
 * 网盘片库驱动的无账号契约自测（仓库没有 JUnit，这里用 main + 退出码）。
 *
 * <p>用本地 HttpServer + meow.test.panApiBase.&lt;provider&gt; 覆盖，对 10 家 Provider 验证：
 * 列根目录、取播放直链、关键鉴权/请求头、常见错误码映射；同时覆盖 115 m115 加解密换链和
 * 夸克大视频转码流分支。响应字段结构对照 OpenList @ 8694677b（见
 * site/docs/dev/library-cache.md「网盘驱动上游对照」）。
 *
 * <p>运行（在 server/host 下，先 build.bat）：
 * <pre>
 * javac -encoding UTF-8 -cp "classes;libs/*" -d test-fixtures/classes test-fixtures/PanDriversSelfTest.java
 * java -cp "classes;test-fixtures/classes;libs/*" core.PanDriversSelfTest
 * </pre>
 * Linux 用冒号分隔 classpath；JDK 17 若提示找不到 com.sun.net.httpserver 加 --add-modules jdk.httpserver。
 */
public final class PanDriversSelfTest {

    private static int failed = 0;
    private static int port = 0;
    private static volatile String failProvider = "";
    private static volatile boolean chromeAttempted = false;

    private static final String[] PROVIDERS = {
            "baidu", "quark", "uc", "aliyun", "pan123", "pan115",
            "tianyi", "mobile139", "thunder", "guangya"
    };

    public static void main(String[] args) throws Exception {
        Path dir = Files.createTempDirectory("meow-pan-drivers-selftest");
        System.setProperty("meow.data", dir.toString());
        HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        port = server.getAddress().getPort();
        server.createContext("/", PanDriversSelfTest::handle);
        server.setExecutor(Executors.newCachedThreadPool());
        server.start();
        try {
            writeCredentials();
            setApiBases();
            check("testApiUrl rewrites official host",
                    PanLibrary.testApiUrl("https://drive.quark.cn/1/clouddrive/file/sort?x=1")
                            .equals(base("/quark/1/clouddrive/file/sort?x=1")));
            String oldQuark = System.getProperty("meow.test.panApiBase.quark");
            System.clearProperty("meow.test.panApiBase.quark");
            check("testApiUrl keeps original when property missing",
                    "https://drive.quark.cn/1/clouddrive/file/sort"
                            .equals(PanLibrary.testApiUrl("https://drive.quark.cn/1/clouddrive/file/sort")));
            System.setProperty("meow.test.panApiBase.quark", oldQuark);

            for (String p : PROVIDERS) successSuite(p);
            quarkBigVideoPlay();
            quarkOpenSuite();
            thunderCaptchaSuite();
            for (String p : PROVIDERS) errorSuite(p);
        } finally {
            server.stop(0);
        }
        if (failed > 0) {
            System.err.println("PanDriversSelfTest FAILED: " + failed);
            System.exit(1);
        }
        System.out.println("PanDriversSelfTest OK (" + PROVIDERS.length + " providers)");
    }

    private static void writeCredentials() throws Exception {
        JSONObject root = new JSONObject();
        root.put("baidu", entry("BDUSS=test; STOKEN=test"));
        root.put("quark", entry("__pus=test; __puus=test"));
        root.put("uc", entry("__pus=test; __puus=test"));
        JSONObject ali = new JSONObject()
                .put("oauth", new JSONObject().put("access_token", "ali_token"))
                .put("drive", new JSONObject().put("drive_id", "drive-1"));
        root.put("ali", entry(ali.toString()));
        root.put("cloud123", entry("123_token"));
        root.put("pan115", entry("UID=test; CID=test"));
        root.put("cloud189", entry("COOKIE_LOGIN_USER=test"));
        String basic = Base64.getEncoder().encodeToString("user:acct".getBytes(StandardCharsets.UTF_8));
        root.put("mobile139", entry(basic));
        root.put("xunlei", entry("thunder_token"));
        root.put("guangya", entry("guangya_token"));
        check("vault write", PanVault.write(root));
    }

    private static JSONObject entry(String raw) throws Exception {
        return new JSONObject().put("cookie", raw).put("at", System.currentTimeMillis());
    }

    private static void setApiBases() {
        for (String p : PROVIDERS) {
            System.setProperty("meow.test.panApiBase." + p, base("/" + p));
        }
    }

    private static String base(String path) {
        return "http://127.0.0.1:" + port + path;
    }

    private static JSONObject lib(String provider, String idSuffix) throws Exception {
        return new JSONObject()
                .put("id", "self-" + provider + (idSuffix == null ? "" : "-" + idSuffix))
                .put("name", provider)
                .put("type", "pan")
                .put("provider", provider)
                .put("base", "pan://" + provider + "/");
    }

    private static void successSuite(String provider) throws Exception {
        JSONObject lib = lib(provider, "ok");
        JSONObject listed = PanLibrary.browse(lib, "");
        check(provider + " browse dirs", hasName(listed.optJSONArray("dirs"), "FolderA"));
        check(provider + " browse files", hasName(listed.optJSONArray("files"), "Video.mp4"));
        if ("pan115".equals(provider)) chromeAttempted = false;
        PanLibrary.Link link = PanLibrary.link(lib, "Video.mp4");
        check(provider + " link url", expectedUrl(provider).equals(link.url));
        checkHeaders(provider, link);
        if ("thunder".equals(provider)) {
            // 免会员拿到的可能是转码后的 720P 媒体链，长度小于原文件；
            // 流代理的 Range/Content-Length 必须以媒体项的 file_size 为准。
            check("thunder media size uses file_size", link.size == 1000L);
            PanLibrary.Link fallback = PanLibrary.link(lib, "OnlyDownload.mp4");
            check("thunder media fallback",
                    "http://cdn/thunder-download.mp4".equals(fallback.url));
            check("thunder download fallback uses file size", fallback.size == 2345L);
        }
    }

    private static void checkHeaders(String provider, PanLibrary.Link link) {
        Map<String, String> h = link.headers;
        switch (provider) {
            case "baidu":
                check("baidu link cookie", contains(h.get("Cookie"), "BDUSS="));
                check("baidu link ua", "pan.baidu.com".equals(h.get("User-Agent")));
                check("baidu link referer", contains(h.get("Referer"), "pan.baidu.com"));
                break;
            case "quark":
                check("quark link cookie", contains(h.get("Cookie"), "__puus=test"));
                check("quark link ua", contains(h.get("User-Agent"), "quark-cloud-drive"));
                check("quark link referer", contains(h.get("Referer"), "pan.quark.cn"));
                break;
            case "uc":
                check("uc link cookie", contains(h.get("Cookie"), "__puus=test"));
                check("uc link ua", contains(h.get("User-Agent"), "uc-cloud-drive"));
                check("uc link referer", contains(h.get("Referer"), "drive.uc.cn"));
                break;
            case "aliyun":
                check("aliyun link referer", contains(h.get("Referer"), "alipan.com"));
                break;
            case "pan115":
                check("pan115 link cookie", contains(h.get("Cookie"), "UID=test"));
                check("pan115 link ua", contains(h.get("User-Agent"), "115Browser"));
                check("pan115 chrome attempted before fallback", chromeAttempted);
                break;
            case "tianyi":
                check("tianyi link ua", contains(h.get("User-Agent"), "Mozilla/"));
                break;
            case "thunder":
                check("thunder link ua", contains(h.get("User-Agent"), "Dalvik"));
                break;
            default:
                break;
        }
    }

    private static String expectedUrl(String provider) {
        switch (provider) {
            case "baidu": return "http://cdn/baidu-video.mp4";
            case "quark": return "http://cdn/quark-download.mp4";
            case "uc": return "http://cdn/uc-download.mp4";
            case "aliyun": return "http://cdn/ali-video.mp4";
            case "pan123": return "http://cdn/123-video.mp4";
            case "pan115": return "http://cdn/115-web.mp4";
            case "tianyi": return base("/tianyi/final.mp4");
            case "mobile139": return "http://cdn/139-video.mp4";
            case "thunder": return "http://cdn/thunder-media.mp4";
            case "guangya": return "http://cdn/guangya-video.mp4";
            default: return "";
        }
    }

    private static void quarkBigVideoPlay() throws Exception {
        PanLibrary.Link link = PanLibrary.link(lib("quark", "ok"), "Big.mp4");
        check("quark big video uses play stream", "http://cdn/quark-play.mp4".equals(link.url));
        check("quark play keeps cookie", contains(link.headers.get("Cookie"), "__puus=test"));
    }

    private static void quarkOpenSuite() throws Exception {
        JSONObject root = PanVault.read();
        JSONObject old = root.optJSONObject("quark");
        String oldProp = System.getProperty("meow.test.panTokenUrl.quarkOnline");
        try {
            String raw = new JSONObject()
                    .put("access_token", "old_at")
                    .put("refresh_token", "old_rt")
                    .toString();
            root.put("quark", entry(raw));
            check("quark open vault write", PanVault.write(root));
            System.setProperty("meow.test.panTokenUrl.quarkOnline", base("/quark/renewapi"));
            JSONObject lib = lib("quark", "open");
            JSONObject listed = PanLibrary.browse(lib, "");
            check("quark open browse dirs", hasName(listed.optJSONArray("dirs"), "FolderA"));
            check("quark open browse files", hasName(listed.optJSONArray("files"), "Video.mp4"));
            PanLibrary.Link link = PanLibrary.link(lib, "Video.mp4");
            check("quark open link url", "http://cdn/quark-open-video.mp4".equals(link.url));
            check("quark open link cookie", contains(link.headers.get("Cookie"), "x_pan_client_id=app-from-refresh")
                    && contains(link.headers.get("Cookie"), "x_pan_access_token=new_at"));
            JSONObject saved = new JSONObject(PanVault.read().optJSONObject("quark").optString("cookie"));
            check("quark open refresh stored", "new_rt".equals(saved.optString("refresh_token"))
                    && "app-from-refresh".equals(saved.optString("app_id"))
                    && "sign-from-refresh".equals(saved.optString("sign_key")));
        } finally {
            root = PanVault.read();
            if (old != null) root.put("quark", old);
            PanVault.write(root);
            if (oldProp == null) System.clearProperty("meow.test.panTokenUrl.quarkOnline");
            else System.setProperty("meow.test.panTokenUrl.quarkOnline", oldProp);
        }
    }

    private static void thunderCaptchaSuite() throws Exception {
        JSONObject root = PanVault.read();
        JSONObject old = root.optJSONObject("xunlei");
        String oldProp = System.getProperty("meow.test.panLoginBase.xunlei");
        try {
            JSONObject tr = new JSONObject()
                    .put("access_token", "thunder_cap_token")
                    .put("refresh_token", "cap-rt")
                    .put("expires_at", System.currentTimeMillis() + 3_600_000L)
                    .put("user_id", "u-cap");
            String raw = new JSONObject()
                    .put("token_resp", tr)
                    .put("deviceid", "0123456789abcdef0123456789abcdef")
                    .put("captchaToken", "old-cap")
                    .put("userId", "u-cap")
                    .toString();
            root.put("xunlei", entry(raw));
            check("thunder captcha vault write", PanVault.write(root));
            System.setProperty("meow.test.panLoginBase.xunlei", base("/xluser"));
            JSONObject lib = lib("thunder", "cap");
            JSONObject listed = PanLibrary.browse(lib, "");
            check("thunder captcha refresh browses", hasName(listed.optJSONArray("files"), "Video.mp4"));
            JSONObject saved = new JSONObject(PanVault.read().optJSONObject("xunlei").optString("cookie"));
            check("thunder captcha refresh persisted", "cap-new".equals(saved.optString("captchaToken")));
            JSONObject applied = PanAccounts.apply(lib);
            check("thunder captcha refresh in account center",
                    "cap-new".equals(applied.optString("captchaToken")));
            check("thunder account user id preserved", "u-cap".equals(applied.optString("userId")));
            PanLibrary.Link link = PanLibrary.link(lib, "Video.mp4");
            check("thunder captcha refresh link", "http://cdn/thunder-media.mp4".equals(link.url));
        } finally {
            root = PanVault.read();
            if (old != null) root.put("xunlei", old);
            else root.remove("xunlei");
            PanVault.write(root);
            if (oldProp == null) System.clearProperty("meow.test.panLoginBase.xunlei");
            else System.setProperty("meow.test.panLoginBase.xunlei", oldProp);
        }
    }

    private static void errorSuite(String provider) throws Exception {
        failProvider = provider;
        try {
            PanLibrary.browse(lib(provider, "err"), "");
            check(provider + " error should fail", false);
        } catch (Exception e) {
            String msg = String.valueOf(e.getMessage());
            check(provider + " error mapped (" + msg + ")", msg.contains(errorNeedle(provider)));
        } finally {
            failProvider = "";
        }
    }

    private static String errorNeedle(String provider) {
        switch (provider) {
            case "baidu": return "errno=-6";
            case "quark":
            case "uc": return "需要登录";
            case "aliyun": return "AccessTokenInvalid";
            case "pan123": return "token expired";
            case "pan115": return "HTTP 401";
            case "tianyi": return "登录过期";
            case "mobile139": return "路由失败";
            case "thunder": return "token expired";
            case "guangya": return "token expired";
            default: return "";
        }
    }

    // ------------------------------------------------------------ mock server

    private static void handle(HttpExchange ex) throws IOException {
        try {
            String path = ex.getRequestURI().getPath();
            String rawQuery = ex.getRequestURI().getRawQuery();
            String[] parts = path.split("/", 3);
            String provider = parts.length > 1 ? parts[1] : "";
            String rest = parts.length > 2 ? "/" + parts[2] : "/";
            String method = ex.getRequestMethod();
            String body = new String(ex.getRequestBody().readAllBytes(), StandardCharsets.UTF_8);
            if (provider.equals(failProvider)) {
                failResponse(ex, provider, rest, method);
                return;
            }
            switch (provider) {
                case "baidu": baidu(ex, rest, rawQuery); break;
                case "quark":
                case "uc": quark(ex, provider, rest, body); break;
                case "aliyun": aliyun(ex, rest, body); break;
                case "pan123": pan123(ex, rest); break;
                case "pan115": pan115(ex, rest, method, body); break;
                case "tianyi": tianyi(ex, rest, method); break;
                case "mobile139": mobile139(ex, rest, body); break;
                case "thunder": thunder(ex, rest); break;
                case "xluser": xluser(ex, rest, body); break;
                case "guangya": guangya(ex, rest, body); break;
                default: sendJson(ex, 404, "{\"error\":\"not found\"}");
            }
        } catch (Throwable t) {
            t.printStackTrace();
            sendJson(ex, 500, "{\"error\":\"mock exception\"}");
        }
    }

    private static void baidu(HttpExchange ex, String rest, String query) throws Exception {
        String ck = header(ex, "Cookie");
        if (!contains(ck, "BDUSS=test")) {
            sendJson(ex, 400, "{\"errno\":-1,\"errmsg\":\"missing cookie\"}");
            return;
        }
        if (rest.equals("/api/loginStatus")) {
            sendJson(ex, 200, "{\"login_info\":{\"bdstoken\":\"bdt\",\"uk\":123,\"vip_type\":0}}");
        } else if (rest.equals("/api/gettemplatevariable")) {
            sendJson(ex, 200, "{\"errno\":0,\"result\":{\"bdstoken\":\"bdt\","
                    + "\"sign1\":\"abc\",\"sign2\":\"function s(){}\",\"sign3\":\"key\",\"timestamp\":\"1700000000\"}}");
        } else if (rest.equals("/api/download")) {
            sendJson(ex, 200, "{\"errno\":0,\"dlink\":[{\"fs_id\":\"12\",\"dlink\":\"http://cdn/baidu-video.mp4\"}]}");
        } else if (rest.equals("/api/list")) {
            JSONObject folder = new JSONObject().put("fs_id", 11).put("server_filename", "FolderA")
                    .put("isdir", 1).put("server_mtime", 1700000000L);
            JSONObject file = new JSONObject().put("fs_id", 12).put("server_filename", "Video.mp4")
                    .put("isdir", 0).put("size", 1234).put("server_mtime", 1700000000L);
            sendJson(ex, 200, new JSONObject().put("errno", 0)
                    .put("list", new JSONArray().put(folder).put(file)).toString());
        } else if (rest.equals("/api/filemetas")) {
            sendJson(ex, 200, "{\"errno\":0,\"info\":[{\"dlink\":\"http://cdn/baidu-video.mp4\"}]}");
        } else {
            sendJson(ex, 404, "{\"errno\":-1,\"errmsg\":\"unknown\"}");
        }
    }

    private static void quark(HttpExchange ex, String provider, String rest, String body) throws Exception {
        if (rest.equals("/renewapi")) {
            String query = ex.getRequestURI().getRawQuery();
            if (!contains(query, "refresh_ui=old_rt") || !contains(query, "server_use=true")
                    || !contains(query, "driver_txt=quarkyun_oa")) {
                sendJson(ex, 200, "{\"text\":\"bad refresh request\"}");
                return;
            }
            sendJson(ex, 200, new JSONObject()
                    .put("access_token", "new_at").put("refresh_token", "new_rt")
                    .put("app_id", "app-from-refresh").put("sign_key", "sign-from-refresh")
                    .put("expires_in", 3600).toString());
            return;
        }
        if (rest.startsWith("/open/v1/")) {
            String appId = header(ex, "x-pan-client-id");
            String tm = header(ex, "x-pan-tm");
            String sig = header(ex, "x-pan-token");
            String query = ex.getRequestURI().getRawQuery();
            if (!"app-from-refresh".equals(appId) || tm.isEmpty() || sig.length() != 64
                    || !contains(query, "access_token=new_at") || !contains(query, "req_id=")) {
                sendJson(ex, 401, "{\"status\":401,\"errno\":14001,\"error_info\":\"access_token invalid\"}");
                return;
            }
            if (rest.equals("/open/v1/file/list")) {
                JSONArray files = new JSONArray()
                        .put(new JSONObject().put("fid", "d1").put("filename", "FolderA").put("file_type", "0"))
                        .put(new JSONObject().put("fid", "f1").put("filename", "Video.mp4")
                                .put("file_type", "1").put("size", 1234).put("updated_at", 1700000000000L));
                JSONObject data = new JSONObject().put("file_list", files).put("last_page", true);
                sendJson(ex, 200, new JSONObject().put("status", 200).put("errno", 0)
                        .put("data", data).toString());
            } else if (rest.equals("/open/v1/file/get_download_url")) {
                sendJson(ex, 200, "{\"status\":200,\"errno\":0,\"data\":{\"download_url\":\"http://cdn/quark-open-video.mp4\"}}");
            } else {
                sendJson(ex, 404, "{\"status\":404,\"errno\":404,\"error_info\":\"unknown\"}");
            }
            return;
        }
        String ck = header(ex, "Cookie");
        String ua = header(ex, "User-Agent");
        if (!contains(ck, "__pus=test") || !contains(ua, provider.equals("quark") ? "quark-cloud-drive" : "uc-cloud-drive")) {
            sendJson(ex, 400, "{\"code\":400,\"message\":\"missing cookie/ua\"}");
            return;
        }
        if (rest.startsWith("/1/clouddrive/file/sort")) {
            JSONArray list = new JSONArray()
                    .put(new JSONObject().put("fid", "d1").put("file_name", "FolderA"))
                    .put(new JSONObject().put("fid", "f1").put("file_name", "Video.mp4")
                            .put("file", true).put("size", 1234).put("updated_at", 1700000000000L))
                    .put(new JSONObject().put("fid", "f2").put("file_name", "Big.mp4")
                            .put("file", true).put("size", 200L * 1024 * 1024).put("updated_at", 1700000000000L));
            JSONObject data = new JSONObject().put("list", list);
            sendJson(ex, 200, new JSONObject().put("code", 0).put("status", 200)
                    .put("data", data).put("metadata", new JSONObject().put("_total", 3)).toString());
        } else if (rest.startsWith("/1/clouddrive/file/download")) {
            String url = provider.equals("quark") ? "http://cdn/quark-download.mp4" : "http://cdn/uc-download.mp4";
            JSONArray data = new JSONArray().put(new JSONObject().put("download_url", url));
            sendJson(ex, 200, new JSONObject().put("code", 0).put("data", data).toString());
        } else if (rest.startsWith("/1/clouddrive/file/v2/play")) {
            JSONObject video = new JSONObject().put("resolution", "high")
                    .put("video_info", new JSONObject().put("url", "http://cdn/quark-play.mp4").put("format", "mp4"));
            JSONObject data = new JSONObject().put("video_list", new JSONArray().put(video));
            sendJson(ex, 200, new JSONObject().put("code", 0).put("data", data).toString());
        } else if (rest.equals("/1/clouddrive/config")) {
            sendJson(ex, 200, "{\"code\":0}");
        } else {
            sendJson(ex, 404, "{\"code\":404,\"message\":\"unknown\"}");
        }
    }

    private static void aliyun(HttpExchange ex, String rest, String body) throws Exception {
        if (!contains(header(ex, "Authorization"), "Bearer ali_token")) {
            sendJson(ex, 401, "{\"code\":\"AccessTokenInvalid\",\"message\":\"missing bearer\"}");
            return;
        }
        if (rest.equals("/adrive/v1.0/user/getDriveInfo")) {
            sendJson(ex, 200, "{\"default_drive_id\":\"drive-1\"}");
        } else if (rest.equals("/adrive/v1.0/openFile/list")) {
            JSONArray items = new JSONArray()
                    .put(new JSONObject().put("file_id", "d1").put("name", "FolderA").put("type", "folder"))
                    .put(new JSONObject().put("file_id", "f1").put("name", "Video.mp4")
                            .put("type", "file").put("size", 1234).put("updated_at", "2026-01-01T00:00:00Z"));
            sendJson(ex, 200, new JSONObject().put("items", items).put("next_marker", "").toString());
        } else if (rest.equals("/adrive/v1.0/openFile/getDownloadUrl")) {
            sendJson(ex, 200, "{\"url\":\"http://cdn/ali-video.mp4\"}");
        } else {
            sendJson(ex, 404, "{\"code\":\"NotFound\",\"message\":\"unknown\"}");
        }
    }

    private static void pan123(HttpExchange ex, String rest) throws Exception {
        if (!contains(header(ex, "authorization"), "Bearer 123_token")
                || !contains(header(ex, "platform"), "open_platform")) {
            sendJson(ex, 401, "{\"code\":401,\"message\":\"missing auth\"}");
            return;
        }
        if (rest.equals("/api/v2/file/list")) {
            JSONArray files = new JSONArray()
                    .put(new JSONObject().put("fileId", 1).put("filename", "FolderA").put("type", 1))
                    .put(new JSONObject().put("fileId", 2).put("filename", "Video.mp4")
                            .put("type", 0).put("size", 1234));
            sendJson(ex, 200, new JSONObject().put("code", 0)
                    .put("data", new JSONObject().put("fileList", files).put("lastFileId", 0)).toString());
        } else if (rest.startsWith("/api/v1/file/download_info")) {
            sendJson(ex, 200, "{\"code\":0,\"data\":{\"downloadUrl\":\"http://cdn/123-video.mp4\"}}");
        } else {
            sendJson(ex, 404, "{\"code\":404,\"message\":\"unknown\"}");
        }
    }

    private static void pan115(HttpExchange ex, String rest, String method, String body) throws Exception {
        if (!contains(header(ex, "Cookie"), "UID=test")) {
            sendJson(ex, 400, "{\"error\":\"missing cookie\"}");
            return;
        }
        if (rest.startsWith("/files/download")) {
            sendJson(ex, 200, "{\"url\":\"http://cdn/115-web.mp4\"}");
        } else if (rest.startsWith("/files")) {
            String data = "[{\"cid\":\"d1\",\"fid\":\"\",\"ico\":\"folder\",\"n\":\"FolderA\"},"
                    + "{\"fid\":\"f1\",\"n\":\"Video.mp4\",\"s\":\"1234\",\"pc\":\"pc123\"}]";
            sendJson(ex, 200, "{\"data\":" + data + "}");
        } else if (rest.startsWith("/app/chrome/downurl")) {
            // m115 响应需要服务端私钥签名，离线 mock 无法伪造；这里验证请求确实先走新版接口，
            // 再故意让新版失败，覆盖 Driver 回退旧 web 下载接口的链路。
            chromeAttempted = body != null && body.contains("data=") && !body.contains("data=&");
            sendJson(ex, 200, "{\"state\":false,\"msg\":\"mock uses web fallback\"}");
        } else {
            sendJson(ex, 404, "{\"state\":false,\"msg\":\"unknown\"}");
        }
    }

    private static void tianyi(HttpExchange ex, String rest, String method) throws Exception {
        if (rest.equals("/redirect") && "HEAD".equals(method)) {
            ex.getResponseHeaders().set("Location", base("/tianyi/final.mp4"));
            ex.sendResponseHeaders(302, -1);
            ex.close();
            return;
        }
        if (rest.equals("/final.mp4") && "HEAD".equals(method)) {
            ex.sendResponseHeaders(200, -1);
            ex.close();
            return;
        }
        if (!contains(header(ex, "Cookie"), "COOKIE_LOGIN_USER=test")) {
            sendJson(ex, 400, "{\"res_message\":\"missing cookie\"}");
            return;
        }
        if (rest.equals("/api/open/file/listFiles.action")) {
            JSONArray folders = new JSONArray().put(new JSONObject().put("id", "d1").put("name", "FolderA").put("lastOpTime", "2026-01-01"));
            JSONArray files = new JSONArray().put(new JSONObject().put("id", "f1").put("name", "Video.mp4")
                    .put("size", 1234).put("lastOpTime", "2026-01-01"));
            JSONObject ao = new JSONObject().put("folderList", folders).put("fileList", files).put("count", 2);
            sendJson(ex, 200, new JSONObject().put("fileListAO", ao).toString());
        } else if (rest.equals("/api/portal/getFileInfo.action")) {
            sendJson(ex, 200, new JSONObject().put("fileDownloadUrl", "https://cloud.189.cn/redirect").toString());
        } else {
            sendJson(ex, 404, "{\"res_message\":\"unknown\"}");
        }
    }

    private static void mobile139(HttpExchange ex, String rest, String body) throws Exception {
        if (!contains(header(ex, "Authorization"), "Basic ")
                || !contains(header(ex, "Mcloud-Sign"), ",")) {
            sendJson(ex, 401, "{\"success\":false,\"message\":\"missing sign\"}");
            return;
        }
        if (rest.equals("/user/route/qryRoutePolicy")) {
            JSONObject policy = new JSONObject().put("modName", "personal").put("httpsUrl", base("/mobile139"));
            JSONObject data = new JSONObject().put("routePolicyList", new JSONArray().put(policy));
            sendJson(ex, 200, new JSONObject().put("success", true).put("data", data).toString());
        } else if (rest.equals("/file/list")) {
            JSONArray items = new JSONArray()
                    .put(new JSONObject().put("fileId", "d1").put("name", "FolderA").put("type", "folder"))
                    .put(new JSONObject().put("fileId", "f1").put("name", "Video.mp4")
                            .put("type", "file").put("size", 1234));
            JSONObject data = new JSONObject().put("items", items).put("nextPageCursor", "");
            sendJson(ex, 200, new JSONObject().put("success", true).put("data", data).toString());
        } else if (rest.equals("/file/getDownloadUrl")) {
            JSONObject data = new JSONObject().put("cdnUrl", "http://cdn/139-video.mp4")
                    .put("cdnSwitch", true).put("url", "http://cdn/139-fallback.mp4");
            sendJson(ex, 200, new JSONObject().put("success", true).put("data", data).toString());
        } else {
            sendJson(ex, 404, "{\"success\":false,\"message\":\"unknown\"}");
        }
    }

    private static void thunder(HttpExchange ex, String rest) throws Exception {
        String auth = header(ex, "Authorization");
        boolean capCase = contains(auth, "Bearer thunder_cap_token");
        if ((!contains(auth, "Bearer thunder_token") && !capCase)
                || header(ex, "x-device-id").isEmpty()) {
            sendJson(ex, 401, "{\"error_code\":401,\"error\":\"missing auth\"}");
            return;
        }
        if (capCase && !"cap-new".equals(header(ex, "X-Captcha-Token"))) {
            // 迅雷上游对 captcha_invalid 实际返回 HTTP 400（error_code=9）
            sendJson(ex, 400, "{\"error\":\"captcha_invalid\",\"error_code\":9}");
            return;
        }
        if (rest.equals("/drive/v1/files")) {
            JSONArray files = new JSONArray()
                    .put(new JSONObject().put("id", "d1").put("name", "FolderA").put("kind", "drive#folder"))
                    .put(new JSONObject().put("id", "f1").put("name", "Video.mp4")
                            .put("kind", "drive#file").put("size", "1234"))
                    .put(new JSONObject().put("id", "f2").put("name", "OnlyDownload.mp4")
                            .put("kind", "drive#file").put("size", "2345"));
            sendJson(ex, 200, new JSONObject().put("files", files).put("next_page_token", "").toString());
        } else if (rest.equals("/drive/v1/files/f1")) {
            sendJson(ex, 200, "{\"web_content_link\":\"http://cdn/thunder-download.mp4\","
                    + "\"medias\":[{\"file_size\":1000,\"link\":{\"url\":\"http://cdn/thunder-media.mp4\"}}]}");
        } else if (rest.equals("/drive/v1/files/f2")) {
            sendJson(ex, 200, "{\"web_content_link\":\"http://cdn/thunder-download.mp4\"}");
        } else {
            sendJson(ex, 404, "{\"error_code\":404,\"error\":\"unknown\"}");
        }
    }

    private static void xluser(HttpExchange ex, String rest, String body) throws Exception {
        if (!rest.equals("/v1/shield/captcha/init")) {
            sendJson(ex, 404, "{\"error\":\"unknown\"}");
            return;
        }
        JSONObject req = new JSONObject(body);
        JSONObject meta = req.optJSONObject("meta");
        check("thunder post-login captcha action",
                "GET:/drive/v1/files".equals(req.optString("action")));
        check("thunder post-login captcha user", meta != null
                && "u-cap".equals(meta.optString("user_id")));
        check("thunder post-login captcha headers",
                "Xp6vsxz_7IYVw2BB".equals(header(ex, "x-client-id"))
                        && "0123456789abcdef0123456789abcdef".equals(header(ex, "x-device-id")));
        sendJson(ex, 200, new JSONObject().put("captcha_token", "cap-new").toString());
    }

    private static void guangya(HttpExchange ex, String rest, String body) throws Exception {
        if (!contains(header(ex, "Authorization"), "Bearer guangya_token")
                || header(ex, "Did").isEmpty()) {
            sendJson(ex, 401, "{\"code\":401,\"msg\":\"missing auth\"}");
            return;
        }
        if (rest.equals("/userres/v1/file/get_file_list")) {
            JSONArray list = new JSONArray()
                    .put(new JSONObject().put("fileId", "d1").put("fileName", "FolderA").put("resType", 2))
                    .put(new JSONObject().put("fileId", "f1").put("fileName", "Video.mp4")
                            .put("resType", 1).put("fileSize", 1234).put("utime", 1700000000L));
            JSONObject data = new JSONObject().put("list", list).put("total", 2);
            sendJson(ex, 200, new JSONObject().put("code", 0).put("msg", "success").put("data", data).toString());
        } else if (rest.equals("/userres/v1/get_res_download_url")) {
            sendJson(ex, 200, "{\"code\":0,\"data\":{\"signedURL\":\"http://cdn/guangya-video.mp4\"}}");
        } else {
            sendJson(ex, 404, "{\"code\":404,\"msg\":\"unknown\"}");
        }
    }

    private static void failResponse(HttpExchange ex, String provider, String rest, String method) throws Exception {
        switch (provider) {
            case "baidu":
                sendJson(ex, 200, "{\"errno\":-6,\"errmsg\":\"身份认证失败\"}");
                break;
            case "quark":
            case "uc":
                sendJson(ex, 200, "{\"code\":31001,\"status\":401,\"message\":\"需要登录\"}");
                break;
            case "aliyun":
                sendJson(ex, 200, "{\"code\":\"AccessTokenInvalid\",\"message\":\"token invalid\"}");
                break;
            case "pan123":
                sendJson(ex, 200, "{\"code\":401,\"message\":\"token expired\"}");
                break;
            case "pan115":
                sendJson(ex, 401, "{\"error\":\"token expired\"}");
                break;
            case "tianyi":
                sendJson(ex, 200, "{\"res_message\":\"登录过期\"}");
                break;
            case "mobile139":
                sendJson(ex, 200, "{\"success\":false,\"message\":\"鉴权失败\"}");
                break;
            case "thunder":
                sendJson(ex, 200, "{\"error_code\":401,\"error\":\"token expired\"}");
                break;
            case "guangya":
                sendJson(ex, 200, "{\"code\":401,\"msg\":\"token expired\"}");
                break;
            default:
                sendJson(ex, 500, "{\"error\":\"fail\"}");
        }
    }

    // ------------------------------------------------------------ helpers

    private static String header(HttpExchange ex, String name) {
        Headers h = ex.getRequestHeaders();
        for (String k : h.keySet()) {
            if (k != null && k.equalsIgnoreCase(name)) {
                String v = h.getFirst(k);
                return v == null ? "" : v;
            }
        }
        return "";
    }

    private static void sendJson(HttpExchange ex, int code, String json) throws IOException {
        byte[] bytes = (json == null ? "" : json).getBytes(StandardCharsets.UTF_8);
        ex.getResponseHeaders().set("Content-Type", "application/json; charset=utf-8");
        ex.sendResponseHeaders(code, bytes.length);
        try (OutputStream os = ex.getResponseBody()) {
            os.write(bytes);
        } catch (Exception ignored) {
        }
    }

    private static boolean hasName(JSONArray arr, String name) {
        if (arr == null) return false;
        for (int i = 0; i < arr.length(); i++) {
            JSONObject o = arr.optJSONObject(i);
            if (o != null && name.equals(o.optString("name"))) return true;
        }
        return false;
    }

    private static boolean contains(String s, String part) {
        return s != null && s.contains(part);
    }

    private static void check(String name, boolean ok) {
        if (!ok) {
            failed++;
            System.err.println("FAIL " + name);
        }
    }
}