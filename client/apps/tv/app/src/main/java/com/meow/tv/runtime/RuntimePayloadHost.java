package com.meow.tv.runtime;

import android.content.Context;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.util.Enumeration;
import java.util.HashMap;
import java.util.Map;
import java.util.zip.ZipEntry;
import java.util.zip.ZipFile;
import java.util.zip.ZipInputStream;

/**
 * TV 可下载载荷（danmu_api / 红果+B 站脚本引擎）的落盘、选版与回滚。
 *
 * <p><b>为什么载荷要和运行时模块分开</b>：模块是"通用 node 运行时"（~50MB，按 ABI），
 * 载荷是可替换的业务代码。分开之后换弹幕或换红果/B 站引擎不用重装 50MB 的模块，
 * 也不用为一个 JS 修复重发整个 APK。
 *
 * <p><b>目录约定</b>：{@code files/<rootDir>/<version>/} + 一个 {@code current}
 * 文本指针，外加 {@code previous} 记录上一版用于回滚。选版只认指针，不扫目录 ——
 * 扫目录在"两个版本同时存在"时会选错。
 *
 * <p><b>为什么解压要先落 tmp 再改名</b>：解压中断（TV 断电/进程被杀）会留下半个目录，
 * 直接当版本目录用会让 node 起不来且看起来像"载荷坏了"。先解到 {@code <ver>.tmp}，
 * 校验入口文件齐全后再原子改名。
 */
public final class RuntimePayloadHost {

    /** packages.json 里 TV 弹幕载荷的条目 id。与 PC 的 danmu-api 是同一个资产。 */
    public static final String PKG_ID = "danmu-payload";

    /** packages.json 里红果/B 站引擎载荷的条目 id。 */
    public static final String ENGINES_ID = "drpy-engines";

    /**
     * 一种载荷的约定：清单 id、应用私有根目录、至少要有的入口文件。
     * 入口文件同时用来判断已落盘的版本是否完整（断电/解压损坏时自动回退上一版/APK）。
     */
    public static final class Spec {
        public final String id;
        public final String rootDir;
        public final String[] entries;

        Spec(String id, String rootDir, String[] entries) {
            this.id = id;
            this.rootDir = rootDir;
            this.entries = entries;
        }
    }

    private static final Spec DANMU = new Spec(
            PKG_ID,
            "danmu-payload",
            new String[]{"danmu_api/server.js"});

    private static final Spec ENGINES = new Spec(
            ENGINES_ID,
            "drpy-engines-payload",
            new String[]{
                    "bili-engine.js",
                    "bili-host.js",
                    "bili-api.js",
                    "hongguo-cms.js",
                    "hongguo/server/src/service/client.js",
                    "hongguo/server/src/service/stream.js",
                    "sync-http.js",
                    "sync-http-worker.js"
            });

    private static final Map<String, Spec> SPECS = new HashMap<>();

    static {
        SPECS.put(DANMU.id, DANMU);
        SPECS.put(ENGINES.id, ENGINES);
    }

    private RuntimePayloadHost() {
    }

    /** 只接受内置载荷 id，防止桥方法被当成"解压任意目录"的入口。 */
    private static Spec requireSpec(String id) {
        Spec s = SPECS.get(id == null ? "" : id.trim());
        if (s == null) throw new IllegalArgumentException("未知载荷类型：" + id);
        return s;
    }

    public static boolean isKnownId(String id) {
        return id != null && SPECS.containsKey(id.trim());
    }

    public static File root(Context ctx) {
        return root(ctx, PKG_ID);
    }

    public static File root(Context ctx, String id) {
        return new File(ctx.getFilesDir(), requireSpec(id).rootDir);
    }

    /** 已安装版本；没有/不完整返回空串。 */
    public static String installedVersion(Context ctx) {
        return installedVersion(ctx, PKG_ID);
    }

    public static String installedVersion(Context ctx, String id) {
        File dir = currentDir(ctx, id);
        if (dir == null) return "";
        return dir.getName();
    }

