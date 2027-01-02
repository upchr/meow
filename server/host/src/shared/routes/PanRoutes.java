package routes;

import core.DataPaths;
import org.json.JSONObject;
import platform.HttpExchange;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.lang.reflect.Field;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.security.SecureRandom;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Timer;
import java.util.TimerTask;
import java.util.concurrent.ConcurrentHashMap;

/**
 * 网盘登录（PC / Web / iOS；TV 走 jar 自己的原生弹窗）。
 *
 * <p><b>为什么需要这套东西</b>：肥猫 jar 的登录界面是 Android 的
 * {@code AlertDialog}（配置中心的 {@code a0} 类），只有真 Android 壳能显示。
 * PC / Web / Docker / iOS 的宿主是 JVM，没有 Android UI 层，播放网盘资源时只会
 * 收到「还未登录XX账号,请前往【配置中心】登录」，二维码/输入框永远不会出现。
 *
 * <p><b>jar 是怎么判断"登录没登录"的</b>（反编译 {@code merge.a.C0430a
 * .filterCloudDiskLinks} 得到，这是唯一权威口径）：按分享链接的域名找
 * <em>一个文件</em>，文件不存在或内容为空 → 把这个链接改写成盘名（"quark"）
 * → 上层报"未登录"。所以本类的工作就一件事：<b>把凭据写成那些文件</b>。
 *
 * <pre>
 *   夸克   /quark_cookie.txt   Cookie 串（含 __pus）      + 兼容 .quark
 *   UC     /uc_cookie.txt      Cookie 串（含 __puus）     + 兼容 .uc
 *   百度   /baidu.txt          Cookie 串（含 BDUSS）
 *   阿里   /aliyun.txt         JSON {user,oauth,drive,signature}
 *   123    /cloud123.txt       JSON（登录接口返回的 data + AccessToken 等）
 *   天翼   /cloud189.txt       JSON（本端不实现登录，见 PANS 里的 unsupported）
 *   迅雷   /xunlei.txt         JSON/Token
 *   光鸭   /guangya.txt        JSON/Token
 *   哔哩   /bili_cookie.txt    Cookie（不是网盘，播放 B 站源用）
 * </pre>
 *
 * <p>文件真实路径：jar 走 {@code merge.m.C0511k.b(name)} =
 * {@code Environment.getExternalStorageDirectory()/TVBox/} + (name 不以 "." 开头时补一个 ".")。
 * JVM 的 android stub 把 external storage 映射成数据目录，所以这里写两个位置：
 * stub 报的目录 + {@link DataPaths#root()}/TVBox（JVM 上两者是同一个）；不再往进程
 * 工作目录写明文副本。
 *
 * <p>夸克 / UC / 百度 / 123 / 115 走各家网页或开放平台的纯后端扫码轮询链路
 * （不依赖浏览器回调，PC / Web / TV / iOS 共用）；阿里、天翼、迅雷、光鸭、
 * 移动云盘等仍保留 Cookie / Token / 账号密码入口。
 */
public final class PanRoutes {

    private static final String FILE = core.PanAccounts.FILE;
    /** 二维码有效期：夸克侧约 5 分钟；留 1 分钟余量给网络慢的情况。 */
    private static final long QR_TTL_MS = 4L * 60_000L;

    /*
     * 网盘接口（二维码 / 轮询 / 登录 / cookie 校验）也必须走 core.Outbound 的代理：
     * 2026-12-15 真机实测，配了代理/分流的环境里 uop.quark.cn 直连会
     * UnknownHostException，而同一个域名在代理里是通的 —— 于是"一直拉二维码超时"。
     * 顺带把超时调紧一点：二维码是交互操作，8s 拿不到就该明确报错，别让用户干等。
     */
    private static final okhttp3.OkHttpClient CLIENT = new okhttp3.OkHttpClient.Builder()
            .proxySelector(core.Outbound.selector())
            .proxyAuthenticator(core.Outbound.okAuthenticator())
            /*
             * DNS 必须换成 SafeDns：OkHttp 的 connectTimeout 不管域名解析，
             * 系统 DNS 一抖（真机实测 25~30s 才抛）弹层就是一直"加载中"，
             * 用户看到的是"拉取二维码超时"。SafeDns = 系统解析封顶 2.5s + DoH 兜底。
             */
            .dns(core.SafeDns.INSTANCE)
            .connectTimeout(6, java.util.concurrent.TimeUnit.SECONDS)
            .readTimeout(10, java.util.concurrent.TimeUnit.SECONDS)
            .build();

    /**
     * 115 / 百度网页扫码状态接口是长轮询（约 30s 才返回一次），普通 10s 超时
     * 会把一次合法等待打成网络错误。给这两家单独放宽读超时；前端正常串行轮询，
     * 回前台补发时即使两个请求短暂重叠，后到者也会在 QrSession 锁上等待，不会并发打上游。
     */
    private static final okhttp3.OkHttpClient LONG_CLIENT = new okhttp3.OkHttpClient.Builder()
            .proxySelector(core.Outbound.selector())
            .proxyAuthenticator(core.Outbound.okAuthenticator())
            .dns(core.SafeDns.INSTANCE)
            .connectTimeout(6, java.util.concurrent.TimeUnit.SECONDS)
            .readTimeout(42, java.util.concurrent.TimeUnit.SECONDS)
            .build();

    /**
     * 本地不透明 token → 扫码会话。provider 状态（夸克 token、115 uid/sign、
     * 百度 cookie、123 uniID）只留在服务端，前端只拿到一次性本地 token，
     * 既不会把第三方 token 暴露到页面，也方便统一按 TTL 清理。
     */
    private static final Map<String, QrSession> QR_SESSIONS = new ConcurrentHashMap<>();

    private static final class QrSession {
        final String site;
        final long at;
        final JSONObject state;
        /**
         * 已经成功写入凭据。保留会话而不是立刻删除：iOS 切到夸克 App 再回来时，
         * 上一次轮询响应可能丢失或与前端失联，后续轮询必须还能拿到 success，
         * 不能让人已经登录成功却看到「二维码已失效」。
         */
        volatile boolean success;
        /** 连续轮询异常次数：偶发网络抖动容忍一次，连续失败要明确报错而不是静默 pending。 */
        int failures;

        QrSession(String site, JSONObject state) {
            this.site = site;
            this.at = System.currentTimeMillis();
            this.state = state == null ? new JSONObject() : state;
        }
    }
    /** 已经写入 jar 存储的凭据指纹；进程内避免每次播放都清 SP/写文件。 */
    private static volatile String INJECTED_SIG = "";
    private static final Object INJECT_LOCK = new Object();

    /*
     * 手机扫码粘贴页（TV/PC 上没有键盘时的 Cookie/Token 录入）：
     * 只开一个随机端口 + 随机 token 的只写旁路，主 API 仍绑 127.0.0.1。
     * 页面只接受 token 对应的那一个网盘，提交成功由前端轮询完成登录。
     */
    private static final long PASTE_TTL_MS = 4L * 60_000L;
    private static final Map<String, PasteSession> PASTE_SESSIONS = new ConcurrentHashMap<>();
    private static final Object PASTE_LOCK = new Object();
    private static final SecureRandom PASTE_RANDOM = new SecureRandom();
    private static platform.HttpServer pasteServer;
    private static volatile int pastePort = 0;
    private static Timer pasteCleaner;

    /** 迅雷账号密码触发 review_panel 后的短信验证会话（10 分钟有效）。 */
    private static final Map<String, core.PanLogin.XunleiSmsFlow> XUNLEI_SMS_FLOWS =
            new ConcurrentHashMap<>();

    private static final class PasteSession {
        final String site;
        final long at;
        volatile String state = "pending";
        volatile String msg = "";

        PasteSession(String site) {
            this.site = site;
            this.at = System.currentTimeMillis();
        }
    }

    private PanRoutes() {
    }

    /**
     * 一个网盘：jar 认哪个文件、以及本端提供哪种登录方式。
     *
     * <p>{@code kind}：
     * <ul>
     *   <li>{@code qr} —— 有后端轮询的扫码链路（夸克 / UC / 百度 / 123 / 115）；</li>
     *   <li>{@code cookie} —— 粘贴 Cookie 串；</li>
     *   <li>{@code token} —— 粘贴 Token / JSON（原样落盘，jar 自己解析）；</li>
     *   <li>{@code password} —— 本端直连登录接口换 Token（123）；</li>
     *   <li>{@code unsupported} —— 本端不提供（协议要验证码/专有签名）；</li>
     * </ul>
     */
    static final class Pan {
        final String id;
        final String name;
        /** jar 读的文件名，带前导点（与 C0511k.b 的行为对齐）。 */
        final String file;
        /** 主登录方式，保留给旧前端；新前端按 methods 渲染可切换的方式。 */
        final String kind;
        /** 本端支持的登录方式（主方式排第一），例如 123 = qr/password/token。 */
        final String[] methods;
        /** 前端提示语：告诉用户去哪儿拿这个凭据。 */
        final String hint;

        Pan(String id, String name, String file, String kind, String[] methods, String hint) {
            this.id = id;
            this.name = name;
            this.file = file;
            this.kind = kind;
            this.methods = methods == null || methods.length == 0 ? new String[]{kind} : methods;
            this.hint = hint;
        }

        boolean supports(String method) {
            for (String m : methods) {
                if (m.equals(method)) return true;
            }
            return false;
        }
    }

    /*
     * 顺序 = 前端展示顺序：用得最多的排前面。
     *
     * 天翼（cloud189）为什么 unsupported：jar 的入口是"设置天翼账号密码"，
     * cloud.189.cn 的登录要 RSA 加密 + 图形验证码，没有可靠的无头实现；
     * 硬做一个半成品登录只会让用户以为"点了没反应"。留出文件路径说明，
     * 用户仍可在 Android/TV 端登录后把 .cloud189.txt 拷过来。
     */
    private static final Pan[] PANS = new Pan[]{
            new Pan("quark", "夸克网盘", ".quark_cookie.txt", "qr",
                    new String[]{"qr", "cookie", "token"},
                    "扫码或 Cookie 播放流畅；OpenList Token 直链限速约 0.1~0.2MB/s"),
            new Pan("uc", "UC 网盘", ".uc_cookie.txt", "qr",
                    new String[]{"qr", "cookie"},
                    "扫码登录，或粘贴 Cookie"),
            new Pan("baidu", "百度网盘", ".baidu.txt", "qr",
                    new String[]{"qr", "cookie", "token"},
                    "扫码登录，或粘贴 Cookie；需要自动续期时选「OpenList Token」"),
            new Pan("ali", "阿里云盘", ".aliyun.txt", "token",
                    new String[]{"token"},
                    "粘贴 Token，或选「OpenList Token」自动续期"),
            new Pan("cloud123", "123 云盘", ".cloud123.txt", "qr",
                    new String[]{"qr", "password", "token"},
                    "扫码登录、账号密码，或粘贴 Token / 选「OpenList Token」自动续期"),
            new Pan("pan115", "115 网盘", ".pan115.txt", "qr",
                    new String[]{"qr", "cookie", "token"},
                    "扫码登录，或粘贴 Cookie；需要自动续期时选「OpenList Token」"),
            new Pan("mobile139", "中国移动云盘", ".mobile139.txt", "password",
                    new String[]{"password", "token"},
                    "账号密码登录，或粘贴 Token"),
            new Pan("xunlei", "迅雷网盘", ".xunlei.txt", "password",
                    new String[]{"password", "token"},
                    "账号密码登录，或粘贴 Token"),
            new Pan("guangya", "光鸭网盘", ".guangya.txt", "sms",
                    new String[]{"sms", "token"},
                    "短信验证码登录，或粘贴 Token"),
            new Pan("cloud189", "天翼云盘", ".cloud189.txt", "password",
                    new String[]{"password", "cookie"},
                    "账号密码登录，或粘贴 Cookie"),
            new Pan("bili", "哔哩哔哩", ".bili_cookie.txt", "cookie",
                    new String[]{"cookie"},
                    "粘贴 Cookie；也可在首页选中 B 站源后扫码登录"),
    };

    private static Pan pan(String id) {
        for (Pan p : PANS) {
            if (p.id.equals(id)) return p;
        }
        return null;
    }

    /**
     * 登录凭据状态：从账号中心的 Cookie/Token 里能确定多少就报多少。
     * 浏览器 Cookie 本身没有过期时间，不能瞎猜；带 expires_at 的 JSON 才标过期，
     * 只有明确含 refresh_token 的网盘才标「可自动刷新」。
     */
    private static JSONObject credentialMeta(String site, String raw, long now) throws Exception {
        long expiresAt = core.PanAccounts.expiresAt(raw);
        boolean hasRefresh = core.PanAccounts.hasRefreshToken(site, raw);
        JSONObject out = new JSONObject();
        out.put("expiresAt", expiresAt);
        out.put("expired", expiresAt > 0L && expiresAt <= now);
        out.put("hasRefreshToken", hasRefresh);
        out.put("canRefresh", core.PanAccounts.canRefresh(site, raw));
        JSONObject invalid = core.PanAccounts.invalidInfo(site);
        out.put("invalid", invalid != null);
        if (invalid != null) {
            out.put("invalidReason", invalid.optString("reason", ""));
            out.put("invalidAt", invalid.optLong("at", 0L));
        }
        return out;
    }

    // ---------------------------------------------------------------- 路由

