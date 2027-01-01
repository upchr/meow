package core;

import okhttp3.MediaType;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.RequestBody;
import okhttp3.Response;
import org.json.JSONObject;

import java.io.IOException;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.Base64;
import java.util.Locale;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.TimeUnit;

/**
 * 全局网盘账号中心（唯一凭据真源）。
 *
 * <p>设置页「网盘登录」/ 播放页网盘弹层通过 {@code routes.PanRoutes} 把凭据写入
 * {@code pan-cookies.json}；网盘片库只按 Provider 读取这份账号，不再在
 * {@code library.json} 里保存第二份 Cookie/Token。旧 jar 凭据文件仍由
 * {@code PanRoutes} 同步生成，作为兼容适配层。
 *
 * <p>设置页的站点 id 与片库的 Provider id 历史上不完全一致（如 ali/aliyun、
 * cloud123/pan123、xunlei/thunder、cloud189/tianyi），这里统一做映射。
 */
public final class PanAccounts {

    /** 与 PanRoutes 共用的账号存储文件（位于 DataPaths 数据目录）。 */
    public static final String FILE = "pan-cookies.json";

    private static final String[][] SITE_MAP = {
            {"baidu", "baidu"},
            {"quark", "quark"},
            {"uc", "uc"},
            {"ali", "aliyun"},
            {"pan115", "pan115"},
            {"cloud123", "pan123"},
            {"cloud189", "tianyi"},
            {"mobile139", "mobile139"},
            {"xunlei", "thunder"},
            {"guangya", "guangya"},
    };

    private PanAccounts() {
    }

    /** 设置页 / PanRoutes 使用的站点 id ← 片库 Provider id。 */
    public static String siteId(String provider) {
        String p = norm(provider);
        for (String[] pair : SITE_MAP) {
            if (pair[1].equals(p)) return pair[0];
        }
        return p;
    }

    /** 片库 Provider id ← 设置页站点 id。 */
    public static String providerId(String site) {
        String s = norm(site);
        for (String[] pair : SITE_MAP) {
            if (pair[0].equals(s)) return pair[1];
        }
        return s;
    }

    public static JSONObject store() {
        return PanVault.read();
    }

    /** 读取某 Provider 在全局账号中心保存的凭据（不向接口回显）。 */
    public static String rawCredential(String provider) {
        String p = norm(provider);
        if (p.isEmpty()) return "";
        String site = siteId(p);
        JSONObject root = store();
        for (String key : new String[]{site, p}) {
            JSONObject one = root.optJSONObject(key);
            if (one == null) continue;
            String v = one.optString("cookie", "").trim();
            if (!v.isEmpty()) return v;
        }
        return "";
    }

    public static boolean isLoggedIn(String provider) {
        return !rawCredential(provider).isEmpty();
    }

    /**
     * 迅雷登录后的 captcha_token 有独立于 access_token 的时效（OpenList 在错误码 9 时
     * 重新申请并保存）。驱动刷新后同步写回账号中心，避免进程重启或下一轮请求仍用旧值。
     */
    public static boolean updateXunleiCaptchaToken(String captchaToken) {
        String cap = captchaToken == null ? "" : captchaToken.trim();
        if (cap.isEmpty()) return false;
        synchronized (STORE_LOCK) {
            try {
                JSONObject root = PanVault.read();
                JSONObject one = root.optJSONObject("xunlei");
                if (one == null) return false;
                String raw = one.optString("cookie", "").trim();
                if (!raw.startsWith("{")) return false;
                JSONObject j = parseObj(raw);
                if (j == null) return false;
                j.put("captchaToken", cap);
                JSONObject tr = j.optJSONObject("token_resp");
                if (tr != null) tr.put("captchaToken", cap);
                one.put("cookie", j.toString());
                boolean ok = PanVault.write(root);
                if (!ok) core.LogBuffer.warn("pan", "迅雷验证码令牌写回凭据失败");
                return ok;
            } catch (Exception e) {
                core.LogBuffer.warn("pan", "迅雷验证码令牌写回凭据失败：" + shortMessage(e));
                return false;
            }
        }
    }

    // ------------------------------------------------------------ 自动刷新 & 失效标记

    private static final String INVALID_KEY = "_invalid";
    private static final long REFRESH_SKEW_MS = 120_000L;
    /** OpenList 公开的夸克 Open 默认应用参数：APIPages 勾选「使用 OpenList 提供的参数」授权出的 token 依赖它们。 */
    public static final String QUARK_DEFAULT_APP_ID = "93b14d40cbef4e5d91945ec93d26fe8f";
    public static final String QUARK_DEFAULT_SIGN_KEY = "6d27122d2d7b41598a1dbb9b5f605e00";
    private static final MediaType JSON_TYPE = MediaType.parse("application/json; charset=utf-8");
    private static final MediaType FORM_TYPE = MediaType.parse("application/x-www-form-urlencoded");
    private static final OkHttpClient TOKEN_CLIENT = new OkHttpClient.Builder()
            .proxySelector(Outbound.selector())
            .proxyAuthenticator(Outbound.okAuthenticator())
            .dns(SafeDns.INSTANCE)
            .connectTimeout(8, TimeUnit.SECONDS)
            .readTimeout(15, TimeUnit.SECONDS)
            .build();
    /** 同一网盘的并发刷新合并为一次：refresh_token 轮换后重复提交旧值会被上游拒绝。 */
    private static final ConcurrentHashMap<String, CompletableFuture<String>> REFRESHING = new ConcurrentHashMap<>();
    private static final Object STORE_LOCK = new Object();

    /**
     * 登录态是否已判定失效（Cookie 过期/被踢/refresh_token 被撤销）。
     * 只会在上游明确返回鉴权失败时写入，网络错误、5xx 不标记。
     */
    public static JSONObject invalidInfo(String id) {
        String site = siteId(id);
        if (site.isEmpty()) return null;
        JSONObject map = store().optJSONObject(INVALID_KEY);
        return map == null ? null : map.optJSONObject(site);
    }

    public static boolean isMarkedInvalid(String id) {
        return invalidInfo(id) != null;
    }

    /** 主动标记登录失效并落盘；必须在保存/刷新成功或登出时清除。 */
    public static void markInvalid(String id, String reason) {
        String site = siteId(id);
        if (site.isEmpty()) return;
        synchronized (STORE_LOCK) {
            JSONObject root = PanVault.read();
            JSONObject one = root.optJSONObject(site);
            if (one == null || one.optString("cookie", "").trim().isEmpty()) return;
            JSONObject map = root.optJSONObject(INVALID_KEY);
            if (map == null) {
                map = new JSONObject();
                try {
                    root.put(INVALID_KEY, map);
                } catch (Exception e) {
                    return;
                }
            }
            String r = reason == null ? "" : reason.trim();
            if (r.length() > 160) r = r.substring(0, 160) + "…";
            try {
                map.put(site, new JSONObject().put("at", System.currentTimeMillis()).put("reason", r));
            } catch (Exception ignored) {
            }
            if (!PanVault.write(root)) core.LogBuffer.warn("pan", "登录失效状态写入失败");
        }
    }