    /** 当前版本的载荷目录；未安装或入口缺失返回 null（调用方按"回退 assets/APK"处理）。 */
    public static File currentDir(Context ctx) {
        return currentDir(ctx, PKG_ID);
    }

    public static File currentDir(Context ctx, String id) {
        try {
            Spec spec = requireSpec(id);
            File root = new File(ctx.getFilesDir(), spec.rootDir);
            String cur = readPointer(root, "current");
            if (cur != null) {
                File dir = new File(root, cur);
                if (isComplete(dir, spec)) return dir;
            }
            // 当前版不完整（解压损坏/被清文件）：尝试上一版自动回滚，仍缺则返回 null
            // 让调用方回退到 APK 自带 assets，不能拿坏目录把 node 起崩。
            String prev = readPointer(root, "previous");
            if (prev != null && !prev.equals(cur)) {
                File dir = new File(root, prev);
                if (isComplete(dir, spec)) {
                    android.util.Log.w("MeowNode", "payload " + spec.id
                            + " current invalid, fallback to previous " + prev);
                    return dir;
                }
            }
            return null;
        } catch (Throwable t) {
            android.util.Log.w("MeowNode", "payload currentDir failed: " + t);
            return null;
        }
    }

    /** 可用于回滚的上一版版本号；没有返回空串。 */
    public static String previousVersion(Context ctx, String id) {
        try {
            Spec spec = requireSpec(id);
            File root = new File(ctx.getFilesDir(), spec.rootDir);
            String cur = readPointer(root, "current");
            String prev = readPointer(root, "previous");
            if (prev != null && !prev.equals(cur) && isComplete(new File(root, prev), spec)) {
                return prev;
            }
            // 只有一次载荷更新时没有 previous 目录：把 APK 随包版本当成可回滚目标，
            // 否则用户装了第一版坏载荷就只剩重装 APK 一条路（界面文案承诺可回滚）。
            if (cur != null && isComplete(new File(root, cur), spec)) {
                String bundled = bundledVersion(ctx, id);
                if (!bundled.isEmpty() && !bundled.equals(cur)) return bundled;
            }
            return "";
        } catch (Throwable t) {
            return "";
        }
    }

    /** 各载荷在 APK 内的随包兜底版本；没有随包版本的载荷返回空串。 */
    private static String bundledVersion(Context ctx, String id) {
        if (ENGINES_ID.equals(id)) return bundledEnginesVersion(ctx);
        return "";
    }

    /**
     * APK 自带 drpy 引擎的版本（读 assets/node-payload-drpy.zip 里的
     * {@code engines-version.txt}）。设置页在 NodeService 尚未 boot 时也要显示
     * 当前版本并比对更新，不能只依赖进程启动后写的状态文件。
     */
    public static String bundledEnginesVersion(Context ctx) {
        try (ZipInputStream zin = new ZipInputStream(
                ctx.getAssets().open("node-payload-drpy.zip"))) {
            ZipEntry e;
            byte[] buf = new byte[64];
            while ((e = zin.getNextEntry()) != null) {
                if (!"engines-version.txt".equals(e.getName())) continue;
                int n = zin.read(buf);
                if (n <= 0) return "";
                return new String(buf, 0, n, "UTF-8").trim();
            }
        } catch (Throwable ignored) {
            /* 老 APK 没有标记文件：返回空串，界面仍可用状态文件里的 bundled 值 */
        }
        return "";
    }

    /**
     * 从 packages.json 里挑载荷条目。
     *
     * <p>platform 必须含 {@code android}（不带 ABI：载荷是纯 JS，与架构无关）。
     * 缺 platform 一律不放行 —— 与模块同一套"宁可报错也不装错包"的口径。
     */
    public static JSONObject pick(String packagesJson) throws Exception {
        return pick(packagesJson, PKG_ID);
    }

