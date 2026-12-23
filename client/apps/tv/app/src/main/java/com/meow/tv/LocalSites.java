package com.meow.tv;

import android.content.Context;
import android.content.SharedPreferences;
import android.util.Log;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.StandardCopyOption;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * 端上站点视图：哪些站点由本地 jar / 脚本执行。
 *
 * <p><b>数据归属（单一真源）</b>：
 * <ul>
 *   <li>{@code files/gateway/config.sites.json} 是唯一权威配置（与 ApiServer 共用）</li>
 *   <li>本类内存里的 {@code TABLE} 是从这份配置解析出来的「可本地执行」投影</li>
 *   <li>SharedPreferences 里的旧 {@code sites} 只用于老版本升级迁移，不再作为真源</li>
 * </ul>
 *
 * <p>投影规则：配置里的 {@code csp_ + jar} 站点、{@code .js/.mjs} 脚本，以及
 * 配置里的 {@code _bundledSites}（内置 dex jar 兜底站）会被投影成本地表。
 * 替换导入会重建整张表，不再出现旧站只增不减、拖慢后续重启的问题。
 */
public final class LocalSites {

    private static final String PREF = "meow_tv_sites";
    /** 旧版本缓存键：仅用于一次性迁移，不再作为持久真源。 */
    private static final String LEGACY_KEY = "sites";
    /** 旧桥导入的原始配置键：仅用于迁移兼容。 */
    private static final String LEGACY_RAW = "config_raw";
    private static final String TAG = "MeowSites";

    private static final String GATEWAY_DIR = "gateway";
    private static final String CONFIG_NAME = "config.sites.json";
    private static final String BACKUP_NAME = "config.sites.json.bak";
    private static final String BUNDLED_FIELD = "_bundledSites";

    /** 一个本地执行的站点 */
    static final class Site {
        String key = "";       // 路由用的名字（/api/{key}/home）
        String name = "";      // 显示名
        String api = "";       // csp_Xxx（jar 站）/ http…js（脚本站）
        String jar = "";       // jar 地址（不含 ;md5;）
        String md5 = "";       // 期望 md5，空 = 不校验
        String ext = "";       // 站点 ext（spider 的 init 参数）
        /**
         * 脚本地址（.js）。与 {@link #jar} 二选一：
         * 有 js 走内置 QuickJS，有 jar 走 DexClassLoader。
         */
        String js = "";
    }

    private static final Map<String, Site> TABLE = new LinkedHashMap<>();
    private static volatile boolean loaded;
    private static volatile String loadedSig = "";

    private LocalSites() {
    }

    /** 兼容旧调用：按需从权威配置刷新投影。 */
    static synchronized void load(Context ctx) {
        if (ctx == null) return;
        String sig = fileSig(configFile(ctx));
        if (loaded && sig.equals(loadedSig)) return;
        reloadFromConfig(ctx);
    }

