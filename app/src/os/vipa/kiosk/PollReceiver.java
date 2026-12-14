package os.vipa.life;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.util.Log;
import org.json.JSONObject;

/** 通常はWaiterが受信する。プロセス終了などで停止していた場合に限り、一度取得して受信処理を再開する。 */
public class PollReceiver extends BroadcastReceiver {
    private static final String TAG = "VIPA";

    @Override
    public void onReceive(final Context c, Intent i) {
        final Context ctx = c.getApplicationContext();
        MainActivity.initServer(ctx); // このアラームからプロセスが起動した可能性がある。
        Waiter.ensure(ctx);
        Outbox.kick(ctx);

        if (MainActivity.visible || Waiter.fresh()) {
            MainActivity.scheduleAlarm(ctx, MainActivity.pollIntervalMs());
            return;
        }

        new Thread(new Runnable() {
            public void run() {
                android.os.PowerManager.WakeLock wl = null;
                try {
                    android.os.PowerManager pm =
                        (android.os.PowerManager) ctx.getSystemService(Context.POWER_SERVICE);
                    wl = pm.newWakeLock(android.os.PowerManager.PARTIAL_WAKE_LOCK, "vipa:poll");
                    wl.acquire(30000);
                } catch (Throwable ignored) {
                }
                try {
                    SharedPreferences sp = ctx.getSharedPreferences("vipa", 0);
                    int last = sp.getInt("lastSeq", 0);
                    JSONObject o = Box.get("/api/out?since=" + last, 4000, 5000);
                    Box.consume(ctx, o);
                } catch (Throwable t) {
                    Log.i(TAG, "受信確認に失敗 " + t);
                } finally {
                    if (wl != null) {
                        try {
                            wl.release();
                        } catch (Throwable ignored) {
                        }
                    }
                    MainActivity.scheduleAlarm(ctx, MainActivity.pollIntervalMs());
                }
            }
        }).start();
    }
}
