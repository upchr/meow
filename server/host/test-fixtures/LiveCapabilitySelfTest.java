import org.json.JSONArray;
import org.json.JSONObject;

import java.lang.reflect.Method;

/**
 * 直播解析能力自测（仓库没有 JUnit，main + 退出码）。
 *
 * <p>覆盖：逐线路请求头（#EXTINF http-* 与 #EXTVLCOPT）、台标/EPG id/catchup 元数据、
 * x-tvg-url 顶层 EPG、XMLTV 解析、TVBox lives 预览与多仓索引。
 *
 * <p>运行（在 server/host 下，先 build.bat）：
 * <pre>
 * javac -encoding UTF-8 -cp "classes;libs/*" -d test-fixtures/classes test-fixtures/LiveCapabilitySelfTest.java
 * java -cp "classes;test-fixtures/classes;libs/*" LiveCapabilitySelfTest
 * </pre>
 */
public final class LiveCapabilitySelfTest {
    private static int failed = 0;

    public static void main(String[] args) throws Exception {
        Class<?> api = Class.forName("ApiServer");
        Method parsePlaylist = api.getDeclaredMethod("parsePlaylist", String.class);
        parsePlaylist.setAccessible(true);
        Method parseMeta = api.getDeclaredMethod("parsePlaylistMeta", String.class);
        parseMeta.setAccessible(true);
        Method parseXmltv = api.getDeclaredMethod("parseXmltv", String.class);
        parseXmltv.setAccessible(true);
        Method preview = api.getDeclaredMethod("liveTvboxPreview", String.class);
        preview.setAccessible(true);

        String m3u = "#EXTM3U x-tvg-url=\"http://epg.example/e.xml\" url-tvg=\"http://ignored/\"\n"
                + "#EXTINF:-1 tvg-id=\"CCTV1\" tvg-logo=\"http://logo.example/1.png\" group-title=\"央视\" "
                + "http-user-agent=\"AptvPlayer-UA\" http-referrer=\"http://ref.example/\" "
                + "catchup=\"append\" catchup-source=\"http://c.example/?start=${(b)yyyyMMddHHmmss}\" "
                + "catchup-days=\"7\",CCTV-1 综合\n"
                + "#EXTVLCOPT:http-referrer=http://ref2.example/\n"
                + "http://x.example/1.m3u8\n"
                + "#EXTINF:-1 group-title=\"卫视\",湖南卫视\n"
                + "#EXTVLCOPT:http-user-agent=HunanUA\n"
                + "http://x.example/2.m3u8\n";
        JSONArray groups = (JSONArray) parsePlaylist.invoke(null, m3u);
        check("解析出两个分组", groups.length() == 2);
        JSONObject g0 = groups.getJSONObject(0);
        JSONObject ch0 = g0.getJSONArray("channels").getJSONObject(0);
        check("台标保留", "http://logo.example/1.png".equals(ch0.optString("logo")));
        check("EPG id 保留", "CCTV1".equals(ch0.optString("epgId")));
        check("catchup 保留", "append".equals(ch0.optString("catchup")) && ch0.optInt("catchupDays") == 7);
        JSONObject h0 = ch0.getJSONArray("headers").getJSONObject(0);
        check("逐线路 UA", "AptvPlayer-UA".equals(h0.optString("User-Agent")));
        check("#EXTVLCOPT Referer 生效", "http://ref2.example/".equals(h0.optString("Referer")));
        JSONObject ch1 = groups.getJSONObject(1).getJSONArray("channels").getJSONObject(0);
        JSONObject h1 = ch1.getJSONArray("headers").getJSONObject(0);
        check("第二条线路 UA 生效", "HunanUA".equals(h1.optString("User-Agent")));
        check("第二条线路不带上一条的 Referer", !h1.has("Referer"));

        JSONObject meta = (JSONObject) parseMeta.invoke(null, m3u);
        check("x-tvg-url 解析", "http://epg.example/e.xml".equals(meta.optString("epg")));

        String xml = "<?xml version=\"1.0\"?><tv>"
                + "<channel id=\"CCTV1\"><display-name>CCTV-1 综合</display-name></channel>"
                + "<programme start=\"20261224190000 +0800\" stop=\"20261224200000 +0800\" channel=\"CCTV1\">"
                + "<title>新闻联播</title><desc>晚间新闻</desc></programme></tv>";
        JSONObject epg = (JSONObject) parseXmltv.invoke(null, xml);
        JSONArray chans = epg.getJSONArray("channels");
        check("XMLTV 频道", chans.length() == 1);
        JSONObject p0 = chans.getJSONObject(0).getJSONArray("programs").getJSONObject(0);
        check("XMLTV 节目与时间", "新闻联播".equals(p0.optString("title")) && p0.optLong("start") > 0
                && p0.optLong("stop") > p0.optLong("start"));
        check("XMLTV 别名", "CCTV-1 综合".equals(chans.getJSONObject(0).getJSONArray("names").optString(0)));

        JSONObject tvbox = new JSONObject()
                .put("lives", new JSONArray()
                        .put(new JSONObject().put("name", "可用").put("url", "http://x.example/live.m3u")
                                .put("ua", "TVUA").put("type", 0))
                        .put(new JSONObject().put("name", "P2P").put("url", "tvbus://abc").put("type", 0))
                        .put(new JSONObject().put("name", "蜘蛛").put("url", "http://x.example/spider.m3u")
                                .put("type", 3)));
        JSONObject prev = new JSONObject((String) preview.invoke(null,
                new JSONObject().put("json", tvbox.toString()).toString()));
        check("TVBox 预览成功", prev.optBoolean("ok"));
        JSONArray srcs = prev.getJSONArray("sources");
        check("TVBox 三条源", srcs.length() == 3);
        check("HTTP 源可用且有 UA", srcs.getJSONObject(0).optBoolean("supported")
                && "TVUA".equals(srcs.getJSONObject(0).optString("ua")));
        check("tvbus 标记不支持", !srcs.getJSONObject(1).optBoolean("supported"));
        check("type=3 标记不支持", !srcs.getJSONObject(2).optBoolean("supported")
                && srcs.getJSONObject(2).optString("reason").contains("type=3"));

        JSONObject index = new JSONObject().put("urls", new JSONArray()
                .put(new JSONObject().put("name", "仓A").put("url", "http://x.example/pack.json")));
        JSONObject prevIndex = new JSONObject((String) preview.invoke(null,
                new JSONObject().put("json", index.toString()).toString()));
        check("多仓索引返回 repos", prevIndex.optBoolean("multi")
                && "仓A".equals(prevIndex.getJSONArray("repos").getJSONObject(0).optString("name")));

        if (failed > 0) {
            System.err.println("LiveCapabilitySelfTest FAILED (" + failed + ")");
            System.exit(1);
        }
        System.out.println("LiveCapabilitySelfTest OK");
    }

    private static void check(String name, boolean ok) {
        if (!ok) {
            failed++;
            System.err.println("FAIL: " + name);
        }
    }
}