    /** 强制从权威配置重建端上投影（不看 mtime 缓存）。 */
    static synchronized void reloadFromConfig(Context ctx) {
        if (ctx == null) return;
        LinkedHashMap<String, Site> next = new LinkedHashMap<>();
        ImportResult r = new ImportResult();
        boolean ok = false;
        try {
            JSONObject cfg = readConfigJson(ctx);
            if (cfg != null) {
                /*
                 * 升级迁移：syncConfigFile 会给全新安装写一个 {} 空壳；
                 * 如果老版本只留下了 SharedPreferences 的 sites（没有真正配置），
                 * 一次性迁到 _bundledSites 并原子写盘，之后清掉旧 key。
                 */
                boolean emptyShell = !cfg.has("sites") && !cfg.has(BUNDLED_FIELD);
                if (emptyShell) {
                    JSONObject legacy = legacyConfigFromPrefs(ctx);
                    if (legacy != null) {
                        if (legacy.has("sites")) {
                            cfg.put("sites", legacy.optJSONArray("sites"));
                        }
                        if (legacy.has(BUNDLED_FIELD)) {
                            cfg.put(BUNDLED_FIELD, legacy.optJSONArray(BUNDLED_FIELD));
                        }
                        for (String table : TABLES_TO_SEED) {
                            if (!cfg.has(table) && legacy.has(table)) {
                                cfg.put(table, legacy.optJSONArray(table));
                            }
                        }
                        if (cfg.has("sites") || cfg.has(BUNDLED_FIELD)) {
                            writeConfigFile(ctx, cfg.toString(), false);
                            clearLegacyPrefs(ctx);
                        }
                    }
                }
                String base = cfg.optString("_activeUrl", "");
                parseSitesInto(cfg, base, next, r);
                appendBundled(cfg, next);
                ok = true;
            } else {
                JSONObject legacy = legacyConfigFromPrefs(ctx);
                if (legacy != null) {
                    parseSitesInto(legacy, "", next, r);
                    ok = true;
                    // 有能力写盘时把迁移结果落成唯一真源；失败仍保留内存投影
                    JSONObject migrated = new JSONObject();
                    if (legacy.has("sites")) migrated.put("sites", legacy.optJSONArray("sites"));
                    else migrated.put("sites", new JSONArray());
                    if (legacy.has(BUNDLED_FIELD)) {
                        migrated.put(BUNDLED_FIELD, legacy.optJSONArray(BUNDLED_FIELD));
                    }
                    for (String table : TABLES_TO_SEED) {
                        if (legacy.has(table)) migrated.put(table, legacy.optJSONArray(table));
                    }
                    if (writeConfigFile(ctx, migrated.toString(), false)) clearLegacyPrefs(ctx);
                }
            }
        } catch (Throwable t) {
            Log.w(TAG, "reloadFromConfig failed: " + t.getClass().getSimpleName());
        }
        commitProjection(ctx, next, false);
        loaded = true;
        loadedSig = fileSig(configFile(ctx));
        if (ok) {
            try {
                if (ctx != null) LocalDns.applyStored(ctx);
            } catch (Throwable ignored) {
            }
        }
    }

    private static void clearLegacyPrefs(Context ctx) {
        try {
            ctx.getSharedPreferences(PREF, Context.MODE_MULTI_PROCESS)
                    .edit().remove(LEGACY_KEY).remove(LEGACY_RAW).commit();
        } catch (Throwable ignored) {
        }
    }

    /**
     * 投影提交：清旧 host 映射，再登记新站点对应的 jar。
     *
     * <p>必须按顺序：先清旧 loader/SITE_JAR，再登记新表；反过来会把刚登记的
     * 多包映射抹掉（历史实测）。冷启动只清内存映射，不删已下载的 jar；
     * 导入新配置时 wipeJarFiles=true 清掉旧源包缓存。
     */
    private static void commitProjection(Context ctx, Map<String, Site> next, boolean wipeJarFiles) {
        synchronized (TABLE) {
            if (wipeJarFiles) LocalSpiderHost.clear(ctx);
            else LocalSpiderHost.resetMemory();
            TABLE.clear();
            TABLE.putAll(next);
            for (Site s : TABLE.values()) {
                if (s.jar != null && !s.jar.isEmpty()) {
                    registerSiteJar(s.key, s.jar, s.md5);
                }
            }
        }
    }

    /** 兼容旧测试/旧调用：登记站点所属 jar（委托给 LocalSpiderHost）。 */
    private static void registerSiteJar(String key, String jar, String md5) {
        LocalSpiderHost.registerSiteJar(key, jar, md5);
    }

    /** 兼容旧接口：真源是 config.sites.json，不再把端上表另存一份 SharedPreferences。 */
    static synchronized void save(Context ctx) {
        // 单一真源：不写第二份持久化数据。
    }

    private static JSONObject legacyConfigFromPrefs(Context ctx) {
        try {
            SharedPreferences sp = ctx.getSharedPreferences(PREF, Context.MODE_MULTI_PROCESS);
            String raw = sp.getString(LEGACY_KEY, "");
            if (raw == null || raw.isEmpty()) {
                raw = sp.getString(LEGACY_RAW, "");
                if (raw != null && !raw.isEmpty()) {
                    JSONObject cfg = new JSONObject(raw);
                    return cfg;
                }
                return null;
            }
            JSONArray arr = new JSONArray(raw);
            if (arr.length() == 0) return null;
            JSONObject cfg = new JSONObject();
            cfg.put(BUNDLED_FIELD, arr);
            return cfg;
        } catch (Throwable t) {
            Log.w(TAG, "legacy prefs parse failed", t);
            return null;
        }
    }