    public static void clearInvalid(String id) {
        String site = siteId(id);
        if (site.isEmpty()) return;
        synchronized (STORE_LOCK) {
            JSONObject root = PanVault.read();
            if (clearInvalidFromRoot(root, site)) PanVault.write(root);
        }
    }

    public static void clearInvalidIfNeeded(String id) {
        if (invalidInfo(id) != null) clearInvalid(id);
    }

    private static boolean clearInvalidFromRoot(JSONObject root, String site) {
        JSONObject map = root.optJSONObject(INVALID_KEY);
        if (map == null || !map.has(site)) return false;
        map.remove(site);
        if (map.length() == 0) root.remove(INVALID_KEY);
        return true;
    }

    private static boolean isRefreshSite(String site) {
        return "ali".equals(site) || "baidu".equals(site) || "xunlei".equals(site)
                || "guangya".equals(site) || "pan115".equals(site)
                || "cloud123".equals(site) || "quark".equals(site);
    }

    /** 凭据里是否带 refresh_token（不要求 client 凭据齐全，供 UI 区分两种提示）。 */
    public static boolean hasRefreshToken(String id, String raw) {
        String site = siteId(id);
        if (!isRefreshSite(site)) return false;
        JSONObject j = parseObj(raw);
        return j != null && hasRefreshTokenObj(j);
    }

    /** 真正具备刷新条件：有 refresh_token，或平台可用 client 凭据换新 token。 */
    public static boolean canRefresh(String id, String raw) {
        String site = siteId(id);
        JSONObject j = parseObj(raw);
        if (j == null) return false;
        if ("cloud123".equals(site)) {
            return !nestedString(j, "client_id", "clientId", "ClientID").isEmpty()
                    && !nestedString(j, "client_secret", "clientSecret", "ClientSecret").isEmpty()
                    || hasRefreshTokenObj(j);
        }
        if (!hasRefreshToken(id, raw)) return false;
        String refresh = nestedString(j, "refresh_token", "refreshToken");
        if (refresh.isEmpty()) return false;
        // 阿里 / 百度 / 123 与 OpenList 一致：缺 client 凭据时走在线刷新接口；
        // 光鸭刷新接口必须带 client_id，仍要求本地提供。
        if ("guangya".equals(site)) {
            return !nestedString(j, "client_id", "clientId").isEmpty();
        }
        return true;
    }

    /** 从凭据 JSON 或 JWT 的 exp 读取过期时间（秒/毫秒都兼容；无法判断返回 0）。 */
    public static long expiresAt(String raw) {
        long jwtRaw = jwtExpiry(raw);
        if (jwtRaw > 0L) return jwtRaw;
        JSONObject j = parseObj(raw);
        if (j == null) return 0L;
        try {
            long n = findExpiry(j);
            if (n > 0L) return n;
            return jwtExpiry(j, 0);
        } catch (Exception e) {
            return 0L;
        }
    }

    /** 网页抓包拿到的 Bearer JWT（未包装成 JSON）也能算出到期时间。 */
    private static long jwtExpiry(String token) {
        if (token == null) return 0L;
        String t = token.trim();
        if (t.regionMatches(true, 0, "Bearer ", 0, 7)) t = t.substring(7).trim();
        if (!t.startsWith("eyJ") || t.indexOf('.') < 0) return 0L;
        try {
            String[] parts = t.split("\\.");
            if (parts.length < 2) return 0L;
            String b64 = parts[1].replace('-', '+').replace('_', '/');
            while (b64.length() % 4 != 0) b64 += "=";
            JSONObject payload = new JSONObject(new String(Base64.getDecoder().decode(b64), StandardCharsets.UTF_8));
            long exp = payload.optLong("exp", 0L);
            if (exp <= 0L) return 0L;
            return exp < 100_000_000_000L ? exp * 1000L : exp;
        } catch (Exception e) {
            return 0L;
        }
    }

    private static long jwtExpiry(JSONObject o, int depth) {
        if (o == null || depth > 3) return 0L;
        for (String k : new String[]{"access_token", "accessToken", "token", "id_token", "idToken"}) {
            long n = jwtExpiry(o.optString(k, ""));
            if (n > 0L) return n;
        }
        for (String k : new String[]{"oauth", "token_resp", "data", "token"}) {
            long n = jwtExpiry(o.optJSONObject(k), depth + 1);
            if (n > 0L) return n;
        }
        return 0L;
    }

    /** 从 access_token JWT 的 sub 取迅雷 user_id；不是 JWT 或缺失时返回空串。 */
    private static String jwtSubject(String token) {
        String t = token == null ? "" : token.trim();
        if (t.regionMatches(true, 0, "Bearer ", 0, 7)) t = t.substring(7).trim();
        if (!t.startsWith("eyJ") || t.indexOf('.') < 0) return "";
        try {
            String[] parts = t.split("\\.");
            if (parts.length < 2) return "";
            String b64 = parts[1].replace('-', '+').replace('_', '/');
            while (b64.length() % 4 != 0) b64 += "=";
            JSONObject payload = new JSONObject(new String(Base64.getDecoder().decode(b64), StandardCharsets.UTF_8));
            return payload.optString("sub", "").trim();
        } catch (Exception e) {
            return "";
        }
    }

    /**
     * 片库访问前调用：快过期 / 已过期 / 已被标记失效的可刷新凭据自动换新并写回 vault。
     * 刚过期但仍在宽限期内、且预刷新只是网络失败时，继续用旧 token 尝试一次。
     */
    private static String maybeAutoRefresh(String provider, String raw) throws Exception {
        if (!canRefresh(provider, raw)) {
            if (isMarkedInvalid(provider)) {
                throw new IllegalArgumentException("登录已失效，请到「设置 → 网盘登录」重新登录"
                        + PanLibrary.providerName(provider));
            }
            return raw;
        }
        boolean invalid = isMarkedInvalid(provider);
        boolean missingAccess = !hasAccessToken(provider, raw);
        long exp = expiresAt(raw);
        long now = System.currentTimeMillis();
        boolean expired = exp > 0L && exp <= now;
        boolean near = exp > 0L && exp <= now + REFRESH_SKEW_MS;
        // 夸克 OpenList token 首次可能只带 access/refresh，app_id/sign_key 需要在线刷新接口返回。
        boolean missingQuarkClient = "quark".equals(providerId(provider))
                && quarkMissingClient(raw);
        if (!invalid && !missingAccess && !near && !missingQuarkClient) return raw;
        try {
            String updated = refreshAndStore(provider);
            core.LogBuffer.info("pan", PanLibrary.providerName(provider) + " Token 已自动刷新并写回");
            return updated;
        } catch (Exception e) {
            if (invalid || missingAccess || expired) {
                markInvalid(provider, shortMessage(e));
                throw new IOException("登录已失效，自动刷新 Token 失败：" + shortMessage(e)
                        + "；请到「设置 → 网盘登录」重新登录", e);
            }
            core.LogBuffer.warn("pan", PanLibrary.providerName(provider)
                    + " Token 预刷新失败，继续使用当前凭据：" + shortMessage(e));
            return raw;
        }
    }