    /** GET /api/pan/status：每个网盘的登录状态 + 本端支持的登录方式。 */
    public static void handleStatus(HttpExchange ex) throws Exception {
        JSONObject root = load();
        org.json.JSONArray sites = new org.json.JSONArray();
        for (Pan p : PANS) {
            JSONObject one = root.optJSONObject(p.id);
            boolean stored = one != null && !one.optString("cookie", "").isEmpty();
            String legacy = stored ? "" : readJarFile(p);
            boolean loggedIn = stored || !legacy.isEmpty();
            String raw = stored ? one.optString("cookie", "") : legacy;
            long savedAt = stored ? one.optLong("at", 0L) : 0L;
            JSONObject meta = credentialMeta(p.id, raw, System.currentTimeMillis());
            JSONObject item = new JSONObject();
            item.put("id", p.id);
            item.put("name", p.name);
            item.put("kind", p.kind);
            org.json.JSONArray methods = new org.json.JSONArray();
            for (String m : p.methods) methods.put(m);
            item.put("methods", methods);
            item.put("hint", p.hint);
            /* 以文件为准：用户可能直接在 Android 端登录过（同一 data 目录），
               这种"没经过本端接口"的登录状态也必须显示成已登录。 */
            item.put("loggedIn", loggedIn);
            item.put("savedAt", savedAt);
            item.put("expiresAt", meta.optLong("expiresAt", 0L));
            item.put("expired", meta.optBoolean("expired", false));
            item.put("hasRefreshToken", meta.optBoolean("hasRefreshToken", false));
            item.put("canRefresh", meta.optBoolean("canRefresh", false));
            item.put("invalid", meta.optBoolean("invalid", false));
            if (meta.optBoolean("invalid", false)) {
                item.put("invalidReason", meta.optString("invalidReason", ""));
                item.put("invalidAt", meta.optLong("invalidAt", 0L));
            }
            sites.put(item);
        }
        Api.sendJson(ex, 200, new JSONObject().put("ok", true).put("sites", sites).toString());
    }

    /** 扫码服务所在的第三方域名，只用于错误提示，避免把网络问题笼统说成"检查网络"。 */
    private static String loginHost(Pan p) {
        if ("quark".equals(p.id)) return "uop.quark.cn";
        if ("uc".equals(p.id)) return "api.open.uc.cn";
        if ("baidu".equals(p.id)) return "passport.baidu.com";
        if ("cloud123".equals(p.id)) return "login.123pan.com";
        if ("pan115".equals(p.id)) return "qrcodeapi.115.com";
        if ("cloud189".equals(p.id)) return "open.e.189.cn";
        if ("xunlei".equals(p.id)) return "xluser-ssl.xunlei.com";
        if ("mobile139".equals(p.id)) return "mail.10086.cn";
        if ("guangya".equals(p.id)) return "account.guangyapan.com";
        return p.name;
    }

    private static void pruneQrSessions() {
        long now = System.currentTimeMillis();
        for (Map.Entry<String, QrSession> e : QR_SESSIONS.entrySet()) {
            if (now - e.getValue().at > QR_TTL_MS) QR_SESSIONS.remove(e.getKey());
        }
    }

    /** POST /api/pan/qrcode {site,shell}：申请二维码。所有端统一走后端轮询，不依赖浏览器回调。 */
    public static void handleQrCreate(HttpExchange ex) throws Exception {
        JSONObject body = Api.readJson(ex);
        String site = body.optString("site", "quark");
        String shell = body.optString("shell", "web").trim();
        Pan p = pan(site);
        if (p == null) {
            Api.sendError(ex, 400, "未知网盘：" + site);
            return;
        }
        if (!p.supports("qr")) {
            Api.sendError(ex, 400, p.name + " 没有扫码登录，请用「" + p.hint + "」方式");
            return;
        }
        try {
            JSONObject qr;
            if ("quark".equals(site)) {
                qr = quarkCreate();
            } else if ("uc".equals(site)) {
                qr = ucCreate();
            } else if ("baidu".equals(site)) {
                qr = baiduCreate();
            } else if ("cloud123".equals(site)) {
                qr = cloud123Create();
            } else if ("pan115".equals(site)) {
                qr = pan115Create(shell);
            } else {
                Api.sendError(ex, 400, p.name + " 暂不支持扫码登录");
                return;
            }
            pruneQrSessions();
            String localToken = java.util.UUID.randomUUID().toString().replace("-", "");
            QR_SESSIONS.put(localToken, new QrSession(site, qr.optJSONObject("state")));
            JSONObject out = new JSONObject()
                    .put("ok", true)
                    .put("site", site)
                    .put("token", localToken)
                    .put("qr", qr.optString("qr", qr.optString("url", "")))
                    .put("qrType", qr.optString("qrType", "text"))
                    .put("tip", qr.optString("tip", "请使用 " + p.name + " APP 扫码登录"))
                    .put("expiresIn", qr.optInt("expiresIn", 240));
            Api.sendJson(ex, 200, out.toString());
        } catch (Exception e) {
            core.LogBuffer.warn("pan", "二维码申请失败：" + e.getClass().getSimpleName()
                    + " — " + String.valueOf(e.getMessage()));
            /*
             * 错误要能区分"网络不通"和"网盘那边抽风"：真机上最常见的其实是
             * UnknownHostException（代理/分流下直连域名解析不到），笼统报
             * "请检查网络"用户根本不知道该去改设置里的代理。
             */
            String host = loginHost(p);
            String why = "请检查网络后重试";
            for (Throwable c = e; c != null; c = c.getCause()) {
                if (c instanceof java.net.UnknownHostException) {
                    why = "域名解析失败（" + host + " 不可达），若开了代理/分流请确认该域名走代理";
                    break;
                }
                if (c instanceof java.net.SocketTimeoutException) {
                    why = "连接超时（" + p.name + "登录接口没响应），稍后重试或检查代理";
                    break;
                }
            }
            Api.sendError(ex, 502, why);
        }
    }

    /** GET /api/pan/qrcode/poll?site=...&token=...：轮询扫码结果（成功时写入全局账号）。 */
    public static void handleQrPoll(HttpExchange ex) throws Exception {
        Map<String, String> q = Api.query(ex);
        String site = q.getOrDefault("site", "quark");
        String token = q.getOrDefault("token", "");
        Pan p = pan(site);
        if (p == null || !p.supports("qr") || token.isEmpty()) {
            Api.sendError(ex, 400, "参数不完整");
            return;
        }
        QrSession session = QR_SESSIONS.get(token);
        if (session == null || !site.equals(session.site)) {
            Api.sendJson(ex, 200, new JSONObject().put("ok", true)
                    .put("state", "expired").put("msg", "二维码已失效，请重新获取").toString());
            return;
        }
        /*
         * 已确认成功的二维码：前端可能因为切后台没收到响应，回前台会重试轮询。
         * 先于 TTL 判定直接回 success —— 凭据在第一次成功时已经写入，重试不能再换票。
         */
        if (session.success) {
            Api.sendJson(ex, 200, new JSONObject().put("ok", true)
                    .put("state", "success").toString());
            return;
        }
        if (System.currentTimeMillis() - session.at > QR_TTL_MS) {
            QR_SESSIONS.remove(token);
            Api.sendJson(ex, 200, new JSONObject().put("ok", true)
                    .put("state", "expired").put("msg", "二维码已过期，请重新获取").toString());
            return;
        }
        try {
            JSONObject out;
            /*
             * 同一张二维码只允许一个上游换票请求在飞：iOS 回前台可能放弃旧请求并立刻补发
             * 新请求，两个请求并发调用 provider 会让第二个拿到 expires/canceled，把刚成功的
             * 登录态覆盖掉。串行化后后到者直接复用 session.success。
             */
            synchronized (session) {
                if (session.success) {
                    out = new JSONObject().put("ok", true).put("state", "success");
                } else if (QR_SESSIONS.get(token) != session) {
                    out = new JSONObject().put("ok", true)
                            .put("state", "expired").put("msg", "二维码已过期，请重新获取");
                } else {
                    JSONObject r;
                    if ("quark".equals(site)) {
                        r = quarkPoll(session.state.optString("providerToken", ""),
                                session.state.optString("ut", ""));
                    } else if ("uc".equals(site)) {
                        r = ucPoll(session.state.optString("providerToken", ""));
                    } else if ("baidu".equals(site)) {
                        r = baiduPoll(session.state);
                    } else if ("cloud123".equals(site)) {
                        r = cloud123Poll(session.state);
                    } else if ("pan115".equals(site)) {
                        r = pan115Poll(session.state);
                    } else {
                        r = new JSONObject().put("state", "expired");
                    }
                    String state = r.optString("state", "pending");
                    session.failures = 0;
                    if ("success".equals(state)) {
                        String credential = r.optString("cookie", "");
                        if (credential.isEmpty()) {
                            state = "error";
                            r.put("state", "error")
                                    .put("msg", p.name + "登录未返回凭据，请重新扫码");
                            core.LogBuffer.warn("pan", p.name + " 扫码返回 success 但凭据为空");
                        } else {
                            saveCookie(site, credential);
                            session.success = true;
                        }
                    } else if ("expired".equals(state) || "canceled".equals(state)
                            || "error".equals(state)) {
                        QR_SESSIONS.remove(token);
                    }
                    out = new JSONObject().put("ok", true).put("state", state);
                    if (r.has("msg")) out.put("msg", r.optString("msg", ""));
                }
            }
            Api.sendJson(ex, 200, out.toString());
        } catch (Exception e) {
            session.failures += 1;
            core.LogBuffer.warn("pan", site + " 扫码轮询失败(" + session.failures + "/2)："
                    + e.getClass().getSimpleName() + " — " + String.valueOf(e.getMessage()));
            if (session.failures >= 2) {
                QR_SESSIONS.remove(token, session);
                Api.sendJson(ex, 200, new JSONObject().put("ok", true)
                        .put("state", "error")
                        .put("msg", p.name + "扫码服务异常，请重新获取二维码").toString());
            } else {
                // 偶发网络抖动容忍一次，前端继续下一轮轮询
                Api.sendJson(ex, 200, new JSONObject().put("ok", true)
                        .put("state", "pending").toString());
            }
        }
    }

    /**
     * POST /api/pan/cookie {site,cookie}：粘贴 Cookie / Token / JSON。
     * DELETE /api/pan/cookie?site=xxx：清除（登出）。
     */
    public static void handleCookie(HttpExchange ex) throws Exception {
        String method = ex.getRequestMethod();
        if ("DELETE".equalsIgnoreCase(method)) {
            String site = Api.query(ex).getOrDefault("site", "quark");
            Pan p = pan(site);
            if (p == null) {
                Api.sendError(ex, 400, "未知网盘：" + site);
                return;
            }
            JSONObject root = load();
            root.remove(site);
            save(root);
            core.PanAccounts.clearInvalid(site);
            clearJar(site);
            Api.sendJson(ex, 200, new JSONObject().put("ok", true).toString());
            return;
        }
        JSONObject body = Api.readJson(ex);
        String site = body.optString("site", "quark");
        String cookie = body.optString("cookie", "");
        JSONObject result = storeCredential(site, cookie);
        if (!result.optBoolean("ok", false)) {
            Api.sendError(ex, 400, result.optString("msg", "凭据格式不对"));
            return;
        }
        Api.sendJson(ex, 200, new JSONObject().put("ok", true).toString());
    }

    /**
     * 校验、规范化并保存一份粘贴凭据。HTTP 入口与手机扫码粘贴页共用同一套规则，
     * 避免两个入口对同一份凭据给出不同结论（例如 123 只收 JSON、阿里必须完整 JSON）。
     */
    static JSONObject storeCredential(String site, String cookieRaw) throws Exception {
        Pan p = pan(site);
        if (p == null) {
            return new JSONObject().put("ok", false).put("msg", "未知网盘：" + site);
        }
        String cookie = cookieRaw == null ? "" : cookieRaw.trim();
        if ("cloud123".equals(p.id) && cookie.isEmpty()) {
            return new JSONObject().put("ok", false).put("msg", p.name
                    + " 需要登录 token 或完整 token JSON");
        }
        if (!p.supports("cookie") && !p.supports("token") && !p.supports("password")) {
            return new JSONObject().put("ok", false).put("msg", p.hint);
        }
        if (cookie.length() < 8) {
            return new JSONObject().put("ok", false).put("msg", "内容太短，不像有效的凭据");
        }
        /*
         * 只挡明显填错的内容：
         *   · 纯 Cookie 方式（没有别的扫码/JSON 入口时）：必须含 "="（BDUSS=…、__pus=…）；
         *   · token/JSON 类：要么是 JSON，要么是长串 token，不做强校验 ——
         *     各家 token 形态不一样，误挡比放过更糟。
         */
        if (p.supports("cookie") && !p.supports("token") && !cookie.startsWith("{")
                && !cookie.contains("=")) {
            return new JSONObject().put("ok", false)
                    .put("msg", "这不像有效的 Cookie（应形如 BDUSS=xxx; STOKEN=yyy）");
        }
        String existingRaw = "";
        JSONObject previous = load().optJSONObject(p.id);
        if (previous == null) previous = load().optJSONObject(site);
        if (previous != null) existingRaw = previous.optString("cookie", "");
        String normalized;
        try {
            normalized = normalizeCredential(p, cookie, existingRaw);
        } catch (IllegalArgumentException e) {
            return new JSONObject().put("ok", false).put("msg", e.getMessage());
        }
        saveCookie(site, normalized);
        return new JSONObject().put("ok", true);
    }

    // ---------------------------------------------------------------- Token 刷新

    /**
     * POST /api/pan/refresh {site}：真正调用网盘刷新接口换新 access_token 并写回账号中心。
     *
     * <p>以前只是把 refresh_token 显示成「含刷新令牌」，并未实际使用；现在按钮点击会
     * 走各家的 token 端点，更新 pan-cookies.json（加密）和 jar 兼容文件。Cookie 登录的
     * 网盘没有 refresh_token，返回明确提示而不是假装成功。
     */
    public static void handleRefresh(HttpExchange ex) throws Exception {
        if (!"POST".equalsIgnoreCase(ex.getRequestMethod())) {
            Api.sendError(ex, 405, "method not allowed");
            return;
        }
        JSONObject body = Api.readJson(ex);
        String site = body.optString("site", "").trim();
        JSONObject out = refreshCredential(site);
        if (!out.optBoolean("ok", false)) {
            Api.sendError(ex, 400, out.optString("msg", "刷新失败"));
            return;
        }
        Api.sendJson(ex, 200, out.toString());
    }

