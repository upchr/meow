package core;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * 个人音乐账号绑定与「我的歌单」同步（网易云音乐 / QQ 音乐）。
 *
 * <p>凭据（Cookie）只保存在本机数据目录 {@code music-accounts.json}（仅属主可读写），
 * 不写日志、不回传前端；前端只拿到脱敏后的昵称/UID/连接状态。
 *
 * <p>网易云支持公开扫码登录接口（type=3：unikey + client/login 轮询，无需 weapi 加密）
 * 或直接粘贴 Cookie；QQ 音乐支持手机 QQ 扫码（ptlogin → check_sig → login_jump → authorize → QQLogin）
 * 或直接粘贴 Cookie。
 * 用户歌单读取后再复用 {@link MusicPlaylistImport#fetchUser} 拉取曲目并写入本地歌单。
 */
public final class MusicAccounts {

    private static final String FILE = "music-accounts.json";
    private static final String UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0.0.0";
    private static final Object LOCK = new Object();
    private static final int MAX_USER_TRACKS = 1000;

    private MusicAccounts() {
    }

    // ------------------------------------------------------------ 凭据

    private static JSONObject loadAll() {
        try {
            String raw = DataPaths.read(FILE);
            if (raw == null || raw.trim().isEmpty()) return new JSONObject();
            return new JSONObject(raw);
        } catch (Exception e) {
            return new JSONObject();
        }
    }

    private static void saveAll(JSONObject all) throws Exception {
        DataPaths.write(FILE, all.toString(2));
        try {
            DataPaths.restrictFile(DataPaths.file(FILE));
        } catch (Exception ignored) {
        }
    }

    private static String cookieOf(JSONObject account) {
        return account == null ? "" : account.optString("cookie", "");
    }

    private static JSONObject publicAccount(String platform, JSONObject a) throws Exception {
        JSONObject o = new JSONObject();
        o.put("platform", platform);
        boolean connected = a != null && !a.optString("cookie", "").isEmpty();
        o.put("connected", connected);
        if (connected) {
            o.put("nickname", a.optString("nickname", ""));
            o.put("uid", a.optString("uid", ""));
            o.put("avatarUrl", a.optString("avatarUrl", ""));
            o.put("boundAt", a.optLong("boundAt", 0));
        }
        return o;
    }

    public static JSONObject status() throws Exception {
        JSONObject all = loadAll();
        JSONObject accounts = new JSONObject();
        accounts.put("wy", publicAccount("wy", all.optJSONObject("wy")));
        accounts.put("tx", publicAccount("tx", all.optJSONObject("tx")));
        JSONObject out = new JSONObject();
        out.put("ok", true);
        out.put("accounts", accounts);
        JSONArray supported = new JSONArray();
        supported.put("wy");
        supported.put("tx");
        out.put("supported", supported);
        return out;
    }

    public static JSONObject action(JSONObject body) throws Exception {
        String action = body == null ? "" : body.optString("action", "").trim();
        String platform = normalizePlatform(body == null ? "" : body.optString("platform", ""));
        if ("qrStart".equals(action)) return qrStart(platform);
        if ("qrPoll".equals(action)) return qrPoll(platform, body.optString("key", ""));
        if ("bindCookie".equals(action)) return bindCookie(platform, body.optString("cookie", ""), body.optString("uid", ""));
        if ("logout".equals(action)) return logout(platform);
        return MusicLibrary.err("action_unknown", "不支持的操作：" + action);
    }

    private static JSONObject logout(String platform) throws Exception {
        if (platform.isEmpty()) return MusicLibrary.err("bad_platform", "不支持的平台");
        synchronized (LOCK) {
            JSONObject all = loadAll();
            all.remove(platform);
            saveAll(all);
        }
        return status();
    }

    private static JSONObject bindCookie(String platform, String rawCookie, String uidHint) throws Exception {
        if (platform.isEmpty()) return MusicLibrary.err("bad_platform", "目前支持网易云音乐和 QQ 音乐");
        String cookie = cleanCookie(rawCookie);
        if (cookie.isEmpty()) return MusicLibrary.err("empty_cookie", "请先粘贴 Cookie");
        JSONObject info = "wy".equals(platform) ? infoWy(cookie) : infoTx(cookie, uidHint);
        if (!info.optBoolean("ok", false)) return info;
        synchronized (LOCK) {
            JSONObject all = loadAll();
            JSONObject acct = new JSONObject();
            acct.put("cookie", cookie);
            acct.put("uid", info.optString("uid", ""));
            acct.put("nickname", info.optString("nickname", ""));
            acct.put("avatarUrl", info.optString("avatarUrl", ""));
            acct.put("boundAt", System.currentTimeMillis());
            all.put(platform, acct);
            saveAll(all);
        }
        MusicLog.info("music", "account bound platform=" + platform + " uid=" + maskUid(info.optString("uid", "")));
        JSONObject out = status();
        out.put("account", out.optJSONObject("accounts").optJSONObject(platform));
        return out;
    }

    // ------------------------------------------------------------ 网易云扫码登录

    private static JSONObject qrStart(String platform) throws Exception {
        if ("tx".equals(platform)) return qrStartTx();
        if (!"wy".equals(platform)) return MusicLibrary.err("unsupported_qr", "目前只有网易云音乐和 QQ 音乐支持扫码登录");
        long ts = System.currentTimeMillis();
        Resp r = http("GET", "https://music.163.com/api/login/qrcode/unikey?type=3&timestamp=" + ts, "https://music.163.com/", "", "", 8000);
        JSONObject j = new JSONObject(r.body);
        String key = j.optString("unikey", "");
        if (j.optInt("code", -1) != 200 || key.isEmpty()) {
            return MusicLibrary.err("qr_failed", "获取网易云登录二维码失败，请稍后重试或改用粘贴 Cookie");
        }
        // 新版扫码要求 type=3，并在 web 平台二维码里带 chainId（格式与维护中的开源实现一致）。
        String chainId = "v1_unknown-" + (int) (Math.random() * 1000000) + "_web_login_" + ts;
        JSONObject out = new JSONObject();
        out.put("ok", true);
        out.put("platform", "wy");
        out.put("key", key);
        out.put("loginUrl", "https://music.163.com/login?codekey=" + URLEncoder.encode(key, "UTF-8")
                + "&chainId=" + URLEncoder.encode(chainId, "UTF-8"));
        out.put("expiresIn", 180);
        out.put("msg", "请使用网易云音乐 App 扫码登录");
        return out;
    }

    private static JSONObject qrPoll(String platform, String key) throws Exception {
        if ("tx".equals(platform)) return qrPollTx(key);
        if (!"wy".equals(platform)) return MusicLibrary.err("unsupported_qr", "目前只有网易云音乐和 QQ 音乐支持扫码登录");
        key = key == null ? "" : key.trim();
        if (key.isEmpty()) return MusicLibrary.err("qr_key_missing", "缺少二维码 key，请重新获取二维码");
        String url = "https://music.163.com/api/login/qrcode/client/login?key=" + URLEncoder.encode(key, "UTF-8")
                + "&type=3&timestamp=" + System.currentTimeMillis();
        Resp r = http("GET", url, "https://music.163.com/", "", "", 7000);
        JSONObject j = new JSONObject(r.body);
        int code = j.optInt("code", 0);
        JSONObject out = new JSONObject();
        out.put("ok", true);
        out.put("platform", "wy");
        if (code == 800) {
            out.put("status", "expired");
            out.put("msg", "二维码已过期，请刷新后重新扫码");
            return out;
        }
        if (code == 801) {
            out.put("status", "waiting");
            out.put("msg", "等待扫码…");
            return out;
        }
        if (code == 802) {
            out.put("status", "scanned");
            out.put("msg", "已扫码，请在网易云音乐 App 上确认登录");
            return out;
        }
        if (code == 803) {
            String cookie = "";
            Object rawCookie = j.opt("cookie");
            if (rawCookie instanceof JSONArray) {
                JSONArray arr = (JSONArray) rawCookie;
                StringBuilder sb = new StringBuilder();
                for (int i = 0; i < arr.length(); i++) {
                    String part = arr.optString(i, "");
                    if (part.isEmpty()) continue;
                    if (sb.length() > 0) sb.append("; ");
                    sb.append(part);
                }
                cookie = cleanCookie(sb.toString());
            } else {
                cookie = cleanCookie(j.optString("cookie", ""));
            }
            if (cookie.isEmpty() || !cookie.contains("MUSIC_U=")) cookie = mergeCookies(cookie, r.setCookies);
            if (cookie.isEmpty() || !cookie.contains("MUSIC_U=")) {
                return MusicLibrary.err("qr_cookie_failed", "扫码成功但没拿到登录凭据，请改用粘贴 Cookie");
            }
            JSONObject info = infoWy(cookie);
            if (!info.optBoolean("ok", false)) return info;
            synchronized (LOCK) {
                JSONObject all = loadAll();
                JSONObject acct = new JSONObject();
                acct.put("cookie", cookie);
                acct.put("uid", info.optString("uid", ""));
                acct.put("nickname", info.optString("nickname", ""));
                acct.put("avatarUrl", info.optString("avatarUrl", ""));
                acct.put("boundAt", System.currentTimeMillis());
                all.put("wy", acct);
                saveAll(all);
            }
            MusicLog.info("music", "account bound by qr platform=wy uid=" + maskUid(info.optString("uid", "")));
            JSONObject st = status();
            out.put("status", "confirmed");
            out.put("msg", "网易云音乐已连接");
            out.put("account", st.optJSONObject("accounts").optJSONObject("wy"));
            out.put("accounts", st.optJSONObject("accounts"));
            return out;
        }
        out.put("status", "error");
        out.put("msg", j.optString("message", "扫码登录失败（code=" + code + "）"));
        return out;
    }

    // ------------------------------------------------------------ QQ 音乐扫码登录（QQ 互联授权）

    private static final String QQ_REF = "https://xui.ptlogin2.qq.com/";

    private static int hash33(String s, int h) {
        for (int i = 0; i < s.length(); i++) h = (h << 5) + h + s.charAt(i);
        return h & 0x7fffffff;
    }

    private static JSONObject qrStartTx() throws Exception {
        String url = "https://ssl.ptlogin2.qq.com/ptqrshow?appid=716027609&e=2&l=M&s=3&d=72&v=4&t="
                + Math.random() + "&daid=383&pt_3rd_aid=100497308&u1="
                + URLEncoder.encode("https://graph.qq.com/oauth2.0/login_jump", "UTF-8");
        BinResp r;
        try {
            r = httpBinary(url, QQ_REF, "", 9000);
        } catch (Exception e) {
            return MusicLibrary.err("qr_failed", "获取 QQ 登录二维码失败：" + e.getMessage());
        }
        String qrsig = cookieValue(r.setCookies, "qrsig");
        if (qrsig.isEmpty() || r.bytes.length == 0) {
            return MusicLibrary.err("qr_failed", "获取 QQ 登录二维码失败，请稍后重试或改用粘贴 Cookie");
        }
        String mime = r.bytes.length >= 4 && (r.bytes[0] & 0xff) == 0x89 && r.bytes[1] == 'P' ? "image/png"
                : (r.bytes.length >= 2 && (r.bytes[0] & 0xff) == 0xff && (r.bytes[1] & 0xff) == 0xd8 ? "image/jpeg" : "image/png");
        JSONObject out = new JSONObject();
        out.put("ok", true);
        out.put("platform", "tx");
        out.put("key", qrsig);
        out.put("imageDataUrl", "data:" + mime + ";base64," + java.util.Base64.getEncoder().encodeToString(r.bytes));
        out.put("expiresIn", 120);
        out.put("msg", "请使用手机 QQ 扫码（QQ 音乐 App 无法扫此码），并在手机上确认授权登录 QQ 音乐");
        return out;
    }

    private static JSONObject qrPollTx(String key) throws Exception {
        key = key == null ? "" : key.trim();
        if (key.isEmpty()) return MusicLibrary.err("qr_key_missing", "缺少二维码 key，请重新获取二维码");
        String url = "https://ssl.ptlogin2.qq.com/ptqrlogin?u1="
                + URLEncoder.encode("https://graph.qq.com/oauth2.0/login_jump", "UTF-8")
                + "&from_ui=1&aid=716027609&daid=383&pt_3rd_aid=100497308&ptqrtoken=" + hash33(key, 0);
        Resp r;
        try {
            r = httpReq("GET", url, QQ_REF, "qrsig=" + key, "", null, false, 8000);
        } catch (Exception e) {
            return MusicLibrary.err("qr_poll_failed", "检查 QQ 扫码状态失败：" + e.getMessage());
        }
        Matcher m = Pattern.compile("ptuiCB\\((.*?)\\)").matcher(r.body == null ? "" : r.body);
        if (!m.find()) return MusicLibrary.err("qr_poll_failed", "检查 QQ 扫码状态失败：响应格式异常");
        List<String> args = new ArrayList<String>();
        Matcher am = Pattern.compile("'((?:\\\\.|[^'])*)'").matcher(m.group(1));
        while (am.find()) args.add(am.group(1).replace("\\'", "'"));
        if (args.isEmpty()) return MusicLibrary.err("qr_poll_failed", "检查 QQ 扫码状态失败：缺少状态码");
        int code;
        try {
            code = Integer.parseInt(args.get(0).trim());
        } catch (Exception e) {
            return MusicLibrary.err("qr_poll_failed", "检查 QQ 扫码状态失败：无效状态码");
        }
        JSONObject out = new JSONObject();
        out.put("ok", true);
        out.put("platform", "tx");
        if (code == 66) {
            out.put("status", "waiting");
            out.put("msg", "等待扫码…");
            return out;
        }
        if (code == 67) {
            out.put("status", "scanned");
            out.put("msg", "已扫码，请在手机 QQ 上确认登录");
            return out;
        }
        if (code == 65) {
            out.put("status", "expired");
            out.put("msg", "二维码已过期，请刷新后重新扫码");
            return out;
        }
        if (code != 0) {
            out.put("status", "expired");
            out.put("msg", code == 68 ? "已取消登录，请重新扫码" : "QQ 扫码登录未完成（code=" + code + "），请刷新重试");
            return out;
        }
        if (args.size() < 3) return MusicLibrary.err("qr_cookie_failed", "QQ 扫码成功但缺少授权参数，请改用粘贴 Cookie");
        String jump = args.get(2);
        try {
            URL u = new URL(jump);
            if (!"https".equalsIgnoreCase(u.getProtocol())
                    || !"ssl.ptlogin2.graph.qq.com".equalsIgnoreCase(u.getHost())
                    || u.getPort() != -1 || u.getUserInfo() != null || u.getRef() != null
                    || !"/check_sig".equals(u.getPath())) {
                return MusicLibrary.err("qr_cookie_failed", "QQ 扫码返回的授权地址不受信任，请改用粘贴 Cookie");
            }
        } catch (Exception e) {
            return MusicLibrary.err("qr_cookie_failed", "QQ 扫码成功但授权地址无效，请改用粘贴 Cookie");
        }
        JSONObject cred = authorizeQqQr(jump);
        if (!cred.optBoolean("ok", false)) return cred;
        String cookie = cred.optString("cookie", "");
        String uid = cred.optString("uid", "");
        String nickname = cred.optString("nickname", "");
        String avatar = cred.optString("avatarUrl", "");
        JSONObject info = infoTx(cookie, uid);
        if (info.optBoolean("ok", false)) {
            if (!info.optString("nickname", "").isEmpty()) nickname = info.optString("nickname", "");
            if (!info.optString("avatarUrl", "").isEmpty()) avatar = info.optString("avatarUrl", "");
            if (!info.optString("uid", "").isEmpty()) uid = info.optString("uid", "");
        }
        if (nickname.isEmpty()) nickname = "QQ 音乐用户";
        synchronized (LOCK) {
            JSONObject all = loadAll();
            JSONObject acct = new JSONObject();
            acct.put("cookie", cookie);
            acct.put("uid", uid);
            acct.put("nickname", nickname);
            acct.put("avatarUrl", avatar);
            acct.put("boundAt", System.currentTimeMillis());
            all.put("tx", acct);
            saveAll(all);
        }
        MusicLog.info("music", "account bound by qr platform=tx uid=" + maskUid(uid));
        JSONObject st = status();
        out.put("status", "confirmed");
        out.put("msg", "QQ 音乐已连接");
        out.put("account", st.optJSONObject("accounts").optJSONObject("tx"));
        out.put("accounts", st.optJSONObject("accounts"));
        return out;
    }

    private static JSONObject authorizeQqQr(String checkSigUrl) throws Exception {
        // 1) 直接访问 ptuiCB 返回的 check_sig（不跟随跳转），从 graph.qq.com 域的 Cookie 取授权票据
        Resp ck;
        try {
            ck = httpReq("GET", checkSigUrl, QQ_REF, "", "", null, false, 9000);
        } catch (Exception e) {
            return MusicLibrary.err("qr_cookie_failed", "QQ 授权校验失败：" + e.getMessage() + "，请改用粘贴 Cookie");
        }
        if (ck.code != 302) {
            return MusicLibrary.err("qr_cookie_failed", "QQ 授权校验未返回跳转（HTTP " + ck.code + "），请改用粘贴 Cookie");
        }
        String jumpUrl = ck.location == null ? "" : ck.location.trim();
        try {
            URL ju = new URL(jumpUrl);
            if (!"https".equalsIgnoreCase(ju.getProtocol())
                    || !"graph.qq.com".equalsIgnoreCase(ju.getHost())
                    || ju.getPort() != -1 || ju.getUserInfo() != null || ju.getRef() != null
                    || !"/oauth2.0/login_jump".equals(ju.getPath())) {
                return MusicLibrary.err("qr_cookie_failed", "QQ 授权跳转地址异常，请改用粘贴 Cookie");
            }
        } catch (Exception e) {
            return MusicLibrary.err("qr_cookie_failed", "QQ 授权跳转地址无效，请改用粘贴 Cookie");
        }
        String pUin = cookieValueForDomain(ck.setCookies, "p_uin", "graph.qq.com");
        String pSkey = cookieValueForDomain(ck.setCookies, "p_skey", "graph.qq.com");
        String pToken = cookieValueForDomain(ck.setCookies, "pt_oauth_token", "graph.qq.com");
        if (pUin.isEmpty() || pSkey.isEmpty() || pToken.isEmpty()) {
            return MusicLibrary.err("qr_cookie_failed", "QQ 授权失败（未拿到 graph.qq.com Cookie），请改用粘贴 Cookie");
        }
        String graphCookie = "p_uin=" + pUin + "; p_skey=" + pSkey + "; pt_oauth_token=" + pToken;

        // 2) 先走一遍 login_jump，再用随机 state 换取 QQ 互联 code（只带 graph.qq.com 的临时 Cookie）
        Resp jumped;
        try {
            jumped = httpReq("GET", jumpUrl, "https://graph.qq.com/", "", "", null, false, 9000);
        } catch (Exception e) {
            return MusicLibrary.err("qr_cookie_failed", "QQ 登录跳转失败：" + e.getMessage() + "，请改用粘贴 Cookie");
        }
        if (jumped.code != 200) {
            return MusicLibrary.err("qr_cookie_failed", "QQ 登录跳转失败（HTTP " + jumped.code + "），请改用粘贴 Cookie");
        }
        String state = java.util.UUID.randomUUID().toString().replace("-", "");
        String redirect = "https://y.qq.com/portal/wx_redirect.html?login_type=1&surl="
                + URLEncoder.encode("https://y.qq.com/", "UTF-8");
        StringBuilder form = new StringBuilder();
        appendForm(form, "response_type", "code");
        appendForm(form, "client_id", "100497308");
        appendForm(form, "redirect_uri", redirect);
        appendForm(form, "scope", "get_user_info,get_app_friends");
        appendForm(form, "state", state);
        appendForm(form, "switch", "");
        appendForm(form, "from_ptlogin", "1");
        appendForm(form, "src", "1");
        appendForm(form, "update_auth", "1");
        appendForm(form, "openapi", "1010_1030");
        appendForm(form, "g_tk", String.valueOf(hash33(pSkey, 5381)));
        appendForm(form, "auth_time", String.valueOf(System.currentTimeMillis()));
        appendForm(form, "ui", java.util.UUID.randomUUID().toString());
        Resp au;
        try {
            au = httpReq("POST", "https://graph.qq.com/oauth2.0/authorize", "https://graph.qq.com/", graphCookie,
                    form.toString(), "application/x-www-form-urlencoded", false, 9000);
        } catch (Exception e) {
            return MusicLibrary.err("qr_cookie_failed", "QQ 授权请求失败：" + e.getMessage() + "，请改用粘贴 Cookie");
        }
        if (au.code != 302) {
            return MusicLibrary.err("qr_cookie_failed", "QQ 授权未返回跳转（HTTP " + au.code + "），请改用粘贴 Cookie");
        }
        String loc = au.location == null ? "" : au.location.trim();
        try {
            URL bu = new URL(loc);
            if (!"https".equalsIgnoreCase(bu.getProtocol())
                    || !"y.qq.com".equalsIgnoreCase(bu.getHost())
                    || bu.getPort() != -1 || bu.getUserInfo() != null || bu.getRef() != null
                    || !"/portal/wx_redirect.html".equals(bu.getPath())) {
                return MusicLibrary.err("qr_cookie_failed", "QQ 授权回跳地址异常，请改用粘贴 Cookie");
            }
        } catch (Exception e) {
            return MusicLibrary.err("qr_cookie_failed", "QQ 授权回跳地址无效，请改用粘贴 Cookie");
        }
        List<String> codes = queryValues(loc, "code");
        List<String> states = queryValues(loc, "state");
        if (codes.size() != 1 || !codes.get(0).matches("^[A-Fa-f0-9]{32}$")) {
            return MusicLibrary.err("qr_cookie_failed", "QQ 授权未返回有效 code，请改用粘贴 Cookie");
        }
        if (states.size() != 1 || !state.equals(states.get(0))) {
            return MusicLibrary.err("qr_cookie_failed", "QQ 授权 state 校验失败，请重试或改用粘贴 Cookie");
        }
        String code = codes.get(0);

        // 3) QQLogin 换取音乐凭证（当前网页授权使用的表单 POST + req 结构）
        JSONObject comm = new JSONObject();
        comm.put("g_tk", 5381);
        comm.put("platform", "yqq");
        comm.put("ct", 24);
        comm.put("cv", 0);
        JSONObject param = new JSONObject();
        param.put("code", code);
        JSONObject req = new JSONObject();
        req.put("module", "QQConnectLogin.LoginServer");
        req.put("method", "QQLogin");
        req.put("param", param);
        JSONObject payload = new JSONObject();
        payload.put("comm", comm);
        payload.put("req", req);
        Resp lg;
        try {
            lg = httpReq("POST", "https://u.y.qq.com/cgi-bin/musicu.fcg", "https://y.qq.com/", "",
                    payload.toString(), "application/x-www-form-urlencoded", true, 9000);
        } catch (Exception e) {
            return MusicLibrary.err("qr_login_failed", "QQ 音乐登录请求失败：" + e.getMessage());
        }
        JSONObject root;
        try {
            root = new JSONObject(lg.body);
        } catch (Exception e) {
            return MusicLibrary.err("qr_login_failed", "QQ 音乐登录响应解析失败，请改用粘贴 Cookie");
        }
        JSONObject r = root.optJSONObject("req");
        int globalCode = root.optInt("code", -1);
        int rcode = r == null ? -1 : r.optInt("code", -1);
        JSONObject data = r == null ? null : r.optJSONObject("data");
        if (globalCode != 0 || rcode != 0 || data == null) {
            String msg = r == null ? "" : r.optString("message", "");
            return MusicLibrary.err("qr_login_failed", "QQ 音乐登录失败（code=" + (rcode != 0 ? rcode : globalCode)
                    + (msg.isEmpty() ? "" : "，" + msg) + "），请改用粘贴 Cookie");
        }
        if (data.has("loginType") && data.optInt("loginType", 2) != 2) {
            return MusicLibrary.err("qr_login_failed", "QQ 音乐登录返回的凭证类型异常，请改用粘贴 Cookie");
        }
        String musicid = data.optString("musicid", data.optString("str_musicid", "")).replaceAll("[^0-9]", "");
        String musickey = data.optString("musickey", "");
        if (musicid.isEmpty() || musickey.isEmpty()) {
            return MusicLibrary.err("qr_login_failed", "QQ 音乐登录成功但未返回音乐凭证，请改用粘贴 Cookie");
        }
        String cookie = "uin=o" + musicid + "; qm_keyst=" + musickey + "; qqmusic_key=" + musickey;
        String nickname = data.optString("nickname", data.optString("nick", ""));
        String avatar = data.optString("avatarUrl", data.optString("headpic", ""));
        JSONObject result = new JSONObject();
        result.put("ok", true);
        result.put("cookie", cookie);
        result.put("uid", musicid);
        result.put("nickname", nickname);
        result.put("avatarUrl", avatar);
        return result;
    }

    private static List<String> queryValues(String url, String name) {
        List<String> out = new ArrayList<String>();
        if (url == null) return out;
        int q = url.indexOf('?');
        if (q < 0) return out;
        String query = url.substring(q + 1);
        int hash = query.indexOf('#');
        if (hash >= 0) query = query.substring(0, hash);
        if (query.isEmpty()) return out;
        for (String pair : query.split("&")) {
            if (pair.isEmpty()) continue;
            int eq = pair.indexOf('=');
            try {
                String k = java.net.URLDecoder.decode(eq >= 0 ? pair.substring(0, eq) : pair, "UTF-8");
                if (!name.equals(k)) continue;
                out.add(eq >= 0 ? java.net.URLDecoder.decode(pair.substring(eq + 1), "UTF-8") : "");
            } catch (Exception ignored) {
            }
        }
        return out;
    }

    private static void appendForm(StringBuilder sb, String k, String v) throws Exception {
        if (sb.length() > 0) sb.append("&");
        sb.append(URLEncoder.encode(k, "UTF-8")).append("=").append(URLEncoder.encode(v == null ? "" : v, "UTF-8"));
    }

    private static JSONObject infoWy(String cookie) throws Exception {
        try {
            String text = MusicOnline.httpGet("https://music.163.com/api/nuser/account/get", "https://music.163.com/", cookie, 8000);
            JSONObject r = new JSONObject(text);
            JSONObject account = r.optJSONObject("account");
            JSONObject profile = r.optJSONObject("profile");
            long uid = 0;
            String nickname = "";
            String avatar = "";
            if (profile != null) {
                uid = profile.optLong("userId", 0);
                nickname = profile.optString("nickname", "");
                avatar = profile.optString("avatarUrl", "");
            }
            if (account != null) {
                if (uid == 0) uid = account.optLong("id", 0);
                if (nickname.isEmpty()) nickname = account.optString("userName", "");
                if (avatar.isEmpty()) avatar = account.optString("avatarUrl", "");
            }
            if (uid == 0) return MusicLibrary.err("cookie_invalid", "网易云 Cookie 无效或已过期，请重新扫码登录");
            JSONObject out = new JSONObject();
            out.put("ok", true);
            out.put("uid", String.valueOf(uid));
            out.put("nickname", nickname);
            out.put("avatarUrl", avatar);
            return out;
        } catch (Exception e) {
            return MusicLibrary.err("cookie_failed", "读取网易云账号失败：" + e.getMessage());
        }
    }

    // ------------------------------------------------------------ QQ 音乐账号

    private static JSONObject infoTx(String cookie, String uidHint) throws Exception {
        String uin = parseQQ(cookie);
        if (uin.isEmpty() && uidHint != null) uin = uidHint.replaceAll("[^0-9]", "");
        if (uin.isEmpty()) return MusicLibrary.err("cookie_invalid", "QQ 音乐 Cookie 里没有找到 uin，请从 y.qq.com 登录后复制完整 Cookie");
        boolean hasKey = cookie.contains("qm_keyst=") || cookie.contains("qqmusic_key=") || cookie.contains("skey=") || cookie.contains("p_skey=");
        String nickname = "";
        String avatar = "";
        try {
            String url = "https://c.y.qq.com/rsc/fcgi-bin/fcg_get_profile_homepage.fcg?cid=205360838&userid="
                    + URLEncoder.encode(uin, "UTF-8") + "&reqfrom=1&format=json&inCharset=utf8&outCharset=utf-8";
            JSONObject prof = new JSONObject(MusicOnline.httpGet(url, "https://y.qq.com/portal/profile.html", cookie, 7000));
            JSONObject data = prof.optJSONObject("data");
            if (data != null) {
                nickname = data.optString("hostname", "");
                avatar = data.optString("headpic", "");
            }
            if (prof.optInt("code", -1) == 1000 && !hasKey) {
                return MusicLibrary.err("cookie_invalid", "QQ 音乐 Cookie 无效或缺少登录 key（qm_keyst / qqmusic_key），请重新复制");
            }
        } catch (Exception e) {
            if (!hasKey) return MusicLibrary.err("cookie_failed", "校验 QQ 音乐 Cookie 失败：" + e.getMessage());
        }
        if (nickname.isEmpty()) nickname = "QQ 音乐用户";
        JSONObject out = new JSONObject();
        out.put("ok", true);
        out.put("uid", uin);
        out.put("nickname", nickname);
        out.put("avatarUrl", avatar);
        return out;
    }

    private static String parseQQ(String cookie) {
        if (cookie == null) return "";
        Matcher m = Pattern.compile("(?:^|;)\\s*(?:uin|p_uin|wxuin)=([^;]+)").matcher(cookie);
        if (m.find()) {
            String v = m.group(1).trim();
            try {
                v = java.net.URLDecoder.decode(v, "UTF-8");
            } catch (Exception ignored) {
            }
            return v.replaceAll("[^0-9]", "");
        }
        return "";
    }

    // ------------------------------------------------------------ 用户歌单列表

    public static JSONObject userPlaylists(String platform) throws Exception {
        platform = normalizePlatform(platform);
        if (platform.isEmpty()) return MusicLibrary.err("bad_platform", "目前支持网易云音乐和 QQ 音乐");
        JSONObject all = loadAll();
        JSONObject acct = all.optJSONObject(platform);
        if (acct == null || acct.optString("cookie", "").isEmpty()) {
            return MusicLibrary.err("not_connected", ("wy".equals(platform) ? "网易云音乐" : "QQ 音乐") + "尚未连接，请先扫码或粘贴 Cookie");
        }
        String cookie = cookieOf(acct);
        String uid = acct.optString("uid", "");
        Map<String, String> linked = localLinked(platform);
        JSONArray list = "wy".equals(platform) ? wyPlaylists(uid, cookie) : txPlaylists(uid, cookie);
        for (int i = 0; i < list.length(); i++) {
            JSONObject p = list.optJSONObject(i);
            if (p == null) continue;
            String localId = linked.get(p.optString("id", ""));
            if (localId != null && !localId.isEmpty()) {
                p.put("synced", true);
                p.put("localPlaylistId", localId);
            } else {
                p.put("synced", false);
            }
        }
        JSONObject out = new JSONObject();
        out.put("ok", true);
        out.put("platform", platform);
        out.put("account", publicAccount(platform, acct));
        out.put("playlists", list);
        return out;
    }

    private static Map<String, String> localLinked(String platform) {
        Map<String, String> map = new LinkedHashMap<String, String>();
        try {
            JSONArray pls = MusicLibrary.loadState().optJSONArray("playlists");
            if (pls == null) return map;
            for (int i = 0; i < pls.length(); i++) {
                JSONObject p = pls.optJSONObject(i);
                if (p == null) continue;
                if (platform.equals(p.optString("source", ""))) {
                    String ext = p.optString("externalId", "");
                    if (!ext.isEmpty()) map.put(ext, p.optString("id", ""));
                }
            }
        } catch (Exception ignored) {
        }
        return map;
    }

    private static JSONArray wyPlaylists(String uid, String cookie) throws Exception {
        String url = "https://music.163.com/api/user/playlist?uid=" + URLEncoder.encode(uid, "UTF-8")
                + "&offset=0&limit=1000&includeVideo=true";
        JSONObject root = new JSONObject(MusicOnline.httpGet(url, "https://music.163.com/", cookie, 9000));
        JSONArray raw = root.optJSONArray("playlist");
        JSONArray liked = new JSONArray();
        JSONArray created = new JSONArray();
        JSONArray collected = new JSONArray();
        if (raw != null) {
            for (int i = 0; i < raw.length(); i++) {
                JSONObject p = raw.optJSONObject(i);
                if (p == null) continue;
                String id = String.valueOf(p.optLong("id", 0));
                if ("0".equals(id)) continue;
                JSONObject o = new JSONObject();
                o.put("id", id);
                o.put("name", p.optString("name", "未命名歌单"));
                o.put("coverUrl", httpsUrl(p.optString("coverImgUrl", "")));
                o.put("trackCount", p.optInt("trackCount", 0));
                boolean subscribed = p.optBoolean("subscribed", false);
                boolean special = p.optInt("specialType", 0) == 5;
                o.put("liked", special);
                o.put("collected", subscribed);
                o.put("created", !subscribed && !special);
                if (special) liked.put(o);
                else if (subscribed) collected.put(o);
                else created.put(o);
            }
        }
        JSONArray out = new JSONArray();
        for (int i = 0; i < liked.length(); i++) out.put(liked.opt(i));
        for (int i = 0; i < created.length(); i++) out.put(created.opt(i));
        for (int i = 0; i < collected.length(); i++) out.put(collected.opt(i));
        return out;
    }

    private static JSONArray txPlaylists(String uid, String cookie) throws Exception {
        JSONArray liked = new JSONArray();
        JSONArray created = new JSONArray();
        JSONArray collected = new JSONArray();
        JSONObject seen = new JSONObject();
        // 1) 用户创建的歌单（含“我喜欢的音乐” dirid=201）
        try {
            String url = "https://c.y.qq.com/rsc/fcgi-bin/fcg_user_created_diss?hostUin=0&hostuin="
                    + URLEncoder.encode(uid, "UTF-8")
                    + "&sin=0&size=200&g_tk=5381&loginUin=0&format=json&inCharset=utf8&outCharset=utf-8&notice=0&platform=yqq.json&needNewCode=0";
            JSONObject root = new JSONObject(MusicOnline.httpGet(url, "https://y.qq.com/portal/profile.html", cookie, 8000));
            JSONObject data = root.optJSONObject("data");
            JSONArray diss = data == null ? null : data.optJSONArray("disslist");
            if (diss != null) {
                for (int i = 0; i < diss.length(); i++) {
                    JSONObject d = diss.optJSONObject(i);
                    if (d == null) continue;
                    String id = d.optString("dissid", "");
                    if (id.isEmpty() || "0".equals(id)) id = d.optString("tid", "");
                    if (id.isEmpty() || "0".equals(id)) continue;
                    JSONObject o = new JSONObject();
                    o.put("id", id);
                    o.put("name", d.optString("diss_name", "未命名歌单"));
                    o.put("coverUrl", httpsUrl(d.optString("diss_cover", "")));
                    o.put("trackCount", d.optInt("song_cnt", 0));
                    boolean isLiked = d.optInt("dirid", 0) == 201;
                    o.put("liked", isLiked);
                    o.put("collected", false);
                    o.put("created", !isLiked);
                    seen.put(id, true);
                    if (isLiked) liked.put(o);
                    else created.put(o);
                }
            }
        } catch (Exception e) {
            MusicLog.warn("music", "tx created playlists failed: " + e.getMessage());
        }
        // 2) 用户收藏的歌单
        try {
            for (int page = 0; page < 5; page++) {
                int sin = page * 100;
                int ein = sin + 100 - 1;
                String url = "https://c.y.qq.com/fav/fcgi-bin/fcg_get_profile_order_asset.fcg?ct=20&cid=205360956&userid="
                        + URLEncoder.encode(uid, "UTF-8") + "&reqtype=3&sin=" + sin + "&ein=" + ein;
                JSONObject root = new JSONObject(MusicOnline.httpGet(url, "https://y.qq.com/", cookie, 8000));
                JSONObject data = root.optJSONObject("data");
                JSONArray cd = data == null ? null : data.optJSONArray("cdlist");
                if (cd == null || cd.length() == 0) break;
                for (int i = 0; i < cd.length(); i++) {
                    JSONObject d = cd.optJSONObject(i);
                    if (d == null) continue;
                    String id = firstNonEmpty(d.optString("dissid", ""), d.optString("diss_id", ""), d.optString("tid", ""));
                    if (id.isEmpty() || "0".equals(id) || seen.has(id)) continue;
                    seen.put(id, true);
                    JSONObject o = new JSONObject();
                    o.put("id", id);
                    o.put("name", firstNonEmpty(d.optString("diss_name", ""), d.optString("dissname", ""), "收藏的歌单"));
                    o.put("coverUrl", httpsUrl(firstNonEmpty(d.optString("diss_cover", ""), d.optString("disscover", ""), d.optString("logo", ""))));
                    o.put("trackCount", d.optInt("song_cnt", d.optInt("songnum", d.optInt("song_count", 0))));
                    o.put("liked", false);
                    o.put("collected", true);
                    o.put("created", false);
                    collected.put(o);
                }
                int total = data == null ? 0 : data.optInt("totaldiss", 0);
                if (cd.length() < 100 || (total > 0 && collected.length() >= total)) break;
            }
        } catch (Exception e) {
            MusicLog.warn("music", "tx collected playlists failed: " + e.getMessage());
        }
        // 3) 兜底：创建列表没返回“我喜欢的音乐”时，从主页信息里取
        if (liked.length() == 0) {
            try {
                String url = "https://c.y.qq.com/rsc/fcgi-bin/fcg_get_profile_homepage.fcg?cid=205360838&userid="
                        + URLEncoder.encode(uid, "UTF-8") + "&reqfrom=1&format=json&inCharset=utf8&outCharset=utf-8";
                JSONObject root = new JSONObject(MusicOnline.httpGet(url, "https://y.qq.com/portal/profile.html", cookie, 7000));
                JSONObject data = root.optJSONObject("data");
                JSONArray my = data == null ? null : data.optJSONArray("mymusic");
                JSONObject fav = my == null || my.length() == 0 ? null : my.optJSONObject(0);
                if (fav != null) {
                    String id = fav.optString("id", "");
                    if (!id.isEmpty() && !"0".equals(id) && !seen.has(id)) {
                        JSONObject o = new JSONObject();
                        o.put("id", id);
                        o.put("name", "我喜欢的音乐");
                        o.put("coverUrl", "https://y.gtimg.cn/mediastyle/global/img/cover_like.png");
                        o.put("trackCount", fav.optInt("num0", 0));
                        o.put("liked", true);
                        o.put("collected", false);
                        o.put("created", false);
                        liked.put(o);
                        seen.put(id, true);
                    }
                }
            } catch (Exception e) {
                MusicLog.warn("music", "tx liked playlist fallback failed: " + e.getMessage());
            }
        }
        JSONArray out = new JSONArray();
        for (int i = 0; i < liked.length(); i++) out.put(liked.opt(i));
        for (int i = 0; i < created.length(); i++) out.put(created.opt(i));
        for (int i = 0; i < collected.length(); i++) out.put(collected.opt(i));
        return out;
    }

    // ------------------------------------------------------------ 同步

    public static JSONObject sync(JSONObject body) throws Exception {
        String platform = normalizePlatform(body == null ? "" : body.optString("platform", ""));
        String playlistId = body == null ? "" : body.optString("playlistId", body.optString("id", ""));
        if (platform.isEmpty()) return MusicLibrary.err("bad_platform", "目前支持网易云音乐和 QQ 音乐");
        if (playlistId.trim().isEmpty()) return MusicLibrary.err("bad_playlist", "缺少歌单 ID");
        JSONObject all = loadAll();
        JSONObject acct = all.optJSONObject(platform);
        if (acct == null || acct.optString("cookie", "").isEmpty()) {
            return MusicLibrary.err("not_connected", "请先连接" + ("wy".equals(platform) ? "网易云音乐" : "QQ 音乐") + "账号");
        }
        JSONObject detail = MusicPlaylistImport.fetchUser(platform, playlistId.trim(), cookieOf(acct), MAX_USER_TRACKS);
        if (!detail.optBoolean("ok", false)) return detail;
        JSONObject res = MusicLibrary.upsertRemotePlaylist(detail);
        res.put("platform", platform);
        res.put("playlistId", playlistId.trim());
        MusicLog.info("music", "account sync " + platform + ":" + playlistId + " tracks=" + res.optInt("imported", 0)
                + (res.optBoolean("created", false) ? " created" : " updated"));
        return res;
    }

    // ------------------------------------------------------------ HTTP / Cookie 工具

    private static final class Resp {
        int code;
        String body = "";
        String location = "";
        List<String> setCookies = new ArrayList<String>();
    }

    private static final class BinResp {
        int code;
        byte[] bytes = new byte[0];
        List<String> setCookies = new ArrayList<String>();
    }

    private static Resp http(String method, String url, String referer, String cookie, String postBody, int timeoutMs) throws Exception {
        return httpReq(method, url, referer, cookie, postBody, "application/json; charset=utf-8", true, timeoutMs);
    }

    private static Resp httpReq(String method, String url, String referer, String cookie, String postBody,
                                String contentType, boolean followRedirects, int timeoutMs) throws Exception {
        HttpURLConnection c = (HttpURLConnection) Outbound.open(new URL(url));
        try {
            c.setConnectTimeout(Math.min(timeoutMs, 5000));
            c.setReadTimeout(timeoutMs);
            c.setRequestMethod(method);
            c.setInstanceFollowRedirects(followRedirects);
            c.setRequestProperty("User-Agent", UA);
            if (referer != null && !referer.isEmpty()) c.setRequestProperty("Referer", referer);
            if (cookie != null && !cookie.trim().isEmpty()) c.setRequestProperty("Cookie", cookie.replace("\r", "").replace("\n", "").trim());
            if (postBody != null && !postBody.isEmpty()) {
                c.setDoOutput(true);
                if (contentType != null && !contentType.isEmpty()) c.setRequestProperty("Content-Type", contentType);
                OutputStream os = c.getOutputStream();
                os.write(postBody.getBytes(StandardCharsets.UTF_8));
                os.close();
            }
            Resp r = new Resp();
            r.code = c.getResponseCode();
            r.location = c.getHeaderField("Location") == null ? "" : c.getHeaderField("Location");
            collectCookies(c, r.setCookies);
            InputStream in = r.code >= 400 ? c.getErrorStream() : c.getInputStream();
            r.body = in == null ? "" : MusicLx.readText(in);
            if (r.code >= 400) throw new java.io.IOException("HTTP " + r.code);
            return r;
        } finally {
            c.disconnect();
        }
    }

    private static BinResp httpBinary(String url, String referer, String cookie, int timeoutMs) throws Exception {
        HttpURLConnection c = (HttpURLConnection) Outbound.open(new URL(url));
        try {
            c.setConnectTimeout(Math.min(timeoutMs, 5000));
            c.setReadTimeout(timeoutMs);
            c.setRequestProperty("User-Agent", UA);
            if (referer != null && !referer.isEmpty()) c.setRequestProperty("Referer", referer);
            if (cookie != null && !cookie.trim().isEmpty()) c.setRequestProperty("Cookie", cookie.replace("\r", "").replace("\n", "").trim());
            BinResp r = new BinResp();
            r.code = c.getResponseCode();
            collectCookies(c, r.setCookies);
            InputStream in = r.code >= 400 ? c.getErrorStream() : c.getInputStream();
            if (in != null) {
                java.io.ByteArrayOutputStream bos = new java.io.ByteArrayOutputStream();
                byte[] buf = new byte[4096];
                int n;
                while ((n = in.read(buf)) > 0) bos.write(buf, 0, n);
                r.bytes = bos.toByteArray();
            }
            if (r.code >= 400) throw new java.io.IOException("HTTP " + r.code);
            return r;
        } finally {
            c.disconnect();
        }
    }

    private static void collectCookies(HttpURLConnection c, List<String> out) {
        Map<String, List<String>> headers = c.getHeaderFields();
        if (headers == null) return;
        for (Map.Entry<String, List<String>> e : headers.entrySet()) {
            if (e.getKey() != null && "Set-Cookie".equalsIgnoreCase(e.getKey()) && e.getValue() != null) {
                out.addAll(e.getValue());
            }
        }
    }

    private static String cookieValue(List<String> setCookies, String name) {
        if (setCookies == null) return "";
        for (String h : setCookies) {
            if (h == null) continue;
            int semi = h.indexOf(';');
            String nv = semi >= 0 ? h.substring(0, semi) : h;
            int idx = nv.indexOf('=');
            if (idx > 0 && name.equals(nv.substring(0, idx).trim())) return nv.substring(idx + 1).trim();
        }
        return "";
    }

    /** 只取指定网域上的 Cookie；同名且 Max-Age=0 的清除项会覆盖前面的值。 */
    private static String cookieValueForDomain(List<String> setCookies, String name, String domain) {
        if (setCookies == null) return "";
        String found = "";
        String want = domain == null ? "" : domain.trim().toLowerCase(Locale.ROOT);
        for (String h : setCookies) {
            if (h == null) continue;
            String[] parts = h.split(";");
            if (parts.length == 0) continue;
            String nv = parts[0].trim();
            int idx = nv.indexOf('=');
            if (idx <= 0 || !name.equals(nv.substring(0, idx).trim())) continue;
            String declared = "";
            boolean cleared = false;
            for (int i = 1; i < parts.length; i++) {
                String a = parts[i].trim();
                if (a.regionMatches(true, 0, "domain=", 0, 7)) {
                    declared = a.substring(7).trim().toLowerCase(Locale.ROOT);
                } else if (a.equalsIgnoreCase("max-age=0")) {
                    cleared = true;
                }
            }
            if (declared.startsWith(".")) declared = declared.substring(1);
            if (!declared.equals(want)) continue;
            found = cleared ? "" : nv.substring(idx + 1).trim();
        }
        return found;
    }

    private static String mergeCookies(String existing, List<String> setCookies) {
        Map<String, String> jar = new LinkedHashMap<String, String>();
        if (existing != null && !existing.isEmpty()) {
            for (String part : existing.split(";")) {
                int idx = part.indexOf('=');
                if (idx > 0) jar.put(part.substring(0, idx).trim(), part.substring(idx + 1).trim());
            }
        }
        if (setCookies != null) {
            for (String h : setCookies) {
                if (h == null) continue;
                int semi = h.indexOf(';');
                String nv = semi >= 0 ? h.substring(0, semi) : h;
                int idx = nv.indexOf('=');
                if (idx > 0) jar.put(nv.substring(0, idx).trim(), nv.substring(idx + 1).trim());
            }
        }
        StringBuilder sb = new StringBuilder();
        for (Map.Entry<String, String> e : jar.entrySet()) {
            if (sb.length() > 0) sb.append("; ");
            sb.append(e.getKey()).append("=").append(e.getValue());
        }
        return sb.toString();
    }

    private static String cleanCookie(String raw) {
        if (raw == null) return "";
        String s = raw.replace("\r", " ").replace("\n", " ").trim();
        if (s.regionMatches(true, 0, "cookie:", 0, 7)) s = s.substring(7).trim();
        return s;
    }

    private static String normalizePlatform(String s) {
        if (s == null) return "";
        String p = s.trim().toLowerCase();
        if ("wy".equals(p) || "netease".equals(p) || "163".equals(p) || "163music".equals(p)) return "wy";
        if ("tx".equals(p) || "qq".equals(p) || "qqmusic".equals(p)) return "tx";
        return "";
    }

    private static String firstNonEmpty(String... vals) {
        for (String v : vals) if (v != null && !v.isEmpty()) return v;
        return "";
    }

    private static String httpsUrl(String u) {
        if (u == null) return "";
        String s = u.trim();
        if (s.startsWith("http://")) return "https://" + s.substring(7);
        return s;
    }

    private static String maskUid(String uid) {
        if (uid == null || uid.isEmpty()) return "";
        return uid.length() <= 4 ? "***" : "***" + uid.substring(uid.length() - 4);
    }
}
