package core;

import org.json.JSONArray;
import org.json.JSONObject;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.Iterator;
import java.util.List;
import java.util.Map;

/**
 * KTV 房间服务：宿主是房间队列、当前曲目和播放意图的唯一权威；TV 播放端回报
 * 实际播放进度，手机控制端通过轮询快照 + POST 命令同步。
 *
 * <p>MVP 用短轮询（800ms）而不是 WebSocket/SSE：五端、反代、旧内核都不需要额外
 * 协议支持，且断线重连天然只靠下一次轮询恢复。协议里保留 revision 与 cmdId 幂等，
 * 后续换 SSE/WS 不需要改前端状态模型。
 */
public final class KtvRoomService {

    private static final String ROOMS_FILE = "ktv-rooms.json";
    private static final Object LOCK = new Object();
    private static JSONObject ROOMS; // id -> room
    private static final int MAX_QUEUE = 50;
    private static final long ROOM_TTL_MS = 6L * 3600 * 1000;
    private static final int MAX_DANMAKU = 50;
    private static final int MAX_DANMAKU_CHARS = 40;
    private static final long DANMAKU_COOLDOWN_MS = 1200;

    private KtvRoomService() {
    }

    private static JSONObject rooms() throws Exception {
        if (ROOMS != null) return ROOMS;
        JSONObject o = new JSONObject();
        try {
            String raw = DataPaths.read(ROOMS_FILE);
            if (raw != null && !raw.trim().isEmpty()) o = new JSONObject(raw);
        } catch (Exception e) {
            System.out.println("[ktv] rooms file unreadable, start empty: " + e.getMessage());
        }
        ROOMS = o;
        return ROOMS;
    }

    private static void saveRooms() throws Exception {
        try {
            DataPaths.write(ROOMS_FILE, rooms().toString());
        } catch (Exception e) {
            System.out.println("[ktv] save rooms failed: " + e.getMessage());
        }
    }

    private static String randomId(String prefix, int len) throws Exception {
        try {
            MessageDigest md = MessageDigest.getInstance("SHA-1");
            byte[] d = md.digest((System.currentTimeMillis() + ":" + Math.random() + ":" + prefix)
                    .getBytes(StandardCharsets.UTF_8));
            StringBuilder sb = new StringBuilder();
            for (byte b : d) sb.append(String.format("%02x", b & 0xff));
            return prefix + sb.substring(0, len);
        } catch (Exception e) {
            return prefix + Long.toHexString(System.nanoTime());
        }
    }

    private static long now() throws Exception {
        return System.currentTimeMillis();
    }

    private static void expireRooms() throws Exception {
        JSONObject all = rooms();
        List<String> drop = new ArrayList<>();
        Iterator<String> it = all.keys();
        while (it.hasNext()) {
            String id = it.next();
            JSONObject r = all.optJSONObject(id);
            if (r == null || r.optLong("expiresAt", 0) < now() || "closed".equals(r.optString("status", ""))) {
                drop.add(id);
            }
        }
        if (!drop.isEmpty()) {
            for (String id : drop) all.remove(id);
            saveRooms();
        }
    }

    private static JSONObject freshPlayback() throws Exception {
        JSONObject p = new JSONObject();
        p.put("state", "idle");
        p.put("positionMs", 0);
        p.put("durationMs", 0);
        p.put("anchorAt", now());
        p.put("vocalMode", "original");
        p.put("volume", 1.0);
        p.put("seekNonce", 0);
        return p;
    }

    private static JSONObject newEntry(JSONObject track, String singer, boolean top) throws Exception {
        JSONObject e = new JSONObject();
        e.put("id", randomId("qe-", 10));
        e.put("trackId", track.optString("id", ""));
        e.put("title", track.optString("title", ""));
        e.put("artists", track.optJSONArray("artists") == null ? new JSONArray() : track.optJSONArray("artists"));
        e.put("mediaKind", track.optString("mediaKind", "audio"));
        JSONObject ktv = track.optJSONObject("ktv");
        if (ktv != null) e.put("ktv", ktv);
        if (track.optJSONObject("online") != null) e.put("online", track.optJSONObject("online"));
        e.put("singer", singer == null ? "" : singer);
        e.put("priority", top ? "top" : "normal");
        e.put("state", "pending");
        e.put("addedAt", now());
        return e;
    }

