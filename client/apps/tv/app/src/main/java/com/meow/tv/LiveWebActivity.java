package com.meow.tv;

import android.annotation.SuppressLint;
import android.animation.ValueAnimator;
import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Paint;
import android.graphics.RectF;
import android.os.Bundle;
import android.os.SystemClock;
import android.text.TextUtils;
import android.view.Gravity;
import android.view.InputDevice;
import android.view.KeyEvent;
import android.view.MotionEvent;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowManager;
import android.view.animation.DecelerateInterpolator;
import android.webkit.WebChromeClient;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;
import android.widget.TextView;
import android.widget.Toast;

/**
 * 网页频道播放页：给 IPTV 订阅里的 HTML 网页源（网页电视台/直播间）用。
 *
 * <p>为什么不走 NativePlayerActivity/ExoPlayer：这类地址返回的不是媒体流，
 * 而是带 JS 播放器的完整网页（例如央视频、地方台官网、地方直播站）。ExoPlayer
 * 拿到 HTML 只会报解析失败；交给系统 WebView 才能按页面自己的逻辑起播。
 *
 * <p>入口仍然是现有直播页：只有检测到频道地址是 text/html 时才自动拉起，
 * 不新增菜单/导航入口；按返回键回到直播页继续换台。
 *
 * <p>TV 遥控器适配：网页基本都是触屏/鼠标布局，遥控器方向键直接交给 WebView
 * 往往选不中任何东西。这里在画面上维护一个虚拟鼠标指针：方向键移动指针，
 * OK/确认键在指针位置注入一次原生触摸点击；同时向页面广播鼠标移动/悬浮事件，
 * 让 hover 样式和 JS 悬浮逻辑有机会响应。点击走原生 dispatchTouchEvent，
 * 能穿透网页内的 iframe 和视频控件，比纯 JS click 稳。
 */
@SuppressLint("SetJavaScriptEnabled")
public class LiveWebActivity extends Activity {

    public static final String EXTRA_URL = "url";
    public static final String EXTRA_TITLE = "title";
    public static final String EXTRA_ACCENT = "accent_hex";
    public static final String EXTRA_BACK_LABEL = "back_label";

    private static final int DEFAULT_ACCENT = 0xFF03DAC5;

    private WebView web;
    private FrameLayout root;
    private FrameLayout fullContainer;
    private View customView;
    private WebChromeClient.CustomViewCallback customViewCallback;

    private CursorView cursor;
    private int accentColor = DEFAULT_ACCENT;
    private int cursorX;
    private int cursorY;
    private boolean cursorInit;
    private boolean cursorHiddenForFullscreen;

    private static final String PREF = "meow_live_web";
    private static final String KEY_CURSOR_STEP_DP = "cursor_step_dp";
    private static final int DEFAULT_CURSOR_STEP_DP = 24;
    private static final float CURSOR_PAD_DP = 24f;
    private int cursorStepDp = DEFAULT_CURSOR_STEP_DP;

    /** 设置页写回虚拟鼠标步伐（dp）；LiveWebActivity 下次打开/恢复时读取。 */
    public static void saveCursorStepDp(Context context, int stepDp) {
        if (context == null) return;
        int step = Math.max(8, Math.min(64, stepDp));
        context.getSharedPreferences(PREF, MODE_PRIVATE)
                .edit().putInt(KEY_CURSOR_STEP_DP, step).apply();
    }

    private static int readCursorStepDp(Context context) {
        if (context == null) return DEFAULT_CURSOR_STEP_DP;
        int step = context.getSharedPreferences(PREF, MODE_PRIVATE)
                .getInt(KEY_CURSOR_STEP_DP, DEFAULT_CURSOR_STEP_DP);
        return Math.max(8, Math.min(64, step));
    }

