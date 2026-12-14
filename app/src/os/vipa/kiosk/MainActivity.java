package os.vipa.life;

import android.app.Activity;
import android.content.Intent;
import android.os.Bundle;
import android.os.Handler;
import android.text.InputType;
import android.util.Log;
import android.view.KeyEvent;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.view.WindowManager;
import android.view.inputmethod.EditorInfo;
import android.view.inputmethod.InputMethodManager;
import android.webkit.WebChromeClient;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.TextView;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import org.json.JSONArray;
import org.json.JSONObject;

/** VIPAの会話を表示し、音声や文字をMacに送る。十字キーでスクロールする。 */
public class MainActivity extends Activity {
    static volatile String SERVER = "https://unpaired.invalid";
    private static android.content.Context sCtx = null;
    private static android.content.Context appCtx = null;
    private String home = SERVER + "/";
    private static final String TAG = "VIPA";
    private static final int MAX_RETRY = 6;

    private WebView web;
    private FrameLayout root;
    private LinearLayout textOverlay;
    private EditText textInput;
    private long lastF3 = 0L;
    private final String[] skLabels = {"Voice", "Switch", "Text", "Clear"};
    private boolean pageReady = false;
    private int retry = 0;
    private final Handler handler = new Handler();

    public static volatile boolean visible = false;

    private MediaRecorderHolder rec = new MediaRecorderHolder();
    private static android.net.wifi.WifiManager.WifiLock wifiLock = null;
    private static boolean wifiLockHeld = false;

    // 録音は最長10分。端末を閉じたときは意図しない録音を送らないよう破棄する。
    private static final long REC_MAX_MS = 10 * 60 * 1000L;
    private final Runnable recLimit = new Runnable() {
        public void run() {
            abortVoice("10min");
        }
    };