    static Site get(String key) {
        synchronized (TABLE) {
            return TABLE.get(key);
        }
    }

    /** 全部站点（类加载钩子按需准备 jar 时遍历用）。 */
    static java.util.List<Site> all() {
        synchronized (TABLE) {
            return new java.util.ArrayList<>(TABLE.values());
        }
    }

    static int size() {
        synchronized (TABLE) {
            return TABLE.size();
        }
    }

    /**
     * 从一份 CatVod 配置投影出"本机能执行"的站点。
     *
     * <p>保留这个入口兼容旧调用；新代码应优先走 {@link #importConfig} / 
     * {@link #applyConfigProjection}，统一以 config.sites.json 为真源。
     */
    static ImportResult importFrom(Context ctx, String configJson, String configBase) {
        return importFrom(ctx, configJson, configBase, false);
    }

    static ImportResult importFrom(Context ctx, String configJson, String configBase, boolean replace) {
        ImportResult r = new ImportResult();
        configBase = core.ConfigText.idnUrl(configBase);
        try {
            JSONObject cfg = new JSONObject(configJson);
            LinkedHashMap<String, Site> parsed = new LinkedHashMap<>();
            parseSitesInto(cfg, configBase, parsed, r);
            if (r.total == 0 && r.message != null && !r.message.isEmpty()) {
                return r;
            }
            LinkedHashMap<String, Site> next = new LinkedHashMap<>();
            if (!replace) {
                synchronized (TABLE) {
                    next.putAll(TABLE);
                }
            }
            next.putAll(parsed);
            appendBundled(cfg, next);
            commitProjection(ctx, next, true);
            LocalDns.apply(cfg);
            r.ok = true;
            r.message = "已导入 " + r.imported + "/" + r.total + " 站";
        } catch (Throwable t) {
            r.ok = false;
            r.message = "配置解析失败：" + t.getClass().getSimpleName();
        }
        return r;
    }

    /**
     * 从一份完整配置文本重建端上投影（网关 HTTP 导入 / 手动恢复配置共用）。
     *
     * <p>不写 config.sites.json：调用方（ApiServer / LocalSites.importConfig）
     * 已经负责原子写盘；这里只把权威配置投影到端上执行表。
     */
    static ImportResult applyConfigProjection(Context ctx, String rawConfigJson, String configBase, boolean replace) {
        ImportResult r = new ImportResult();
        if (ctx == null || rawConfigJson == null || rawConfigJson.trim().isEmpty()) {
            r.message = "配置为空";
            return r;
        }
        configBase = core.ConfigText.idnUrl(configBase);
        try {
            JSONObject cfg = new JSONObject(rawConfigJson);
            LinkedHashMap<String, Site> parsed = new LinkedHashMap<>();
            parseSitesInto(cfg, configBase, parsed, r);
            if (r.message != null && r.message.startsWith("配置里没有 sites")) {
                return r;
            }
            LinkedHashMap<String, Site> next = new LinkedHashMap<>();
            if (!replace) {
                synchronized (TABLE) {
                    next.putAll(TABLE);
                }
            }
            next.putAll(parsed);
            appendBundled(cfg, next);
            commitProjection(ctx, next, true);
            LocalDns.apply(cfg);
            r.ok = true;
            r.message = "已同步 " + r.imported + "/" + r.total + " 站";
        } catch (Throwable t) {
            r.ok = false;
            r.message = "配置解析失败：" + t.getClass().getSimpleName();
        }
        return r;
    }

