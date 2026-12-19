package os.vipa.life;

import android.app.Notification;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.os.PowerManager;
import android.util.Log;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Inbox requests and delivery shared by the WebView and background service.
 *
 * The connection is deliberately left open (no disconnect on success): the phone holds one
 * request at a time, and reusing the socket means no TLS handshake per wake-up.
 */
final class Box {
    private static final String TAG = "VIPA";

    /** The request in flight, so a network change can cancel it instead of waiting it out. */
    private static volatile HttpURLConnection current = null;

    private Box() {}

    static void abort() {
        HttpURLConnection c = current;
        if (c == null)
            return;
        try {
            c.disconnect();
        } catch (Throwable ignored) {
        }
    }

    /** GET path and parse it. Returns null on a non-200. Throws on network trouble. */
    static JSONObject get(String path, int connectMs, int readMs) throws Exception {
        return getAt(MainActivity.SERVER, path, connectMs, readMs);
    }

    static JSONObject getAt(String base, String path, int connectMs, int readMs) throws Exception {
        HttpURLConnection c = null;
        try {
            c = (HttpURLConnection) new URL(base + path).openConnection();
            Tls.configure(c);
            c.setConnectTimeout(connectMs);
            c.setReadTimeout(readMs);
            c.setUseCaches(false);
            c.setRequestProperty("Connection", "keep-alive");
            if (path.startsWith("/api/wait"))
                current = c;
            int code = c.getResponseCode();
            if (code != 200) {
                c.disconnect();
                return null;
            }
            InputStream in = c.getInputStream();
            String body = read(in); // closes the stream, keeps the socket pooled
            return new JSONObject(body);
        } catch (Exception e) {
            if (c != null)
                c.disconnect();
            throw e;
        } finally {
            if (current == c)
                current = null;
        }
    }

    /** Cancel the foreground wait only after the server confirms the reset. */
    static boolean reset() {
        HttpURLConnection c = null;
        try {
            c = (HttpURLConnection) new URL(MainActivity.SERVER + "/api/reset").openConnection();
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
            if (status != 200 || !new JSONObject(read(c.getInputStream())).optBoolean("ok"))
                return false;
            abort();
            return true;
        } catch (Exception ex) {
            Log.w(TAG, "reset failed " + ex.getClass().getSimpleName());
            return false;
        } finally {
            if (c != null) c.disconnect();
        }
    }

    /** Apply one response: advance the cursor, notify if nobody is looking. */
    static synchronized void consume(Context ctx, JSONObject o) {
        if (o == null)
            return;
        try {
            SharedPreferences sp = ctx.getSharedPreferences("vipa", 0);
            // Presence, not value: 0 is a real cursor (the box was just emptied).
            int last = sp.contains("lastSeq") ? sp.getInt("lastSeq", 0) : -1;
            int seq = o.optInt("last", 0);
            if (o.optBoolean("rewind")) {
                sp.edit().putInt("lastSeq", seq).apply();
                return;
            }
            if (seq <= last)
                return;
            JSONArray arr = o.optJSONArray("messages");
            if (arr == null || arr.length() == 0)
                return;
            sp.edit().putInt("lastSeq", seq).apply();
            Log.i(TAG, "poll seq=" + seq + " last=" + last);

            StringBuilder text = new StringBuilder();
            for (int k=0; k<arr.length(); k++) {
                JSONObject m = arr.getJSONObject(k);
                if (m.optInt("seq")>last && !m.optBoolean("quiet") && "assistant".equals(m.optString("role"))) {
                    if (text.length()>0) text.append("\n");
                    text.append(m.optString("text"));
                }
            }
            if (text.length()==0)
                return;
            if (MainActivity.visible && isScreenOn(ctx))
                return;
            notify(ctx, text.toString());
        } catch (Throwable t) {
            Log.i(TAG, "consume FAIL " + t.getClass().getSimpleName());
        }
    }

    /** Only acknowledge messages drawn while the screen was visible. */
    static void seen(Context ctx, int seq) {
        if (seq < 0 || !MainActivity.visible || !isScreenOn(ctx)) return;
        try {
            SharedPreferences sp = ctx.getSharedPreferences("vipa", 0);
            if (seq > sp.getInt("lastSeq", 0))
                sp.edit().putInt("lastSeq", seq).apply();
        } catch (Throwable ignored) {
        }
    }

    private static boolean isScreenOn(Context c) {
        try {
            PowerManager pm = (PowerManager) c.getSystemService(Context.POWER_SERVICE);
            return pm.isScreenOn();
        } catch (Throwable t) {
            return true;
        }
    }

    /** /sdcard/vipa-notify.<ext> if present, else the system default. */
    private static android.net.Uri notificationSound() {
        for (String n :
            new String[] {"vipa-notify.wav", "vipa-notify.mp3", "vipa-notify.m4a", "vipa-notify.ogg"}) {
            java.io.File f = new java.io.File("/sdcard/" + n);
            if (f.exists() && f.length() > 0)
                return android.net.Uri.fromFile(f);
        }
        return null;
    }

    static void notify(Context ctx, String text) {
        try {
            NotificationManager nm =
                (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
            Intent open = new Intent(ctx, MainActivity.class);
            open.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            PendingIntent pi = PendingIntent.getActivity(ctx, 0, open, 0);

            String one = text.replace("\n", " ");
            if (one.length() > 70)
                one = one.substring(0, 70) + "…";

            Notification.Builder nb = new Notification.Builder(ctx)
                                          .setSmallIcon(R.drawable.vipa_notice)
                                          .setContentTitle("vipa")
                                          .setContentText(one)
                                          .setStyle(new Notification.BigTextStyle().bigText(text))
                                          .setContentIntent(pi)
                                          .setAutoCancel(true)
                                          .setWhen(System.currentTimeMillis());
            android.net.Uri snd = notificationSound();
            if (snd != null)
                nb.setSound(snd);
            // The notification asks for the same pattern; the direct call below is what actually
            // runs on this handset, since the system only vibrates for notifications when its
            // own "vibrate on notification" setting is on.
            long[] buzz = {0, 450}; // one pulse, once
            nb.setVibrate(buzz);
            nm.notify(3000, nb.build());

            android.os.Vibrator v = (android.os.Vibrator) ctx.getSystemService(Context.VIBRATOR_SERVICE);
            if (v != null) {
                v.vibrate(buzz, -1);
                Log.i(TAG, "vibrate once (" + buzz[1] + "ms)");
            } else {
                Log.i(TAG, "vibrate: no vibrator service");
            }
            Log.i(TAG, "notified");
        } catch (Throwable t) {
            Log.i(TAG, "notify FAIL " + t.getClass().getSimpleName());
        }
    }

    static String read(InputStream is) throws Exception {
        ByteArrayOutputStream o = new ByteArrayOutputStream();
        byte[] buf = new byte[4096];
        int n;
        while ((n = is.read(buf)) > 0) o.write(buf, 0, n);
        is.close();
        return new String(o.toByteArray(), "UTF-8");
    }
}