    /** 从账户中心读取并自动刷新指定网盘；供 PanRoutes 手动刷新与 PanLibrary 调用共用。 */
    public static String refreshAndStore(String id) throws Exception {
        String site = siteId(id);
        CompletableFuture<String> mine = new CompletableFuture<>();
        CompletableFuture<String> running = REFRESHING.putIfAbsent(site, mine);
        if (running != null) {
            try {
                return running.get();
            } catch (ExecutionException e) {
                Throwable cause = e.getCause();
                if (cause instanceof Exception) throw (Exception) cause;
                throw new IOException("刷新 Token 失败：" + cause);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
                throw new IOException("刷新 Token 被中断");
            }
        }
        try {
            JSONObject root = PanVault.read();
            JSONObject one = root.optJSONObject(site);
            String raw = one == null ? "" : one.optString("cookie", "").trim();
            if (raw.isEmpty()) {
                throw new IllegalArgumentException("请先登录" + PanLibrary.providerName(providerId(site)));
            }
            long baseAt = one.optLong("at", 0L);
            String updated = refreshRaw(site, raw);
            if (!storeUpdated(site, updated, baseAt)) {
                throw new IOException("令牌已刷新但写入凭据失败，请检查数据目录权限");
            }
            mine.complete(updated);
            return updated;
        } catch (Throwable t) {
            mine.completeExceptionally(t);
            if (t instanceof Exception) throw (Exception) t;
            throw new IOException("刷新 Token 失败：" + t);
        } finally {
            REFRESHING.remove(site, mine);
        }
    }

    private static boolean storeUpdated(String site, String updated, long baseAt) throws IOException {
        synchronized (STORE_LOCK) {
            JSONObject root = PanVault.read();
            JSONObject old = root.optJSONObject(site);
            if (old == null) {
                throw new IOException("凭据已被删除，放弃写回刷新结果");
            }
            // 刷新在网络上花了几秒，期间用户可能重新登录覆盖了凭据；不能拿旧刷新结果盖掉新凭据。
            if (baseAt > 0L && old.optLong("at", 0L) != baseAt) {
                throw new IOException("凭据已被更新，放弃写回旧刷新结果");
            }
            long now = System.currentTimeMillis();
            long savedAt = old.optLong("at", 0L) > 0L ? old.optLong("at") : now;
            try {
                root.put(site, new JSONObject()
                        .put("cookie", updated)
                        .put("at", savedAt)
                        .put("refreshedAt", now));
            } catch (Exception e) {
                return false;
            }
            clearInvalidFromRoot(root, site);
            return PanVault.write(root);
        }
    }

    /** 用原始凭据执行一次刷新并返回更新后的凭据 JSON；不读写 vault。 */
    public static String refreshRaw(String id, String raw) throws Exception {
        String site = siteId(id);
        String s = raw == null ? "" : raw.trim();
        if (s.isEmpty()) throw new IllegalArgumentException("请先登录");
        if ("uc".equals(site)
                || "mobile139".equals(site) || "cloud189".equals(site)) {
            throw new IllegalArgumentException(PanLibrary.providerName(providerId(site))
                    + " 当前使用 Cookie/Token 登录，没有可刷新的 refresh_token；请重新扫码或粘贴凭据");
        }
        if (!s.startsWith("{")) {
            if ("pan115".equals(site)) {
                throw new IllegalArgumentException("115 网盘当前是 Cookie 登录，没有可刷新的 refresh_token；请重新扫码或粘贴凭据");
            }
            throw new IllegalArgumentException(PanLibrary.providerName(providerId(site))
                    + " 当前凭据不含 refresh_token，无法刷新 Token；请重新登录");
        }
        JSONObject j = parseObj(s);
        if (j == null) throw new IllegalArgumentException("凭据格式不对，无法刷新 Token；请重新登录");
        if ("quark".equals(site)) return refreshQuark(j);
        if ("ali".equals(site)) return refreshAli(j);
        if ("baidu".equals(site)) return refreshBaidu(j);
        if ("xunlei".equals(site)) return refreshXunlei(j);
        if ("guangya".equals(site)) return refreshGuangya(j);
        if ("pan115".equals(site)) return refresh115(j);
        if ("cloud123".equals(site)) return refresh123(j);
        throw new IllegalArgumentException(PanLibrary.providerName(providerId(site)) + " 暂不支持刷新 Token，请重新登录");
    }

    private static String tokenEndpoint(String key, String fallback) {
        String v = System.getProperty("meow.test.panTokenUrl." + key, "").trim();
        return v.isEmpty() ? fallback : v;
    }

    private static String refreshQuark(JSONObject j) throws Exception {
        String refresh = nestedString(j, "refresh_token", "refreshToken");
        if (refresh.isEmpty()) throw new IllegalArgumentException("夸克网盘凭据不含 refresh_token，无法刷新");
        String endpoint = tokenEndpoint("quarkOnline", "https://api.oplist.org/quarkyun/renewapi");
        JSONObject r;
        try {
            // OpenList quark_open 固定用 quarkyun_oa；个别 APIPages 版本 token 里是 quarkyun_fn，失败时兜底。
            r = onlineRefresh(endpoint, refresh, "quarkyun_oa");
            if (r.optString("access_token", "").isEmpty()) throw new IOException(refreshError("夸克网盘刷新令牌失败", r));
        } catch (Exception first) {
            r = onlineRefresh(endpoint, refresh, onlineDriver(j, "quarkyun_fn"));
            if (r.optString("access_token", "").isEmpty()) throw new IOException(refreshError("夸克网盘刷新令牌失败", r), first);
        }
        String at = r.optString("access_token", "");
        JSONObject holder = holderFor(j, "refresh_token", "refreshToken");
        holder.put("access_token", at);
        String rt = r.optString("refresh_token", "");
        if (!rt.isEmpty()) holder.put("refresh_token", rt);
        String appId = first(r, "app_id", "appId", "client_uid", "clientId");
        String signKey = first(r, "sign_key", "signKey", "client_key", "clientSecret");
        if (appId.isEmpty()) appId = QUARK_DEFAULT_APP_ID;
        if (signKey.isEmpty()) signKey = QUARK_DEFAULT_SIGN_KEY;
        holder.put("app_id", appId);
        j.put("app_id", appId);
        holder.put("sign_key", signKey);
        j.put("sign_key", signKey);
        applyExpiry(j, holder, r);
        return j.toString();
    }