    /**
     * 唯一写配置入口：解析、归一化、备份、原子写、投影。
     *
     * <p>任一步失败都不会把当前配置换成半截状态；写盘失败时旧配置和旧投影都保留。
     * replace=true 时整表替换 sites，解决旧版本 LocalSites 只增不减的问题。
     */
    static ImportResult importConfig(Context ctx, String rawConfigJson, String configBase, boolean replace) {
        ImportResult r = new ImportResult();
        if (ctx == null || rawConfigJson == null || rawConfigJson.trim().isEmpty()) {
            r.message = "配置为空";
            return r;
        }
        configBase = core.ConfigText.idnUrl(configBase);
        try {
            JSONObject in = new JSONObject(rawConfigJson);
            r.total = in.optJSONArray("sites") == null ? 0 : in.optJSONArray("sites").length();
            // 先做一次完整投影解析（不变量：解析成功才允许写盘/替换表）
            LinkedHashMap<String, Site> parsed = new LinkedHashMap<>();
            parseSitesInto(in, configBase, parsed, r);
            if (in.optJSONArray("sites") == null || r.message.startsWith("配置里没有 sites")) {
                r.ok = false;
                r.message = "配置里没有 sites";
                return r;
            }
            if (in.optJSONArray("sites") != null && r.total == 0 && r.imported == 0 && r.skipped == 0) {
                // 空 sites 数组是合法配置，允许导入清空；不是错误
            }
            JSONObject out = buildMergedConfig(ctx, in, configBase, replace);
            if (!writeConfigFile(ctx, out.toString(), true)) {
                r.ok = false;
                r.message = "写入配置失败";
                return r;
            }
            LinkedHashMap<String, Site> projection = new LinkedHashMap<>();
            ImportResult pr = new ImportResult();
            parseSitesInto(out, out.optString("_activeUrl", configBase), projection, pr);
            appendBundled(out, projection);
            commitProjection(ctx, projection, true);
            loaded = true;
            loadedSig = fileSig(configFile(ctx));
            LocalDns.apply(out);
            r.ok = true;
            r.message = "已导入 " + r.imported + "/" + r.total + " 站";
        } catch (Throwable t) {
            r.ok = false;
            r.message = "配置解析失败：" + t.getClass().getSimpleName();
        }
        return r;
    }

    private static JSONObject buildMergedConfig(Context ctx, JSONObject in, String base, boolean replace) throws Exception {
        JSONObject cur = new JSONObject();
        try {
            JSONObject existing = readConfigJson(ctx);
            if (existing != null) cur = new JSONObject(existing.toString());
        } catch (Throwable ignored) {
        }
        JSONObject out = new JSONObject(cur.toString());

        String sp = in.optString("spider", "");
        if (!sp.isEmpty()) out.put("spider", absolutize(sp, base));

        JSONArray inSites = in.optJSONArray("sites");
        if (inSites == null) inSites = new JSONArray();
        if (replace) {
            JSONArray normalized = new JSONArray();
            for (int i = 0; i < inSites.length(); i++) {
                JSONObject o = inSites.optJSONObject(i);
                if (o != null) normalized.put(normalizeSite(o, base));
            }
            out.put("sites", normalized);
        } else {
            JSONArray outSites = out.optJSONArray("sites");
            if (outSites == null) {
                outSites = new JSONArray();
                out.put("sites", outSites);
            }
            Map<String, Integer> at = new LinkedHashMap<>();
            for (int i = 0; i < outSites.length(); i++) {
                JSONObject o = outSites.optJSONObject(i);
                if (o != null) at.put(o.optString("key", ""), i);
            }
            for (int i = 0; i < inSites.length(); i++) {
                JSONObject o = inSites.optJSONObject(i);
                if (o == null) continue;
                JSONObject n = normalizeSite(o, base);
                Integer idx = at.get(n.optString("key", ""));
                if (idx != null) outSites.put(idx, n);
                else {
                    at.put(n.optString("key", ""), outSites.length());
                    outSites.put(n);
                }
            }
        }

        // 能力表：本地缺失才从导入配置补，已有值不覆盖；与 ApiServer CONFIG_TABLES_TO_SEED 一致。
        for (String table : TABLES_TO_SEED) {
            JSONArray have = out.optJSONArray(table);
            if (have != null && have.length() > 0) continue;
            JSONArray fromImport = in.optJSONArray(table);
            if (fromImport != null && fromImport.length() > 0) {
                out.put(table, fromImport);
            }
        }
        if (!base.isEmpty()) out.put("_activeUrl", base);
        return out;
    }

    private static JSONObject normalizeSite(JSONObject o, String base) throws Exception {
        JSONObject s = new JSONObject(o.toString());
        String jar = s.optString("jar", "");
        if (!jar.isEmpty()) s.put("jar", absolutize(jar, base));
        String spider = s.optString("spider", "");
        if (!spider.isEmpty()) s.put("spider", absolutize(spider, base));
        return s;
    }