    /**
     * 注入到网页里的虚拟鼠标辅助脚本。坐标归一化到 0..1，由页面按当前
     * innerWidth/innerHeight 换算，避免 WebView 缩放/桌面 UA 视口不同导致偏移。
     */
    private static final String CURSOR_JS = """
            (function () {
              if (window.__meowTvCursor) return;
              var last = null;
              var ring = null;
              function getRing() {
                if (ring && ring.isConnected) return ring;
                ring = document.getElementById('__meow_tv_hover_ring');
                if (!ring) {
                  ring = document.createElement('div');
                  ring.id = '__meow_tv_hover_ring';
                  ring.style.cssText = 'position:fixed;left:0;top:0;width:0;height:0;'
                    + 'pointer-events:none;z-index:2147483647;border:2px solid rgba(244,246,250,.95);'
                    + 'box-shadow:0 0 0 2px rgba(18,20,29,.78),0 0 14px __MEOW_ACCENT_95__;'
                    + 'border-radius:6px;background:__MEOW_ACCENT_10__;display:none;box-sizing:border-box;';
                  (document.documentElement || document.body).appendChild(ring);
                }
                return ring;
              }
              function fire(el, type, x, y, related) {
                if (!el) return;
                try {
                  var enterLeave = type === 'mouseenter' || type === 'mouseleave'
                    || type === 'pointerenter' || type === 'pointerleave';
                  var opt = {
                    bubbles: !enterLeave,
                    cancelable: true,
                    view: window,
                    clientX: x,
                    clientY: y,
                    relatedTarget: related || null
                  };
                  if (type.indexOf('pointer') === 0 && typeof PointerEvent === 'function') {
                    opt.pointerId = 1;
                    opt.pointerType = 'mouse';
                    opt.isPrimary = true;
                    opt.button = 0;
                    opt.buttons = 0;
                    el.dispatchEvent(new PointerEvent(type, opt));
                  } else {
                    el.dispatchEvent(new MouseEvent(type, opt));
                  }
                } catch (e) {}
              }
              function hideRing() {
                var box = ring || document.getElementById('__meow_tv_hover_ring');
                if (box) box.style.display = 'none';
              }
              function move(nx, ny) {
                var w = window.innerWidth || 1;
                var h = window.innerHeight || 1;
                var x = nx * w;
                var y = ny * h;
                var el = document.elementFromPoint(x, y);
                if (!el) return false;
                if (el !== last) {
                  if (last) {
                    fire(last, 'pointerout', x, y, el);
                    fire(last, 'pointerleave', x, y, el);
                    fire(last, 'mouseout', x, y, el);
                    fire(last, 'mouseleave', x, y, el);
                  }
                  fire(el, 'pointerover', x, y, last);
                  fire(el, 'pointerenter', x, y, last);
                  fire(el, 'mouseover', x, y, last);
                  fire(el, 'mouseenter', x, y, last);
                  last = el;
                }
                fire(el, 'pointermove', x, y, null);
                fire(el, 'mousemove', x, y, null);
                var r = el.getBoundingClientRect();
                var box = getRing();
                if (el === document.documentElement || el === document.body
                    || r.width < 2 || r.height < 2 || r.width >= w - 2 || r.height >= h - 2) {
                  box.style.display = 'none';
                  return false;
                }
                box.style.display = 'block';
                box.style.left = Math.max(0, r.left) + 'px';
                box.style.top = Math.max(0, r.top) + 'px';
                box.style.width = Math.max(0, Math.min(w, r.right) - Math.max(0, r.left)) + 'px';
                box.style.height = Math.max(0, Math.min(h, r.bottom) - Math.max(0, r.top)) + 'px';
                return true;
              }
              function hide() {
                if (last) {
                  var w = window.innerWidth || 1;
                  var h = window.innerHeight || 1;
                  var x = w / 2;
                  var y = h / 2;
                  fire(last, 'pointerout', x, y, null);
                  fire(last, 'pointerleave', x, y, null);
                  fire(last, 'mouseout', x, y, null);
                  fire(last, 'mouseleave', x, y, null);
                  last = null;
                }
                hideRing();
              }
              /**
               * 虚拟鼠标到屏幕上下边缘时滚动页面：先找当前悬浮元素所在的可滚动
               * 容器（文档站/VitePress 常用内部滚动层），找不到再滚 window。
               */
              function scrollBy(dy) {
                if (!dy) return false;
                var n = last;
                while (n && n !== document.body && n !== document.documentElement) {
                  var st = window.getComputedStyle(n);
                  if (/(auto|scroll|overlay)/.test(st.overflowY || '')
                      && n.scrollHeight > n.clientHeight + 2) {
                    var before = n.scrollTop;
                    n.scrollTop = Math.max(0, Math.min(n.scrollHeight - n.clientHeight, before + dy));
                    return n.scrollTop !== before;
                  }
                  n = n.parentElement;
                }
                var root = document.scrollingElement || document.documentElement;
                var top0 = root ? root.scrollTop : (window.pageYOffset || 0);
                try { window.scrollBy(0, dy); } catch (e) {}
                if (root) root.scrollTop = Math.max(0, Math.min(root.scrollHeight - root.clientHeight, top0 + dy));
                var top1 = root ? root.scrollTop : (window.pageYOffset || 0);
                return top1 !== top0;
              }
              window.__meowTvCursorMove = move;
              window.__meowTvCursorHide = hide;
              window.__meowTvCursorScroll = scrollBy;
              window.__meowTvCursor = true;
            })();
            """;

    /** 由 TvBridge 调用；只接受 http(s) 地址。 */
    public static boolean open(Activity from, String url, String title) {
        return open(from, url, title, null, null);
    }

