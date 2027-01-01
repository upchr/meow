package core;

import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import org.json.JSONObject;

import javax.crypto.Cipher;
import javax.crypto.spec.IvParameterSpec;
import javax.crypto.spec.SecretKeySpec;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.security.KeyPair;
import java.security.KeyPairGenerator;
import java.security.MessageDigest;
import java.util.Base64;
import java.util.HashMap;
import java.util.Map;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;

/**
 * 非扫码网盘登录协议 mock 自测（无真实账号）：
 * 天翼 189 / 迅雷 / 移动 139（密码 + 风控短信）/ 光鸭短信。
 *
 * 运行（server/host 下，先 build.bat）：
 * javac -encoding UTF-8 -cp "classes;libs/*" -d test-fixtures/classes test-fixtures/PanLoginSelfTest.java
 * java -cp "classes;test-fixtures/classes;libs/*" core.PanLoginSelfTest
 */
public final class PanLoginSelfTest {

    private static final String KEY_HEX_1 = "73634235495062495331515373756c734e7253306c673d3d";
    private static final String KEY_HEX_2 = "7150714477323633586746674c337538";
    private static int failed = 0;
    private static String privateKeyBase64 = "";
    private static String publicKeyBase64 = "";
    private static final AtomicInteger mailStep = new AtomicInteger(0);
    private static final AtomicReference<String> reviewDeviceSign = new AtomicReference<>("");

    public static void main(String[] args) throws Exception {
        KeyPairGenerator gen = KeyPairGenerator.getInstance("RSA");
        gen.initialize(2048);
        KeyPair kp = gen.generateKeyPair();
        privateKeyBase64 = Base64.getEncoder().encodeToString(kp.getPrivate().getEncoded());
        publicKeyBase64 = Base64.getEncoder().encodeToString(kp.getPublic().getEncoded());

        HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        int port = server.getAddress().getPort();
        server.createContext("/", PanLoginSelfTest::handle);
        server.setExecutor(Executors.newCachedThreadPool());
        server.start();
        String base = "http://127.0.0.1:" + port;
        System.setProperty("meow.test.panLoginBase.cloud189", base + "/c189");
        System.setProperty("meow.test.panLoginBase.cloud189Open", base + "/c189open");
        System.setProperty("meow.test.panLoginBase.xunlei", base + "/xunlei");
        System.setProperty("meow.test.panLoginBase.mobile139Mail", base + "/m139mail");
        System.setProperty("meow.test.panLoginBase.mobile139Sms", base + "/m139sms");
        System.setProperty("meow.test.panLoginBase.mobile139Sso", base + "/m139sso");
        System.setProperty("meow.test.panLoginBase.guangya", base + "/guangya");
        try {
            test189();
            testXunlei();
            testXunleiReview();
            testXunleiPostLoginCaptcha();
            test139();
            test139Sms();
            testGuangya();
        } finally {
            server.stop(0);
        }
        if (failed > 0) {
            System.err.println("PanLoginSelfTest FAILED: " + failed);
            System.exit(1);
        }
        System.out.println("PanLoginSelfTest OK (4 login protocols)");
    }

    private static void test189() throws Exception {
        String cookie = PanLogin.loginCloud189("13800138000", "p@ss");
        check("189 cookie contains login cookie", cookie.contains("COOKIE_LOGIN_USER=ok"));
    }

    private static void testXunlei() throws Exception {
        String raw = PanLogin.loginThunder("13800138000", "p@ss");
        JSONObject j = new JSONObject(raw);
        JSONObject tr = j.optJSONObject("token_resp");
        check("xunlei access token", tr != null && "xl-at".equals(tr.optString("access_token")));
        check("xunlei refresh token", tr != null && "xl-rt".equals(tr.optString("refresh_token")));
        check("xunlei captcha token saved", "xl-cap".equals(j.optString("captchaToken")));
        check("xunlei deviceid", j.optString("deviceid").length() == 32);
        check("xunlei expiry saved", tr.optLong("expires_at", 0L) > System.currentTimeMillis());
    }