    private static JSONObject refreshCredential(String site) throws Exception {
        JSONObject out = new JSONObject();
        Pan p = pan(site);
        if (p == null) {
            return out.put("ok", false).put("msg", "未知网盘：" + site);
        }
        JSONObject root = load();
        JSONObject one = root.optJSONObject(site);
        String raw = one == null ? "" : one.optString("cookie", "").trim();
        boolean inVault = !raw.isEmpty();
        if (!inVault) raw = readJarFile(p);
        if (raw.isEmpty()) {
            return out.put("ok", false).put("msg", "请先登录" + p.name);
        }
        try {
            String updated;
            if (inVault) {
                // 与片库自动刷新共用同一套协议、单飞与加密写回。
                updated = core.PanAccounts.refreshAndStore(site);
            } else {
                updated = core.PanAccounts.refreshRaw(site, raw);
                JSONObject stored = new JSONObject()
                        .put("cookie", updated)
                        .put("at", System.currentTimeMillis())
                        .put("refreshedAt", System.currentTimeMillis());
                root.put(site, stored);
                if (!save(root)) {
                    return out.put("ok", false).put("msg", "令牌已刷新但写入凭据失败，请检查数据目录权限");
                }
                core.PanAccounts.clearInvalid(site);
            }
            deleteLegacyFiles(p);
            INJECTED_SIG = "";
            JSONObject meta = credentialMeta(site, updated, System.currentTimeMillis());
            core.LogBuffer.info("pan", p.name + " Token 已刷新");
            return out.put("ok", true).put("refreshed", true).put("msg", "Token 已刷新")
                    .put("expiresAt", meta.optLong("expiresAt", 0L))
                    .put("expired", meta.optBoolean("expired", false))
                    .put("hasRefreshToken", meta.optBoolean("hasRefreshToken", false))
                    .put("canRefresh", meta.optBoolean("canRefresh", false));
        } catch (IllegalArgumentException e) {
            return out.put("ok", false).put("msg", e.getMessage());
        } catch (Exception e) {
            String msg = e.getMessage();
            if (msg == null || msg.trim().isEmpty()) msg = "刷新失败，请稍后重试";
            return out.put("ok", false).put("msg", msg);
        }
    }

    // ---------------------------------------------------------------- 手机扫码粘贴页

    private static String pastePlaceholder(Pan p) {
        if ("ali".equals(p.id) || "cloud123".equals(p.id)) {
            return "Authorization: Bearer eyJhbGciOi... 或 {\"access_token\":\"...\",\"refresh_token\":\"...\"}";
        }
        if ("quark".equals(p.id)) return "__pus=xxxxxx; __puus=xxxxxx 或 {\"access_token\":\"...\",\"refresh_token\":\"...\"}";
        if ("uc".equals(p.id)) return "__pus=xxxxxx; __puus=xxxxxx";
        if ("baidu".equals(p.id)) return "BDUSS=xxxxxx; STOKEN=xxxxxx; ... 或 {\"access_token\":\"...\",\"refresh_token\":\"...\"}";
        if ("pan115".equals(p.id)) return "UID=xxxxxx; CID=xxxxxx; SEID=xxxxxx 或 {\"access_token\":\"...\",\"refresh_token\":\"...\"}";
        if ("cloud189".equals(p.id)) return "COOKIE_LOGIN_USER=xxxxxx; ...";
        if ("mobile139".equals(p.id)) return "Authorization: Basic cGM6xxxxxx";
        if ("xunlei".equals(p.id) || "guangya".equals(p.id)) return "Authorization: Bearer eyJhbGciOi...";
        if ("bili".equals(p.id)) return "SESSDATA=xxxxxx; ...";
        return "粘贴 Cookie / Token";
    }

    private static String randomToken(int len) {
        String chars = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
        StringBuilder sb = new StringBuilder(len);
        for (int i = 0; i < len; i++) sb.append(chars.charAt(PASTE_RANDOM.nextInt(chars.length())));
        return sb.toString();
    }

    /** POST /api/pan/paste/start {site}：为当前网盘开一次手机粘贴会话并返回二维码 URL。 */
    public static void handlePasteStart(HttpExchange ex) throws Exception {
        if (!"POST".equalsIgnoreCase(ex.getRequestMethod())) {
            Api.sendError(ex, 405, "method not allowed");
            return;
        }
        JSONObject body = Api.readJson(ex);
        String site = body.optString("site", "");
        Pan p = pan(site);
        if (p == null || (!p.supports("cookie") && !p.supports("token"))) {
            Api.sendError(ex, 400, "该网盘不需要手机粘贴页");
            return;
        }
        cleanupPasteSessions();
        String token = randomToken(20);
        PASTE_SESSIONS.put(token, new PasteSession(site));
        int port;
        try {
            synchronized (PASTE_LOCK) {
                ensurePasteServer();
                port = pastePort;
            }
        } catch (Exception e) {
            PASTE_SESSIONS.remove(token);
            core.LogBuffer.warn("pan", "手机粘贴页启动失败：" + e.getClass().getSimpleName()
                    + " — " + String.valueOf(e.getMessage()));
            Api.sendError(ex, 500, "手机粘贴页启动失败：" + String.valueOf(e.getMessage()));
            return;
        }
        String ip = core.CastLan.pickIp("");
        if (ip == null || ip.isEmpty()) ip = core.CastLan.defaultRouteIp();
        if (port <= 0 || ip == null || ip.isEmpty()) {
            PASTE_SESSIONS.remove(token);
            stopPasteServerIfIdle();
            Api.sendError(ex, 503, "未找到局域网地址，请确认设备已连接 Wi-Fi，或直接粘贴到下方输入框");
            return;
        }
        String url = "http://" + ip + ":" + port + "/p/" + token;
        JSONObject out = new JSONObject()
                .put("ok", true)
                .put("token", token)
                .put("url", url)
                .put("site", site)
                .put("siteName", p.name)
                .put("hint", p.hint)
                .put("placeholder", pastePlaceholder(p))
                .put("expiresIn", (int) (PASTE_TTL_MS / 1000));
        Api.sendJson(ex, 200, out.toString());
    }

    /** GET /api/pan/paste/status?site=&token=：TV/PC 轮询手机页是否已提交成功。 */
    public static void handlePasteStatus(HttpExchange ex) throws Exception {
        Map<String, String> q = Api.query(ex);
        String site = q.getOrDefault("site", "");
        String token = q.getOrDefault("token", "");
        PasteSession s = token.isEmpty() ? null : PASTE_SESSIONS.get(token);
        String state;
        String msg = "";
        JSONObject out = new JSONObject().put("ok", true);
        if (s == null || !site.equals(s.site) || System.currentTimeMillis() - s.at > PASTE_TTL_MS) {
            if (s != null && !site.equals(s.site)) {
                out.put("state", "expired").put("msg", "粘贴页已失效，请重新获取");
            } else {
                if (s != null) PASTE_SESSIONS.remove(token);
                out.put("state", "expired").put("msg", "粘贴页已过期，请重新获取");
            }
            Api.sendJson(ex, 200, out.toString());
            stopPasteServerIfIdle();
            return;
        }
        state = s.state;
        msg = s.msg;
        out.put("state", state);
        if (msg != null && !msg.isEmpty()) out.put("msg", msg);
        if ("success".equals(state)) PASTE_SESSIONS.remove(token);
        Api.sendJson(ex, 200, out.toString());
        if ("success".equals(state) || "expired".equals(state)) stopPasteServerIfIdle();
    }

    /** POST /api/pan/paste/cancel {site, token}：关闭弹层/切盘时回收此次会话。 */
    public static void handlePasteCancel(HttpExchange ex) throws Exception {
        JSONObject body = Api.readJson(ex);
        String site = body.optString("site", "");
        String token = body.optString("token", "");
        PasteSession s = token.isEmpty() ? null : PASTE_SESSIONS.get(token);
        if (s != null && (site.isEmpty() || site.equals(s.site))) {
            PASTE_SESSIONS.remove(token);
        }
        Api.sendJson(ex, 200, new JSONObject().put("ok", true).toString());
        stopPasteServerIfIdle();
    }

    private static void ensurePasteServer() throws Exception {
        if (pasteServer != null && pastePort > 0) return;
        platform.ServerProvider.autoDetect();
        platform.HttpServer s = platform.HttpServer.create(new InetSocketAddress("0.0.0.0", 0), 16);
        s.start(new platform.HttpServer.Handler() {
            @Override
            public void handle(HttpExchange exchange) {
                handlePasteHttp(exchange);
            }
        }, 8);
        pasteServer = s;
        pastePort = s.getPort();
        pasteCleaner = new Timer("pan-paste-cleaner", true);
        pasteCleaner.schedule(new TimerTask() {
            @Override
            public void run() {
                cleanupPasteSessions();
                stopPasteServerIfIdle();
            }
        }, 15_000L, 15_000L);
    }

    private static void cleanupPasteSessions() {
        long now = System.currentTimeMillis();
        for (Map.Entry<String, PasteSession> e : PASTE_SESSIONS.entrySet()) {
            PasteSession s = e.getValue();
            long ttl = "success".equals(s.state) ? 60_000L : PASTE_TTL_MS;
            if (now - s.at > ttl) {
                if ("pending".equals(s.state)) s.state = "expired";
                PASTE_SESSIONS.remove(e.getKey(), s);
            }
        }
    }

    private static void stopPasteServerIfIdle() {
        synchronized (PASTE_LOCK) {
            for (PasteSession s : PASTE_SESSIONS.values()) {
                if ("pending".equals(s.state)) return;
            }
            if (pasteCleaner != null) {
                pasteCleaner.cancel();
                pasteCleaner = null;
            }
            if (pasteServer != null) {
                try {
                    pasteServer.stop();
                } catch (Exception ignored) {
                }
                pasteServer = null;
            }
            pastePort = 0;
        }
    }

    private static void handlePasteHttp(HttpExchange ex) {
        try {
            ex.getResponseHeaders().set("Cache-Control", "no-store");
            ex.getResponseHeaders().set("Referrer-Policy", "no-referrer");
            ex.getResponseHeaders().set("X-Content-Type-Options", "nosniff");
            String method = ex.getRequestMethod();
            String path = ex.getRequestURI().getPath();
            if (path == null || !path.startsWith("/p/")) {
                Api.sendText(ex, 404, "not found", "text/plain; charset=utf-8");
                return;
            }
            String rest = path.substring(3);
            int slash = rest.indexOf('/');
            String token = slash < 0 ? rest : rest.substring(0, slash);
            String action = slash < 0 ? "" : rest.substring(slash + 1);
            PasteSession s = token.isEmpty() ? null : PASTE_SESSIONS.get(token);
            boolean valid = s != null && System.currentTimeMillis() - s.at <= PASTE_TTL_MS;
            if ("".equals(action) || "/".equals(action)) {
                if (!"GET".equalsIgnoreCase(method) && !"HEAD".equalsIgnoreCase(method)) {
                    Api.sendText(ex, 405, "method not allowed", "text/plain; charset=utf-8");
                    return;
                }
                sendPastePage(ex, valid ? pan(s.site) : null, token, valid);
                return;
            }
            if ("submit".equals(action)) {
                if (!"POST".equalsIgnoreCase(method)) {
                    Api.sendError(ex, 405, "method not allowed");
                    return;
                }
                if (!valid) {
                    Api.sendJson(ex, 410, "{\"ok\":false,\"msg\":\"粘贴页已过期，请在设备上刷新二维码\"}");
                    return;
                }
                if ("success".equals(s.state)) {
                    Api.sendJson(ex, 409, "{\"ok\":false,\"msg\":\"这份凭据已经提交过了，无需重复提交\"}");
                    return;
                }
                String rawJson;
                try {
                    rawJson = readLimited(ex.getRequestBody(), 256 * 1024);
                } catch (IOException e) {
                    Api.sendJson(ex, 413, "{\"ok\":false,\"msg\":\"内容太大，请只粘贴凭据本身\"}");
                    return;
                }
                String cookie = "";
                try {
                    cookie = new JSONObject(rawJson).optString("cookie", "");
                } catch (Exception ignored) {
                }
                if (cookie.trim().isEmpty()) {
                    Api.sendJson(ex, 400, "{\"ok\":false,\"msg\":\"请先粘贴 Cookie / Token\"}");
                    return;
                }
                JSONObject result = storeCredential(s.site, cookie);
                if (!result.optBoolean("ok", false)) {
                    Api.sendJson(ex, 400, new JSONObject().put("ok", false)
                            .put("msg", result.optString("msg", "凭据格式不对")).toString());
                    return;
                }
                s.state = "success";
                s.msg = "已保存";
                Api.sendJson(ex, 200, new JSONObject().put("ok", true)
                        .put("msg", "已提交，请回到设备完成登录").toString());
                return;
            }
            Api.sendText(ex, 404, "not found", "text/plain; charset=utf-8");
        } catch (Exception e) {
            try {
                Api.sendError(ex, 500, "粘贴页内部错误");
            } catch (Exception ignored) {
            }
        }
    }