    /** 在线曲目入队：只保存可序列化的播放描述，TV 播放端自己解析地址（避免宿主缓存过期直链）。 */
    private static JSONObject newOnlineEntry(JSONObject online, String singer, boolean top) throws Exception {
        String platform = online.optString("platform", "").trim();
        String remoteId = online.optString("remoteId", "").trim();
        if (platform.isEmpty() || remoteId.isEmpty()) return null;
        JSONObject o = new JSONObject();
        o.put("platform", platform);
        o.put("remoteId", remoteId);
        o.put("title", online.optString("title", ""));
        o.put("artists", online.optJSONArray("artists") == null ? new JSONArray() : online.optJSONArray("artists"));
        o.put("album", online.optString("album", ""));
        o.put("coverUrl", online.optString("coverUrl", ""));
        String mediaKind = "bili".equals(platform) ? "mv" : online.optString("mediaKind", "audio");
        if (mediaKind.isEmpty()) mediaKind = "audio";
        o.put("mediaKind", mediaKind);
        o.put("sourceLabel", online.optString("sourceLabel", ""));
        if (online.has("previewUrl")) o.put("previewUrl", online.optString("previewUrl", ""));
        JSONObject extra = online.optJSONObject("extra");
        if (extra != null && extra.length() <= 24) o.put("extra", extra);
        JSONObject e = new JSONObject();
        e.put("id", randomId("qe-", 10));
        e.put("trackId", "online:" + platform + ":" + remoteId);
        e.put("title", o.optString("title", "在线歌曲"));
        e.put("artists", o.optJSONArray("artists"));
        e.put("mediaKind", o.optString("mediaKind", "audio"));
        e.put("online", o);
        JSONObject ktv = new JSONObject();
        ktv.put("mediaKind", o.optString("mediaKind", "audio"));
        ktv.put("vocalMode", "mixed");
        e.put("ktv", ktv);
        e.put("singer", singer == null ? "" : singer);
        e.put("priority", top ? "top" : "normal");
        e.put("state", "pending");
        e.put("addedAt", now());
        return e;
    }

    private static JSONObject playbackPublic(JSONObject r) throws Exception {
        JSONObject p = r.optJSONObject("playback");
        if (p == null) return freshPlayback();
        JSONObject o = new JSONObject();
        o.put("state", p.optString("state", "idle"));
        o.put("positionMs", p.optLong("positionMs", 0));
        o.put("durationMs", p.optLong("durationMs", 0));
        o.put("anchorAt", p.optLong("anchorAt", now()));
        o.put("vocalMode", p.optString("vocalMode", "original"));
        o.put("volume", p.optDouble("volume", 1.0));
        o.put("seekNonce", p.optLong("seekNonce", 0));
        return o;
    }

    private static JSONObject snapshot(JSONObject room, boolean includePair) throws Exception {
        JSONObject o = new JSONObject();
        o.put("id", room.optString("id", ""));
        o.put("name", room.optString("name", "KTV 房间"));
        o.put("code", room.optString("code", ""));
        o.put("revision", room.optLong("revision", 1));
        o.put("status", room.optString("status", "open"));
        o.put("hostDeviceId", room.optString("hostDeviceId", ""));
        o.put("queue", room.optJSONArray("queue") == null ? new JSONArray() : room.optJSONArray("queue"));
        JSONObject cur = room.optJSONObject("current");
        o.put("current", cur == null ? JSONObject.NULL : cur);
        o.put("playback", playbackPublic(room));
        o.put("maxQueue", room.optInt("maxQueue", MAX_QUEUE));
        o.put("danmaku", room.optJSONArray("danmaku") == null ? new JSONArray() : room.optJSONArray("danmaku"));
        o.put("danmakuSeq", room.optLong("danmakuSeq", 0));
        o.put("createdAt", room.optLong("createdAt", 0));
        o.put("expiresAt", room.optLong("expiresAt", 0));
        o.put("serverNow", now());
        if (includePair) {
            o.put("pairToken", room.optString("pairToken", ""));
            o.put("remotePath", "/ktv/remote?room=" + room.optString("id", "")
                    + "&pair=" + room.optString("pairToken", ""));
        }
        return o;
    }