    /** 带主题强调色与返回按钮文案的入口（设置页文档 / 网页频道共用）。 */
    public static boolean open(Activity from, String url, String title,
                               String accentHex, String backLabel) {
        if (from == null || TextUtils.isEmpty(url)) return false;
        String u = url.trim();
        if (!(u.startsWith("https://") || u.startsWith("http://"))) return false;
        try {
            Intent i = new Intent(from, LiveWebActivity.class);
            i.putExtra(EXTRA_URL, u);
            i.putExtra(EXTRA_TITLE, title == null ? "" : title);
            if (accentHex != null) i.putExtra(EXTRA_ACCENT, accentHex);
            if (backLabel != null) i.putExtra(EXTRA_BACK_LABEL, backLabel);
            from.startActivity(i);
            return true;
        } catch (Throwable t) {
            return false;
        }
    }

    private static int parseAccent(String hex) {
        if (TextUtils.isEmpty(hex)) return DEFAULT_ACCENT;
        String h = hex.trim();
        if (!h.startsWith("#")) h = "#" + h;
        try {
            int c = Color.parseColor(h);
            // 主题表都是不透明 #RRGGBB；忽略全透明色
            return Color.alpha(c) == 0 ? DEFAULT_ACCENT : c;
        } catch (Throwable ignored) {
            return DEFAULT_ACCENT;
        }
    }

    private static String hexRgba(int color, float alpha) {
        return "rgba(" + Color.red(color) + "," + Color.green(color) + ","
                + Color.blue(color) + "," + alpha + ")";
    }

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        String url = getIntent() == null ? null : getIntent().getStringExtra(EXTRA_URL);
        String title = getIntent() == null ? "" : getIntent().getStringExtra(EXTRA_TITLE);
        String accentHex = getIntent() == null ? null : getIntent().getStringExtra(EXTRA_ACCENT);
        String backLabel = getIntent() == null ? null : getIntent().getStringExtra(EXTRA_BACK_LABEL);
        accentColor = parseAccent(accentHex);
        if (TextUtils.isEmpty(backLabel)) backLabel = "直播";
        if (TextUtils.isEmpty(url)) {
            finish();
            return;
        }

        root = new FrameLayout(this);
        root.setBackgroundColor(Color.BLACK);
        web = new WebView(this);
        root.addView(web, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        // 触屏/鼠标用户能直接看到退出按钮；纯遥控器用户按系统返回键也能退出
        TextView back = new TextView(this);
        back.setText("← " + backLabel);
        back.setTextColor(Color.WHITE);
        back.setTextSize(14f);
        back.setPadding(28, 14, 28, 14);
        back.setBackgroundColor(0x99000000);
        back.setClickable(true);
        // 不让初始焦点落到返回按钮上：TV 遥控器操作交给下面的虚拟鼠标层
        back.setFocusable(false);
        back.setContentDescription("返回" + backLabel);
        back.setOnClickListener(v -> goBackOrFinish());
        FrameLayout.LayoutParams backLp = new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT,
                Gravity.TOP | Gravity.START);
        backLp.setMargins(20, 20, 0, 0);
        root.addView(back, backLp);

        // 设置页打开的文档页：给遥控器用户一句操作提示，几秒后自动消失
        if (!"直播".equals(backLabel)) {
            TextView hint = new TextView(this);
            hint.setText("方向键移动鼠标 · OK 点击 · 到边缘自动翻页 · 短按返回 · 长按返回猫窝");
            hint.setTextColor(0xFFF4F6FA);
            hint.setTextSize(12f);
            hint.setPadding(24, 10, 24, 10);
            hint.setBackgroundColor(0xB312141D);
            hint.setFocusable(false);
            hint.setClickable(false);
            FrameLayout.LayoutParams hintLp = new FrameLayout.LayoutParams(
                    ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT,
                    Gravity.BOTTOM | Gravity.CENTER_HORIZONTAL);
            hintLp.setMargins(0, 0, 0, 26);
            root.addView(hint, hintLp);
            hint.postDelayed(() -> {
                if (hint.getParent() != null) hint.setVisibility(View.GONE);
            }, 5200L);
        }

        cursorStepDp = readCursorStepDp(this);
        cursor = new CursorView(this, CURSOR_PAD_DP, accentColor);
        FrameLayout.LayoutParams cursorLp = new FrameLayout.LayoutParams(dp(104), dp(104));
        root.addView(cursor, cursorLp);
        cursor.setVisibility(View.GONE);

        setContentView(root);

