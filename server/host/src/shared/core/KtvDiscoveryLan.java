package core;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.net.URL;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * 局域网 KTV 房间发现（SSDP）。
 *
 * <p>TV / 宿主在开房期间广播 {@code urn:meow:device:Ktv:1}；移动端通过本机后端调用
 * {@code /api/ktv/discover} 即可在应用内发现并一键连接房间，不需要再打开独立网页。
 * 发现只返回房间名、房间码与局域网基地址，不广播控制令牌；配对仍走房间码/一次性 pair。
 */
public final class KtvDiscoveryLan {
    private KtvDiscoveryLan() {
    }

    private static final String SERVICE = "urn:meow:device:Ktv:1";
    private static volatile Runnable lockAcquire;
    private static volatile Runnable lockRelease;

    /** Android 侧注入 MulticastLock（手机 Wi-Fi 驱动默认过滤多播）；JVM 不设置即可。 */
    public static void setMulticastLock(Runnable acquire, Runnable release) {
        lockAcquire = acquire;
        lockRelease = release;
    }

    public static JSONArray discover(int timeoutMs) {
        int budget = timeoutMs <= 0 ? 2500 : Math.max(800, Math.min(6000, timeoutMs));
        JSONArray out = new JSONArray();
        Runnable acquire = lockAcquire;
        if (acquire != null) {
            try {
                acquire.run();
            } catch (Throwable ignored) {
            }
        }
        List<Ssdp.Hit> hits;
        try {
            hits = Ssdp.search(new String[]{SERVICE}, budget, 500);
        } finally {
            Runnable release = lockRelease;
            if (release != null) {
                try {
                    release.run();
                } catch (Throwable ignored) {
                }
            }
        }
        Map<String, JSONObject> byKey = new LinkedHashMap<String, JSONObject>();
        for (Ssdp.Hit hit : hits) {
            if (hit.st != null && !hit.st.isEmpty()
                    && !hit.st.contains(SERVICE) && !hit.st.contains("ssdp:all")) continue;
            JSONObject room = describe(hit.location);
            if (room == null) continue;
            String key = room.optString("roomId", "") + "@" + room.optString("host", "");
            if (!byKey.containsKey(key)) byKey.put(key, room);
        }
        for (JSONObject room : byKey.values()) out.put(room);
        return out;
    }

    private static JSONObject describe(String location) {
        try {
            String json = httpGet(location, 1200);
            if (json.isEmpty()) return null;
            JSONObject o = new JSONObject(json);
            if (!o.optBoolean("ok", true)) return null;
            String roomId = o.optString("roomId", "");
            if (roomId.isEmpty()) return null;
            URL u = new URL(location);
            String base = o.optString("baseUrl", "");
            if (base.isEmpty()) {
                int port = u.getPort() > 0 ? u.getPort() : 80;
                base = u.getProtocol() + "://" + u.getHost() + ":" + port;
            }
            JSONObject r = new JSONObject();
            r.put("roomId", roomId);
            r.put("name", o.optString("roomName", o.optString("name", "Meow KTV 房间")));
            r.put("roomName", o.optString("roomName", o.optString("name", "Meow KTV 房间")));
            r.put("code", o.optString("code", ""));
            r.put("base", base);
            r.put("host", u.getHost());
            r.put("udn", o.optString("udn", ""));
            return r;
        } catch (Exception e) {
            return null;
        }
    }

    private static String httpGet(String url, int timeoutMs) {
        java.net.HttpURLConnection c = null;
        try {
            c = (java.net.HttpURLConnection) Outbound.open(new URL(url));
            c.setConnectTimeout(timeoutMs);
            c.setReadTimeout(timeoutMs);
            c.setRequestProperty("Accept", "application/json");
            InputStream in = c.getInputStream();
            ByteArrayOutputStream bo = new ByteArrayOutputStream();
            byte[] buf = new byte[4096];
            int n;
            while ((n = in.read(buf)) > 0 && bo.size() < 65536) bo.write(buf, 0, n);
            in.close();
            return bo.toString("UTF-8");
        } catch (Exception e) {
            return "";
        } finally {
            if (c != null) c.disconnect();
        }
    }
}