    public static JSONObject createRoom(JSONObject body) throws Exception {
        synchronized (LOCK) {
            expireRooms();
            String id = randomId("room-", 8);
            String code = String.format("%06d", (int) (Math.random() * 900000) + 100000);
            JSONObject room = new JSONObject();
            room.put("id", id);
            room.put("name", body.optString("name", "Meow KTV 房间"));
            room.put("code", code);
            room.put("pairToken", randomId("pair-", 16));
            room.put("playerToken", randomId("tv-", 16));
            room.put("hostDeviceId", body.optString("hostDeviceId", ""));
            room.put("revision", 1);
            room.put("status", "open");
            room.put("queue", new JSONArray());
            room.put("current", JSONObject.NULL);
            room.put("playback", freshPlayback());
            room.put("maxQueue", Math.max(5, Math.min(200, body.optInt("maxQueue", MAX_QUEUE))));
            room.put("createdAt", now());
            room.put("expiresAt", now() + ROOM_TTL_MS);
            room.put("controllers", new JSONArray());
            room.put("seenCmds", new JSONArray());
            room.put("danmaku", new JSONArray());
            room.put("danmakuSeq", 0);
            room.put("danmakuRate", new JSONObject());
            rooms().put(id, room);
            saveRooms();
            JSONObject out = MusicLibrary.ok("room", snapshot(room, true));
            out.put("playerToken", room.optString("playerToken", ""));
            System.out.println("[ktv] room created " + id + " code=" + code);
            MusicLog.info("ktv", "room created id=" + id + " code=" + code + " maxQueue=" + room.optInt("maxQueue", MAX_QUEUE));
            MusicLog.count("ktv.room.create", true);
            return out;
        }
    }

    private static JSONObject find(String id) throws Exception {
        JSONObject r = rooms().optJSONObject(id);
        if (r == null) return null;
        if (r.optLong("expiresAt", 0) < now() || "closed".equals(r.optString("status", ""))) {
            rooms().remove(id);
            saveRooms();
            return null;
        }
        return r;
    }

    private static JSONObject auth(JSONObject room, String token) throws Exception {
        if (room == null) return null;
        if (token == null) return null;
        String t = token.trim();
        if (t.isEmpty()) return null;
        JSONObject s;
        if (t.equals(room.optString("playerToken", ""))) {
            s = new JSONObject();
            s.put("role", "player");
            s.put("token", t);
            return s;
        }
        JSONArray cs = room.optJSONArray("controllers");
        if (cs != null) {
            for (int i = 0; i < cs.length(); i++) {
                JSONObject c = cs.optJSONObject(i);
                if (c != null && t.equals(c.optString("token", ""))) {
                    s = new JSONObject();
                    s.put("role", "controller");
                    s.put("token", t);
                    s.put("name", c.optString("name", ""));
                    return s;
                }
            }
        }
        return null;
    }

    public static JSONObject getRoom(String id, String token) throws Exception {
        synchronized (LOCK) {
            JSONObject room = find(id);
            if (room == null) return MusicLibrary.err("room_not_found", "房间不存在或已关闭");
            JSONObject who = auth(room, token);
            if (who == null) return MusicLibrary.err("unauthorized", "房间令牌无效，请重新扫码");
            // TV 每 800ms 轮询一次房间；活跃房间用 GET 也续期，避免长时间只播放不点歌时过期。
            long tnow = now();
            long expires = room.optLong("expiresAt", 0);
            if (expires < tnow + ROOM_TTL_MS - 60000L) {
                room.put("expiresAt", tnow + ROOM_TTL_MS);
                saveRooms();
            }
            boolean player = "player".equals(who.optString("role", ""));
            JSONObject out = MusicLibrary.ok("room", snapshot(room, player));
            out.put("role", who.optString("role", "controller"));
            out.put("controllerName", who.optString("name", ""));
            return out;
        }
    }

    public static JSONObject pair(String id, JSONObject body) throws Exception {
        synchronized (LOCK) {
            JSONObject room = find(id);
            if (room == null) return MusicLibrary.err("room_not_found", "房间不存在或已关闭");
            String pair = body.optString("pair", "").trim();
            String code = body.optString("code", "").trim();
            boolean okPair = !pair.isEmpty() && pair.equals(room.optString("pairToken", ""));
            boolean okCode = !code.isEmpty() && code.equals(room.optString("code", ""));
            if (!okPair && !okCode) return MusicLibrary.err("pair_failed", "二维码或房间码不正确");
            JSONArray cs = room.optJSONArray("controllers");
            if (cs == null) {
                cs = new JSONArray();
                room.put("controllers", cs);
            }
            if (cs.length() >= 12) return MusicLibrary.err("room_full", "房间控制端已满（最多 12 个）");
            String token = randomId("ct-", 16);
            String name = body.optString("name", "").trim();
            if (name.isEmpty()) name = "手机" + (cs.length() + 1);
            JSONObject c = new JSONObject();
            c.put("token", token);
            c.put("name", name);
            c.put("joinedAt", now());
            cs.put(c);
            room.put("revision", room.optLong("revision", 1) + 1);
            saveRooms();
            JSONObject out = MusicLibrary.ok("room", snapshot(room, false));
            out.put("token", token);
            out.put("role", "controller");
            out.put("name", name);
            MusicLog.info("ktv", "room paired id=" + id + " name=" + name + " controllers=" + cs.length());
            MusicLog.count("ktv.room.pair", true);
            return out;
        }
    }

