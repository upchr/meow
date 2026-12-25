package com.meow.runtime.python;

import android.app.Service;
import android.content.Intent;
import android.os.IBinder;
import android.util.Log;

import com.chaquo.python.PyObject;
import com.chaquo.python.Python;
import com.chaquo.python.android.AndroidPlatform;

import java.io.File;

/**
 * Python 服务：在**模块自己的进程**里跑 pyrt。
 *
 * <p><b>为什么必须在本进程</b>：Chaquopy 的 {@code AndroidPlatform} 要求
 * "assets 与 SharedPreferences 来自同一个 Application"——它构造时先
 * {@code mContext = context.getApplicationContext() as Application}，再
 * {@code mContext.getAssets().open("chaquopy/build.json")}。宿主进程里
 * {@code createPackageContext(模块包).getApplicationContext()} 返回 null，
 * 传宿主 Application 又读不到模块的 assets。两条路都死，所以 Python 只能在
 * 模块进程里跑（那里 getApplicationContext() 就是模块自己）。
 *
 * <p><b>代价</b>：宿主读不到模块的 filesDir（跨 uid），所以脚本由宿主 HTTP
 * POST 到 {@code /_put/<name>}，落到本进程可写的外部目录。
 *
 * <p><b>端口固定 19351</b>：跨进程传端口要么走广播要么走文件，都比"固定端口 +
 * 宿主探测 /health"复杂。宿主从 19351 起探 20 个，探到 {@code "service":"pyrt"}
 * 就是它。
 */
public class PyService extends Service {

    private static final String TAG = "MeowPySvc";
    public static final int PORT = 19351;

    private Thread worker;
    private volatile String drpyUpstream = "";

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null) {
            String d = intent.getStringExtra("drpy");
            if (d != null) drpyUpstream = d;
        }
        startWorker();
        return START_NOT_STICKY;
    }

    /**
     * 绑定入口。
     *
     * <p>宿主用 bindService 而不是 startService：Android 8+ 禁止从后台进程
     * 启动其他应用的 Service（实测 logcat：`Background start not allowed`），
     * 而绑定不受这条限制。绑定只触发 onCreate/onBind，不触发 onStartCommand，
     * 所以 boot 必须在这里也拉一次。
     *
     * <p>drpy 上游从 bind 的 Intent extra 里拿（onBind 能读到）。
     */
    @Override
    public IBinder onBind(Intent intent) {
        if (intent != null) {
            String d = intent.getStringExtra("drpy");
            if (d != null) drpyUpstream = d;
        }
        startWorker();
        return null;
    }

    @Override
    public void onCreate() {
        super.onCreate();
        startWorker();
    }

    private synchronized void startWorker() {
        if (worker != null && worker.isAlive()) return;
        worker = new Thread(this::boot, "meow-py-svc");
        worker.start();
    }

    /**
     * 在 Python 启动前设置模块进程可写的临时目录。
     *
     * <p>和 NodeService.prepareProcessTempDir 同款：原生库会在早期阶段读取环境变量，
     * 只在 Python 代码里改 os.environ 太晚。minSdk 26 可直接用 Os.setenv。
     */
    private void prepareProcessTempDir() {
        try {
            File tmpDir = new File(getFilesDir(), "py-tmp");
            if (!tmpDir.isDirectory() && !tmpDir.mkdirs() && !tmpDir.isDirectory()) {
                Log.w(TAG, "cannot create python tmp dir: " + tmpDir);
                return;
            }
            String p = tmpDir.getAbsolutePath();
            android.system.Os.setenv("TMPDIR", p, true);
            android.system.Os.setenv("TMP", p, true);
            android.system.Os.setenv("TEMP", p, true);
        } catch (Throwable t) {
            Log.w(TAG, "prepare python tmp env failed", t);
        }
    }

    private void boot() {
        try {
            /*
             * Chaquopy/Python（以及 pyrt 里依赖 tempfile 的源）会读 TMPDIR/TMP/TEMP。
             * 部分 Android TV/投影 ROM 没有可写的 /tmp，而系统不会给普通应用注入
             * 可写临时目录环境变量；先钉到模块自己的 files 目录，再 Python.start。
             */
            prepareProcessTempDir();
            if (!Python.isStarted()) {
                // 本进程的 Application 就是本模块的 → assets / native 全对
                Python.start(new AndroidPlatform(getApplicationContext()));
            }
            Python py = Python.getInstance();
            /*
             * getExternalFilesDir(null) 在未挂载/存储不可用时会返回 null，直接 new File
             * 会 NPE（表现为 Python 运行时一直起不来且没有可读原因）。按外部私有目录
             * 优先、内部 files 兜底，保证脚本目录一定落在可写位置。
             */
            File base = getExternalFilesDir(null);
            if (base == null) base = getFilesDir();
            File scripts = new File(base, "py-scripts");
            if (!scripts.isDirectory() && !scripts.mkdirs() && !scripts.isDirectory()) {
                Log.w(TAG, "cannot create " + scripts);
                return;
            }
            Log.i(TAG, "python " + py.getModule("sys").get("version")
                    + ", scripts=" + scripts + ", port=" + PORT + ", drpy=" + drpyUpstream);
            PyObject pyrt = py.getModule("pyrt");
            // 阻塞：serve_forever()
            pyrt.callAttr("serve", PORT, scripts.getAbsolutePath(), drpyUpstream);
            Log.i(TAG, "pyrt exited");
        } catch (Throwable t) {
            Log.e(TAG, "boot failed: " + t, t);
        }
    }
}
