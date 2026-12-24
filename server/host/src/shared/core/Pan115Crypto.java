package core;

import java.io.ByteArrayOutputStream;
import java.math.BigInteger;
import java.security.SecureRandom;
import java.util.Arrays;
import java.util.Base64;

/**
 * 115 新下载接口（proapi.115.com/app/chrome/downurl）的 m115 加解密。
 *
 * <p>旧的 webapi.115.com/files/download 对大文件（实测 1GB 以上）直接返回
 * 「文件大小超出限制，请使用115电脑端下载」；新接口要求把 {@code {"pickcode":...}}
 * 按客户端协议加密后 POST，响应里的 data 再用同一把会话密钥解回来。
 * 算法照 OpenList/115driver 的 m115 实现移植（RSA + 固定 XOR 变换，不是标准加密）。
 */
final class Pan115Crypto {

    private Pan115Crypto() {
    }

    private static final BigInteger N = new BigInteger(
            "8686980c0f5a24c4b9d43020cd2c22703ff3f450756529058b1cf88f09b86021"
                    + "36477198a6e2683149659bd122c33592fdb5ad47944ad1ea4d36c6b172aad633"
                    + "8c3bb6ac6227502d010993ac967d1aef00f0c8e038de2e4d3bc2ec368af2e9f1"
                    + "0a6f1eda4f7262f136420c07c331b871bf139f74f3010e3c4fe57df3afb71683", 16);
    private static final BigInteger E = new BigInteger("10001", 16);
    private static final int KEY_LEN = N.bitLength() / 8;
    private static final SecureRandom RANDOM = new SecureRandom();

    private static final int[] XOR_SEED = {
            0xf0, 0xe5, 0x69, 0xae, 0xbf, 0xdc, 0xbf, 0x8a,
            0x1a, 0x45, 0xe8, 0xbe, 0x7d, 0xa6, 0x73, 0xb8,
            0xde, 0x8f, 0xe7, 0xc4, 0x45, 0xda, 0x86, 0xc4,
            0x9b, 0x64, 0x8b, 0x14, 0x6a, 0xb4, 0xf1, 0xaa,
            0x38, 0x01, 0x35, 0x9e, 0x26, 0x69, 0x2c, 0x86,
            0x00, 0x6b, 0x4f, 0xa5, 0x36, 0x34, 0x62, 0xa6,
            0x2a, 0x96, 0x68, 0x18, 0xf2, 0x4a, 0xfd, 0xbd,
            0x6b, 0x97, 0x8f, 0x4d, 0x8f, 0x89, 0x13, 0xb7,
            0x6c, 0x8e, 0x93, 0xed, 0x0e, 0x0d, 0x48, 0x3e,
            0xd7, 0x2f, 0x88, 0xd8, 0xfe, 0xfe, 0x7e, 0x86,
            0x50, 0x95, 0x4f, 0xd1, 0xeb, 0x83, 0x26, 0x34,
            0xdb, 0x66, 0x7b, 0x9c, 0x7e, 0x9d, 0x7a, 0x81,
            0x32, 0xea, 0xb6, 0x33, 0xde, 0x3a, 0xa9, 0x59,
            0x34, 0x66, 0x3b, 0xaa, 0xba, 0x81, 0x60, 0x48,
            0xb9, 0xd5, 0x81, 0x9c, 0xf8, 0x6c, 0x84, 0x77,
            0xff, 0x54, 0x78, 0x26, 0x5f, 0xbe, 0xe8, 0x1e,
            0x36, 0x9f, 0x34, 0x80, 0x5c, 0x45, 0x2c, 0x9b,
            0x76, 0xd5, 0x1b, 0x8f, 0xcc, 0xc3, 0xb8, 0xf5
    };

    private static final int[] CLIENT_KEY = {
            0x78, 0x06, 0xad, 0x4c, 0x33, 0x86, 0x5d, 0x18,
            0x4c, 0x01, 0x3f, 0x46
    };

