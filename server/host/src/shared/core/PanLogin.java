package core;

import okhttp3.FormBody;
import okhttp3.Headers;
import okhttp3.MediaType;
import okhttp3.MultipartBody;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.RequestBody;
import okhttp3.Response;
import org.json.JSONObject;

import javax.crypto.Cipher;
import javax.crypto.spec.IvParameterSpec;
import javax.crypto.spec.SecretKeySpec;
import java.io.IOException;
import java.net.URL;
import java.net.URLDecoder;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.security.KeyFactory;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.security.spec.X509EncodedKeySpec;
import java.util.Base64;
import java.util.LinkedHashMap;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.TimeUnit;

/**
 * 非扫码网盘的登录协议（按 OpenList 上游实现对齐）：
 * 天翼 189 账号密码、移动 139 账号密码（含风控短信）、迅雷账号密码、光鸭短信。
 *
 * <p>登录只负责换取登录态字符串/JSON；凭据校验、保存与同步 jar 文件仍走
 * {@code routes.PanRoutes} 的 storeCredential 流程，避免两套落盘逻辑。
 */
public final class PanLogin {

    private static final MediaType JSON_TYPE = MediaType.parse("application/json; charset=utf-8");
    private static final MediaType FORM_TYPE = MediaType.parse("application/x-www-form-urlencoded");
    private static final MediaType XML_TYPE = MediaType.parse("application/xml; charset=utf-8");
    private static final MediaType TEXT_TYPE = MediaType.parse("text/plain; charset=utf-8");
    private static final String BROWSER_UA =
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
                    + "(KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36";

    private static final OkHttpClient CLIENT = new OkHttpClient.Builder()
            .proxySelector(Outbound.selector())
            .proxyAuthenticator(Outbound.okAuthenticator())
            .dns(SafeDns.INSTANCE)
            .followRedirects(false)
            .followSslRedirects(false)
            .connectTimeout(8, TimeUnit.SECONDS)
            .readTimeout(15, TimeUnit.SECONDS)
            .writeTimeout(15, TimeUnit.SECONDS)
            .build();

    private PanLogin() {
    }

    /** 139 密码登录触发风控并已发送短信验证码；调用方应提示用户补 smsCode 再登录。 */
    public static final class SmsRequiredException extends IOException {
        public SmsRequiredException(String message) {
            super(message);
        }
    }

    /**
     * 迅雷账号密码登录触发人机验证（OpenList review_panel 同款）。
     * review 可直接展示给用户，在 i.xunlei.com/xlcaptcha/android.html 完成验证后
     * 把新的 creditkey 填回并重试登录（同一账号密码的 deviceid 固定不变）。
     */
    public static final class VerificationRequiredException extends IOException {
        public final JSONObject review;

        public VerificationRequiredException(String message, JSONObject review) {
            super(message);
            this.review = review;
        }
    }

    // ---------------------------------------------------------------- 天翼 189

    public static String loginCloud189(String username, String password) throws Exception {
        String user = username == null ? "" : username.trim();
        if (user.isEmpty() || password == null || password.isEmpty()) {
            throw new IllegalArgumentException("天翼账号和密码都要填");
        }
        CookieBag jar = new CookieBag();
        String loginUrl = base("cloud189", "https://cloud.189.cn")
                + "/api/portal/loginUrl.action?redirectURL=https%3A%2F%2Fcloud.189.cn%2Fmain.action";
        RawResp r = call("GET", loginUrl, headers("User-Agent", BROWSER_UA), null, jar, true);
        String finalUrl = r.url == null ? "" : r.url;
        if (finalUrl.contains("/web/main")) {
            String existing = jar.header();
            if (!existing.isEmpty()) return existing;
        }
        Map<String, String> q = query(finalUrl);
        String lt = q.getOrDefault("lt", "");
        String reqId = q.getOrDefault("reqId", "");
        String appId = q.getOrDefault("appId", "");
        if (lt.isEmpty() || reqId.isEmpty() || appId.isEmpty()) {
            throw new IOException("天翼登录页参数不完整（lt/reqId/appId），可能被风控或页面改版");
        }
        String openBase = base("cloud189Open", "https://open.e.189.cn");
        Map<String, String> headers = new LinkedHashMap<>();
        headers.put("lt", lt);
        headers.put("reqid", reqId);
        headers.put("referer", finalUrl);
        headers.put("origin", openBase);
        headers.put("User-Agent", BROWSER_UA);

        FormBody appConfBody = new FormBody.Builder()
                .add("version", "2.0").add("appKey", appId).build();
        RawResp appResp = call("POST", openBase + "/api/logbox/oauth2/appConf.do",
                headers, appConfBody, jar, false);
        JSONObject appConf = new JSONObject(appResp.body);
        if (!"0".equals(appConf.optString("result", ""))) {
            throw new IOException("天翼登录配置失败：" + appConf.optString("msg", "未知错误"));
        }
        JSONObject appData = appConf.optJSONObject("data");
        if (appData == null) throw new IOException("天翼登录配置为空");

        FormBody encBody = new FormBody.Builder().add("appId", appId).build();
        RawResp encResp = call("POST", openBase + "/api/logbox/config/encryptConf.do",
                headers, encBody, jar, false);
        JSONObject encConf = new JSONObject(encResp.body);
        int encResult = encConf.optInt("result", -1);
        if (encResult != 0) throw new IOException("天翼获取加密配置失败：" + encConf.optString("msg", "未知错误"));
        JSONObject encData = encConf.optJSONObject("data");
        if (encData == null) throw new IOException("天翼加密配置为空");
        String pre = encData.optString("pre", "");
        String pubKey = encData.optString("pubKey", "");
        String userNameEnc = pre + rsaEncryptHex(user, pubKey);
        String passwordEnc = pre + rsaEncryptHex(password, pubKey);

        FormBody loginBody = new FormBody.Builder()
                .add("version", "v2.0")
                .add("apToken", "")
                .add("appKey", appId)
                .add("accountType", appData.optString("accountType", ""))
                .add("userName", userNameEnc)
                .add("epd", passwordEnc)
                .add("captchaType", "")
                .add("validateCode", "")
                .add("smsValidateCode", "")
                .add("captchaToken", "")
                .add("returnUrl", appData.optString("returnUrl", ""))
                .add("mailSuffix", appData.optString("mailSuffix", ""))
                .add("dynamicCheck", "FALSE")
                .add("clientType", appData.optString("clientType", ""))
                .add("cb_SaveName", "3")
                .add("isOauth2", String.valueOf(appData.optBoolean("isOauth2", false)))
                .add("state", "")
                .add("paramId", appData.optString("paramId", ""))
                .build();
        RawResp submit = call("POST", openBase + "/api/logbox/oauth2/loginSubmit.do",
                headers, loginBody, jar, false);
        JSONObject result = new JSONObject(submit.body);
        if (result.optInt("result", -1) != 0) {
            throw new IOException("天翼登录失败：" + result.optString("msg", "账号或密码不对"));
        }
        String cookie = jar.header();
        if (cookie.isEmpty()) throw new IOException("天翼登录成功但未返回 Cookie");
        return cookie;
    }

    private static String rsaEncryptHex(String text, String pubKeyBase64) throws Exception {
        String clean = pubKeyBase64 == null ? "" : pubKeyBase64.replaceAll("\\s+", "");
        byte[] der = Base64.getDecoder().decode(clean);
        java.security.PublicKey pub = KeyFactory.getInstance("RSA")
                .generatePublic(new X509EncodedKeySpec(der));
        Cipher cipher = Cipher.getInstance("RSA/ECB/PKCS1Padding");
        cipher.init(Cipher.ENCRYPT_MODE, pub);
        return hex(cipher.doFinal(text.getBytes(StandardCharsets.UTF_8)));
    }

    // ---------------------------------------------------------------- 迅雷

    private static final String XL_CLIENT_ID = "Xp6vsxz_7IYVw2BB";
    private static final String XL_CLIENT_SECRET = "Xp6vsy4tN9toTVdMSpomVdXpRmES";
    private static final String XL_PACKAGE = "com.xunlei.downloadprovider";
    private static final String XL_CLIENT_VERSION = "8.31.0.9726";
    private static final String XL_APP_ID = "40";
    private static final String XL_APP_KEY = "34a062aaa22f906fca4fefe9fb3a3021";
    private static final String XL_UA =
            "ANDROID-com.xunlei.downloadprovider/8.31.0.9726 netWorkType/5G appid/40 "
                    + "deviceName/Xiaomi_M2004j7ac deviceModel/M2004J7AC OSVersion/12 protocolVersion/301 "
                    + "platformVersion/10 sdkVersion/512000 Oauth2Client/0.9 "
                    + "(Linux 4_14_186-perf-gddfs8vbb238b) (JAVA 0)";

    public static String loginThunder(String username, String password) throws Exception {
        return loginThunder(username, password, "");
    }