    private static void testXunleiReview() throws Exception {
        boolean needVerify = false;
        JSONObject review = null;
        try {
            PanLogin.loginThunder("review@example.com", "p@ss");
        } catch (PanLogin.VerificationRequiredException e) {
            needVerify = true;
            review = e.review;
        } catch (Exception e) {
            check("xunlei review_panel unexpected error: " + e, false);
        }
        check("xunlei review_panel becomes needVerify", needVerify && review != null);
        if (review != null) {
            check("xunlei review initial creditkey", "ck-init".equals(review.optString("creditkey")));
            check("xunlei review url adds deviceid", review.optString("reviewurl")
                    .startsWith("https://i.xunlei.com/xlcaptcha/android.html?state=abc&deviceid=div101."));
            check("xunlei review deviceid matches sign",
                    review.optString("deviceid").startsWith("div101.")
                            && review.optString("deviceid").equals(review.optString("devicesign")));
            try {
                PanLogin.XunleiSmsFlow flow = PanLogin.startXunleiSms(review);
                check("xunlei sms token", "sms-tok".equals(flow.smsToken));
                check("xunlei sms sendsms credit", "ck-sendsms".equals(flow.creditKey));
                boolean wrongRejected = false;
                try {
                    PanLogin.finishXunleiSms(flow, "111111");
                } catch (Exception e) {
                    wrongRejected = true;
                    check("xunlei wrong sms code message", String.valueOf(e.getMessage()).contains("验证码"));
                }
                check("xunlei wrong sms code rejected", wrongRejected);
                String finalCredit = PanLogin.finishXunleiSms(flow, "654321");
                check("xunlei sms report final credit", "ck-resolved".equals(finalCredit));
            } catch (Exception e) {
                check("xunlei sms flow: " + e, false);
            }
        }
        try {
            String raw = PanLogin.loginThunder("review@example.com", "p@ss", "ck-resolved");
            JSONObject j = new JSONObject(raw);
            JSONObject tr = j.optJSONObject("token_resp");
            check("xunlei retry with creditkey logs in", tr != null
                    && "xl-at".equals(tr.optString("access_token")));
        } catch (Exception e) {
            check("xunlei retry with creditkey logs in: " + e, false);
        }
        boolean pullReview = false;
        JSONObject pull = null;
        try {
            PanLogin.loginThunder("pull@example.com", "p@ss");
        } catch (PanLogin.VerificationRequiredException e) {
            pullReview = true;
            pull = e.review;
        } catch (Exception e) {
            check("xunlei Pull verification page unexpected error: " + e, false);
        }
        check("xunlei Pull verification page becomes needVerify",
                pullReview && pull != null && "ck-pull".equals(pull.optString("creditkey")));
    }

    private static void testXunleiPostLoginCaptcha() {
        try {
            String cap = PanLogin.xunleiLoginCaptchaToken("xl-at", "dev-123", "u-cap",
                    "GET:/drive/v1/files", "old-cap");
            check("xunlei post-login captcha refreshed", "xl-cap-2".equals(cap));
            String fromJwt = PanLogin.xunleiLoginCaptchaToken("Bearer eyJhbGciOiJub25lIn0."
                    + "eyJzdWIiOiJ1LWp3dCJ9.", "dev-123", "", "GET:/drive/v1/files", "");
            check("xunlei post-login captcha falls back to JWT sub", "xl-cap-2".equals(fromJwt));
        } catch (Exception e) {
            check("xunlei post-login captcha refreshed: " + e, false);
        }
    }

    private static void test139() throws Exception {
        String raw = PanLogin.loginMobile139("13800138000", "p@ss", "");
        JSONObject j = new JSONObject(raw);
        String auth = j.optString("Authorization", "");
        String decoded = new String(Base64.getDecoder().decode(auth), StandardCharsets.UTF_8);
        check("139 authorization format", decoded.startsWith("pc:acct:") && decoded.endsWith(":tok"));
    }

    private static void test139Sms() throws Exception {
        boolean required = false;
        try {
            PanLogin.loginMobile139("13900000000", "p@ss", "");
        } catch (PanLogin.SmsRequiredException e) {
            required = true;
        }
        check("139 sms risk asks code", required);
        String raw = PanLogin.loginMobile139("13900000000", "p@ss", "123456");
        JSONObject j = new JSONObject(raw);
        String auth = j.optString("Authorization", "");
        check("139 sms login obtains authorization", auth.length() > 10);
    }