    private static String readLimited(InputStream in, int max) throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] buf = new byte[8192];
        int n;
        while ((n = in.read(buf)) != -1) {
            if (out.size() + n > max) throw new IOException("too large");
            out.write(buf, 0, n);
        }
        return new String(out.toByteArray(), StandardCharsets.UTF_8);
    }

    private static String escHtml(String s) {
        if (s == null) return "";
        return s.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
                .replace("\"", "&quot;").replace("'", "&#39;");
    }

    private static String pasteBadge(String id) {
        if ("quark".equals(id)) return "夸";
        if ("uc".equals(id)) return "UC";
        if ("baidu".equals(id)) return "百";
        if ("ali".equals(id)) return "阿";
        if ("cloud123".equals(id)) return "123";
        if ("pan115".equals(id)) return "115";
        if ("mobile139".equals(id)) return "139";
        if ("xunlei".equals(id)) return "迅";
        if ("guangya".equals(id)) return "光";
        if ("cloud189".equals(id)) return "天";
        return "盘";
    }

    private static void sendPastePage(HttpExchange ex, Pan p, String token, boolean valid) throws IOException {
        String head = "<!doctype html><html lang=\"zh-CN\"><head><meta charset=\"utf-8\">"
                + "<meta name=\"viewport\" content=\"width=device-width,initial-scale=1,viewport-fit=cover\">"
                + "<title>粘贴登录凭据 - 猫窝</title><style>"
                + "*{box-sizing:border-box}body{margin:0;min-height:100vh;padding:20px 14px;"
                + "font-family:-apple-system,BlinkMacSystemFont,\"Segoe UI\",\"PingFang SC\",\"Microsoft YaHei\",sans-serif;"
                + "background:#0f1115;color:#e8eaf0;display:flex;align-items:flex-start;justify-content:center}"
                + ".card{width:100%;max-width:560px;background:#181b22;border:1px solid #2a2f3a;border-radius:18px;padding:20px}"
                + ".badge{display:inline-grid;place-items:center;min-width:38px;height:38px;padding:0 8px;"
                + "border-radius:11px;background:rgba(124,140,255,.18);color:#aeb8ff;font-weight:600;font-size:14px}"
                + "h1{font-size:20px;margin:12px 0 6px}.hint{font-size:13px;line-height:1.6;color:#9aa3b2;margin:0 0 14px}"
                + ".steps{font-size:12px;line-height:1.75;color:#8c95a5;background:#12151b;border:1px solid #242934;"
                + "border-radius:12px;padding:10px 12px;margin-bottom:14px}.steps b{color:#cbd2df}"
                + "label{display:block;font-size:13px;font-weight:600;margin-bottom:6px}"
                + "textarea{width:100%;min-height:150px;resize:vertical;border-radius:12px;border:1px solid #303645;"
                + "background:#101318;color:#e8eaf0;padding:12px;font:13px/1.55 ui-monospace,SFMono-Regular,Menlo,monospace;"
                + "outline:none}textarea:focus{border-color:#7c8cff}"
                + "button{width:100%;margin-top:12px;border:0;border-radius:12px;background:#6f7fff;color:#fff;"
                + "font-size:15px;font-weight:600;padding:13px 16px}button:disabled{opacity:.45}"
                + ".msg{min-height:20px;margin:10px 0 0;font-size:13px;color:#ff8f8f}.foot{font-size:11px;color:#6f7786;"
                + "line-height:1.6;margin:12px 0 0}.ok{display:none;text-align:center;padding:18px 4px}.ok .tick{font-size:34px}"
                + ".ok h2{font-size:18px;margin:10px 0 6px}.ok p{font-size:13px;color:#9aa3b2;line-height:1.6;margin:0}"
                + "</style></head><body><main class=\"card\">";
        if (!valid || p == null) {
            String html = head + "<h1>粘贴页已失效</h1>"
                    + "<p class=\"hint\">二维码只有 4 分钟有效，且提交成功后会立即回收。请回到电视/电脑上重新打开登录弹层，刷新二维码后再扫。</p>"
                    + "</main></body></html>";
            Api.sendText(ex, 410, html, "text/html; charset=utf-8");
            return;
        }
        String siteName = escHtml(p.name);
        String hint = escHtml(p.hint);
        String placeholder = escHtml(pastePlaceholder(p));
        String tokenJs = JSONObject.quote(token);
        String html = head
                + "<div class=\"badge\">" + escHtml(pasteBadge(p.id)) + "</div>"
                + "<h1>" + siteName + " · 粘贴登录凭据</h1>"
                + "<p class=\"hint\">" + hint + "</p>"
                + "<div class=\"steps\"><b>1.</b> 在手机或电脑浏览器登录该网盘网页版，复制 Cookie / Token / JSON。<br>"
                + "<b>2.</b> 粘贴到下方输入框，点「提交到设备」。<br>"
                + "<b>3.</b> 提交成功后回到电视/电脑，登录状态会自动刷新。</div>"
                + "<form id=\"f\"><label for=\"c\">Cookie / Token / JSON</label>"
                + "<textarea id=\"c\" spellcheck=\"false\" autocomplete=\"off\" autocapitalize=\"off\" "
                + "placeholder=\"" + placeholder + "\"></textarea>"
                + "<button id=\"b\" type=\"submit\">提交到设备</button>"
                + "<p id=\"m\" class=\"msg\"></p></form>"
                + "<div id=\"ok\" class=\"ok\"><div class=\"tick\">✓</div><h2>已提交</h2>"
                + "<p>请回到电视/电脑，登录完成后会自动关闭弹层。这个页面可以关掉了。</p></div>"
                + "<p class=\"foot\">凭据只写入你家里这台设备上的猫窝后端，不经过第三方服务器。</p>"
                + "<script>(function(){"
                + "var token=" + tokenJs + ";"
                + "var f=document.getElementById('f'),c=document.getElementById('c'),b=document.getElementById('b'),"
                + "m=document.getElementById('m'),ok=document.getElementById('ok');"
                + "f.addEventListener('submit',function(e){e.preventDefault();"
                + "var v=c.value.trim();if(!v){m.textContent='请先粘贴 Cookie / Token';return;}"
                + "m.textContent='';b.disabled=true;b.textContent='提交中…';"
                + "fetch('/p/'+encodeURIComponent(token)+'/submit',{method:'POST',"
                + "headers:{'Content-Type':'application/json'},body:JSON.stringify({cookie:v})})"
                + ".then(function(r){return r.json().catch(function(){return {ok:false,msg:'HTTP '+r.status};});})"
                + ".then(function(j){if(j&&j.ok){f.style.display='none';ok.style.display='block';}"
                + "else{m.textContent=(j&&j.msg)||'提交失败';b.disabled=false;b.textContent='提交到设备';}})"
                + ".catch(function(){m.textContent='网络不通，请确认手机和电视在同一个 Wi-Fi 后重试';"
                + "b.disabled=false;b.textContent='提交到设备';});});})();</script>"
                + "</main></body></html>";
        Api.sendText(ex, 200, html, "text/html; charset=utf-8");
    }

    /**
     * 把用户粘贴的东西整理成 jar 真正读得懂的格式。
     *
     * <p>为什么要这一步：jar 的登录文件不是「一个 token」这么简单 ——
     * <ul>
     *   <li>迅雷 / 光鸭 读 {@code {"token_resp":{"access_token":...},"deviceid":...}}，
     *       裸 token 写进去 jar 解析成空串，界面上还是「未登录」；</li>
     *   <li>阿里读 {@code {"user":..,"oauth":{"access_token":..},"drive":{"drive_id":..}}}，
     *       裸 refresh_token 同理无效；</li>
     *   <li>123 读 {@code {"token":..,"userName":..,...}}，只有账号密码登录才由本端生成，
     *       但用户从 Android 端把整个文件拷过来也该能直接用。</li>
     * </ul>
     * 所以：能认出来的裸 token 就补成 jar 的形状；认不出来的整段 JSON 原样落盘
     * （用户从 Android/TV 端导出的文件就是对的形状）。
     */
    private static String normalizeCredential(Pan p, String raw, String existingRaw) {
        try {
            return normalizeInner(p, raw, existingRaw);
        } catch (IllegalArgumentException e) {
            throw e;
        } catch (Exception e) {
            // org.json 的 put 会抛受检的 JSONException，统一折成"凭据格式不对"
            throw new IllegalArgumentException("凭据格式不对：" + e.getMessage());
        }
    }

    private static String normalizeInner(Pan p, String raw, String existingRaw) throws Exception {
        String v = raw.trim();
        boolean json = v.startsWith("{");
        if ("xunlei".equals(p.id) || "guangya".equals(p.id)) {
            /*
             * 更新同一网盘的 Token 时沿用已保存的设备号 / refresh_token：
             * 迅雷会把网页登录 Token 绑定到首次使用的设备号，每次重新粘贴都随机生成新
             * deviceid 会被判定认证失败(401)，同时也会丢掉可自动续期的 refresh_token。
             * 只有用户明确提供新 deviceid 或本地尚无记录时才生成新的。
             */
            String prevDev = "";
            String prevRt = "";
            JSONObject eo = null;
            JSONObject etr = null;
            if (existingRaw != null && existingRaw.trim().startsWith("{")) {
                eo = new JSONObject(existingRaw.trim());
                prevDev = firstNonEmpty(eo, "deviceid", "deviceId");
                etr = eo.optJSONObject("token_resp");
                if (prevDev.isEmpty() && etr != null) prevDev = etr.optString("deviceid", "");
                if (etr != null) prevRt = firstNonEmpty(etr, "refresh_token", "refreshToken");
                if (prevRt.isEmpty()) prevRt = firstNonEmpty(eo, "refresh_token", "refreshToken");
            }
            if (json) {
                JSONObject o = new JSONObject(v);
                if (o.has("token_resp")) {
                    if (firstNonEmpty(o, "deviceid", "deviceId").isEmpty()) {
                        o.put("deviceid", prevDev.isEmpty() ? randomDeviceId() : prevDev);
                        return o.toString();
                    }
                    return v;
                }
                String at = firstNonEmpty(o, "access_token", "accessToken", "token");
                String rt = firstNonEmpty(o, "refresh_token", "refreshToken");
                if (at.isEmpty() && rt.isEmpty()) {
                    throw new IllegalArgumentException(
                            p.name + " 的 JSON 里没有 access_token / refresh_token，看着不像登录凭据");
                }
                JSONObject tr = new JSONObject();
                if (!at.isEmpty()) tr.put("access_token", cleanRawToken(at));
                if (!rt.isEmpty()) tr.put("refresh_token", rt);
                else if (!prevRt.isEmpty()) tr.put("refresh_token", prevRt);
                String tt = firstNonEmpty(o, "token_type", "tokenType");
                if (!tt.isEmpty()) tr.put("token_type", tt);
                // 直接从 OpenList 导出的 token JSON：保留 deviceid / captchaToken / client_id，
                // 否则迅雷文件接口会因缺少 X-Captcha-Token 返回 captcha_invalid。
                JSONObject out = new JSONObject().put("token_resp", tr);
                String dev = firstNonEmpty(o, "deviceid", "deviceId");
                out.put("deviceid", dev.isEmpty() ? (prevDev.isEmpty() ? randomDeviceId() : prevDev) : dev);
                copyXunleiExtras(o, eo, out);
                return out.toString();
            }
            // 裸 token：当成 access_token 包一层（jar 就是这么读的）
            String rawToken = cleanRawToken(v);
            if (rawToken.isEmpty()) throw new IllegalArgumentException(p.name + " 的 Token 为空");
            JSONObject tr = new JSONObject().put("access_token", rawToken);
            if (!prevRt.isEmpty()) tr.put("refresh_token", prevRt);
            JSONObject out = new JSONObject()
                    .put("token_resp", tr)
                    .put("deviceid", prevDev.isEmpty() ? randomDeviceId() : prevDev);
            copyXunleiExtras(null, eo, out);
            return out.toString();
        }
        if ("ali".equals(p.id)) {
            if (!json) {
                String rawToken = cleanRawToken(v);
                if (rawToken.isEmpty()) throw new IllegalArgumentException("阿里云盘要粘贴网页 Bearer token");
                return new JSONObject().put("accessToken", rawToken).toString();
            }
            JSONObject o = new JSONObject(v);
            JSONObject oauth = o.optJSONObject("oauth");
            JSONObject drive = o.optJSONObject("drive");
            String at = firstNonEmpty(o, "access_token", "accessToken", "refresh_token", "refreshToken");
            if (at.isEmpty() && oauth != null) {
                at = firstNonEmpty(oauth, "access_token", "accessToken", "refresh_token", "refreshToken");
            }
            if (at.isEmpty()) {
                throw new IllegalArgumentException("阿里云盘 token JSON 里缺 oauth.access_token 或 refresh_token");
            }
            // drive_id 不再强制要求：有 refresh_token 时首次访问前会自动换取，
            // 驱动也能从 user/default_drive_id 获取默认盘。
            return withOpenListAliases(o);
        }
        if ("cloud123".equals(p.id)) {
            if (!json) {
                String rawToken = cleanRawToken(v);
                if (rawToken.isEmpty()) throw new IllegalArgumentException("123 云盘需要网页 JWT 或完整 token JSON");
                return new JSONObject().put("access_token", rawToken).toString();
            }
            return withOpenListAliases(new JSONObject(v));
        }
        if ("mobile139".equals(p.id)) {
            String s = v;
            if (s.regionMatches(true, 0, "Authorization:", 0, 14)) s = s.substring(14).trim();
            if (s.isEmpty()) throw new IllegalArgumentException("中国移动云盘需要粘贴 Authorization（Basic ...）");
            return s;
        }
        if ("baidu".equals(p.id) || "pan115".equals(p.id)) {
            // OpenList APIPages 返回的完整 token JSON 里通常带 access_token / refresh_token，
            // 自定义应用时字段名是 client_uid / client_key；统一补成驱动与刷新器认识的别名。
            if (!json) return v;
            return withOpenListAliases(new JSONObject(v));
        }
        if ("quark".equals(p.id)) {
            if (!json) return v;
            JSONObject o = new JSONObject(v);
            String at = firstNonEmpty(o, "access_token", "accessToken");
            String rt = firstNonEmpty(o, "refresh_token", "refreshToken");
            if (at.isEmpty() && rt.isEmpty()) {
                throw new IllegalArgumentException("夸克网盘 Token JSON 里没有 access_token / refresh_token，看着不像登录凭据");
            }
            if (rt.isEmpty()) {
                throw new IllegalArgumentException("夸克网盘 OpenList Token 需要完整 JSON（含 refresh_token）才能自动续期，请重新从 OpenList Token 页复制");
            }
            if (!o.has("app_id")) {
                String appId = firstNonEmpty(o, "client_uid", "clientId", "appId");
                o.put("app_id", appId.isEmpty() ? core.PanAccounts.QUARK_DEFAULT_APP_ID : appId);
            }
            if (!o.has("sign_key")) {
                String signKey = firstNonEmpty(o, "client_key", "clientSecret", "signKey");
                o.put("sign_key", signKey.isEmpty() ? core.PanAccounts.QUARK_DEFAULT_SIGN_KEY : signKey);
            }
            return withOpenListAliases(o);
        }
        // UC：Cookie 串，原样写
        return v;
    }

    /** 迅雷/光鸭的附加字段：本次输入优先，输入未提供时沿用已保存凭据。 */
    private static void copyXunleiExtras(JSONObject input, JSONObject previous, JSONObject out) throws Exception {
        for (String k : new String[]{"captchaToken", "captcha_token", "CaptchaToken",
                "client_id", "clientId", "clientID", "space", "tokenType"}) {
            String val = input != null && input.has(k) ? input.optString(k, "") : "";
            if (val.isEmpty() && previous != null) val = previous.optString(k, "");
            if (!val.isEmpty()) out.put(k, input != null && input.has(k) ? input.opt(k) : val);
        }
    }

    /** 兼容 OpenList Token（APIPages）字段命名：client_uid/client_key/secret_key → client_id/client_secret。 */
    private static String withOpenListAliases(JSONObject o) throws Exception {
        if (!o.has("client_id")) {
            String cid = firstNonEmpty(o, "client_uid", "clientId", "clientID");
            if (!cid.isEmpty()) o.put("client_id", cid);
        }
        if (!o.has("client_secret")) {
            String secret = firstNonEmpty(o, "client_key", "clientSecret", "ClientSecret", "secret_key");
            if (!secret.isEmpty()) o.put("client_secret", secret);
        }
        return o.toString();
    }

    /** 网页抓包常带 Authorization: Bearer 前缀；裸 token 落盘前去掉，驱动只拼一次 Bearer。 */
    private static String cleanRawToken(String raw) {
        String s = raw == null ? "" : raw.trim();
        if (s.regionMatches(true, 0, "Authorization:", 0, 14)) s = s.substring(14).trim();
        if (s.regionMatches(true, 0, "Bearer ", 0, 7)) s = s.substring(7).trim();
        return s;
    }

    /** 迅雷/光鸭的 deviceid：jar 自己也是随便生成一个 32 位小写串。 */
    private static String randomDeviceId() {
        StringBuilder sb = new StringBuilder(32);
        java.util.Random r = new java.util.Random();
        for (int i = 0; i < 32; i++) sb.append("0123456789abcdef".charAt(r.nextInt(16)));
        return sb.toString();
    }

    private static String firstNonEmpty(JSONObject o, String... keys) {
        if (o == null) return "";
        for (String k : keys) {
            String v = o.optString(k, "").trim();
            if (!v.isEmpty()) return v;
        }
        return "";
    }

    /**
     * POST /api/pan/login {site,passport,password,smsCode?}：账号密码登录。
     *
     * <p>123 走原有的 123 开放接口；其余网盘按 OpenList 上游实现：
     * 天翼 189、移动 139、迅雷使用账号密码；139 触发风控时返回 needSms 并等待 smsCode。
     */
    public static void handleLogin(HttpExchange ex) throws Exception {
        JSONObject body = Api.readJson(ex);
        String site = body.optString("site", "cloud123");
        String passport = body.optString("passport", "").trim();
        String password = body.optString("password", "");
        String smsCode = body.optString("smsCode", "").trim();
        String creditKey = body.optString("creditKey", "").trim();
        String smsFlowId = body.optString("smsFlowId", "").trim();
        XUNLEI_SMS_FLOWS.entrySet().removeIf(en -> en.getValue().isExpired());
        Pan p = pan(site);
        if (p == null || !p.supports("password")) {
            Api.sendError(ex, 400, "该网盘不支持账号密码登录");
            return;
        }
        if (passport.isEmpty() || password.isEmpty()) {
            Api.sendError(ex, 400, "账号和密码都要填");
            return;
        }
        try {
            if ("cloud123".equals(site)) {
                JSONObject data = pan123Login(passport, password);
                if (data == null) {
                    Api.sendError(ex, 401, "123 云盘登录失败：账号或密码不对");
                    return;
                }
                saveCookie(site, data.toString());
                Api.sendJson(ex, 200, new JSONObject().put("ok", true).toString());
                return;
            }
            String raw;
            if ("cloud189".equals(site)) {
                raw = core.PanLogin.loginCloud189(passport, password);
            } else if ("mobile139".equals(site)) {
                raw = core.PanLogin.loginMobile139(passport, password, smsCode);
            } else if ("xunlei".equals(site)) {
                if (!smsFlowId.isEmpty()) {
                    core.PanLogin.XunleiSmsFlow flow = XUNLEI_SMS_FLOWS.get(smsFlowId);
                    if (flow == null || flow.isExpired()) {
                        XUNLEI_SMS_FLOWS.remove(smsFlowId);
                        throw new IOException("短信验证码已过期，请重新获取验证码");
                    }
                    String finalCredit = core.PanLogin.finishXunleiSms(flow, smsCode);
                    XUNLEI_SMS_FLOWS.remove(smsFlowId);
                    raw = core.PanLogin.loginThunder(passport, password, finalCredit);
                } else {
                    raw = core.PanLogin.loginThunder(passport, password, creditKey);
                }
            } else {
                Api.sendError(ex, 400, p.name + " 暂不支持账号密码登录");
                return;
            }
            JSONObject stored = storeCredential(site, raw);
            if (!stored.optBoolean("ok", false)) {
                Api.sendError(ex, 400, stored.optString("msg", "登录态格式不对"));
                return;
            }
            Api.sendJson(ex, 200, new JSONObject().put("ok", true).toString());
        } catch (core.PanLogin.SmsRequiredException e) {
            Api.sendJson(ex, 200, new JSONObject()
                    .put("ok", false).put("needSms", true).put("msg", e.getMessage()).toString());
        } catch (core.PanLogin.VerificationRequiredException e) {
            if ("xunlei".equals(site)) {
                // OpenList review_panel：在应用内直接走短信验证码流程，不把外部验证页
                // 和 reviewCb/creditkey 手工操作甩给用户（TV 遥控器也填不了）。
                if (!smsFlowId.isEmpty()) XUNLEI_SMS_FLOWS.remove(smsFlowId);
                try {
                    core.PanLogin.XunleiSmsFlow flow = core.PanLogin.startXunleiSms(e.review);
                    String flowId = java.util.UUID.randomUUID().toString().replace("-", "");
                    XUNLEI_SMS_FLOWS.put(flowId, flow);
                    String masked = flow.maskedMobile();
                    String msg = masked.isEmpty()
                            ? "短信验证码已发送，请填写 6 位验证码后登录"
                            : "短信验证码已发送到 " + masked + "，请填写 6 位验证码后登录";
                    Api.sendJson(ex, 200, new JSONObject()
                            .put("ok", false)
                            .put("needSms", true)
                            .put("smsFlowId", flowId)
                            .put("maskedPhone", masked)
                            .put("msg", msg)
                            .toString());
                } catch (Exception se) {
                    core.LogBuffer.warn("pan", "迅雷发送登录短信验证码失败：" + se.getMessage());
                    Api.sendError(ex, 400, se.getMessage() == null ? "发送短信验证码失败，请稍后重试" : se.getMessage());
                }
                return;
            }
            // 其它网盘保留 review_panel 手动验证兜底。
            Api.sendJson(ex, 200, new JSONObject()
                    .put("ok", false)
                    .put("needVerify", true)
                    .put("review", e.review)
                    .put("verifyPage", "https://i.xunlei.com/xlcaptcha/android.html")
                    .put("msg", "本次登录需要人机验证：请打开验证页面，用下方验证数据完成验证，再把新的 creditkey 填回重试")
                    .toString());
        } catch (Exception e) {
            core.LogBuffer.warn("pan", p.name + " 登录失败：" + e.getClass().getSimpleName()
                    + " — " + String.valueOf(e.getMessage()));
            String why = e.getMessage() == null ? "" : e.getMessage().trim();
            for (Throwable c = e; c != null; c = c.getCause()) {
                if (c instanceof java.net.UnknownHostException) {
                    why = "域名解析失败（" + loginHost(p) + " 不可达），若开了代理请确认该域名走代理";
                    break;
                }
            }
            if (why.isEmpty()) why = "登录请求失败，请检查网络";
            Api.sendError(ex, 401, why);
        }
    }

    /** POST /api/pan/sms/send {site,phone,clientId}：光鸭短信验证码发送（OpenList 同款）。 */
    public static void handleSmsSend(HttpExchange ex) throws Exception {
        JSONObject body = Api.readJson(ex);
        String site = body.optString("site", "guangya");
        Pan p = pan(site);
        if (p == null || !p.supports("sms")) {
            Api.sendError(ex, 400, "该网盘不支持短信登录");
            return;
        }
        try {
            if ("guangya".equals(site)) {
                core.PanLogin.sendGuangyaSms(body.optString("phone", ""), body.optString("clientId", ""));
            } else {
                Api.sendError(ex, 400, p.name + " 暂不支持短信登录");
                return;
            }
            Api.sendJson(ex, 200, new JSONObject().put("ok", true)
                    .put("msg", "验证码已发送").toString());
        } catch (Exception e) {
            core.LogBuffer.warn("pan", p.name + " 发送短信验证码失败：" + e.getMessage());
            Api.sendError(ex, 400, e.getMessage() == null ? "发送验证码失败" : e.getMessage());
        }
    }

    /** POST /api/pan/sms/verify {site,phone,clientId,code}：光鸭短信验证码换登录态。 */
    public static void handleSmsVerify(HttpExchange ex) throws Exception {
        JSONObject body = Api.readJson(ex);
        String site = body.optString("site", "guangya");
        Pan p = pan(site);
        if (p == null || !p.supports("sms")) {
            Api.sendError(ex, 400, "该网盘不支持短信登录");
            return;
        }
        try {
            String raw = core.PanLogin.verifyGuangyaSms(body.optString("phone", ""),
                    body.optString("clientId", ""), body.optString("code", ""));
            JSONObject stored = storeCredential(site, raw);
            if (!stored.optBoolean("ok", false)) {
                Api.sendError(ex, 400, stored.optString("msg", "登录态格式不对"));
                return;
            }
            Api.sendJson(ex, 200, new JSONObject().put("ok", true).toString());
        } catch (Exception e) {
            core.LogBuffer.warn("pan", p.name + " 短信登录失败：" + e.getMessage());
            Api.sendError(ex, 401, e.getMessage() == null ? "短信验证失败" : e.getMessage());
        }
    }

    /**
     * 播放前注入。调用点：{@code ApiServer.callRaw} 的 {@code case "play"}。
     *
     * <p>幂等：同一进程内同一份凭据只写一次文件/清一次 SP。jar 读到文件后
     * 可能把文件清空并把值搬进 SharedPreferences，进程重启后 SP 丢失，这里会
     * 依据持久化文件再写一遍。
     */
    public static void ensureInjected() {
        try {
            JSONObject root = load();
            StringBuilder sig = new StringBuilder();
            for (Pan p : PANS) {
                JSONObject one = root.optJSONObject(p.id);
                String v = one == null ? "" : one.optString("cookie", "");
                if (v.isEmpty()) continue;
                sig.append(p.id).append(':').append(v.hashCode()).append(':').append(v.length()).append(';');
            }
            String s = sig.toString();
            if (s.isEmpty() || s.equals(INJECTED_SIG)) return;
            synchronized (INJECT_LOCK) {
                if (s.equals(INJECTED_SIG)) return;
                for (Pan p : PANS) {
                    JSONObject one = root.optJSONObject(p.id);
                    String v = one == null ? "" : one.optString("cookie", "");
                    if (v.isEmpty()) continue;
                    writeJar(p, v);
                    clearPreferences(p);
                    core.LogBuffer.info("pan", "已注入 " + p.name + " 凭据（" + v.length() + " 字节）");
                }
                INJECTED_SIG = s;
            }
        } catch (Throwable t) {
            core.LogBuffer.warn("pan", "凭据注入失败：" + t.getClass().getSimpleName());
        }
    }

    // ---------------------------------------------------------------- 夸克 / UC 协议

    private static final String UA_PC = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
            + "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";
    private static final String UA_QUARK = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
            + "AppleWebKit/537.36 (KHTML, like Gecko) quark-cloud-drive/3.24.0 "
            + "Chrome/112.0.5615.165 Electron/24.1.3.8 Safari/537.36 "
            + "Channel/pckk_information_ch";
    /**
     * 夸克 PC 扫码登录参数（与官方 PC 客户端 / OpenList 系工具对齐）：
     * client_id=532 的老参数 2027 年已失效，上游对旧 token 的轮询直接返回
     * status=50004002（Token Not Found），表现为扫码确认后永远无反应。
     */
    private static final String QUARK_QR_CLIENT_ID = "386";
    private static final String QUARK_QR_SCH = "pckk@information_ch";
    private static final String QUARK_QR_SVE = "3.24.0";

    private static String enc(String s) {
        try {
            return java.net.URLEncoder.encode(s == null ? "" : s, "UTF-8");
        } catch (Exception e) {
            return s == null ? "" : s;
        }
    }

    /** 扫码上游明确异常时的统一返回：带原因交给前端展示，不能静默当成 pending 一直等。 */
    private static JSONObject qrError(String msg) throws Exception {
        return new JSONObject().put("state", "error").put("msg", msg);
    }

    /** 夸克扫码接口公共参数；request_id 每次请求新生成，ut 在同一次扫码会话内保持不变。 */
    private static String quarkQrQuery(String token, String ut) {
        String q = "pr=ucpro&fr=pc&sys=darwin&client_id=" + QUARK_QR_CLIENT_ID
                + "&v=1.2&request_id=" + java.util.UUID.randomUUID()
                + "&uc_param_str=utprfr&ut=" + enc(ut);
        if (token != null && !token.isEmpty()) q += "&token=" + enc(token);
        return q;
    }

    private static JSONObject quarkCreate() throws Exception {
        String ut = java.util.UUID.randomUUID().toString().replace("-", "");
        okhttp3.Request req = new okhttp3.Request.Builder()
                .url("https://uop.quark.cn/cas/ajax/getTokenForQrcodeLogin?" + quarkQrQuery("", ut))
                .header("User-Agent", UA_QUARK)
                .header("Accept", "application/json, text/plain, */*")
                .header("Content-Type", "application/x-www-form-urlencoded")
                .build();
        String body = exec(req);
        JSONObject j = new JSONObject(body);
        JSONObject members = j.optJSONObject("data") == null ? null
                : j.optJSONObject("data").optJSONObject("members");
        String token = members == null ? "" : members.optString("token", "");
        if (token.isEmpty()) throw new IllegalStateException("token empty");
        String url = "https://su.quark.cn/4_eMHBJ?token=" + enc(token)
                + "&client_id=" + QUARK_QR_CLIENT_ID
                + "&sch=" + enc(QUARK_QR_SCH) + "&sve=" + enc(QUARK_QR_SVE)
                + "&ssb=weblogin&uc_param_str=&uc_biz_str="
                + "S%3Acustom%7COPT%3ASAREA%400%7COPT%3AIMMERSIVE%401%7COPT%3ABACK_BTN_STYLE%400";
        return new JSONObject()
                .put("qr", url)
                .put("tip", "请使用夸克 APP 扫码登录")
                .put("expiresIn", 240)
                .put("state", new JSONObject().put("providerToken", token).put("ut", ut));
    }

    private static JSONObject quarkPoll(String token, String ut) throws Exception {
        okhttp3.Request req = new okhttp3.Request.Builder()
                .url("https://uop.quark.cn/cas/ajax/getServiceTicketByQrcodeToken?"
                        + quarkQrQuery(token, ut))
                .header("User-Agent", UA_QUARK)
                .header("Accept", "application/json, text/plain, */*")
                .header("Content-Type", "application/x-www-form-urlencoded")
                .build();
        String body = exec(req);
        JSONObject j = new JSONObject(body);
        JSONObject st = classifyQuarkTicket(j);
        if (!"ok".equals(st.optString("state", ""))) return st;
        String ticket = st.optString("ticket", "");

        okhttp3.Request info = new okhttp3.Request.Builder()
                .url("https://pan.quark.cn/desktop/account/login?st=" + enc(ticket)
                        + "&fr=pc&pr=ucpro&sys=darwin")
                .header("User-Agent", UA_QUARK)
                .header("Accept", "application/json, text/plain, */*")
                .header("Origin", "https://pan.quark.cn")
                .header("Referer", "https://pan.quark.cn/")
                .build();
        okhttp3.Response resp = CLIENT.newCall(info).execute();
        try {
            String cookie = pickCookies(resp, "__pus", "__puus");
            if (cookie.isEmpty()) {
                core.LogBuffer.warn("pan", "夸克登录换票未拿到 Cookie HTTP " + resp.code());
                return qrError("夸克登录未返回 Cookie，请重新扫码");
            }
            return new JSONObject().put("state", "success").put("cookie", cookie);
        } finally {
            resp.close();
        }
    }

    /** 解析夸克 ticket 轮询响应；状态码未知或票据缺失时明确报错。 */
    static JSONObject classifyQuarkTicket(JSONObject j) throws Exception {
        int status = j.optInt("status", 0);
        if (status == 50004001) return new JSONObject().put("state", "pending");
        if (status == 50004002) {
            return new JSONObject().put("state", "expired").put("msg", "二维码已过期，请重新获取");
        }
        if (status != 2000000) {
            core.LogBuffer.warn("pan", "夸克扫码轮询未知状态 status=" + status
                    + " message=" + j.optString("message", ""));
            return qrError("夸克扫码服务异常，请重新获取二维码");
        }
        JSONObject members = j.optJSONObject("data") == null ? null
                : j.optJSONObject("data").optJSONObject("members");
        String ticket = members == null ? "" : members.optString("service_ticket", "");
        if (ticket.isEmpty()) {
            core.LogBuffer.warn("pan", "夸克扫码成功但未返回 service_ticket");
            return qrError("夸克登录未返回票据，请重新扫码");
        }
        return new JSONObject().put("state", "ok").put("ticket", ticket);
    }

    /**
     * 从响应头里只挑需要的 Cookie，按 name=value 拼成 Cookie 头。
     * 夸克登录会同时下发 __pus 和 __puus：列表接口只认 __pus，但 CDN 依赖 __puus；
     * UC 同理需要 __puus，不能只留第一条。
     */
    private static String pickCookies(okhttp3.Response resp, String... names) {
        StringBuilder out = new StringBuilder();
        for (String c : resp.headers("set-cookie")) {
            String kv = c.split(";")[0].trim();
            int eq = kv.indexOf('=');
            if (eq <= 0) continue;
            String name = kv.substring(0, eq);
            boolean wanted = false;
            for (String n : names) {
                if (n.equals(name)) {
                    wanted = true;
                    break;
                }
            }
            if (!wanted) continue;
            if (out.indexOf(name + "=") >= 0) continue;
            if (out.length() > 0) out.append("; ");
            out.append(kv);
        }
        return out.toString();
    }

    private static JSONObject ucCreate() throws Exception {
        okhttp3.Request req = new okhttp3.Request.Builder()
                .url("https://api.open.uc.cn/cas/ajax/getTokenForQrcodeLogin?client_id=381&v=1.2")
                .header("User-Agent", UA_PC)
                .header("Referer", "https://drive.uc.cn/")
                .header("Accept", "application/json, text/plain, */*")
                .build();
        JSONObject j = new JSONObject(exec(req));
        JSONObject data = j.optJSONObject("data");
        JSONObject members = data == null ? null : data.optJSONObject("members");
        String token = members == null ? "" : members.optString("token", "");
        if (token.isEmpty()) throw new IllegalStateException("UC token empty");
        String url = "https://su.uc.cn/1_n0ZCv?uc_param_str="
                + "dsdnfrpfbivesscpgimibtbmnijblauputogpintnwktprchmt"
                + "&token=" + enc(token)
                + "&client_id=381"
                + "&uc_biz_str=S%3Acustom%7CC%3Atitlebar_fix";
        return new JSONObject()
                .put("qr", url)
                .put("tip", "请使用 UC APP 扫码登录")
                .put("expiresIn", 240)
                .put("state", new JSONObject().put("providerToken", token));
    }

    private static JSONObject ucPoll(String token) throws Exception {
        okhttp3.Request req = new okhttp3.Request.Builder()
                .url("https://api.open.uc.cn/cas/ajax/getServiceTicketByQrcodeToken?client_id=381&v=1.2&token="
                        + enc(token))
                .header("User-Agent", UA_PC)
                .header("Referer", "https://drive.uc.cn/")
                .header("Accept", "application/json, text/plain, */*")
                .build();
        JSONObject j = new JSONObject(exec(req));
        JSONObject st = classifyUcTicket(j);
        if (!"ok".equals(st.optString("state", ""))) return st;
        String ticket = st.optString("ticket", "");

        okhttp3.Request info = new okhttp3.Request.Builder()
                .url("https://drive.uc.cn/account/info?st=" + enc(ticket))
                .header("User-Agent", UA_PC)
                .header("Accept", "application/json, text/plain, */*")
                .header("Referer", "https://drive.uc.cn/")
                .build();
        okhttp3.Response resp = CLIENT.newCall(info).execute();
        try {
            String cookie = pickCookies(resp, "__puus", "__pus");
            if (cookie.isEmpty()) {
                core.LogBuffer.warn("pan", "UC 登录换票未拿到 Cookie HTTP " + resp.code());
                return qrError("UC 登录未返回 Cookie，请重新扫码");
            }
            return new JSONObject().put("state", "success").put("cookie", cookie);
        } finally {
            resp.close();
        }
    }

    /** 解析 UC ticket 轮询响应；未知状态或票据缺失明确报错，避免静默等待到过期。 */
    static JSONObject classifyUcTicket(JSONObject j) throws Exception {
        int status = j.optInt("status", 0);
        if (status == 50004001) return new JSONObject().put("state", "pending");
        if (status == 50004002) {
            return new JSONObject().put("state", "expired").put("msg", "二维码已过期，请重新获取");
        }
        if (status != 2000000) {
            core.LogBuffer.warn("pan", "UC 扫码轮询未知状态 status=" + status
                    + " message=" + j.optString("message", ""));
            return qrError("UC 扫码服务异常，请重新获取二维码");
        }
        JSONObject members = j.optJSONObject("data") == null ? null
                : j.optJSONObject("data").optJSONObject("members");
        String ticket = members == null ? "" : members.optString("service_ticket", "");
        if (ticket.isEmpty()) {
            core.LogBuffer.warn("pan", "UC 扫码成功但未返回 service_ticket");
            return qrError("UC 登录未返回票据，请重新扫码");
        }
        return new JSONObject().put("state", "ok").put("ticket", ticket);
    }

    // ---------------------------------------------------------------- 123 云盘协议

    private static okhttp3.Request pan123QrRequest(String url) {
        return new okhttp3.Request.Builder()
                .url(url)
                .header("platform", "web")
                .header("Referer", "https://user.123pan.cn/")
                .header("Origin", "https://user.123pan.cn")
                .header("User-Agent", UA_PC)
                .header("Accept", "application/json, text/plain, */*")
                .build();
    }

    private static JSONObject cloud123Create() throws Exception {
        JSONObject j = new JSONObject(exec(pan123QrRequest(
                "https://login.123pan.com/api/user/qr-code/generate")));
        JSONObject d = j.optJSONObject("data");
        String uniID = d == null ? "" : d.optString("uniID", "");
        String base = d == null ? "" : d.optString("url", "");
        if (uniID.isEmpty() || base.isEmpty()) throw new IllegalStateException("123 二维码为空");
        String qr = base + (base.contains("?") ? "&" : "?")
                + "env=production&uniID=" + enc(uniID) + "&source=123pan&type=login";
        return new JSONObject()
                .put("qr", qr)
                .put("tip", "请使用 123 云盘 APP 或微信扫码登录")
                .put("expiresIn", 240)
                .put("state", new JSONObject().put("uniID", uniID));
    }

    private static String pan123WechatToken(String uniID) throws Exception {
        JSONObject body = new JSONObject().put("uniID", uniID);
        okhttp3.Request wxReq = new okhttp3.Request.Builder()
                .url("https://login.123pan.com/api/user/qr-code/wx_code")
                .header("platform", "web")
                .header("Referer", "https://user.123pan.cn/")
                .header("Origin", "https://user.123pan.cn")
                .header("User-Agent", UA_PC)
                .post(okhttp3.RequestBody.create(
                        okhttp3.MediaType.parse("application/json; charset=utf-8"), body.toString()))
                .build();
        JSONObject wx = new JSONObject(exec(wxReq));
        JSONObject wd = wx.optJSONObject("data");
        String wxCode = wd == null ? "" : wd.optString("wxCode", "");
        if (wxCode.isEmpty()) {
            core.LogBuffer.warn("pan", "123 微信扫码换取 wxCode 为空 code=" + wx.optInt("code", 0)
                    + " message=" + wx.optString("message", ""));
            return "";
        }
        JSONObject sign = new JSONObject()
                .put("from", "web")
                .put("wechat_code", wxCode)
                .put("type", 4)
                .put("remember", true);
        okhttp3.Request signReq = new okhttp3.Request.Builder()
                .url("https://login.123pan.com/api/user/sign_in")
                .header("platform", "web")
                .header("Referer", "https://user.123pan.cn/")
                .header("Origin", "https://user.123pan.cn")
                .header("User-Agent", UA_PC)
                .post(okhttp3.RequestBody.create(
                        okhttp3.MediaType.parse("application/json; charset=utf-8"), sign.toString()))
                .build();
        JSONObject sj = new JSONObject(exec(signReq));
        if (!"success".equals(sj.optString("message", ""))) {
            core.LogBuffer.warn("pan", "123 微信扫码 sign_in 失败 code=" + sj.optInt("code", 0)
                    + " message=" + sj.optString("message", ""));
            return "";
        }
        JSONObject sd = sj.optJSONObject("data");
        return sd == null ? "" : sd.optString("token", "");
    }

    private static JSONObject pan123Credential(String token, String fallbackName) throws Exception {
        JSONObject out = new JSONObject();
        try {
            okhttp3.Request info = new okhttp3.Request.Builder()
                    .url("https://open-api.123pan.com/api/v1/user/info")
                    .header("Authorization", "Bearer " + token)
                    .header("platform", "android")
                    .header("app-version", "3")
                    .header("User-Agent", "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) openlist-client")
                    .build();
            JSONObject u = new JSONObject(exec(info));
            if ("ok".equals(u.optString("message", "")) && u.optJSONObject("data") != null) {
                out = u.optJSONObject("data");
            }
        } catch (Exception ignored) {
            // 用户信息拿不到不影响播放：AccessToken 才是关键
        }
        out.put("AccessToken", token);
        if (out.optString("userName", "").isEmpty()) out.put("userName", fallbackName);
        return out;
    }

    private static JSONObject cloud123Poll(JSONObject state) throws Exception {
        String uniID = state.optString("uniID", "");
        if (uniID.isEmpty()) return new JSONObject().put("state", "expired");
        JSONObject j = new JSONObject(exec(pan123QrRequest(
                "https://login.123pan.com/api/user/qr-code/result?uniID=" + enc(uniID)
                        + "&remember=true&gray=true")));
        JSONObject st = classify123Poll(j);
        String scanState = st.optString("state", "pending");
        if (!"ok".equals(scanState)) return st;

        String token = st.optString("token", "");
        int platform = st.optInt("platform", 0);
        if (token.isEmpty() && platform == 4) {
            token = pan123WechatToken(uniID);
        }
        if (token.isEmpty()) {
            core.LogBuffer.warn("pan", "123 扫码确认但未返回 Token platform=" + platform);
            return qrError("123 云盘登录未返回 Token，请重新扫码");
        }
        JSONObject cred = pan123Credential(token, "扫码登录");
        return new JSONObject().put("state", "success").put("cookie", cred.toString());
    }

    /** 解析 123 扫码结果；未知 code / loginStatus 明确报错，不再静默 pending。 */
    static JSONObject classify123Poll(JSONObject j) throws Exception {
        int code = j.optInt("code", 0);
        JSONObject d = j.optJSONObject("data");
        if (code == 0) {
            if (d == null) {
                core.LogBuffer.warn("pan", "123 扫码轮询 data 为空 message=" + j.optString("message", ""));
                return qrError("123 云盘扫码服务异常，请重新获取二维码");
            }
            // 123 的 code 约定：0 + loginStatus 0/1/2/3/4；200 + data 也表示已允许
            int loginStatus = d.optInt("loginStatus", -1);
            if (loginStatus == 0) return new JSONObject().put("state", "pending");
            if (loginStatus == 1) return new JSONObject().put("state", "scanned");
            if (loginStatus == 2) {
                return new JSONObject().put("state", "canceled").put("msg", "已拒绝登录，请重新扫码");
            }
            if (loginStatus == 4) {
                return new JSONObject().put("state", "expired").put("msg", "二维码已过期，请重新获取");
            }
            if (loginStatus != 3) {
                core.LogBuffer.warn("pan", "123 扫码轮询未知 loginStatus=" + loginStatus);
                return qrError("123 云盘扫码服务异常，请重新获取二维码");
            }
        } else if (code != 200) {
            core.LogBuffer.warn("pan", "123 扫码轮询异常 code=" + code
                    + " message=" + j.optString("message", ""));
            return qrError("123 云盘扫码服务异常，请重新获取二维码");
        } else if (d == null) {
            core.LogBuffer.warn("pan", "123 扫码轮询 code=200 但 data 为空");
            return qrError("123 云盘扫码服务异常，请重新获取二维码");
        }

        String token = d.optString("token", "");
        int platform = d.optInt("scanPlatform", d.optInt("login_type", 0));
        return new JSONObject().put("state", "ok").put("token", token).put("platform", platform);
    }

    /** 123 云盘手机号 + 密码换 Token；返回写进 {@code .cloud123.txt} 的那份 JSON。 */
    private static JSONObject pan123Login(String passport, String password) throws Exception {
        JSONObject req = new JSONObject()
                .put("passport", passport)
                .put("password", password)
                .put("remember", true);
        String body = exec(post("https://login.123pan.com/api/user/sign_in", req));
        JSONObject j = new JSONObject(body);
        if (!"success".equals(j.optString("message", ""))) return null;
        JSONObject d = j.optJSONObject("data");
        if (d == null) return null;
        String token = d.optString("token", "");
        if (token.isEmpty()) return null;

        JSONObject out = new JSONObject();
        try {
            okhttp3.Request info = new okhttp3.Request.Builder()
                    .url("https://open-api.123pan.com/api/v1/user/info")
                    .header("Authorization", "Bearer " + token)
                    .header("platform", "android")
                    .header("app-version", "3")
                    .header("User-Agent", "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) openlist-client")
                    .build();
            JSONObject u = new JSONObject(exec(info));
            if ("ok".equals(u.optString("message", "")) && u.optJSONObject("data") != null) {
                out = u.optJSONObject("data");
            }
        } catch (Exception ignored) {
            // 用户信息拿不到不影响播放：token 是关键，后面几项 jar 只是展示用
        }
        out.put("AccessToken", token);
        out.put("userName", passport);
        out.put("passWord", password);
        out.put("expire", d.optString("expire", ""));
        out.put("refresh_token_expire_time", d.optLong("refresh_token_expire_time", 0L));
        return out;
    }

    private static okhttp3.Request post(String url, JSONObject json) {
        return new okhttp3.Request.Builder()
                .url(url)
                .post(okhttp3.RequestBody.create(
                        okhttp3.MediaType.parse("application/json; charset=utf-8"), json.toString()))
                .build();
    }

    private static String exec(okhttp3.Request req) throws Exception {
        okhttp3.Response resp = CLIENT.newCall(req).execute();
        try {
            return resp.body() == null ? "" : resp.body().string();
        } finally {
            resp.close();
        }
    }

    // ---------------------------------------------------------------- 115 协议

    private static String jstr(JSONObject o, String key) {
        if (o == null) return "";
        Object v = o.opt(key);
        return v == null || v == JSONObject.NULL ? "" : String.valueOf(v);
    }

    private static JSONObject pan115Create(String shell) throws Exception {
        // 115 的 web/android/ios 登录会挤掉同端已有会话；TV 壳用 tv，其余端用
        // 微信小程序端（115 生活_微信小程序），都不影响用户手机端。
        String app = "tv".equals(shell) ? "tv" : "wechatmini";
        okhttp3.Request req = new okhttp3.Request.Builder()
                .url("https://qrcodeapi.115.com/api/1.0/" + app + "/1.0/token/")
                .header("User-Agent", UA_PC)
                .header("Referer", "https://115.com/")
                .header("Accept", "application/json, text/plain, */*")
                .build();
        JSONObject j = new JSONObject(exec(req));
        JSONObject d = j.optJSONObject("data");
        String uid = jstr(d, "uid");
        String time = jstr(d, "time");
        String sign = jstr(d, "sign");
        String qrcode = jstr(d, "qrcode");
        if (uid.isEmpty() || sign.isEmpty()) {
            throw new IllegalStateException("115 二维码为空：" + j.optString("message", ""));
        }
        if (qrcode.isEmpty()) qrcode = "https://115.com/scan/dg-" + uid;
        return new JSONObject()
                .put("qr", qrcode)
                .put("tip", "请使用 115 APP 扫码登录")
                .put("expiresIn", 240)
                .put("state", new JSONObject()
                        .put("uid", uid)
                        .put("time", time)
                        .put("sign", sign)
                        .put("app", app));
    }

    private static JSONObject pan115Poll(JSONObject state) throws Exception {
        String uid = state.optString("uid", "");
        String time = state.optString("time", "");
        String sign = state.optString("sign", "");
        String app = state.optString("app", "wechatmini");
        if (uid.isEmpty() || sign.isEmpty()) return new JSONObject().put("state", "expired");

        String statusUrl = "https://qrcodeapi.115.com/get/status/?uid=" + enc(uid)
                + "&time=" + enc(time) + "&sign=" + enc(sign);
        okhttp3.Request statusReq = new okhttp3.Request.Builder()
                .url(statusUrl)
                .header("User-Agent", UA_PC)
                .header("Referer", "https://115.com/")
                .header("Accept", "application/json, text/plain, */*")
                .build();
        // 该接口是长轮询：未扫码时服务端约 30s 后才返回，必须用 LONG_CLIENT
        JSONObject j = new JSONObject(execLong(statusReq));
        JSONObject st = classify115Status(j);
        String scanState = st.optString("state", "pending");
        if (!"ok".equals(scanState)) return st;

        okhttp3.Request loginReq = new okhttp3.Request.Builder()
                .url("https://qrcodeapi.115.com/app/1.0/" + enc(app) + "/1.0/login/qrcode/")
                .header("User-Agent", UA_PC)
                .header("Referer", "https://115.com/")
                .header("Accept", "application/json, text/plain, */*")
                .post(new okhttp3.FormBody.Builder().add("account", uid).build())
                .build();
        JSONObject lj = new JSONObject(exec(loginReq));
        JSONObject ld = lj.optJSONObject("data");
        JSONObject cookieObj = ld == null ? null : ld.optJSONObject("cookie");
        if (cookieObj == null) {
            core.LogBuffer.warn("pan", "115 登录未返回 Cookie state=" + lj.optInt("state", 0)
                    + " code=" + lj.optInt("code", 0) + " message=" + lj.optString("message", ""));
            return qrError("115 登录未返回 Cookie，请重新扫码");
        }
        StringBuilder ck = new StringBuilder();
        java.util.Iterator<String> it = cookieObj.keys();
        while (it.hasNext()) {
            String k = it.next();
            String v = cookieObj.optString(k, "");
            if (k.isEmpty() || v.isEmpty()) continue;
            if (ck.length() > 0) ck.append("; ");
            ck.append(k).append('=').append(v);
        }
        if (ck.length() == 0) {
            core.LogBuffer.warn("pan", "115 登录返回的 Cookie 为空");
            return qrError("115 登录未返回 Cookie，请重新扫码");
        }
        return new JSONObject().put("state", "success").put("cookie", ck.toString());
    }

    /** 解析 115 扫码状态；未知状态或异常响应明确报错，不静默 pending。 */
    static JSONObject classify115Status(JSONObject j) throws Exception {
        JSONObject d = j.optJSONObject("data");
        if (d == null || !d.has("status")) {
            // 实测等待扫码时返回 {"state":1,"code":0,"data":{}}，data.status 缺省表示仍待扫；
            // 但若顶层 state/code 本身异常，要报错而不是一直等。
            if (j.optInt("state", 0) == 1 && j.optInt("code", 0) == 0) {
                return new JSONObject().put("state", "pending");
            }
            core.LogBuffer.warn("pan", "115 扫码状态响应异常 state=" + j.optInt("state", 0)
                    + " code=" + j.optInt("code", 0) + " message=" + j.optString("message", ""));
            return qrError("115 扫码服务异常，请重新获取二维码");
        }
        int status = d.optInt("status", 0);
        if (status == 0) return new JSONObject().put("state", "pending");
        if (status == 1) return new JSONObject().put("state", "scanned");
        if (status == -1) {
            return new JSONObject().put("state", "expired").put("msg", "二维码已过期，请重新获取");
        }
        if (status == -2) {
            return new JSONObject().put("state", "canceled").put("msg", "已取消登录，请重新扫码");
        }
        if (status != 2) {
            core.LogBuffer.warn("pan", "115 扫码轮询未知状态 status=" + status
                    + " message=" + j.optString("message", ""));
            return qrError("115 扫码服务异常，请重新获取二维码");
        }
        return new JSONObject().put("state", "ok");
    }

    // ---------------------------------------------------------------- 百度协议

    private static final String UA_BAIDU = "Mozilla/5.0 (Windows NT 10.0; WOW64) "
            + "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

    private static String mergeCookies(String current, java.util.List<String> setCookies) {
        java.util.LinkedHashMap<String, String> map = new java.util.LinkedHashMap<>();
        if (current != null && !current.trim().isEmpty()) {
            for (String part : current.split(";")) {
                String kv = part.trim();
                int eq = kv.indexOf('=');
                if (eq <= 0) continue;
                map.put(kv.substring(0, eq), kv);
            }
        }
        if (setCookies != null) {
            for (String c : setCookies) {
                String kv = c.split(";")[0].trim();
                int eq = kv.indexOf('=');
                if (eq <= 0) continue;
                map.put(kv.substring(0, eq), kv);
            }
        }
        StringBuilder out = new StringBuilder();
        for (String kv : map.values()) {
            if (out.length() > 0) out.append("; ");
            out.append(kv);
        }
        return out.toString();
    }

    private static JSONObject parseJsonLoose(String body) throws Exception {
        String t = body == null ? "" : body.trim();
        int a = t.indexOf('{');
        int b = t.lastIndexOf('}');
        if (a < 0 || b < a) throw new IllegalStateException("响应不是 JSON");
        return new JSONObject(t.substring(a, b + 1));
    }

    private static JSONObject baiduChannel(JSONObject j) {
        Object cv = j.opt("channel_v");
        if (cv instanceof JSONObject) return (JSONObject) cv;
        if (!(cv instanceof String)) return null;
        String s = ((String) cv).trim();
        try {
            return new JSONObject(s);
        } catch (Exception ignored) {
        }
        try {
            return new JSONObject(s.replace("\\\"", "\""));
        } catch (Exception ignored) {
            return null;
        }
    }

    private static okhttp3.Request baiduRequest(String url, String cookies, boolean longPoll) {
        return new okhttp3.Request.Builder()
                .url(url)
                .header("User-Agent", UA_BAIDU)
                .header("Referer", "https://www.baidu.com/")
                .header("Accept", "application/json, text/plain, */*")
                .header("Cookie", cookies == null ? "" : cookies)
                .build();
    }

    private static JSONObject baiduCreate() throws Exception {
        String cookies = "";
        okhttp3.Response home = CLIENT.newCall(new okhttp3.Request.Builder()
                .url("https://www.baidu.com/")
                .header("User-Agent", UA_BAIDU)
                .build()).execute();
        try {
            cookies = mergeCookies(cookies, home.headers("set-cookie"));
        } finally {
            home.close();
        }
        String gid = java.util.UUID.randomUUID().toString().toUpperCase();
        long now = System.currentTimeMillis();
        String qrApi = "https://passport.baidu.com/v2/api/getqrcode?lp=pc&qrloginfrom=pc&gid="
                + enc(gid) + "&apiver=v3&tt=" + now + "&tpl=mn&_=" + now;
        okhttp3.Response qrResp = CLIENT.newCall(baiduRequest(qrApi, cookies, false)).execute();
        String body;
        try {
            cookies = mergeCookies(cookies, qrResp.headers("set-cookie"));
            body = qrResp.body() == null ? "" : qrResp.body().string();
        } finally {
            qrResp.close();
        }
        JSONObject j = new JSONObject(body);
        String sign = j.optString("sign", "");
        String imgUrl = j.optString("imgurl", "");
        if (sign.isEmpty() || imgUrl.isEmpty()) {
            throw new IllegalStateException("百度二维码为空：" + body);
        }
        if (imgUrl.startsWith("//")) imgUrl = "https:" + imgUrl;
        else if (!imgUrl.startsWith("http")) imgUrl = "https://" + imgUrl;
        okhttp3.Response imgResp = CLIENT.newCall(new okhttp3.Request.Builder()
                .url(imgUrl)
                .header("User-Agent", UA_BAIDU)
                .header("Referer", "https://www.baidu.com/")
                .header("Cookie", cookies)
                .build()).execute();
        byte[] bytes;
        try {
            bytes = imgResp.body() == null ? new byte[0] : imgResp.body().bytes();
        } finally {
            imgResp.close();
        }
        if (bytes.length == 0) throw new IllegalStateException("百度二维码图片为空");
        String mime = bytes.length > 0 && (bytes[0] & 0xFF) == 0x89 ? "image/png" : "image/jpeg";
        String dataUrl = "data:" + mime + ";base64,"
                + java.util.Base64.getEncoder().encodeToString(bytes);
        return new JSONObject()
                .put("qr", dataUrl)
                .put("qrType", "image")
                .put("tip", "请使用百度 APP 扫码登录")
                .put("expiresIn", 240)
                .put("state", new JSONObject()
                        .put("sign", sign)
                        .put("gid", gid)
                        .put("cookies", cookies));
    }

    private static JSONObject baiduPoll(JSONObject state) throws Exception {
        String sign = state.optString("sign", "");
        String gid = state.optString("gid", "");
        String cookies = state.optString("cookies", "");
        if (sign.isEmpty()) return new JSONObject().put("state", "expired");
        long now = System.currentTimeMillis();
        // 百度 channel/unicast 是长轮询（约 30s），未扫码时返回 {"errno":1}
        String checkUrl = "https://passport.baidu.com/channel/unicast?channel_id=" + enc(sign)
                + "&tpl=mn&gid=" + enc(gid)
                + "&callback=tangram_guid_" + now
                + "&apiver=v3&tt=" + now + "&_=" + (now + 2);
        JSONObject j = parseJsonLoose(execLong(baiduRequest(checkUrl, cookies, true)));
        JSONObject st = classifyBaiduUnicast(j);
        String scanState = st.optString("state", "pending");
        if (!"ok".equals(scanState)) return st;
        String bduss = st.optString("bduss", "");

        long sec = now / 1000;
        String loginUrl = "https://passport.baidu.com/v3/login/main/qrbdusslogin?bduss=" + enc(bduss)
                + "&v=" + now
                + "&u=" + enc("https://www.baidu.com/")
                + "&loginVersion=v4&qrcode=1&tpl=mn&apiver=v3&tt=" + now
                + "&traceid=&time=" + sec + "&alg=v3";
        okhttp3.Response lr = CLIENT.newCall(baiduRequest(loginUrl, cookies, false)).execute();
        try {
            String merged = mergeCookies(cookies, lr.headers("set-cookie"));
            if (!merged.contains("BDUSS=")) {
                merged = merged.isEmpty() ? "BDUSS=" + bduss : merged + "; BDUSS=" + bduss;
            }
            state.put("cookies", merged);
            return new JSONObject().put("state", "success").put("cookie", merged);
        } finally {
            lr.close();
        }
    }

    /** 解析百度 channel/unicast 长轮询结果；未知 errno/status 明确报错。 */
    static JSONObject classifyBaiduUnicast(JSONObject j) throws Exception {
        int errno = j.optInt("errno", 1);
        if (errno == 1) return new JSONObject().put("state", "pending");
        if (errno != 0) {
            core.LogBuffer.warn("pan", "百度扫码 unicast 异常 errno=" + errno
                    + " error=" + j.optString("error", ""));
            return qrError("百度网盘扫码服务异常，请重新获取二维码");
        }
        JSONObject channel = baiduChannel(j);
        if (channel == null) {
            core.LogBuffer.warn("pan", "百度扫码 unicast 缺少 channel_v");
            return qrError("百度网盘扫码服务异常，请重新获取二维码");
        }
        int status = channel.optInt("status", -1);
        if (status == 1) return new JSONObject().put("state", "scanned");
        if (status != 0) {
            core.LogBuffer.warn("pan", "百度扫码 channel 未知状态 status=" + status);
            return qrError("百度网盘扫码服务异常，请重新获取二维码");
        }
        String bduss = channel.optString("v", "");
        if (bduss.isEmpty()) {
            core.LogBuffer.warn("pan", "百度扫码确认但 channel 缺少 v");
            return qrError("百度网盘登录未返回票据，请重新扫码");
        }
        return new JSONObject().put("state", "ok").put("bduss", bduss);
    }

    private static String execLong(okhttp3.Request req) throws Exception {
        okhttp3.Response resp = LONG_CLIENT.newCall(req).execute();
        try {
            return resp.body() == null ? "" : resp.body().string();
        } finally {
            resp.close();
        }
    }

    // ---------------------------------------------------------------- 存储与注入

    private static JSONObject load() {
        return core.PanVault.read();
    }

    private static boolean save(JSONObject root) {
        boolean ok = core.PanVault.write(root);
        if (!ok) core.LogBuffer.warn("pan", "保存凭据失败：加密写入未成功");
        return ok;
    }

    private static void saveCookie(String site, String cookie) {
        try {
            JSONObject root = load();
            root.put(site, new JSONObject()
                    .put("cookie", cookie)
                    .put("at", System.currentTimeMillis()));
            save(root);
            core.PanAccounts.clearInvalid(site);
            /*
             * 只在真正调用旧 jar 播放链路（ensureInjected）时才写兼容明文副本；
             * 登录/改密/刷新后先删掉该盘的旧副本，避免明文凭据长期驻留。
             */
            Pan p = pan(site);
            if (p != null) deleteLegacyFiles(p);
            INJECTED_SIG = "";
            core.LogBuffer.info("pan", "已保存 " + (p == null ? site : p.name) + " 凭据");
        } catch (Exception e) {
            core.LogBuffer.warn("pan", "保存凭据失败：" + e.getClass().getSimpleName());
        }
    }

    /** 启动时清掉「已有加密凭据对应盘」的旧 jar 明文副本；下次旧链路播放会按需重注入。 */
    public static void cleanupLegacyCopies() {
        try {
            JSONObject root = load();
            for (Pan p : PANS) {
                JSONObject one = root.optJSONObject(p.id);
                if (one == null || one.optString("cookie", "").trim().isEmpty()) continue;
                deleteLegacyFiles(p);
            }
            INJECTED_SIG = "";
        } catch (Throwable t) {
            core.LogBuffer.warn("pan", "清理旧凭据副本失败：" + t.getClass().getSimpleName());
        }
    }

    private static void deleteLegacyFiles(Pan p) {
        if (p == null) return;
        try {
            for (File dir : tvboxDirs()) {
                for (String name : fileNames(p)) {
                    File f = new File(dir, name);
                    if (!f.exists()) continue;
                    if (!f.delete()) {
                        try (FileOutputStream out = new FileOutputStream(f)) {
                            out.write(new byte[0]);
                        } catch (Exception ignored) {
                        }
                    }
                }
            }
            File legacy = new File(jarFilesDir(), "." + p.id);
            if (legacy.exists()) legacy.delete();
        } catch (Throwable ignored) {
        }
    }

    /** jar 的 filesDir：Android 用真实 Context，JVM 与 android stub 保持同一路径。 */
    private static File jarFilesDir() {
        Object ctx = null;
        try {
            ctx = platform.Bridge.context();
        } catch (Throwable ignored) {
        }
        if (ctx != null) {
            try {
                Object f = ctx.getClass().getMethod("getFilesDir").invoke(ctx);
                if (f instanceof File) return (File) f;
            } catch (Throwable ignored) {
            }
        }
        return new File(System.getProperty("java.io.tmpdir"), "meow-android/files");
    }

    /**
     * jar 眼里的 TVBox 目录列表（去重、按优先级）。
     *
     * <p>两个来源都要写：
     * <ol>
     *   <li>{@code android.os.Environment.getExternalStorageDirectory()/TVBox} ——
     *       jar 里 {@code C0511k.b(name)} 就是这么拼的；JVM stub 现在返回数据目录，
     *       不再把明文凭据落到进程工作目录；</li>
     *   <li>{@code DataPaths.root()/TVBox} —— 本端数据目录，进程工作目录被换掉时
     *       （桌面端从别处启动、iOS 沙盒）这个是稳定的。</li>
     * </ol>
     */
    private static List<File> tvboxDirs() {
        List<File> out = new ArrayList<>(2);
        try {
            File ext = android.os.Environment.getExternalStorageDirectory();
            if (ext != null) out.add(new File(ext, "TVBox"));
        } catch (Throwable ignored) {
        }
        File data = new File(DataPaths.root().toFile(), "TVBox");
        if (!out.contains(data)) out.add(data);
        return out;
    }

    /** 文件名候选：带点的是 jar 的主路径，不带点的是 jar 某些读取点的写法。 */
    private static String[] fileNames(Pan p) {
        String dotted = p.file;
        String bare = dotted.startsWith(".") ? dotted.substring(1) : dotted;
        if (bare.endsWith("_cookie.txt")) {
            // 夸克/UC 还有一处读 ".quark"/".uc"（z.o 的 key），一并写掉
            String legacy = "." + p.id;
            return new String[]{dotted, bare, legacy};
        }
        return new String[]{dotted, bare};
    }

    private static void writeJar(Pan p, String content) {
        // 天翼的全局 Cookie 只供原生网盘片库使用；jar 的 .cloud189.txt 是另一套 JSON 协议，
        // 写 Cookie 进去会让旧链路误判已登录，这里跳过文件注入。
        if ("cloud189".equals(p.id) && !content.trim().startsWith("{")) return;
        byte[] bytes = content.getBytes(StandardCharsets.UTF_8);
        for (File dir : tvboxDirs()) {
            if (!dir.exists() && !dir.mkdirs()) continue;
            for (String name : fileNames(p)) {
                File f = new File(dir, name);
                try (FileOutputStream out = new FileOutputStream(f)) {
                    out.write(bytes);
                    out.flush();
                } catch (Exception e) {
                    core.LogBuffer.warn("pan", "写 " + name + " 失败：" + e.getClass().getSimpleName());
                }
                DataPaths.restrictFile(f);
            }
        }
        /*
         * 夸克/UC 的旧读取链还有 filesDir 下一份（jar 的 e_1.c("mi.quark",".quark")
         * 在没有 SP 值时读它）。保持兼容，别让老部署升级后掉登录。
         */
        if ("quark".equals(p.id) || "uc".equals(p.id)) {
            File dir = jarFilesDir();
            if (dir.exists() || dir.mkdirs()) {
                File f = new File(dir, "." + p.id);
                try (FileOutputStream out = new FileOutputStream(f)) {
                    out.write(bytes);
                    out.flush();
                } catch (Exception ignored) {
                }
                DataPaths.restrictFile(f);
            }
        }
    }

    /** 读 jar 那边已经存在的凭据（用户可能直接在 Android 端登录过）。 */
    private static String readJarFile(Pan p) {
        for (File dir : tvboxDirs()) {
            for (String name : fileNames(p)) {
                File f = new File(dir, name);
                if (!f.exists() || f.length() == 0) continue;
                try {
                    String s = new String(java.nio.file.Files.readAllBytes(f.toPath()),
                            StandardCharsets.UTF_8).trim();
                    if (!s.isEmpty()) return s;
                } catch (Exception ignored) {
                }
            }
        }
        return "";
    }

    /**
     * 清 SharedPreferences 里该网盘的旧凭据。类名固定（Init 不在混淆范围，
     * 宿主本来就靠它 seed Context），字段按类型找 Application，不按名字。
     */
    private static void clearPreferences(Pan p) {
        try {
            Class<?> ic = core.Jars.loadForSite("WangPan", "com.github.catvod.spider.Init");
            if (ic == null) return;
            Object inst = ic.getMethod("get").invoke(null);
            if (inst == null) return;
            Object app = null;
            for (Field f : ic.getDeclaredFields()) {
                if (!"android.app.Application".equals(f.getType().getName())) continue;
                f.setAccessible(true);
                app = f.get(inst);
                break;
            }
            if (app == null) return;
            Object sp = app.getClass().getMethod("getSharedPreferences", String.class, int.class)
                    .invoke(app, app.getClass().getMethod("getPackageName").invoke(app) + "_preferences", 0);
            Object editor = sp.getClass().getMethod("edit").invoke(sp);
            String[] keys = new String[]{"mi." + p.id, "." + p.id, p.id,
                    "mi.quark", ".quark", "quark"};   // 老版本夸克键名保持兼容
            for (String k : keys) {
                editor.getClass().getMethod("remove", String.class).invoke(editor, k);
            }
            editor.getClass().getMethod("commit").invoke(editor);
        } catch (Throwable ignored) {
            // JVM 上 Init 可能尚未创建（还没请求过任何站点）；首次播放时
            // instance() 会 seed，ensureInjected 在 callRaw(play) 里已经晚于它。
        }
    }

    /** 登出：清文件、SP 与内存标记。 */
    private static void clearJar(String site) {
        Pan p = pan(site);
        if (p == null) return;
        try {
            deleteLegacyFiles(p);
            clearPreferences(p);
            INJECTED_SIG = "";
        } catch (Throwable ignored) {
        }
    }
}