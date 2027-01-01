package routes;

import core.PanAccounts;
import org.json.JSONObject;

import java.nio.file.Files;
import java.nio.file.Path;

/**
 * 凭据规范化 + 账号中心 apply 自测：OpenList token / refresh_token 导入后的字段保留。
 * 运行（server/host 下，先 build.bat）：
 * javac -encoding UTF-8 -cp "classes;libs/*" -d test-fixtures/classes test-fixtures/PanRoutesCredentialSelfTest.java
 * java -cp "classes;test-fixtures/classes;libs/*" routes.PanRoutesCredentialSelfTest
 */
public final class PanRoutesCredentialSelfTest {

    private static int failed = 0;

    public static void main(String[] args) throws Exception {
        Path dir = Files.createTempDirectory("meow-pan-cred-selftest");
        System.setProperty("meow.data", dir.toString());

        store("xunlei", "{\"access_token\":\"xl-at\",\"refresh_token\":\"xl-rt\",\"captchaToken\":\"xl-cap\",\"deviceid\":\"0123456789abcdef0123456789abcdef\"}", true);
        JSONObject xlLib = new JSONObject().put("id", "self-thunder").put("provider", "thunder");
        JSONObject xl = PanAccounts.apply(xlLib);
        check("xunlei refresh-only kept", "xl-rt".equals(xl.optString("refreshToken")));
        check("xunlei captchaToken kept", "xl-cap".equals(xl.optString("captchaToken")));
        check("xunlei deviceId kept", xl.optString("deviceId").length() == 32);
        check("xunlei canRefresh", PanAccounts.canRefresh("xunlei", PanAccounts.rawCredential("thunder")));

        // 重新粘贴 Access Token（如网页 Bearer 换新）不能更换设备号或丢掉 refresh_token，
        // 否则迅雷会把新请求判成另一台设备并返回 401，也会失去自动续期能力。
        store("xunlei", "Bearer xl-new-at", true);
        JSONObject xlRe = PanAccounts.apply(xlLib);
        check("xunlei re-paste keeps deviceId", "0123456789abcdef0123456789abcdef".equals(xlRe.optString("deviceId")));
        check("xunlei re-paste keeps refreshToken", "xl-rt".equals(xlRe.optString("refreshToken")));
        check("xunlei re-paste keeps captchaToken", "xl-cap".equals(xlRe.optString("captchaToken")));
        check("xunlei re-paste updates accessToken", "xl-new-at".equals(xlRe.optString("accessToken")));
        check("xunlei re-paste still canRefresh",
                PanAccounts.canRefresh("xunlei", PanAccounts.rawCredential("thunder")));

        store("xunlei", "{\"access_token\":\"xl-json-at\"}", true);
        JSONObject xlJson = PanAccounts.apply(xlLib);
        check("xunlei JSON update keeps deviceId", "0123456789abcdef0123456789abcdef".equals(xlJson.optString("deviceId")));
        check("xunlei JSON update keeps refreshToken", "xl-rt".equals(xlJson.optString("refreshToken")));

        store("xunlei", "{\"access_token\":\"xl-explicit-at\",\"deviceid\":\"fedcba9876543210fedcba9876543210\"}", true);
        JSONObject xlExplicit = PanAccounts.apply(xlLib);
        check("xunlei explicit new deviceId wins",
                "fedcba9876543210fedcba9876543210".equals(xlExplicit.optString("deviceId")));
        store("xunlei", "xl-last-at", true);
        JSONObject xlLast = PanAccounts.apply(xlLib);
        check("xunlei last paste keeps latest deviceId",
                "fedcba9876543210fedcba9876543210".equals(xlLast.optString("deviceId")));

        store("ali", "{\"access_token\":\"ali-at\",\"refresh_token\":\"ali-rt\",\"client_id\":\"cid\",\"client_secret\":\"sec\"}", true);
        JSONObject ali = PanAccounts.apply(new JSONObject().put("id", "self-ali").put("provider", "aliyun"));
        check("ali access kept", "ali-at".equals(ali.optString("accessToken")));
        check("ali refresh-only kept", "ali-rt".equals(ali.optString("refreshToken")));
        check("ali client creds kept", "cid".equals(ali.optString("clientId")) && "sec".equals(ali.optString("clientSecret")));

        store("cloud123", "{\"access_token\":\"123-at\",\"refresh_token\":\"123-rt\",\"clientId\":\"123-cid\",\"clientSecret\":\"123-sec\"}", true);
        JSONObject p123 = PanAccounts.apply(new JSONObject().put("id", "self-123").put("provider", "pan123"));
        check("123 token kept", "123-at".equals(p123.optString("accessToken")));
        check("123 refresh kept", "123-rt".equals(p123.optString("refreshToken")));
        check("123 client creds kept", "123-cid".equals(p123.optString("clientId"))
                && "123-sec".equals(p123.optString("clientSecret")));
        check("123 canRefresh", PanAccounts.canRefresh("cloud123", PanAccounts.rawCredential("pan123")));

        store("guangya", "{\"token_resp\":{\"access_token\":\"gy-at\",\"refresh_token\":\"gy-rt\"},\"deviceid\":\"abcdef0123456789abcdef0123456789\",\"client_id\":\"gy-cid\",\"captchaToken\":\"gy-cap\"}", true);
        JSONObject gy = PanAccounts.apply(new JSONObject().put("id", "self-gy").put("provider", "guangya"));
        check("guangya token kept", "gy-at".equals(gy.optString("accessToken")));
        check("guangya client_id kept", "gy-cid".equals(gy.optString("clientId")));
        check("guangya captcha kept", "gy-cap".equals(gy.optString("captchaToken")));
        check("guangya canRefresh", PanAccounts.canRefresh("guangya", PanAccounts.rawCredential("guangya")));

        store("cloud189", "COOKIE_LOGIN_USER=ok; OTHER=1", true);
        JSONObject ty = PanAccounts.apply(new JSONObject().put("id", "self-ty").put("provider", "tianyi"));
        check("189 cookie kept", ty.optString("cookie").contains("COOKIE_LOGIN_USER=ok"));

        store("mobile139", "{\"Authorization\":\"cGM6YWNjdDp0b2s=\"}", true);
        JSONObject m139 = PanAccounts.apply(new JSONObject().put("id", "self-139").put("provider", "mobile139"));
        check("139 authorization kept", "cGM6YWNjdDp0b2s=".equals(m139.optString("accessToken")));

        store("mobile139", "Authorization: Basic cGM6YWNjdDp0b2s=", true);
        JSONObject m139Header = PanAccounts.apply(new JSONObject().put("id", "self-139-header").put("provider", "mobile139"));
        check("139 Authorization header prefix stripped", "Basic cGM6YWNjdDp0b2s=".equals(m139Header.optString("accessToken")));

        store("baidu", "{\"access_token\":\"bd-at\",\"refresh_token\":\"bd-rt\",\"client_uid\":\"bd-cid\",\"client_key\":\"bd-key\",\"driver_txt\":\"baiduyun_go\"}", true);
        JSONObject bd = PanAccounts.apply(new JSONObject().put("id", "self-baidu").put("provider", "baidu"));
        check("baidu OpenList access kept", "bd-at".equals(bd.optString("accessToken")));
        check("baidu OpenList refresh kept", "bd-rt".equals(bd.optString("refreshToken")));
        check("baidu OpenList client aliases kept", "bd-cid".equals(bd.optString("clientId"))
                && "bd-key".equals(bd.optString("clientSecret")));
        check("baidu OpenList canRefresh", PanAccounts.canRefresh("baidu", PanAccounts.rawCredential("baidu")));

        store("pan115", "{\"access_token\":\"115-at\",\"refresh_token\":\"115-rt\",\"client_uid\":\"115-cid\",\"client_key\":\"115-key\"}", true);
        JSONObject p115 = PanAccounts.apply(new JSONObject().put("id", "self-115").put("provider", "pan115"));
        check("115 OpenList access kept", "115-at".equals(p115.optString("accessToken")));
        check("115 OpenList refresh kept", "115-rt".equals(p115.optString("refreshToken")));
        check("115 OpenList canRefresh", PanAccounts.canRefresh("pan115", PanAccounts.rawCredential("pan115")));

        store("ali", "{\"access_token\":\"ali-open-at\",\"refresh_token\":\"ali-open-rt\",\"client_uid\":\"ali-cid\",\"client_key\":\"ali-key\",\"driver_txt\":\"alicloud_go\"}", true);
        JSONObject aliOpen = PanAccounts.apply(new JSONObject().put("id", "self-ali-open").put("provider", "aliyun"));
        check("ali OpenList access kept", "ali-open-at".equals(aliOpen.optString("accessToken")));
        check("ali OpenList refresh kept", "ali-open-rt".equals(aliOpen.optString("refreshToken")));
        check("ali OpenList client aliases kept", "ali-cid".equals(aliOpen.optString("clientId"))
                && "ali-key".equals(aliOpen.optString("clientSecret")));
        check("ali OpenList canRefresh", PanAccounts.canRefresh("ali", PanAccounts.rawCredential("ali")));

        store("quark", "{\"access_token\":\"q-at\",\"refresh_token\":\"q-rt\",\"client_uid\":\"q-cid\",\"client_key\":\"q-key\"}", true);
        JSONObject qu = PanAccounts.apply(new JSONObject().put("id", "self-quark").put("provider", "quark"));
        check("quark OpenList flagged", qu.optBoolean("quarkOpen", false));
        check("quark OpenList access kept", "q-at".equals(qu.optString("accessToken")));
        check("quark OpenList refresh kept", "q-rt".equals(qu.optString("refreshToken")));
        check("quark OpenList client aliases kept", "q-cid".equals(qu.optString("appId"))
                && "q-key".equals(qu.optString("signKey")));
        check("quark OpenList canRefresh", PanAccounts.canRefresh("quark", PanAccounts.rawCredential("quark")));

        store("quark", "{\"access_token\":\"q-at2\",\"refresh_token\":\"q-rt2\"}", true);
        JSONObject qud = PanAccounts.apply(new JSONObject().put("id", "self-quark-default").put("provider", "quark"));
        check("quark default OpenList appId filled", PanAccounts.QUARK_DEFAULT_APP_ID.equals(qud.optString("appId")));
        check("quark default OpenList signKey filled", PanAccounts.QUARK_DEFAULT_SIGN_KEY.equals(qud.optString("signKey")));
        check("quark open 11001 is auth error",
                PanAccounts.isAuthError(new java.io.IOException("夸克网盘开放接口 登录已失效 errno=11001 Access Token无效")));
        check("quark open 14001 is auth error",
                PanAccounts.isAuthError(new java.io.IOException("夸克网盘开放接口 errno=14001 access_token invalid")));

        store("xunlei", "{\"foo\":\"bar\"}", false);

        if (failed > 0) {
            System.err.println("PanRoutesCredentialSelfTest FAILED: " + failed);
            System.exit(1);
        }
        System.out.println("PanRoutesCredentialSelfTest OK");
    }

    private static void store(String site, String raw, boolean expectOk) throws Exception {
        JSONObject r = PanRoutes.storeCredential(site, raw);
        check(site + " store ok=" + expectOk, r.optBoolean("ok", false) == expectOk);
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