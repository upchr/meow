package core;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;

/**
 * 音乐解析源健康统计与熔断：记录各解析源最近成功/失败与耗时；
 * 连续失败达到阈值后进入冷却期，并发竞速时暂时跳过，避免每次请求都重复撞坏线路。
 */
public final class ResolverHealth {
    private static final long COOLDOWN_MS = 30000L;
    private static final int FAIL_THRESHOLD = 3;

    private static final class Entry {
        int ok;
        int fail;
        int consecutive;
        long totalMs;
        long coolUntil;
        String lastError = "";
    }

    private static final Map<String, Entry> MAP = new ConcurrentHashMap<>();

    private ResolverHealth() {
    }

    public static void record(String key, boolean ok, long elapsedMs, String error) {
        if (key == null || key.isEmpty()) return;
        Entry e = MAP.computeIfAbsent(key, k -> new Entry());
        synchronized (e) {
            e.totalMs += Math.max(0, elapsedMs);
            if (ok) {
                e.ok++;
                e.consecutive = 0;
                e.coolUntil = 0;
                e.lastError = "";
            } else {
                e.fail++;
                e.consecutive++;
                e.lastError = error == null ? "" : error;
                if (e.consecutive >= FAIL_THRESHOLD) {
                    e.coolUntil = System.currentTimeMillis() + COOLDOWN_MS;
                }
            }
        }
    }

    public static boolean cooling(String key) {
        Entry e = key == null ? null : MAP.get(key);
        if (e == null) return false;
        synchronized (e) {
            if (e.coolUntil <= 0) return false;
            if (System.currentTimeMillis() >= e.coolUntil) {
                e.coolUntil = 0;
                e.consecutive = 0;
                return false;
            }
            return true;
        }
    }

    public static long coolRemainingMs(String key) {
        Entry e = key == null ? null : MAP.get(key);
        if (e == null) return 0;
        synchronized (e) {
            long left = e.coolUntil - System.currentTimeMillis();
            return left > 0 ? left : 0;
        }
    }

    public static JSONObject snapshot() throws Exception {
        JSONArray items = new JSONArray();
        long now = System.currentTimeMillis();
        for (Map.Entry<String, Entry> en : MAP.entrySet()) {
            Entry e = en.getValue();
            JSONObject o = new JSONObject();
            synchronized (e) {
                int total = e.ok + e.fail;
                o.put("key", en.getKey());
                o.put("ok", e.ok);
                o.put("fail", e.fail);
                o.put("consecutiveFailures", e.consecutive);
                o.put("avgMs", total > 0 ? Math.round((double) e.totalMs / total) : 0);
                o.put("cooling", e.coolUntil > now);
                o.put("coolRemainingMs", e.coolUntil > now ? e.coolUntil - now : 0);
                o.put("lastError", e.lastError);
            }
            items.put(o);
        }
        JSONObject out = new JSONObject();
        out.put("items", items);
        return out;
    }
}
