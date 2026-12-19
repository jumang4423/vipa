package os.vipa.life;

import android.app.Activity;
import android.content.Intent;
import android.os.Bundle;
import android.os.Handler;
import android.text.InputType;
import android.util.Log;
import android.view.KeyEvent;
import android.view.MotionEvent;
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

/**
 * vipa terminal.
 *
 * Shows the chat the home machine serves, and uploads voice to it.
 * top-left = reply (record) / bottom keys = jump to end / d-pad = scroll
 */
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
    private android.widget.ImageView preview;
    private byte[] attachment;
    private boolean preparing;
    private static final int PICK_PHOTO = 41;

    private static final int TAKE_PHOTO = 42;
    private static final int CAMERA_GRANT = Intent.FLAG_GRANT_READ_URI_PERMISSION
        | Intent.FLAG_GRANT_WRITE_URI_PERMISSION;

    // Keep choices in the activity window. The KYF39 switches to pointer
    // navigation when a separate Android dialog takes focus.
    private FrameLayout choices;
    private LinearLayout rows;
    private int selected;
    private boolean clearing;
    private boolean keySelection;
    private boolean resetting;
    private long confirmAfter;
    private TextView clearHint;
    private final ChoiceMotion choiceMotion = new ChoiceMotion();

    private void showChoices(boolean clear) {
        if (choices != null) return;
        clearing = clear;
        keySelection = false;
        pendingDy = 0;
        choices = new FrameLayout(this);
        choices.setBackgroundColor(0xCC000000);
        rows = new LinearLayout(this);
        rows.setOrientation(LinearLayout.VERTICAL);
        rows.setBackgroundColor(0xFF142021);
        rows.setPadding(dip(6), dip(6), dip(6), dip(6));
        String[] labels = clear ? new String[]{"Cancel", "Clear chat"}
                                : new String[]{"Text", "Camera", "Library"};
        for (String label : labels) {
            TextView row = new TextView(this);
            row.setText(label);
            row.setTypeface(AppFont.get(this));
            row.setTextSize(21);
            row.setGravity(android.view.Gravity.CENTER);
            rows.addView(row, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dip(52)));
        }
        if (clear) {
            clearHint = new TextView(this);
            clearHint.setTypeface(AppFont.get(this));
            clearHint.setTextSize(17);
            clearHint.setTextColor(0xFFF1F4F3);
            clearHint.setGravity(android.view.Gravity.CENTER);
            FrameLayout.LayoutParams hint = new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, dip(40), android.view.Gravity.CENTER);
            hint.topMargin = dip(82);
            choices.addView(clearHint, hint);
        }
        choices.addView(rows, new FrameLayout.LayoutParams(dip(236),
            ViewGroup.LayoutParams.WRAP_CONTENT, android.view.Gravity.CENTER));
        // Pointer-mode OK may arrive as a click at the old cursor position.
        choices.setOnClickListener(v -> choose());
        // The overlay fills the window, so Android's default click detector
        // treats a drag that ends anywhere inside it as an OK press.
        choices.setOnTouchListener(new View.OnTouchListener() {
            final int slop = android.view.ViewConfiguration.get(MainActivity.this).getScaledTouchSlop();
            float x, y;
            boolean moved;

            @Override public boolean onTouch(View v, MotionEvent event) {
                if (event.getActionMasked() == MotionEvent.ACTION_DOWN) {
                    x = event.getX();
                    y = event.getY();
                    moved = false;
                } else if (event.getActionMasked() == MotionEvent.ACTION_CANCEL) {
                    moved = true;
                } else {
                    moved |= Math.abs(event.getX() - x) > slop || Math.abs(event.getY() - y) > slop;
                    if (!moved && event.getActionMasked() == MotionEvent.ACTION_UP) v.performClick();
                }
                return true;
            }
        });
        root.addView(choices);
        softkeys.bringToFront();
        choiceMotion.reset(android.os.SystemClock.uptimeMillis());
        select(0);
        if (!clear) applySoftkeys();
    }

    private void select(int index) {
        selected = Math.max(0, Math.min(rows.getChildCount() - 1, index));
        if (clearing) {
            confirmAfter = android.os.SystemClock.uptimeMillis() + 350;
            clearHint.setText(selected == 0 ? "Press Clear to select" : "Press OK to clear");
            applySoftkeys();
        }
        for (int i = 0; i < rows.getChildCount(); i++) {
            TextView row = (TextView) rows.getChildAt(i);
            row.setTextColor(i == selected ? 0xFF071614 : 0xFFF1F4F3);
            row.setBackgroundColor(i != selected ? 0 : clearing && i == 1 ? 0xFFFFAB99 : 0xFFAFF3D8);
        }
    }

    private void closeChoices() {
        root.removeView(choices);
        choices = null;
        rows = null;
        clearHint = null;
        applySoftkeys();
        web.requestFocus();
    }

    private void choose() {
        if (choices == null || resetting) return;
        if (clearing && selected == 1) {
            clearSession();
            return;
        }
        closeChoices();
        if (clearing) return;
        if (selected == 0) {
            web.loadUrl("javascript:goThread()");
            showTextEntry();
        } else if (selected == 1) {
            takePhoto();
        } else {
            pickPhoto();
        }
    }

    private void takePhoto() {
        web.loadUrl("javascript:goThread()");
        CaptureProvider.file(this).delete();
        Intent camera = new Intent(android.provider.MediaStore.ACTION_IMAGE_CAPTURE);
        camera.putExtra(android.provider.MediaStore.EXTRA_OUTPUT, CaptureProvider.URI);
        camera.setClipData(android.content.ClipData.newRawUri("photo", CaptureProvider.URI));
        camera.addFlags(CAMERA_GRANT);
        try {
            startActivityForResult(camera, TAKE_PHOTO);
        } catch (android.content.ActivityNotFoundException | SecurityException ex) {
            AppFont.toast(this, "Cannot open camera", 1);
        }
    }

    private void pickPhoto() {
        if (rec.recording || preparing) return;
        web.loadUrl("javascript:goThread()");
        Intent pick = new Intent(Intent.ACTION_GET_CONTENT).setType("image/*");
        try {
            startActivityForResult(pick, PICK_PHOTO);
        } catch (android.content.ActivityNotFoundException ex) {
            AppFont.toast(this, "No photo picker", 1);
        }
    }

    @Override
    protected void onActivityResult(int request, int result, Intent data) {
        super.onActivityResult(request, result, data);
        boolean capture = request == TAKE_PHOTO;
        if (capture) revokeUriPermission(CaptureProvider.URI, CAMERA_GRANT);
        if (result != RESULT_OK) {
            if (capture) CaptureProvider.file(this).delete();
            return;
        }
        if (!capture && (request != PICK_PHOTO || data == null || data.getData() == null)) return;
        preparing = true;
        new Thread(() -> {
            try {
                byte[] jpeg;
                try {
                    if (!capture || CaptureProvider.file(this).length() > 0) {
                        jpeg = Photo.prepare(this, capture ? CaptureProvider.URI : data.getData());
                    } else if (data != null && data.getData() != null) {
                        jpeg = Photo.prepare(this, data.getData());
                    } else {
                        // Some camera apps only return a thumbnail.
                        android.graphics.Bitmap thumb = data == null ? null : data.getParcelableExtra("data");
                        if (thumb == null) throw new java.io.IOException();
                        jpeg = Photo.encode(thumb, 1);
                    }
                } finally {
                    if (capture) CaptureProvider.file(this).delete();
                }
                handler.post(() -> {
                    preparing = false;
                    if (isDestroyed() || isFinishing()) return;
                    attachment = jpeg;
                    preview.setImageBitmap(android.graphics.BitmapFactory.decodeByteArray(jpeg, 0, jpeg.length));
                    preview.setVisibility(View.VISIBLE);
                    textInput.setText("");
                    textInput.setHint("Optional caption");
                    textInput.setFocusable(false);
                    textOverlay.setVisibility(View.VISIBLE);
                    captionStatus.setVisibility(View.VISIBLE);
                    captionReady();
                });
            } catch (Exception | OutOfMemoryError ex) {
                handler.post(() -> {
                    preparing = false;
                    AppFont.toast(this, "Cannot open photo", 1);
                });
            }
        }, "vipa-photo").start();
    }

    private long lastF3 = 0L;
    private final String[] skLabels = {"Voice", "Switch", "Menu", "Clear"};
    private boolean pageReady = false;
    private boolean resumeSync;
    private static java.lang.ref.WeakReference<MainActivity> active =
        new java.lang.ref.WeakReference<>(null);

    // Outbox callbacks run on the main thread. Never retain a destroyed WebView.
    static void sendStatus(boolean failed) {
        MainActivity a = active.get();
        if (a == null || !visible || a.isDestroyed() || a.web == null) return;
        if (failed) {
            if (Outbox.files(a).length == 0)
                a.web.evaluateJavascript("hideTyping()", null);
        } else {
            a.web.evaluateJavascript("showTyping('Reconnecting')", null);
        }
    }
    private android.content.BroadcastReceiver networkReceiver, powerReceiver;
    private int retry = 0;
    private final Handler handler = new Handler();

    public static volatile boolean visible = false;

    private MediaRecorderHolder rec = new MediaRecorderHolder();
    // A voice note is a sentence, not a recording session: half an hour of forgotten microphone
    // is battery, privacy and a 5 MB upload. Ten minutes is the ceiling, and closing the phone
    // (the screen going away) aborts rather than sends — a fragment captured in a pocket is not
    // what the user meant to say.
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
                Log.i(TAG, "JS " + m.messageLevel() + " line " + m.lineNumber());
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
                    v.loadDataWithBaseURL("file:///android_asset/", offlinePage(desc), "text/html", "utf-8", null);
                }
            }
        });

        root = new FrameLayout(this);
        root.addView(web,
            new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        buildTextOverlay();
        softkeys = new SoftkeyBar(this);
        root.addView(softkeys, new FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, dip(64), android.view.Gravity.BOTTOM));
        setContentView(root);
        // The pointer can reveal the system navigation bar without a focus change.
        // The firmware then shrinks our content by the height of its own guide.
        root.addOnLayoutChangeListener((v, l, t, r, bottom, ol, ot, or, ob) -> {
            if (bottom - t != ob - ot) syncGuide();
        });
        getWindow().getDecorView().setOnSystemUiVisibilityChangeListener(flags -> {
            if ((flags & View.SYSTEM_UI_FLAG_HIDE_NAVIGATION) == 0) syncGuide();
        });
        applySoftkeys();
        hidePointerIcon();
        web.loadUrl(home);
        handler.postDelayed(new Runnable() {
            public void run() {
                applySoftkeys();
            }
        }, 700);
        refreshCharging();
        watchPower();
        watchNetwork();
        MainActivity.scheduleAlarm(this,PhonePlan.HALF_HOUR);
    }

    static volatile boolean charging = false;

    /** Refresh, and say whether the answer actually changed (battery broadcasts are frequent). */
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
    }

    /** When the network comes or goes, stop waiting for the old socket and ask again. */
    private void watchNetwork() {
        try {
            android.content.BroadcastReceiver r = new android.content.BroadcastReceiver() {
                @Override
                public void onReceive(android.content.Context c, android.content.Intent i) {
                    Log.i(TAG, "network changed");
                    Outbox.kick(MainActivity.this);
                    if (!visible && !isInitialStickyBroadcast()
                        && !i.getBooleanExtra(android.net.ConnectivityManager.EXTRA_NO_CONNECTIVITY, false)
                        && c.getSharedPreferences("vipa", 0).getInt("failures", 0) > 0)
                        SyncService.start(c);
                    if (visible && web != null)
                        handler.post(new Runnable() {
                            public void run() {
                                Box.abort();
                                web.loadUrl("javascript:try{pollForce()}catch(e){}");
                            }
                        });
                }
            };
            registerReceiver(r,
                new android.content.IntentFilter(android.net.ConnectivityManager.CONNECTIVITY_ACTION));
            networkReceiver = r;
        } catch (Throwable t) {
            Log.i(TAG, "watchNetwork FAIL " + t);
        }
    }

    private void watchPower() {
        try {
            android.content.BroadcastReceiver r = new android.content.BroadcastReceiver() {
                @Override
                public void onReceive(android.content.Context c, android.content.Intent i) {
                    // ACTION_BATTERY_CHANGED arrives every few seconds; only a real change of
                    // the charger may interrupt the request the page is holding.
                    if (!chargingChanged())
                        return;
                    Outbox.kick(MainActivity.this);
                }
            };
            android.content.IntentFilter f =
                new android.content.IntentFilter(android.content.Intent.ACTION_POWER_CONNECTED);
            f.addAction(android.content.Intent.ACTION_POWER_DISCONNECTED);
            // some handsets do not broadcast the power actions; every battery change is a hint
            f.addAction(android.content.Intent.ACTION_BATTERY_CHANGED);
            registerReceiver(r, f);
            powerReceiver = r;
        } catch (Throwable t) {
            Log.i(TAG, "watchPower FAIL " + t);
        }
    }

    /** Arm the safety-net alarm. Works from the activity and from PollReceiver alike. */
    static void scheduleAlarm(android.content.Context ctx, long delayMs) {
        try {
            android.app.AlarmManager am =
                (android.app.AlarmManager) ctx.getSystemService(android.content.Context.ALARM_SERVICE);
            android.content.Intent i = new android.content.Intent(ctx, PollReceiver.class);
            android.app.PendingIntent pi = android.app.PendingIntent.getBroadcast(ctx, 0, i, 0);
            am.setExact(android.app.AlarmManager.ELAPSED_REALTIME_WAKEUP, android.os.SystemClock.elapsedRealtime() + delayMs, pi);
            Log.i(TAG, "next poll in " + delayMs + "ms");
        } catch (Throwable t) {
            Log.i(TAG, "alarm FAIL " + t);
        }
    }

    @Override
    protected void onResume() {
        super.onResume();
        visible = true;
        active = new java.lang.ref.WeakReference<>(this);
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
        resumeSync = pageReady;
        if (resumeSync) handler.postDelayed(this::resumeInbox, 550);
    }

    private void resumeInbox() {
        if (!visible || !resumeSync || web == null || isDestroyed()) return;
        resumeSync = false;
        web.evaluateJavascript("if(typeof pollForce==='function')pollForce()", null);
    }

    @Override
    public void onWindowFocusChanged(boolean has) {
        super.onWindowFocusChanged(has);
        if (has) {
            resumeInbox();
            applySoftkeys();
            refreshCharging();
        }
    }

    @Override
    protected void onDestroy() {
        handler.removeCallbacks(restoreGuide);
        handler.removeCallbacks(retryGuide);
        if (rec.recording)
            abortVoice("destroy");
        if (networkReceiver != null) unregisterReceiver(networkReceiver);
        if (powerReceiver != null) unregisterReceiver(powerReceiver);
        super.onDestroy();
    }

    @Override
    protected void onPause() {
        // The phone was closed, the power key pressed, or another window took the screen: the
        // microphone must not keep running. Abort before pausing the WebView so the page can
        // drop its recording state.
        stopCaption(true);
        abortVoice("pause");
        visible = false;
        if (active.get() == this) active.clear();
        Box.abort();
        SyncService.start(this);
        // The WebView keeps its timers running while the screen is off, so the page would keep
        // polling and mark messages as "seen" that nobody saw — and the notification never fires.
        try {
            if (web != null) {
                web.pauseTimers();
                web.onPause();
            }
        } catch (Throwable ignored) {
        }
        super.onPause();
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

    /**
     * The page reports what it actually drew, so a message read on screen is never
     *  announced again as a notification when the phone is closed.
     */
    public class Bridge {
        @android.webkit.JavascriptInterface
        public void request(int id, String path) {
            if (!path.equals("/api/day") && !path.equals("/api/schedule")
                && !path.matches("/api/photo/[A-Za-z0-9_.:-]{1,110}")
                && !path.matches("/api/thread([?]before=[0-9]+)?")
                && !path.matches("/api/wait[?]since=[0-9]+&timeout=[0-9]+&n=[0-9]+"))
                return;
            new Thread(() -> {
                JSONObject result = null;
                try {
                    boolean wait=path.startsWith("/api/wait");
                    boolean sync=wait || path.equals("/api/thread");
                    if(sync && !visible) return;
                    String url=path;
                    if(sync) url+=(wait?"&":"?")+"plan="+PhonePlan.revision(MainActivity.this);
                    if(path.equals("/api/schedule")) result=PhonePlan.today(MainActivity.this);
                    if(result==null) result=Box.get(url,15000,wait?275000:20000);
                    if(sync && visible && result!=null){
                        if (path.contains("timeout=0&")) Log.i(TAG, "inbox resumed");
                        if (result.optBoolean("rewind")) Box.consume(MainActivity.this, result);
                        result.put("outgoing", savingVoice || Outbox.files(MainActivity.this).length > 0);
                        getSharedPreferences("vipa",0).edit().remove("failures").apply();
                        PhonePlan.apply(MainActivity.this,result);
                        result.remove("plan");
                        result.remove("reminders");
                    }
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
            // Only what was drawn on a screen someone was looking at counts as seen.
            if (!isAwake())
                return;
            try {
                android.content.SharedPreferences sp = getSharedPreferences("vipa", 0);
                // 0 is a real state: the box was emptied, so nothing has been seen yet.
                if (seq > sp.getInt("lastSeq", 0))
                    sp.edit().putInt("lastSeq", seq).apply();
            } catch (Throwable ignored) {
            }
        }
    }

    // ------------------------------------------------------------ softkeys

    private SoftkeyBar softkeys;

    private boolean keyboardActive;
    private final Runnable restoreGuide = new Runnable() {
        @Override public void run() {
            if (isDestroyed() || !hasWindowFocus() || keyboardActive) return;
            // Android 5.1 may suppress navigation changes immediately after
            // the user exposes the system bar. Retry once after that interval.
            applySoftkeys();
            if (softkeys.getVisibility() != View.VISIBLE) {
                handler.removeCallbacks(retryGuide);
                handler.postDelayed(retryGuide, 1200);
            }
        }
    };
    private final Runnable retryGuide = () -> {
        if (isDestroyed() || !hasWindowFocus() || keyboardActive ||
                softkeys.getVisibility() == View.VISIBLE) return;
        getWindow().getDecorView().setSystemUiVisibility(View.SYSTEM_UI_FLAG_FULLSCREEN);
        applySoftkeys();
    };

    private void syncGuide() {
        handler.removeCallbacks(restoreGuide);
        int inset = getWindow().getDecorView().getHeight() - root.getHeight();
        boolean systemBar = inset >= dip(48);
        softkeys.setVisibility(keyboardActive || systemBar ? View.INVISIBLE : View.VISIBLE);
        if (!keyboardActive && (systemBar ||
            (getWindow().getDecorView().getSystemUiVisibility() &
                View.SYSTEM_UI_FLAG_HIDE_NAVIGATION) == 0)) {
            handler.postDelayed(restoreGuide, 180);
        }
    }

    private void applySoftkeys() {
        if (softkeys == null || keyboardActive) return;
        // Kyocera's guide.hide() rewrites the flags, dropping IMMERSIVE_STICKY.
        // Request immersive mode directly so an edge swipe is transient.
        getWindow().getDecorView().setSystemUiVisibility(
            View.SYSTEM_UI_FLAG_HIDE_NAVIGATION | View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
            | View.SYSTEM_UI_FLAG_FULLSCREEN | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
            | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION);
        if (choices == null) softkeys.setLabels(skLabels);
        else if (clearing) softkeys.setLabels(new String[]{"", "Switch", "Cancel", selected == 1 ? "OK" : "Clear"});
        else softkeys.setLabels(new String[]{"Prev", "Next", "Cancel", "OK"});
    }

    private void setSk(int i, String label) {
        skLabels[i] = label;
        applySoftkeys();
    }

    // ------------------------------------------------------------ pointer

    private void hidePointerIcon() {
        try {
            Class<?> pc = Class.forName("android.view.PointerIcon");
            Object none = pc.getMethod("getNullIcon").invoke(null);
            if (none != null)
                Log.i(TAG, "pointer null icon available");
        } catch (Throwable t) {
            Log.i(TAG, "pointer n/a " + t);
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
            if (choices != null) {
                // A stale pointer must not undo an explicit keypad selection.
                if (resetting || keySelection) return true;
                int direction = choiceMotion.move(ev.getEventTime(), dy, dip(12));
                if (direction != 0) select(selected + direction);
            } else if (step != 0) {
                queueScroll(step);
            }
            return true;
        }
        if (a == android.view.MotionEvent.ACTION_HOVER_EXIT) {
            hoverY = -1f;
            return true;
        }
        return super.dispatchGenericMotionEvent(ev);
    }

    // ------------------------------------------------------------ keys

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
            if (choices != null) {
                if (resetting) return super.dispatchKeyEvent(e);
                if (e.getRepeatCount() != 0) return true;
                if (!clearing && (c == KeyEvent.KEYCODE_F1 || c == KeyEvent.KEYCODE_F2)) {
                    keySelection = true;
                    int count = rows.getChildCount();
                    select((selected + (c == KeyEvent.KEYCODE_F2 ? 1 : -1) + count) % count);
                    return true;
                }
                if (!clearing && c == KeyEvent.KEYCODE_F4) {
                    // Menu emits F3 followed by F4 on the KYF39.
                    if (System.currentTimeMillis() - lastF3 >= 400L) choose();
                    return true;
                }
                if (clearing && (c == KeyEvent.KEYCODE_F2 ||
                        (c >= KeyEvent.KEYCODE_F4 && c <= KeyEvent.KEYCODE_F12) ||
                        (c >= KeyEvent.KEYCODE_DPAD_UP && c <= KeyEvent.KEYCODE_DPAD_RIGHT))) {
                    // Some KYF39 firmwares deliver pointer motion instead of D-pad events.
                    // The same physical key becomes OK once Clear is highlighted.
                    keySelection = true;
                    if (c >= KeyEvent.KEYCODE_F4 && selected == 1) {
                        if (e.getEventTime() >= confirmAfter) choose();
                        return true;
                    }
                    if (c == KeyEvent.KEYCODE_F2) select(1 - selected);
                    else if (c == KeyEvent.KEYCODE_DPAD_UP || c == KeyEvent.KEYCODE_DPAD_LEFT)
                        select(0);
                    else select(1);
                    return true;
                }
                if (c == KeyEvent.KEYCODE_DPAD_UP || c == KeyEvent.KEYCODE_DPAD_LEFT)
                    select(selected + choiceMotion.key(e.getEventTime(), -1));
                else if (c == KeyEvent.KEYCODE_DPAD_DOWN || c == KeyEvent.KEYCODE_DPAD_RIGHT)
                    select(selected + choiceMotion.key(e.getEventTime(), 1));
                else if (c == KeyEvent.KEYCODE_DPAD_CENTER || c == KeyEvent.KEYCODE_ENTER)
                    choose();
                else if (c == KeyEvent.KEYCODE_F3 || c == KeyEvent.KEYCODE_BACK) {
                    if (c == KeyEvent.KEYCODE_F3) lastF3 = System.currentTimeMillis();
                    closeChoices();
                } else if (c == KeyEvent.KEYCODE_POWER || c == KeyEvent.KEYCODE_ENDCALL)
                    return super.dispatchKeyEvent(e);
                return true;
            }

            if (attachment != null) {
                if (c == KeyEvent.KEYCODE_F1) {
                    if (e.getRepeatCount() == 0 && !transcribing) {
                        if (captionTake == null) startCaption();
                        else stopCaption(false);
                    }
                    return true;
                }
                if (c == KeyEvent.KEYCODE_F2) {
                    if (e.getRepeatCount() == 0 && !captionBusy()) editCaption();
                    return true;
                }
                if (c == KeyEvent.KEYCODE_F4) return true;
                if (captionBusy() && c != KeyEvent.KEYCODE_F3 && c != KeyEvent.KEYCODE_BACK
                    && c != KeyEvent.KEYCODE_POWER && c != KeyEvent.KEYCODE_ENDCALL)
                    return true;
            }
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
            if (c == KeyEvent.KEYCODE_F2) { // top-right: switch view
                web.loadUrl("javascript:toggleView()");
                return true;
            }
            if (c == KeyEvent.KEYCODE_F1) { // top-left soft key
                if (preparing || e.getRepeatCount() != 0) return true;
                web.loadUrl("javascript:goThread()");
                toggleVoice();
                return true;
            }
            if (c == KeyEvent.KEYCODE_F3) {
                lastF3 = System.currentTimeMillis();
                if (e.getRepeatCount() != 0) return true;
                if (textOverlay.getVisibility() == View.VISIBLE) {
                    hideTextEntry();
                } else if (!preparing && !rec.recording) {
                    showChoices(false);
                }
                return true;
            }
            if (c == KeyEvent.KEYCODE_F4) {
                // A3 (Menu) sends F3 immediately followed by F4. A lone F4 is the
                // bottom-right (Clear) key, which this handset does not document.
                if (System.currentTimeMillis() - lastF3 < 400L)
                    return true;
                if (e.getRepeatCount() == 0) showChoices(true);
                return true;
            }
            if (c >= KeyEvent.KEYCODE_F5 && c <= KeyEvent.KEYCODE_F12) { // bottom-right: clear
                if (e.getRepeatCount() == 0) showChoices(true);
                return true;
            }
            if (c == KeyEvent.KEYCODE_F2 || c == KeyEvent.KEYCODE_BACK) { // lower keys: jump to the end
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

    // ------------------------------------------------------------ voice

    private void toggleVoice() {
        if (savingVoice) return;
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
            // The handset's screen timeout is 10 s. A dictation is often longer, and the screen
            // timing out must not count as "the phone was closed" and abort the take.
            getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
            handler.postDelayed(recLimit, REC_MAX_MS);
            setSk(0, "■ Stop");
            web.loadUrl("javascript:showRecording()");
            Log.i(TAG, "rec start");
        } catch (Throwable t) {
            Log.i(TAG, "rec FAIL " + t);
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
                Log.i(TAG, "rec size=" + f.length());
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

    /** Stop the microphone and throw the take away: the phone was closed or the limit hit. */
    private void abortVoice(final String why) {
        handler.removeCallbacks(recLimit);
        getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        if (!rec.recording)
            return;
        savingVoice = true;
        rec.recording = false; // claim it now; the recorder is stopped off the UI thread
        Log.i(TAG, "rec abort " + why);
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
                    Log.i(TAG, "rec abort stop FAIL " + t);
                }
                try {
                    File f = recFile();
                    if (f.exists())
                        f.delete();
                } catch (Throwable ignored) {
                } finally {
                    savingVoice = false;
                }
            }
        }).start();
    }

    private void clearSession() {
        if (resetting) return;
        if (savingVoice || rec.recording || preparing || Outbox.files(this).length > 0) {
            clearHint.setText("Send pending · Try later");
            return;
        }
        resetting = true;
        clearHint.setText("Clearing…");
        Log.i(TAG, "clear confirmed");
        new Thread(() -> {
            HttpURLConnection c = null;
            boolean ok = false;
            try {
                c = (HttpURLConnection) new URL(SERVER + "/api/reset").openConnection();
                Tls.configure(c);
                c.setConnectTimeout(15000);
                c.setReadTimeout(25000);
                c.setRequestMethod("POST");
                c.setDoOutput(true);
                c.setRequestProperty("Content-Type", "application/json");
                byte[] body = "{}".getBytes("UTF-8");
                c.setFixedLengthStreamingMode(body.length);
                try (OutputStream os = c.getOutputStream()) {
                    os.write(body);
                }
                int status = c.getResponseCode();
                Log.i(TAG, "reset HTTP " + status);
                ok = status == 200 && new JSONObject(Box.read(c.getInputStream())).optBoolean("ok");
                if (ok) Box.abort();
            } catch (Exception ex) {
                Log.w(TAG, "reset failed " + ex.getClass().getSimpleName());
            } finally {
                if (c != null) c.disconnect();
            }
            final boolean confirmed = ok;
            handler.post(() -> {
                resetting = false;
                if (isDestroyed()) return;
                if (!confirmed) {
                    clearHint.setText("Clear unconfirmed · Retry");
                    return;
                }
                closeChoices();
                web.evaluateJavascript("clearThread()", result -> {
                    if (!"true".equals(result)) web.reload();
                    Log.i(TAG, "session cleared, page reset=" + result);
                });
                AppFont.toast(this, "Chat cleared", 0);
            });
        }, "vipa-clear").start();
    }

    // ------------------------------------------------------------ text field (platform IME)

    private TextView captionStatus;
    private Caption captionTake;
    private boolean transcribing;
    private final Runnable captionLimit = () -> stopCaption(false);

    private boolean captionBusy() {
        return captionTake != null || transcribing;
    }

    private void captionKeys(String voice, String text) {
        skLabels[0] = voice;
        skLabels[1] = text;
        skLabels[2] = "Cancel";
        skLabels[3] = "";
        applySoftkeys();
    }

    private void captionReady() {
        captionKeys("Voice", "Text");
        captionStatus.setText("OK to send");
        armIdleClose();
    }

    // The KYF39 IME takes over the softkey area and resets immersive mode.
    private void keyboardMode(boolean editing) {
        keyboardActive = editing;
        syncGuide();
        if (editing) {
            getWindow().getDecorView().setSystemUiVisibility(View.SYSTEM_UI_FLAG_FULLSCREEN);
        } else {
            applySoftkeys();
            handler.removeCallbacks(restoreGuide);
            handler.postDelayed(restoreGuide, 350);
        }
    }

    private void editCaption() {
        keyboardMode(true);
        textInput.setFocusableInTouchMode(true);
        textInput.requestFocus();
        textInput.setSelection(textInput.length());
        armIdleClose();
        ((InputMethodManager) getSystemService(INPUT_METHOD_SERVICE))
            .showSoftInput(textInput, InputMethodManager.SHOW_IMPLICIT);
    }

    private void startCaption() {
        try {
            captionTake = new Caption(this);
        } catch (Exception ex) {
            captionStatus.setText("Mic unavailable · Try Text");
            return;
        }
        handler.removeCallbacks(closeTextAfterIdle);
        textInput.setFocusable(false);
        ((InputMethodManager) getSystemService(INPUT_METHOD_SERVICE))
            .hideSoftInputFromWindow(textInput.getWindowToken(), 0);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        keyboardMode(false);
        captionKeys("■ Stop", "");
        captionStatus.setText("Recording · 45s max");
        handler.postDelayed(captionLimit, 45000);
    }

    private void stopCaption(boolean discard) {
        Caption take = captionTake;
        if (take == null) return;
        captionTake = null;
        handler.removeCallbacks(captionLimit);
        getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        final byte[] draft = attachment;
        transcribing = true;
        captionKeys("", "");
        captionStatus.setText(discard ? "Stopped" : "Transcribing…");
        new Thread(() -> {
            String result = take.finish(discard);
            handler.post(() -> {
                // Closing the editor invalidates even a successful late result.
                if (isDestroyed() || attachment != draft) return;
                transcribing = false;
                captionReady();
                if (discard) return;
                if (result == null || result.isEmpty()) {
                    captionStatus.setText("Try Voice again or use Text");
                    return;
                }
                if (textInput.length() > 0) textInput.append(" ");
                textInput.append(result);
                textInput.setSelection(textInput.length());
            });
        }, "vipa-caption").start();
    }

    private void buildTextOverlay() {
        textOverlay = new LinearLayout(this);
        textOverlay.setOrientation(LinearLayout.VERTICAL);
        textOverlay.setBackgroundColor(0xFF000000);
        // Keep the editor below the KYF39 IME's 36dp top inset. Otherwise
        // Android 5.1 pans the whole window and leaves the bottom keys clipped.
        textOverlay.setPadding(dip(12), dip(40), dip(12), dip(12));
        textOverlay.setVisibility(View.GONE);

        preview = new android.widget.ImageView(this);
        preview.setVisibility(View.GONE);
        textOverlay.addView(preview, new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, dip(125)));
        captionStatus = new TextView(this);
        captionStatus.setTypeface(AppFont.get(this));
        captionStatus.setTextSize(18);
        captionStatus.setTextColor(0xFFAFF3D8);
        captionStatus.setPadding(0, dip(8), 0, dip(8));
        captionStatus.setVisibility(View.GONE);
        textOverlay.addView(captionStatus);
        textInput = new EditText(this);
        textInput.setInputType(InputType.TYPE_CLASS_TEXT);
        textInput.setImeOptions(EditorInfo.IME_ACTION_SEND | EditorInfo.IME_FLAG_NO_EXTRACT_UI);
        textInput.setTextColor(0xFFFFFFFF);
        textInput.setHintTextColor(0xFF6F6F6F);
        textInput.setHint("Message");
        textInput.addTextChangedListener(new android.text.TextWatcher() {
            public void beforeTextChanged(CharSequence c, int a, int b, int d) {}
            public void onTextChanged(CharSequence c, int a, int b, int d) {
                armIdleClose();
            }
            public void afterTextChanged(android.text.Editable e) {}
        });
        textInput.setTypeface(AppFont.get(this));
        textInput.setTextSize(20);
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
                Log.i(TAG, "text entry closed after idle");
                hideTextEntry();
            }
        }
    };

    private void armIdleClose() {
        handler.removeCallbacks(closeTextAfterIdle);
        handler.postDelayed(closeTextAfterIdle, 10 * 60 * 1000L); // 10 min
    }

    private void showTextEntry() {
        keyboardMode(true);
        textInput.setText("");
        textOverlay.setVisibility(View.VISIBLE);
        textInput.requestFocus();
        armIdleClose();
        try {
            InputMethodManager imm = (InputMethodManager) getSystemService(INPUT_METHOD_SERVICE);
            imm.showSoftInput(textInput, InputMethodManager.SHOW_IMPLICIT);
        } catch (Throwable t) {
            Log.i(TAG, "ime n/a " + t);
        }
    }

    @Override
    public void onBackPressed() {
        if (resetting) return;
        if (choices != null) {
            closeChoices();
            return;
        }
        if (textOverlay != null && textOverlay.getVisibility() == View.VISIBLE) {
            hideTextEntry();
            return;
        }
        super.onBackPressed();
    }

    private void hideTextEntry() {
        if (attachment != null) {
            stopCaption(true);
            transcribing = false;
            captionStatus.setVisibility(View.GONE);
            textInput.setFocusableInTouchMode(true);
            skLabels[0] = "Voice";
            skLabels[1] = "Switch";
            skLabels[2] = "Menu";
            skLabels[3] = "Clear";
            applySoftkeys();
        }
        try {
            InputMethodManager imm = (InputMethodManager) getSystemService(INPUT_METHOD_SERVICE);
            imm.hideSoftInputFromWindow(textInput.getWindowToken(), 0);
        } catch (Throwable ignored) {
        }
        textInput.setText("");
        attachment = null;
        preview.setImageDrawable(null);
        preview.setVisibility(View.GONE);
        textInput.setHint("Message");
        textOverlay.setVisibility(View.GONE);
        web.requestFocus();
        keyboardMode(false);
    }

    private void sendTextEntry() {
        if (captionBusy() || textOverlay.getVisibility() != View.VISIBLE) return;
        final String text = textInput.getText().toString().trim();
        if (attachment != null) {
            try {
                Outbox.enqueue(this, Photo.pack(attachment, text), ".photo");
                hideTextEntry();
                web.loadUrl("javascript:showTyping('Sending')");
            } catch (java.io.IOException ex) {
                AppFont.toast(this, "Not sent. Check caption or storage.", 1);
            }
            return;
        }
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
            AppFont.toast(this, "Not sent", 1);
        }
    }

    private File recFile() {
        return new File(getCacheDir(), "rec.m4a");
    }

    // ------------------------------------------------------------ util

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
            + "<style>@font-face{font-family:Misaki;src:url(misaki_gothic.ttf)}html,body{margin:0;background:#000;color:#fff;"
            + "font-family:Misaki,sans-serif}div{padding:16px;font-size:21px;line-height:1.7}"
            + ".s{color:#777;font-size:17px;margin-top:18px}</style></head><body><div>"
            + "Cannot reach the server.<br>Press the menu key to retry."
            + "<div class='s'>" + safe + "</div>"
            + "</div></body></html>";
    }

    /** Thin MediaRecorder wrapper (null-safe). */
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