    private static void testGuangya() throws Exception {
        PanLogin.sendGuangyaSms("13800000000", "cid-test");
        String raw = PanLogin.verifyGuangyaSms("13800000000", "cid-test", "123456");
        JSONObject j = new JSONObject(raw);
        JSONObject tr = j.optJSONObject("token_resp");
        check("guangya access token", tr != null && "gy-at".equals(tr.optString("access_token")));
        check("guangya refresh token", tr != null && "gy-rt".equals(tr.optString("refresh_token")));
        check("guangya client_id kept", "cid-test".equals(j.optString("client_id")));
        check("guangya deviceid", j.optString("deviceid").length() == 32);
    }

    private static void handle(HttpExchange ex) {
        try {
            String path = ex.getRequestURI().getPath();
            String query = ex.getRequestURI().getRawQuery();
            String body = new String(ex.getRequestBody().readAllBytes(), StandardCharsets.UTF_8);
            if (path.equals("/c189/api/portal/loginUrl.action")) {
                redirect(ex, "/c189/login?lt=lt1&reqId=req1&appId=app1",
                        "A=1; Path=/");
            } else if (path.equals("/c189/login")) {
                json(ex, 200, "ok");
            } else if (path.equals("/c189open/api/logbox/oauth2/appConf.do")) {
                JSONObject j = new JSONObject().put("result", "0")
                        .put("data", new JSONObject()
                                .put("accountType", 0).put("returnUrl", "https://cloud.189.cn/main")
                                .put("mailSuffix", "@189.cn").put("clientType", 1)
                                .put("isOauth2", false).put("paramId", "pid"));
                json(ex, 200, j.toString());
            } else if (path.equals("/c189open/api/logbox/config/encryptConf.do")) {
                JSONObject j = new JSONObject().put("result", 0)
                        .put("data", new JSONObject().put("pre", "{RSA}")
                                .put("pubKey", publicKeyBase64));
                json(ex, 200, j.toString());
            } else if (path.equals("/c189open/api/logbox/oauth2/loginSubmit.do")) {
                Map<String, String> f = form(body);
                String user = decryptRsaHex(f.get("userName"), "{RSA}");
                String pass = decryptRsaHex(f.get("epd"), "{RSA}");
                check("189 encrypted username", "13800138000".equals(user));
                check("189 encrypted password", "p@ss".equals(pass));
                JSONObject j = new JSONObject().put("result", 0);
                send(ex, 200, j.toString(), "COOKIE_LOGIN_USER=ok; Path=/");
            } else if (path.equals("/xunlei/xluser.core.login/v3/login")) {
                JSONObject req = new JSONObject(body);
                String user = req.optString("userName");
                check("xunlei login username", "13800138000".equals(user)
                        || "review@example.com".equals(user) || "pull@example.com".equals(user));
                check("xunlei device sign", req.optString("devicesign").startsWith("div101."));
                if ("review@example.com".equals(user) && req.optString("creditkey", "").isEmpty()) {
                    reviewDeviceSign.set(req.optString("devicesign"));
                    JSONObject rev = new JSONObject()
                            .put("error", "review_panel")
                            .put("creditkey", "ck-init")
                            .put("reviewurl", "https://i.xunlei.com/xlcaptcha/android.html?state=abc")
                            .put("userID", "u-review");
                    json(ex, 200, rev.toString());
                } else if ("pull@example.com".equals(user) && req.optString("creditkey", "").isEmpty()) {
                    JSONObject rev = new JSONObject()
                            .put("error", "Pull verification page")
                            .put("error_description", "Pull verification page")
                            .put("creditkey", "ck-pull")
                            .put("reviewurl", "https://i.xunlei.com/xlcaptcha/android.html?state=pull")
                            .put("userID", "u-pull");
                    json(ex, 200, rev.toString());
                } else if ("review@example.com".equals(user)) {
                    check("xunlei creditkey passed back", "ck-resolved".equals(req.optString("creditkey")));
                    check("xunlei review device stable",
                            reviewDeviceSign.get().equals(req.optString("devicesign")));
                    json(ex, 200, new JSONObject().put("sessionID", "sess-review").toString());
                } else {
                    json(ex, 200, new JSONObject().put("sessionID", "sess1").toString());
                }
            } else if (path.equals("/xunlei/xluser.core.login/v3/sendsms")) {
                check("xunlei sendsms review params", query != null
                        && query.contains("devicesign=div101.")
                        && query.contains("creditkey=ck-init")
                        && query.contains("smsEvent=34"));
                json(ex, 200, new JSONObject().put("errorCode", 0)
                        .put("token", "sms-tok").put("creditkey", "ck-sendsms").toString());
            } else if (path.equals("/xunlei/xluser.core.login/v3/checksms")) {
                check("xunlei checksms token", body.contains("sms-tok"));
                check("xunlei checksms sendsms credit", body.contains("ck-sendsms"));
                check("xunlei checksms code", body.contains("654321") || body.contains("111111"));
                if (body.contains("654321")) {
                    send(ex, 200, "<html></html>", "blogresult=0; Path=/",
                            "securitytoken=sec-tok; Path=/", "creditkey=ck-check; Path=/");
                } else {
                    send(ex, 200, "<html></html>", "blogresult=1; Path=/", "error=smscode_error; Path=/");
                }
            } else if (path.equals("/xunlei/credit/v1/report")) {
                check("xunlei report uses checksms credit", query != null
                        && query.contains("creditkey=ck-check"));
                check("xunlei report security token", query != null
                        && query.contains("data=sec-tok")
                        && query.contains("type=sms")
                        && query.contains("scene=34"));
                json(ex, 200, new JSONObject().put("code", 200)
                        .put("creditkey", "ck-resolved").toString());
            } else if (path.equals("/xunlei/v1/shield/captcha/init")) {
                JSONObject req = new JSONObject(body);
                JSONObject meta = req.optJSONObject("meta");
                String action = req.optString("action", "");
                if ("POST:/v1/auth/signin/token".equals(action)) {
                    check("xunlei login captcha meta has no sign", meta != null
                            && meta.optString("captcha_sign").isEmpty()
                            && meta.optString("timestamp").isEmpty());
                    check("xunlei login captcha meta has account", meta != null
                            && (!meta.optString("phone_number").isEmpty()
                            || !meta.optString("email").isEmpty()));
                    json(ex, 200, new JSONObject().put("captcha_token", "xl-cap").toString());
                } else if ("GET:/drive/v1/files".equals(action)) {
                    check("xunlei captcha sign meta", meta != null
                            && meta.optString("captcha_sign").startsWith("1.")
                            && !meta.optString("timestamp").isEmpty());
                    check("xunlei post-login captcha user", meta != null
                            && ("u-cap".equals(meta.optString("user_id"))
                            || "u-jwt".equals(meta.optString("user_id"))));
                    String oldCap = req.optString("captcha_token");
                    check("xunlei post-login captcha old token",
                            oldCap.isEmpty() || "old-cap".equals(oldCap));
                    check("xunlei post-login captcha device", "dev-123".equals(req.optString("device_id"))
                            && "dev-123".equals(ex.getRequestHeaders().getFirst("x-device-id")));
                    json(ex, 200, new JSONObject().put("captcha_token", "xl-cap-2").toString());
                } else {
                    check("xunlei captcha sign meta", meta != null
                            && meta.optString("captcha_sign").startsWith("1."));
                    json(ex, 200, new JSONObject().put("captcha_token", "xl-cap").toString());
                }
            } else if (path.equals("/xunlei/v1/auth/signin/token")) {
                JSONObject req = new JSONObject(body);
                check("xunlei signin session", "sess1".equals(req.optString("signin_token"))
                        || "sess-review".equals(req.optString("signin_token")));
                JSONObject out = new JSONObject().put("access_token", "xl-at")
                        .put("refresh_token", "xl-rt").put("token_type", "Bearer")
                        .put("expires_in", 3600).put("user_id", "u1").put("sub", "s1");
                json(ex, 200, out.toString());
            } else if (path.equals("/m139mail/Login/Login.ashx")) {
                Map<String, String> f = form(body);
                String user = f.getOrDefault("UserName", "");
                check("139 password hashed", sha1("fetion.com.cn:p@ss").equals(f.get("Password")));
                if ("13900000000".equals(user)) {
                    redirect(ex, "https://mail.10086.cn/?ec=S025",
                            "RMKEY=rm-sms; Path=/; challenge=sms");
                } else {
                    redirect(ex, "https://mail.10086.cn/?sid=sid1",
                            "RMKEY=rm1; Path=/; Os_SSo_Sid=sid1");
                }
            } else if (path.equals("/m139mail/s")) {
                if (query != null && query.contains("sendSmsCodeByScene")) {
                    check("139 sms send has scene", body.contains("<string name=\"scene\">1</string>"));
                    send(ex, 200, "{\"code\":\"S_OK\"}", "challenge=sms; Path=/");
                } else if (query != null && query.contains("inlogin.action")) {
                    check("139 sms verify hashed", body.contains(sha1("fetion.com.cn:123456")));
                    send(ex, 200, "{\"code\":\"S_OK\",\"var\":{\"loginSuccessUrl\":\"https://mail.10086.cn/?sid=sid2\"}}",
                            "RMKEY=rm2; Path=/");
                } else {
                    notFound(ex);
                }
            } else if (path.equals("/m139sms/setting/s")) {
                check("139 artifact RMKEY", String.valueOf(ex.getRequestHeaders().getFirst("Cookie")).contains("RMKEY="));
                json(ex, 200, new JSONObject().put("var", new JSONObject().put("artifact", "art1")).toString());
            } else if (path.equals("/m139sso/user/thirdlogin")) {
                byte[] raw = Base64.getDecoder().decode(body.trim());
                byte[] iv = new byte[16];
                byte[] ct = new byte[raw.length - 16];
                System.arraycopy(raw, 0, iv, 0, 16);
                System.arraycopy(raw, 16, ct, 0, ct.length);
                String plain = new String(aesCbc(ct, hex(KEY_HEX_1), iv, false), StandardCharsets.UTF_8);
                JSONObject req = new JSONObject(plain);
                check("139 artifact passed", "art1".equals(req.optString("dycpwd")));
                check("139 secinfo", sha1("fetion.com.cn:art1").toUpperCase()
                        .equals(req.optString("secinfo")));
                JSONObject inner = new JSONObject().put("authToken", "tok")
                        .put("account", "acct").put("userDomainId", "d1");
                byte[] enc2 = aesEcbEncrypt(inner.toString().getBytes(StandardCharsets.UTF_8), hex(KEY_HEX_2));
                JSONObject layer1 = new JSONObject().put("data", bytesToHex(enc2));
                byte[] rIv = new byte[16];
                for (int i = 0; i < 16; i++) rIv[i] = (byte) (i + 1);
                byte[] enc1 = aesCbc(layer1.toString().getBytes(StandardCharsets.UTF_8), hex(KEY_HEX_1), rIv, true);
                byte[] payload = new byte[16 + enc1.length];
                System.arraycopy(rIv, 0, payload, 0, 16);
                System.arraycopy(enc1, 0, payload, 16, enc1.length);
                json(ex, 200, Base64.getEncoder().encodeToString(payload));
            } else if (path.equals("/guangya/v1/shield/captcha/init")) {
                JSONObject req = new JSONObject(body);
                check("guangya captcha client", "cid-test".equals(req.optString("client_id")));
                json(ex, 200, new JSONObject().put("captcha_token", "gcap").toString());
            } else if (path.equals("/guangya/v1/auth/verification")) {
                check("guangya captcha header", "gcap".equals(ex.getRequestHeaders().getFirst("X-Captcha-Token")));
                JSONObject req = new JSONObject(body);
                check("guangya phone e164", "+86 13800000000".equals(req.optString("phone_number")));
                json(ex, 200, new JSONObject().put("verification_id", "ver1").toString());
            } else if (path.equals("/guangya/v1/auth/verification/verify")) {
                JSONObject req = new JSONObject(body);
                check("guangya verify code", "123456".equals(req.optString("verification_code"))
                        && "ver1".equals(req.optString("verification_id")));
                json(ex, 200, new JSONObject().put("verification_token", "vt1").toString());
            } else if (path.equals("/guangya/v1/auth/signin")) {
                JSONObject out = new JSONObject().put("access_token", "gy-at")
                        .put("refresh_token", "gy-rt").put("token_type", "Bearer")
                        .put("expires_in", 7200);
                json(ex, 200, out.toString());
            } else {
                notFound(ex);
            }
        } catch (Exception e) {
            failed++;
            System.err.println("handler error: " + e);
            try {
                json(ex, 500, new JSONObject().put("error", String.valueOf(e)).toString());
            } catch (Exception ignored) {
            }
        }
    }

