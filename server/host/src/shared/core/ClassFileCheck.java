package core;

/**
 * class 文件结构只读校验（不经过 JVM 类加载器）。
 *
 * <p>为什么需要：dex2jar 对个别混淆类会写出损坏的 class（常量池长度/索引错位、
 * 非法 UTF-8 等）。{@link Dex2Jvm#sanitizeJar} 以前直接 {@code Class.forName}
 * 逐类探测，JVM 在 {@code ClassFileParser} 解析损坏常量池时可能直接 SIGSEGV
 * （见 issue #29：{@code ConstantPool::klass_name_at}），Java 层 catch 不到，
 * 整个 apiserver 进程反复重启。
 *
 * <p>这里按 JVMS class 文件格式做最小但严格的边界校验：魔数、常量池标签与
 * 引用下标、UTF-8 字节序列、this/super class 索引、字段/方法/属性的长度边界。
 * 只做“能否安全交给 JVM 解析”的判断，不做字节码验证；通过后再由
 * {@link Dex2Jvm} 的既有 Class.forName 检查捕获 VerifyError / ClassFormatError。
 */
public final class ClassFileCheck {

    private ClassFileCheck() {
    }

    /**
     * 校验 class 字节。
     *
     * @return {@code null} 表示结构合法；否则返回简短原因（用于日志/单测）
     */
    public static String check(byte[] b) {
        try {
            return check0(b);
        } catch (IndexOutOfBoundsException e) {
            return "truncated class file";
        } catch (Throwable t) {
            return "malformed class file: " + t.getClass().getSimpleName();
        }
    }

    private static String check0(byte[] b) {
        if (b == null) return "null class bytes";
        Reader r = new Reader(b);
        if (r.len < 10) return "truncated header";
        if (r.u4() != 0xCAFEBABEL) return "bad magic";
        int minor = r.u2();
        int major = r.u2();
        if (major < 45) return "bad major version " + major;

        int cpCount;
        try {
            cpCount = r.u2();
        } catch (Throwable t) {
            return "truncated constant pool count";
        }
        if (cpCount < 1) return "empty constant pool";
        int[] tag = new int[cpCount];
        int[] a = new int[cpCount];
        int[] c = new int[cpCount];

        for (int i = 1; i < cpCount; i++) {
            int t = r.u1();
            if (t <= 0) return "bad cp tag at #" + i;
            tag[i] = t;
            switch (t) {
                case 1: { // Utf8
                    int n = r.u2();
                    if (n < 0 || r.pos + n > r.len) return "truncated utf8 at cp#" + i;
                    if (!validModifiedUtf8(b, r.pos, n)) return "illegal utf8 at cp#" + i;
                    a[i] = n;
                    r.pos += n;
                    break;
                }
                case 3: // Integer
                case 4: // Float
                    r.need(4);
                    r.pos += 4;
                    break;
                case 5: // Long
                case 6: // Double
                    r.need(8);
                    r.pos += 8;
                    if (i + 1 >= cpCount) return "long/double overflows cp at #" + i;
                    i++; // 占两个槽位，下一项保留为 0
                    break;
                case 7: // Class
                case 8: // String
                case 16: // MethodType
                case 19: // Module
                case 20: // Package
                    a[i] = r.u2();
                    break;
                case 9: // Fieldref
                case 10: // Methodref
                case 11: // InterfaceMethodref
                case 12: // NameAndType
                case 17: // Dynamic
                case 18: // InvokeDynamic
                    a[i] = r.u2();
                    c[i] = r.u2();
                    break;
                case 15: // MethodHandle
                    a[i] = r.u1();
                    c[i] = r.u2();
                    break;
                default:
                    return "bad cp tag " + t + " at cp#" + i;
            }
        }

        for (int i = 1; i < cpCount; i++) {
            int t = tag[i];
            if (t == 0) continue;
            switch (t) {
                case 7: // Class -> Utf8
                case 8: // String -> Utf8
                case 16: // MethodType -> Utf8(descriptor)
                case 19: // Module -> Utf8
                case 20: // Package -> Utf8
                    if (!isUtf8(tag, a[i], cpCount)) return "cp#" + i + " bad utf8 ref " + a[i];
                    break;
                case 12: // NameAndType -> Utf8, Utf8
                    if (!isUtf8(tag, a[i], cpCount) || !isUtf8(tag, c[i], cpCount)) {
                        return "cp#" + i + " bad NameAndType refs";
                    }
                    break;
                case 9:
                case 10:
                case 11:
                    if (!isTag(tag, a[i], cpCount, 7) || !isTag(tag, c[i], cpCount, 12)) {
                        return "cp#" + i + " bad member ref";
                    }
                    break;
                case 17:
                case 18:
                    if (!isTag(tag, c[i], cpCount, 12)) {
                        return "cp#" + i + " bad dynamic ref";
                    }
                    break;
                case 15: {
                    int kind = a[i];
                    if (kind < 1 || kind > 9) return "cp#" + i + " bad MethodHandle kind " + kind;
                    int refTag = isIndex(c[i], cpCount) ? tag[c[i]] : 0;
                    boolean ok;
                    if (kind <= 4) ok = refTag == 9;
                    else if (kind == 5 || kind == 8) ok = refTag == 10;
                    else if (kind == 9) ok = refTag == 11;
                    else ok = refTag == 10 || refTag == 11; // 6/7
                    if (!ok) return "cp#" + i + " bad MethodHandle ref";
                    break;
                }
                default:
                    break;
            }
        }

        try {
            r.need(6);
            int access = r.u2();
            int thisClass = r.u2();
            int superClass = r.u2();
            if (!isTag(tag, thisClass, cpCount, 7)) return "bad this_class " + thisClass;
            int thisName = a[thisClass];
            if (!isIndex(thisName, cpCount) || tag[thisName] != 1 || a[thisName] <= 0) {
                return "empty/invalid this_class name";
            }
            if (superClass != 0 && !isTag(tag, superClass, cpCount, 7)) {
                return "bad super_class " + superClass;
            }
            int ifaces = r.u2();
            r.need((long) ifaces * 2);
            for (int i = 0; i < ifaces; i++) {
                int ix = r.u2();
                if (!isTag(tag, ix, cpCount, 7)) return "bad interface index " + ix;
            }

            int fields = r.u2();
            if (!members(r, tag, a, cpCount, fields)) return "bad field table";
            int methods = r.u2();
            if (!members(r, tag, a, cpCount, methods)) return "bad method table";
            if (!attributes(r, tag, a, cpCount)) return "bad class attributes";
            if (r.pos != r.len) return "trailing bytes " + (r.len - r.pos);
        } catch (Throwable t) {
            return "truncated class file";
        }
        return null;
    }