    /**
     * OpenList Thunder 登录：v3 coreLogin（可带人工验证后回填的 creditkey）→
     * captcha/init → auth/signin/token 换 access_token + refresh_token。
     * 返回的 token_resp 带 expires_at，便于账号中心在过期前主动刷新。
     */
    public static String loginThunder(String username, String password, String creditKey) throws Exception {
        String user = username == null ? "" : username.trim();
        if (user.isEmpty() || password == null || password.isEmpty()) {
            throw new IllegalArgumentException("迅雷账号和密码都要填");
        }
        String deviceId = md5Hex(user + password);
        if (deviceId.length() != 32) deviceId = randomHex(16);
        XunleiLogin xl = new XunleiLogin(deviceId);

        String sessionId = xl.coreLogin(user, password,
                creditKey == null ? "" : creditKey.trim());
        if (sessionId.isEmpty()) throw new IOException("迅雷登录未返回 sessionID");
        String captchaToken = xl.refreshCaptchaTokenInLogin(user);
        JSONObject token = xl.signinToken(sessionId);

        JSONObject tr = new JSONObject();
        for (String k : new String[]{"access_token", "refresh_token", "token_type", "expires_in",
                "user_id", "sub", "scope", "userid"}) {
            if (token.has(k)) tr.put(k, token.get(k));
        }
        if (tr.optString("access_token", "").isEmpty()) {
            throw new IOException("迅雷登录未返回 access_token：" + token.optString("error_description",
                    token.optString("error", "未知错误")));
        }
        long ttl = token.optLong("expires_in", 0L);
        if (ttl > 0L) tr.put("expires_at", System.currentTimeMillis() + ttl * 1000L);
        JSONObject out = new JSONObject()
                .put("token_resp", tr)
                .put("deviceid", deviceId)
                .put("captchaToken", captchaToken)
                .put("tokenType", token.optString("token_type", "Bearer"));
        return out.toString();
    }

    /**
     * 迅雷登录触发 review_panel 时的短信验证会话：凭据保存在服务端内存，前端只拿
     * flowId；用户在应用内输入 6 位短信验证码后，由后端完成 checksms + report
     * 换取最终 creditkey，再重新走账号密码登录。
     */
    public static final class XunleiSmsFlow {
        private static final long TTL_MS = 10 * 60 * 1000L;
        final Map<String, String> baseParams;
        final String deviceSign;
        final String creditKey;
        final String smsToken;
        final String maskedMobile;
        final long createdAt;

        XunleiSmsFlow(Map<String, String> baseParams, String deviceSign, String creditKey,
                      String smsToken, String maskedMobile) {
            this.baseParams = baseParams;
            this.deviceSign = deviceSign;
            this.creditKey = creditKey;
            this.smsToken = smsToken;
            this.maskedMobile = maskedMobile == null ? "" : maskedMobile;
            this.createdAt = System.currentTimeMillis();
        }

        public boolean isExpired() {
            return System.currentTimeMillis() - createdAt > TTL_MS;
        }

        public String maskedMobile() {
            return maskedMobile;
        }
    }

    /** review_panel → sendsms：自动向绑定手机发送短信验证码并返回待填写会话。 */
    public static XunleiSmsFlow startXunleiSms(JSONObject review) throws Exception {
        if (review == null) throw new IOException("迅雷验证数据为空");
        String reviewUrl = review.optString("reviewurl", "");
        String deviceSign = firstNonEmpty(review, "deviceid", "devicesign");
        Map<String, String> base = new LinkedHashMap<>(query(reviewUrl));
        base.remove("deviceid");
        if (!deviceSign.isEmpty()) base.put("devicesign", deviceSign);
        String creditKey = firstNonEmpty(review, "creditkey");
        if (creditKey.isEmpty()) creditKey = base.getOrDefault("creditkey", "");
        base.put("creditkey", creditKey);
        base.put("smsEvent", "34");
        if (!base.containsKey("fromPlatformVersion") && base.containsKey("platformVersion")) {
            base.put("fromPlatformVersion", base.get("platformVersion"));
        }
        String url = base("xunlei", "https://xluser-ssl.xunlei.com")
                + "/xluser.core.login/v3/sendsms?" + buildQuery(base);
        RawResp r = call("GET", url, xunleiVerifyHeaders(), null, null, false);
        JSONObject j = parseLooseJson(r);
        int errorCode = j.optInt("errorCode", j.optInt("error_code", 0));
        String error = firstNonEmpty(j, "error_description", "error", "msg");
        if (errorCode != 0 || (!error.isEmpty() && !"success".equalsIgnoreCase(error))) {
            if (errorCode == 1007 || errorCode == 6) {
                throw new IOException("迅雷要求图形验证码，请稍后重试或改用验证页面完成验证");
            }
            String detail = !error.isEmpty() ? error : ("errorCode=" + errorCode);
            throw new IOException("迅雷发送短信验证码失败：" + detail);
        }
        String token = j.optString("token", "");
        if (token.isEmpty()) throw new IOException("迅雷发送验证码未返回 token");
        String nextCredit = firstNonEmpty(j, "creditkey");
        if (nextCredit.isEmpty()) nextCredit = creditKey;
        String masked = base.getOrDefault("mobile", "");
        return new XunleiSmsFlow(base, deviceSign, nextCredit, token, masked);
    }

    /** 应用内输入短信验证码 → checksms → credit/v1/report，返回最终 creditkey。 */
    public static String finishXunleiSms(XunleiSmsFlow flow, String smsCode) throws Exception {
        if (flow == null) throw new IOException("短信验证会话不存在，请重新登录获取验证码");
        String code = smsCode == null ? "" : smsCode.trim();
        if (!code.matches("\\d{6}")) throw new IOException("请输入 6 位短信验证码");
        Map<String, String> params = new LinkedHashMap<>(flow.baseParams);
        params.put("creditkey", flow.creditKey);
        params.put("smsEvent", "34");
        params.put("token", flow.smsToken);
        params.put("smsCode", code);
        MultipartBody.Builder mb = new MultipartBody.Builder().setType(MultipartBody.FORM);
        for (Map.Entry<String, String> e : params.entrySet()) {
            if (e.getValue() != null) mb.addFormDataPart(e.getKey(), e.getValue());
        }
        RawResp r = call("POST", base("xunlei", "https://xluser-ssl.xunlei.com")
                        + "/xluser.core.login/v3/checksms",
                xunleiVerifyHeaders(), mb.build(), null, false);
        Map<String, String> cookies = responseCookies(r);
        mergeBodyCookies(cookies, r.body);
        JSONObject j = null;
        try {
            j = parseLooseJson(r);
        } catch (Exception ignored) {
        }
        String blog = j == null ? "" : firstNonEmpty(j, "blogresult");
        if (blog.isEmpty()) blog = cookies.getOrDefault("blogresult", "");
        String err = j == null ? "" : firstNonEmpty(j, "error_description", "error", "msg");
        if (err.isEmpty()) err = cookies.getOrDefault("error", "");
        boolean ok = "0".equals(blog) || (blog.isEmpty() && err.isEmpty());
        if (!ok) {
            if (err.isEmpty() || err.matches("(?i).*(sms|code|verify).*")) {
                throw new IOException("短信验证码不对或已过期，请检查后重新输入");
            }
            throw new IOException("短信验证码验证失败：" + err);
        }
        String securityToken = j == null ? "" : firstNonEmpty(j, "securitytoken", "securityToken");
        if (securityToken.isEmpty()) {
            securityToken = cookies.getOrDefault("securitytoken",
                    cookies.getOrDefault("securityToken", ""));
        }
        if (securityToken.isEmpty()) throw new IOException("迅雷验证未返回安全令牌，请重新获取验证码");
        String checkCredit = j == null ? "" : firstNonEmpty(j, "creditkey");
        if (checkCredit.isEmpty()) checkCredit = cookies.getOrDefault("creditkey", flow.creditKey);
        Map<String, String> report = new LinkedHashMap<>();
        report.put("deviceid", flow.deviceSign);
        report.put("creditkey", checkCredit);
        report.put("type", "sms");
        report.put("scene", "34");
        report.put("userid", flow.baseParams.getOrDefault("userID", ""));
        report.put("data", securityToken);
        report.put("result", blog.isEmpty() ? "0" : blog);
        report.put("appid", flow.baseParams.getOrDefault("appid", XL_APP_ID));
        RawResp rr = call("GET", base("xunlei", "https://xluser-ssl.xunlei.com")
                        + "/credit/v1/report?" + buildQuery(report),
                xunleiVerifyHeaders(), null, null, false);
        JSONObject rj = parseLooseJson(rr);
        int rc = rj.optInt("code", 0);
        String finalCredit = firstNonEmpty(rj, "creditkey");
        if (rc != 200 || finalCredit.isEmpty()) {
            String detail = firstNonEmpty(rj, "msg", "error_description", "error");
            throw new IOException("迅雷短信验证确认失败" + (detail.isEmpty() ? "" : "：" + detail));
        }
        return finalCredit;
    }