    /**
     * 把一份 CatVod 配置解析进给定 Map。
     *
     * <p>只收 {@code csp_ + jar} 与 {@code .js/.mjs} 脚本；直接 http CMS 由
     * ApiServer 转发，不在端上执行。运行时 key 规则必须与 ApiServer
     * {@code loadMultiInstances} 一致（csp 按类名 / 类名#n，其它按配置 key）。
     */
    private static void parseSitesInto(JSONObject cfg, String configBase,
                                       Map<String, Site> out, ImportResult r) throws Exception {
        String topJar = topJarOf(cfg);
        JSONArray sites = cfg.optJSONArray("sites");
        if (sites == null) {
            r.message = "配置里没有 sites";
            return;
        }
        r.total = sites.length();
        java.util.Map<String, Integer> seenCsp = new java.util.HashMap<>();
        java.util.Map<String, String> takenOther = new java.util.HashMap<>();
        for (int i = 0; i < sites.length(); i++) {
            JSONObject o = sites.optJSONObject(i);
            if (o == null) continue;
            String api = o.optString("api", "");
            String pathOnly = api;
            int q = pathOnly.indexOf('?');
            if (q >= 0) pathOnly = pathOnly.substring(0, q);
            int h = pathOnly.indexOf('#');
            if (h >= 0) pathOnly = pathOnly.substring(0, h);
            boolean isScript = pathOnly.endsWith(".js") || pathOnly.endsWith(".mjs");
            if (isScript) {
                String rawKey = o.optString("key", api);
                String key = rawKey;
                boolean duplicate = false;
                for (int n = 1; ; n++) {
                    String prev = takenOther.get(key);
                    if (prev == null) break;
                    if (prev.equals(api)) { duplicate = true; break; }
                    key = rawKey + "#" + (n + 1);
                }
                if (duplicate) { r.skipped++; continue; }
                takenOther.put(key, api);
                Site s = new Site();
                s.key = key;
                s.name = o.optString("name", s.key);
                s.api = api;
                s.js = absolutize(api, configBase);
                Object ext = o.opt("ext");
                s.ext = ext == null ? "" : String.valueOf(ext);
                out.put(s.key, s);
                r.imported++;
                continue;
            }
            if (!api.startsWith("csp_")) {
                r.skipped++;
                continue;
            }
            String jarRaw = siteJarOf(o, topJar);
            if (jarRaw.isEmpty()) {
                r.skipped++;
                continue;
            }
            String[] jm = LocalSpiderHost.splitMd5(jarRaw);
            String cls = api.substring(4);
            int n = seenCsp.merge(cls, 1, Integer::sum);
            String key = n == 1 ? cls : cls + "#" + n;
            Site s = new Site();
            s.key = key;
            s.name = o.optString("name", s.key);
            s.api = api;
            s.jar = absolutize(jm[0], configBase);
            s.md5 = jm[1];
            Object ext = o.opt("ext");
            s.ext = ext == null ? "" : String.valueOf(ext);
            out.put(s.key, s);
            r.imported++;
        }
    }

    /** 追加 config.sites.json 里的内置兜底站（不进网关站点表，只进端上投影）。 */
    private static void appendBundled(JSONObject cfg, Map<String, Site> out) {
        JSONArray arr = cfg.optJSONArray(BUNDLED_FIELD);
        if (arr == null) return;
        for (int i = 0; i < arr.length(); i++) {
            JSONObject o = arr.optJSONObject(i);
            if (o == null) continue;
            Site s = siteFromJson(o);
            if (s != null && !out.containsKey(s.key)) out.put(s.key, s);
        }
    }

    private static Site siteFromJson(JSONObject o) {
        try {
            Site s = new Site();
            s.key = o.optString("key", "");
            s.name = o.optString("name", s.key);
            s.api = o.optString("api", "");
            s.jar = o.optString("jar", "");
            s.md5 = LocalSpiderHost.normalizeMd5(o.optString("md5", ""));
            s.ext = o.optString("ext", "");
            s.js = o.optString("js", "");
            if (!s.key.isEmpty() && !s.api.isEmpty()
                    && (!s.jar.isEmpty() || !s.js.isEmpty())) return s;
        } catch (Throwable ignored) {
        }
        return null;
    }

