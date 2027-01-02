package core;

import org.json.JSONObject;

import java.util.ArrayList;
import java.util.List;

/**
 * 音乐完整音源保护自测（无 JUnit，main + 退出码）。
 *
 * <p>覆盖：网易云试听转码 URL 识别（含代理编码形式）；试听片段抢先返回时
 * 不赢下竞速，继续等待完整音源；仅剩试听片段时返回 preview_only 诊断而不是
 * 把试听地址当整首播放。
 *
 * <p>运行（在 server/host 下，先 build.bat）：
 * <pre>
 * javac -encoding UTF-8 -cp "classes;libs/*" -d test-fixtures/classes test-fixtures/MusicFullSourceGuardSelfTest.java
 * java -cp "classes;test-fixtures/classes;libs/*" core.MusicFullSourceGuardSelfTest
 * </pre>
 */
public final class MusicFullSourceGuardSelfTest {

    private static final String PREVIEW_URL =
            "https://iot202.music.126.net/abc/20270102104857/x/jd-musicrep-ts/9c4a/aebe/trial.mp3";
    private static final String FULL_URL =
            "http://m701.music.126.net/abc/20270102105046/x/jdymusic/obj/full.flac?vuutv=abc";

    private static int failed = 0;

    public static void main(String[] args) throws Exception {
        check("raw trial url detected", MusicBuiltin.isPreviewUrl(PREVIEW_URL));
        check("encoded trial url detected", MusicBuiltin.isPreviewUrl(
                "https://proxy.test/?url=https%3A%2F%2Fiot102.music.126.net%2Fjd-musicrep-ts%2Fa.mp3"));
        check("full flac accepted", !MusicBuiltin.isPreviewUrl(FULL_URL));
        check("normal mp3 accepted", !MusicBuiltin.isPreviewUrl(
                "http://m701.music.126.net/x/jdymusic/obj/full.mp3?vuutv=abc"));
        check("empty accepted", !MusicBuiltin.isPreviewUrl(""));
        check("null accepted", !MusicBuiltin.isPreviewUrl(null));

        List<MusicBuiltin.Job> mixed = new ArrayList<>();
        mixed.add(new MusicBuiltin.Job("内置源·网易云(海棠湾)", () -> ok(PREVIEW_URL)));
        mixed.add(new MusicBuiltin.Job("内置源·网易云(jfjt)", () -> {
            Thread.sleep(120L);
            return ok(FULL_URL);
        }));
        JSONObject win = MusicBuiltin.race(mixed, 3000L);
        check("full source wins over faster preview", win.optBoolean("ok", false));
        check("full url returned", FULL_URL.equals(win.optString("url", "")));
        check("preview skip recorded", win.optJSONArray("attempts") != null
                && win.optJSONArray("attempts").toString().contains("试听片段"));

        List<MusicBuiltin.Job> previewOnly = new ArrayList<>();
        previewOnly.add(new MusicBuiltin.Job("内置源·网易云(海棠湾)", () -> ok(PREVIEW_URL)));
        previewOnly.add(new MusicBuiltin.Job("内置源·网易云(jfjt)", () -> null));
        JSONObject miss = MusicBuiltin.race(previewOnly, 3000L);
        check("preview only does not win", !miss.optBoolean("ok", true));
        check("preview only code", "preview_only".equals(miss.optString("code", "")));
        check("preview url kept for diagnostics", PREVIEW_URL.equals(miss.optString("previewUrl", "")));
        check("preview only message explains skip", miss.optString("msg", "").contains("试听片段"));
        check("preview skip in attempts", miss.optJSONArray("attempts") != null
                && miss.optJSONArray("attempts").toString().contains("试听片段"));

        List<MusicBuiltin.Job> single = new ArrayList<>();
        single.add(new MusicBuiltin.Job("内置源·网易云", () -> ok(FULL_URL)));
        JSONObject direct = MusicBuiltin.race(single, 3000L);
        check("normal full source unaffected", direct.optBoolean("ok", false)
                && FULL_URL.equals(direct.optString("url", "")));

        if (failed > 0) {
            System.err.println("MusicFullSourceGuardSelfTest FAILED: " + failed);
            System.exit(1);
        }
        System.out.println("MusicFullSourceGuardSelfTest OK");
    }

    private static JSONObject ok(String url) throws Exception {
        JSONObject r = new JSONObject();
        r.put("ok", true);
        r.put("url", url);
        return r;
    }

    private static void check(String name, boolean cond) {
        if (!cond) {
            failed++;
            System.err.println("FAILED: " + name);
        }
    }
}
