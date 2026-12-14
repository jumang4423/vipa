package os.vipa.life;

import android.app.IntentService;
import android.app.Notification;
import android.content.Context;
import android.content.Intent;
import android.os.PowerManager;
import android.util.Log;
import org.json.JSONObject;

/** One worker for all background reads. Sleep between checks unless a reply is pending. */
public final class SyncService extends IntentService {
    private static final String TAG = "VIPA";

    public SyncService() {
        super("vipa-sync");
    }

    static void start(Context c) {
        c.startService(new Intent(c, SyncService.class));
    }

    @Override
    protected void onHandleIntent(Intent i) {
        if (MainActivity.visible)
            return;
        MainActivity.initServer(this);
        startForeground(1,
            new Notification.Builder(this)
                .setSmallIcon(android.R.drawable.ic_dialog_info)
                .setContentTitle("VIPA")
                .setOngoing(true)
                .build());
        PowerManager pm = (PowerManager) getSystemService(POWER_SERVICE);
        PowerManager.WakeLock lock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "vipa:sync");
        lock.acquire(60000);
        boolean pending = false;
        long end = android.os.SystemClock.elapsedRealtime() + 360000L;
        try {
            Outbox.kick(this);
            while (!MainActivity.visible) {
                int last = getSharedPreferences("vipa", 0).getInt("lastSeq", 0);
                int hold = pending ? MainActivity.pageHoldSeconds() : 0;
                String path = "/api/wait?since=" + last + "&timeout=" + hold
                    + "&plan=" + PhonePlan.revision(this);
                JSONObject o = Box.get(path, 12000, (hold + 25) * 1000);
                if (o == null)
                    throw new java.io.IOException();
                if (MainActivity.visible)
                    return;
                getSharedPreferences("vipa", 0).edit().remove("failures").apply();
                PhonePlan.apply(this, o);
                Box.consume(this, o);
                pending = !o.isNull("pending");
                long delay = o.optLong("next_sync_at") - o.optLong("server_ms");
                if (delay <= 0)
                    delay = PhonePlan.HALF_HOUR;
                boolean more = o.getJSONArray("messages").length() >= 100;
                if (pending)
                    delay = (hold > 0 ? hold : MainActivity.pageHoldSeconds()) * 1000L + 35000L;
                else if (Outbox.files(this).length > 0 || more)
                    delay = 60000L;
                MainActivity.scheduleAlarm(
                    this, Math.max(30000L, Math.min(delay, PhonePlan.HALF_HOUR)));
                if ((!pending && !more) || android.os.SystemClock.elapsedRealtime() >= end)
                    return;
                // A held socket can sleep. The alarm is a watchdog for pending work.
                if (lock.isHeld())
                    lock.release();
            }
        } catch (Exception e) {
            Log.w(TAG, "Sync failed: " + e.getClass().getSimpleName());
            if (!MainActivity.visible) {
                android.content.SharedPreferences sp = getSharedPreferences("vipa", 0);
                int failures = Math.min(3, sp.getInt("failures", 0) + 1);
                sp.edit().putInt("failures", failures).apply();
                MainActivity.scheduleAlarm(this,
                    pending ? 60000
                            : failures == 1 ? 300000 : failures == 2 ? 900000 : PhonePlan.HALF_HOUR);
            }
        } finally {
            if (lock.isHeld())
                lock.release();
            stopForeground(true);
        }
    }
}
