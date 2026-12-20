package core;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.InputStream;
import java.lang.reflect.Field;
import java.lang.reflect.Method;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.zip.ZipEntry;
import java.util.zip.ZipFile;
import java.util.zip.ZipOutputStream;

/**
 * issue #29 回归自测：d2j 写坏的 class 必须在进入 JVM Class.forName 前被
 * ClassFileCheck 拦下并由 sanitizeJar 剔除，不能触发 JVM SIGSEGV。
 *
 * <p>仓库没有 JUnit，这里用 main + 退出码（与 OutboundSelfTest 同风格）。
 * 运行（在 server/host 下，先编译宿主与测试）：
 * <pre>
 * javac -encoding UTF-8 -cp classes -d .tmp/selftest-classes test-fixtures/DexSanitizeSelfTest.java
 * java -cp "classes:.tmp/selftest-classes:libs/*" core.DexSanitizeSelfTest
 * </pre>
 */
public final class DexSanitizeSelfTest {

    private static int failed = 0;

    public static void main(String[] args) throws Exception {
        byte[] good = selfBytes();
        check("valid class accepted", ClassFileCheck.check(good) == null);
        check("truncated rejected", ClassFileCheck.check(truncated(good)) != null);
        byte[] badTag = good.clone();
        badTag[10] = 99;
        check("bad cp tag rejected", ClassFileCheck.check(badTag) != null);
        byte[] badThis = good.clone();
        int off = thisClassOffset(good);
        badThis[off] = (byte) 0xff;
        badThis[off + 1] = (byte) 0xff;
        check("bad this_class index rejected", ClassFileCheck.check(badThis) != null);
        byte[] badUtf = good.clone();
        badUtf[firstUtf8Offset(good)] = (byte) 0xff;
        check("illegal utf8 rejected", ClassFileCheck.check(badUtf) != null);

        // 含坏类的 jar：sanitizeJar 应剔除坏类并保留好类，全程不崩 JVM
        Path jar = Files.createTempFile("meow-sanitize-", ".jar");
        try {
            writeJar(jar, "core/DexSanitizeSelfTest.class", good, "core/Bad.class", badThis);
            Object r = sanitize(jar.toFile());
            check("bad class removed", intField(r, "removed") == 1);
            check("sanitize ok", boolField(r, "ok"));
            check("bad class gone", !jarContains(jar, "core/Bad.class"));
            check("good class kept", jarContains(jar, "core/DexSanitizeSelfTest.class"));
        } finally {
            Files.deleteIfExists(jar);
        }

        // 全好 jar：不误杀
        Path okJar = Files.createTempFile("meow-sanitize-ok-", ".jar");
        try {
            writeJar(okJar, "core/DexSanitizeSelfTest.class", good, null, null);
            Object r = sanitize(okJar.toFile());
            check("clean jar untouched", intField(r, "removed") == 0 && boolField(r, "ok"));
        } finally {
            Files.deleteIfExists(okJar);
        }

        if (failed > 0) {
            System.err.println("DexSanitizeSelfTest FAILED: " + failed);
            System.exit(1);
        }
        System.out.println("DexSanitizeSelfTest OK");
    }

    private static Object sanitize(File jar) throws Exception {
        Method m = Dex2Jvm.class.getDeclaredMethod("sanitizeJar", File.class);
        m.setAccessible(true);
        return m.invoke(null, jar);
    }

    private static int intField(Object r, String name) throws Exception {
        Field f = r.getClass().getDeclaredField(name);
        f.setAccessible(true);
        return f.getInt(r);
    }

    private static boolean boolField(Object r, String name) throws Exception {
        Field f = r.getClass().getDeclaredField(name);
        f.setAccessible(true);
        return f.getBoolean(r);
    }

    private static byte[] selfBytes() throws Exception {
        try (InputStream in = DexSanitizeSelfTest.class
                .getResourceAsStream("/core/DexSanitizeSelfTest.class")) {
            if (in == null) throw new IllegalStateException("self class not found");
            return in.readAllBytes();
        }
    }

    private static byte[] truncated(byte[] b) {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        out.write(b, 0, Math.min(12, b.length));
        return out.toByteArray();
    }

    private static void writeJar(Path jar, String n1, byte[] b1, String n2, byte[] b2) throws Exception {
        try (ZipOutputStream out = new ZipOutputStream(Files.newOutputStream(jar))) {
            put(out, n1, b1);
            if (n2 != null) put(out, n2, b2);
        }
    }

    private static void put(ZipOutputStream out, String name, byte[] b) throws Exception {
        out.putNextEntry(new ZipEntry(name));
        out.write(b);
        out.closeEntry();
    }

    private static boolean jarContains(Path jar, String name) throws Exception {
        try (ZipFile z = new ZipFile(jar.toFile())) {
            return z.getEntry(name) != null;
        }
    }

    private static int firstUtf8Offset(byte[] b) {
        int cp = u2(b, 8);
        int p = 10;
        for (int i = 1; i < cp; i++) {
            int tag = b[p] & 0xff;
            if (tag == 1) return p + 3;
            p++;
            if (tag == 3 || tag == 4) p += 4;
            else if (tag == 5 || tag == 6) { p += 8; i++; }
            else if (tag == 7 || tag == 8 || tag == 16 || tag == 19 || tag == 20) p += 2;
            else if (tag == 15) p += 3;
            else if (tag == 9 || tag == 10 || tag == 11 || tag == 12 || tag == 17 || tag == 18) p += 4;
        }
        throw new IllegalStateException("no utf8 entry");
    }

    private static int thisClassOffset(byte[] b) {
        int cp = u2(b, 8);
        int p = 10;
        for (int i = 1; i < cp; i++) {
            int tag = b[p] & 0xff;
            p++;
            if (tag == 1) p += 2 + u2(b, p);
            else if (tag == 3 || tag == 4) p += 4;
            else if (tag == 5 || tag == 6) { p += 8; i++; }
            else if (tag == 7 || tag == 8 || tag == 16 || tag == 19 || tag == 20) p += 2;
            else if (tag == 15) p += 3;
            else if (tag == 9 || tag == 10 || tag == 11 || tag == 12 || tag == 17 || tag == 18) p += 4;
            else throw new IllegalStateException("bad cp tag " + tag);
        }
        return p + 2; // access_flags(2) 后的 this_class
    }

    private static int u2(byte[] b, int p) {
        return ((b[p] & 0xff) << 8) | (b[p + 1] & 0xff);
    }

    private static void check(String name, boolean ok) {
        if (!ok) {
            failed++;
            System.err.println("FAIL: " + name);
        } else {
            System.out.println("ok: " + name);
        }
    }
}