    private static boolean quarkMissingClient(String raw) {
        JSONObject j = parseObj(raw);
        if (j == null) return false;
        String appId = nestedString(j, "app_id", "appId", "client_uid", "clientId");
        String signKey = nestedString(j, "sign_key", "signKey", "client_key", "clientSecret");
        return appId.isEmpty() || signKey.isEmpty();
    }

    private static String refreshAli(JSONObject j) throws Exception {
        String refresh = nestedString(j, "refresh_token", "refreshToken");
        String cid = nestedString(j, "client_id", "clientId");
        String secret = nestedString(j, "client_secret", "clientSecret");
        if (refresh.isEmpty()) throw new IllegalArgumentException("阿里云盘凭据不含 refresh_token，无法刷新");
        JSONObject r;
        if (cid.isEmpty() || secret.isEmpty()) {
            // OpenList 默认使用在线刷新接口，refresh_token 即可换新；本地填写了开发者
            // client_id/secret 时仍优先走官方 oauth 端点。
            r = onlineRefresh(tokenEndpoint("aliOnline", "https://api.oplist.org/alicloud/renewapi"),
                    refresh, onlineDriver(j, "alicloud_qr"));
        } else {
            JSONObject body = new JSONObject()
                    .put("client_id", cid).put("client_secret", secret)
                    .put("grant_type", "refresh_token").put("refresh_token", refresh);
            Request req = new Request.Builder()
                    .url(tokenEndpoint("ali", "https://openapi.alipan.com/oauth/access_token"))
                    .post(RequestBody.create(JSON_TYPE, body.toString()))
                    .build();
            r = new JSONObject(http(req));
        }
        String at = r.optString("access_token", "");
        if (at.isEmpty()) throw new IOException(refreshError("阿里云盘刷新令牌失败", r));
        JSONObject holder = holderFor(j, "refresh_token", "refreshToken");
        holder.put("access_token", at);
        String rt = r.optString("refresh_token", "");
        if (!rt.isEmpty()) holder.put("refresh_token", rt);
        applyExpiry(j, holder, r);
        return j.toString();
    }

    private static String refreshBaidu(JSONObject j) throws Exception {
        String refresh = nestedString(j, "refresh_token", "refreshToken");
        if (refresh.isEmpty()) {
            throw new IllegalArgumentException("百度当前是 Cookie 登录，没有可刷新的 Token；请重新扫码或粘贴 Token JSON");
        }
        String cid = nestedString(j, "client_id", "clientId");
        String secret = nestedString(j, "client_secret", "clientSecret");
        JSONObject r;
        if (cid.isEmpty() || secret.isEmpty()) {
            // OpenList baiduyun_go 默认走在线刷新接口，无需 client_id/client_secret。
            r = onlineRefresh(tokenEndpoint("baiduOnline", "https://api.oplist.org/baiduyun/renewapi"),
                    refresh, onlineDriver(j, "baiduyun_go"));
        } else {
            String base = tokenEndpoint("baidu", "https://openapi.baidu.com/oauth/2.0/token");
            String url = base + (base.contains("?") ? "&" : "?") + "grant_type=refresh_token"
                    + "&refresh_token=" + enc(refresh)
                    + "&client_id=" + enc(cid)
                    + "&client_secret=" + enc(secret);
            r = new JSONObject(http(new Request.Builder().url(url).get().build()));
        }
        String at = r.optString("access_token", "");
        if (at.isEmpty()) throw new IOException(refreshError("百度刷新令牌失败", r));
        JSONObject holder = holderFor(j, "refresh_token", "refreshToken");
        holder.put("access_token", at);
        String rt = r.optString("refresh_token", "");
        if (!rt.isEmpty()) holder.put("refresh_token", rt);
        applyExpiry(j, holder, r);
        return j.toString();
    }

    private static String refresh123(JSONObject j) throws Exception {
        String cid = nestedString(j, "client_id", "clientId", "ClientID");
        String secret = nestedString(j, "client_secret", "clientSecret", "ClientSecret");
        String refresh = nestedString(j, "refresh_token", "refreshToken");
        if (cid.isEmpty() || secret.isEmpty()) {
            if (refresh.isEmpty()) {
                throw new IllegalArgumentException("123 云盘凭据缺少 refresh_token 或 client_id / client_secret，无法刷新；请重新登录");
            }
            // OpenList 123cloud_oa 默认在线刷新：用 refresh_token 换 access_token。
            JSONObject r = onlineRefresh(tokenEndpoint("cloud123Online", "https://api.oplist.org/123cloud/renewapi"),
                    refresh, onlineDriver(j, "123cloud_oa"));
            String at = r.optString("access_token", "");
            if (at.isEmpty()) throw new IOException(refreshError("123 云盘刷新令牌失败", r));
            JSONObject holder = holderFor(j, "refresh_token", "refreshToken");
            holder.put("access_token", at);
            String rt = r.optString("refresh_token", "");
            if (!rt.isEmpty()) holder.put("refresh_token", rt);
            applyExpiry(j, holder, r);
            return j.toString();
        }
        JSONObject body = new JSONObject().put("clientID", cid).put("clientSecret", secret);
        Request req = new Request.Builder()
                .url(tokenEndpoint("cloud123", "https://open-api.123pan.com/api/v1/access_token"))
                .header("Content-Type", "application/json")
                .post(RequestBody.create(JSON_TYPE, body.toString()))
                .build();
        JSONObject r = new JSONObject(http(req));
        JSONObject data = r.optJSONObject("data");
        String at = data == null ? "" : first(data, "accessToken", "access_token");
        if (at.isEmpty()) at = first(r, "accessToken", "access_token");
        if (at.isEmpty()) throw new IOException(refreshError("123 云盘刷新令牌失败", r));
        JSONObject holder = holderFor(j, "refresh_token", "refreshToken");
        holder.put("access_token", at);
        String rt = data == null ? r.optString("refresh_token", "") : data.optString("refresh_token", "");
        if (!rt.isEmpty()) holder.put("refresh_token", rt);
        applyExpiry(j, holder, data != null ? data : r);
        return j.toString();
    }

    /** OpenList Token（APIPages）会把认证时用的 apps_types 存成 driver_txt；没有时退回各盘默认类型。 */
    private static String onlineDriver(JSONObject j, String fallback) {
        String d = nestedString(j, "driver_txt", "driverTxt", "apps_types", "appsTypes");
        return d.isEmpty() ? fallback : d;
    }

