package core;

import org.json.JSONObject;

import javax.crypto.Cipher;
import javax.crypto.spec.GCMParameterSpec;
import javax.crypto.spec.SecretKeySpec;
import java.nio.charset.StandardCharsets;
import java.security.SecureRandom;
import java.util.Base64;

/**
 * 网盘凭据保险箱：{@code pan-cookies.json} 落盘前用 AES-256-GCM 加密。
 *
 * <p>为什么要做：这个文件里是夸克/百度/115 等网盘的 Cookie/Token，等于账号会话本身；
 * 之前它是明文 JSON，备份、日志抓取或误拷贝都会直接泄露。现在文件里只有
 * {@code {alg,iv,data}} 信封，密钥单独放在 {@code pan-cookies.key}（仅属主可读写），
 * 旧版明文文件第一次读取时自动迁移成密文。
 *
 * <p>注意：这是本地静态加密，不是硬件级密钥隔离——如果攻击者能同时拿走数据目录和
 * 密钥文件，仍可解密；它解决的是「明文直接暴露、被随手复制/备份」的问题。
 */
public final class PanVault {

    private static final String FILE = "pan-cookies.json";
    private static final String KEY_FILE = "pan-cookies.key";
    private static final String ALG = "AES-256-GCM";
    private static final int KEY_BYTES = 32;
    private static final int IV_BYTES = 12;
    private static final SecureRandom RANDOM = new SecureRandom();

    private PanVault() {
    }

    /** 读取账号中心；兼容旧版明文 JSON，并顺手迁移成密文。 */
    public static JSONObject read() {
        String raw = DataPaths.read(FILE);
        if (raw == null || raw.trim().isEmpty()) return new JSONObject();
        try {
            JSONObject obj = new JSONObject(raw);
            if (isEnvelope(obj)) {
                String plain = decrypt(obj);
                return new JSONObject(plain);
            }
            // 旧版明文：能解析就迁移；迁移失败也照常返回，不能因为写失败丢登录态。
            try {
                write(obj);
            } catch (Throwable ignored) {
            }
            return obj;
        } catch (Throwable e) {
            core.LogBuffer.warn("pan", "凭据文件读取失败：" + e.getClass().getSimpleName());
            return new JSONObject();
        }
    }

    /** 加密写入；写入失败返回 false，由调用方决定是否报错。 */
    public static boolean write(JSONObject root) {
        try {
            byte[] key = key(true);
            byte[] iv = new byte[IV_BYTES];
            RANDOM.nextBytes(iv);
            Cipher c = Cipher.getInstance("AES/GCM/NoPadding");
            c.init(Cipher.ENCRYPT_MODE, new SecretKeySpec(key, "AES"), new GCMParameterSpec(128, iv));
            byte[] cipher = c.doFinal(root.toString().getBytes(StandardCharsets.UTF_8));
            JSONObject env = new JSONObject()
                    .put("v", 1)
                    .put("alg", ALG)
                    .put("iv", Base64.getEncoder().withoutPadding().encodeToString(iv))
                    .put("data", Base64.getEncoder().withoutPadding().encodeToString(cipher));
            return DataPaths.write(FILE, env.toString());
        } catch (Throwable e) {
            core.LogBuffer.warn("pan", "凭据加密写入失败：" + e.getClass().getSimpleName());
            return false;
        }
    }

    private static boolean isEnvelope(JSONObject o) {
        return o != null && o.optInt("v", 0) == 1
                && ALG.equals(o.optString("alg", ""))
                && !o.optString("iv", "").isEmpty()
                && !o.optString("data", "").isEmpty();
    }

    private static String decrypt(JSONObject env) throws Exception {
        byte[] key = key(false);
        if (key == null) throw new IllegalStateException("missing key");
        byte[] iv = Base64.getDecoder().decode(env.optString("iv", ""));
        byte[] data = Base64.getDecoder().decode(env.optString("data", ""));
        Cipher c = Cipher.getInstance("AES/GCM/NoPadding");
        c.init(Cipher.DECRYPT_MODE, new SecretKeySpec(key, "AES"), new GCMParameterSpec(128, iv));
        return new String(c.doFinal(data), StandardCharsets.UTF_8);
    }

    private static synchronized byte[] key(boolean create) {
        String saved = DataPaths.read(KEY_FILE);
        if (saved != null && !saved.trim().isEmpty()) {
            try {
                byte[] k = Base64.getDecoder().decode(saved.trim());
                if (k.length == KEY_BYTES) return k;
            } catch (Throwable ignored) {
            }
            // 密钥损坏：不能悄悄生成新密钥把旧凭据变成永久解不开。
            if (!create) return null;
        }
        if (!create) return null;
        byte[] k = new byte[KEY_BYTES];
        RANDOM.nextBytes(k);
        DataPaths.write(KEY_FILE, Base64.getEncoder().encodeToString(k));
        return k;
    }
}