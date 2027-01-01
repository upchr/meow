package com.meow.tv;

import android.content.Context;
import android.net.wifi.WifiManager;
import android.util.Log;

import org.json.JSONArray;
import org.json.JSONObject;

import core.Ssdp;
import core.CastLan;

import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.Locale;

/**
 * TV 本机 KTV 房间的受限局域网桥。
 *
 * <p>为什么需要：TV 本机网关只绑 127.0.0.1（安全边界），手机不能直接连。
 * 开 KTV 房间时临时在局域网起一个只放行 `/ktv/remote` 与 `/api/ktv/*` 的
 * 反向代理，所有请求转给本机 9978；房间关闭立即停掉。
 * 不代理其它 API，不复用 MCP 9977 端口，不做公网暴露。
 */
public final class KtvLanBridge {

    private static final String TAG = "MeowKtvBridge";
    private static final int LOCAL_PORT = 9978;
    private static final int PORT_MIN = 19880;
    private static final int PORT_MAX = 19899;

    private static volatile ServerSocket server;
    private static volatile int boundPort = 0;
    private static volatile Thread acceptThread;
    private static volatile Context appContext;
    private static volatile WifiManager.MulticastLock multicastLock;
    private static volatile WifiManager.MulticastLock discoveryLock;
    private static volatile Ssdp.Responder ssdpResponder;

    private KtvLanBridge() {
    }

    static void attach(Context ctx) {
        if (ctx != null) appContext = ctx.getApplicationContext();
    }

    /**
     * 手机端「连接附近 KTV」走本机宿主 /api/ktv/discover 发 SSDP M-SEARCH；
     * Android Wi-Fi 默认过滤多播，必须注入一个与 TV 房间桥独立的 MulticastLock，
     * 在发现期间临时持有，否则普通手机永远搜不到房间。
     *
     * <p>必须在网关所在进程（{@link GatewayServer#startInProcess}，隔离模式是
     * {@code :spider}）调用：静态注入只对本进程有效，放主进程里 /api/ktv/discover 看不到。
     */
    static synchronized void installDiscoveryLock(Context ctx) {
        if (discoveryLock != null || ctx == null) return;
        try {
            WifiManager wm = (WifiManager) ctx.getApplicationContext()
                    .getSystemService(Context.WIFI_SERVICE);
            if (wm == null) return;
            final WifiManager.MulticastLock lock = wm.createMulticastLock("meow-ktv-discover");
            lock.setReferenceCounted(false);
            discoveryLock = lock;
            core.KtvDiscoveryLan.setMulticastLock(new Runnable() {
                @Override
                public void run() {
                    try {
                        if (!lock.isHeld()) lock.acquire();
                    } catch (Throwable ignored) {
                    }
                }
            }, new Runnable() {
                @Override
                public void run() {
                    try {
                        if (lock.isHeld()) lock.release();
                    } catch (Throwable ignored) {
                    }
                }
            });
        } catch (Throwable t) {
            Log.w(TAG, "discovery multicast lock failed", t);
        }
    }

    private static void acquireMulticast() {
        try {
            Context ctx = appContext;
            if (ctx == null || multicastLock != null) return;
            WifiManager wm = (WifiManager) ctx.getSystemService(Context.WIFI_SERVICE);
            if (wm == null) return;
            WifiManager.MulticastLock lock = wm.createMulticastLock("meow-ktv-lan");
            lock.setReferenceCounted(false);
            lock.acquire();
            multicastLock = lock;
        } catch (Throwable ignored) {
        }
    }

    private static void releaseMulticast() {
        try {
            WifiManager.MulticastLock lock = multicastLock;
            multicastLock = null;
            if (lock != null && lock.isHeld()) lock.release();
        } catch (Throwable ignored) {
        }
    }

