package core;

import java.io.File;
import java.io.FileOutputStream;
import java.nio.charset.StandardCharsets;
import java.util.zip.ZipEntry;
import java.util.zip.ZipOutputStream;

/**
 * Jars.detectEncrypted 的 Guard 壳识别回归自测（2027-01-01 群反馈 #4）。
 *
 * <p>背景：fish.json 的主包是 8MB 完整明文 classes.dex + assets/FishGuard-v7/v8.so +
 * FishGuard.md5，没有 .guard/.grd 载荷。旧判据只看"名字含 guard 的 .so"就判加密壳，
 * 导致 Dex2Jvm 跳过 dex→class，PC/iOS 的 JVM 宿主整包 ClassNotFoundException。
 *
 * <p>仓库没有 JUnit，这里用 main + 退出码（与 DexSanitizeSelfTest 同风格）。
 *
 * <pre>
 * javac -encoding UTF-8 -cp "classes;libs/*" -d .tmp/selftest-classes test-fixtures/JarsGuardSelfTest.java
 * java -Dfile.encoding=UTF-8 -cp "classes;.tmp/selftest-classes;libs/*" core.JarsGuardSelfTest
 * </pre>
 */
public final class JarsGuardSelfTest {
    private static int failed = 0;

    public static void main(String[] args) throws Exception {
        File dir = java.nio.file.Files.createTempDirectory("meow-jars-guard-selftest").toFile();
        try {
            // 1) fish 主包：完整 dex（>200KB，非壳）+ guard 命名 .so + md5，无 .guard 载荷 → 不是加密壳
            File fishLike = new File(dir, "fish-like.jar");
            writeJar(fishLike,
                    entry("classes.dex", fill(300 * 1024, (byte) 0x64)),
                    entry("assets/FishGuard-v8.so", fill(4096, (byte) 1)),
                    entry("assets/FishGuard.md5", "abc123".getBytes(StandardCharsets.UTF_8)));
            check("fish-like complete dex + guard so is NOT encrypted shell",
                    "".equals(Jars.detectEncrypted(fishLike)));

            // 2) 完整 dex 里即使出现 DexNative 字样，只要不是几十 KB 的壳 dex，也不能误判
            File bigNative = new File(dir, "big-native-like.jar");
            byte[] dexWithMarker = new byte[300 * 1024];
            byte[] marker = "DexNative".getBytes(StandardCharsets.ISO_8859_1);
            System.arraycopy(marker, 0, dexWithMarker, 128, marker.length);
            writeJar(bigNative,
                    entry("classes.dex", dexWithMarker),
                    entry("assets/FishGuard-v7.so", fill(2048, (byte) 2)));
            check("large complete dex mentioning DexNative still NOT shell",
                    "".equals(Jars.detectEncrypted(bigNative)));

            // 3) 真壳：几十 KB 的小 dex + 名字含 guard 的 .so（无 .guard）→ 仍判加密壳
            File smallShell = new File(dir, "small-shell.jar");
            writeJar(smallShell,
                    entry("classes.dex", fill(64 * 1024, (byte) 0x7f)),
                    entry("assets/libwexguard.so", fill(4096, (byte) 3)));
            check("small shell dex + guard so IS encrypted shell",
                    !Jars.detectEncrypted(smallShell).isEmpty());

            // 4) 真壳：几十 KB 的小 dex + DexNative 标记（无 .so）→ 仍判加密壳
            File nativeShell = new File(dir, "native-shell.jar");
            byte[] smallDex = new byte[48 * 1024];
            System.arraycopy(marker, 0, smallDex, 32, marker.length);
            writeJar(nativeShell, entry("classes.dex", smallDex));
            check("small shell dex + DexNative marker IS encrypted shell",
                    !Jars.detectEncrypted(nativeShell).isEmpty());

            // 5) 真壳：带 .guard 载荷（无论 dex 大小）→ 仍判加密壳
            File guardAsset = new File(dir, "guard-asset.jar");
            writeJar(guardAsset,
                    entry("classes.dex", fill(1024, (byte) 0x11)),
                    entry("assets/shell.guard", fill(1024, (byte) 0x22)),
                    entry("assets/libwexguard.so", fill(1024, (byte) 0x33)));
            check("jar with assets/*.guard IS encrypted shell",
                    !Jars.detectEncrypted(guardAsset).isEmpty());

            // 6) .grd 载荷也算 Guard 壳
            File grdAsset = new File(dir, "grd-asset.jar");
            writeJar(grdAsset, entry("assets/payload.grd", fill(1024, (byte) 0x44)));
            check("jar with assets/*.grd IS encrypted shell",
                    !Jars.detectEncrypted(grdAsset).isEmpty());

            // 7) 普通明文 jar（只有 .class，无 dex）→ 不是加密壳
            File plain = new File(dir, "plain.jar");
            writeJar(plain, entry("com/example/Site.class", fill(2048, (byte) 0x55)));
            check("plain class jar NOT encrypted shell",
                    "".equals(Jars.detectEncrypted(plain)));
        } finally {
            deleteTree(dir);
        }
        if (failed > 0) {
            System.err.println("JarsGuardSelfTest FAILED (" + failed + ")");
            System.exit(1);
        }
        System.out.println("JarsGuardSelfTest OK (7 cases)");
    }

    private static byte[] fill(int size, byte b) {
        byte[] a = new byte[size];
        java.util.Arrays.fill(a, b);
        return a;
    }

    private static Object[] entry(String name, byte[] data) {
        return new Object[]{name, data};
    }

    private static void writeJar(File f, Object[]... entries) throws Exception {
        try (ZipOutputStream z = new ZipOutputStream(new FileOutputStream(f))) {
            for (Object[] e : entries) {
                z.putNextEntry(new ZipEntry((String) e[0]));
                z.write((byte[]) e[1]);
                z.closeEntry();
            }
        }
    }

    private static void check(String name, boolean ok) {
        if (ok) {
            System.out.println("  ok: " + name);
        } else {
            failed++;
            System.err.println("  FAIL: " + name);
        }
    }

    private static void deleteTree(File f) {
        File[] kids = f.listFiles();
        if (kids != null) for (File k : kids) deleteTree(k);
        //noinspection ResultOfMethodCallIgnored
        f.delete();
    }
}