    /** OpenList 在线刷新接口：GET renewapi?refresh_ui=...&server_use=true&driver_txt=... */
    private static JSONObject onlineRefresh(String base, String refresh, String driverTxt) throws Exception {
        String url = base + (base.contains("?") ? "&" : "?")
                + "refresh_ui=" + enc(refresh) + "&server_use=true&driver_txt=" + enc(driverTxt);
        JSONObject r = new JSONObject(http(new Request.Builder().url(url).get().build()));
        String err = first(r, "text", "message", "error", "error_description");
        if (!err.isEmpty() && r.optString("access_token", "").isEmpty()
                && r.optString("refresh_token", "").isEmpty()) {
            throw new IOException("在线刷新失败：" + err);
        }
        return r;
    }

    private static String refreshXunlei(JSONObject j) throws Exception {
        String refresh = nestedString(j, "refresh_token", "refreshToken");
        if (refresh.isEmpty()) throw new IllegalArgumentException("迅雷凭据不含 refresh_token，无法刷新");
        String dev = nestedString(j, "deviceid", "deviceId");
        if (dev.isEmpty()) {
            dev = randomDeviceId();
            j.put("deviceid", dev);
        }
        JSONObject body = new JSONObject()
                .put("grant_type", "refresh_token").put("refresh_token", refresh)
                .put("client_id", "Xp6vsxz_7IYVw2BB").put("client_secret", "Xp6vsy4tN9toTVdMSpomVdXpRmES");
        Request req = new Request.Builder()
                .url(tokenEndpoint("xunlei", "https://xluser-ssl.xunlei.com/v1/auth/token"))
                .header("user-agent", "ANDROID-com.xunlei.downloadprovider/8.31.0.9726 netWorkType/5G appid/40 deviceName/Xiaomi_M2004j7ac deviceModel/M2004J7AC OSVersion/12 protocolVersion/301 platformVersion/10 sdkVersion/512000 Oauth2Client/0.9 (Linux 4_14_186-perf-gddfs8vbb238b) (JAVA 0)")
                .header("accept", "application/json;charset=UTF-8")
                .header("x-device-id", dev)
                .header("x-client-id", "Xp6vsxz_7IYVw2BB")
                .header("x-client-version", "8.31.0.9726")
                .header("Content-Type", "application/json; charset=utf-8")
                .post(RequestBody.create(JSON_TYPE, body.toString()))
                .build();
        JSONObject r = new JSONObject(http(req));
        String at = r.optString("access_token", "");
        JSONObject rtr = r.optJSONObject("token_resp");
        if (at.isEmpty() && rtr != null) at = rtr.optString("access_token", "");
        if (at.isEmpty()) throw new IOException(refreshError("迅雷刷新令牌失败", r));
        JSONObject holder = holderFor(j, "refresh_token", "refreshToken");
        holder.put("access_token", at);
        String rt = r.optString("refresh_token", "");
        if (rt.isEmpty() && rtr != null) rt = rtr.optString("refresh_token", "");
        if (!rt.isEmpty()) holder.put("refresh_token", rt);
        applyExpiry(j, holder, rtr != null ? rtr : r);
        return j.toString();
    }

    private static String refreshGuangya(JSONObject j) throws Exception {
        String refresh = nestedString(j, "refresh_token", "refreshToken");
        if (refresh.isEmpty()) throw new IllegalArgumentException("光鸭凭据不含 refresh_token，无法刷新");
        String cid = nestedString(j, "client_id", "clientId");
        if (cid.isEmpty()) throw new IllegalArgumentException("光鸭凭据缺少 client_id，无法刷新；请重新登录");
        String dev = nestedString(j, "deviceid", "deviceId");
        if (dev.isEmpty()) {
            dev = randomDeviceId();
            j.put("deviceid", dev);
        }
        JSONObject body = new JSONObject().put("client_id", cid)
                .put("grant_type", "refresh_token").put("refresh_token", refresh);
        Request req = new Request.Builder()
                .url(tokenEndpoint("guangya", "https://account.guangyapan.com/v1/auth/token"))
                .header("Accept", "application/json, text/plain, */*")
                .header("Content-Type", "application/json")
                .header("X-Device-Model", "chrome%2F147.0.0.0")
                .header("X-Device-Name", "PC-Chrome")
                .header("X-Device-Sign", "wdi10." + dev)
                .header("X-Net-Work-Type", "NONE")
                .header("X-OS-Version", "MacIntel")
                .header("X-Platform-Version", "1")
                .header("X-Protocol-Version", "301")
                .header("X-Provider-Name", "NONE")
                .header("X-SDK-Version", "9.0.2")
                .header("X-Client-Id", cid)
                .header("X-Client-Version", "0.0.1")
                .header("X-Device-Id", dev)
                .header("User-Agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36")
                .post(RequestBody.create(JSON_TYPE, body.toString()))
                .build();
        JSONObject r = new JSONObject(http(req));
        String at = r.optString("access_token", "");
        if (at.isEmpty()) throw new IOException(refreshError("光鸭刷新令牌失败", r));
        JSONObject holder = holderFor(j, "refresh_token", "refreshToken");
        holder.put("access_token", at);
        String rt = r.optString("refresh_token", "");
        if (!rt.isEmpty()) holder.put("refresh_token", rt);
        applyExpiry(j, holder, r);
        return j.toString();
    }

    private static String refresh115(JSONObject j) throws Exception {
        String refresh = nestedString(j, "refresh_token", "refreshToken");
        if (refresh.isEmpty()) throw new IllegalArgumentException("115 网盘凭据不含 refresh_token，无法刷新");
        Request req = new Request.Builder()
                .url(tokenEndpoint("pan115", "https://passportapi.115.com/open/refreshToken"))
                .header("Content-Type", "application/x-www-form-urlencoded")
                .post(RequestBody.create(FORM_TYPE, "refresh_token=" + enc(refresh)))
                .build();
        JSONObject r = new JSONObject(http(req));
        JSONObject data = r.optJSONObject("data");
        String at = data == null ? r.optString("access_token", "") : data.optString("access_token", "");
        if (at.isEmpty()) throw new IOException(refreshError("115 刷新令牌失败", r));
        JSONObject holder = holderFor(j, "refresh_token", "refreshToken");
        holder.put("access_token", at);
        String rt = data == null ? r.optString("refresh_token", "") : data.optString("refresh_token", "");
        if (!rt.isEmpty()) holder.put("refresh_token", rt);
        applyExpiry(j, holder, data != null ? data : r);
        return j.toString();
    }

    private static String http(Request req) throws Exception {
        Response resp = TOKEN_CLIENT.newCall(req).execute();
        try {
            String body = resp.body() == null ? "" : resp.body().string();
            if (!resp.isSuccessful()) {
                throw new IOException("HTTP " + resp.code() + " " + httpErrorDetail(body));
            }
            return body;
        } finally {
            resp.close();
        }
    }