    public static synchronized String start() {
        try {
            if (server != null && !server.isClosed()) {
                String ip = pickLanIp();
                JSONObject o = infoJson(true, ip == null || ip.isEmpty() ? "无可用局域网地址" : "");
                if (ip != null && !ip.isEmpty() && boundPort > 0) {
                    o.put("baseUrl", "http://" + ip + ":" + boundPort);
                }
                return o.toString();
            }
            String ip = pickLanIp();
            ServerSocket ss = null;
            int chosen = 0;
            for (int p = PORT_MIN; p <= PORT_MAX; p++) {
                try {
                    ss = new ServerSocket();
                    ss.setReuseAddress(true);
                    ss.bind(new InetSocketAddress("0.0.0.0", p), 16);
                    chosen = p;
                    break;
                } catch (Exception ignored) {
                    try {
                        if (ss != null) ss.close();
                    } catch (Exception e2) {
                    }
                    ss = null;
                }
            }
            if (ss == null) return infoJson(false, "没有可用端口").toString();
            server = ss;
            boundPort = chosen;
            final ServerSocket listening = ss;
            Thread t = new Thread(() -> acceptLoop(listening), "meow-ktv-lan");
            t.setDaemon(true);
            acceptThread = t;
            t.start();
            acquireMulticast();
            startSsdp();
            JSONObject out = infoJson(ip != null && !ip.isEmpty(), ip == null ? "无可用局域网地址" : "");
            if (ip != null && !ip.isEmpty()) out.put("baseUrl", "http://" + ip + ":" + chosen);
            Log.i(TAG, "KTV LAN bridge started on " + chosen + " ip=" + ip);
            return out.toString();
        } catch (Throwable t) {
            Log.w(TAG, "start failed: " + t);
            return infoJson(false, String.valueOf(t.getMessage())).toString();
        }
    }

    public static synchronized void stop() {
        stopSsdp();
        releaseMulticast();
        ServerSocket s = server;
        server = null;
        boundPort = 0;
        if (s != null) {
            try {
                s.close();
            } catch (Exception ignored) {
            }
        }
        Thread t = acceptThread;
        acceptThread = null;
        if (t != null) t.interrupt();
        Log.i(TAG, "KTV LAN bridge stopped");
    }

    public static String info() {
        try {
            String ip = pickLanIp();
            JSONObject o = infoJson(server != null && !server.isClosed() && ip != null && !ip.isEmpty(), "");
            if (boundPort > 0 && ip != null && !ip.isEmpty()) o.put("baseUrl", "http://" + ip + ":" + boundPort);
            return o.toString();
        } catch (Throwable t) {
            return infoJson(false, String.valueOf(t.getMessage())).toString();
        }
    }

    private static JSONObject infoJson(boolean ok, String msg) {
        JSONObject o = new JSONObject();
        try {
            o.put("ok", ok);
            if (boundPort > 0) o.put("port", boundPort);
            if (msg != null && !msg.isEmpty()) o.put("msg", msg);
        } catch (Exception ignored) {
        }
        return o;
    }

    private static String pickLanIp() {
        return CastLan.pickIp("");
    }

    private static void acceptLoop(ServerSocket ss) {
        while (!ss.isClosed()) {
            try {
                Socket sock = ss.accept();
                Thread t = new Thread(() -> handle(sock), "meow-ktv-lan-conn");
                t.setDaemon(true);
                t.start();
            } catch (IOException e) {
                if (ss.isClosed()) break;
            } catch (Throwable ignored) {
            }
        }
    }

