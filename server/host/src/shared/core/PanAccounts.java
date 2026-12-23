package core;

import org.json.JSONObject;

import java.util.Locale;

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
        String raw = DataPaths.read(FILE);
        if (raw == null || raw.trim().isEmpty()) return new JSONObject();
        try {
            return new JSONObject(raw);
        } catch (Exception e) {
            return new JSONObject();
        }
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
        JSONObject out = new JSONObject(lib.toString());
        out.put("provider", p);
        // 凭据只认全局账号中心：先清掉历史 library.json 里可能残留的副本，
        // 避免账号登出/切换后仍被旧字段“续命”。
        for (String k : new String[]{"cookie", "accessToken", "refreshToken", "clientId",
                "clientSecret", "driveId", "deviceId", "captchaToken"}) {
            out.remove(k);
        }
        switch (p) {
            case "quark":
            case "uc":
            case "pan115": {
                out.put("cookie", raw);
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