    /**
     * 写入 config.sites.json：先备份旧文件，再写临时文件并原子替换。
     *
     * <p>备份只保留一份（config.sites.json.bak），语义是「撤销上一次导入」，
     * 与 ApiServer 的备份协议一致。
     */
    private static synchronized boolean writeConfigFile(Context ctx, String text, boolean backup) {
        if (ctx == null) return false;
        try {
            File dir = new File(ctx.getFilesDir(), GATEWAY_DIR);
            if (!dir.isDirectory() && !dir.mkdirs()) return false;
            File target = new File(dir, CONFIG_NAME);
            if (backup && target.isFile() && target.length() > 0) {
                try {
                    Files.copy(target.toPath(), new File(dir, BACKUP_NAME).toPath(),
                            StandardCopyOption.REPLACE_EXISTING);
                } catch (Throwable t) {
                    Log.w(TAG, "backup config failed: " + t.getClass().getSimpleName());
                }
            }
            if (!atomicWrite(target, text)) return false;
            return true;
        } catch (Throwable t) {
            Log.w(TAG, "writeConfigFile failed: " + t.getClass().getSimpleName());
            return false;
        }
    }

    private static boolean atomicWrite(File target, String text) {
        File tmp = new File(target.getParentFile(), target.getName() + ".tmp");
        try {
            byte[] bytes = text.getBytes(StandardCharsets.UTF_8);
            try (FileOutputStream fos = new FileOutputStream(tmp)) {
                fos.write(bytes);
                try { fos.getFD().sync(); } catch (Throwable ignored) { }
            }
            try {
                Files.move(tmp.toPath(), target.toPath(),
                        StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE);
            } catch (Throwable atomicFailed) {
                Files.move(tmp.toPath(), target.toPath(), StandardCopyOption.REPLACE_EXISTING);
            }
            return true;
        } catch (Throwable t) {
            Log.w(TAG, "atomicWrite failed: " + t.getClass().getSimpleName());
            try { //noinspection ResultOfMethodCallIgnored
                tmp.delete();
            } catch (Throwable ignored) {
            }
            return false;
        }
    }

    static File configFile(Context ctx) {
        return new File(new File(ctx.getFilesDir(), GATEWAY_DIR), CONFIG_NAME);
    }

    private static File backupFile(Context ctx) {
        return new File(new File(ctx.getFilesDir(), GATEWAY_DIR), BACKUP_NAME);
    }

    static String readConfigFile(Context ctx) {
        try {
            File f = configFile(ctx);
            if (!f.isFile() || f.length() == 0) return null;
            return new String(Files.readAllBytes(f.toPath()), StandardCharsets.UTF_8);
        } catch (Throwable t) {
            return null;
        }
    }

    private static JSONObject readConfigJson(Context ctx) {
        try {
            String txt = readConfigFile(ctx);
            if (txt == null || txt.trim().isEmpty()) return null;
            return new JSONObject(txt);
        } catch (Throwable t) {
            return null;
        }
    }

    /**
     * 写盘失败回滚：把导入前的配置原文恢复回 config.sites.json，并重建投影。
     * 用于热刷新失败时保证「旧配置继续服务」。
     */
    static boolean restoreConfigFile(Context ctx, String previousText) {
        if (ctx == null) return false;
        try {
            File f = configFile(ctx);
            if (previousText == null) {
                //noinspection ResultOfMethodCallIgnored
                f.delete();
            } else if (!atomicWrite(f, previousText)) {
                return false;
            }
            return true;
        } catch (Throwable t) {
            Log.w(TAG, "restoreConfigFile failed: " + t.getClass().getSimpleName());
            return false;
        }
    }

    private static String fileSig(File f) {
        try {
            if (!f.isFile()) return "missing";
            return f.length() + ":" + f.lastModified();
        } catch (Throwable t) {
            return "err";
        }
    }

    /**
     * 顶层 jar 地址，两种键名都认。
     */
    private static String topJarOf(JSONObject cfg) {
        String spider = cfg.optString("spider", "");
        if (!spider.isEmpty()) return spider;
        return cfg.optString("jar", "");
    }