    private static void handle(Socket sock) {
        try {
            sock.setSoTimeout(15000);
            InputStream in = new BufferedInputStream(sock.getInputStream());
            OutputStream out = sock.getOutputStream();
            String requestLine = readLine(in);
            if (requestLine == null || requestLine.isEmpty()) return;
            String[] parts = requestLine.split(" ");
            if (parts.length < 2) {
                writeText(out, 400, "application/json", "{\"ok\":false,\"msg\":\"bad request\"}");
                return;
            }
            String method = parts[0].toUpperCase(Locale.ROOT);
            String target = parts[1];
            int contentLen = 0;
            String contentType = "application/json; charset=utf-8";
            String ktvToken = "";
            String meowToken = "";
            String line;
            while ((line = readLine(in)) != null && !line.isEmpty()) {
                int c = line.indexOf(':');
                if (c <= 0) continue;
                String k = line.substring(0, c).trim().toLowerCase(Locale.ROOT);
                String v = line.substring(c + 1).trim();
                if (k.equals("content-length")) {
                    try {
                        contentLen = Math.max(0, Math.min(1024 * 1024, Integer.parseInt(v)));
                    } catch (Exception ignored) {
                    }
                } else if (k.equals("content-type")) {
                    contentType = v;
                } else if (k.equals("x-ktv-token")) {
                    ktvToken = v;
                } else if (k.equals("x-meow-token")) {
                    meowToken = v;
                }
            }
            byte[] body = new byte[0];
            if (contentLen > 0) {
                body = readN(in, contentLen);
            }
            if ("OPTIONS".equals(method)) {
                writeText(out, 204, "text/plain", "");
                return;
            }
            String pathOnly = target;
            int qi = pathOnly.indexOf('?');
            if (qi >= 0) pathOnly = pathOnly.substring(0, qi);
            if ("/api/ktv/desc".equals(pathOnly)) {
                JSONObject desc = descJson(boundPort);
                writeText(out, 200, "application/json; charset=utf-8", desc.toString());
                return;
            }
            if (!allowedPath(target)) {
                writeText(out, 403, "application/json", "{\"ok\":false,\"msg\":\"ktv bridge: forbidden path\"}");
                return;
            }
            byte[] resp = proxy(method, target, contentType, ktvToken, meowToken, body);
            if (resp == null) {
                writeText(out, 502, "application/json", "{\"ok\":false,\"msg\":\"local gateway unreachable\"}");
                return;
            }
            out.write(resp);
            out.flush();
        } catch (Throwable ignored) {
        } finally {
            try {
                sock.close();
            } catch (Exception ignored) {
            }
        }
    }

    private static boolean allowedPath(String target) {
        if (target == null) return false;
        String path = target;
        int q = path.indexOf('?');
        if (q >= 0) path = path.substring(0, q);
        if (path.equals("/ktv/remote")) return true;
        if (path.startsWith("/api/ktv/")) return true;
        return false;
    }

    private static byte[] proxy(String method, String target, String contentType,
                                String ktvToken, String meowToken, byte[] body) {
        HttpURLConnection c = null;
        try {
            URL url = new URL("http://127.0.0.1:" + LOCAL_PORT + target);
            c = (HttpURLConnection) url.openConnection();
            c.setRequestMethod(method);
            c.setConnectTimeout(3000);
            c.setReadTimeout(20000);
            c.setInstanceFollowRedirects(false);
            c.setRequestProperty("Accept", "application/json, text/html;q=0.9, */*;q=0.5");
            if (!"GET".equals(method) && !"HEAD".equals(method)) {
                c.setDoOutput(true);
                c.setRequestProperty("Content-Type", contentType);
            }
            if (!ktvToken.isEmpty()) c.setRequestProperty("X-Ktv-Token", ktvToken);
            if (!meowToken.isEmpty()) c.setRequestProperty("X-Meow-Token", meowToken);
            if (body.length > 0) {
                c.getOutputStream().write(body);
            }
            int code = c.getResponseCode();
            InputStream ris = code >= 400 ? c.getErrorStream() : c.getInputStream();
            ByteArrayOutputStream bo = new ByteArrayOutputStream();
            if (ris != null) {
                byte[] buf = new byte[8192];
                int n;
                while ((n = ris.read(buf)) > 0) bo.write(buf, 0, n);
                ris.close();
            }
            byte[] data = bo.toByteArray();
            String respType = c.getContentType();
            if (respType == null || respType.isEmpty()) respType = "application/json; charset=utf-8";
            String head = "HTTP/1.1 " + code + " " + statusText(code) + "\r\n"
                    + "Content-Type: " + respType + "\r\n"
                    + "Content-Length: " + data.length + "\r\n"
                    + "Cache-Control: no-store\r\n"
                    + CORS_HEADERS
                    + "Connection: close\r\n\r\n";
            byte[] hb = head.getBytes(StandardCharsets.UTF_8);
            byte[] all = new byte[hb.length + data.length];
            System.arraycopy(hb, 0, all, 0, hb.length);
            System.arraycopy(data, 0, all, hb.length, data.length);
            return all;
        } catch (Throwable t) {
            return null;
        } finally {
            if (c != null) c.disconnect();
        }
    }