    @Override
    protected void onCreate(Bundle b) {
        super.onCreate(b);

        appCtx = getApplicationContext();
        initServer(appCtx);
        home = "file:///android_asset/index.html";
        requestWindowFeature(Window.FEATURE_NO_TITLE);
        getWindow().setFlags(
            WindowManager.LayoutParams.FLAG_FULLSCREEN, WindowManager.LayoutParams.FLAG_FULLSCREEN);

        web = new WebView(this);
        web.setBackgroundColor(0xFF000000);
        web.addJavascriptInterface(new Bridge(), "vipa");

        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setSupportZoom(false);
        s.setBuiltInZoomControls(false);
        s.setDisplayZoomControls(false);
        s.setUseWideViewPort(false);
        s.setLoadWithOverviewMode(false);
        s.setTextZoom(100);
        s.setDefaultTextEncodingName("utf-8");
        s.setCacheMode(WebSettings.LOAD_NO_CACHE);
        s.setAllowFileAccess(true);
        s.setAllowUniversalAccessFromFileURLs(false);
        s.setBlockNetworkLoads(true);
        s.setDomStorageEnabled(true);

        web.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onConsoleMessage(android.webkit.ConsoleMessage m) {
                Log.i(TAG, "JS " + m.message());
                return true;
            }
        });

        web.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView v, String url) {
                return true;
            }

            @Override
            public void onPageFinished(WebView v, String url) {
                pageReady = true;
                v.loadUrl("javascript:try{setHold(" + pageHoldSeconds() + ")}catch(e){}");
            }

            @Override
            public void onReceivedError(WebView v, int code, String desc, String failingUrl) {
                if (retry < MAX_RETRY) {
                    retry++;
                    handler.postDelayed(new Runnable() {
                        public void run() {
                            web.loadUrl(home);
                        }
                    }, 3000L * retry);
                } else {
                    v.loadData(offlinePage(desc), "text/html; charset=utf-8", "utf-8");
                }
            }
        });

        root = new FrameLayout(this);
        root.addView(web,
            new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        buildTextOverlay();
        setContentView(root);
        hidePointerIcon();
        web.loadUrl(home);
        handler.postDelayed(new Runnable() {
            public void run() {
                applySoftkeys();
            }
        }, 700);
        refreshCharging();
        watchPower();
        holdWifi();
        watchNetwork();
        Waiter.ensure(this);
        startKeepAlive();
        schedulePoll();
    }

    // 通常は画面かWaiterが受信を待つ。アラームは受信処理が止まったときに復旧するための予備。
    static volatile boolean charging = false;

    static long pollIntervalMs() {
        return 10L * 60L * 1000L;
    }

    /** 頻繁に届く電池の通知から、充電状態が変わったときだけ検出する。 */
    private boolean chargingChanged() {
        boolean before = charging;
        refreshCharging();
        return before != charging;
    }

    private void refreshCharging() {
        try {
            android.content.Intent i = registerReceiver(
                null, new android.content.IntentFilter(android.content.Intent.ACTION_BATTERY_CHANGED));
            int status = i == null ? -1 : i.getIntExtra(android.os.BatteryManager.EXTRA_STATUS, -1);
            charging = status == android.os.BatteryManager.BATTERY_STATUS_CHARGING
                || status == android.os.BatteryManager.BATTERY_STATUS_FULL;
        } catch (Throwable t) {
            charging = false;
        }
        Log.i(TAG, "充電中=" + charging + " 確認間隔=" + pollIntervalMs() + "ms");
    }

    /** 画面消灯中も接続を維持する。未接続時の無駄な探索を避けるため、接続中だけWi-Fiをロックする。 */
    private void holdWifi() {
        updateWifiLock(this);
    }

    /** 端末を閉じたときのプロセス終了を防ぎ、WebViewの再読み込みやTLSの再接続を減らす。 */
    private void startKeepAlive() {
        try {
            startService(new Intent(this, KeepAliveService.class));
        } catch (Throwable t) {
            Log.i(TAG, "常駐処理に失敗 " + t);
        }
    }

    private static boolean wifiConnected(android.content.Context ctx) {
        try {
            android.net.ConnectivityManager cm = (android.net.ConnectivityManager) ctx.getSystemService(
                android.content.Context.CONNECTIVITY_SERVICE);
            android.net.NetworkInfo ni = cm.getNetworkInfo(android.net.ConnectivityManager.TYPE_WIFI);
            return ni != null && ni.isConnected();
        } catch (Throwable t) {
            return false;
        }
    }

    /** 接続状態からロックを再判定する。回線変更の通知を取りこぼしても次の受信待ちで解除できる。 */
    static synchronized void updateWifiLock(android.content.Context ctx) {
        if (ctx == null)
            return;
        try {
            if (wifiLock == null) {
                android.net.wifi.WifiManager wm = (android.net.wifi.WifiManager) ctx.getSystemService(
                    android.content.Context.WIFI_SERVICE);
                if (wm == null)
                    return;
                wifiLock = wm.createWifiLock(android.net.wifi.WifiManager.WIFI_MODE_FULL, "vipa:wait");
                wifiLock.setReferenceCounted(false);
            }
            boolean connected = wifiConnected(ctx);
            if (connected && !wifiLockHeld) {
                wifiLock.acquire();
                wifiLockHeld = true;
                Log.i(TAG, "Wi-Fi接続を維持");
            } else if (!connected && wifiLockHeld) {
                wifiLock.release();
                wifiLockHeld = false;
                Log.i(TAG, "未接続のためWi-Fiロックを解除");
            }
        } catch (Throwable t) {
            Log.i(TAG, "Wi-Fiロックの更新に失敗 " + t);
        }
    }

    /** 回線が切り替わったら古い接続を中断し、すぐに受信を再開する。 */
    private void watchNetwork() {
        try {
            android.content.BroadcastReceiver r = new android.content.BroadcastReceiver() {
                @Override
                public void onReceive(android.content.Context c, android.content.Intent i) {
                    Log.i(TAG, "回線を変更");
                    updateWifiLock(c);
                    Outbox.kick(MainActivity.this);
                    Waiter.wake();
                    if (web != null)
                        handler.post(new Runnable() {
                            public void run() {
                                web.loadUrl("javascript:try{pollForce()}catch(e){}");
                            }
                        });
                }
            };
            registerReceiver(r,
                new android.content.IntentFilter(android.net.ConnectivityManager.CONNECTIVITY_ACTION));
        } catch (Throwable t) {
            Log.i(TAG, "回線の監視に失敗 " + t);
        }
    }

    private void watchPower() {
        try {
            android.content.BroadcastReceiver r = new android.content.BroadcastReceiver() {
                @Override
                public void onReceive(android.content.Context c, android.content.Intent i) {
                    // 電池の状態通知は数秒ごとに届くため、充電状態に変化があったときだけ再送を試す。
                    if (!chargingChanged())
                        return;
                    Outbox.kick(MainActivity.this);
                }
            };
            android.content.IntentFilter f =
                new android.content.IntentFilter(android.content.Intent.ACTION_POWER_CONNECTED);
            f.addAction(android.content.Intent.ACTION_POWER_DISCONNECTED);
            // 電源接続の通知が届かない機種では、電池の状態変化も使う。
            f.addAction(android.content.Intent.ACTION_BATTERY_CHANGED);
            registerReceiver(r, f);
        } catch (Throwable t) {
            Log.i(TAG, "電源の監視に失敗 " + t);
        }
    }

    /** 画面と受信処理のどちらからも予備のアラームを設定できる。 */
    static void scheduleAlarm(android.content.Context ctx, long delayMs) {
        try {
            android.app.AlarmManager am =
                (android.app.AlarmManager) ctx.getSystemService(android.content.Context.ALARM_SERVICE);
            android.content.Intent i = new android.content.Intent(ctx, PollReceiver.class);
            android.app.PendingIntent pi = android.app.PendingIntent.getBroadcast(ctx, 0, i, 0);
            am.setExact(android.app.AlarmManager.RTC_WAKEUP, System.currentTimeMillis() + delayMs, pi);
            Log.i(TAG, "次の確認まで" + delayMs + "ms");
        } catch (Throwable t) {
            Log.i(TAG, "アラームの設定に失敗 " + t);
        }
    }

    private void schedulePoll() {
        scheduleAlarm(this, pollIntervalMs());
    }

    @Override
    protected void onResume() {
        super.onResume();
        visible = true;
        Outbox.kick(this);
        try {
            if (web != null) {
                web.resumeTimers();
                web.onResume();
            }
        } catch (Throwable ignored) {
        }
        refreshCharging();
        Box.abort();
        if (web != null && pageReady)
            handler.post(new Runnable() {
                public void run() {
                    web.loadUrl(
                        "javascript:try{setHold(" + pageHoldSeconds() + ");pollForce()}catch(e){}");
                }
            });
    }

    @Override
    public void onWindowFocusChanged(boolean has) {
        super.onWindowFocusChanged(has);
        if (has) {
            applySoftkeys();
            refreshCharging();
        }
    }

    @Override
    protected void onDestroy() {
        if (rec.recording)
            abortVoice("destroy");
        super.onDestroy();
    }

    @Override
    protected void onPause() {
        // 端末を閉じたり別の画面に移ったりしたら、WebViewの停止前に録音を取り消す。
        abortVoice("pause");
        visible = false;
        Waiter.wake();
        // 消灯中に既読が付いて通知が消えないよう、WebViewのタイマーも止める。
        try {
            if (web != null) {
                web.pauseTimers();
                web.onPause();
            }
        } catch (Throwable ignored) {
        }
        super.onPause();
    }

    static int holdSeconds() {
        return 230;
    }
    static int pageHoldSeconds() {
        return 230;
    }

    static boolean isAwake() {
        try {
            if (!visible || sCtx == null)
                return false;
            android.os.PowerManager pm =
                (android.os.PowerManager) sCtx.getSystemService(android.content.Context.POWER_SERVICE);
            return pm.isScreenOn();
        } catch (Throwable t) {
            return visible;
        }
    }

    /** 画面に描画した位置を受け取り、端末を閉じたときの二重通知を防ぐ。 */
    public class Bridge {
        @android.webkit.JavascriptInterface
        public void request(int id, String path) {
            if (!path.equals("/api/day") && !path.equals("/api/schedule")
                && !path.matches("/api/thread([?]before=[0-9]+)?")
                && !path.matches("/api/wait[?]since=[0-9]+&timeout=[0-9]+&n=[0-9]+"))
                return;
            new Thread(() -> {
                JSONObject result = null;
                try {
                    result = Box.get(path, 15000, path.startsWith("/api/wait") ? 275000 : 20000);
                } catch (Exception ex) {
                    Log.w(TAG, "GET " + ex.getClass().getSimpleName());
                }
                if (path.startsWith("/api/wait") && !visible)
                    return;
                final String data = result == null ? "null" : JSONObject.quote(result.toString());
                handler.post(() -> {
                    if (!isDestroyed())
                        web.evaluateJavascript("receive(" + id + "," + data + ")", null);
                });
            }).start();
        }

        @android.webkit.JavascriptInterface
        public void seen(int seq) {
            if (seq < 0)
                return;
            // 点灯中に表示したものだけを既読にする。
            if (!isAwake())
                return;
            try {
                android.content.SharedPreferences sp = getSharedPreferences("vipa", 0);
                // 0は会話を空にした直後の有効な受信位置。
                if (seq > sp.getInt("lastSeq", 0))
                    sp.edit().putInt("lastSeq", seq).apply();
            } catch (Throwable ignored) {
            }
        }
    }

    // ソフトキーの表示

    private void applySoftkeys() {
        try {
            Class<?> c = Class.forName("jp.kyocera.kcfp.util.KCfpSoftkeyGuide");
            Object g = c.getMethod("getSoftkeyGuide", Window.class).invoke(null, getWindow());
            java.lang.reflect.Method setText = c.getMethod("setText", int.class, CharSequence.class);
            java.lang.reflect.Method setEnabled = c.getMethod("setEnabled", int.class, boolean.class);
            java.lang.reflect.Method setPrio = c.getMethod("setPriority", int.class, int.class);
            int prio = c.getField("SK_PRIORITY_DIALOG").getInt(null);
            int[] idx = {
                c.getField("INDEX_SK1").getInt(null),
                c.getField("INDEX_SK2").getInt(null),
                c.getField("INDEX_SK3").getInt(null),
                c.getField("INDEX_SK4").getInt(null),
            };
            for (int i = 0; i < idx.length; i++) {
                setText.invoke(g, idx[i], skLabels[i]);
                setPrio.invoke(g, idx[i], prio);
                setEnabled.invoke(g, idx[i], skLabels[i].length() > 0);
            }
            c.getMethod("show").invoke(g);
            try {
                c.getMethod("pendingApply", boolean.class).invoke(g, false);
            } catch (Throwable ignored) {
            }
            try {
                c.getMethod("invalidate").invoke(g);
            } catch (Throwable ignored) {
            }
            c.getMethod("translucent", boolean.class).invoke(g, true);
            Log.i(TAG, "ソフトキー設定済み　" + skLabels[0] + "/" + skLabels[2]);
        } catch (Throwable t) {
            Log.i(TAG, "ソフトキーの設定に失敗 " + t);
        }
    }

    private void setSk(int i, String label) {
        skLabels[i] = label;
        applySoftkeys();
    }

    // ポインター

    private void hidePointerIcon() {
        try {
            Class<?> pc = Class.forName("android.view.PointerIcon");
            Object none = pc.getMethod("getNullIcon").invoke(null);
            if (none != null)
                Log.i(TAG, "透明なポインターを利用可能");
        } catch (Throwable t) {
            Log.i(TAG, "ポインターを利用できません " + t);
        }
    }

    private float hoverY = -1f;
    private int pendingDy = 0;
    private boolean flushQueued = false;

    private void queueScroll(int dy) {
        pendingDy += dy;
        if (!flushQueued) {
            flushQueued = true;
            handler.postDelayed(new Runnable() {
                public void run() {
                    flushQueued = false;
                    int d = pendingDy;
                    pendingDy = 0;
                    if (d != 0)
                        web.loadUrl("javascript:sk(" + d + ")");
                }
            }, 40);
        }
    }

    @Override
    public boolean dispatchGenericMotionEvent(android.view.MotionEvent ev) {
        int a = ev.getActionMasked();
        if (a == android.view.MotionEvent.ACTION_HOVER_ENTER) {
            hoverY = ev.getY();
            return true;
        }
        if (a == android.view.MotionEvent.ACTION_HOVER_MOVE) {
            if (hoverY < 0f) {
                hoverY = ev.getY();
                return true;
            }
            float dy = ev.getY() - hoverY;
            hoverY = ev.getY();
            int step = (int) dy;
            if (step != 0)
                queueScroll(step);
            return true;
        }
        if (a == android.view.MotionEvent.ACTION_HOVER_EXIT) {
            hoverY = -1f;
            return true;
        }
        return super.dispatchGenericMotionEvent(ev);
    }

    // キー操作

    static void initServer(android.content.Context ctx) {
        sCtx = ctx.getApplicationContext();
        Tls.ctx = sCtx;
        SERVER = sCtx.getSharedPreferences("vipa", 0).getString("base", "https://unpaired.invalid");
    }

    private int dip(int v) {
        return (int) (v * getResources().getDisplayMetrics().density + 0.5f);
    }

    @Override
    public boolean dispatchKeyEvent(KeyEvent e) {
        if (e.getAction() == KeyEvent.ACTION_DOWN) {
            int c = e.getKeyCode();

            if (textOverlay.getVisibility() == View.VISIBLE) {
                if (c == KeyEvent.KEYCODE_DPAD_CENTER || c == KeyEvent.KEYCODE_ENTER) {
                    if (e.getRepeatCount() == 0)
                        sendTextEntry();
                    return true;
                }
                if (c != KeyEvent.KEYCODE_F3 && c != KeyEvent.KEYCODE_F4)
                    return super.dispatchKeyEvent(e);
            }
            if (c == KeyEvent.KEYCODE_DPAD_UP) {
                web.loadUrl("javascript:sk(-" + dip(72) + ")");
                return true;
            }
            if (c == KeyEvent.KEYCODE_DPAD_DOWN) {
                web.loadUrl("javascript:sk(" + dip(72) + ")");
                return true;
            }
            if (c == KeyEvent.KEYCODE_DPAD_CENTER) {
                web.loadUrl("javascript:nextPage()");
                return true;
            }
            if (c == KeyEvent.KEYCODE_DPAD_LEFT) {
                web.loadUrl("javascript:navLR(-1)");
                return true;
            }
            if (c == KeyEvent.KEYCODE_DPAD_RIGHT) {
                web.loadUrl("javascript:navLR(1)");
                return true;
            }
            if (c == KeyEvent.KEYCODE_F2) { // 右上の画面切り替え
                web.loadUrl("javascript:toggleView()");
                return true;
            }
            if (c == KeyEvent.KEYCODE_F1) { // 左上の音声入力
                web.loadUrl("javascript:goThread()");
                toggleVoice();
                return true;
            }
            if (c == KeyEvent.KEYCODE_F3) { // 左下の文字入力
                lastF3 = System.currentTimeMillis();
                if (textOverlay.getVisibility() == View.VISIBLE) {
                    hideTextEntry();
                } else {
                    web.loadUrl("javascript:goThread()");
                    showTextEntry();
                }
                return true;
            }
            if (c == KeyEvent.KEYCODE_F4) {
                // 実機の文字キーはF3に続いてF4も送る。単独のF4だけを右下のクリアとして扱う。
                if (System.currentTimeMillis() - lastF3 < 400L)
                    return true;
                confirmClear();
                return true;
            }
            if (c >= KeyEvent.KEYCODE_F5 && c <= KeyEvent.KEYCODE_F12) { // 右下のクリア
                confirmClear();
                return true;
            }
            if (c == KeyEvent.KEYCODE_F2 || c == KeyEvent.KEYCODE_BACK) { // 末尾へ移動
                web.loadUrl("javascript:bottom()");
                return true;
            }
        }
        return super.dispatchKeyEvent(e);
    }

    @Override
    public boolean onKeyDown(int keyCode, KeyEvent e) {
        if (keyCode == KeyEvent.KEYCODE_MENU) {
            retry = 0;
            web.loadUrl(home);
            return true;
        }
        return super.onKeyDown(keyCode, e);
    }

    // 音声入力

    private void toggleVoice() {
        if (rec.recording)
            stopVoice();
        else
            startVoice();
    }

    private void startVoice() {
        if (savingVoice)
            return;
        try {
            File f = recFile();
            if (f.exists())
                f.delete();
            handler.removeCallbacks(recLimit);
            rec.start(f);
            // 端末の自動消灯で録音が中断されないよう、録音中は画面を点灯したままにする。
            getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
            handler.postDelayed(recLimit, REC_MAX_MS);
            setSk(0, "■ Stop");
            web.loadUrl("javascript:showRecording()");
            Log.i(TAG, "録音開始");
        } catch (Throwable t) {
            Log.i(TAG, "録音に失敗 " + t);
            handler.removeCallbacks(recLimit);
            getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
            rec.release();
            setSk(0, "Voice");
            web.loadUrl("javascript:hideRecording()");
        }
    }

    private volatile boolean savingVoice;
    private void stopVoice() {
        savingVoice = true;
        handler.removeCallbacks(recLimit);
        getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        setSk(0, "Voice");
        web.loadUrl("javascript:hideRecording()");
        web.loadUrl("javascript:showTyping()");
        new Thread(new Runnable() {
            public void run() {
                try {
                    rec.stop();
                } catch (Throwable t) {
                    savingVoice = false;
                    handler.post(() -> web.loadUrl("javascript:showError('Recording failed')"));
                    return;
                }
                File f = recFile();
                Log.i(TAG, "録音サイズ=" + f.length());
                try {
                    if (f.length() < 1200)
                        throw new java.io.IOException();
                    Outbox.enqueue(MainActivity.this, readBytes(f), true);
                    f.delete();
                } catch (Exception ex) {
                    handler.post(() -> web.loadUrl("javascript:showError('Recording failed')"));
                } finally {
                    savingVoice = false;
                }
            }
        }).start();
    }

    /** 端末を閉じたときや制限時間を超えたときは録音を停止して破棄する。 */
    private void abortVoice(final String why) {
        handler.removeCallbacks(recLimit);
        getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        if (!rec.recording)
            return;
        rec.recording = false; // 先に停止済みとし、録音機器の停止は別スレッドで行う。
        Log.i(TAG, "録音を取り消し　" + why);
        try {
            setSk(0, "Voice");
            web.loadUrl("javascript:hideRecording()");
        } catch (Throwable ignored) {
        }
        new Thread(new Runnable() {
            public void run() {
                try {
                    rec.stop();
                } catch (Throwable t) {
                    Log.i(TAG, "録音の取り消しに失敗 " + t);
                }
                try {
                    File f = recFile();
                    if (f.exists())
                        f.delete();
                } catch (Throwable ignored) {
                }
            }
        }).start();
    }

    private void confirmClear() {
        new android.app.AlertDialog.Builder(this)
            .setTitle("Clear")
            .setMessage("Clear this session and start a new one?")
            .setNegativeButton("Cancel", null)
            .setPositiveButton("Clear",
                new android.content.DialogInterface.OnClickListener() {
                    public void onClick(android.content.DialogInterface d, int w) {
                        clearSession();
                    }
                })
            .show();
    }

    private void clearSession() {
        if (Outbox.files(this).length > 0) {
            android.widget.Toast.makeText(this, "Send pending. Try again later.", 1).show();
            return;
        }
        new Thread(new Runnable() {
            public void run() {
                HttpURLConnection c = null;
                try {
                    for (String path : new String[] {"/api/reset"}) {
                        c = (HttpURLConnection) new URL(SERVER + path).openConnection();
                        Tls.configure(c);
                        c.setConnectTimeout(8000);
                        c.setReadTimeout(8000);
                        c.setRequestMethod("POST");
                        c.setDoOutput(true);
                        c.setRequestProperty("Content-Type", "application/json");
                        byte[] body = "{}".getBytes("UTF-8");
                        c.setFixedLengthStreamingMode(body.length);
                        OutputStream os = c.getOutputStream();
                        os.write(body);
                        os.flush();
                        os.close();
                        if (c.getResponseCode() != 200)
                            throw new java.io.IOException();
                        c.disconnect();
                        c = null;
                    }
                    Log.i(TAG, "会話をクリア");
                } catch (Throwable t) {
                    handler.post(()
                                     -> android.widget.Toast
                                            .makeText(MainActivity.this, "Clear failed. Try again.", 1)
                                            .show());
                    return;
                } finally {
                    if (c != null)
                        c.disconnect();
                }
                handler.post(new Runnable() {
                    public void run() {
                        web.loadUrl(home);
                    }
                });
            }
        }).start();
    }

    // 端末標準の文字入力

    private void buildTextOverlay() {
        textOverlay = new LinearLayout(this);
        textOverlay.setOrientation(LinearLayout.VERTICAL);
        textOverlay.setBackgroundColor(0xFF000000);
        textOverlay.setPadding(dip(12), dip(12), dip(12), dip(12));
        textOverlay.setVisibility(View.GONE);

        textInput = new EditText(this);
        textInput.setInputType(InputType.TYPE_CLASS_TEXT);
        textInput.setImeOptions(EditorInfo.IME_ACTION_SEND | EditorInfo.IME_FLAG_NO_EXTRACT_UI);
        textInput.setTextColor(0xFFFFFFFF);
        textInput.setHintTextColor(0xFF6F6F6F);
        textInput.setHint("Message");
        textInput.setTextSize(18);
        textInput.setBackgroundColor(0xFF101010);
        textInput.setPadding(dip(10), dip(10), dip(10), dip(10));
        textInput.setOnEditorActionListener(new TextView.OnEditorActionListener() {
            public boolean onEditorAction(TextView v, int actionId, KeyEvent e) {
                if (actionId == EditorInfo.IME_ACTION_SEND || actionId == EditorInfo.IME_ACTION_DONE) {
                    sendTextEntry();
                    return true;
                }
                return false;
            }
        });
        textOverlay.addView(textInput,
            new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        root.addView(textOverlay,
            new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
    }

    private final Runnable closeTextAfterIdle = new Runnable() {
        public void run() {
            if (textOverlay != null && textOverlay.getVisibility() == View.VISIBLE) {
                Log.i(TAG, "無操作のため文字入力を終了");
                hideTextEntry();
            }
        }
    };

    private void armIdleClose() {
        handler.removeCallbacks(closeTextAfterIdle);
        handler.postDelayed(closeTextAfterIdle, 10 * 60 * 1000L); // 10分
    }

    private void showTextEntry() {
        textInput.setText("");
        textOverlay.setVisibility(View.VISIBLE);
        textInput.requestFocus();
        armIdleClose();
        textInput.addTextChangedListener(new android.text.TextWatcher() {
            public void beforeTextChanged(CharSequence c, int a, int b, int d) {}
            public void onTextChanged(CharSequence c, int a, int b, int d) {
                armIdleClose();
            }
            public void afterTextChanged(android.text.Editable e) {}
        });
        try {
            InputMethodManager imm = (InputMethodManager) getSystemService(INPUT_METHOD_SERVICE);
            imm.showSoftInput(textInput, InputMethodManager.SHOW_IMPLICIT);
        } catch (Throwable t) {
            Log.i(TAG, "入力システムを利用できません " + t);
        }
    }

    @Override
    public void onBackPressed() {
        if (textOverlay != null && textOverlay.getVisibility() == View.VISIBLE) {
            hideTextEntry();
            return;
        }
        super.onBackPressed();
    }

    private void hideTextEntry() {
        try {
            InputMethodManager imm = (InputMethodManager) getSystemService(INPUT_METHOD_SERVICE);
            imm.hideSoftInputFromWindow(textInput.getWindowToken(), 0);
        } catch (Throwable ignored) {
        }
        textInput.setText("");
        textOverlay.setVisibility(View.GONE);
        web.requestFocus();
    }

    private void sendTextEntry() {
        final String text = textInput.getText().toString().trim();
        if (text.length() == 0) {
            hideTextEntry();
            return;
        }
        hideTextEntry();
        try {
            byte[] data = ("{\"text\":" + JSONObject.quote(text) + "}").getBytes("UTF-8");
            Outbox.enqueue(this, data, false);
            web.loadUrl("javascript:showTyping('Sending')");
        } catch (java.io.IOException ex) {
            showTextEntry();
            textInput.setText(text);
            android.widget.Toast.makeText(this, "Not sent", 1).show();
        }
    }

    private File recFile() {
        return new File(getCacheDir(), "rec.m4a");
    }

    // 共通処理

    private static byte[] readBytes(File f) throws Exception {
        FileInputStream in = new FileInputStream(f);
        ByteArrayOutputStream o = new ByteArrayOutputStream();
        byte[] buf = new byte[8192];
        int n;
        while ((n = in.read(buf)) > 0) o.write(buf, 0, n);
        in.close();
        return o.toByteArray();
    }

    private String offlinePage(String reason) {
        String safe = reason == null ? "" : reason.replace("<", "(").replace(">", ")");
        return "<!doctype html><html><head><meta charset='utf-8'>"
            + "<meta name='viewport' content='width=device-width,initial-scale=1'>"
            + "<style>html,body{margin:0;background:#000;color:#fff;"
            + "font-family:sans-serif}div{padding:16px;font-size:19px;line-height:1.7}"
            + ".s{color:#777;font-size:15px;margin-top:18px}</style></head><body><div>"
            + "Cannot reach the server.<br>Press the menu key to retry."
            + "<div class='s'>" + safe + "</div>"
            + "</div></body></html>";
    }

    /** 初期化前にも安全に解放できる録音処理。 */
    static class MediaRecorderHolder {
        android.media.MediaRecorder mr;
        volatile boolean recording;

        void start(File out) throws Exception {
            mr = new android.media.MediaRecorder();
            mr.setAudioSource(android.media.MediaRecorder.AudioSource.MIC);
            mr.setOutputFormat(android.media.MediaRecorder.OutputFormat.MPEG_4);
            mr.setAudioEncoder(android.media.MediaRecorder.AudioEncoder.AAC);
            mr.setAudioSamplingRate(16000);
            mr.setAudioEncodingBitRate(16000);
            mr.setAudioChannels(1);
            mr.setOutputFile(out.getAbsolutePath());
            mr.prepare();
            mr.start();
            recording = true;
        }

        void stop() {
            recording = false;
            if (mr != null) {
                try {
                    mr.stop();
                } catch (Throwable ignored) {
                }
                try {
                    mr.release();
                } catch (Throwable ignored) {
                }
                mr = null;
            }
        }

        void release() {
            recording = false;
            if (mr != null) {
                try {
                    mr.release();
                } catch (Throwable ignored) {
                }
                mr = null;
            }
        }
    }
}
