package android.os;
public class Environment {
    /**
     * JVM 宿主没有真正的 Android 外部存储：把 TVBox 根映射到数据目录，
     * 避免网盘凭据/jar 兼容文件被写到进程工作目录（会留下明文副本）。
     */
    public static java.io.File getExternalStorageDirectory() {
        return core.DataPaths.root().toFile();
    }
}