    private static String siteJarOf(JSONObject site, String topJar) {
        String jar = site.optString("jar", "");
        if (!jar.isEmpty()) return jar;
        String spider = site.optString("spider", "");
        if (!spider.isEmpty()) return spider;
        return topJar;
    }

    /** 相对 jar 路径按配置地址补全（配置里常见 `./jar/spider.jar`） */
    private static String absolutize(String u, String base) {
        if (u.isEmpty()) return u;
        if (u.startsWith("http://") || u.startsWith("https://")) return u;
        if (base == null || base.isEmpty()) return u;
        try {
            return new java.net.URL(new java.net.URL(base), u).toString();
        } catch (Throwable t) {
            return u;
        }
    }

    /**
     * 网关文件里**缺失**才从导入配置补的表（+flags）。
     */
    private static final String[] TABLES_TO_SEED = {
            "parses", "lives", "doh", "hosts", "headers", "rules", "ads", "proxy", "flags",
    };

    /**
     * 兼容旧调用：把一份配置合并/替换写入网关的 config.sites.json。
     * 新代码统一走 {@link #importConfig}；这里保留给旧测试/旧桥兼容。
     */
    static synchronized boolean syncGatewayConfig(Context ctx, String rawConfig, String base) {
        ImportResult r = importConfig(ctx, rawConfig, base, false);
        return r.ok;
    }

    static String asJson() {
        try {
            JSONArray arr = new JSONArray();
            synchronized (TABLE) {
                for (Site s : TABLE.values()) {
                    JSONObject o = new JSONObject();
                    o.put("key", s.key);
                    o.put("name", s.name);
                    o.put("api", s.api);
                    arr.put(o);
                }
            }
            return new JSONObject().put("sites", arr).toString();
        } catch (Throwable t) {
            return "{\"sites\":[]}";
        }
    }

    /** 导入结果，给 UI 展示"导了几个、跳过几个、为什么" */
    static final class ImportResult {
        boolean ok;
        int total;
        int imported;
        int skipped;
        String message = "";
    }

    static synchronized void clearAll(Context ctx) {
        commitProjection(ctx, new LinkedHashMap<String, Site>(), true);
    }

    /**
     * 内置兜底站（豆瓣/豆瓣预告/配置中心）：写入 config.sites.json 的
     * {@code _bundledSites}，再由统一投影生成端上表。
     */
    static synchronized int addBundled(Context ctx, String jarPath) {
        if (ctx == null || jarPath == null || jarPath.isEmpty()) return 0;
        try {
            loaded = true;
            JSONObject cur = readConfigJson(ctx);
            if (cur == null) {
                cur = new JSONObject();
                cur.put("sites", new JSONArray());
            }
            JSONArray bundled = cur.optJSONArray(BUNDLED_FIELD);
            if (bundled == null) {
                bundled = new JSONArray();
                cur.put(BUNDLED_FIELD, bundled);
            }
            java.util.Set<String> have = new java.util.HashSet<>();
            for (int i = 0; i < bundled.length(); i++) {
                JSONObject o = bundled.optJSONObject(i);
                if (o != null) have.add(o.optString("key", ""));
            }
            synchronized (TABLE) {
                for (String k : TABLE.keySet()) have.add(k);
            }
            String[][] defs = {
                    {"豆瓣", "豆瓣", "csp_Douban"},
                    {"豆瓣预告", "豆瓣预告", "csp_YGP"},
                    {"config", "配置中心", "csp_Config"},
            };
            int added = 0;
            for (String[] d : defs) {
                if (have.contains(d[0])) continue;
                JSONObject o = new JSONObject();
                o.put("key", d[0]);
                o.put("name", d[1]);
                o.put("api", d[2]);
                o.put("jar", jarPath);
                o.put("md5", "");
                o.put("ext", "");
                bundled.put(o);
                have.add(d[0]);
                added++;
            }
            if (added == 0) return 0;
            // 内置兜底站走同一条原子写；不覆盖用户真实配置的站点表
            if (!writeConfigFile(ctx, cur.toString(), true)) return 0;
            reloadFromConfig(ctx);
            return added;
        } catch (Throwable t) {
            Log.w(TAG, "addBundled failed", t);
            return 0;
        }
    }

    static List<String> keys() {
        synchronized (TABLE) {
            return new ArrayList<>(TABLE.keySet());
        }
    }
}