    /** 多人排队公平性：置顶曲保持原序，普通曲按点歌人轮转交织，避免一个人连点霸屏。 */
    private static void rebalanceQueueBySinger(JSONObject room) throws Exception {
        JSONArray q = room.optJSONArray("queue");
        if (q == null || q.length() <= 2) return;
        JSONArray top = new JSONArray();
        java.util.LinkedHashMap<String, java.util.ArrayList<JSONObject>> groups = new java.util.LinkedHashMap<>();
        for (int i = 0; i < q.length(); i++) {
            JSONObject e = q.optJSONObject(i);
            if (e == null) continue;
            if ("top".equals(e.optString("priority", "normal"))) {
                top.put(e);
                continue;
            }
            String singer = e.optString("singer", "").trim();
            if (singer.isEmpty()) singer = "公共";
            java.util.ArrayList<JSONObject> list = groups.get(singer);
            if (list == null) {
                list = new java.util.ArrayList<>();
                groups.put(singer, list);
            }
            list.add(e);
        }
        if (groups.size() <= 1) return;
        JSONArray out = new JSONArray();
        for (int i = 0; i < top.length(); i++) out.put(top.opt(i));
        int round = 0;
        boolean added;
        do {
            added = false;
            for (java.util.ArrayList<JSONObject> list : groups.values()) {
                if (round < list.size()) {
                    out.put(list.get(round));
                    added = true;
                }
            }
            round++;
        } while (added);
        room.put("queue", out);
    }