    private static String statusText(int code) {
        if (code == 200) return "OK";
        if (code == 204) return "No Content";
        if (code == 400) return "Bad Request";
        if (code == 401) return "Unauthorized";
        if (code == 403) return "Forbidden";
        if (code == 404) return "Not Found";
        if (code == 405) return "Method Not Allowed";
        if (code == 500) return "Internal Server Error";
        return "OK";
    }

    private static final String CORS_HEADERS =
            "Access-Control-Allow-Origin: *\r\n"
            + "Access-Control-Allow-Methods: GET, POST, DELETE, OPTIONS\r\n"
            + "Access-Control-Allow-Headers: Content-Type, X-Ktv-Token, X-Meow-Token\r\n"
            + "Access-Control-Max-Age: 600\r\n";

    private static void writeText(OutputStream out, int code, String type, String text) throws IOException {
        byte[] data = text.getBytes(StandardCharsets.UTF_8);
        String head = "HTTP/1.1 " + code + " " + statusText(code) + "\r\n"
                + "Content-Type: " + type + "\r\n"
                + "Content-Length: " + data.length + "\r\n"
                + CORS_HEADERS
                + "Connection: close\r\n\r\n";
        out.write(head.getBytes(StandardCharsets.UTF_8));
        if (data.length > 0) out.write(data);
        out.flush();
    }

    private static volatile long roomCacheAt = 0;
    private static volatile JSONObject roomCache = null;
    private static volatile String activeRoomId = "";
    private static volatile String activeRoomCode = "";
    private static volatile String activeRoomName = "";

    /** 由页面显式告知当前显示的 KTV 房间，避免网关里残留的旧房间抢先被广播。 */
    static void setActiveRoom(String roomId, String code, String name) {
        activeRoomId = roomId == null ? "" : roomId.trim();
        activeRoomCode = code == null ? "" : code.trim();
        activeRoomName = name == null ? "" : name.trim();
        roomCache = null;
        roomCacheAt = 0;
    }

    /** 从本机网关读取当前开放房间（用于 SSDP 描述与手机应用发现）。 */
    private static JSONObject fetchCurrentRoom() {
        long now = System.currentTimeMillis();
        JSONObject cached = roomCache;
        if (cached != null && now - roomCacheAt < 700) return cached;
        if (!activeRoomId.isEmpty()) {
            try {
                JSONObject out = new JSONObject();
                out.put("id", activeRoomId);
                out.put("name", activeRoomName.isEmpty() ? "Meow KTV 房间" : activeRoomName);
                out.put("code", activeRoomCode);
                return out;
            } catch (Exception ignored) {
            }
        }
        HttpURLConnection c = null;
        try {
            URL u = new URL("http://127.0.0.1:" + LOCAL_PORT + "/api/ktv/rooms");
            c = (HttpURLConnection) u.openConnection();
            c.setConnectTimeout(800);
            c.setReadTimeout(1000);
            c.setRequestMethod("GET");
            int code = c.getResponseCode();
            if (code < 200 || code >= 300) return null;
            InputStream in = c.getInputStream();
            ByteArrayOutputStream bo = new ByteArrayOutputStream();
            byte[] buf = new byte[4096];
            int n;
            while ((n = in.read(buf)) > 0 && bo.size() < 65536) bo.write(buf, 0, n);
            in.close();
            JSONObject o = new JSONObject(bo.toString("UTF-8"));
            JSONArray arr = o.optJSONArray("rooms");
            if (arr == null) return null;
            for (int i = 0; i < arr.length(); i++) {
                JSONObject r = arr.optJSONObject(i);
                if (r == null) continue;
                if (!"open".equals(r.optString("status", "open"))) continue;
                if (r.optString("id", "").isEmpty()) continue;
                JSONObject out = new JSONObject();
                out.put("id", r.optString("id", ""));
                out.put("name", r.optString("name", "Meow KTV 房间"));
                out.put("code", r.optString("code", ""));
                roomCache = out;
                roomCacheAt = System.currentTimeMillis();
                return out;
            }
            roomCache = null;
            roomCacheAt = System.currentTimeMillis();
            return null;
        } catch (Throwable t) {
            return cached;
        } finally {
            if (c != null) c.disconnect();
        }
    }