    private static void json(HttpExchange ex, int code, String body) throws Exception {
        send(ex, code, body);
    }

    private static void redirect(HttpExchange ex, String location, String cookie) throws Exception {
        ex.getResponseHeaders().add("Location", location);
        if (cookie != null) ex.getResponseHeaders().add("Set-Cookie", cookie);
        ex.sendResponseHeaders(302, -1);
        ex.close();
    }

    private static void send(HttpExchange ex, int code, String body, String... cookies) throws Exception {
        if (cookies != null) {
            for (String cookie : cookies) {
                if (cookie != null) ex.getResponseHeaders().add("Set-Cookie", cookie);
            }
        }
        byte[] b = body.getBytes(StandardCharsets.UTF_8);
        ex.getResponseHeaders().add("Content-Type", "application/json");
        ex.sendResponseHeaders(code, b.length);
        try (OutputStream os = ex.getResponseBody()) {
            os.write(b);
        }
    }

    private static void notFound(HttpExchange ex) throws Exception {
        send(ex, 404, new JSONObject().put("error", "not found " + ex.getRequestURI()).toString());
    }

    private static Map<String, String> form(String body) throws Exception {
        Map<String, String> out = new HashMap<>();
        for (String part : body.split("&")) {
            int i = part.indexOf('=');
            if (i < 0) continue;
            out.put(URLDecoder.decode(part.substring(0, i), "UTF-8"),
                    URLDecoder.decode(part.substring(i + 1), "UTF-8"));
        }
        return out;
    }

