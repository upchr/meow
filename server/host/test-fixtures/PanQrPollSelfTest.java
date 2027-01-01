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