    private static JSONObject descJson(int port) {
        JSONObject out = new JSONObject();
        try {
            JSONObject room = fetchCurrentRoom();
            if (room == null) {
                out.put("ok", false);
                out.put("msg", "no active KTV room");
                return out;
            }
            String id = room.optString("id", "");
            String ip = pickLanIp();
            out.put("ok", true);
            out.put("roomId", id);
            out.put("roomName", room.optString("name", "Meow KTV 房间"));
            out.put("name", room.optString("name", "Meow KTV 房间"));
            out.put("code", room.optString("code", ""));
            out.put("udn", "uuid:meow-ktv-" + id);
            out.put("port", port);
            if (ip != null && !ip.isEmpty()) out.put("baseUrl", "http://" + ip + ":" + port);
        } catch (Throwable t) {
            try {
                out.put("ok", false);
            } catch (Exception ignored) {
            }
        }
        return out;
    }

    // ------------------------------------------------------------ SSDP（供移动端应用发现）

    private static synchronized void startSsdp() {
        if (ssdpResponder != null) return;
        ssdpResponder = new Ssdp.Responder("meow-ktv-ssdp", new Ssdp.Handler() {
            @Override
            public String respond(String msg, java.net.InetAddress from, int fromPort) {
                if (!msg.startsWith("M-SEARCH")) return null;
                String st = Ssdp.header(msg, "st");
                if (!st.contains("urn:meow:device:Ktv:1")) return null;
                JSONObject room = fetchCurrentRoom();
                if (room == null) return null;
                String ip = pickLanIp();
                int port = boundPort;
                if (ip == null || ip.isEmpty() || port <= 0) return null;
                String loc = "http://" + ip + ":" + port + "/api/ktv/desc";
                String uid = "uuid:meow-ktv-" + room.optString("id", "");
                return "HTTP/1.1 200 OK\r\n"
                        + "CACHE-CONTROL: max-age=30\r\n"
                        + "EXT:\r\n"
                        + "LOCATION: " + loc + "\r\n"
                        + "SERVER: Linux UPnP/1.0 MeowKtv/1.0\r\n"
                        + "ST: urn:meow:device:Ktv:1\r\n"
                        + "USN: " + uid + "::urn:meow:device:Ktv:1\r\n"
                        + "\r\n";
            }
        });
        ssdpResponder.start();
    }

    private static synchronized void stopSsdp() {
        Ssdp.Responder r = ssdpResponder;
        ssdpResponder = null;
        if (r != null) r.stop();
    }

    private static String readLine(InputStream in) throws IOException {
        ByteArrayOutputStream b = new ByteArrayOutputStream();
        int ch;
        while ((ch = in.read()) >= 0) {
            if (ch == '\n') break;
            if (ch != '\r') b.write(ch);
            if (b.size() > 16384) break;
        }
        if (ch < 0 && b.size() == 0) return null;
        return b.toString(StandardCharsets.UTF_8.name());
    }

    private static byte[] readN(InputStream in, int n) throws IOException {
        byte[] buf = new byte[n];
        int off = 0;
        while (off < n) {
            int r = in.read(buf, off, n - off);
            if (r < 0) break;
            off += r;
        }
        if (off == n) return buf;
        byte[] out = new byte[off];
        System.arraycopy(buf, 0, out, 0, off);
        return out;
    }
}