    private static Map<String, String> xunleiVerifyHeaders() {
        Map<String, String> h = new LinkedHashMap<>();
        h.put("User-Agent", XL_UA);
        h.put("accept", "*/*");
        h.put("origin", "https://i.xunlei.com");
        h.put("referer", "https://i.xunlei.com/xlcaptcha/android.html");
        return h;
    }

    private static String buildQuery(Map<String, String> params) {
        StringBuilder sb = new StringBuilder();
        for (Map.Entry<String, String> e : params.entrySet()) {
            if (e.getKey() == null || e.getValue() == null) continue;
            if (sb.length() > 0) sb.append('&');
            sb.append(urlEnc(e.getKey())).append('=').append(urlEnc(e.getValue()).replace("+", "%20"));
        }
        return sb.toString();
    }

    private static JSONObject parseLooseJson(RawResp r) throws Exception {
        String b = r.body == null ? "" : r.body.trim();
        if (b.startsWith("{")) return new JSONObject(b);
        int start = b.indexOf('{');
        int end = b.lastIndexOf('}');
        if (start >= 0 && end > start) {
            try {
                return new JSONObject(b.substring(start, end + 1));
            } catch (Exception ignored) {
            }
        }
        throw new IOException("接口返回不是 JSON（HTTP " + r.code + "）："
                + (b.length() > 160 ? b.substring(0, 160) + "…" : b));
    }

    private static Map<String, String> responseCookies(RawResp r) {
        Map<String, String> out = new LinkedHashMap<>();
        if (r.headers == null) return out;
        for (String sc : r.headers.values("Set-Cookie")) {
            if (sc == null || sc.isEmpty()) continue;
            String pair = sc.split(";", 2)[0].trim();
            int eq = pair.indexOf('=');
            if (eq <= 0) continue;
            out.put(pair.substring(0, eq).trim(), decodeCookie(pair.substring(eq + 1).trim()));
        }
        return out;
    }

    private static void mergeBodyCookies(Map<String, String> out, String body) {
        if (body == null || body.isEmpty()) return;
        try {
            java.util.regex.Matcher m = java.util.regex.Pattern.compile(
                    "(?:document\\.)?cookie\\s*=\\s*['\"]([^'\"]+)['\"]",
                    java.util.regex.Pattern.CASE_INSENSITIVE).matcher(body);
            while (m.find()) parseCookiePair(m.group(1), out);
            java.util.regex.Matcher sc = java.util.regex.Pattern.compile(
                    "setCookie\\s*\\(\\s*['\"]([^'\"]+)['\"]\\s*,\\s*['\"]([^'\"]*)['\"]",
                    java.util.regex.Pattern.CASE_INSENSITIVE).matcher(body);
            while (sc.find()) out.put(sc.group(1).trim(), decodeCookie(sc.group(2).trim()));
        } catch (Exception ignored) {
        }
    }

    private static void parseCookiePair(String raw, Map<String, String> out) {
        if (raw == null) return;
        for (String piece : raw.split("[;,]")) {
            String pair = piece.trim();
            int eq = pair.indexOf('=');
            if (eq <= 0) continue;
            String k = pair.substring(0, eq).trim();
            if (!k.matches("[A-Za-z0-9_.-]+")) continue;
            out.put(k, decodeCookie(pair.substring(eq + 1).trim()));
        }
    }

    private static String decodeCookie(String v) {
        if (v == null || v.indexOf('%') < 0) return v == null ? "" : v;
        try {
            return URLDecoder.decode(v, "UTF-8");
        } catch (Exception e) {
            return v;
        }
    }

    private static final class XunleiLogin {
        final String deviceId;

        XunleiLogin(String deviceId) {
            this.deviceId = deviceId;
        }

        Map<String, String> commonHeaders() {
            Map<String, String> h = new LinkedHashMap<>();
            h.put("User-Agent", XL_UA);
            h.put("accept", "application/json;charset=UTF-8");
            h.put("x-device-id", deviceId);
            h.put("x-client-id", XL_CLIENT_ID);
            h.put("x-client-version", XL_CLIENT_VERSION);
            h.put("Content-Type", "application/json; charset=utf-8");
            return h;
        }

        String deviceSign() throws Exception {
            return "div101." + deviceId + md5Hex(sha1Hex(
                    deviceId + XL_PACKAGE + XL_APP_ID + XL_APP_KEY));
        }

        String coreLogin(String username, String password, String creditKey) throws Exception {
            JSONObject body = new JSONObject()
                    .put("protocolVersion", "301")
                    .put("sequenceNo", "1000012")
                    .put("platformVersion", "10")
                    .put("isCompressed", "0")
                    .put("appid", XL_APP_ID)
                    .put("clientVersion", XL_CLIENT_VERSION)
                    .put("peerID", "00000000000000000000000000000000")
                    .put("appName", "ANDROID-com.xunlei.downloadprovider")
                    .put("sdkVersion", "512000")
                    .put("devicesign", deviceSign())
                    .put("netWorkType", "WIFI")
                    .put("providerName", "NONE")
                    .put("deviceModel", "M2004J7AC")
                    .put("deviceName", "Xiaomi_M2004j7ac")
                    .put("OSVersion", "12")
                    .put("creditkey", creditKey == null ? "" : creditKey)
                    .put("hl", "zh-CN")
                    .put("userName", username)
                    .put("passWord", password)
                    .put("verifyKey", "")
                    .put("verifyCode", "")
                    .put("isMd5Pwd", "0");
            Map<String, String> h = commonHeaders();
            h.put("User-Agent", "android-ok-http-client/xl-acc-sdk/version-5.0.12.512000");
            RawResp r = call("POST", base("xunlei", "https://xluser-ssl.xunlei.com")
                            + "/xluser.core.login/v3/login",
                    h, RequestBody.create(JSON_TYPE, body.toString()), null, false);
            JSONObject j = parseBody(r);
            String err = j.optString("error", "");
            int code = j.optInt("error_code", 0);
            String reviewUrl = firstNonEmpty(j, "reviewurl", "url");
            String initialCredit = firstNonEmpty(j, "creditkey");
            /*
             * 上游实际返回可能是 error=review_panel，也可能把说明放在
             * error_description（如 Pull verification page）；只要响应带了
             * reviewurl + creditkey 就按人机验证处理，别当普通登录失败丢掉。
             */
            boolean reviewPanel = "review_panel".equalsIgnoreCase(err.trim())
                    || "review_panel".equalsIgnoreCase(j.optString("errorCode", "").trim())
                    || (!reviewUrl.isEmpty() && !initialCredit.isEmpty());
            if (reviewPanel) {
                if (!reviewUrl.isEmpty() || !initialCredit.isEmpty()) {
                    String sign = deviceSign();
                    String url = reviewUrl;
                    if (!url.isEmpty()) {
                        url += (url.contains("?") ? "&" : "?") + "deviceid=" + sign;
                    }
                    JSONObject review = new JSONObject()
                            .put("creditkey", initialCredit)
                            .put("reviewurl", url)
                            .put("deviceid", sign)
                            .put("devicesign", sign);
                    throw new VerificationRequiredException("迅雷登录需要人机验证", review);
                }
            }
            if ((!err.isEmpty() && !"success".equalsIgnoreCase(err)) || code != 0) {
                String detail = firstNonEmpty(j, "error_description", "error", "msg");
                String review = firstNonEmpty(j, "reviewurl", "url");
                String credit = firstNonEmpty(j, "creditkey");
                StringBuilder sb = new StringBuilder("迅雷登录失败");
                if (!detail.isEmpty()) sb.append("：").append(detail);
                if (code != 0) sb.append("（error_code=").append(code).append("）");
                if (!review.isEmpty()) sb.append("；需要人机验证：").append(review);
                if (!credit.isEmpty()) sb.append("；creditkey=").append(credit);
                throw new IOException(sb.toString());
            }
            String session = j.optString("sessionID", "");
            if (session.isEmpty()) session = j.optString("sessionId", "");
            return session;
        }

        String refreshCaptchaTokenInLogin(String username) throws Exception {
            Map<String, String> meta = new LinkedHashMap<>();
            if (username.matches(".*@.*\\..*")) {
                meta.put("email", username);
            } else if (username.length() >= 11 && username.length() <= 18) {
                meta.put("phone_number", username);
            } else {
                meta.put("username", username);
            }
            // OpenList Thunder RefreshCaptchaTokenInLogin：登录态初始化只带账号标识，
            // 不传 timestamp/captcha_sign（带上会被迅雷判 invalid captcha_sign）。
            JSONObject body = new JSONObject()
                    .put("action", "POST:/v1/auth/signin/token")
                    .put("captcha_token", "")
                    .put("client_id", XL_CLIENT_ID)
                    .put("device_id", deviceId)
                    .put("meta", new JSONObject(meta))
                    .put("redirect_uri", "xlaccsdk01://xunlei.com/callback?state=harbor");
            RawResp r = call("POST", base("xunlei", "https://xluser-ssl.xunlei.com")
                            + "/v1/shield/captcha/init",
                    commonHeaders(), RequestBody.create(JSON_TYPE, body.toString()), null, false);
            JSONObject j = parseBody(r);
            String error = j.optString("error", "");
            if (!error.isEmpty() && !"success".equalsIgnoreCase(error)) {
                throw new IOException("迅雷验证码初始化失败：" + j.optString("error_description", error));
            }
            String url = j.optString("url", "");
            if (!url.isEmpty()) {
                throw new IOException("迅雷登录需要人机验证，请在浏览器打开后重试：" + url);
            }
            String token = j.optString("captcha_token", "");
            if (token.isEmpty()) throw new IOException("迅雷验证码初始化未返回 captcha_token");
            return token;
        }