    public static JSONObject pick(String packagesJson, String id) throws Exception {
        Spec spec = requireSpec(id);
        JSONObject root = new JSONObject(packagesJson);
        JSONObject pkgs = root.optJSONObject("packages");
        if (pkgs == null) throw new Exception("清单里没有 packages");
        JSONObject o = pkgs.optJSONObject(spec.id);
        if (o == null) throw new Exception("清单里没有 " + spec.id + "（请先更新应用）");
        JSONArray arr = o.optJSONArray("platform");
        boolean android = false;
        if (arr != null) {
            for (int i = 0; i < arr.length(); i++) {
                if ("android".equalsIgnoreCase(arr.optString(i, ""))) { android = true; break; }
            }
        }
        if (!android) throw new Exception("清单里的 " + spec.id + " 不含 android 平台");
        if (o.optString("url", "").isEmpty() || o.optString("sha256", "").isEmpty()) {
            throw new Exception("清单该条目缺 url/sha256");
        }
        JSONObject out = new JSONObject(o.toString());
        out.put("id", spec.id);
        return out;
    }

    /**
     * 把已下载且已通过 sha256 校验的 zip 装成当前版本。
     *
     * @return 装好的版本号；失败抛异常（消息直接给用户看）
     */
    public static String apply(Context ctx, File zip, String version) throws Exception {
        return apply(ctx, PKG_ID, zip, version);
    }

    public static String apply(Context ctx, String id, File zip, String version) throws Exception {
        Spec spec = requireSpec(id);
        if (zip == null || !zip.isFile()) throw new Exception("下载文件不存在");
        String ver = version == null ? "" : version.trim();
        if (ver.isEmpty() || ver.contains("/") || ver.contains("..")) throw new Exception("版本号非法");

        File rootDir = new File(ctx.getFilesDir(), spec.rootDir);
        if (!rootDir.isDirectory() && !rootDir.mkdirs() && !rootDir.isDirectory()) {
            throw new Exception("无法创建载荷目录");
        }
        String oldCur = readPointer(rootDir, "current");
        String oldPrev = readPointer(rootDir, "previous");
        File tmp = new File(rootDir, ver + ".tmp");
        deleteTree(tmp);
        if (!tmp.mkdirs() && !tmp.isDirectory()) throw new Exception("无法创建临时目录");

        try {
            unzip(zip, tmp);
            if (!isComplete(tmp, spec)) {
                throw new Exception("载荷不完整（缺 " + spec.id + " 必需文件）");
            }
            File dst = new File(rootDir, ver);
            // 要覆盖同一版本时先删旧目录；如果它正好是上一版，保留回滚指针也没意义，
            // 后面按 oldCur / oldPrev 重新判断，避免 previous 指向刚删掉的目录。
            deleteTree(dst);
            if (!tmp.renameTo(dst)) throw new Exception("落位失败（rename）");

            // 只有「切换到一个不同版本」才把旧 current 记为 previous；同版本重装不污染回滚位。
            if (oldCur != null && !oldCur.equals(ver) && isComplete(new File(rootDir, oldCur), spec)) {
                writeText(new File(rootDir, "previous"), oldCur);
            } else if (oldPrev != null && oldPrev.equals(ver)) {
                // 覆盖了当前 previous 指向的版本：把旧 current 挪回 previous（若存在）
                if (oldCur != null && !oldCur.equals(ver) && isComplete(new File(rootDir, oldCur), spec)) {
                    writeText(new File(rootDir, "previous"), oldCur);
                } else {
                    deleteQuiet(new File(rootDir, "previous"));
                }
            }
            writeText(new File(rootDir, "current"), ver);
            String keepPrev = readPointer(rootDir, "previous");
            prune(rootDir, ver, keepPrev);
            return ver;
        } finally {
            deleteTree(tmp);
        }
    }

