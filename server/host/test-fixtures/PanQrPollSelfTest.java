package routes;

import org.json.JSONObject;
import platform.Headers;
import platform.HttpExchange;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.lang.reflect.Constructor;
import java.lang.reflect.Field;
import java.lang.reflect.Method;
import java.net.InetSocketAddress;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.Map;

/**
 * 扫码轮询自测：同一张二维码成功后的重试必须幂等返回 success。
 *
 * <p>iOS 夸克扫码后切回猫窝时，前端会放弃旧连接并立刻补发 poll；旧请求可能已经把
 * 凭据写入并把会话置为成功，新请求若拿到 expired 会把用户已经完成的登录显示成
 * 「二维码已失效」。这里直接调路由验证成功会话会保留且重复 poll 仍返回 success。
 *
 * 运行（server/host 下，先 build.bat）：
 * javac -encoding UTF-8 -cp "classes;libs/*" -d test-fixtures/classes test-fixtures/PanQrPollSelfTest.java
 * java -cp "classes;test-fixtures/classes;libs/*" routes.PanQrPollSelfTest
 */
public final class PanQrPollSelfTest {

    private static int failed = 0;

    public static void main(String[] args) throws Exception {
        System.setProperty("meow.data", Files.createTempDirectory("meow-pan-qr-selftest").toString());

        Field sessionsField = PanRoutes.class.getDeclaredField("QR_SESSIONS");
        sessionsField.setAccessible(true);
        @SuppressWarnings("unchecked")
        Map<String, Object> sessions = (Map<String, Object>) sessionsField.get(null);

        Class<?> qrClass = Class.forName("routes.PanRoutes$QrSession");
        Constructor<?> ctor = qrClass.getDeclaredConstructor(String.class, JSONObject.class);
        ctor.setAccessible(true);
        Object session = ctor.newInstance("quark", new JSONObject().put("providerToken", "provider-token"));
        Field success = qrClass.getDeclaredField("success");
        success.setAccessible(true);
        success.setBoolean(session, true);
        sessions.put("tok-self", session);

        // 第一次补发：返回 success，且会话不能被删掉
        JSONObject first = poll("tok-self");
        check("completed session poll returns success", "success".equals(first.optString("state")));
        check("completed session is kept for retry", sessions.get("tok-self") == session);

        // 连续重试（模拟前端多次回前台）仍返回 success
        JSONObject second = poll("tok-self");
        check("completed session retry stays success", "success".equals(second.optString("state")));

        // 即使已经超过 4 分钟 TTL，成功结果仍可幂等补发（凭据已写入）
        Field at = qrClass.getDeclaredField("at");
        at.setAccessible(true);
        try {
            at.setLong(session, System.currentTimeMillis() - 10L * 60_000L);
        } catch (Throwable ignored) {
            // 某些 JDK 不允许反射改 final 字段；跳过这一条，不影响主断言
        }
        JSONObject late = poll("tok-self");
        check("completed session survives TTL for lost-response retry",
                "success".equals(late.optString("state")));

        // 不存在的 token 仍然是 expired，不能凭空成功
        JSONObject missing = poll("tok-not-exist");
        check("unknown token stays expired", "expired".equals(missing.optString("state")));

        // 各家扫码上游状态解析：已知中间态保持原行为，未知状态/缺票据必须明确报错
        check("quark pending", "pending".equals(
                PanRoutes.classifyQuarkTicket(new JSONObject().put("status", 50004001)).optString("state")));
        check("quark expired", "expired".equals(
                PanRoutes.classifyQuarkTicket(new JSONObject().put("status", 50004002)).optString("state")));
        JSONObject qErr = PanRoutes.classifyQuarkTicket(new JSONObject().put("status", 123456));
        check("quark unknown status surfaces error",
                "error".equals(qErr.optString("state")) && !qErr.optString("msg").isEmpty());
        JSONObject qMissing = PanRoutes.classifyQuarkTicket(new JSONObject().put("status", 2000000)
                .put("data", new JSONObject().put("members", new JSONObject())));
        check("quark missing ticket surfaces error", "error".equals(qMissing.optString("state")));
        JSONObject qOk = PanRoutes.classifyQuarkTicket(new JSONObject().put("status", 2000000)
                .put("data", new JSONObject().put("members", new JSONObject().put("service_ticket", "qtk"))));
        check("quark ticket ok", "ok".equals(qOk.optString("state")) && "qtk".equals(qOk.optString("ticket")));

        check("uc pending", "pending".equals(
                PanRoutes.classifyUcTicket(new JSONObject().put("status", 50004001)).optString("state")));
        check("uc expired", "expired".equals(
                PanRoutes.classifyUcTicket(new JSONObject().put("status", 50004002)).optString("state")));
        check("uc unknown status surfaces error", "error".equals(
                PanRoutes.classifyUcTicket(new JSONObject().put("status", 123456)).optString("state")));
        check("uc missing ticket surfaces error", "error".equals(
                PanRoutes.classifyUcTicket(new JSONObject().put("status", 2000000)).optString("state")));

        check("123 pending", "pending".equals(PanRoutes.classify123Poll(new JSONObject().put("code", 0)
                .put("data", new JSONObject().put("loginStatus", 0))).optString("state")));
        check("123 scanned", "scanned".equals(PanRoutes.classify123Poll(new JSONObject().put("code", 0)
                .put("data", new JSONObject().put("loginStatus", 1))).optString("state")));
        check("123 canceled", "canceled".equals(PanRoutes.classify123Poll(new JSONObject().put("code", 0)
                .put("data", new JSONObject().put("loginStatus", 2))).optString("state")));
        check("123 expired", "expired".equals(PanRoutes.classify123Poll(new JSONObject().put("code", 0)
                .put("data", new JSONObject().put("loginStatus", 4))).optString("state")));
        check("123 unknown loginStatus surfaces error", "error".equals(PanRoutes.classify123Poll(
                new JSONObject().put("code", 0).put("data", new JSONObject().put("loginStatus", 9))).optString("state")));
        check("123 missing data surfaces error", "error".equals(
                PanRoutes.classify123Poll(new JSONObject().put("code", 0)).optString("state")));
        check("123 error code surfaces error", "error".equals(PanRoutes.classify123Poll(
                new JSONObject().put("code", 400).put("message", "bad")).optString("state")));
        JSONObject c123Ok = PanRoutes.classify123Poll(new JSONObject().put("code", 0)
                .put("data", new JSONObject().put("loginStatus", 3).put("token", "t123").put("scanPlatform", 1)));
        check("123 token ok", "ok".equals(c123Ok.optString("state")) && "t123".equals(c123Ok.optString("token")));

        check("115 waiting shape stays pending", "pending".equals(PanRoutes.classify115Status(
                new JSONObject().put("state", 1).put("code", 0).put("data", new JSONObject())).optString("state")));
        check("115 scanned", "scanned".equals(PanRoutes.classify115Status(new JSONObject().put("data",
                new JSONObject().put("status", 1))).optString("state")));
        check("115 expired", "expired".equals(PanRoutes.classify115Status(new JSONObject().put("data",
                new JSONObject().put("status", -1))).optString("state")));
        check("115 canceled", "canceled".equals(PanRoutes.classify115Status(new JSONObject().put("data",
                new JSONObject().put("status", -2))).optString("state")));
        check("115 confirmed ok", "ok".equals(PanRoutes.classify115Status(new JSONObject().put("data",
                new JSONObject().put("status", 2))).optString("state")));
        check("115 unknown status surfaces error", "error".equals(PanRoutes.classify115Status(new JSONObject()
                .put("data", new JSONObject().put("status", 8))).optString("state")));
        check("115 bad envelope surfaces error", "error".equals(PanRoutes.classify115Status(
                new JSONObject().put("state", 0).put("code", 0).put("data", new JSONObject())).optString("state")));

        check("baidu pending", "pending".equals(
                PanRoutes.classifyBaiduUnicast(new JSONObject().put("errno", 1)).optString("state")));
        check("baidu scanned", "scanned".equals(PanRoutes.classifyBaiduUnicast(new JSONObject().put("errno", 0)
                .put("channel_v", new JSONObject().put("status", 1))).optString("state")));
        JSONObject bOk = PanRoutes.classifyBaiduUnicast(new JSONObject().put("errno", 0)
                .put("channel_v", new JSONObject().put("status", 0).put("v", "bduss-tk")));
        check("baidu bduss ok", "ok".equals(bOk.optString("state")) && "bduss-tk".equals(bOk.optString("bduss")));
        check("baidu unknown channel status surfaces error", "error".equals(PanRoutes.classifyBaiduUnicast(
                new JSONObject().put("errno", 0).put("channel_v", new JSONObject().put("status", 9))).optString("state")));
        check("baidu errno error surfaces error", "error".equals(
                PanRoutes.classifyBaiduUnicast(new JSONObject().put("errno", 5)).optString("state")));
        check("baidu missing channel surfaces error", "error".equals(
                PanRoutes.classifyBaiduUnicast(new JSONObject().put("errno", 0)).optString("state")));

        sessions.remove("tok-self");
        if (failed > 0) {
            System.out.println("FAILED " + failed);
            System.exit(1);
        }
        System.out.println("PanQrPollSelfTest OK");
    }