    private static boolean members(Reader r, int[] tag, int[] a, int cpCount, int count) {
        r.need((long) count * 8);
        for (int i = 0; i < count; i++) {
            r.u2(); // access_flags
            int name = r.u2();
            int desc = r.u2();
            if (!isUtf8(tag, name, cpCount) || !isUtf8(tag, desc, cpCount)) return false;
            if (!attributes(r, tag, a, cpCount)) return false;
        }
        return true;
    }

    private static boolean attributes(Reader r, int[] tag, int[] a, int cpCount) {
        int count = r.u2();
        for (int i = 0; i < count; i++) {
            int name = r.u2();
            if (!isUtf8(tag, name, cpCount)) return false;
            long len = r.u4();
            if (len < 0 || len > r.len - r.pos) return false;
            r.pos += (int) len;
        }
        return true;
    }

    private static boolean isIndex(int idx, int cpCount) {
        return idx > 0 && idx < cpCount;
    }

    private static boolean isTag(int[] tag, int idx, int cpCount, int want) {
        return isIndex(idx, cpCount) && tag[idx] == want;
    }

    private static boolean isUtf8(int[] tag, int idx, int cpCount) {
        return isTag(tag, idx, cpCount, 1);
    }

    /** JVM 的 modified UTF-8：不允许 0 字节、4 字节序列、过长编码（NUL 的 C0 80 除外）。 */
    private static boolean validModifiedUtf8(byte[] b, int off, int len) {
        int end = off + len;
        for (int i = off; i < end; ) {
            int c = b[i] & 0xff;
            if (c == 0) return false;
            if (c < 0x80) {
                i++;
            } else if ((c & 0xE0) == 0xC0) {
                if (i + 1 >= end) return false;
                int c2 = b[i + 1] & 0xff;
                if ((c2 & 0xC0) != 0x80) return false;
                int ch = ((c & 0x1F) << 6) | (c2 & 0x3F);
                if (ch != 0 && ch < 0x80) return false;
                i += 2;
            } else if ((c & 0xF0) == 0xE0) {
                if (i + 2 >= end) return false;
                int c2 = b[i + 1] & 0xff;
                int c3 = b[i + 2] & 0xff;
                if ((c2 & 0xC0) != 0x80 || (c3 & 0xC0) != 0x80) return false;
                int ch = ((c & 0x0F) << 12) | ((c2 & 0x3F) << 6) | (c3 & 0x3F);
                if (ch < 0x800) return false;
                i += 3;
            } else {
                return false;
            }
        }
        return true;
    }

    private static final class Reader {
        final byte[] b;
        final int len;
        int pos;

        Reader(byte[] b) {
            this.b = b;
            this.len = b.length;
        }

        void need(long n) {
            if (n < 0 || pos + n > len) throw new IndexOutOfBoundsException("class file truncated");
        }

        int u1() {
            need(1);
            return b[pos++] & 0xff;
        }

        int u2() {
            need(2);
            int v = ((b[pos] & 0xff) << 8) | (b[pos + 1] & 0xff);
            pos += 2;
            return v;
        }

        long u4() {
            need(4);
            long v = ((long) (b[pos] & 0xff) << 24)
                    | ((long) (b[pos + 1] & 0xff) << 16)
                    | ((long) (b[pos + 2] & 0xff) << 8)
                    | (b[pos + 3] & 0xffL);
            pos += 4;
            return v;
        }
    }
}