    /** 把上游错误 JSON 压成一句人能读懂的原因，避免把 requestId 等整段 JSON 甩到 TV 弹窗里。 */
    private static String httpErrorDetail(String body) {
        String raw = body == null ? "" : body.trim();
        JSONObject j = parseObj(raw);
        if (j != null) {
            String msg = first(j, "message", "msg", "error_description", "error");
            String code = first(j, "code", "error_code");
            if (!msg.isEmpty()) {
                if (!code.isEmpty() && !msg.toLowerCase(Locale.ROOT).contains(code.toLowerCase(Locale.ROOT))) {
                    return code + ": " + msg;
                }
                return msg;
            }
        }
        return raw.length() > 160 ? raw.substring(0, 160) + "…" : raw;
    }

    private static JSONObject parseObj(String raw) {
        String v = raw == null ? "" : raw.trim();
        if (!v.startsWith("{")) return null;
        try {
            return new JSONObject(v);
        } catch (Exception e) {
            return null;
        }
    }

    private static String nestedString(JSONObject o, String... keys) {
        if (o == null) return "";
        for (String k : keys) {
            String v = o.optString(k, "").trim();
            if (!v.isEmpty()) return v;
        }
        for (String c : new String[]{"oauth", "token_resp", "data", "token"}) {
            JSONObject child = o.optJSONObject(c);
            if (child == null) continue;
            String v = nestedString(child, keys);
            if (!v.isEmpty()) return v;
        }
        return "";
    }

    private static boolean hasRefreshTokenObj(JSONObject o) {
        if (o == null) return false;
        for (String k : new String[]{"refresh_token", "refreshToken"}) {
            if (!o.optString(k, "").trim().isEmpty()) return true;
        }
        for (String c : new String[]{"oauth", "data", "token_resp", "token"}) {
            JSONObject child = o.optJSONObject(c);
            if (child != null && hasRefreshTokenObj(child)) return true;
        }
        return false;
    }

    private static boolean hasAccessToken(String provider, String raw) {
        JSONObject j = parseObj(raw);
        if (j == null) return !(raw == null ? "" : raw.trim()).isEmpty();
        String p = providerId(provider);
        if ("quark".equals(p)) {
            return !first(j, "access_token", "accessToken").isEmpty();
        }
        if ("aliyun".equals(p)) {
            String at = first(j, "accessToken", "access_token");
            if (at.isEmpty()) {
                JSONObject o = j.optJSONObject("oauth");
                if (o != null) at = first(o, "accessToken", "access_token");
            }
            return !at.isEmpty();
        }
        if ("baidu".equals(p)) {
            return !first(j, "accessToken", "access_token").isEmpty();
        }
        if ("pan115".equals(p)) {
            String at = first(j, "accessToken", "access_token");
            if (at.isEmpty()) {
                JSONObject data = j.optJSONObject("data");
                if (data != null) at = first(data, "accessToken", "access_token");
            }
            return !at.isEmpty();
        }
        if ("pan123".equals(p)) {
            String at = first(j, "AccessToken", "accessToken", "access_token", "token");
            if (at.isEmpty()) {
                JSONObject data = j.optJSONObject("data");
                if (data != null) at = first(data, "AccessToken", "accessToken", "access_token", "token");
            }
            return !at.isEmpty();
        }
        if ("thunder".equals(p) || "guangya".equals(p)) {
            JSONObject tr = j.optJSONObject("token_resp");
            String at = tr == null ? "" : first(tr, "access_token", "accessToken");
            if (at.isEmpty()) at = first(j, "access_token", "accessToken", "token");
            return !at.isEmpty();
        }
        return true;
    }

    private static long findExpiry(JSONObject o) {
        if (o == null) return 0L;
        String[] keys = {"expires_at", "expiresAt", "expired_at", "expiredAt", "expire_at", "expire", "expires"};
        for (String k : keys) {
            if (!o.has(k)) continue;
            Object v = o.opt(k);
            long n = 0L;
            if (v instanceof Number) n = ((Number) v).longValue();
            else if (v != null) {
                try {
                    n = Long.parseLong(String.valueOf(v).trim());
                } catch (Exception ignored) {
                }
            }
            if (n > 0L) return n < 100_000_000_000L ? n * 1000L : n;
        }
        for (String k : new String[]{"oauth", "data", "token_resp", "token"}) {
            JSONObject c = o.optJSONObject(k);
            if (c != null) {
                long n = findExpiry(c);
                if (n > 0L) return n;
            }
        }
        return 0L;
    }

    private static JSONObject holderFor(JSONObject root, String... keys) {
        for (String c : new String[]{"oauth", "token_resp", "data"}) {
            JSONObject child = root.optJSONObject(c);
            if (child == null) continue;
            for (String k : keys) {
                if (!child.optString(k, "").trim().isEmpty()) return child;
            }
        }
        return root;
    }

    private static void applyExpiry(JSONObject root, JSONObject holder, JSONObject resp) throws Exception {
        long ttl = expiresInSeconds(resp);
        for (JSONObject target : new JSONObject[]{root, holder}) {
            if (target == null) continue;
            for (String k : new String[]{"expires_at", "expiresAt", "expired_at", "expiredAt",
                    "expire_at", "expire", "expires"}) {
                target.remove(k);
            }
            if (ttl > 0L) target.put("expires_at", System.currentTimeMillis() + ttl * 1000L);
        }
    }

    private static long expiresInSeconds(JSONObject r) {
        if (r == null) return 0L;
        for (String k : new String[]{"expires_in", "expiresIn", "expire_in", "expire"}) {
            Object v = r.opt(k);
            long n = 0L;
            if (v instanceof Number) n = ((Number) v).longValue();
            else if (v != null) {
                try {
                    n = Long.parseLong(String.valueOf(v).trim());
                } catch (Exception ignored) {
                }
            }
            if (n > 0L) return n;
        }
        return 0L;
    }

    private static String refreshError(String prefix, JSONObject r) {
        String msg = r == null ? "" : r.optString("error_description", "");
        if (msg.isEmpty() && r != null) msg = r.optString("error", "");
        if (msg.isEmpty() && r != null) msg = r.optString("message", "");
        if (msg.isEmpty() && r != null) msg = r.optString("msg", "");
        if (msg.isEmpty() && r != null) msg = r.toString();
        return prefix + "：" + msg;
    }

    private static String randomDeviceId() {
        StringBuilder sb = new StringBuilder(32);
        java.util.Random r = new java.util.Random();
        for (int i = 0; i < 32; i++) sb.append("0123456789abcdef".charAt(r.nextInt(16)));
        return sb.toString();
    }