        /** OpenList RefreshCaptchaTokenAtLogin：登录后 captcha_token 过期（error_code=9）时重新申请。 */
        String refreshCaptchaTokenAtLogin(String action, String userId, String currentCaptcha) throws Exception {
            long ts = System.currentTimeMillis();
            JSONObject meta = new JSONObject()
                    .put("client_version", XL_CLIENT_VERSION)
                    .put("package_name", XL_PACKAGE)
                    .put("user_id", userId == null ? "" : userId)
                    .put("timestamp", String.valueOf(ts))
                    .put("captcha_sign", captchaSign(ts));
            JSONObject body = new JSONObject()
                    .put("action", action == null ? "" : action)
                    .put("captcha_token", currentCaptcha == null ? "" : currentCaptcha)
                    .put("client_id", XL_CLIENT_ID)
                    .put("device_id", deviceId)
                    .put("meta", meta)
                    .put("redirect_uri", "xlaccsdk01://xunlei.com/callback?state=harbor");
            RawResp r = call("POST", base("xunlei", "https://xluser-ssl.xunlei.com")
                            + "/v1/shield/captcha/init",
                    commonHeaders(), RequestBody.create(JSON_TYPE, body.toString()), null, false);
            JSONObject j = parseBody(r);
            String error = firstNonEmpty(j, "error_description", "error");
            int code = j.optInt("error_code", 0);
            if ((!j.optString("error", "").isEmpty() && !"success".equalsIgnoreCase(j.optString("error", "")))
                    || code != 0) {
                throw new IOException("迅雷验证码初始化失败：" + error + (code != 0 ? "（error_code=" + code + "）" : ""));
            }
            String url = j.optString("url", "");
            if (!url.isEmpty()) {
                throw new IOException("迅雷需要人机验证，请在浏览器打开后重试：" + url);
            }
            String token = j.optString("captcha_token", "");
            if (token.isEmpty()) throw new IOException("迅雷验证码初始化未返回 captcha_token");
            return token;
        }

        JSONObject signinToken(String sessionId) throws Exception {
            JSONObject body = new JSONObject()
                    .put("client_id", XL_CLIENT_ID)
                    .put("client_secret", XL_CLIENT_SECRET)
                    .put("provider", "access_end_point_token")
                    .put("signin_token", sessionId);
            RawResp r = call("POST", base("xunlei", "https://xluser-ssl.xunlei.com")
                            + "/v1/auth/signin/token",
                    commonHeaders(), RequestBody.create(JSON_TYPE, body.toString()), null, false);
            JSONObject j = parseBody(r);
            JSONObject nested = j.optJSONObject("token_resp");
            if (nested != null) {
                for (String k : new String[]{"access_token", "refresh_token", "token_type",
                        "expires_in", "user_id", "sub", "scope", "userid"}) {
                    if (!nested.has(k) && j.has(k)) nested.put(k, j.get(k));
                }
                return nested;
            }
            return j;
        }

        private String captchaSign(long timestamp) throws Exception {
            String str = XL_CLIENT_ID + XL_CLIENT_VERSION + XL_PACKAGE + deviceId + timestamp;
            // OpenList thunder meta.go 的 default algorithms（逗号分隔，逐项拼接 MD5）。
            String algorithms = "9uJNVj/wLmdwKrJaVj/omlQ,"
                    + "Oz64Lp0GigmChHMf/6TNfxx7O9PyopcczMsnf,"
                    + "Eb+L7Ce+Ej48u,jKY0,"
                    + "ASr0zCl6v8W4aidjPK5KHd1Lq3t+vBFf41dqv5+fnOd,"
                    + "wQlozdg6r1qxh0eRmt3QgNXOvSZO6q/GXK,"
                    + "gmirk+ciAvIgA/cxUUCema47jr/YToixTT+Q6O,"
                    + "5IiCoM9B1/788ntB,"
                    + "P07JH0h6qoM6TSUAK2aL9T5s2QBVeY9JWvalf,"
                    + "+oK0AN";
            for (String algo : algorithms.split(",")) str = md5Hex(str + algo);
            return "1." + str;
        }
    }

    // ---------------------------------------------------------------- 迅雷网页端 Token

