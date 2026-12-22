package os.vipa.life;

import android.app.Notification;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.os.Handler;
import android.os.Looper;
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
    private static final int NOTICE = 3000, IN_APP = 3001;
    private static final long[] VIBRATION = {0, 900, 250, 900};
    private static final Handler dismiss = new Handler(Looper.getMainLooper());

    /** The request in flight, so a network change can cancel it instead of waiting it out. */
    private static volatile HttpURLConnection current = null;

    private Box() {}

    static boolean abort() {
        HttpURLConnection c = current;
        if (c == null)
            return false;
        try {
            c.disconnect();
        } catch (Throwable ignored) {
        }
        return true;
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

    /** Claim alert IDs and sequence numbers together, even across a foreground handoff. */
    static synchronized void consume(Context ctx, JSONObject o) {
        if (o == null)
            return;
        try {
            SharedPreferences sp = ctx.getSharedPreferences("vipa", 0);
            int last = sp.getInt("lastSeq", -1);
            String local = PhonePlan.apply(ctx, o);
            // /thread has no "last". Its newest row is the cursor, even on a cold resume.
            InboxBatch batch = new InboxBatch(last, !o.has("last"));
            JSONArray messages = o.getJSONArray("messages");
            for (int i = 0; i < messages.length(); i++) {
                JSONObject m = messages.getJSONObject(i);
                batch.add(m.getInt("seq"), m.optString("role"), m.optBoolean("quiet"),
                    m.optString("text"), !m.isNull("photo"));
            }
            int next = o.optBoolean("rewind") ? o.getInt("last") : batch.last;
            if (next != last) {
                sp.edit().putInt("lastSeq", next).apply();
                Log.i(TAG, "poll seq=" + next + " last=" + last);
            }
            String text = batch.message(local);
            if (!text.isEmpty())
                notify(ctx, text, local.isEmpty() && MainActivity.inForeground(ctx));
        } catch (Throwable t) {
            Log.i(TAG, "consume FAIL " + t.getClass().getSimpleName());
        }
    }

    /** /sdcard/vipa-notify.<ext> if present, otherwise vibration only. */
    private static android.net.Uri notificationSound() {
        for (String n :
            new String[] {"vipa-notify.wav", "vipa-notify.mp3", "vipa-notify.m4a", "vipa-notify.ogg"}) {
            java.io.File f = new java.io.File("/sdcard/" + n);
            if (f.exists() && f.length() > 0)
                return android.net.Uri.fromFile(f);
        }
        return null;
    }

    static void notify(Context ctx, String text, boolean inApp) {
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
                                          .setVibrate(VIBRATION)
                                          .setWhen(System.currentTimeMillis());
            android.net.Uri snd = inApp ? null : notificationSound();
            if (snd != null)
                nb.setSound(snd);
            // Let Android enforce notification restrictions. A direct Vibrator call would
            // compete with this pattern and could bypass the user's notification settings.
            int id = inApp ? IN_APP : NOTICE;
            nm.notify(id, nb.build());
            Log.i(TAG, "notification requested id=" + id + " pattern=" + java.util.Arrays.toString(VIBRATION));
            if (inApp) {
                // Cancelling earlier can cut off the second pulse. Leave background alerts alone.
                dismiss.removeCallbacksAndMessages(null);
                dismiss.postDelayed(() -> nm.cancel(IN_APP), 2500);
            }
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