    public static JSONObject command(String id, JSONObject body, String token) throws Exception {
        synchronized (LOCK) {
            JSONObject room = find(id);
            if (room == null) return MusicLibrary.err("room_not_found", "房间不存在或已关闭");
            JSONObject who = auth(room, token);
            if (who == null) return MusicLibrary.err("unauthorized", "房间令牌无效，请重新扫码");
            String role = who.optString("role", "controller");
            String type = body.optString("type", "");
            String cmdId = body.optString("cmdId", "");
            JSONObject payload = body.optJSONObject("payload");
            if (payload == null) payload = new JSONObject();
            if (!cmdId.isEmpty()) {
                JSONArray seen = room.optJSONArray("seenCmds");
                if (seen == null) {
                    seen = new JSONArray();
                    room.put("seenCmds", seen);
                }
                for (int i = 0; i < seen.length(); i++) {
                    if (cmdId.equals(seen.optString(i, ""))) {
                        JSONObject out = MusicLibrary.ok("room", snapshot(room, "player".equals(role)));
                        out.put("duplicate", true);
                        return out;
                    }
                }
            }
            boolean changed = false;
            JSONArray queue = room.optJSONArray("queue");
            if (queue == null) {
                queue = new JSONArray();
                room.put("queue", queue);
            }
            if ("enqueue".equals(type) || "enqueue_many".equals(type)) {
                JSONArray descs = new JSONArray();
                if ("enqueue_many".equals(type)) {
                    JSONArray tracks = payload.optJSONArray("tracks");
                    if (tracks != null) {
                        descs = tracks;
                    } else {
                        JSONArray arr = payload.optJSONArray("trackIds");
                        if (arr != null) {
                            for (int i = 0; i < arr.length(); i++) {
                                JSONObject d = new JSONObject();
                                d.put("trackId", arr.optString(i, ""));
                                descs.put(d);
                            }
                        }
                    }
                } else if (payload.optJSONObject("online") != null) {
                    JSONObject d = new JSONObject();
                    d.put("online", payload.optJSONObject("online"));
                    descs.put(d);
                } else {
                    JSONObject d = new JSONObject();
                    d.put("trackId", payload.optString("trackId", ""));
                    descs.put(d);
                }
                String singer = payload.optString("singer", "");
                if (singer.isEmpty()) singer = who.optString("name", "");
                boolean top = "top".equals(payload.optString("priority", ""));
                int added = 0;
                for (int i = 0; i < descs.length(); i++) {
                    Object rawDesc = descs.opt(i);
                    String tid = "";
                    JSONObject online = null;
                    if (rawDesc instanceof String) {
                        tid = String.valueOf(rawDesc);
                    } else if (rawDesc instanceof JSONObject) {
                        JSONObject d = (JSONObject) rawDesc;
                        tid = d.optString("trackId", "").trim();
                        online = d.optJSONObject("online");
                        if (online == null && d.optJSONObject("track") != null) online = d.optJSONObject("track");
                    }
                    if (tid.isEmpty() && online == null) continue;
                    if (room.optJSONArray("queue").length() >= room.optInt("maxQueue", MAX_QUEUE)) break;
                    JSONObject entry = null;
                    if (!tid.isEmpty()) {
                        JSONObject t = MusicLibrary.findTrack(tid);
                        if (t != null) entry = newEntry(t, singer, top);
                    }
                    if (entry == null && online != null) {
                        entry = newOnlineEntry(online, singer, top);
                    }
                    if (entry == null) continue;
                    if (room.isNull("current")) {
                        entry.put("state", "playing");
                        room.put("current", entry);
                    } else if (top) {
                        JSONArray q = new JSONArray();
                        q.put(entry);
                        for (int j = 0; j < queue.length(); j++) q.put(queue.opt(j));
                        room.put("queue", q);
                        queue = q;
                    } else {
                        queue.put(entry);
                    }
                    added++;
                }
                if (added > 0) {
                    changed = true;
                    rebalanceQueueBySinger(room);
                }
                if (added == 0) {
                    MusicLog.count("ktv.enqueue", false);
                    return MusicLibrary.err("enqueue_failed", "歌曲不存在、已下架或队列已满");
                }
                MusicLog.count("ktv.enqueue", true);
                MusicLog.info("ktv", "enqueue room=" + id + " added=" + added + " by=" + singer);
            } else if ("move".equals(type)) {
                String entryId = payload.optString("entryId", payload.optString("id", ""));
                int delta = payload.optInt("delta", payload.optInt("direction", 0));
                int idx = -1;
                for (int i = 0; i < queue.length(); i++) {
                    JSONObject e = queue.optJSONObject(i);
                    if (e != null && entryId.equals(e.optString("id", ""))) {
                        idx = i;
                        break;
                    }
                }
                if (idx >= 0 && delta != 0) {
                    int target = Math.max(0, Math.min(queue.length() - 1, idx + delta));
                    if (target != idx) {
                        JSONObject moving = queue.optJSONObject(idx);
                        JSONArray next = new JSONArray();
                        for (int i = 0; i < queue.length(); i++) {
                            if (i == idx) continue;
                            next.put(queue.opt(i));
                        }
                        JSONArray ordered = new JSONArray();
                        for (int i = 0; i < next.length(); i++) {
                            if (i == target) ordered.put(moving);
                            ordered.put(next.opt(i));
                        }
                        if (target >= next.length()) ordered.put(moving);
                        room.put("queue", ordered);
                        queue = ordered;
                        changed = true;
                    }
                }
            } else if ("remove".equals(type)) {
                String entryId = payload.optString("entryId", payload.optString("id", ""));
                JSONObject cur = room.optJSONObject("current");
                if (cur != null && entryId.equals(cur.optString("id", ""))) {
                    if ("controller".equals(role)) {
                        return MusicLibrary.err("forbidden", "只能由电视端切走当前歌曲");
                    }
                    advance(room);
                    changed = true;
                } else {
                    JSONArray next = new JSONArray();
                    for (int i = 0; i < queue.length(); i++) {
                        JSONObject e = queue.optJSONObject(i);
                        if (e == null) continue;
                        if (entryId.equals(e.optString("id", ""))) {
                            changed = true;
                            continue;
                        }
                        next.put(e);
                    }
                    room.put("queue", next);
                }
            } else if ("top".equals(type)) {
                String entryId = payload.optString("entryId", payload.optString("id", ""));
                JSONArray next = new JSONArray();
                JSONObject hit = null;
                for (int i = 0; i < queue.length(); i++) {
                    JSONObject e = queue.optJSONObject(i);
                    if (e == null) continue;
                    if (entryId.equals(e.optString("id", ""))) {
                        hit = e;
                        e.put("priority", "top");
                    } else {
                        next.put(e);
                    }
                }
                if (hit != null) {
                    JSONArray ordered = new JSONArray();
                    ordered.put(hit);
                    for (int i = 0; i < next.length(); i++) ordered.put(next.opt(i));
                    room.put("queue", ordered);
                    changed = true;
                }
            } else if ("skip".equals(type) || "next".equals(type)) {
                advance(room);
                changed = true;
            } else if ("replay".equals(type)) {
                JSONObject p = room.optJSONObject("playback");
                if (p == null) p = freshPlayback();
                p.put("state", "playing");
                p.put("positionMs", 0);
                p.put("anchorAt", now());
                p.put("seekNonce", p.optLong("seekNonce", 0) + 1);
                room.put("playback", p);
                changed = true;
            } else if ("play".equals(type)) {
                JSONObject p = room.optJSONObject("playback");
                if (p == null) p = freshPlayback();
                p.put("state", "playing");
                p.put("anchorAt", now());
                room.put("playback", p);
                changed = true;
            } else if ("pause".equals(type)) {
                JSONObject p = room.optJSONObject("playback");
                if (p == null) p = freshPlayback();
                p.put("state", "paused");
                p.put("anchorAt", now());
                room.put("playback", p);
                changed = true;
            } else if ("seek".equals(type)) {
                JSONObject p = room.optJSONObject("playback");
                if (p == null) p = freshPlayback();
                long pos = Math.max(0, payload.optLong("positionMs", 0));
                p.put("positionMs", pos);
                p.put("anchorAt", now());
                p.put("seekNonce", p.optLong("seekNonce", 0) + 1);
                room.put("playback", p);
                changed = true;
            } else if ("vocal".equals(type)) {
                JSONObject p = room.optJSONObject("playback");
                if (p == null) p = freshPlayback();
                String mode = payload.optString("mode", payload.optString("vocalMode", "original"));
                if (!"accompaniment".equals(mode)) mode = "original";
                p.put("vocalMode", mode);
                room.put("playback", p);
                changed = true;
            } else if ("volume".equals(type)) {
                JSONObject p = room.optJSONObject("playback");
                if (p == null) p = freshPlayback();
                double v = payload.optDouble("volume", 1.0);
                if (v < 0) v = 0;
                if (v > 1) v = 1;
                p.put("volume", v);
                room.put("playback", p);
                changed = true;
            } else if ("clear".equals(type)) {
                room.put("queue", new JSONArray());
                changed = true;
            } else if ("state".equals(type)) {
                // TV 回报实际播放状态；state 回报是热路径（每 1.5~3s 一次），
                // 晚到的旧曲目 ended 不能让宿主把下一首也 advance 掉。
                JSONObject curNow = room.optJSONObject("current");
                String reportEntryId = payload.optString("entryId", "");
                if (!reportEntryId.isEmpty()
                        && (curNow == null || !reportEntryId.equals(curNow.optString("id", "")))) {
                    changed = false;
                } else {
                    JSONObject p = room.optJSONObject("playback");
                    if (p == null) p = freshPlayback();
                    String st = payload.optString("state", p.optString("state", "idle"));
                    p.put("state", st);
                    p.put("positionMs", Math.max(0, payload.optLong("positionMs", p.optLong("positionMs", 0))));
                    if (payload.has("durationMs")) p.put("durationMs", Math.max(0, payload.optLong("durationMs", 0)));
                    p.put("anchorAt", now());
                    if (payload.has("vocalMode")) p.put("vocalMode", payload.optString("vocalMode", "original"));
                    room.put("playback", p);
                    if ("playing".equals(st) && curNow != null) {
                        try { KtvLibrary.addHistory(curNow, curNow.optString("id", "")); } catch (Exception ignored) {}
                    }
                    if ("ended".equals(st)) {
                        advance(room);
                    }
                    changed = true;
                }
            } else if ("danmaku".equals(type)) {
                String text = sanitizeDanmakuText(payload.optString("text", ""));
                if (text.isEmpty()) {
                    MusicLog.count("ktv.danmaku", false);
                    return MusicLibrary.err("danmaku_empty", "请输入弹幕内容");
                }
                if (text.codePointCount(0, text.length()) > MAX_DANMAKU_CHARS) {
                    MusicLog.count("ktv.danmaku", false);
                    return MusicLibrary.err("danmaku_too_long", "弹幕最多 " + MAX_DANMAKU_CHARS + " 个字");
                }
                String tokenKey = who.optString("token", "");
                JSONObject rate = room.optJSONObject("danmakuRate");
                if (rate == null || rate.length() > 32) {
                    rate = new JSONObject();
                    room.put("danmakuRate", rate);
                }
                long tnow = now();
                long last = rate.optLong(tokenKey, 0);
                if (tnow - last < DANMAKU_COOLDOWN_MS) {
                    MusicLog.count("ktv.danmaku", false);
                    return MusicLibrary.err("danmaku_too_fast", "弹幕发得太快了，歇一下再发");
                }
                rate.put(tokenKey, tnow);
                String color = normalizeDanmakuColor(payload.optString("color", "#ffffff"));
                String style = normalizeDanmakuStyle(payload.optString("style", "scroll"));
                String size = "large".equals(payload.optString("size", "normal")) ? "large" : "normal";
                long seq = room.optLong("danmakuSeq", 0) + 1;
                room.put("danmakuSeq", seq);
                JSONArray dm = room.optJSONArray("danmaku");
                if (dm == null) {
                    dm = new JSONArray();
                    room.put("danmaku", dm);
                }
                JSONObject msg = new JSONObject();
                msg.put("id", "dm-" + seq);
                msg.put("seq", seq);
                msg.put("at", tnow);
                msg.put("text", text);
                msg.put("color", color);
                msg.put("style", style);
                msg.put("size", size);
                String sender = who.optString("name", "");
                msg.put("sender", sender.isEmpty() ? ("player".equals(role) ? "电视" : "") : sender);
                dm.put(msg);
                while (dm.length() > MAX_DANMAKU) dm.remove(0);
                JSONObject dmCur = room.optJSONObject("current");
                KtvLibrary.addComment(msg, id, dmCur == null ? "" : dmCur.optString("title", ""));
                changed = true;
                MusicLog.count("ktv.danmaku", true);
                MusicLog.info("ktv", "danmaku room=" + id + " seq=" + seq + " style=" + style
                        + " size=" + size + " by=" + msg.optString("sender", "") + " len=" + text.length());
            } else if ("rename".equals(type)) {
                String name = payload.optString("name", "").trim();
                if (!name.isEmpty()) {
                    room.put("name", name);
                    changed = true;
                }
            } else {
                return MusicLibrary.err("unknown_command", "未知房间命令：" + type);
            }
            if (!cmdId.isEmpty()) {
                JSONArray seen = room.optJSONArray("seenCmds");
                if (seen == null) {
                    seen = new JSONArray();
                    room.put("seenCmds", seen);
                }
                seen.put(cmdId);
                while (seen.length() > 80) seen.remove(0);
            }
            if (changed) {
                room.put("revision", room.optLong("revision", 1) + 1);
                if (!"state".equals(type)) {
                    MusicLog.info("ktv", "command room=" + id + " type=" + type + " role=" + role
                            + " cmd=" + (cmdId.isEmpty() ? "-" : cmdId));
                }
            }
            room.put("expiresAt", now() + ROOM_TTL_MS);
            saveRooms();
            JSONObject out = MusicLibrary.ok("room", snapshot(room, "player".equals(role)));
            out.put("changed", changed);
            if ("controller".equals(role) && changed) {
                // 给 TV 大屏的可见反馈：手机刚刚做了什么（由 TV 快照轮询显示）
                String msg = feedbackText(type, payload);
                if (!msg.isEmpty()) {
                    JSONArray notes = room.optJSONArray("notes");
                    if (notes == null) {
                        notes = new JSONArray();
                        room.put("notes", notes);
                    }
                    JSONObject note = new JSONObject();
                    note.put("at", now());
                    note.put("text", msg);
                    notes.put(note);
                    while (notes.length() > 5) notes.remove(0);
                    out.put("room", snapshotWithNotes(room, false));
                }
            }
            return out;
        }
    }