        web.setFocusable(true);
        web.setFocusableInTouchMode(true);
        web.requestFocus();

        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setSupportMultipleWindows(false);
        s.setLoadWithOverviewMode(true);
        s.setUseWideViewPort(true);
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_ALWAYS_ALLOW);
        // 官网常按 UA 分流：桌面 UA 拿到的是完整频道页，且避开移动页的 App 拉起/下载引导
        s.setUserAgentString(
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
                        + "(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36");
        if (BuildConfig.DEBUG) {
            WebView.setWebContentsDebuggingEnabled(true);
        }

        web.setWebViewClient(new WebViewClient() {
            @Override
            public void onPageFinished(WebView view, String loadedUrl) {
                injectCursorScript();
                if (cursor != null && cursor.getVisibility() == View.VISIBLE) sendCursorMove();
                // 网页播放器通常等点击/播放入口；这里只温和地触发一次已有 video，
                // 不伪造点击，不绕过登录/会员/DRM
                view.postDelayed(() -> nudgePlay(), 800);
                view.postDelayed(() -> nudgePlay(), 2500);
            }
        });
        web.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onShowCustomView(View view, CustomViewCallback callback) {
                if (customView != null) {
                    callback.onCustomViewHidden();
                    return;
                }
                customView = view;
                customViewCallback = callback;
                cursorHiddenForFullscreen =
                        cursor != null && cursor.getVisibility() == View.VISIBLE;
                if (cursor != null) cursor.setVisibility(View.GONE);
                hideWebCursor();
                fullContainer = new FrameLayout(LiveWebActivity.this);
                fullContainer.setBackgroundColor(Color.BLACK);
                fullContainer.addView(customView, new FrameLayout.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
                root.addView(fullContainer, new FrameLayout.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
                web.setVisibility(View.GONE);
            }

            @Override
            public void onHideCustomView() {
                exitCustomView();
            }
        });

        web.loadUrl(url);
    }

    @Override
    protected void onResume() {
        super.onResume();
        cursorStepDp = readCursorStepDp(this);
    }

    private void positionCursor() {
        if (cursor == null) return;
        int pad = cursor.getHotspotPadPx();
        cursor.setTranslationX(cursorX - pad);
        cursor.setTranslationY(cursorY - pad);
    }

    private int dp(float value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
    }

    private void injectCursorScript() {
        if (web == null) return;
        try {
            String js = CURSOR_JS
                    .replace("__MEOW_ACCENT_95__", hexRgba(accentColor, 0.95f))
                    .replace("__MEOW_ACCENT_10__", hexRgba(accentColor, 0.10f));
            web.evaluateJavascript(js, null);
        } catch (Throwable ignored) {
        }
    }

    private void ensureCursor() {
        if (web == null || cursor == null) return;
        int w = Math.max(1, web.getWidth());
        int h = Math.max(1, web.getHeight());
        if (!cursorInit || cursorX <= 0 && cursorY <= 0) {
            cursorX = w / 2;
            cursorY = h / 2;
            cursorInit = true;
        }
        cursor.setVisibility(View.VISIBLE);
        clampCursor();
        positionCursor();
        sendCursorMove();
    }

    private void clampCursor() {
        if (web == null) return;
        int w = Math.max(1, web.getWidth());
        int h = Math.max(1, web.getHeight());
        // 小熊以 (cursorX, cursorY) 为热点、向四周各画 24dp；夹到 pad 以内，
        // 指针贴边时整只小熊仍在画面里，不会出现“鼠标出界”。
        int pad = cursor == null ? 0 : cursor.getHotspotPadPx();
        int minX = Math.min(pad, Math.max(0, w / 2));
        int minY = Math.min(pad, Math.max(0, h / 2));
        cursorX = Math.max(minX, Math.min(Math.max(minX, w - 1 - pad), cursorX));
        cursorY = Math.max(minY, Math.min(Math.max(minY, h - 1 - pad), cursorY));
    }

    /** 虚拟鼠标顶到上下边缘时滚动页面（优先滚动指针下的可滚动容器）。 */
    private void scrollWebBy(int dy) {
        if (web == null) return;
        try {
            String js = "window.__meowTvCursorScroll ? window.__meowTvCursorScroll("
                    + dy + ") : (window.scrollBy(0," + dy + "),true)";
            web.evaluateJavascript(js, value -> {
                if (cursor != null && cursor.getVisibility() == View.VISIBLE) {
                    sendCursorMove();
                }
            });
        } catch (Throwable ignored) {
        }
    }

    private void sendCursorMove() {
        if (web == null) return;
        sendNativeHover();
        int w = Math.max(1, web.getWidth());
        int h = Math.max(1, web.getHeight());
        float nx = Math.max(0f, Math.min(1f, cursorX / (float) w));
        float ny = Math.max(0f, Math.min(1f, cursorY / (float) h));
        try {
            // move() 返回悬浮框是否可见；回调里切换小熊的悬浮态
            String js = "window.__meowTvCursorMove ? window.__meowTvCursorMove("
                    + nx + "," + ny + ") : false";
            web.evaluateJavascript(js, value -> {
                if (cursor != null) cursor.setHovering("true".equals(value));
            });
        } catch (Throwable ignored) {
        }
    }

    /**
     * 同时给 WebView 发原生 hover 事件：Chromium 收到 SOURCE_MOUSE 的
     * ACTION_HOVER_MOVE 后才会真正更新元素的 :hover 命中态，页面自己的
     * CSS hover 样式（不仅是我们的高亮框）也会跟着出现。
     */
    private void sendNativeHover() {
        if (web == null) return;
        MotionEvent ev = null;
        try {
            long now = SystemClock.uptimeMillis();
            ev = MotionEvent.obtain(now, now, MotionEvent.ACTION_HOVER_MOVE, cursorX, cursorY, 0);
            ev.setSource(InputDevice.SOURCE_MOUSE);
            web.dispatchGenericMotionEvent(ev);
        } catch (Throwable ignored) {
        } finally {
            if (ev != null) ev.recycle();
        }
    }

    private void hideWebCursor() {
        if (cursor != null) cursor.setHovering(false);
        if (web == null) return;
        try {
            web.evaluateJavascript(
                    "if(window.__meowTvCursorHide)window.__meowTvCursorHide();", null);
        } catch (Throwable ignored) {
        }
    }

    private void moveCursor(int dx, int dy) {
        ensureCursor();
        if (web == null || cursor == null) return;
        int w = Math.max(1, web.getWidth());
        int h = Math.max(1, web.getHeight());
        int pad = cursor.getHotspotPadPx();
        int minX = Math.min(pad, Math.max(0, w / 2));
        int minY = Math.min(pad, Math.max(0, h / 2));
        int maxX = Math.max(minX, w - 1 - pad);
        int maxY = Math.max(minY, h - 1 - pad);
        int nextX = Math.max(minX, Math.min(maxX, cursorX + dx));
        int nextY = Math.max(minY, Math.min(maxY, cursorY + dy));
        boolean atBottom = dy > 0 && nextY >= maxY && cursorY + dy > maxY;
        boolean atTop = dy < 0 && nextY <= minY && cursorY + dy < minY;
        if (atBottom || atTop) {
            // 指针已经贴边、再往同方向按：滚动网页而不是继续把指针推出去。
            // 一次约 1/3 屏，连续按住会自动连滚；到底/到顶时 JS 返回 false，自然停住。
            int delta = Math.max(dp(96), Math.round(h * 0.34f));
            scrollWebBy(atBottom ? delta : -delta);
        }
        cursorX = nextX;
        cursorY = nextY;
        clampCursor();
        positionCursor();
        sendCursorMove();
    }

    private void clickCursor() {
        if (web == null || cursor == null) return;
        ensureCursor();
        cursor.playClickRipple();
        // 点击前先同步一次悬浮目标，避免页面刚换区/滚动后 elementFromPoint 不一致
        sendCursorMove();
        long now = SystemClock.uptimeMillis();
        MotionEvent down = MotionEvent.obtain(now, now, MotionEvent.ACTION_DOWN, cursorX, cursorY, 0);
        MotionEvent up = MotionEvent.obtain(now, now + 30, MotionEvent.ACTION_UP, cursorX, cursorY, 0);
        try {
            web.dispatchTouchEvent(down);
            web.dispatchTouchEvent(up);
        } catch (Throwable ignored) {
        } finally {
            down.recycle();
            up.recycle();
        }
    }

    @Override
    public boolean dispatchKeyEvent(KeyEvent event) {
        if (customView == null && handleCursorKey(event)) return true;
        return super.dispatchKeyEvent(event);
    }

    private boolean handledCenterKey = false;

    private boolean handleCursorKey(KeyEvent event) {
        int key = event.getKeyCode();
        boolean center = key == KeyEvent.KEYCODE_DPAD_CENTER
                || key == KeyEvent.KEYCODE_ENTER
                || key == KeyEvent.KEYCODE_NUMPAD_ENTER
                || key == KeyEvent.KEYCODE_BUTTON_A;
        boolean left = key == KeyEvent.KEYCODE_DPAD_LEFT;
        boolean right = key == KeyEvent.KEYCODE_DPAD_RIGHT;
        boolean up = key == KeyEvent.KEYCODE_DPAD_UP;
        boolean down = key == KeyEvent.KEYCODE_DPAD_DOWN;
        boolean pageUp = key == KeyEvent.KEYCODE_CHANNEL_UP
                || key == KeyEvent.KEYCODE_PAGE_UP
                || key == KeyEvent.KEYCODE_MEDIA_PREVIOUS;
        boolean pageDown = key == KeyEvent.KEYCODE_CHANNEL_DOWN
                || key == KeyEvent.KEYCODE_PAGE_DOWN
                || key == KeyEvent.KEYCODE_MEDIA_NEXT;
        if (!center && !left && !right && !up && !down && !pageUp && !pageDown) return false;

        // 文档/长页面翻页：方向键归虚拟鼠标，翻页交给 CH+/CH-（或 PageUp/PageDown）
        if (pageUp || pageDown) {
            if (event.getAction() == KeyEvent.ACTION_DOWN && web != null) {
                int delta = Math.max(dp(120), Math.round(web.getHeight() * 0.82f));
                web.scrollBy(0, pageUp ? -delta : delta);
                if (cursor != null && cursor.getVisibility() == View.VISIBLE) sendCursorMove();
            }
            return true;
        }

        if (event.getAction() == KeyEvent.ACTION_DOWN) {
            if (center) {
                if (event.getRepeatCount() == 0) handledCenterKey = true;
                ensureCursor();
                return true;
            }
            int step = dp(cursorStepDp);
            if (event.getRepeatCount() >= 3) step = Math.round(step * 1.8f);
            int dx = left ? -step : right ? step : 0;
            int dy = up ? -step : down ? step : 0;
            moveCursor(dx, dy);
            return true;
        }
        if (event.getAction() == KeyEvent.ACTION_UP) {
            if (center) {
                if (handledCenterKey) {
                    handledCenterKey = false;
                    clickCursor();
                }
                return true;
            }
            return true;
        }
        return false;
    }

    private void exitCustomView() {
        if (customView == null) return;
        if (fullContainer != null) root.removeView(fullContainer);
        fullContainer = null;
        customView = null;
        if (web != null) web.setVisibility(View.VISIBLE);
        if (customViewCallback != null) {
            try {
                customViewCallback.onCustomViewHidden();
            } catch (Throwable ignored) {
            }
            customViewCallback = null;
        }
        if (cursorHiddenForFullscreen && cursor != null) {
            cursor.setVisibility(View.VISIBLE);
            sendCursorMove();
        }
        cursorHiddenForFullscreen = false;
    }

    private void nudgePlay() {
        if (web == null) return;
        try {
            web.evaluateJavascript(
                    "(function(){var vs=document.querySelectorAll('video');"
                            + "for(var i=0;i<vs.length;i++){try{vs[i].muted=false;"
                            + "var p=vs[i].play();if(p&&p.catch)p.catch(function(){});}"
                            + "catch(e){}}})()", null);
        } catch (Throwable ignored) {
        }
    }

    /** 返回键/返回按钮：优先退网页上一页，只有网页历史到根才退出网页页。 */
    private void goBackOrFinish() {
        if (customView != null) {
            exitCustomView();
            return;
        }
        if (web != null && web.canGoBack()) {
            Toast.makeText(this, "长按返回键返回猫窝主界面", Toast.LENGTH_SHORT).show();
            web.goBack();
            return;
        }
        finish();
    }

    private static final int BACK_LONG_PRESS_MS = 600;
    private boolean backLongHandled;

    /** 长按返回：跳过网页历史与全屏视频，直接关闭网页页回到猫窝主界面。 */
    private void finishToMeow() {
        if (customView != null) exitCustomView();
        finish();
    }

    @Override
    public boolean onKeyDown(int keyCode, KeyEvent event) {
        if (keyCode == KeyEvent.KEYCODE_BACK) {
            if (event.getRepeatCount() == 0) {
                backLongHandled = false;
                event.startTracking();
                return true;
            }
            if (!backLongHandled && event.getEventTime() - event.getDownTime() >= BACK_LONG_PRESS_MS) {
                backLongHandled = true;
                finishToMeow();
            }
            return true;
        }
        return super.onKeyDown(keyCode, event);
    }

    @Override
    public boolean onKeyLongPress(int keyCode, KeyEvent event) {
        if (keyCode == KeyEvent.KEYCODE_BACK) {
            if (!backLongHandled) {
                backLongHandled = true;
                finishToMeow();
            }
            return true;
        }
        return super.onKeyLongPress(keyCode, event);
    }

    @Override
    public boolean onKeyUp(int keyCode, KeyEvent event) {
        if (keyCode == KeyEvent.KEYCODE_BACK) {
            boolean handled = backLongHandled;
            backLongHandled = false;
            if (!handled) goBackOrFinish();
            return true;
        }
        return super.onKeyUp(keyCode, event);
    }

    @Override
    public void onBackPressed() {
        goBackOrFinish();
    }

    @Override
    protected void onDestroy() {
        if (cursor != null) {
            cursor.animate().cancel();
            cursor.cancelRipple();
        }
        if (web != null) {
            try {
                root.removeView(web);
            } catch (Throwable ignored) {
            }
            web.destroy();
            web = null;
        }
        super.onDestroy();
    }

    /**
     * 遥控器虚拟鼠标指针：猫窝「围巾小熊」三态贴纸。
     *
     * <p>三态沿用概念稿的三只小熊：正常态是坐姿小熊（已去掉指针箭头）；
     * 悬浮到可交互元素时换成举爪跳跃的小熊并加强主题色外发光；按下时换成
     * 趴地眯眼的小熊并叠加主题色涟漪。三只小熊素材里的青色围巾/耳内按当前
     * 主题强调色在运行时改色，点击涟漪和页面悬浮框也同步使用同一强调色。
     * 小熊左上角与 (cursorX, cursorY) 对齐。
     */
    private static class CursorView extends View {
        private static final float BEAR_HEIGHT_DP = 48f;
        private final float d;
        private final float pad;
        private final int accent;
        private final Paint bearPaint = new Paint(Paint.ANTI_ALIAS_FLAG | Paint.FILTER_BITMAP_FLAG);
        private final Paint rippleStroke = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Paint rippleFill = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Paint fallbackDot = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Bitmap bearNormal;
        private final Bitmap bearHover;
        private final Bitmap bearClick;
        private final RectF bearDst = new RectF();
        private ValueAnimator rippleAnim;
        private ValueAnimator pressAnim;
        private ValueAnimator hoverAnim;
        private float rippleT = 1f;
        private float pressT = 0f;
        private float hoverT = 0f;

        CursorView(Context context, float padDp, int accentColor) {
            super(context);
            d = getResources().getDisplayMetrics().density;
            pad = padDp * d;
            accent = accentColor;
            // 投影和发光需要软件层；这个 View 很小，开销可以忽略
            setLayerType(LAYER_TYPE_SOFTWARE, null);
            rippleStroke.setStyle(Paint.Style.STROKE);
            rippleFill.setStyle(Paint.Style.FILL);
            fallbackDot.setStyle(Paint.Style.FILL);
            fallbackDot.setColor(accent);
            bearNormal = loadAccent(context, R.drawable.tv_cursor_bear_normal, accentColor);
            bearHover = loadAccent(context, R.drawable.tv_cursor_bear_hover, accentColor);
            bearClick = loadAccent(context, R.drawable.tv_cursor_bear_click, accentColor);
            setClickable(false);
            setFocusable(false);
        }

        private static Bitmap loadAccent(Context context, int resId, int accent) {
            Bitmap raw = null;
            try {
                raw = BitmapFactory.decodeResource(context.getResources(), resId);
            } catch (Throwable ignored) {
            }
            if (raw == null) return null;
            Bitmap loaded = recolorAccent(raw, accent);
            if (loaded != raw) raw.recycle();
            return loaded;
        }

        /** 把素材里的品牌青色（围巾/耳内/描边光）换成当前主题强调色，其余毛色与腮红保持原样。 */
        private static Bitmap recolorAccent(Bitmap src, int accent) {
            Bitmap out = src.copy(Bitmap.Config.ARGB_8888, true);
            if (out == null) return src;
            int w = out.getWidth();
            int h = out.getHeight();
            int[] px = new int[w * h];
            out.getPixels(px, 0, w, 0, 0, w, h);
            int ar = Color.red(accent);
            int ag = Color.green(accent);
            int ab = Color.blue(accent);
            for (int i = 0; i < px.length; i++) {
                int c = px[i];
                int a = Color.alpha(c);
                if (a == 0) continue;
                int r = Color.red(c);
                int g = Color.green(c);
                int b = Color.blue(c);
                // 素材青色特征：绿/蓝明显高于红；奶油白三通道接近 240，不会被误判
                if (g - r >= 40 && b - r >= 25 && g >= 100 && b >= 90) {
                    // 保留原图明暗层次：按青色基准亮度归一化后映射到主题色
                    float lum = (0.299f * r + 0.587f * g + 0.114f * b) / 255f;
                    float f = Math.max(0.62f, Math.min(1.18f, lum / 0.72f));
                    int nr = Math.min(255, Math.round(ar * f));
                    int ng = Math.min(255, Math.round(ag * f));
                    int nb = Math.min(255, Math.round(ab * f));
                    px[i] = Color.argb(a, nr, ng, nb);
                }
            }
            out.setPixels(px, 0, w, 0, 0, w, h);
            return out;
        }

        private static int withAlpha(int color, int alpha) {
            return Color.argb(
                    Math.max(0, Math.min(255, alpha)),
                    Color.red(color), Color.green(color), Color.blue(color));
        }

        int getHotspotPadPx() {
            return Math.round(pad);
        }

        void setHovering(boolean hovering) {
            float target = hovering ? 1f : 0f;
            if (Math.abs(hoverT - target) < 0.001f && (hoverAnim == null || !hoverAnim.isRunning())) return;
            if (hoverAnim != null) hoverAnim.cancel();
            hoverAnim = ValueAnimator.ofFloat(hoverT, target);
            hoverAnim.setDuration(140L);
            hoverAnim.setInterpolator(new DecelerateInterpolator(1.4f));
            hoverAnim.addUpdateListener(a -> {
                hoverT = (float) a.getAnimatedValue();
                invalidate();
            });
            hoverAnim.start();
        }

        void playClickRipple() {
            if (rippleAnim != null) rippleAnim.cancel();
            if (pressAnim != null) pressAnim.cancel();
            rippleT = 0f;
            rippleAnim = ValueAnimator.ofFloat(0f, 1f);
            rippleAnim.setDuration(300L);
            rippleAnim.setInterpolator(new DecelerateInterpolator(1.6f));
            rippleAnim.addUpdateListener(a -> {
                rippleT = (float) a.getAnimatedValue();
                invalidate();
            });
            rippleAnim.start();
            // 按下立即切到趴地点击态并保持 180ms，再 180ms 回弹：快节奏连按也看得清
            pressT = 1f;
            pressAnim = ValueAnimator.ofFloat(1f, 1f, 0f);
            pressAnim.setDuration(360L);
            pressAnim.addUpdateListener(a -> {
                pressT = (float) a.getAnimatedValue();
                invalidate();
            });
            pressAnim.start();
        }

        void cancelRipple() {
            if (rippleAnim != null) {
                rippleAnim.cancel();
                rippleAnim = null;
            }
            if (pressAnim != null) {
                pressAnim.cancel();
                pressAnim = null;
            }
            if (hoverAnim != null) {
                hoverAnim.cancel();
                hoverAnim = null;
            }
            rippleT = 1f;
            pressT = 0f;
        }

        @Override
        protected void onDraw(Canvas canvas) {
            super.onDraw(canvas);
            float cx = pad;
            float cy = pad;
            if (rippleT < 1f) {
                float t = rippleT;
                float fillR = (4f + 17f * t) * d;
                rippleFill.setColor(withAlpha(accent, (int) (40 * (1f - t))));
                canvas.drawCircle(cx, cy, fillR, rippleFill);
                float r1 = (4f + 18f * t) * d;
                rippleStroke.setStrokeWidth((3f * (1f - t) + 0.7f) * d);
                rippleStroke.setColor(withAlpha(accent, (int) (238 * (1f - t))));
                canvas.drawCircle(cx, cy, r1, rippleStroke);
                float r2 = (2f + 8.5f * t) * d;
                rippleStroke.setStrokeWidth((1.5f * (1f - t) + 0.4f) * d);
                rippleStroke.setColor(Color.argb((int) (135 * (1f - t)), 244, 246, 250));
                canvas.drawCircle(cx, cy, r2, rippleStroke);
            }
            if (bearNormal == null && bearHover == null && bearClick == null) {
                fallbackDot.setColor(withAlpha(accent, 235));
                canvas.drawCircle(cx + 6f * d, cy + 6f * d, 5f * d, fallbackDot);
                return;
            }
            float h = Math.max(0f, Math.min(1f, hoverT));
            float p = Math.max(0f, Math.min(1f, pressT));
            float glow = Math.max(h, p);
            canvas.save();
            canvas.translate(cx, cy + p * 2.2f * d);
            canvas.scale(1f - 0.06f * p, 1f - 0.09f * p);
            // 三态交叉淡入：正常坐姿 → 悬浮举爪 → 点击趴地涟漪
            drawSprite(canvas, bearNormal, (1f - h) * (1f - p), 120f + 80f * glow, 4f + 2.5f * glow);
            drawSprite(canvas, bearHover, h * (1f - p), 200f, 4f + 2.5f * glow);
            drawSprite(canvas, bearClick, p, 210f, 4f + 2.5f * glow);
            canvas.restore();
        }

        private void drawSprite(Canvas canvas, Bitmap bmp, float weight, float glowAlpha, float shadowDp) {
            if (bmp == null || weight <= 0.001f) return;
            float h = BEAR_HEIGHT_DP * d;
            float w = h * bmp.getWidth() / (float) Math.max(1, bmp.getHeight());
            bearPaint.setAlpha(Math.round(255f * Math.min(1f, weight)));
            bearPaint.setShadowLayer(shadowDp * d, 0f, 1.6f * d,
                    withAlpha(accent, Math.round(glowAlpha * Math.min(1f, weight))));
            bearDst.set(0f, 0f, w, h);
            canvas.drawBitmap(bmp, null, bearDst, bearPaint);
        }
    }
}