    static byte[] newKey() {
        byte[] key = new byte[16];
        RANDOM.nextBytes(key);
        return key;
    }

    static String encode(byte[] input, byte[] key) {
        byte[] body = Arrays.copyOfRange(concat(key, input), 16, 16 + input.length);
        xorTransform(body, derive(key, 4));
        reverse(body);
        xorTransform(body, CLIENT_KEY);
        return Base64.getEncoder().encodeToString(rsaEncrypt(concat(key, body)));
    }

    static byte[] decode(String encoded, byte[] key) {
        byte[] raw = rsaDecrypt(Base64.getDecoder().decode(encoded));
        if (raw.length < 16) return new byte[0];
        byte[] body = Arrays.copyOfRange(raw, 16, raw.length);
        xorTransform(body, derive(Arrays.copyOfRange(raw, 0, 16), 12));
        reverse(body);
        xorTransform(body, derive(key, 4));
        return body;
    }

    private static byte[] concat(byte[] a, byte[] b) {
        byte[] out = new byte[a.length + b.length];
        System.arraycopy(a, 0, out, 0, a.length);
        System.arraycopy(b, 0, out, a.length, b.length);
        return out;
    }

    private static int[] derive(byte[] seed, int size) {
        int[] key = new int[size];
        for (int i = 0; i < size; i++) {
            int v = ((seed[i] & 0xff) + XOR_SEED[size * i]) & 0xff;
            v ^= XOR_SEED[size * (size - i - 1)];
            key[i] = v;
        }
        return key;
    }

    private static void xorTransform(byte[] data, int[] key) {
        int mod = data.length % 4;
        int ks = key.length;
        for (int i = 0; i < mod; i++) data[i] ^= (byte) key[i % ks];
        for (int i = mod; i < data.length; i++) data[i] ^= (byte) key[(i - mod) % ks];
    }

    private static void reverse(byte[] data) {
        for (int i = 0, j = data.length - 1; i < j; i++, j--) {
            byte t = data[i];
            data[i] = data[j];
            data[j] = t;
        }
    }

    private static byte[] rsaEncrypt(byte[] input) {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        int max = KEY_LEN - 11;
        for (int off = 0; off < input.length; off += max) {
            int len = Math.min(max, input.length - off);
            byte[] em = new byte[KEY_LEN];
            em[0] = 0;
            em[1] = 2;
            for (int i = 2; i < KEY_LEN - len - 1; i++) {
                int v;
                do {
                    v = RANDOM.nextInt(256);
                } while (v == 0);
                em[i] = (byte) v;
            }
            em[KEY_LEN - len - 1] = 0;
            System.arraycopy(input, off, em, KEY_LEN - len, len);
            BigInteger m = new BigInteger(1, em);
            byte[] enc = fixed(m.modPow(E, N), KEY_LEN);
            out.write(enc, 0, enc.length);
        }
        return out.toByteArray();
    }

    private static byte[] rsaDecrypt(byte[] input) {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        for (int off = 0; off < input.length; off += KEY_LEN) {
            int len = Math.min(KEY_LEN, input.length - off);
            BigInteger m = new BigInteger(1, Arrays.copyOfRange(input, off, off + len));
            byte[] ret = fixed(m.modPow(E, N), KEY_LEN);
            int zero = -1;
            for (int i = 1; i < ret.length; i++) {
                if (ret[i] == 0) {
                    zero = i;
                    break;
                }
            }
            if (zero >= 0) out.write(ret, zero + 1, ret.length - zero - 1);
        }
        return out.toByteArray();
    }

    private static byte[] fixed(BigInteger value, int len) {
        byte[] raw = value.toByteArray();
        byte[] out = new byte[len];
        if (raw.length > len) {
            System.arraycopy(raw, raw.length - len, out, 0, len);
        } else {
            System.arraycopy(raw, 0, out, len - raw.length, raw.length);
        }
        return out;
    }
}