    // 网页端登录（pan.xunlei.com）的 access_token 绑定的 aud=网页 client_id；
    // 用 APP client_id 去换 captcha token 会被网盘接口判 client_id not match。
    // 网页端 captcha_sign 由前端固定 12 层加盐 MD5 生成（逆向自 1.93.56 前端 bundle）。
    private static final String XL_WEB_CLIENT_ID = "Xqp0kJBXWhwaTpB6";
    private static final String XL_WEB_CLIENT_VERSION = "1.93.56";
    private static final String XL_WEB_PACKAGE = "pan.xunlei.com";
    private static final String XL_WEB_HOST = "pan.xunlei.com";
    private static final String XL_WEB_UA =
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) "
                    + "Chrome/159.0.0.0 Safari/537.36 Edg/159.0.0.0";
    private static final String[] XL_WEB_SALTS = {
            "Q4TRXtbex9XRjO1HrYic",
            "575u",
            "4VRK/ADxz3CED7R3yfPmumBU",
            "d+t5w3jcpUVtdF",
            "JRMWS2QNJG5+05CyTDE1STTQiq1dIg",
            "w8hljQOekPa6lIn3m",
            "tnrLZjXoreynqCaWw",
            "Nt/eZxxy+OyybU4KVWDR",
            "RuBm/7bXCsT/NmEP/spUmvz4Kb/Vas",
            "hX2DIpcsxnXzQkU7e",
            "CM03jfs+Lt1N9TFcG7FY8jIYG",
            "5WYwAzyAHQUcFagZphVNXVGdSLvnYchs",
    };

    /**
     * Android/OpenList 登录态（账号密码或 refresh_token 换来的 access_token）的
     * captcha_token 过期后重新申请；action 必须与真实请求一致，如 GET:/drive/v1/files。
     */
    public static String xunleiLoginCaptchaToken(String accessToken, String deviceId,
                                                  String userId, String action,
                                                  String currentCaptchaToken) throws Exception {
        String dev = deviceId == null ? "" : deviceId.trim();
        if (dev.isEmpty()) throw new IllegalArgumentException("迅雷 deviceId 为空");
        XunleiLogin xl = new XunleiLogin(dev);
        String uid = userId == null ? "" : userId.trim();
        if (uid.isEmpty()) {
            JSONObject p = jwtPayload(accessToken == null ? "" : accessToken.trim()
                    .replaceFirst("(?i)^Bearer\\s+", ""));
            if (p != null) uid = p.optString("sub", "");
        }
        return xl.refreshCaptchaTokenAtLogin(action, uid, currentCaptchaToken);
    }

    /** 粘贴的是迅雷网页端登录得到的 JWT（aud = 网页 client_id）时返回 true。 */
    public static boolean isXunleiWebToken(String token) {
        JSONObject p = jwtPayload(token);
        return p != null && XL_WEB_CLIENT_ID.equals(jwtAud(p));
    }

    /**
     * 用网页端 access_token 换一个网盘接口可用的 captcha_token。
     * action 需与真实请求一致，例如 GET:/drive/v1/files。
     */
    public static String xunleiWebCaptchaToken(String token, String deviceId, String action) throws Exception {
        if (token == null || token.trim().isEmpty()) throw new IllegalArgumentException("迅雷 access_token 为空");
        String dev = deviceId == null ? "" : deviceId.trim();
        if (dev.isEmpty()) throw new IllegalArgumentException("迅雷 deviceId 为空");
        JSONObject payload = jwtPayload(token);
        String userId = payload == null ? "" : payload.optString("sub", "");
        long ts = System.currentTimeMillis();
        String sign = xunleiWebCaptchaSign(XL_WEB_CLIENT_ID, XL_WEB_CLIENT_VERSION,
                XL_WEB_PACKAGE, dev, String.valueOf(ts));
        JSONObject meta = new JSONObject()
                .put("package_name", XL_WEB_PACKAGE)
                .put("client_version", XL_WEB_CLIENT_VERSION)
                .put("captcha_sign", sign)
                .put("timestamp", String.valueOf(ts));
        if (!userId.isEmpty()) meta.put("user_id", userId);
        JSONObject body = new JSONObject()
                .put("client_id", XL_WEB_CLIENT_ID)
                .put("action", action)
                .put("device_id", dev)
                .put("captcha_token", "")
                .put("meta", meta);
        Map<String, String> h = new LinkedHashMap<>();
        h.put("User-Agent", XL_WEB_UA);
        h.put("accept", "*/*");
        h.put("origin", "https://pan.xunlei.com");
        h.put("referer", "https://pan.xunlei.com/");
        h.put("x-device-id", dev);
        h.put("x-client-id", XL_WEB_CLIENT_ID);
        h.put("Content-Type", "application/json; charset=utf-8");
        h.put("Authorization", "Bearer " + token.trim());
        RawResp r = call("POST", base("xunlei", "https://xluser-ssl.xunlei.com")
                        + "/v1/shield/captcha/init",
                h, RequestBody.create(JSON_TYPE, body.toString()), null, false);
        JSONObject j = parseBody(r);
        String error = j.optString("error", "");
        if (!error.isEmpty() && !"success".equalsIgnoreCase(error)) {
            throw new IOException("迅雷网页验证码初始化失败："
                    + j.optString("error_description", error));
        }
        String url = j.optString("url", "");
        if (!url.isEmpty()) throw new IOException("迅雷需要人机验证，请在浏览器打开后重试：" + url);
        String cap = j.optString("captcha_token", "");
        if (cap.isEmpty()) throw new IOException("迅雷网页验证码初始化未返回 captcha_token");
        return cap;
    }

    public static String xunleiWebCaptchaSign(String clientId, String clientVersion, String packageName,
                                               String deviceId, String timestamp) throws Exception {
        String str = clientId + clientVersion + packageName + deviceId + timestamp;
        for (String salt : XL_WEB_SALTS) str = md5Hex(str + salt);
        return "1." + str;
    }

    private static JSONObject jwtPayload(String token) {
        if (token == null) return null;
        String[] parts = token.trim().split("\\.");
        if (parts.length < 2) return null;
        try {
            String b64 = parts[1].replace('-', '+').replace('_', '/');
            while (b64.length() % 4 != 0) b64 += "=";
            return new JSONObject(new String(Base64.getDecoder().decode(b64), StandardCharsets.UTF_8));
        } catch (Exception e) {
            return null;
        }
    }

    private static String jwtAud(JSONObject payload) {
        Object a = payload.opt("aud");
        if (a instanceof org.json.JSONArray) {
            org.json.JSONArray arr = (org.json.JSONArray) a;
            return arr.length() > 0 ? arr.optString(0, "") : "";
        }
        return a == null ? "" : String.valueOf(a);
    }

    // ---------------------------------------------------------------- 移动 139

    private static final String MAIL_PUBLIC_KEY =
            "MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAnsOHTFtwW5rq/8gGhPlM5Z3RPdeN/d+FYIHb5JmcfBOCozXuT8c+0anvxtkjzghixwNlnmBuhN8OYfS789YuH/qReQbHC7OdlisLildNWPHRNUYcPa0W3lXSG3+81CXK7FDXPvXo5ubw2GqVbIsccMarI1dyfXdi4ITiCXvmM9wYBdUs9yXtoorhlpyYUI2GV8HNsQjWK9P5QZHT3ox5Qy+mjRmvv6RUFJLPOMkOS/pGZ0DwC1ypFZBxstW0/ftVupdOmGWvW7J2/e3dq3A/UvIkC4YUY/diL1wighJx1G9MiRROISjNMvNyUDSTqPJy516+l3sgHEbc067QIJx2NQIDAQAB";
    private static final String KEY_HEX_1 = "73634235495062495331515373756c734e7253306c673d3d";
    private static final String KEY_HEX_2 = "7150714477323633586746674c337538";
    private static final Map<String, Sms139State> SMS_139 = new ConcurrentHashMap<>();

    private static final class Sms139State {
        final CookieBag cookies;
        final String riskCode;
        final long at = System.currentTimeMillis();

        Sms139State(CookieBag cookies, String riskCode) {
            this.cookies = cookies;
            this.riskCode = riskCode;
        }
    }

    /**
     * 139 密码登录。若触发短信风控：smsCode 为空时自动发短信并抛 SmsRequiredException；
     * 带 smsCode 再次调用则用缓存的风控会话完成验证。
     */
    public static String loginMobile139(String username, String password, String smsCode) throws Exception {
        String user = username == null ? "" : username.trim();
        String code = smsCode == null ? "" : smsCode.trim();
        if (user.isEmpty()) throw new IllegalArgumentException("移动云盘账号不能为空");
        String key = user.toLowerCase(Locale.ROOT);
        Sms139State pending = SMS_139.get(key);
        if (!code.isEmpty() && pending != null && System.currentTimeMillis() - pending.at < 10 * 60_000L) {
            String sid = verify139Sms(pending.cookies, pending.riskCode, user, code);
            SMS_139.remove(key);
            String artifact = step2_139(sid, pending.cookies);
            String auth = step3_139(user, artifact);
            return new JSONObject().put("Authorization", auth).toString();
        }
        if (password == null || password.isEmpty()) throw new IllegalArgumentException("移动云盘密码不能为空");

        CookieBag jar = new CookieBag();
        String cguid = String.valueOf(System.currentTimeMillis());
        FormBody form = new FormBody.Builder()
                .add("UserName", user)
                .add("passOld", "")
                .add("auto", "on")
                .add("Password", sha1Hex("fetion.com.cn:" + password))
                .add("webIndexPagePwdLogin", "1")
                .add("pwdType", "1")
                .add("clientId", "1003")
                .add("authType", "2")
                .build();
        Map<String, String> h = new LinkedHashMap<>();
        h.put("accept", "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8");
        h.put("accept-language", "zh-CN,zh;q=0.9,en;q=0.8");
        h.put("content-type", "application/x-www-form-urlencoded");
        h.put("origin", "https://mail.10086.cn");
        String b64u = Base64.getEncoder().encodeToString(user.getBytes(StandardCharsets.UTF_8));
        h.put("referer", "https://mail.10086.cn/default.html?&s=1&v=0&u=" + b64u
                + "&m=1&ec=S001&resource=indexLogin&clientid=1003&auto=on&cguid=" + cguid + "&mtime=45");
        h.put("user-agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
                + "(KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36 Edg/141.0.0.0");
        RawResp r = call("POST", base("mobile139Mail", "https://mail.10086.cn") + "/Login/Login.ashx",
                h, form, jar, false);
        String location = r.header("Location");
        if (location != null && !location.isEmpty()) {
            String risk = queryParam(location, "ec");
            if (!risk.isEmpty()) {
                if (smsSceneForRisk(risk) <= 0) {
                    throw new IOException("139 邮箱风控触发：" + risk + "，当前不支持该验证方式");
                }
                if (code.isEmpty()) {
                    send139Sms(jar, risk, user);
                    SMS_139.put(key, new Sms139State(jar, risk));
                    prune139Sms();
                    throw new SmsRequiredException("139 邮箱触发短信验证，验证码已发送，请填写短信验证码后继续登录");
                }
                String sid = verify139Sms(jar, risk, user, code);
                String artifact = step2_139(sid, jar);
                String auth = step3_139(user, artifact);
                return new JSONObject().put("Authorization", auth).toString();
            }
        }
        String sid = location == null ? "" : queryParam(location, "sid");
        if (sid.isEmpty()) sid = jar.get("Os_SSo_Sid");
        if (sid.isEmpty()) sid = jar.get("sid");
        if (sid.isEmpty()) throw new IOException("139 登录成功但未拿到 sid（可能账号或密码不对）");
        String artifact = step2_139(sid, jar);
        String auth = step3_139(user, artifact);
        return new JSONObject().put("Authorization", auth).toString();
    }

    private static int smsSceneForRisk(String riskCode) {
        if ("PML401010062".equals(riskCode)) return 2;
        if ("MW0016".equals(riskCode)) return 4;
        if ("S025".equals(riskCode) || "S035".equals(riskCode)) return 1;
        return 0;
    }

    private static void prune139Sms() {
        long now = System.currentTimeMillis();
        for (Map.Entry<String, Sms139State> e : SMS_139.entrySet()) {
            if (now - e.getValue().at > 10 * 60_000L) SMS_139.remove(e.getKey());
        }
    }

    private static String email139Encrypt(String account) throws Exception {
        byte[] der = Base64.getDecoder().decode(MAIL_PUBLIC_KEY);
        java.security.PublicKey pub = KeyFactory.getInstance("RSA")
                .generatePublic(new X509EncodedKeySpec(der));
        Cipher c = Cipher.getInstance("RSA/ECB/PKCS1Padding");
        c.init(Cipher.ENCRYPT_MODE, pub);
        return Base64.getEncoder().encodeToString(c.doFinal(account.getBytes(StandardCharsets.UTF_8)));
    }

    private static String xmlField(String name, String value) {
        return "<string name=\"" + xmlEscape(name) + "\">" + xmlEscape(value == null ? "" : value) + "</string>";
    }

    private static String xmlEscape(String s) {
        return s.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
                .replace("\"", "&quot;").replace("'", "&apos;");
    }

    private static Map<String, String> mailXmlHeaders(CookieBag jar) {
        Map<String, String> h = new LinkedHashMap<>();
        h.put("Cookie", jar.header());
        h.put("Content-Type", "application/xml; charset=utf-8");
        h.put("User-Agent", "okhttp/4.12.0");
        return h;
    }

    private static void send139Sms(CookieBag jar, String riskCode, String user) throws Exception {
        int scene = smsSceneForRisk(riskCode);
        if (scene <= 0) throw new IOException("139 风控不支持短信验证：" + riskCode);
        String loginName = email139Encrypt(user);
        String xml = "<object>"
                + xmlField("loginName", loginName)
                + xmlField("fv", "4")
                + xmlField("clientId", "1003")
                + xmlField("eMode", "1")
                + xmlField("loginFailureUrl", "")
                + xmlField("loginSuccessUrl", "")
                + xmlField("verifyCode", "")
                + xmlField("version", "1.0")
                + xmlField("scene", String.valueOf(scene))
                + "</object>";
        String url = base("mobile139Mail", "https://mail.10086.cn")
                + "/s?func=login%3AsendSmsCodeByScene&cguid=" + System.currentTimeMillis();
        RawResp r = call("POST", url, mailXmlHeaders(jar), RequestBody.create(XML_TYPE, xml), jar, false);
        JSONObject j = parse139MailBody(r.body);
        String c = j.optString("code", "");
        if ("S_OK".equals(c)) return;
        String msg;
        switch (c) {
            case "PML401010021":
            case "PML401010022":
                msg = "139 邮箱要求先完成图形验证，暂时无法发送短信验证码";
                break;
            case "PML404010001":
                msg = "139 邮箱短信验证码发送过于频繁，请稍后再试";
                break;
            case "PML401010002":
                msg = "139 邮箱拒绝了短信验证参数";
                break;
            default:
                msg = "139 发送短信验证码失败：" + c + " " + j.optString("summary", "");
        }
        throw new IOException(msg);
    }

    private static String verify139Sms(CookieBag jar, String riskCode, String user, String smsCode) throws Exception {
        if (smsSceneForRisk(riskCode) <= 0) throw new IOException("139 风控不支持短信验证：" + riskCode);
        String loginName = email139Encrypt(user);
        String pwdType = "MW0016".equals(riskCode) ? xmlField("pwdType", "1") : "";
        String xml = "<object>"
                + xmlField("clientId", "1003")
                + xmlField("version", "4")
                + xmlField("loginType", "0")
                + xmlField("authType", "2")
                + xmlField("loginName", loginName)
                + xmlField("eMode", "1")
                + xmlField("loginPassword", sha1Hex("fetion.com.cn:" + smsCode))
                + xmlField("createAutoLoginSecretKey", "1")
                + xmlField("verifyCode", "")
                + xmlField("verifyAgentId", "")
                + xmlField("reqFrom", "3")
                + xmlField("needWCookie", "1")
                + pwdType
                + "</object>";
        String url = base("mobile139Mail", "https://mail.10086.cn")
                + "/s?func=%2Flogin%2Finlogin.action&cguid=" + System.currentTimeMillis();
        RawResp r = call("POST", url, mailXmlHeaders(jar), RequestBody.create(XML_TYPE, xml), jar, false);
        JSONObject j = parse139MailBody(r.body);
        String c = j.optString("code", "");
        if (!"S_OK".equals(c)) {
            throw new IOException("139 短信验证码校验失败：" + c + " " + j.optString("summary", ""));
        }
        String sid = "";
        JSONObject var = j.optJSONObject("var");
        if (var != null) {
            String successUrl = var.optString("loginSuccessUrl", "");
            if (!successUrl.isEmpty()) sid = queryParam(successUrl, "sid");
        }
        if (sid.isEmpty()) sid = jar.get("Os_SSo_Sid");
        if (sid.isEmpty()) sid = jar.get("sid");
        if (sid.isEmpty()) throw new IOException("139 短信验证成功但未返回 sid");
        return sid;
    }

    private static String step2_139(String sid, CookieBag jar) throws Exception {
        String rmkey = jar.get("RMKEY");
        if (rmkey == null || rmkey.isEmpty()) throw new IOException("139 登录态缺少 RMKEY");
        String url = base("mobile139Sms", "https://smsrebuild1.mail.10086.cn")
                + "/setting/s?func=umc%3AgetArtifact&sid="
                + urlEnc(sid) + "&cguid=" + System.currentTimeMillis();
        Map<String, String> h = new LinkedHashMap<>();
        h.put("Cookie", "RMKEY=" + rmkey);
        h.put("Content-Type", "text/xml; charset=utf-8");
        h.put("User-Agent", "okhttp/4.12.0");
        RawResp r = call("POST", url, h, RequestBody.create(XML_TYPE, ""), null, false);
        JSONObject j = parseBody(r);
        JSONObject var = j.optJSONObject("var");
        String artifact = var == null ? "" : var.optString("artifact", "");
        if (artifact.isEmpty()) throw new IOException("139 换取 artifact 失败");
        return artifact;
    }

    private static String step3_139(String username, String artifact) throws Exception {
        String payload = "{"
                + "\"clientkey_decrypt\":\"l3TryM&Q+X7@dzwk)qP\","
                + "\"clienttype\":\"886\","
                + "\"cpid\":\"507\","
                + "\"dycpwd\":" + JSONObject.quote(artifact) + ","
                + "\"extInfo\":{\"ifOpenAccount\":\"0\"},"
                + "\"loginMode\":\"0\","
                + "\"msisdn\":" + JSONObject.quote(username) + ","
                + "\"pintype\":\"13\","
                + "\"secinfo\":" + JSONObject.quote(sha1Hex("fetion.com.cn:" + artifact).toUpperCase(Locale.ROOT)) + ","
                + "\"version\":\"20250901\""
                + "}";
        byte[] key1 = hexBytes(KEY_HEX_1);
        byte[] iv = new byte[16];
        new SecureRandom().nextBytes(iv);
        byte[] enc = aesCbcEncrypt(payload.getBytes(StandardCharsets.UTF_8), key1, iv);
        byte[] combined = new byte[iv.length + enc.length];
        System.arraycopy(iv, 0, combined, 0, iv.length);
        System.arraycopy(enc, 0, combined, iv.length, enc.length);
        String body = Base64.getEncoder().encodeToString(combined);
        Map<String, String> h = new LinkedHashMap<>();
        h.put("hcy-cool-flag", "1");
        h.put("x-huawei-channelSrc", "10246600");
        h.put("x-sdk-channelSrc", "");
        h.put("x-MM-Source", "0");
        h.put("x-UserAgent", "android|23116PN5BC|android15|1.2.6|||1440x3200|10246600");
        h.put("x-DeviceInfo", "4|127.0.0.1|5|1.2.6|Xiaomi|23116PN5BC||02-00-00-00-00-00|android 15|1440x3200|android|||");
        h.put("Content-Type", "text/plain;charset=UTF-8");
        h.put("User-Agent", "okhttp/3.12.2");
        RawResp r = call("POST", base("mobile139Sso", "https://user-njs.yun.139.com") + "/user/thirdlogin",
                h, RequestBody.create(TEXT_TYPE, body), null, false);
        if (r.code != 200) throw new IOException("139 单点登录失败：HTTP " + r.code);
        String outer = r.body.trim();
        String layer1;
        if (outer.startsWith("{")) {
            layer1 = outer;
        } else {
            byte[] decoded = Base64.getDecoder().decode(outer);
            if (decoded.length < 16) throw new IOException("139 单点登录响应过短");
            byte[] respIv = new byte[16];
            System.arraycopy(decoded, 0, respIv, 0, 16);
            byte[] ct = new byte[decoded.length - 16];
            System.arraycopy(decoded, 16, ct, 0, ct.length);
            layer1 = new String(aesCbcDecrypt(ct, key1, respIv), StandardCharsets.UTF_8);
        }
        JSONObject l1 = new JSONObject(layer1);
        String hexInner = l1.optString("data", "");
        if (hexInner.isEmpty()) throw new IOException("139 单点登录响应缺少 data");
        byte[] inner = aesEcbDecrypt(hexBytes(hexInner), hexBytes(KEY_HEX_2));
        JSONObject finalObj = new JSONObject(new String(inner, StandardCharsets.UTF_8));
        String authToken = finalObj.optString("authToken", "");
        String account = finalObj.optString("account", "");
        if (authToken.isEmpty() || account.isEmpty()) {
            throw new IOException("139 单点登录响应缺少 authToken/account");
        }
        return Base64.getEncoder().encodeToString(("pc:" + account + ":" + authToken)
                .getBytes(StandardCharsets.UTF_8));
    }

    // ---------------------------------------------------------------- 光鸭

    private static final Map<String, GuangyaSmsState> SMS_GUANGYA = new ConcurrentHashMap<>();

    private static final class GuangyaSmsState {
        final String verificationId;
        final String deviceId;
        final String captchaToken;
        final String phone;
        final String clientId;
        final long at = System.currentTimeMillis();

        GuangyaSmsState(String verificationId, String deviceId, String captchaToken,
                        String phone, String clientId) {
            this.verificationId = verificationId;
            this.deviceId = deviceId;
            this.captchaToken = captchaToken;
            this.phone = phone;
            this.clientId = clientId;
        }
    }

    public static void sendGuangyaSms(String phone, String clientId) throws Exception {
        String p = phone == null ? "" : phone.trim();
        String cid = clientId == null ? "" : clientId.trim();
        if (p.isEmpty()) throw new IllegalArgumentException("光鸭手机号不能为空");
        if (cid.isEmpty()) throw new IllegalArgumentException("光鸭短信登录必须填写 API client_id（OpenList 同样要求）");
        String dev = randomHex(16);
        String e164 = guangyaPhoneE164(p);
        Map<String, String> headers = guangyaHeaders(cid, dev);
        JSONObject meta = new JSONObject()
                .put("username", e164)
                .put("phone_number", e164)
                .put("VERIFICATION_PHONE", e164);
        JSONObject initBody = new JSONObject()
                .put("client_id", cid)
                .put("action", "POST:/v1/auth/verification")
                .put("device_id", dev)
                .put("meta", meta);
        JSONObject init = guangyaPost("/v1/shield/captcha/init", headers, initBody, "");
        String captcha = init.optString("captcha_token", "");
        if (captcha.isEmpty()) {
            throw new IOException("光鸭验证码初始化失败：" + guangyaError(init));
        }
        Map<String, String> h2 = new LinkedHashMap<>(headers);
        h2.put("X-Captcha-Token", captcha);
        JSONObject verBody = new JSONObject()
                .put("phone_number", e164)
                .put("target", "ANY")
                .put("client_id", cid);
        JSONObject ver = guangyaPost("/v1/auth/verification", h2, verBody, "");
        String verificationId = ver.optString("verification_id", "");
        if (verificationId.isEmpty()) {
            throw new IOException("光鸭发送短信失败：" + guangyaError(ver));
        }
        SMS_GUANGYA.put(guangyaKey(phone, cid), new GuangyaSmsState(verificationId, dev, captcha, phone, cid));
        long now = System.currentTimeMillis();
        for (Map.Entry<String, GuangyaSmsState> e : SMS_GUANGYA.entrySet()) {
            if (now - e.getValue().at > 10 * 60_000L) SMS_GUANGYA.remove(e.getKey());
        }
    }

    public static String verifyGuangyaSms(String phone, String clientId, String code) throws Exception {
        String p = phone == null ? "" : phone.trim();
        String cid = clientId == null ? "" : clientId.trim();
        String c = code == null ? "" : code.trim();
        if (p.isEmpty() || cid.isEmpty() || c.isEmpty()) {
            throw new IllegalArgumentException("光鸭手机号、client_id 和短信验证码都要填");
        }
        GuangyaSmsState state = SMS_GUANGYA.get(guangyaKey(phone, cid));
        if (state == null || System.currentTimeMillis() - state.at > 10 * 60_000L) {
            throw new IllegalStateException("光鸭验证码已过期或尚未发送，请先点「发送验证码」");
        }
        Map<String, String> headers = guangyaHeaders(cid, state.deviceId);
        JSONObject verifyBody = new JSONObject()
                .put("verification_id", state.verificationId)
                .put("verification_code", c)
                .put("client_id", cid);
        JSONObject ver = guangyaPost("/v1/auth/verification/verify", headers, verifyBody,
                state.captchaToken);
        String vtoken = ver.optString("verification_token", "");
        if (vtoken.isEmpty()) throw new IOException("光鸭短信验证码校验失败：" + guangyaError(ver));
        JSONObject signinBody = new JSONObject()
                .put("verification_code", c)
                .put("verification_token", vtoken)
                .put("username", guangyaPhoneE164(p))
                .put("client_id", cid);
        JSONObject out = guangyaPost("/v1/auth/signin", headers, signinBody, "");
        String at = out.optString("access_token", "");
        if (at.isEmpty()) throw new IOException("光鸭登录失败：" + guangyaError(out));
        JSONObject tr = new JSONObject();
        for (String k : new String[]{"access_token", "refresh_token", "token_type", "expires_in", "sub"}) {
            if (out.has(k)) tr.put(k, out.get(k));
        }
        JSONObject cred = new JSONObject()
                .put("token_resp", tr)
                .put("deviceid", state.deviceId)
                .put("client_id", cid)
                .put("captchaToken", state.captchaToken)
                .put("tokenType", out.optString("token_type", "Bearer"));
        SMS_GUANGYA.remove(guangyaKey(phone, cid));
        return cred.toString();
    }

    private static String guangyaKey(String phone, String clientId) {
        return (clientId == null ? "" : clientId.trim()) + "|"
                + (phone == null ? "" : phone.replaceAll("[^0-9]", ""));
    }

    private static String guangyaPhoneE164(String phone) {
        String p = phone == null ? "" : phone.trim().replace(" ", "");
        if (p.startsWith("+")) {
            if (p.startsWith("+86") && p.length() > 3) return "+86 " + p.substring(3);
            return p;
        }
        String digits = p.replaceAll("[^0-9]", "");
        if (digits.startsWith("86") && digits.length() > 11) digits = digits.substring(2);
        if (digits.length() == 11) return "+86 " + digits;
        return p;
    }

    private static Map<String, String> guangyaHeaders(String clientId, String deviceId) {
        Map<String, String> h = new LinkedHashMap<>();
        h.put("Accept", "application/json, text/plain, */*");
        h.put("Content-Type", "application/json");
        h.put("X-Device-Model", "chrome%2F147.0.0.0");
        h.put("X-Device-Name", "PC-Chrome");
        h.put("X-Device-Sign", "wdi10." + deviceId);
        h.put("X-Net-Work-Type", "NONE");
        h.put("X-OS-Version", "MacIntel");
        h.put("X-Platform-Version", "1");
        h.put("X-Protocol-Version", "301");
        h.put("X-Provider-Name", "NONE");
        h.put("X-SDK-Version", "9.0.2");
        h.put("X-Client-Id", clientId);
        h.put("X-Client-Version", "0.0.1");
        h.put("X-Device-Id", deviceId);
        h.put("User-Agent", BROWSER_UA);
        return h;
    }

    private static JSONObject guangyaPost(String path, Map<String, String> headers,
                                          JSONObject body, String captchaToken) throws Exception {
        Map<String, String> h = new LinkedHashMap<>(headers);
        if (captchaToken != null && !captchaToken.isEmpty()) h.put("X-Captcha-Token", captchaToken);
        RawResp r = call("POST", base("guangya", "https://account.guangyapan.com") + path, h,
                RequestBody.create(JSON_TYPE, body.toString()), null, false);
        JSONObject j = parseBody(r);
        if (r.code >= 400) {
            throw new IOException("光鸭请求失败：" + r.code + " " + guangyaError(j));
        }
        return j;
    }

    private static String guangyaError(JSONObject j) {
        String desc = j.optString("error_description", "").trim();
        if (!desc.isEmpty()) return desc;
        String err = j.optString("error", "").trim();
        if (!err.isEmpty()) return err;
        String msg = j.optString("message", j.optString("msg", "")).trim();
        return msg.isEmpty() ? "未知错误" : msg;
    }

    // ---------------------------------------------------------------- 通用 HTTP

    private static final class CookieBag {
        final Map<String, String> map = new LinkedHashMap<>();

        void add(String name, String value) {
            if (name != null && !name.isEmpty()) map.put(name, value == null ? "" : value);
        }

        String get(String name) {
            String v = map.get(name);
            return v == null ? "" : v;
        }

        String header() {
            StringBuilder sb = new StringBuilder();
            for (Map.Entry<String, String> e : map.entrySet()) {
                if (sb.length() > 0) sb.append("; ");
                sb.append(e.getKey()).append('=').append(e.getValue());
            }
            return sb.toString();
        }
    }

    private static final class RawResp {
        String url;
        int code;
        String body = "";
        Headers headers;
        RawResp redirect;

        String header(String name) {
            String v = headers == null ? null : headers.get(name);
            return v == null ? "" : v;
        }
    }

    private static RawResp call(String method, String url, Map<String, String> headers,
                                RequestBody body, CookieBag jar, boolean follow) throws Exception {
        String current = url;
        String currentMethod = method;
        RequestBody currentBody = body;
        for (int hop = 0; hop < 6; hop++) {
            Request.Builder rb = new Request.Builder().url(current);
            Map<String, String> h = headers == null ? new LinkedHashMap<>() : new LinkedHashMap<>(headers);
            if (jar != null && !jar.header().isEmpty() && !h.containsKey("Cookie")) {
                h.put("Cookie", jar.header());
            }
            boolean hasContentType = false;
            for (Map.Entry<String, String> e : h.entrySet()) {
                if (e.getValue() == null) continue;
                rb.header(e.getKey(), e.getValue());
                if ("Content-Type".equalsIgnoreCase(e.getKey())) hasContentType = true;
            }
            if (body != null || !"GET".equalsIgnoreCase(currentMethod) && !"HEAD".equalsIgnoreCase(currentMethod)) {
                RequestBody send = currentBody;
                if (send == null) send = RequestBody.create(null, new byte[0]);
                if (!hasContentType && send.contentType() != null) rb.header("Content-Type", send.contentType().toString());
                rb.method(currentMethod, send);
            } else {
                rb.method(currentMethod, null);
            }
            Response resp = CLIENT.newCall(rb.build()).execute();
            try {
                if (jar != null) {
                    for (String sc : resp.headers("Set-Cookie")) {
                        if (sc == null || sc.isEmpty()) continue;
                        String pair = sc.split(";", 2)[0];
                        int eq = pair.indexOf('=');
                        if (eq > 0) jar.add(pair.substring(0, eq).trim(), pair.substring(eq + 1).trim());
                    }
                }
                RawResp out = new RawResp();
                out.url = current;
                out.code = resp.code();
                out.headers = resp.headers();
                out.body = resp.body() == null ? "" : resp.body().string();
                String loc = resp.header("Location");
                if (follow && out.code >= 300 && out.code < 400 && loc != null && !loc.isEmpty()) {
                    String next = new URL(new URL(current), loc).toString();
                    current = next;
                    if (out.code == 303 || (out.code == 301 || out.code == 302)
                            && "POST".equalsIgnoreCase(currentMethod)) {
                        currentMethod = "GET";
                        currentBody = null;
                    }
                    continue;
                }
                return out;
            } finally {
                resp.close();
            }
        }
        throw new IOException("登录请求重定向次数过多");
    }

    private static JSONObject parseBody(RawResp r) throws Exception {
        String b = r.body == null ? "" : r.body.trim();
        if (b.startsWith("{")) return new JSONObject(b);
        throw new IOException("接口返回不是 JSON（HTTP " + r.code + "）："
                + (b.length() > 160 ? b.substring(0, 160) + "…" : b));
    }

    /** 139 邮箱接口偶尔返回非严格 JSON（单引号/JS 包一层），按 OpenList 的同一套正则兜底。 */
    private static JSONObject parse139MailBody(String body) throws Exception {
        String b = body == null ? "" : body.trim();
        try {
            JSONObject j = new JSONObject(b);
            if (j.has("code") || j.has("summary") || j.optJSONObject("var") != null) return j;
        } catch (Exception ignored) {
        }
        JSONObject out = new JSONObject();
        String code = regexGroup(b, "['\"]?code['\"]?\\s*:\\s*['\"]([^'\"]+)");
        String summary = regexGroup(b, "['\"]?summary['\"]?\\s*:\\s*['\"]([^'\"]+)");
        String successUrl = regexGroup(b, "['\"]?loginSuccessUrl['\"]?\\s*:\\s*['\"]([^'\"]+)");
        if (!code.isEmpty()) out.put("code", code);
        if (!summary.isEmpty()) out.put("summary", summary);
        if (!successUrl.isEmpty()) out.put("var", new JSONObject().put("loginSuccessUrl", successUrl));
        if (out.length() == 0) {
            throw new IOException("139 邮箱接口返回无法解析：" + (b.length() > 160 ? b.substring(0, 160) + "…" : b));
        }
        return out;
    }

    private static String regexGroup(String s, String pattern) {
        try {
            java.util.regex.Matcher m = java.util.regex.Pattern.compile(pattern).matcher(s);
            return m.find() ? m.group(1) : "";
        } catch (Exception e) {
            return "";
        }
    }

    private static Map<String, String> headers(String k, String v) {
        Map<String, String> h = new LinkedHashMap<>();
        h.put(k, v);
        return h;
    }

    /** 测试用基地址覆盖：正常运行时使用官方域名。 */
    private static String base(String key, String fallback) {
        String v = System.getProperty("meow.test.panLoginBase." + key, "").trim();
        if (v.isEmpty()) return fallback;
        while (v.endsWith("/")) v = v.substring(0, v.length() - 1);
        return v;
    }

    private static Map<String, String> query(String url) {
        Map<String, String> out = new LinkedHashMap<>();
        if (url == null) return out;
        int q = url.indexOf('?');
        if (q < 0) return out;
        String s = url.substring(q + 1);
        int hash = s.indexOf('#');
        if (hash >= 0) s = s.substring(0, hash);
        for (String part : s.split("&")) {
            if (part.isEmpty()) continue;
            int eq = part.indexOf('=');
            String k = eq < 0 ? part : part.substring(0, eq);
            String v = eq < 0 ? "" : part.substring(eq + 1);
            try {
                out.put(URLDecoder.decode(k, "UTF-8"), URLDecoder.decode(v, "UTF-8"));
            } catch (Exception ignored) {
                out.put(k, v);
            }
        }
        return out;
    }

    private static String queryParam(String url, String key) {
        return query(url).getOrDefault(key, "");
    }

    private static String urlEnc(String s) {
        try {
            return URLEncoder.encode(s == null ? "" : s, "UTF-8");
        } catch (Exception e) {
            return s == null ? "" : s;
        }
    }

    private static String firstNonEmpty(JSONObject o, String... keys) {
        if (o == null) return "";
        for (String k : keys) {
            String v = o.optString(k, "").trim();
            if (!v.isEmpty()) return v;
        }
        return "";
    }

    private static byte[] hexBytes(String hex) {
        String s = hex == null ? "" : hex.trim();
        if ((s.length() & 1) == 1) s = "0" + s;
        byte[] b = new byte[s.length() / 2];
        for (int i = 0; i < b.length; i++) {
            b[i] = (byte) Integer.parseInt(s.substring(i * 2, i * 2 + 2), 16);
        }
        return b;
    }

    private static String hex(byte[] bytes) {
        char[] chars = "0123456789abcdef".toCharArray();
        char[] out = new char[bytes.length * 2];
        for (int i = 0; i < bytes.length; i++) {
            int v = bytes[i] & 0xFF;
            out[i * 2] = chars[v >>> 4];
            out[i * 2 + 1] = chars[v & 0x0F];
        }
        return new String(out);
    }

    private static String randomHex(int bytes) {
        byte[] b = new byte[bytes];
        new SecureRandom().nextBytes(b);
        return hex(b);
    }

    private static String md5Hex(String s) throws Exception {
        MessageDigest md = MessageDigest.getInstance("MD5");
        return hex(md.digest(s.getBytes(StandardCharsets.UTF_8)));
    }

    private static String sha1Hex(String s) throws Exception {
        MessageDigest md = MessageDigest.getInstance("SHA-1");
        return hex(md.digest(s.getBytes(StandardCharsets.UTF_8)));
    }

    private static byte[] pkcs7(byte[] data, int block) {
        int pad = block - data.length % block;
        byte[] out = new byte[data.length + pad];
        System.arraycopy(data, 0, out, 0, data.length);
        for (int i = data.length; i < out.length; i++) out[i] = (byte) pad;
        return out;
    }

    private static byte[] unpad(byte[] data) {
        if (data == null || data.length == 0) return new byte[0];
        int pad = data[data.length - 1] & 0xFF;
        if (pad <= 0 || pad > data.length) return data;
        byte[] out = new byte[data.length - pad];
        System.arraycopy(data, 0, out, 0, out.length);
        return out;
    }

    private static byte[] aesCbcEncrypt(byte[] plain, byte[] key, byte[] iv) throws Exception {
        Cipher c = Cipher.getInstance("AES/CBC/PKCS5Padding");
        c.init(Cipher.ENCRYPT_MODE, new SecretKeySpec(key, "AES"), new IvParameterSpec(iv));
        return c.doFinal(plain);
    }

    private static byte[] aesCbcDecrypt(byte[] cipher, byte[] key, byte[] iv) throws Exception {
        Cipher c = Cipher.getInstance("AES/CBC/PKCS5Padding");
        c.init(Cipher.DECRYPT_MODE, new SecretKeySpec(key, "AES"), new IvParameterSpec(iv));
        return c.doFinal(cipher);
    }

    private static byte[] aesEcbDecrypt(byte[] cipher, byte[] key) throws Exception {
        Cipher c = Cipher.getInstance("AES/ECB/PKCS5Padding");
        c.init(Cipher.DECRYPT_MODE, new SecretKeySpec(key, "AES"));
        return c.doFinal(cipher);
    }
}