    private static JSONObject snapshotWithNotes(JSONObject room, boolean pair) throws Exception {
        JSONObject s = snapshot(room, pair);
        s.put("notes", room.optJSONArray("notes") == null ? new JSONArray() : room.optJSONArray("notes"));
        return s;
    }

    private static String feedbackText(String type, JSONObject payload) throws Exception {
        if ("enqueue".equals(type)) {
            JSONObject online = payload.optJSONObject("online");
            if (online != null) {
                String title = online.optString("title", "");
                return title.isEmpty() ? "手机端已点歌" : "手机端已点歌：" + title;
            }
            JSONObject t = MusicLibrary.findTrack(payload.optString("trackId", ""));
            return t == null ? "手机端已点歌" : "手机端已点歌：" + t.optString("title", "");
        }
        if ("enqueue_many".equals(type)) {
            JSONArray a = payload.optJSONArray("trackIds");
            if (a == null) a = payload.optJSONArray("tracks");
            return "手机端批量点歌 " + (a == null ? 0 : a.length()) + " 首";
        }
        if ("top".equals(type)) return "手机端已置顶歌曲";
        if ("remove".equals(type)) return "手机端已移除歌曲";
        if ("move".equals(type)) return "手机端已调整队列顺序";
        if ("skip".equals(type) || "next".equals(type)) return "手机端已切歌";
        if ("replay".equals(type)) return "手机端已重唱";
        if ("pause".equals(type)) return "手机端已暂停";
        if ("play".equals(type)) return "手机端已继续播放";
        if ("vocal".equals(type)) {
            return "accompaniment".equals(payload.optString("mode", payload.optString("vocalMode", "")))
                    ? "手机端已切换伴奏" : "手机端已切换原唱";
        }
        return "";
    }

