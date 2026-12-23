package com.meow.tv;

import android.app.Service;
import android.content.Intent;
import android.os.IBinder;

/**
 * 端内网关的独立进程宿主（`android:process=":spider"`）。
 *
 * <p><b>为什么需要它</b>（2026-11-05 真机结论）：投影仪（32 位 ART）在
 * "聚合搜索"时会命中系统 ART 的一致性断言，`HeapTaskDaemon` 直接 SIGABRT。
 * 应用层修不了 GC，只能把触发面挪出主进程：
 *
 * <ul>
 *   <li>主进程 = UI + WebView（崩不了，因为不跑 spider）</li>
 *   <li>本服务进程 = 纯 Java + jar（与 Fongmi 的进程画像一致），崩了由系统
 *       按 {@link #START_STICKY} 重启，前端只会看到一次「正在重连」</li>
 * </ul>
 *
 * <p>进程间唯一通道就是网关自己的 HTTP（127.0.0.1:9978），所以 UI 侧代码
 * 一行不用改；探活判据用"端口能连上"，不能用 {@link GatewayServer#isRunning()}
 * （那个静态标记只在启动它的进程里有意义）。
 */
public class GatewayService extends Service {

    /** 导入配置后要求重建网关（旧 loader / 站点表作废；显式重启路径）。 */
    static final String ACTION_RESTART = "com.meow.tv.action.GATEWAY_RESTART";
    /** 导入配置后的进程内热刷新：保留监听端口，只重建站点投影与配置表。 */
    static final String ACTION_RELOAD = "com.meow.tv.action.GATEWAY_RELOAD";
    /**
     * 用户手动「启用本机执行」：显式放行 paused。
     *
     * <p>踩过（2026-12-01 极米投影仪）：paused 时服务自己 stopSelf，而
     * startLocalGateway 只写 prefs 的时机在启动成功之后 → 服务永远先被 paused
     * 挡住，启动永远失败，用户看到「端口 9978 被占用」。手动启用必须带这个 action，
     * 绕开 paused 闸门；自动路径（gwKeeper/冷启动）仍然尊重 paused。
     */
    static final String ACTION_START_FORCE = "com.meow.tv.action.GATEWAY_START_FORCE";

    /**
     * 正在退出（stopService 后自毁进程）。新一次 startService 会把它清掉，
     * 避免"停用后 300ms 内又点启用"被自毁线程误杀。
     */
    private static volatile boolean sExiting = false;

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        sExiting = false;
        GatewayServer.markServiceProcess();
        /*
         * 用户主动停用（paused）后，系统仍可能因 START_STICKY 重建本服务；
         * 不在这里拦，32 位隔离模式的网关会被系统悄悄拉起来，"停用"又失效。
         */
        String action = intent == null ? null : intent.getAction();
        boolean force = ACTION_START_FORCE.equals(action);
        String mode = getSharedPreferences(MainActivity.PREF, MODE_PRIVATE)
                .getString(MainActivity.K_MODE, "");
        if (MainActivity.MODE_PAUSED.equals(mode) && !force) {
            android.util.Log.i("MeowTv", "GatewayService skip: paused by user");
            ProcessLog.append(this, "info", "gateway", "service skip: paused by user");
            stopSelf();
            return START_NOT_STICKY;
        }
        if (force) {
            // 显式启用：把 paused 改回 local（commit 同步落盘，其他进程下一次读取能看到）
            getSharedPreferences(MainActivity.PREF, MODE_PRIVATE).edit()
                    .putString(MainActivity.K_MODE, "local").commit();
            ProcessLog.append(this, "info", "gateway", "force start (paused -> local)");
        }
        if (ACTION_RELOAD.equals(intent == null ? null : intent.getAction())) {
            ProcessLog.append(this, "info", "gateway", "reload requested");
            new Thread(() -> {
                boolean ok = GatewayServer.reloadInProcess(getApplicationContext());
                ProcessLog.append(getApplicationContext(), ok ? "info" : "error", "gateway",
                        "reload " + (ok ? "ok" : "FAILED"));
                android.util.Log.i("MeowTv", "GatewayService reload=" + ok);
            }, "meow-gateway-reload").start();
            return START_STICKY;
        }
        if (ACTION_RESTART.equals(intent == null ? null : intent.getAction())) {
            ProcessLog.append(this, "info", "gateway", "restart requested");
            new Thread(() -> {
                boolean ok = GatewayServer.restartInProcess(getApplicationContext());
                ProcessLog.append(getApplicationContext(), ok ? "info" : "error", "gateway",
                        "restart " + (ok ? "ok" : "FAILED"));
                android.util.Log.i("MeowTv", "GatewayService restart=" + ok);
            }, "meow-gateway-restart").start();
            return START_STICKY;
        }
        // ApiServer.boot + 44 个站点注册是重活，别占主线程（服务进程也有主线程）
        ProcessLog.append(this, "info", "gateway", "service start requested");
        new Thread(() -> {
            boolean up = GatewayServer.startInProcess(getApplicationContext());
            ProcessLog.append(getApplicationContext(), up ? "info" : "error", "gateway",
                    "startInProcess=" + (up ? "up" : "FAILED"));
            android.util.Log.i("MeowTv", "GatewayService gateway=" + (up ? "up" : "FAILED"));
        }, "meow-gateway-svc").start();
        // 被系统回收后自动重建：网关是"随时可重启"的纯服务，粘性重建最省心
        return START_STICKY;
    }

    /**
     * 显式停用（stopService）时必须关掉监听。
     *
     * <p><b>踩过（2026-12-01 极米投影仪）</b>：`stopService` 只销毁 Service
     * 组件，进程里的 HTTP 服务器线程还在跑 —— 端口继续 listening，
     * 主进程探活仍是 true。用户点「停用本机执行」后 32 位设备白白背着一套
     * 68 站网关占内存，再点「启用」也看不出区别。这里在销毁回调里真正停监听。
     */
    @Override
    public void onDestroy() {
        sExiting = true;
        try {
            ProcessLog.append(this, "info", "gateway", "service destroyed, listener stopped");
            GatewayServer.stop();
        } catch (Throwable ignored) {
        }
        super.onDestroy();
        /*
         * 监听关了不等于进程退了：实测停用 12 秒后 :spider 仍是 93MB RSS、
         * 30 个线程（ART 空进程也会被 AMS 缓存）。低端投影仪经不起白占，
         * 这里延迟 300ms 自毁；期间若用户又点了启用（onStartCommand 把
         * sExiting 清掉）则不杀。
         */
        Thread t = new Thread(() -> {
            try {
                Thread.sleep(300L);
            } catch (InterruptedException ignored) {
            }
            if (sExiting) {
                android.os.Process.killProcess(android.os.Process.myPid());
            }
        }, "meow-spider-exit");
        t.setDaemon(true);
        t.start();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
