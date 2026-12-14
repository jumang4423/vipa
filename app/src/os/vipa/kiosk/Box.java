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
import java.net.HttpURLConnection;
import java.net.URL;
import org.json.JSONArray;
import org.json.JSONObject;

/** 画面と予備のアラームで受信処理を共有する。正常時はソケットを再利用し、TLS接続のやり直しを減らす。 */
final class Box {
    private static final String TAG = "VIPA";

    /** 回線が切り替わったときに中断できるよう、受信待ちの接続を保持する。 */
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

    /** 指定先からJSONを取得する。HTTP 200以外ならnull、通信障害なら例外を返す。 */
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
            String body = read(in); // ストリームだけを閉じ、接続は再利用する。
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

    /** 受信位置を進め、画面を見ていないときだけ通知する。 */
    static synchronized void consume(Context ctx, JSONObject o) {
        if (o == null)
            return;
        try {
            SharedPreferences sp = ctx.getSharedPreferences("vipa", 0);
            // 空にした直後の0と、位置が未保存の状態を区別する。
            int last = sp.contains("lastSeq") ? sp.getInt("lastSeq", 0) : -1;
            int seq = o.optInt("last", 0);
            if (seq <= last)
                return;
            JSONArray arr = o.optJSONArray("messages");
            if (arr == null || arr.length() == 0)
                return;
            sp.edit().putInt("lastSeq", seq).apply();
            Log.i(TAG, "受信番号=" + seq + " 前回=" + last);

            String text = null;
            for (int k = arr.length() - 1; k >= 0; k--) {
                JSONObject m = arr.getJSONObject(k);
                if ("assistant".equals(m.optString("role"))) {
                    text = m.optString("text");
                    break;
                }
            }
            if (text == null)
                return;
            if (MainActivity.visible && isScreenOn(ctx))
                return;
            notify(ctx, text);
        } catch (Throwable t) {
            Log.i(TAG, "受信処理に失敗 " + t);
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

    /** 端末に /sdcard/vipa-notify.<拡張子> があれば通知音に使う。 */
    private static android.net.Uri notificationSound() {
        for (String n :
            new String[] {"vipa-notify.wav", "vipa-notify.mp3", "vipa-notify.m4a", "vipa-notify.ogg"}) {
            java.io.File f = new java.io.File("/sdcard/" + n);
            if (f.exists() && f.length() > 0)
                return android.net.Uri.fromFile(f);
        }
        return null;
    }

    private static void notify(Context ctx, String text) {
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
                                          .setSmallIcon(android.R.drawable.ic_dialog_info)
                                          .setContentTitle("vipa")
                                          .setContentText(one)
                                          .setStyle(new Notification.BigTextStyle().bigText(text))
                                          .setContentIntent(pi)
                                          .setAutoCancel(true)
                                          .setWhen(System.currentTimeMillis());
            android.net.Uri snd = notificationSound();
            if (snd != null)
                nb.setSound(snd);
            // この端末ではシステムの振動設定が無効な場合もあるため、通知と同じ振動を直接要求する。
            long[] buzz = {0, 450}; // 一度だけ振動させる。
            nb.setVibrate(buzz);
            nm.notify(3000, nb.build());

            android.os.Vibrator v = (android.os.Vibrator) ctx.getSystemService(Context.VIBRATOR_SERVICE);
            if (v != null) {
                v.vibrate(buzz, -1);
                Log.i(TAG, "振動1回 (" + buzz[1] + "ms)");
            } else {
                Log.i(TAG, "振動機能を利用できません");
            }
            Log.i(TAG, "通知済み");
        } catch (Throwable t) {
            Log.i(TAG, "通知に失敗 " + t);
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