    private static String sanitizeDanmakuText(String raw) {
        String s = raw == null ? "" : raw;
        StringBuilder sb = new StringBuilder();
        boolean lastSpace = true;
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            if (c == '\n' || c == '\r' || c == '\t') c = ' ';
            if (c < 32 || c == 127) continue;
            if (Character.isWhitespace(c)) {
                if (!lastSpace) {
                    sb.append(' ');
                    lastSpace = true;
                }
            } else {
                sb.append(c);
                lastSpace = false;
            }
        }
        return sb.toString().trim();
    }

    private static String normalizeDanmakuColor(String raw) {
        String c = raw == null ? "" : raw.trim();
        if (c.matches("^#[0-9a-fA-F]{6}$")) return c.toLowerCase();
        return "#ffffff";
    }

    private static String normalizeDanmakuStyle(String raw) {
        String s = raw == null ? "" : raw.trim().toLowerCase();
        if ("top".equals(s) || "bottom".equals(s)) return s;
        return "scroll";
    }

    private static void advance(JSONObject room) throws Exception {
        JSONObject cur = room.optJSONObject("current");
        if (cur != null) cur.put("state", "done");
        JSONArray queue = room.optJSONArray("queue");
        if (queue != null && queue.length() > 0) {
            JSONObject next = queue.optJSONObject(0);
            if (next != null) next.put("state", "playing");
            room.put("current", next);
            JSONArray rest = new JSONArray();
            for (int i = 1; i < queue.length(); i++) rest.put(queue.opt(i));
            room.put("queue", rest);
            MusicLog.info("ktv", "advance room=" + room.optString("id", "") + " next="
                    + (next == null ? "" : next.optString("title", "")));
        } else {
            room.put("current", JSONObject.NULL);
            MusicLog.info("ktv", "advance room=" + room.optString("id", "") + " queue empty");
        }
        room.put("playback", freshPlayback());
    }

    public static JSONObject snapshotForPoll(String id, String token) throws Exception {
        synchronized (LOCK) {
            JSONObject room = find(id);
            if (room == null) return MusicLibrary.err("room_not_found", "房间不存在或已关闭");
            JSONObject who = auth(room, token);
            if (who == null) return MusicLibrary.err("unauthorized", "房间令牌无效，请重新扫码");
            boolean player = "player".equals(who.optString("role", ""));
            JSONObject out = MusicLibrary.ok("room", snapshotWithNotes(room, player));
            out.put("role", who.optString("role", "controller"));
            out.put("serverNow", now());
            return out;
        }
    }

    public static JSONObject closeRoom(String id, String token) throws Exception {
        synchronized (LOCK) {
            JSONObject room = find(id);
            if (room == null) return MusicLibrary.err("room_not_found", "房间不存在或已关闭");
            JSONObject who = auth(room, token);
            if (who == null) return MusicLibrary.err("unauthorized", "房间令牌无效");
            if (!"player".equals(who.optString("role", ""))) {
                return MusicLibrary.err("forbidden", "只有电视播放端可以关闭房间");
            }
            room.put("status", "closed");
            rooms().remove(id);
            saveRooms();
            MusicLog.info("ktv", "room closed id=" + id);
            return MusicLibrary.ok("closed", true);
        }
    }

    public static JSONArray listRooms() throws Exception {
        synchronized (LOCK) {
            expireRooms();
            JSONArray out = new JSONArray();
            Iterator<String> it = rooms().keys();
            while (it.hasNext()) {
                JSONObject r = rooms().optJSONObject(it.next());
                if (r == null) continue;
                JSONObject s = snapshot(r, false);
                out.put(s);
            }
            return out;
        }
    }
}