    private static JSONObject poll(String token) throws Exception {
        FakeExchange ex = new FakeExchange("/api/pan/qrcode/poll?site=quark&token=" + token);
        Method m = PanRoutes.class.getMethod("handleQrPoll", HttpExchange.class);
        m.invoke(null, ex);
        return new JSONObject(ex.body());
    }

    private static void check(String name, boolean ok) {
        if (ok) {
            System.out.println("PASS " + name);
        } else {
            failed += 1;
            System.out.println("FAIL " + name);
        }
    }

    /** 只实现路由读 query / 写 JSON 需要的最小 HttpExchange。 */
    private static final class FakeExchange extends HttpExchange {
        private final URI uri;
        private final Headers requestHeaders = new Headers();
        private final Headers responseHeaders = new Headers();
        private final ByteArrayOutputStream responseBody = new ByteArrayOutputStream();
        private int code = 0;

        FakeExchange(String url) {
            this.uri = URI.create(url);
        }

        String body() {
            return new String(responseBody.toByteArray(), StandardCharsets.UTF_8);
        }

        @Override
        public String getRequestMethod() {
            return "GET";
        }

        @Override
        public URI getRequestURI() {
            return uri;
        }

        @Override
        public Headers getRequestHeaders() {
            return requestHeaders;
        }

        @Override
        public InputStream getRequestBody() {
            return new ByteArrayInputStream(new byte[0]);
        }

        @Override
        public OutputStream getResponseBody() {
            return responseBody;
        }

        @Override
        public Headers getResponseHeaders() {
            return responseHeaders;
        }

        @Override
        public void sendResponseHeaders(int rCode, long responseLength) {
            this.code = rCode;
        }

        @Override
        public void close() {
        }

        @Override
        public InetSocketAddress getRemoteAddress() {
            return null;
        }

        @SuppressWarnings("unused")
        int statusCode() {
            return code;
        }
    }
}