    /**
     * 回滚到上一版（例如新版引擎/弹幕起不来时）。交换 current/previous 指针并返回恢复的版本号。
     * 只有一次载荷更新、没有 previous 目录时，删掉 current 让它回落到 APK 随包版本。
     */
    public static String rollback(Context ctx, String id) throws Exception {
        Spec spec = requireSpec(id);
        File rootDir = new File(ctx.getFilesDir(), spec.rootDir);
        String cur = readPointer(rootDir, "current");
        String prev = readPointer(rootDir, "previous");
        if (prev == null || prev.equals(cur)) {
            String bundled = cur == null ? "" : bundledVersion(ctx, id);
            if (!bundled.isEmpty() && !bundled.equals(cur)
                    && isComplete(new File(rootDir, cur), spec)) {
                deleteTree(new File(rootDir, cur));
                writeText(new File(rootDir, "current"), "");
                deleteQuiet(new File(rootDir, "previous"));
                return bundled;
            }
            throw new Exception("没有可回滚的上一版");
        }
        File prevDir = new File(rootDir, prev);
        if (!isComplete(prevDir, spec)) throw new Exception("上一版载荷不完整，无法回滚");
        writeText(new File(rootDir, "previous"), cur == null ? "" : cur);
        writeText(new File(rootDir, "current"), prev);
        return prev;
    }

    // ---------------------------------------------------------------- 内部

    private static String readPointer(File root, String name) {
        try {
            File f = new File(root, name);
            if (!f.isFile()) return null;
            byte[] b = new byte[(int) Math.min(f.length(), 128)];
            try (InputStream in = new FileInputStream(f)) {
                int n = in.read(b);
                if (n <= 0) return null;
            }
            String ver = new String(b, 0, b.length, "UTF-8").trim();
            if (ver.isEmpty() || ver.contains("/") || ver.contains("..")) return null;
            return ver;
        } catch (Throwable t) {
            return null;
        }
    }

    private static boolean isComplete(File dir, Spec spec) {
        if (dir == null || !dir.isDirectory()) return false;
        for (String rel : spec.entries) {
            if (!new File(dir, rel).isFile()) return false;
        }
        return true;
    }

    /** 解压；拒绝 `../` 之类的越界条目（zip slip）。 */
    private static void unzip(File zip, File dst) throws Exception {
        String base = dst.getCanonicalPath() + File.separator;
        try (ZipFile zf = new ZipFile(zip)) {
            Enumeration<? extends ZipEntry> en = zf.entries();
            byte[] buf = new byte[8192];
            while (en.hasMoreElements()) {
                ZipEntry e = en.nextElement();
                String name = e.getName();
                if (name == null || name.isEmpty()) continue;
                File out = new File(dst, name);
                String canon = out.getCanonicalPath();
                if (!canon.startsWith(base)) throw new Exception("载荷里有越界路径：" + name);
                if (e.isDirectory()) {
                    //noinspection ResultOfMethodCallIgnored
                    out.mkdirs();
                    continue;
                }
                File parent = out.getParentFile();
                if (parent != null && !parent.isDirectory() && !parent.mkdirs() && !parent.isDirectory()) {
                    throw new Exception("无法创建目录：" + parent.getName());
                }
                try (InputStream in = zf.getInputStream(e);
                     FileOutputStream os = new FileOutputStream(out)) {
                    int n;
                    while ((n = in.read(buf)) > 0) os.write(buf, 0, n);
                }
            }
        }
    }

    private static void writeText(File f, String text) throws Exception {
        try (FileOutputStream os = new FileOutputStream(f)) {
            os.write(text.getBytes("UTF-8"));
        }
    }

    private static void deleteQuiet(File f) {
        //noinspection ResultOfMethodCallIgnored
        f.delete();
    }

    /** 保留当前版本和上一版（供回滚），其余历史版本/半成品删掉。 */
    private static void prune(File rootDir, String keep, String keepPrev) {
        File[] fs = rootDir.listFiles();
        if (fs == null) return;
        for (File f : fs) {
            if (!f.isDirectory()) continue;
            if (keep.equals(f.getName())) continue;
            if (keepPrev != null && !keepPrev.isEmpty() && keepPrev.equals(f.getName())) continue;
            deleteTree(f);
        }
    }

    private static void deleteTree(File f) {
        if (f == null || !f.exists()) return;
        if (f.isDirectory()) {
            File[] fs = f.listFiles();
            if (fs != null) for (File c : fs) deleteTree(c);
        }
        //noinspection ResultOfMethodCallIgnored
        f.delete();
    }
}