    private static String decryptRsaHex(String value, String pre) throws Exception {
        String v = value.startsWith(pre) ? value.substring(pre.length()) : value;
        byte[] ct = hex(v);
        Cipher c = Cipher.getInstance("RSA/ECB/PKCS1Padding");
        c.init(Cipher.DECRYPT_MODE, java.security.KeyFactory.getInstance("RSA")
                .generatePrivate(new java.security.spec.PKCS8EncodedKeySpec(
                        Base64.getDecoder().decode(privateKeyBase64))));
        return new String(c.doFinal(ct), StandardCharsets.UTF_8);
    }

    private static byte[] hex(String s) {
        byte[] b = new byte[s.length() / 2];
        for (int i = 0; i < b.length; i++) b[i] = (byte) Integer.parseInt(s.substring(i * 2, i * 2 + 2), 16);
        return b;
    }

    private static String bytesToHex(byte[] b) {
        StringBuilder sb = new StringBuilder();
        for (byte x : b) sb.append(String.format("%02x", x));
        return sb.toString();
    }

    private static String sha1(String s) throws Exception {
        byte[] d = MessageDigest.getInstance("SHA-1").digest(s.getBytes(StandardCharsets.UTF_8));
        return bytesToHex(d);
    }

    private static byte[] aesCbc(byte[] in, byte[] key, byte[] iv, boolean encrypt) throws Exception {
        Cipher c = Cipher.getInstance("AES/CBC/PKCS5Padding");
        c.init(encrypt ? Cipher.ENCRYPT_MODE : Cipher.DECRYPT_MODE,
                new SecretKeySpec(key, "AES"), new IvParameterSpec(iv));
        return c.doFinal(in);
    }

    private static byte[] aesEcbEncrypt(byte[] in, byte[] key) throws Exception {
        Cipher c = Cipher.getInstance("AES/ECB/PKCS5Padding");
        c.init(Cipher.ENCRYPT_MODE, new SecretKeySpec(key, "AES"));
        return c.doFinal(in);
    }

    private static void check(String name, boolean ok) {
        if (!ok) {
            failed++;
            System.err.println("FAIL: " + name);
        } else {
            System.out.println("PASS: " + name);
        }
    }
}