    private static String enc(String s) {
        try {
            return URLEncoder.encode(s == null ? "" : s, "UTF-8");
        } catch (Exception e) {
            return s == null ? "" : s;
        }
    }

    /** 这条异常是否明确指向登录态失效（而不是网络错误/5xx/限流）。 */
    public static boolean isAuthError(Throwable t) {
        StringBuilder sb = new StringBuilder();
        for (Throwable c = t; c != null && sb.length() < 1200; c = c.getCause()) {
            if (c.getMessage() != null) sb.append(c.getMessage()).append(' ');
        }
        String s = sb.toString().toLowerCase(Locale.ROOT);
        if (s.isEmpty()) return false;
        if (s.contains("http 401") || s.contains("http 403") || s.contains("unauthorized")) return true;
        if (s.contains("invalid_grant") || s.contains("invalid_token") || s.contains("invalid token")
                || s.contains("accesstokeninvalid") || s.contains("accesstokenexpired")
                || s.contains("invalidparameter.refreshtoken")) return true;
        if (s.contains("未登录") || s.contains("需要登录") || s.contains("重新登录")
                || s.contains("登录失效") || s.contains("登录已失效") || s.contains("登录已过期")
                || s.contains("登录态") || s.contains("凭据已失效")
                || s.contains("cookie 已失效") || s.contains("cookie已失效") || s.contains("cookie失效")) return true;
        if (s.contains("token") && (s.contains("过期") || s.contains("expired") || s.contains("invalid")
                || s.contains("无效"))) return true;
        for (String code : new String[]{"errno=-6", "errno=-7", "errno=110", "errno=111", "errno=31023",
                "errno=11001", "errno=14001"}) {
            if (s.contains(code)) return true;
        }
        // OpenList Thunder 把 4122/4121/10/16 都当 token 失效并自动刷新；其中 HTTP 200 的
        // JSON 错误也要能触发 withAuth 刷新，否则迅雷 401 只会在下次请求才暴露。
        if (s.contains("迅雷")) {
            for (String code : new String[]{"error_code=16", "error_code=10",
                    "error_code=4121", "error_code=4122"}) {
                if (s.contains(code)) return true;
            }
        }
        return false;
    }

    public static String shortMessage(Throwable t) {
        if (t == null) return "";
        String m = t.getMessage();
        if (m == null || m.trim().isEmpty()) m = t.getClass().getSimpleName();
        m = m.replaceAll("(?i)(\"?(?:access_token|refresh_token|bduss|stoken|__pus|__puus)\"?\\s*[:=]\\s*\"?)([^&\\s\";,}]+)", "$1***");
        m = m.replaceAll("\\s+", " ").trim();
        while (m.endsWith("：") || m.endsWith(":") || m.endsWith(";") || m.endsWith("；")) {
            m = m.substring(0, m.length() - 1).trim();
        }
        return m.length() > 140 ? m.substring(0, 140) + "…" : m;
    }

    /**
     * 片库 Driver 的统一入口：把全局账号中心的凭据转换成该 Driver 需要的字段。
     *
     * <p>返回的是 lib 的副本，不会修改调用方/磁盘上的 library.json。未登录时直接
     * 抛出中文提示，让前端显示“请先到设置 → 网盘登录”。
     */
    public static JSONObject apply(JSONObject lib) throws Exception {
        if (lib == null) throw new IllegalArgumentException("片库配置为空");
        String p = norm(lib.optString("provider", ""));
        if (!PanLibrary.isProvider(p)) {
            throw new IllegalArgumentException("不支持的网盘：" + (p.isEmpty() ? "未选择" : p));
        }
        String raw = rawCredential(p);
        if (raw.isEmpty()) {
            throw new IllegalArgumentException("未登录" + PanLibrary.providerName(p)
                    + "：请先到「设置 → 网盘登录」完成登录");
        }
        raw = maybeAutoRefresh(p, raw);
        JSONObject out = new JSONObject(lib.toString());
        out.put("provider", p);
        // 凭据只认全局账号中心：先清掉历史 library.json 里可能残留的副本，
        // 避免账号登出/切换后仍被旧字段“续命”。
        for (String k : new String[]{"cookie", "accessToken", "refreshToken", "clientId",
                "clientSecret", "driveId", "deviceId", "captchaToken", "tokenType", "space",
                "appId", "signKey", "quarkOpen", "userId"}) {
            out.remove(k);
        }
        switch (p) {
            case "quark": {
                JSONObject j = asJson(raw);
                String at = j == null ? "" : nestedString(j, "access_token", "accessToken");
                String rt = j == null ? "" : nestedString(j, "refresh_token", "refreshToken");
                if (j != null && (!at.isEmpty() || !rt.isEmpty())) {
                    if (rt.isEmpty()) {
                        throw new IllegalArgumentException("夸克网盘 OpenList Token 需要完整 JSON（含 refresh_token）才能自动续期");
                    }
                    out.put("quarkOpen", true);
                    putIf(out, "accessToken", at);
                    putIf(out, "refreshToken", rt);
                    String appId = nestedString(j, "app_id", "appId", "client_uid", "clientId", "clientUid");
                    String signKey = nestedString(j, "sign_key", "signKey", "client_key", "clientSecret", "clientKey");
                    putIf(out, "appId", appId.isEmpty() ? QUARK_DEFAULT_APP_ID : appId);
                    putIf(out, "signKey", signKey.isEmpty() ? QUARK_DEFAULT_SIGN_KEY : signKey);
                } else {
                    out.put("cookie", raw);
                }
                break;
            }
            case "uc": {
                out.put("cookie", raw);
                break;
            }
            case "pan115": {
                JSONObject j = asJson(raw);
                JSONObject data = j == null ? null : j.optJSONObject("data");
                String at = j == null ? "" : first(j, "accessToken", "access_token");
                if (at.isEmpty() && data != null) at = first(data, "accessToken", "access_token");
                String rt = j == null ? "" : first(j, "refreshToken", "refresh_token");
                if (rt.isEmpty() && data != null) rt = first(data, "refreshToken", "refresh_token");
                // 115 开放平台 Token JSON 走开放 API；纯 Cookie 串仍走网页端。
                if (!at.isEmpty() || !rt.isEmpty()) {
                    putIf(out, "accessToken", at);
                    putIf(out, "refreshToken", rt);
                } else {
                    out.put("cookie", raw);
                }
                break;
            }
            case "baidu": {
                JSONObject j = asJson(raw);
                if (j == null) {
                    out.put("cookie", raw);
                    break;
                }
                putIf(out, "cookie", first(j, "cookie", "Cookie"));
                if (!out.has("cookie")) {
                    putIf(out, "accessToken", first(j, "accessToken", "access_token"));
                    putIf(out, "refreshToken", first(j, "refreshToken", "refresh_token"));
                    putIf(out, "clientId", first(j, "clientId", "client_id"));
                    putIf(out, "clientSecret", first(j, "clientSecret", "client_secret"));
                }
                if (!out.has("cookie") && !out.has("accessToken") && !out.has("refreshToken")) {
                    throw new IllegalArgumentException("百度网盘登录态格式无法识别，请重新登录");
                }
                break;
            }
            case "aliyun": {
                JSONObject j = asJson(raw);
                if (j == null) {
                    out.put("accessToken", raw);
                    break;
                }
                JSONObject oauth = j.optJSONObject("oauth");
                JSONObject drive = j.optJSONObject("drive");
                String at = first(j, "accessToken", "access_token");
                if (at.isEmpty() && oauth != null) at = first(oauth, "accessToken", "access_token");
                String rt = first(j, "refreshToken", "refresh_token");
                if (rt.isEmpty() && oauth != null) rt = first(oauth, "refreshToken", "refresh_token");
                String did = first(j, "driveId", "drive_id");
                if (did.isEmpty() && drive != null) did = first(drive, "drive_id", "default_drive_id");
                if (did.isEmpty()) did = first(j, "default_drive_id");
                putIf(out, "accessToken", at);
                putIf(out, "refreshToken", rt);
                putIf(out, "driveId", did);
                putIf(out, "clientId", first(j, "clientId", "client_id"));
                putIf(out, "clientSecret", first(j, "clientSecret", "client_secret"));
                if (!out.has("accessToken") && !out.has("refreshToken")) {
                    throw new IllegalArgumentException("阿里云盘登录态里没有 access_token，请重新登录");
                }
                break;
            }
            case "pan123": {
                JSONObject j = asJson(raw);
                if (j == null) {
                    out.put("accessToken", raw);
                    break;
                }
                String at = first(j, "AccessToken", "accessToken", "access_token", "token");
                if (at.isEmpty()) {
                    JSONObject data = j.optJSONObject("data");
                    if (data != null) at = first(data, "AccessToken", "accessToken", "access_token", "token");
                }
                putIf(out, "accessToken", at);
                putIf(out, "refreshToken", first(j, "refreshToken", "refresh_token"));
                putIf(out, "clientId", first(j, "clientId", "clientID", "client_id", "ClientID"));
                putIf(out, "clientSecret", first(j, "clientSecret", "client_secret", "ClientSecret"));
                if (j.optJSONObject("data") != null) {
                    JSONObject data = j.optJSONObject("data");
                    if (!out.has("refreshToken")) putIf(out, "refreshToken", first(data, "refreshToken", "refresh_token"));
                    if (!out.has("clientId")) putIf(out, "clientId", first(data, "clientId", "clientID", "client_id"));
                    if (!out.has("clientSecret")) putIf(out, "clientSecret", first(data, "clientSecret", "client_secret"));
                }
                if (!out.has("accessToken")) {
                    throw new IllegalArgumentException("123 云盘登录态里没有 token，请重新登录");
                }
                break;
            }
            case "tianyi": {
                JSONObject j = asJson(raw);
                if (j != null) {
                    putIf(out, "cookie", first(j, "cookie", "Cookie"));
                    putIf(out, "accessToken", first(j, "accessToken", "access_token"));
                } else {
                    out.put("cookie", raw);
                }
                if (!out.has("cookie") && !out.has("accessToken")) {
                    throw new IllegalArgumentException("天翼云盘登录态格式无法识别，请重新登录");
                }
                break;
            }
            case "mobile139": {
                JSONObject j = asJson(raw);
                if (j == null) {
                    out.put("accessToken", raw);
                } else {
                    putIf(out, "accessToken", first(j, "authorization", "Authorization",
                            "accessToken", "access_token", "token"));
                }
                if (!out.has("accessToken")) {
                    throw new IllegalArgumentException("中国移动云盘登录态里没有 Authorization，请重新登录");
                }
                break;
            }
            case "thunder":
            case "guangya": {
                JSONObject j = asJson(raw);
                if (j == null) {
                    out.put("accessToken", raw);
                    break;
                }
                JSONObject tr = j.optJSONObject("token_resp");
                String at = tr == null ? "" : first(tr, "access_token", "accessToken");
                if (at.isEmpty()) at = first(j, "access_token", "accessToken", "token");
                String rt = tr == null ? "" : first(tr, "refresh_token", "refreshToken");
                if (rt.isEmpty()) rt = first(j, "refresh_token", "refreshToken");
                String dev = first(j, "deviceid", "deviceId");
                if (dev.isEmpty() && tr != null) dev = first(tr, "deviceid", "deviceId");
                putIf(out, "accessToken", at);
                putIf(out, "refreshToken", rt);
                putIf(out, "deviceId", dev);
                String captcha = first(j, "captchaToken", "captcha_token", "CaptchaToken");
                if (captcha.isEmpty() && tr != null) captcha = first(tr, "captchaToken", "captcha_token");
                String clientId = first(j, "client_id", "clientId", "clientID");
                String tokenType = first(j, "token_type", "tokenType");
                if (tokenType.isEmpty() && tr != null) tokenType = first(tr, "token_type", "tokenType");
                String space = first(j, "space", "Space");
                String userId = first(j, "user_id", "userid", "userId", "sub");
                if (userId.isEmpty() && tr != null) {
                    userId = first(tr, "user_id", "userid", "userId", "sub");
                }
                if (userId.isEmpty()) userId = jwtSubject(first(out, "accessToken"));
                putIf(out, "captchaToken", captcha);
                putIf(out, "clientId", clientId);
                putIf(out, "tokenType", tokenType);
                putIf(out, "space", space);
                putIf(out, "userId", userId);
                if (!out.has("accessToken") && !out.has("refreshToken")) {
                    throw new IllegalArgumentException(PanLibrary.providerName(p)
                            + "登录态里没有 token，请重新登录");
                }
                break;
            }
            default:
                throw new IllegalArgumentException("不支持的网盘：" + p);
        }
        return out;
    }

    private static JSONObject asJson(String raw) {
        String v = raw == null ? "" : raw.trim();
        if (!v.startsWith("{")) return null;
        try {
            return new JSONObject(v);
        } catch (Exception e) {
            return null;
        }
    }

    private static String first(JSONObject j, String... keys) {
        if (j == null) return "";
        for (String k : keys) {
            String v = j.optString(k, "").trim();
            if (!v.isEmpty()) return v;
        }
        return "";
    }

    private static void putIf(JSONObject j, String key, String value) throws Exception {
        if (value != null && !value.trim().isEmpty()) j.put(key, value.trim());
    }

    private static String norm(String s) {
        return s == null ? "" : s.trim().toLowerCase(Locale.ROOT);
    }
}